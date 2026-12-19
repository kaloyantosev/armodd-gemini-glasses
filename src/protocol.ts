// HeyCyan / ARMODD Smart Glasses BLE Protocol (QCSDK-compatible)
// Pure binary framing, CRC16/MODBUS, packet reassembly, and response parsers.

export const SERVICE_EXTRA = 'de5bf728-d711-4e47-af26-65e3012a5dc7';
export const SERVICE_QCSDK = '6e40fff0-b5a3-f393-e0a9-e50e24dcca9e';
export const SERVICE_MAIN = '0000ae30-0000-1000-8000-00805f9b34fb';
export const SERVICE_DFU = '0000ae3a-0000-1000-8000-00805f9b34fb';
export const SERVICE_PAIR = '00003802-0000-1000-8000-00805f9b34fb';
export const SERVICE_PRIMARY_LEGACY = '7905fff0-b5ce-4e99-a40f-4b1e122d00d0';

export const ALL_KNOWN_SERVICES = [
  SERVICE_EXTRA,
  SERVICE_QCSDK,
  SERVICE_MAIN,
  SERVICE_PRIMARY_LEGACY,
  SERVICE_DFU,
  SERVICE_PAIR,
] as const;

export const CHAR_EXTRA_WRITE = 'de5bf72a-d711-4e47-af26-65e3012a5dc7';
export const CHAR_EXTRA_NOTIFY = 'de5bf729-d711-4e47-af26-65e3012a5dc7';

export const CHAR_QCSDK_WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const CHAR_QCSDK_NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export const CHAR_MAIN_WRITE = '0000ae01-0000-1000-8000-00805f9b34fb';
export const CHAR_MAIN_NOTIFY = '0000ae02-0000-1000-8000-00805f9b34fb';

export const MAGIC_BYTE = 0xbc;
// iOS BLE ATT MTU is commonly 185 bytes; 180 stays safely below fragmentation limits.
export const SAFE_TX_CHUNK_SIZE = 180;

export const CmdId = {
  BT_MAC: 0x2e,
  SYNC_TIME: 0x40,
  GLASSES_CONTROL: 0x41,
  BATTERY: 0x42,
  DEVICE_INFO: 0x43,
  AI_VOICE: 0x44,
  HEARTBEAT: 0x45,
  DEVICE_WEAR: 0x46,
  WEAR_SUPPORT: 0x47,
  VOICE_STATUS: 0x48,
  BT_CONNECT: 0x49,
  VOLUME_CONTROL: 0x51,
  SPEAK_SOUND_SWITCH: 0x52,
  GPT_UPLOAD: 0x59,
  DATA_REPORTING: 0x73,
  OTA_SOC: 0xfc,
  PICTURE_THUMBNAILS: 0xfd,
} as const;

export const DeviceMode = {
  UNKNOWN: 0x00,
  PHOTO: 0x01,
  VIDEO: 0x02,
  VIDEO_STOP: 0x03,
  TRANSFER: 0x04,
  OTA: 0x05,
  AI_PHOTO: 0x06,
  SPEECH_RECOGNITION: 0x07,
  AUDIO: 0x08,
  TRANSFER_STOP: 0x09,
  FACTORY_RESET: 0x0a,
  SPEECH_RECOGNITION_STOP: 0x0b,
  AUDIO_STOP: 0x0c,
  FIND_DEVICE: 0x0d,
  RESTART: 0x0e,
  NO_POWER_P2P: 0x0f,
  SPEAK_START: 0x10,
  SPEAK_STOP: 0x11,
  TRANSLATE_START: 0x12,
  TRANSLATE_STOP: 0x13,
} as const;

export const AISpeakMode = {
  START: 0x01,
  HOLD: 0x02,
  STOP: 0x03,
  THINKING_START: 0x04,
  THINKING_HOLD: 0x05,
  THINKING_STOP: 0x06,
  NO_NET: 0xf1,
} as const;

export const NotifyEvent = {
  AI_RECOGNITION: 0x02,
  MICROPHONE: 0x03,
  OTA_PROGRESS: 0x04,
  BATTERY: 0x05,
  VOICE_PAUSE: 0x0c,
  UNBIND: 0x0d,
  LOW_MEMORY: 0x0e,
  TRANSLATE_PAUSE: 0x10,
  VOLUME_CHANGE: 0x12,
} as const;

export interface ParsedPacket {
  cmdId: number;
  payload: Uint8Array;
  crcValid: boolean;
}

export interface BatteryInfo {
  level: number;
  charging: boolean;
}

export interface WifiCredentials {
  ssid: string;
  password: string;
}

export interface GlassesNotifyEvent {
  eventType: number;
  raw: Uint8Array;
  battery?: BatteryInfo;
  micActive?: boolean;
}

export function crc16Modbus(data: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 1) !== 0) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc >>>= 1;
      }
    }
  }
  return crc & 0xffff;
}

export function buildPacket(cmdId: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const length = payload.length;
  const crc = length > 0 ? crc16Modbus(payload) : 0xffff;
  const out = new Uint8Array(6 + length);
  out[0] = MAGIC_BYTE;
  out[1] = cmdId & 0xff;
  out[2] = length & 0xff;
  out[3] = (length >>> 8) & 0xff;
  out[4] = crc & 0xff;
  out[5] = (crc >>> 8) & 0xff;
  out.set(payload, 6);
  return out;
}

export function parsePacket(data: Uint8Array): ParsedPacket | null {
  if (data.length < 6 || data[0] !== MAGIC_BYTE) return null;
  const cmdId = data[1];
  const length = data[2] | (data[3] << 8);
  if (data.length < 6 + length) return null;
  const expectedCrc = data[4] | (data[5] << 8);
  const payload = data.slice(6, 6 + length);
  const actualCrc = length > 0 ? crc16Modbus(payload) : 0xffff;
  return { cmdId, payload, crcValid: expectedCrc === actualCrc };
}

export function buildSyncTimePayload(unixSeconds = Math.floor(Date.now() / 1000)): Uint8Array {
  const buf = new Uint8Array(4);
  buf[0] = unixSeconds & 0xff;
  buf[1] = (unixSeconds >>> 8) & 0xff;
  buf[2] = (unixSeconds >>> 16) & 0xff;
  buf[3] = (unixSeconds >>> 24) & 0xff;
  return buf;
}

export function buildDeviceModePayload(mode: number): Uint8Array {
  return new Uint8Array([0x02, 0x01, mode & 0xff]);
}

export function buildAiPhotoPayload(thumbnailSize = 0x02): Uint8Array {
  const s = thumbnailSize & 0xff;
  return new Uint8Array([0x02, 0x01, DeviceMode.AI_PHOTO, s, s, 0x02]);
}

export function parseBatteryPayload(payload: Uint8Array): BatteryInfo | null {
  if (payload.length < 1) return null;
  const level = payload[0];
  if (level > 100) return null;
  return { level, charging: payload.length > 1 ? payload[1] !== 0 : false };
}

export function parseWifiTransferPayload(payload: Uint8Array): WifiCredentials | null {
  if (payload.length < 8 || payload[2] !== DeviceMode.TRANSFER) return null;
  const ssidLen = payload[4] | (payload[5] << 8);
  const passLen = payload[6] | (payload[7] << 8);
  const offset = 8;
  if (payload.length < offset + ssidLen + passLen) return null;
  const decoder = new TextDecoder('utf-8');
  return {
    ssid: decoder.decode(payload.slice(offset, offset + ssidLen)),
    password: decoder.decode(payload.slice(offset + ssidLen, offset + ssidLen + passLen)),
  };
}

export interface ThumbnailChunk {
  status: number;
  total: number;
  index: number;
  data: Uint8Array;
}

export function buildThumbnailChunkRequest(index: number): Uint8Array {
  return new Uint8Array([0x01, index & 0xff, (index >>> 8) & 0xff]);
}

export function parseThumbnailChunk(payload: Uint8Array): ThumbnailChunk | null {
  // Raw 0xBC frame has 6-byte header, so payload[0]=subData[6]=status,
  // payload[1..2]=subData[7..8]=totalChunks (LE16), payload[3..4]=subData[9..10]=chunkIndex (LE16),
  // payload[5..]=subData[11..]=pure JPEG chunk bytes.
  if (payload.length < 5) return null;
  const status = payload[0];
  const total = payload[1] | (payload[2] << 8);
  const index = payload[3] | (payload[4] << 8);
  const data = payload.slice(5);
  return { status, total, index, data };
}

export function parseNotifyEvent(payload: Uint8Array): GlassesNotifyEvent | null {
  // CmdId.DATA_REPORTING (0x73) payload starts directly with the event type byte (subData[6] == payload[0]).
  if (payload.length < 1) return null;
  const eventType = payload[0];
  const ev: GlassesNotifyEvent = { eventType, raw: payload };
  if (eventType === NotifyEvent.BATTERY && payload.length >= 2) {
    ev.battery = {
      level: payload[1],
      charging: payload.length >= 3 ? payload[2] !== 0 : false,
    };
  } else if (eventType === NotifyEvent.MICROPHONE && payload.length >= 2) {
    ev.micActive = payload[1] === 1;
  }
  return ev;
}

export function extractJpegFromPayload(payload: Uint8Array): Uint8Array | null {
  let start = -1;
  for (let i = 0; i < payload.length - 1; i++) {
    if (payload[i] === 0xff && payload[i + 1] === 0xd8) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  // Trim trailing padding after the last JPEG EOI marker (FF D9) if present.
  let end = payload.length;
  for (let i = payload.length - 2; i > start; i--) {
    if (payload[i] === 0xff && payload[i + 1] === 0xd9) {
      end = i + 2;
      break;
    }
  }
  return payload.slice(start, end);
}

export function toHex(bytes: Uint8Array, maxBytes = 48): string {
  const len = Math.min(bytes.length, maxBytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    if (i > 0) out += ' ';
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return bytes.length > maxBytes ? `${out} …(+${bytes.length - maxBytes}B)` : out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// Bulgarian + English spoken cues that should automatically snap a photo from the glasses in AI Mode.
const VISION_TRIGGER_RE =
  /(?:^|[^\p{L}])(виждаш|виждате|видиш|виж(?=[^\p{L}]|$)|погледн\p{L}*|гледаш|снимай\p{L}*|снимка|камера|прочети\p{L}*|какво е това|what do you see|look at|take a photo)/iu;

export function shouldAutoCaptureFromSpeech(transcript: string): boolean {
  return VISION_TRIGGER_RE.test(transcript);
}

export class PacketReassembler {
  private buffer = new Uint8Array(0);

  reset(): void {
    this.buffer = new Uint8Array(0);
  }

  push(chunk: Uint8Array): ParsedPacket[] {
    if (chunk.length === 0) return [];

    // Append incoming bytes to the rolling buffer.
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);

    const results: ParsedPacket[] = [];
    let offset = 0;

    while (offset < merged.length) {
      // Resync to next MAGIC_BYTE if stream starts with noise.
      if (merged[offset] !== MAGIC_BYTE) {
        const nextMagic = merged.indexOf(MAGIC_BYTE, offset + 1);
        if (nextMagic < 0) {
          offset = merged.length;
          break;
        }
        offset = nextMagic;
      }

      // Need at least 6 bytes to read the frame header.
      if (merged.length - offset < 6) break;

      const payloadLen = merged[offset + 2] | (merged[offset + 3] << 8);
      const totalLen = 6 + payloadLen;
      if (merged.length - offset < totalLen) break;

      const parsed = parsePacket(merged.subarray(offset, offset + totalLen));
      if (parsed) results.push(parsed);
      offset += totalLen;
    }

    this.buffer = offset < merged.length ? merged.slice(offset) : new Uint8Array(0);
    return results;
  }
}
