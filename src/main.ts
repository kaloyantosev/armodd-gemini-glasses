import './style.css';
import { HeyCyanBleClient, isWebBluetoothAvailable } from './ble';
import {
  DEFAULT_SYSTEM_INSTRUCTION,
  GeminiLiveBridge,
  PRESET_VOICES,
  askGeminiVision,
  fetchLiveEphemeralToken,
} from './gemini';

const STORAGE_KEY_PIN = 'armodd_app_pin';
const STORAGE_KEY_VOICE = 'armodd_gemini_voice';
const STORAGE_KEY_PROMPT = 'armodd_gemini_sys_prompt';
const STORAGE_KEY_SILENT = 'armodd_silent_reply';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
};

const bleBadge = $<HTMLSpanElement>('ble-badge');
const battBadge = $<HTMLSpanElement>('battery-badge');
const liveBadge = $<HTMLSpanElement>('live-badge');
const bluefyBanner = $<HTMLElement>('bluefy-banner');
const copyUrlBtn = $<HTMLButtonElement>('copy-url-btn');
const settingsDetails = $<HTMLDetailsElement>('settings-details');
const pinInput = $<HTMLInputElement>('pin-input');
const savePinBtn = $<HTMLButtonElement>('save-pin-btn');
const voiceSelect = $<HTMLSelectElement>('voice-select');
const autoBtnToggle = $<HTMLInputElement>('auto-btn-toggle');
const silentReplyToggle = $<HTMLInputElement>('silent-reply-toggle');
const sysPromptInput = $<HTMLTextAreaElement>('sys-prompt-input');

const aiModeBtn = $<HTMLButtonElement>('ai-mode-btn');
const bleBtn = $<HTMLButtonElement>('ble-btn');
const liveBtn = $<HTMLButtonElement>('live-btn');
const aiPhotoBtn = $<HTMLButtonElement>('ai-photo-btn');
const muteBtn = $<HTMLButtonElement>('mute-btn');
const photoBtn = $<HTMLButtonElement>('photo-btn');
const videoStartBtn = $<HTMLButtonElement>('video-start-btn');
const videoStopBtn = $<HTMLButtonElement>('video-stop-btn');
const findBtn = $<HTMLButtonElement>('find-btn');
const battBtn = $<HTMLButtonElement>('batt-btn');
const fallbackPhotoInput = $<HTMLInputElement>('fallback-photo-input');

const photoCard = $<HTMLElement>('photo-card');
const previewImg = $<HTMLImageElement>('preview-img');
const photoMeta = $<HTMLSpanElement>('photo-meta');
const transcriptEl = $<HTMLDivElement>('transcript');
const clearChatBtn = $<HTMLButtonElement>('clear-chat-btn');
const textForm = $<HTMLFormElement>('text-form');
const textInput = $<HTMLInputElement>('text-input');
const bleLogEl = $<HTMLPreElement>('ble-log');
const copyLogBtn = $<HTMLButtonElement>('copy-log-btn');

let lastPhotoUrl: string | null = null;
let lastPhotoBytes: Uint8Array | null = null;
let busyAiPhoto = false;
let lastMsgRole: 'user' | 'gemini' | 'system' | null = null;
let lastMsgNode: HTMLDivElement | null = null;

function appendLog(msg: string): void {
  const ts = new Date().toTimeString().slice(0, 8);
  const line = `[${ts}] ${msg}\n`;
  bleLogEl.textContent = (bleLogEl.textContent + line).slice(-12000);
  bleLogEl.scrollTop = bleLogEl.scrollHeight;
}

function appendMessage(role: 'user' | 'gemini' | 'system', text: string, streamAppend = false): void {
  const empty = transcriptEl.querySelector('.empty');
  if (empty) empty.remove();

  // Merge streaming transcript fragments from the same speaker into one bubble.
  if (streamAppend && lastMsgRole === role && lastMsgNode) {
    lastMsgNode.textContent += text;
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
    return;
  }

  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.textContent = text;
  transcriptEl.appendChild(div);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  lastMsgRole = role;
  lastMsgNode = div;
}

function showPhoto(jpegBytes: Uint8Array, sourceLabel: string): void {
  lastPhotoBytes = jpegBytes;
  if (lastPhotoUrl) URL.revokeObjectURL(lastPhotoUrl);
  const blob = new Blob([new Uint8Array(jpegBytes)], { type: 'image/jpeg' });
  lastPhotoUrl = URL.createObjectURL(blob);
  previewImg.src = lastPhotoUrl;
  photoMeta.textContent = `${sourceLabel} · ${(jpegBytes.length / 1024).toFixed(1)} KB`;
  photoCard.classList.remove('hidden');
}

function getAppPin(): string {
  const pin = pinInput.value.trim();
  if (!pin) {
    settingsDetails.open = true;
    pinInput.focus();
    throw new Error('Първо въведи твоя APP_PIN в Настройки.');
  }
  return pin;
}

function setBleControlsEnabled(enabled: boolean): void {
  aiPhotoBtn.disabled = !enabled || busyAiPhoto;
  photoBtn.disabled = !enabled;
  videoStartBtn.disabled = !enabled;
  videoStopBtn.disabled = !enabled;
  findBtn.disabled = !enabled;
  battBtn.disabled = !enabled;
}

function speakTextFallback(text: string): void {
  if (!('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'bg-BG';
    window.speechSynthesis.speak(u);
  } catch {
    // Ignore if speechSynthesis is restricted.
  }
}

const live = new GeminiLiveBridge();

function updateAiModeButton(): void {
  const running = ble.connected && live.isActive;
  aiModeBtn.textContent = running
    ? '⏹ Спри AI режим'
    : ble.connected
      ? '⚡ Включи AI режим (Gemini Live)'
      : '⚡ Включи AI режим (Очила + Gemini)';
  aiModeBtn.className = `btn ${running ? 'danger' : 'accent'}`;
}

const ble = new HeyCyanBleClient({
  onLog: appendLog,
  onStatus: (connected, deviceName) => {
    bleBadge.textContent = connected ? `BLE: ${deviceName || 'ОК'}` : 'BLE: Изкл.';
    bleBadge.className = `badge ${connected ? 'on' : 'off'}`;
    bleBtn.textContent = connected ? 'Разкачи BLE' : 'Свържи BLE';
    bleBtn.className = `btn small ${connected ? 'danger' : 'primary'}`;
    if (!connected) {
      battBadge.classList.add('hidden');
    }
    setBleControlsEnabled(connected);
    updateAiModeButton();
  },
  onBattery: ({ level, charging }) => {
    battBadge.textContent = `${charging ? '⚡' : '🔋'} ${level}%`;
    battBadge.className = 'badge on';
    battBadge.classList.remove('hidden');
  },
  onAiButton: () => {
    if (autoBtnToggle.checked) {
      // Physical AI button already snapped the photo — pull all 0xFD chunks directly.
      void handleHardwareAiPhoto('Бутон на очилата');
    }
  },
  onMicButton: (active) => {
    if (active && !live.isActive && pinInput.value.trim()) {
      appendMessage('system', 'Засечен гласов бутон на очилата — включвам Gemini Live...');
      void startGeminiLiveSession();
    }
  },
  onWifiInfo: ({ ssid, password }) => {
    appendMessage('system', `Очилата пуснаха Wi-Fi: ${ssid} (парола: ${password})`);
  },
});

async function sendPhotoToGemini(jpegBytes: Uint8Array, prompt?: string): Promise<void> {
  const appPin = getAppPin();
  const finalPrompt = prompt?.trim() || 'Какво виждаш на снимката от очилата? Отговори кратко.';
  const silentAppOnly = silentReplyToggle.checked;

  // When voice Live is active AND silent app-only mode is OFF, stream frame into voice session.
  if (live.isActive && !silentAppOnly) {
    live.sendImageFrame(jpegBytes, finalPrompt);
    appendMessage('system', 'Снимката е пратена към Gemini 4 Live.');
    return;
  }

  // Direct text answer straight into the app via Vercel /api/vision (no voice spoken aloud when silent is ON).
  appendMessage('user', `[Снимка] ${finalPrompt}`);
  liveBadge.textContent = 'AI: Мисли...';
  liveBadge.className = 'badge busy';
  try {
    const answer = await askGeminiVision(
      appPin,
      jpegBytes,
      finalPrompt,
      sysPromptInput.value.trim()
    );
    appendMessage('gemini', answer);
    if (!silentAppOnly) {
      speakTextFallback(answer);
    }
  } finally {
    liveBadge.textContent = live.isActive ? 'AI: Live' : 'AI: Изкл.';
    liveBadge.className = `badge ${live.isActive ? 'on' : 'off'}`;
  }
}

async function handleAiPhotoFromGlasses(triggerLabel: string): Promise<void> {
  if (!ble.connected || busyAiPhoto) return;
  busyAiPhoto = true;
  setBleControlsEnabled(true);
  aiPhotoBtn.textContent = 'Снимам по BLE...';
  try {
    const jpeg = await ble.captureAiPhoto(0x02, (done, total) => {
      aiPhotoBtn.textContent = `Свалям снимка ${done}/${total}...`;
    });
    showPhoto(jpeg, triggerLabel);
    aiPhotoBtn.textContent = 'Питам Gemini...';
    await sendPhotoToGemini(jpeg, textInput.value);
    textInput.value = '';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(`AI снимка грешка: ${message}`);
    appendMessage('system', `Грешка при AI снимка: ${message}`);
  } finally {
    busyAiPhoto = false;
    aiPhotoBtn.textContent = 'Снимай от очилата → Gemini';
    setBleControlsEnabled(ble.connected);
  }
}

async function handleHardwareAiPhoto(triggerLabel: string): Promise<void> {
  if (!ble.connected || busyAiPhoto) return;
  busyAiPhoto = true;
  setBleControlsEnabled(true);
  aiPhotoBtn.textContent = 'Свалям снимка от бутона...';
  try {
    const jpeg = await ble.downloadThumbnail((done, total) => {
      aiPhotoBtn.textContent = `Свалям снимка ${done}/${total}...`;
    });
    showPhoto(jpeg, triggerLabel);
    aiPhotoBtn.textContent = 'Питам Gemini...';
    await sendPhotoToGemini(jpeg, textInput.value);
    textInput.value = '';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(`Бутон снимка грешка: ${message}`);
    appendMessage('system', `Грешка при снимка от бутона: ${message}`);
  } finally {
    busyAiPhoto = false;
    aiPhotoBtn.textContent = 'Снимай от очилата → Gemini';
    setBleControlsEnabled(ble.connected);
  }
}

// ── Init UI state ─────────────────────────────────────────────────────────────

// Clean up any legacy raw API key stored before Vercel server migration.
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
sysPromptInput.value = localStorage.getItem(STORAGE_KEY_PROMPT) || DEFAULT_SYSTEM_INSTRUCTION;
const savedSilent = localStorage.getItem(STORAGE_KEY_SILENT);
silentReplyToggle.checked = savedSilent === null ? true : savedSilent === '1';

if (!isWebBluetoothAvailable()) {
  bluefyBanner.classList.remove('hidden');
  bleBtn.disabled = true;
  appendLog('Web Bluetooth не е наличен в този браузър. Ползвай Bluefy на iOS.');
}

// ── Event handlers ────────────────────────────────────────────────────────────

savePinBtn.addEventListener('click', () => {
  const pin = pinInput.value.trim();
  if (pin) {
    localStorage.setItem(STORAGE_KEY_PIN, pin);
    settingsDetails.open = false;
    appendMessage('system', 'PIN кодът е запазен локално на телефона.');
  } else {
    localStorage.removeItem(STORAGE_KEY_PIN);
    appendMessage('system', 'PIN кодът е изтрит.');
  }
});

voiceSelect.addEventListener('change', () => {
  localStorage.setItem(STORAGE_KEY_VOICE, voiceSelect.value);
});

silentReplyToggle.addEventListener('change', () => {
  localStorage.setItem(STORAGE_KEY_SILENT, silentReplyToggle.checked ? '1' : '0');
});

sysPromptInput.addEventListener('change', () => {
  localStorage.setItem(STORAGE_KEY_PROMPT, sysPromptInput.value.trim() || DEFAULT_SYSTEM_INSTRUCTION);
});

copyUrlBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    copyUrlBtn.textContent = 'Копирано!';
    window.setTimeout(() => {
      copyUrlBtn.textContent = 'Копирай линка за Bluefy';
    }, 1800);
  } catch {
    appendMessage('system', `Копирай ръчно: ${window.location.href}`);
  }
});

bleBtn.addEventListener('click', async () => {
  if (ble.connected) {
    ble.disconnect();
    return;
  }
  bleBtn.disabled = true;
  bleBtn.textContent = 'Свързване...';
  try {
    await ble.connect();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(`BLE грешка: ${message}`);
    appendMessage('system', `BLE грешка: ${message}`);
    bleBtn.textContent = 'Свържи BLE';
  } finally {
    bleBtn.disabled = !isWebBluetoothAvailable();
  }
});

async function startGeminiLiveSession(): Promise<void> {
  if (live.isActive) return;
  try {
    const appPin = getAppPin();
    liveBtn.disabled = true;
    liveBadge.textContent = 'AI: Token...';
    liveBadge.className = 'badge busy';
    const ephemeralToken = await fetchLiveEphemeralToken(appPin);
    await live.start({
      ephemeralToken,
      voice: voiceSelect.value,
      systemInstruction: sysPromptInput.value.trim() || DEFAULT_SYSTEM_INSTRUCTION,
      onLog: appendLog,
      onStatus: (state, detail) => {
        if (state === 'connecting') {
          liveBadge.textContent = 'AI: Свързва...';
          liveBadge.className = 'badge busy';
          liveBtn.textContent = 'Свързване...';
        } else if (state === 'live') {
          liveBadge.textContent = 'AI: Live';
          liveBadge.className = 'badge on';
          liveBtn.textContent = 'Спри Live';
          liveBtn.className = 'btn danger small';
          liveBtn.disabled = false;
          muteBtn.classList.remove('hidden');
          muteBtn.textContent = 'Заглуши';
          appendMessage('system', 'Gemini 4 Live е активен — говори свободно.');
        } else {
          liveBadge.textContent = 'AI: Изкл.';
          liveBadge.className = 'badge off';
          liveBtn.textContent = 'Gemini Live Глас';
          liveBtn.className = 'btn secondary small';
          liveBtn.disabled = false;
          muteBtn.classList.add('hidden');
          if (detail && detail !== 'Спряно') {
            appendMessage('system', `Gemini Live спрян: ${detail}`);
          }
        }
        updateAiModeButton();
      },
      onTranscript: (role, text) => appendMessage(role, text, true),
      onSpeakingChange: (speaking) => {
        void ble.notifyAiSpeaking(speaking);
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(`Gemini Live старт грешка: ${message}`);
    appendMessage('system', `Грешка: ${message}`);
    liveBadge.textContent = 'AI: Изкл.';
    liveBadge.className = 'badge off';
    liveBtn.disabled = false;
    liveBtn.textContent = 'Gemini Live Глас';
    liveBtn.className = 'btn secondary small';
    updateAiModeButton();
  }
}

aiModeBtn.addEventListener('click', async () => {
  if (ble.connected && live.isActive) {
    live.stop();
    updateAiModeButton();
    return;
  }
  aiModeBtn.disabled = true;
  try {
    getAppPin();
    if (!ble.connected && isWebBluetoothAvailable()) {
      aiModeBtn.textContent = 'Свързване на очилата...';
      await ble.connect();
    }
    if (!live.isActive) {
      aiModeBtn.textContent = 'Стартиране на Gemini Live...';
      await startGeminiLiveSession();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(`AI режим грешка: ${message}`);
    appendMessage('system', `AI режим грешка: ${message}`);
  } finally {
    aiModeBtn.disabled = false;
    updateAiModeButton();
  }
});

liveBtn.addEventListener('click', () => {
  if (live.isActive) {
    live.stop();
    return;
  }
  void startGeminiLiveSession();
});

muteBtn.addEventListener('click', () => {
  const next = !live.isMuted;
  live.setMuted(next);
  muteBtn.textContent = next ? 'Включи мик.' : 'Заглуши';
  muteBtn.className = `btn small ${next ? 'danger' : 'secondary'}`;
});

aiPhotoBtn.addEventListener('click', () => {
  void handleAiPhotoFromGlasses('Очила (BLE)');
});

photoBtn.addEventListener('click', () => {
  void ble.takePhoto().then(
    () => appendMessage('system', 'Направена снимка в паметта на очилата.'),
    (e) => appendMessage('system', `Грешка: ${String(e)}`)
  );
});

videoStartBtn.addEventListener('click', () => {
  void ble.startVideo().then(
    () => appendMessage('system', 'Записът на видео стартира.'),
    (e) => appendMessage('system', `Грешка: ${String(e)}`)
  );
});

videoStopBtn.addEventListener('click', () => {
  void ble.stopVideo().then(
    () => appendMessage('system', 'Записът на видео спря.'),
    (e) => appendMessage('system', `Грешка: ${String(e)}`)
  );
});

findBtn.addEventListener('click', () => {
  void ble.findDevice().catch((e) => appendMessage('system', `Грешка: ${String(e)}`));
});

battBtn.addEventListener('click', () => {
  void ble.getBattery().catch((e) => appendMessage('system', `Грешка: ${String(e)}`));
});

fallbackPhotoInput.addEventListener('change', async () => {
  const file = fallbackPhotoInput.files?.[0];
  fallbackPhotoInput.value = '';
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    showPhoto(bytes, 'Телефон / Файл');
    await sendPhotoToGemini(bytes, textInput.value);
    textInput.value = '';
  } catch (err) {
    appendMessage('system', `Грешка: ${err instanceof Error ? err.message : String(err)}`);
  }
});

textForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const prompt = textInput.value.trim();
  if (!prompt) return;
  textInput.value = '';

  try {
    if (live.isActive && !silentReplyToggle.checked) {
      live.sendText(prompt);
    } else if (lastPhotoBytes) {
      await sendPhotoToGemini(lastPhotoBytes, prompt);
    } else if (live.isActive) {
      live.sendText(prompt);
    } else {
      appendMessage('system', 'Стартирай Gemini Live или първо снимай.');
    }
  } catch (err) {
    appendMessage('system', `Грешка: ${err instanceof Error ? err.message : String(err)}`);
  }
});

clearChatBtn.addEventListener('click', () => {
  transcriptEl.innerHTML = '<p class="empty">Историята е изчистена.</p>';
  lastMsgRole = null;
  lastMsgNode = null;
});

copyLogBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(bleLogEl.textContent || '');
    copyLogBtn.textContent = 'Копирано!';
    window.setTimeout(() => {
      copyLogBtn.textContent = 'Копирай лога';
    }, 1500);
  } catch {
    appendLog('Неуспешно копиране в клипборда.');
  }
});
