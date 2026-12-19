import './style.css';
import { HeyCyanBleClient, isWebBluetoothAvailable } from './ble';
import {
  DEFAULT_SYSTEM_INSTRUCTION,
  GeminiLiveBridge,
  PRESET_VOICES,
  type WeatherContext,
  askGeminiVisionWithSpeech,
  fetchLiveEphemeralToken,
  fetchWeatherByCoords,
} from './gemini';
import { base64ToBytes } from './protocol';

const STORAGE_KEY_PIN = 'armodd_app_pin';
const STORAGE_KEY_VOICE = 'armodd_gemini_voice';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
};

const locBadge = $<HTMLButtonElement>('loc-badge');
const bleBadge = $<HTMLSpanElement>('ble-badge');
const battBadge = $<HTMLSpanElement>('battery-badge');
const aiBadge = $<HTMLSpanElement>('ai-badge');
const bluefyBanner = $<HTMLElement>('bluefy-banner');
const copyUrlBtn = $<HTMLButtonElement>('copy-url-btn');

const bleBtn = $<HTMLButtonElement>('ble-btn');
const aiModeBtn = $<HTMLButtonElement>('ai-mode-btn');
const photoBtn = $<HTMLButtonElement>('photo-btn');
const videoBtn = $<HTMLButtonElement>('video-btn');
const statusLine = $<HTMLParagraphElement>('status-line');

const historyList = $<HTMLDivElement>('history-list');
const clearHistoryBtn = $<HTMLButtonElement>('clear-history-btn');

const settingsDetails = $<HTMLDetailsElement>('settings-details');
const pinInput = $<HTMLInputElement>('pin-input');
const savePinBtn = $<HTMLButtonElement>('save-pin-btn');
const voiceSelect = $<HTMLSelectElement>('voice-select');
const bleLogEl = $<HTMLPreElement>('ble-log');
const copyLogBtn = $<HTMLButtonElement>('copy-log-btn');

let videoRecording = false;
let inFlightCapture: Promise<Uint8Array | null> | null = null;
let activeHistoryTextEl: HTMLDivElement | null = null;
let speechCtx: AudioContext | null = null;
let currentSpeechSource: AudioBufferSourceNode | null = null;
let cachedWeather: WeatherContext | null = null;
let cachedWeatherAt = 0;

function requestBrowserCoords(timeoutMs = 5000): Promise<{ lat: number; lon: number }> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('Браузърът не поддържа геолокация.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => reject(new Error(err.message || 'Отказан достъп до локация.')),
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 5 * 60 * 1000 }
    );
  });
}

async function ensureWeatherContext(forceRefresh = false): Promise<WeatherContext | null> {
  const freshEnough = cachedWeather && Date.now() - cachedWeatherAt < 10 * 60 * 1000;
  if (!forceRefresh && freshEnough) return cachedWeather;

  const pin = pinInput.value.trim();
  if (!pin) return null;

  locBadge.textContent = '📍 ...';
  locBadge.className = 'badge badge-btn busy';
  try {
    const { lat, lon } = await requestBrowserCoords(5000);
    const weather = await fetchWeatherByCoords(pin, lat, lon);
    cachedWeather = weather;
    cachedWeatherAt = Date.now();
    locBadge.textContent = `📍 ${weather.city} · ${weather.tempC}°C`;
    locBadge.className = 'badge badge-btn on';
    appendLog(`Локация/време: ${weather.summary}`);
    return weather;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`Локация недостъпна: ${msg}`);
    locBadge.textContent = '📍 Локация';
    locBadge.className = 'badge badge-btn off';
    return cachedWeather;
  }
}

function setStatus(text: string): void {
  statusLine.textContent = text;
}

function appendLog(msg: string): void {
  const ts = new Date().toTimeString().slice(0, 8);
  bleLogEl.textContent = (bleLogEl.textContent + `[${ts}] ${msg}\n`).slice(-12000);
  bleLogEl.scrollTop = bleLogEl.scrollHeight;
}

function appendHistoryEntry(text: string, streaming = false): void {
  const empty = historyList.querySelector('.empty');
  if (empty) empty.remove();

  if (streaming && activeHistoryTextEl) {
    activeHistoryTextEl.textContent += text;
    historyList.scrollTop = 0;
    return;
  }

  const clean = streaming ? text : text.trim();
  if (!clean) return;

  const entry = document.createElement('div');
  entry.className = 'entry';

  const timeEl = document.createElement('div');
  timeEl.className = 'entry-time';
  timeEl.textContent = new Date().toTimeString().slice(0, 5);

  const textEl = document.createElement('div');
  textEl.className = 'entry-text';
  textEl.textContent = clean;

  entry.append(timeEl, textEl);
  historyList.prepend(entry);
  historyList.scrollTop = 0;

  activeHistoryTextEl = streaming ? textEl : null;
}

function finishHistoryTurn(): void {
  activeHistoryTextEl = null;
}

function getAppPin(): string {
  const pin = pinInput.value.trim();
  if (!pin) {
    settingsDetails.open = true;
    pinInput.focus();
    throw new Error('Въведи PIN в Настройки долу.');
  }
  return pin;
}

// Unlock AudioContext synchronously during user tap so iOS/Bluefy allows playback after async BLE.
function unlockSpeechAudio(): AudioContext | null {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!speechCtx || speechCtx.state === 'closed') {
    speechCtx = new AudioCtx();
  }
  if (speechCtx.state === 'suspended') {
    void speechCtx.resume();
  }
  return speechCtx;
}

async function playSpokenAudio(audioBase64: string | undefined, fallbackText: string): Promise<void> {
  if (audioBase64) {
    const ctx = unlockSpeechAudio();
    if (ctx) {
      try {
        if (currentSpeechSource) {
          try {
            currentSpeechSource.stop();
          } catch {
            // Already stopped.
          }
        }
        const bytes = base64ToBytes(audioBase64);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const decoded = await ctx.decodeAudioData(copy.buffer);
        const src = ctx.createBufferSource();
        src.buffer = decoded;
        src.connect(ctx.destination);
        currentSpeechSource = src;
        void ble.notifyAiSpeaking(true);
        src.onended = () => {
          if (currentSpeechSource === src) currentSpeechSource = null;
          void ble.notifyAiSpeaking(false);
        };
        src.start(0);
        return;
      } catch (err) {
        appendLog(`Audio decode fallback: ${String(err)}`);
      }
    }
  }

  // Fallback to browser TTS if server audio unavailable.
  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(fallbackText);
      u.lang = 'bg-BG';
      window.speechSynthesis.speak(u);
    } catch {
      // Ignore if restricted.
    }
  }
}

function updateButtons(): void {
  bleBtn.textContent = ble.connected ? '🔌 Разкачи Bluetooth' : '🔵 Свържи Bluetooth';
  bleBtn.className = `btn ${ble.connected ? 'danger' : 'secondary'}`;
  bleBtn.disabled = !isWebBluetoothAvailable();

  const aiOn = live.isActive;
  aiModeBtn.textContent = aiOn ? '⏹ Спри AI Mode' : '⚡ AI Mode';
  aiModeBtn.className = `btn hero ${aiOn ? 'danger' : 'accent'}`;

  videoBtn.textContent = videoRecording ? '⏹ Стоп видео' : '🎥 Видео';
  videoBtn.className = `btn ${videoRecording ? 'danger' : 'secondary'}`;
}

const live = new GeminiLiveBridge();

const ble = new HeyCyanBleClient({
  onLog: appendLog,
  onStatus: (connected, deviceName) => {
    bleBadge.textContent = connected ? `BLE: ${deviceName || 'ОК'}` : 'BLE: Изкл.';
    bleBadge.className = `badge ${connected ? 'on' : 'off'}`;
    if (!connected) {
      battBadge.classList.add('hidden');
      videoRecording = false;
    }
    updateButtons();
  },
  onBattery: ({ level, charging }) => {
    battBadge.textContent = `${charging ? '⚡' : '🔋'} ${level}%`;
    battBadge.className = 'badge on';
    battBadge.classList.remove('hidden');
  },
  onAiButton: () => {
    void handlePhotoFlow(true);
  },
  onMicButton: (active) => {
    if (active && !live.isActive && pinInput.value.trim()) {
      void startAiMode();
    }
  },
  onWifiInfo: () => {},
});

// Deduplicates simultaneous keyword + Gemini tool photo captures into a single BLE snap.
async function captureSharedPhoto(hardwareAlreadySnapped = false): Promise<Uint8Array | null> {
  if (!ble.connected) return null;
  if (inFlightCapture) return inFlightCapture;

  const task = (async () => {
    photoBtn.disabled = true;
    try {
      const onProgress = (done: number, total: number) => {
        setStatus(`Свалям снимка ${done}/${total}...`);
      };
      if (hardwareAlreadySnapped) {
        setStatus('Свалям снимка от очилата...');
        return await ble.downloadThumbnail(onProgress);
      }
      setStatus('Снимам от очилата...');
      return await ble.captureAiPhoto(0x02, onProgress);
    } finally {
      photoBtn.disabled = false;
      inFlightCapture = null;
    }
  })();

  inFlightCapture = task;
  return task;
}

async function handlePhotoFlow(hardwareAlreadySnapped = false): Promise<void> {
  try {
    const appPin = getAppPin();
    if (!ble.connected) {
      setStatus('Свързване на очилата...');
      await ble.connect();
    }

    const jpeg = await captureSharedPhoto(hardwareAlreadySnapped);
    if (!jpeg) {
      setStatus('Очилата не върнаха снимка.');
      return;
    }

    // In AI Mode: send frame straight into Gemini 4 Live so it speaks natively over glasses audio.
    if (live.isActive) {
      live.sendImageFrame(jpeg, 'Опиши кратко на глас какво виждаш на тази снимка.');
      setStatus('Gemini анализира снимката...');
      return;
    }

    // Outside AI Mode: analyze + generate Gemini TTS audio and speak aloud (log only spoken answer in History).
    setStatus('Gemini анализира и изговаря...');
    aiBadge.textContent = 'AI: Говори...';
    aiBadge.className = 'badge busy';
    try {
      const res = await askGeminiVisionWithSpeech(
        appPin,
        jpeg,
        voiceSelect.value,
        DEFAULT_SYSTEM_INSTRUCTION
      );
      appendHistoryEntry(res.text);
      await playSpokenAudio(res.audioBase64, res.text);
      setStatus('Готово.');
    } finally {
      aiBadge.textContent = live.isActive ? 'AI: Live' : 'AI: Изкл.';
      aiBadge.className = `badge ${live.isActive ? 'on' : 'off'}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`Снимка грешка: ${msg}`);
    setStatus(`Грешка: ${msg}`);
  }
}

async function startAiMode(preUnlockedCtx?: AudioContext | null): Promise<void> {
  if (live.isActive) return;
  aiModeBtn.disabled = true;
  try {
    const appPin = getAppPin();
    if (!ble.connected && isWebBluetoothAvailable()) {
      setStatus('Свързване на очилата по BLE...');
      await ble.connect();
    }

    setStatus('Зареждам локация и време...');
    aiBadge.textContent = 'AI: Свързва...';
    aiBadge.className = 'badge busy';

    const [ephemeralToken, weather] = await Promise.all([
      fetchLiveEphemeralToken(appPin),
      ensureWeatherContext(false),
    ]);
    await live.start({
      ephemeralToken,
      voice: voiceSelect.value,
      systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
      weatherSummary: weather?.summary,
      audioCtx: preUnlockedCtx,
      onLog: appendLog,
      onStatus: (state, detail) => {
        if (state === 'live') {
          aiBadge.textContent = 'AI: Live';
          aiBadge.className = 'badge on';
          setStatus('AI Mode активен — кажи „Какво виждаш?“ или питай за времето.');
        } else if (state === 'connecting') {
          aiBadge.textContent = 'AI: Свързва...';
          aiBadge.className = 'badge busy';
        } else {
          aiBadge.textContent = 'AI: Изкл.';
          aiBadge.className = 'badge off';
          finishHistoryTurn();
          setStatus(detail && detail !== 'Спряно' ? `AI Mode спря: ${detail}` : 'AI Mode спрян.');
        }
        aiModeBtn.disabled = false;
        updateButtons();
      },
      onGeminiSpeechChunk: (chunk) => appendHistoryEntry(chunk, true),
      onGeminiTurnComplete: () => {
        finishHistoryTurn();
        if (live.isActive) {
          setStatus('AI Mode активен — слуша...');
        }
      },
      onCapturePhotoRequested: async (reason) => {
        setStatus(reason === 'keyword' ? 'Чух „виждаш“ — снимам...' : 'Gemini снима от очилата...');
        const jpeg = await captureSharedPhoto(false);
        if (jpeg && live.isActive) {
          setStatus('Gemini анализира снимката...');
        }
        return jpeg;
      },
      onWeatherRequested: async () => ensureWeatherContext(true),
      onSpeakingChange: (speaking) => {
        void ble.notifyAiSpeaking(speaking);
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`AI Mode грешка: ${msg}`);
    setStatus(`Грешка: ${msg}`);
    aiBadge.textContent = 'AI: Изкл.';
    aiBadge.className = 'badge off';
    aiModeBtn.disabled = false;
    updateButtons();
  }
}

// ── Init ──────────────────────────────────────────────────────────────────────

localStorage.removeItem('armodd_gemini_api_key');

for (const v of PRESET_VOICES) {
  const opt = document.createElement('option');
  opt.value = v;
  opt.textContent = v;
  voiceSelect.appendChild(opt);
}

const savedPin = localStorage.getItem(STORAGE_KEY_PIN) || '';
if (savedPin) {
  pinInput.value = savedPin;
  settingsDetails.open = false;
}
voiceSelect.value = localStorage.getItem(STORAGE_KEY_VOICE) || 'Kore';

if (!isWebBluetoothAvailable()) {
  bluefyBanner.classList.remove('hidden');
  appendLog('Web Bluetooth не е наличен — отвори в Bluefy на iOS.');
}

// ── Events ────────────────────────────────────────────────────────────────────

locBadge.addEventListener('click', () => {
  if (!pinInput.value.trim()) {
    settingsDetails.open = true;
    setStatus('Първо въведи PIN, после натисни Локация.');
    return;
  }
  void ensureWeatherContext(true).then((w) => {
    if (w) setStatus(w.summary);
  });
});

bleBtn.addEventListener('click', async () => {
  if (ble.connected) {
    ble.disconnect();
    setStatus('Очилата са разкачени.');
    return;
  }
  bleBtn.disabled = true;
  bleBtn.textContent = 'Свързване...';
  setStatus('Търсене на очилата по Bluetooth...');
  try {
    await ble.connect();
    setStatus('Очилата са свързани. Натисни AI Mode или Снимка.');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`BLE грешка: ${msg}`);
    setStatus(`BLE грешка: ${msg}`);
  } finally {
    updateButtons();
  }
});

aiModeBtn.addEventListener('click', () => {
  if (live.isActive) {
    live.stop();
    updateButtons();
    return;
  }
  // Unlock AudioContext synchronously on tap before BLE/GPS prompts so iOS never blocks speech.
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const unlocked = AudioCtx ? new AudioCtx() : null;
  if (unlocked && unlocked.state === 'suspended') {
    void unlocked.resume();
  }
  void startAiMode(unlocked);
});

photoBtn.addEventListener('click', () => {
  unlockSpeechAudio();
  void handlePhotoFlow(false);
});

videoBtn.addEventListener('click', async () => {
  videoBtn.disabled = true;
  try {
    if (!ble.connected) {
      setStatus('Свързване на очилата...');
      await ble.connect();
    }
    if (!videoRecording) {
      await ble.startVideo();
      videoRecording = true;
      setStatus('Записва видео на очилата...');
    } else {
      await ble.stopVideo();
      videoRecording = false;
      setStatus('Видеото е спряно и запазено на очилата.');
    }
    updateButtons();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`Видео грешка: ${msg}`);
    setStatus(`Грешка: ${msg}`);
  } finally {
    videoBtn.disabled = false;
  }
});

clearHistoryBtn.addEventListener('click', () => {
  historyList.innerHTML = '<p class="empty">Тук ще се записва какво е казал Gemini.</p>';
  activeHistoryTextEl = null;
});

savePinBtn.addEventListener('click', () => {
  const pin = pinInput.value.trim();
  if (pin) {
    localStorage.setItem(STORAGE_KEY_PIN, pin);
    settingsDetails.open = false;
    setStatus('PIN запазен.');
  } else {
    localStorage.removeItem(STORAGE_KEY_PIN);
    setStatus('PIN изтрит.');
  }
});

voiceSelect.addEventListener('change', () => {
  localStorage.setItem(STORAGE_KEY_VOICE, voiceSelect.value);
});

copyUrlBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    copyUrlBtn.textContent = 'Копирано!';
    window.setTimeout(() => {
      copyUrlBtn.textContent = 'Копирай линка';
    }, 1500);
  } catch {
    setStatus(`Копирай ръчно: ${window.location.href}`);
  }
});

copyLogBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(bleLogEl.textContent || '');
    copyLogBtn.textContent = 'Копирано!';
    window.setTimeout(() => {
      copyLogBtn.textContent = 'Копирай лога';
    }, 1500);
  } catch {
    appendLog('Неуспешно копиране.');
  }
});

updateButtons();
