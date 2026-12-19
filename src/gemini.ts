// Official @google/genai wrapper for Gemini 4 Live (voice + auto-vision tools) and spoken photo replies.
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { base64ToBytes, bytesToBase64, shouldAutoCaptureFromSpeech } from './protocol';

export const LIVE_MODEL = 'gemini-4-live';
export const VISION_MODEL = 'gemini-4-hydrogen';

export const PRESET_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede'] as const;
export type PresetVoice = (typeof PRESET_VOICES)[number];

export const DEFAULT_SYSTEM_INSTRUCTION =
  'Ти си гласов AI асистент в умни очила. Отговаряй кратко, ясно и директно на езика на потребителя (по подразбиране български). Винаги когато потребителят пита какво виждаш, каже „виждаш“, „виж“, „погледни“, „прочети“, „снимай“ или пита за нещо пред себе си, ВЕДНАГА извикай функцията take_glasses_photo, за да видиш реална снимка от очилата, и след това отговори на глас кратко в 1–3 изречения.';

const AUTO_CAPTURE_COOLDOWN_MS = 6000;

export interface LiveSessionOptions {
  ephemeralToken: string;
  voice: string;
  systemInstruction: string;
  onStatus: (state: 'connecting' | 'live' | 'closed', detail?: string) => void;
  onGeminiSpeechChunk: (text: string) => void;
  onGeminiTurnComplete: () => void;
  onCapturePhotoRequested: (reason: 'tool' | 'keyword') => Promise<Uint8Array | null>;
  onSpeakingChange?: (speaking: boolean) => void;
  onLog: (msg: string) => void;
}

type LiveSession = Awaited<ReturnType<GoogleGenAI['live']['connect']>>;

export class GeminiLiveBridge {
  private session: LiveSession | null = null;
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;

  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private pcmChunkAccumulator: number[] = [];
  private speaking = false;
  private callbacks: LiveSessionOptions | null = null;

  private rollingUserTranscript = '';
  private lastKeywordCaptureAt = 0;

  public get isActive(): boolean {
    return this.session !== null;
  }

  async start(opts: LiveSessionOptions): Promise<void> {
    if (this.session) {
      this.stop();
    }
    this.callbacks = opts;
    this.pcmChunkAccumulator = [];
    this.rollingUserTranscript = '';
    this.lastKeywordCaptureAt = 0;
    opts.onStatus('connecting', 'Свързване с Gemini 4 Live...');

    // Create & unlock AudioContext synchronously inside user gesture (required on iOS).
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Браузърът не поддържа Web Audio API.');
    }
    const ctx = new AudioCtx();
    this.audioCtx = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Липсва достъп до микрофона (getUserMedia). Провери HTTPS и разрешенията.');
    }
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    const ai = new GoogleGenAI({
      apiKey: opts.ephemeralToken.trim(),
      httpOptions: { apiVersion: 'v1beta' },
    });

    const session = await ai.live.connect({
      model: LIVE_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: opts.voice || 'Kore' },
          },
        },
        systemInstruction: {
          parts: [{ text: opts.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION }],
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'take_glasses_photo',
                description:
                  'Capture a photo from the user smart glasses camera right now. Call this immediately whenever the user asks what you see, asks you to look, read text, identify an object, or says words like виждаш, виж, погледни, снимай, прочети, камера, see, look.',
              },
            ],
          },
        ],
      },
      callbacks: {
        onopen: () => {
          opts.onLog('Gemini 4 Live WebSocket отворен.');
        },
        onmessage: (msg: LiveServerMessage) => {
          this.handleServerMessage(msg);
        },
        onerror: (err: ErrorEvent) => {
          opts.onLog(`Gemini Live грешка: ${err.message || 'WebSocket error'}`);
        },
        onclose: (ev: CloseEvent) => {
          opts.onLog(`Gemini Live затворен (code=${ev.code}${ev.reason ? `, ${ev.reason}` : ''})`);
          this.cleanupLocal(ev.reason || `Код ${ev.code}`);
        },
      },
    });

    this.session = session;
    await this.setupMicCapture(ctx, this.mediaStream);
    opts.onStatus('live', 'AI Mode активен');
  }

  stop(): void {
    const sess = this.session;
    this.session = null;
    if (sess) {
      try {
        sess.close();
      } catch {
        // Ignore double-close errors.
      }
    }
    this.cleanupLocal('Спряно');
  }

  sendImageFrame(jpegBytes: Uint8Array, prompt?: string): void {
    if (!this.session) {
      throw new Error('AI Mode не е активен.');
    }
    this.session.sendRealtimeInput({
      video: { data: bytesToBase64(jpegBytes), mimeType: 'image/jpeg' },
    });
    if (prompt && prompt.trim()) {
      this.session.sendRealtimeInput({ text: prompt.trim() });
    }
  }

  private async setupMicCapture(ctx: AudioContext, stream: MediaStream): Promise<void> {
    const src = ctx.createMediaStreamSource(stream);
    this.sourceNode = src;

    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    this.silentGain = sink;

    const inputRate = ctx.sampleRate;

    if (ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule('/pcm-worklet.js');
        const worklet = new AudioWorkletNode(ctx, 'pcm-capture-processor');
        worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
          this.handleMicFloatFrame(ev.data, inputRate);
        };
        src.connect(worklet);
        worklet.connect(sink);
        this.workletNode = worklet;
        this.callbacks?.onLog(`Микрофон активен (AudioWorklet ${inputRate} Hz -> 16 kHz).`);
        return;
      } catch {
        this.callbacks?.onLog('AudioWorklet недостъпен, ползвам ScriptProcessor.');
      }
    }

    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (ev) => {
      const channel = ev.inputBuffer.getChannelData(0);
      this.handleMicFloatFrame(channel, inputRate);
    };
    src.connect(processor);
    processor.connect(sink);
    this.scriptNode = processor;
    this.callbacks?.onLog(`Микрофон активен (ScriptProcessor ${inputRate} Hz -> 16 kHz).`);
  }

  private handleMicFloatFrame(samples: Float32Array, inputRate: number): void {
    if (!this.session) return;
    const downsampled = downsampleTo16k(samples, inputRate);
    for (let i = 0; i < downsampled.length; i++) {
      this.pcmChunkAccumulator.push(downsampled[i]);
    }
    while (this.pcmChunkAccumulator.length >= 1600) {
      const batch = this.pcmChunkAccumulator.splice(0, 1600);
      const pcmBytes = int16ArrayToBytes(batch);
      try {
        this.session.sendRealtimeInput({
          audio: {
            data: bytesToBase64(pcmBytes),
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      } catch {
        break;
      }
    }
  }

  private handleServerMessage(msg: LiveServerMessage): void {
    if (msg.goAway) {
      this.callbacks?.onLog(`Gemini GoAway (${msg.goAway.timeLeft ?? 'скоро'}).`);
    }

    // Native Gemini 4 Live tool call: model asked to look through the glasses camera!
    if (msg.toolCall?.functionCalls?.length) {
      for (const call of msg.toolCall.functionCalls) {
        if (call.name === 'take_glasses_photo') {
          void this.handleTakePhotoToolCall(call.id, call.name);
        }
      }
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this.clearPlaybackQueue();
      this.callbacks?.onGeminiTurnComplete();
    }

    if (sc.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          this.enqueuePcm24k(base64ToBytes(part.inlineData.data));
        }
      }
    }

    // Real-time speech keyword detection ("виждаш", "виж", "погледни", etc.) to snap immediately.
    if (sc.inputTranscription?.text) {
      this.rollingUserTranscript = (this.rollingUserTranscript + sc.inputTranscription.text).slice(-120);
      const now = Date.now();
      if (
        now - this.lastKeywordCaptureAt >= AUTO_CAPTURE_COOLDOWN_MS &&
        shouldAutoCaptureFromSpeech(this.rollingUserTranscript)
      ) {
        this.lastKeywordCaptureAt = now;
        this.rollingUserTranscript = '';
        this.callbacks?.onLog('Засечена ключова дума за зрение — снимам от очилата!');
        void this.triggerKeywordPhoto();
      }
    }

    if (sc.outputTranscription?.text) {
      this.callbacks?.onGeminiSpeechChunk(sc.outputTranscription.text);
    }

    if (sc.turnComplete) {
      this.rollingUserTranscript = '';
      this.callbacks?.onGeminiTurnComplete();
    }
  }

  private async triggerKeywordPhoto(): Promise<void> {
    if (!this.callbacks || !this.session) return;
    try {
      const jpeg = await this.callbacks.onCapturePhotoRequested('keyword');
      if (jpeg && this.session) {
        this.session.sendRealtimeInput({
          video: { data: bytesToBase64(jpeg), mimeType: 'image/jpeg' },
        });
        this.callbacks.onLog(`Пратена авто-снимка към Gemini Live (${jpeg.length}B).`);
      }
    } catch (err) {
      this.callbacks.onLog(`Авто-снимка грешка: ${String(err)}`);
    }
  }

  private async handleTakePhotoToolCall(callId: string | undefined, name: string): Promise<void> {
    if (!this.callbacks || !this.session) return;
    this.callbacks.onLog('Gemini поиска снимка чрез take_glasses_photo...');
    try {
      const jpeg = await this.callbacks.onCapturePhotoRequested('tool');
      if (!this.session) return;
      if (jpeg) {
        this.session.sendRealtimeInput({
          video: { data: bytesToBase64(jpeg), mimeType: 'image/jpeg' },
        });
        this.session.sendToolResponse({
          functionResponses: [
            {
              id: callId,
              name,
              response: {
                status: 'ok',
                message: 'Снимката от очилата току-що е изпратена. Опиши на глас какво виждаш.',
              },
            },
          ],
        });
      } else {
        this.session.sendToolResponse({
          functionResponses: [
            {
              id: callId,
              name,
              response: {
                status: 'unavailable',
                message: 'Очилата не са свързани по Bluetooth или снимката не успя.',
              },
            },
          ],
        });
      }
    } catch (err) {
      if (!this.session) return;
      this.session.sendToolResponse({
        functionResponses: [
          {
            id: callId,
            name,
            response: {
              status: 'error',
              message: err instanceof Error ? err.message : String(err),
            },
          },
        ],
      });
    }
  }

  private enqueuePcm24k(pcmBytes: Uint8Array): void {
    const ctx = this.audioCtx;
    if (!ctx || pcmBytes.byteLength < 2) return;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }

    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    const buffer = ctx.createBuffer(1, sampleCount, 24000);
    const channel = buffer.getChannelData(0);
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextPlayTime);
    this.nextPlayTime = startAt + buffer.duration;

    this.activeSources.add(source);
    if (!this.speaking) {
      this.speaking = true;
      this.callbacks?.onSpeakingChange?.(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.speaking) {
        this.speaking = false;
        this.callbacks?.onSpeakingChange?.(false);
      }
    };

    source.start(startAt);
  }

  private clearPlaybackQueue(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // Already ended.
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    if (this.speaking) {
      this.speaking = false;
      this.callbacks?.onSpeakingChange?.(false);
    }
  }

  private cleanupLocal(detail: string): void {
    this.clearPlaybackQueue();
    this.session = null;
    this.pcmChunkAccumulator = [];
    this.rollingUserTranscript = '';

    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.scriptNode) {
      this.scriptNode.disconnect();
      this.scriptNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.silentGain) {
      this.silentGain.disconnect();
      this.silentGain = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.callbacks?.onStatus('closed', detail);
  }
}

export async function fetchLiveEphemeralToken(appPin: string): Promise<string> {
  const res = await fetch('/api/live-token', {
    method: 'POST',
    headers: { 'x-app-pin': appPin.trim() },
  });
  const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok || !data.token) {
    throw new Error(data.error || `Грешка от сървъра (${res.status}).`);
  }
  return data.token;
}

export interface VisionSpeechResponse {
  text: string;
  audioBase64?: string;
  audioMimeType?: string;
}

export async function askGeminiVisionWithSpeech(
  appPin: string,
  jpegBytes: Uint8Array,
  voice: string,
  systemInstruction: string
): Promise<VisionSpeechResponse> {
  const res = await fetch('/api/vision', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-app-pin': appPin.trim(),
    },
    body: JSON.stringify({
      imageBase64: bytesToBase64(jpegBytes),
      prompt: 'Опиши кратко на глас какво виждаш на тази снимка от очилата.',
      systemInstruction: systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
      voice,
      speak: true,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as VisionSpeechResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Грешка от сървъра (${res.status}).`);
  }
  return {
    text: data.text || 'Не успях да разчета снимката.',
    audioBase64: data.audioBase64,
    audioMimeType: data.audioMimeType,
  };
}

function downsampleTo16k(input: Float32Array, inputRate: number): number[] {
  const targetRate = 16000;
  if (inputRate === targetRate) {
    const out = new Array<number>(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = floatToInt16(input[i]);
    }
    return out;
  }

  const ratio = inputRate / targetRate;
  const outLen = Math.floor(input.length / ratio);
  const out = new Array<number>(outLen);
  let offset = 0;
  for (let i = 0; i < outLen; i++) {
    const nextOffset = Math.min(input.length, Math.round((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = offset; j < nextOffset; j++) {
      sum += input[j];
      count++;
    }
    out[i] = floatToInt16(count > 0 ? sum / count : 0);
    offset = nextOffset;
  }
  return out;
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

function int16ArrayToBytes(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i], true);
  }
  return bytes;
}
