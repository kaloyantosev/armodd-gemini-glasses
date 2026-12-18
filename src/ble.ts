// Minimal Web Bluetooth client for HeyCyan / ARMODD glasses (Bluefy iOS + Chrome).
import {
  AISpeakMode,
  ALL_KNOWN_SERVICES,
  type BatteryInfo,
  CHAR_EXTRA_NOTIFY,
  CHAR_EXTRA_WRITE,
  CHAR_MAIN_NOTIFY,
  CHAR_MAIN_WRITE,
  CHAR_QCSDK_NOTIFY,
  CHAR_QCSDK_WRITE,
  CmdId,
  DeviceMode,
  type GlassesNotifyEvent,
  NotifyEvent,
  PacketReassembler,
  type ParsedPacket,
  SAFE_TX_CHUNK_SIZE,
  SERVICE_EXTRA,
  SERVICE_MAIN,
  SERVICE_QCSDK,
  type WifiCredentials,
  buildAiPhotoPayload,
  buildDeviceModePayload,
  buildPacket,
  buildSyncTimePayload,
  extractJpegFromPayload,
  parseBatteryPayload,
  parseNotifyEvent,
  parseWifiTransferPayload,
  toHex,
} from './protocol';

// Minimal Web Bluetooth typings so we avoid extra third-party @types packages.
interface BleCharacteristic extends EventTarget {
  uuid: string;
  properties: {
    write: boolean;
    writeWithoutResponse: boolean;
    notify: boolean;
    indicate: boolean;
    read: boolean;
  };
  value?: DataView;
  startNotifications(): Promise<BleCharacteristic>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue(value: BufferSource): Promise<void>;
}

interface BleService {
  uuid: string;
  getCharacteristics(): Promise<BleCharacteristic[]>;
  getCharacteristic(uuid: string): Promise<BleCharacteristic>;
}

interface BleGattServer {
  connected: boolean;
  connect(): Promise<BleGattServer>;
  disconnect(): void;
  getPrimaryServices(): Promise<BleService[]>;
  getPrimaryService(uuid: string): Promise<BleService>;
}

interface BleDevice extends EventTarget {
  id: string;
  name?: string;
  gatt?: BleGattServer;
}

interface WebBluetoothApi {
  requestDevice(options: {
    acceptAllDevices?: boolean;
    optionalServices?: readonly string[];
  }): Promise<BleDevice>;
}

function getBluetooth(): WebBluetoothApi | null {
  const nav = navigator as Navigator & { bluetooth?: WebBluetoothApi };
  return nav.bluetooth ?? null;
}

export function isWebBluetoothAvailable(): boolean {
  return getBluetooth() !== null;
}

export interface BleCallbacks {
  onLog: (msg: string) => void;
  onStatus: (connected: boolean, deviceName?: string) => void;
  onBattery: (info: BatteryInfo) => void;
  onAiButton: () => void;
  onWifiInfo: (creds: WifiCredentials) => void;
  onNotifyEvent?: (ev: GlassesNotifyEvent) => void;
}

export class HeyCyanBleClient {
  private device: BleDevice | null = null;
  private writeChar: BleCharacteristic | null = null;
  private notifyChar: BleCharacteristic | null = null;
  private reassembler = new PacketReassembler();
  private callbacks: BleCallbacks;

  private pendingDataReport: (() => void) | null = null;
  private pendingThumbnail: ((jpeg: Uint8Array) => void) | null = null;
  private txChain: Promise<void> = Promise.resolve();

  public connected = false;
  public deviceName = '';

  constructor(callbacks: BleCallbacks) {
    this.callbacks = callbacks;
  }

  async connect(): Promise<void> {
    const bt = getBluetooth();
    if (!bt) {
      throw new Error('Web Bluetooth липсва. Отвори сайта в приложението Bluefy (iOS) или Chrome.');
    }

    this.callbacks.onLog('Търсене на очила по BLE...');
    const device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: [...ALL_KNOWN_SERVICES],
    });

    this.device = device;
    this.deviceName = device.name || 'ARMODD / HeyCyan';
    device.addEventListener('gattserverdisconnected', this.handleDisconnect);

    if (!device.gatt) {
      throw new Error('Устройството не поддържа GATT.');
    }

    const server = await device.gatt.connect();
    this.callbacks.onLog(`GATT свързан: ${this.deviceName}`);

    await this.discoverChannels(server);

    if (this.notifyChar) {
      this.notifyChar.addEventListener('characteristicvaluechanged', this.handleNotification);
      await this.notifyChar.startNotifications();
      this.callbacks.onLog(`Абониран за notify: ${this.notifyChar.uuid}`);
    } else {
      this.callbacks.onLog('Внимание: не е намерена notify характеристика.');
    }

    this.connected = true;
    this.callbacks.onStatus(true, this.deviceName);

    // Sync clock and query battery shortly after GATT settle.
    await sleep(350);
    await this.syncTime().catch(() => {});
    await sleep(200);
    await this.getBattery().catch(() => {});
  }

  disconnect(): void {
    if (this.notifyChar) {
      this.notifyChar.removeEventListener('characteristicvaluechanged', this.handleNotification);
    }
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this.handleDisconnect);
      if (this.device.gatt?.connected) {
        this.device.gatt.disconnect();
      }
    }
    this.cleanupState();
  }

  private handleDisconnect = (): void => {
    this.callbacks.onLog('Очилата се разкачиха.');
    this.cleanupState();
  };

  private cleanupState(): void {
    this.connected = false;
    this.writeChar = null;
    this.notifyChar = null;
    this.reassembler.reset();
    this.pendingDataReport = null;
    this.pendingThumbnail = null;
    this.callbacks.onStatus(false);
  }

  private async discoverChannels(server: BleGattServer): Promise<void> {
    const allChars = new Map<string, BleCharacteristic>();

    // Query each known service individually first (most reliable on Bluefy iOS).
    for (const svcUuid of ALL_KNOWN_SERVICES) {
      try {
        const svc = await server.getPrimaryService(svcUuid);
        const chars = await svc.getCharacteristics();
        this.callbacks.onLog(`Service ${svc.uuid} (${chars.length} chars)`);
        for (const c of chars) {
          allChars.set(c.uuid.toLowerCase(), c);
          this.callbacks.onLog(`  Char ${c.uuid}`);
        }
      } catch {
        // Service not present on this model; continue probing others.
      }
    }

    // Fallback: enumerate all exposed primary services if nothing matched yet.
    if (allChars.size === 0) {
      try {
        const services = await server.getPrimaryServices();
        for (const svc of services) {
          const chars = await svc.getCharacteristics();
          this.callbacks.onLog(`Discovered ${svc.uuid} (${chars.length} chars)`);
          for (const c of chars) {
            allChars.set(c.uuid.toLowerCase(), c);
            this.callbacks.onLog(`  Char ${c.uuid}`);
          }
        }
      } catch (err) {
        this.callbacks.onLog(`getPrimaryServices err: ${String(err)}`);
      }
    }

    // Preferred channel: HeyCyan large-data serial port (de5bf728 -> de5bf72a / de5bf729)
    const pairs: Array<[string, string, string]> = [
      [SERVICE_EXTRA, CHAR_EXTRA_WRITE, CHAR_EXTRA_NOTIFY],
      [SERVICE_QCSDK, CHAR_QCSDK_WRITE, CHAR_QCSDK_NOTIFY],
      [SERVICE_MAIN, CHAR_MAIN_WRITE, CHAR_MAIN_NOTIFY],
    ];

    for (const [label, wUuid, nUuid] of pairs) {
      const w = allChars.get(wUuid.toLowerCase());
      const n = allChars.get(nUuid.toLowerCase());
      if (w) {
        this.writeChar = w;
        this.notifyChar = n ?? null;
        this.callbacks.onLog(`Избран канал ${label}: TX=${w.uuid} RX=${n?.uuid ?? 'none'}`);
        return;
      }
    }

    // Last-resort generic write/notify fallback so diagnostics still work on unexpected firmware.
    for (const c of allChars.values()) {
      if (!this.writeChar && (c.properties.writeWithoutResponse || c.properties.write)) {
        this.writeChar = c;
      }
      if (!this.notifyChar && (c.properties.notify || c.properties.indicate)) {
        this.notifyChar = c;
      }
    }

    if (!this.writeChar) {
      throw new Error(
        'Не е намерен HeyCyan BLE канал (de5bf72a / 6e400002 / ae01). Провери дали избра правилните очила.'
      );
    }
  }

  async sendCommand(cmdId: number, payload: Uint8Array = new Uint8Array(0)): Promise<void> {
    if (!this.connected || !this.writeChar) {
      throw new Error('Очилата не са свързани.');
    }
    const packet = buildPacket(cmdId, payload);
    this.callbacks.onLog(`TX 0x${cmdId.toString(16).padStart(2, '0')}: ${toHex(packet)}`);

    // Serialize BLE writes so Bluefy / iOS CoreBluetooth never overlaps GATT ops.
    const writeTask = this.txChain.then(async () => {
      if (!this.writeChar) return;
      for (let offset = 0; offset < packet.length; offset += SAFE_TX_CHUNK_SIZE) {
        const chunk = packet.slice(offset, Math.min(offset + SAFE_TX_CHUNK_SIZE, packet.length));
        await this.writeChunk(this.writeChar, chunk);
      }
    });
    this.txChain = writeTask.catch(() => {});
    return writeTask;
  }

  private async writeChunk(char: BleCharacteristic, chunk: Uint8Array): Promise<void> {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    const buf: ArrayBuffer = copy.buffer;
    // Bluefy iOS occasionally rejects writeValueWithoutResponse; fall back to writeValue.
    if (typeof char.writeValueWithoutResponse === 'function' && char.properties.writeWithoutResponse) {
      try {
        await char.writeValueWithoutResponse(buf);
        return;
      } catch {
        // Fallback below
      }
    }
    await char.writeValue(buf);
  }

  private handleNotification = (event: Event): void => {
    const target = event.target as BleCharacteristic | null;
    const view = target?.value;
    if (!view || view.byteLength === 0) return;

    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
    const packets = this.reassembler.push(bytes);
    for (const pkt of packets) {
      this.handlePacket(pkt);
    }
  };

  private handlePacket(pkt: ParsedPacket): void {
    const { cmdId, payload, crcValid } = pkt;
    this.callbacks.onLog(
      `RX 0x${cmdId.toString(16).padStart(2, '0')} (${payload.length}B${crcValid ? '' : ', CRC!'}): ${toHex(payload, 24)}`
    );

    if (cmdId === CmdId.BATTERY) {
      const info = parseBatteryPayload(payload);
      if (info) this.callbacks.onBattery(info);
    }

    if (cmdId === CmdId.GLASSES_CONTROL) {
      const wifi = parseWifiTransferPayload(payload);
      if (wifi) {
        this.callbacks.onLog(`Wi-Fi режим: SSID=${wifi.ssid}`);
        this.callbacks.onWifiInfo(wifi);
      }
    }

    if (cmdId === CmdId.DATA_REPORTING && this.pendingDataReport) {
      const resolve = this.pendingDataReport;
      this.pendingDataReport = null;
      resolve();
    }

    if (cmdId === CmdId.PICTURE_THUMBNAILS && payload.length > 0) {
      const jpeg = extractJpegFromPayload(payload) ?? payload;
      this.callbacks.onLog(`Получена AI снимка по BLE (${jpeg.length}B)`);
      if (this.pendingThumbnail) {
        const resolve = this.pendingThumbnail;
        this.pendingThumbnail = null;
        resolve(jpeg);
      }
    }

    const ev = parseNotifyEvent(payload);
    if (ev) {
      if (ev.battery) this.callbacks.onBattery(ev.battery);
      if (ev.eventType === NotifyEvent.AI_RECOGNITION) {
        this.callbacks.onLog('Натиснат AI бутон на очилата!');
        this.callbacks.onAiButton();
      }
      this.callbacks.onNotifyEvent?.(ev);
    }
  }

  // ── High-level commands ───────────────────────────────────────────────────

  async syncTime(): Promise<void> {
    await this.sendCommand(CmdId.SYNC_TIME, buildSyncTimePayload());
  }

  async getBattery(): Promise<void> {
    await this.sendCommand(CmdId.BATTERY);
  }

  async takePhoto(): Promise<void> {
    await this.sendCommand(CmdId.GLASSES_CONTROL, buildDeviceModePayload(DeviceMode.PHOTO));
  }

  async startVideo(): Promise<void> {
    await this.sendCommand(CmdId.GLASSES_CONTROL, buildDeviceModePayload(DeviceMode.VIDEO));
  }

  async stopVideo(): Promise<void> {
    await this.sendCommand(CmdId.GLASSES_CONTROL, buildDeviceModePayload(DeviceMode.VIDEO_STOP));
  }

  async findDevice(): Promise<void> {
    await this.sendCommand(CmdId.GLASSES_CONTROL, buildDeviceModePayload(DeviceMode.FIND_DEVICE));
  }

  async notifyAiSpeaking(active: boolean): Promise<void> {
    if (!this.connected) return;
    const mode = active ? AISpeakMode.START : AISpeakMode.STOP;
    await this.sendCommand(CmdId.VOICE_STATUS, new Uint8Array([mode])).catch(() => {});
  }

  async requestThumbnailOnly(timeoutMs = 12000): Promise<Uint8Array> {
    const thumbPromise = new Promise<Uint8Array>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pendingThumbnail) {
          this.pendingThumbnail = null;
          reject(new Error('Таймаут при получаване на снимката по BLE.'));
        }
      }, timeoutMs);

      this.pendingThumbnail = (jpeg) => {
        window.clearTimeout(timer);
        resolve(jpeg);
      };
    });

    await this.sendCommand(CmdId.PICTURE_THUMBNAILS);
    return thumbPromise;
  }

  async captureAiPhoto(thumbnailSize = 0x02, timeoutMs = 15000): Promise<Uint8Array> {
    const reportPromise = new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingDataReport = null;
        resolve();
      }, 3500);
      this.pendingDataReport = () => {
        window.clearTimeout(timer);
        resolve();
      };
    });

    await this.sendCommand(CmdId.GLASSES_CONTROL, buildAiPhotoPayload(thumbnailSize));
    await reportPromise;
    await sleep(450);

    return this.requestThumbnailOnly(timeoutMs);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
