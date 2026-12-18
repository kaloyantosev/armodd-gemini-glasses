import './style.css';
import { HeyCyanBleClient, isWebBluetoothAvailable } from './ble';
import {
  DEFAULT_SYSTEM_INSTRUCTION,
  GeminiLiveBridge,
  PRESET_VOICES,
  askGeminiVision,
} from './gemini';

const STORAGE_KEY_API = 'armodd_gemini_api_key';
const STORAGE_KEY_VOICE = 'armodd_gemini_voice';
const STORAGE_KEY_PROMPT = 'armodd_gemini_sys_prompt';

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
const apiKeyInput = $<HTMLInputElement>('api-key-input');
const saveKeyBtn = $<HTMLButtonElement>('save-key-btn');
const voiceSelect = $<HTMLSelectElement>('voice-select');
const autoBtnToggle = $<HTMLInputElement>('auto-btn-toggle');
const sysPromptInput = $<HTMLTextAreaElement>('sys-prompt-input');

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

function getApiKey(): string {
  const key = apiKeyInput.value.trim();
  if (!key) {
    settingsDetails.open = true;
    apiKeyInput.focus();
    throw new Error('Първо въведи Gemini API ключ в Настройки.');
  }
  return key;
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

const ble = new HeyCyanBleClient({
  onLog: appendLog,
  onStatus: (connected, deviceName) => {
    bleBadge.textContent = connected ? `BLE: ${deviceName || 'ОК'}` : 'BLE: Изкл.';
    bleBadge.className = `badge ${connected ? 'on' : 'off'}`;
    bleBtn.textContent = connected ? 'Разкачи очилата' : 'Свържи очилата (BLE)';
    bleBtn.className = `btn ${connected ? 'danger' : 'primary'}`;
    if (!connected) {
      battBadge.classList.add('hidden');
    }
    setBleControlsEnabled(connected);
  },
  onBattery: ({ level, charging }) => {
    battBadge.textContent = `${charging ? '⚡' : '🔋'} ${level}%`;
    battBadge.className = 'badge on';
    battBadge.classList.remove('hidden');
  },
  onAiButton: () => {
    if (autoBtnToggle.checked) {
      void handleAiPhotoFromGlasses('Бутон на очилата');
    }
  },
  onWifiInfo: ({ ssid, password }) => {
    appendMessage('system', `Очилата пуснаха Wi-Fi: ${ssid} (парола: ${password})`);
  },
});

async function sendPhotoToGemini(jpegBytes: Uint8Array, prompt?: string): Promise<void> {
  const apiKey = getApiKey();
  const finalPrompt = prompt?.trim() || 'Какво виждаш на снимката от очилата? Отговори кратко.';

  if (live.isActive) {
    live.sendImageFrame(jpegBytes, finalPrompt);
    appendMessage('system', 'Снимката е пратена към Gemini 4 Live.');
    return;
  }

  // One-shot Gemini 4 Hydrogen vision when Live voice is off.
  appendMessage('user', `[Снимка] ${finalPrompt}`);
  liveBadge.textContent = 'AI: Мисли...';
  liveBadge.className = 'badge busy';
  try {
    const answer = await askGeminiVision(
      apiKey,
      jpegBytes,
      finalPrompt,
      sysPromptInput.value.trim()
    );
    appendMessage('gemini', answer);
    speakTextFallback(answer);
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
    const jpeg = await ble.captureAiPhoto(0x02, 15000);
    showPhoto(jpeg, triggerLabel);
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

// ── Init UI state ─────────────────────────────────────────────────────────────

for (const v of PRESET_VOICES) {
  const opt = document.createElement('option');
  opt.value = v;
  opt.textContent = v;
  voiceSelect.appendChild(opt);
}

const savedKey = localStorage.getItem(STORAGE_KEY_API) || '';
if (savedKey) {
  apiKeyInput.value = savedKey;
  settingsDetails.open = false;
}
voiceSelect.value = localStorage.getItem(STORAGE_KEY_VOICE) || 'Kore';
sysPromptInput.value = localStorage.getItem(STORAGE_KEY_PROMPT) || DEFAULT_SYSTEM_INSTRUCTION;

if (!isWebBluetoothAvailable()) {
  bluefyBanner.classList.remove('hidden');
  bleBtn.disabled = true;
  appendLog('Web Bluetooth не е наличен в този браузър. Ползвай Bluefy на iOS.');
}

// ── Event handlers ────────────────────────────────────────────────────────────

saveKeyBtn.addEventListener('click', () => {
  const key = apiKeyInput.value.trim();
  if (key) {
    localStorage.setItem(STORAGE_KEY_API, key);
    settingsDetails.open = false;
    appendMessage('system', 'API ключът е запазен локално на това устройство.');
  } else {
    localStorage.removeItem(STORAGE_KEY_API);
    appendMessage('system', 'API ключът е изтрит.');
  }
});

voiceSelect.addEventListener('change', () => {
  localStorage.setItem(STORAGE_KEY_VOICE, voiceSelect.value);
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
    bleBtn.textContent = 'Свържи очилата (BLE)';
  } finally {
    bleBtn.disabled = !isWebBluetoothAvailable();
  }
});

liveBtn.addEventListener('click', async () => {
  if (live.isActive) {
    live.stop();
    return;
  }
  try {
    const apiKey = getApiKey();
    liveBtn.disabled = true;
    await live.start({
      apiKey,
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
          liveBtn.textContent = 'Спри Gemini Live';
          liveBtn.className = 'btn danger';
          liveBtn.disabled = false;
          muteBtn.classList.remove('hidden');
          muteBtn.textContent = 'Заглуши';
          appendMessage('system', 'Gemini 4 Live е активен — говори свободно.');
        } else {
          liveBadge.textContent = 'AI: Изкл.';
          liveBadge.className = 'badge off';
          liveBtn.textContent = 'Стартирай Gemini Live';
          liveBtn.className = 'btn accent';
          liveBtn.disabled = false;
          muteBtn.classList.add('hidden');
          if (detail && detail !== 'Спряно') {
            appendMessage('system', `Gemini Live спрян: ${detail}`);
          }
        }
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
    liveBtn.disabled = false;
    liveBtn.textContent = 'Стартирай Gemini Live';
    liveBtn.className = 'btn accent';
  }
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
    if (live.isActive) {
      live.sendText(prompt);
    } else if (lastPhotoBytes) {
      await sendPhotoToGemini(lastPhotoBytes, prompt);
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
