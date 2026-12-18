// Official @google/genai wrapper for Gemini 4 Live (voice + glasses vision) and quick vision Q&A.
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { base64ToBytes, bytesToBase64 } from './protocol';

export const LIVE_MODEL = 'gemini-4-live';
export const VISION_MODEL = 'gemini-4-hydrogen';

export const PRESET_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede'] as const;
export type PresetVoice = (typeof PRESET_VOICES)[number];

export const DEFAULT_SYSTEM_INSTRUCTION =
  'Ти си гласов AI асистент в умни очила. Отговаряй кратко, ясно и директно на езика на потребителя (по подразбиране български). Когато получиш снимка от очилата, опиши най-важното в 1–3 кратки изречения, освен ако не ти поискат детайли.';

export interface LiveSessionOptions {
  ephemeralToken: string;
  voice: string;
  systemInstruction: string;
  onStatus: (state: 'connecting' | 'live' | 'closed', detail?: string) => void;
  onTranscript: (role: 'user' | 'gemini', text: string) => void;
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
  private muted = false;
  private speaking = false;
  private callbacks: LiveSessionOptions | null = null;

  public get isActive(): boolean {
    return this.session !== null;
  }

  public get isMuted(): boolean {
    return this.muted;
  }

  async start(opts: LiveSessionOptions): Promise<void> {
    if (this.session) {
      this.stop();
    }
    this.callbacks = opts;
    this.muted = false;
    this.pcmChunkAccumulator = [];
    opts.onStatus('connecting', 'Свързване с Gemini 4 Live...');

    // Create & unlock AudioContext synchronously inside the user tap gesture (required on iOS).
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

    // Request mic audio (on iPhone paired with ARMODD glasses, iOS routes Bluetooth HFP mic + speaker).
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
    opts.onStatus('live', 'Gemini 4 Live активен');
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

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted && this.session) {
      try {
        this.session.sendRealtimeInput({ audioStreamEnd: true });
      } catch {
        // Ignore if closing.
      }
    }
  }

  sendText(text: string): void {
    if (!this.session) {
      throw new Error('Gemini Live сесията не е активна.');
    }
    const clean = text.trim();
    if (!clean) return;
    this.session.sendRealtimeInput({ text: clean });
    this.callbacks?.onTranscript('user', clean);
  }

  sendImageFrame(jpegBytes: Uint8Array, prompt?: string): void {
    if (!this.session) {
      throw new Error('Gemini Live сесията не е активна.');
    }
    const b64 = bytesToBase64(jpegBytes);
    this.session.sendRealtimeInput({
      video: { data: b64, mimeType: 'image/jpeg' },
    });
    if (prompt && prompt.trim()) {
      this.session.sendRealtimeInput({ text: prompt.trim() });
    }
  }

  private async setupMicCapture(ctx: AudioContext, stream: MediaStream): Promise<void> {
    const src = ctx.createMediaStreamSource(stream);
    this.sourceNode = src;

    // Silent sink keeps audio graph active without playing mic echo locally.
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
        this.callbacks?.onLog(`Микрофон активен чрез AudioWorklet (${inputRate} Hz -> 16 kHz PCM).`);
        return;
      } catch {
        this.callbacks?.onLog('AudioWorklet недостъпен, превключване към ScriptProcessor fallback.');
      }
    }

    // Fallback for older iOS WKWebView / Bluefy builds without AudioWorklet support.
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (ev) => {
      const channel = ev.inputBuffer.getChannelData(0);
      this.handleMicFloatFrame(channel, inputRate);
    };
    src.connect(processor);
    processor.connect(sink);
    this.scriptNode = processor;
    this.callbacks?.onLog(`Микрофон активен чрез ScriptProcessor (${inputRate} Hz -> 16 kHz PCM).`);
  }

  private handleMicFloatFrame(samples: Float32Array, inputRate: number): void {
    if (!this.session || this.muted) return;
    const downsampled = downsampleTo16k(samples, inputRate);
    for (let i = 0; i < downsampled.length; i++) {
      this.pcmChunkAccumulator.push(downsampled[i]);
    }
    // Send ~100ms chunks (1600 samples at 16 kHz = 3200 bytes PCM16 LE).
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
      this.callbacks?.onLog(`Gemini GoAway (${msg.goAway.timeLeft ?? 'скоро'}): рестартирай сесията при прекъсване.`);
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this.clearPlaybackQueue();
    }

    // Process ALL parts in each model turn event.
    if (sc.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          this.enqueuePcm24k(base64ToBytes(part.inlineData.data));
        }
      }
    }

    if (sc.inputTranscription?.text) {
      this.callbacks?.onTranscript('user', sc.inputTranscription.text);
    }

    if (sc.outputTranscription?.text) {
      this.callbacks?.onTranscript('gemini', sc.outputTranscription.text);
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

export async function askGeminiVision(
  appPin: string,
  jpegBytes: Uint8Array,
  prompt: string,
  systemInstruction: string
): Promise<string> {
  const res = await fetch('/api/vision', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-app-pin': appPin.trim(),
    },
    body: JSON.stringify({
      imageBase64: bytesToBase64(jpegBytes),
      prompt: prompt || 'Какво виждаш на тази снимка? Отговори кратко.',
      systemInstruction: systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Грешка от сървъра (${res.status}).`);
  }
  return data.text || 'Няма текстов отговор от Gemini.';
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
