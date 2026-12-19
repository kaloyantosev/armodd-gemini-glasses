// Official @google/genai wrapper for Gemini 4 Live (blocking photo & weather tools) and spoken photo replies.
import { Behavior, GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { base64ToBytes, bytesToBase64, shouldAutoCaptureFromSpeech } from './protocol';

export const LIVE_MODEL = 'gemini-4-live';
export const VISION_MODEL = 'gemini-4-hydrogen';

export const PRESET_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede'] as const;
export type PresetVoice = (typeof PRESET_VOICES)[number];

export const DEFAULT_SYSTEM_INSTRUCTION =
  'Ти си гласов AI асистент в умни очила. Отговаряй кратко, ясно и директно на езика на потребителя (по подразбиране български). ' +
  'КРИТИЧНО ПРАВИЛО ЗА КАМЕРАТА: НИКОГА не отговаряй веднага на въпроси какво виждаш, какво има пред потребителя, какво пише или какво държи, преди да си получил нова снимка. ' +
  'Щом чуеш думи като „виждаш“, „виж“, „погледни“, „снимай“, „прочети“, „камера“, „какво е това“, „see“, „look“, ВЕДНАГА извикай take_glasses_photo без да говориш преди това и изчакай снимката да пристигне. ' +
  'Никога не казвай, че нямаш камера, и не гадай. ' +
  'За въпроси за времето или къде се намира потребителят използвай предоставената локация/време или извикай get_weather.';

const AUTO_CAPTURE_COOLDOWN_MS = 6000;

export interface WeatherContext {
  city: string;
  country: string;
  timezone: string;
  tempC: number;
  feelsLikeC: number;
  humidityPct: number;
  windKmh: number;
  condition: string;
  summary: string;
}

export interface LiveSessionOptions {
  ephemeralToken: string;
  voice: string;
  systemInstruction: string;
  weatherSummary?: string;
  audioCtx?: AudioContext | null;
  onStatus: (state: 'connecting' | 'live' | 'closed', detail?: string) => void;
  onGeminiSpeechChunk: (text: string) => void;
  onGeminiTurnComplete: () => void;
  onCapturePhotoRequested: (reason: 'tool' | 'keyword') => Promise<Uint8Array | null>;
  onWeatherRequested: () => Promise<WeatherContext | null>;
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
  private waitingForKeywordPhoto = false;
  private toolHandledCurrentCapture = false;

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
    this.waitingForKeywordPhoto = false;
    this.toolHandledCurrentCapture = false;
    opts.onStatus('connecting', 'Свързване с Gemini 4 Live...');

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Браузърът не поддържа Web Audio API.');
    }
    const ctx = opts.audioCtx && opts.audioCtx.state !== 'closed' ? opts.audioCtx : new AudioCtx();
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

    const fullInstruction = buildLiveSystemInstruction(opts.systemInstruction, opts.weatherSummary);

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
          parts: [{ text: fullInstruction }],
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'take_glasses_photo',
                behavior: Behavior.BLOCKING,
                description:
                  'Capture a live photo from the smart glasses camera and wait until the image arrives before speaking. MUST be called before answering any question about what you see, objects, text, or words like виждаш, виж, погледни, снимай, прочети, камера, see, look.',
              },
              {
                name: 'get_weather',
                behavior: Behavior.BLOCKING,
                description:
                  'Get the user current GPS city, local time, current temperature, weather conditions, and forecast for today and tomorrow.',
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
      this.session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: prompt.trim() }] }],
        turnComplete: true,
      });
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

    if (msg.toolCall?.functionCalls?.length) {
      for (const call of msg.toolCall.functionCalls) {
        if (call.name === 'take_glasses_photo') {
          this.toolHandledCurrentCapture = true;
          this.waitingForKeywordPhoto = false;
          void this.handleTakePhotoToolCall(call.id, call.name);
        } else if (call.name === 'get_weather') {
          void this.handleWeatherToolCall(call.id, call.name);
        }
      }
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this.clearPlaybackQueue();
      this.callbacks?.onGeminiTurnComplete();
    }

    // While waiting for a keyword-triggered BLE photo, suppress premature audio/text replies
    // until the actual photo lands and interrupts the turn.
    const suppressPremature = this.waitingForKeywordPhoto && !this.toolHandledCurrentCapture;

    if (sc.modelTurn?.parts && !suppressPremature) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          this.enqueuePcm24k(base64ToBytes(part.inlineData.data));
        }
      }
    }

    if (sc.inputTranscription?.text) {
      this.rollingUserTranscript = (this.rollingUserTranscript + sc.inputTranscription.text).slice(-120);
      const now = Date.now();
      if (
        now - this.lastKeywordCaptureAt >= AUTO_CAPTURE_COOLDOWN_MS &&
        shouldAutoCaptureFromSpeech(this.rollingUserTranscript)
      ) {
        this.lastKeywordCaptureAt = now;
        this.rollingUserTranscript = '';
        this.toolHandledCurrentCapture = false;
        this.waitingForKeywordPhoto = true;
        this.clearPlaybackQueue();
        this.callbacks?.onLog('Засечена ключова дума за зрение — задържам отговора до снимката...');
        void this.triggerKeywordPhoto();
      }
    }

    if (sc.outputTranscription?.text && !suppressPremature) {
      this.callbacks?.onGeminiSpeechChunk(sc.outputTranscription.text);
    }

    if (sc.turnComplete && !suppressPremature) {
      this.rollingUserTranscript = '';
      this.callbacks?.onGeminiTurnComplete();
    }
  }

  private async triggerKeywordPhoto(): Promise<void> {
    if (!this.callbacks || !this.session) {
      this.waitingForKeywordPhoto = false;
      return;
    }
    try {
      const jpeg = await this.callbacks.onCapturePhotoRequested('keyword');
      if (!this.session) return;

      // If Gemini already invoked the BLOCKING tool call, let handleTakePhotoToolCall deliver it once.
      if (this.toolHandledCurrentCapture) {
        return;
      }

      this.waitingForKeywordPhoto = false;
      this.clearPlaybackQueue();
      if (jpeg) {
        this.session.sendRealtimeInput({
          video: { data: bytesToBase64(jpeg), mimeType: 'image/jpeg' },
        });
        await waitMs(150);
        if (!this.session) return;
        // Unconditionally interrupts any premature turn and forces Gemini to describe the fresh photo.
        this.session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: 'Току-що пристигна снимката от очилата за въпроса ми. Разгледай я и отговори кратко на глас.',
                },
              ],
            },
          ],
          turnComplete: true,
        });
        this.callbacks.onLog(`Снимката е пратена и отговорът е пуснат (${jpeg.length}B).`);
      }
    } catch (err) {
      this.waitingForKeywordPhoto = false;
      this.callbacks.onLog(`Авто-снимка грешка: ${String(err)}`);
    }
  }

  private async handleTakePhotoToolCall(callId: string | undefined, name: string): Promise<void> {
    if (!this.callbacks || !this.session) return;
    this.callbacks.onLog('Gemini чака снимка (BLOCKING take_glasses_photo)...');
    try {
      const jpeg = await this.callbacks.onCapturePhotoRequested('tool');
      if (!this.session) return;
      if (jpeg) {
        this.session.sendRealtimeInput({
          video: { data: bytesToBase64(jpeg), mimeType: 'image/jpeg' },
        });
        await waitMs(150);
        if (!this.session) return;
        this.session.sendToolResponse({
          functionResponses: [
            {
              id: callId,
              name,
              response: {
                output:
                  'Снимката от очилата току-що пристигна във видео потока. Сега я разгледай внимателно и отговори на глас на потребителя.',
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
                error: 'Очилата не са свързани по Bluetooth или снимката не успя.',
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
              error: err instanceof Error ? err.message : String(err),
            },
          },
        ],
      });
    } finally {
      this.waitingForKeywordPhoto = false;
    }
  }

  private async handleWeatherToolCall(callId: string | undefined, name: string): Promise<void> {
    if (!this.callbacks || !this.session) return;
    this.callbacks.onLog('Gemini поиска локация и време (BLOCKING get_weather)...');
    try {
      const weather = await this.callbacks.onWeatherRequested();
      if (!this.session) return;
      if (weather) {
        this.session.sendToolResponse({
          functionResponses: [
            {
              id: callId,
              name,
              response: { output: weather.summary },
            },
          ],
        });
      } else {
        this.session.sendToolResponse({
          functionResponses: [
            {
              id: callId,
              name,
              response: { error: 'Локацията не е разрешена на телефона.' },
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
            response: { error: err instanceof Error ? err.message : String(err) },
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
    this.waitingForKeywordPhoto = false;
    this.toolHandledCurrentCapture = false;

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

function buildLiveSystemInstruction(base: string, weatherSummary?: string): string {
  const nowStr = new Date().toLocaleString('bg-BG', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
  const lines = [base || DEFAULT_SYSTEM_INSTRUCTION, `Текуща дата и час: ${nowStr}.`];
  if (weatherSummary) {
    lines.push(`Актуална локация и време на потребителя: ${weatherSummary}`);
  }
  return lines.join('\n');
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

export async function fetchWeatherByCoords(
  appPin: string,
  lat: number,
  lon: number
): Promise<WeatherContext> {
  const res = await fetch('/api/weather', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-app-pin': appPin.trim(),
    },
    body: JSON.stringify({ lat, lon }),
  });
  const data = (await res.json().catch(() => ({}))) as WeatherContext & { error?: string };
  if (!res.ok || !data.summary) {
    throw new Error(data.error || `Грешка при времето (${res.status}).`);
  }
  return data;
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

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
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
