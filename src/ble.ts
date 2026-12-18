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
  type ThumbnailChunk,
  type WifiCredentials,
  buildAiPhotoPayload,
  buildDeviceModePayload,
  buildPacket,
  buildSyncTimePayload,
  buildThumbnailChunkRequest,
  extractJpegFromPayload,
  parseBatteryPayload,
  parseNotifyEvent,
  parseThumbnailChunk,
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
  onMicButton?: (active: boolean) => void;
  onWifiInfo: (creds: WifiCredentials) => void;
  onNotifyEvent?: (ev: GlassesNotifyEvent) => void;
}

interface ActiveThumbnailTransfer {
  chunks: Uint8Array[];
  expectedIndex: number;
  totalCount: number;
  retriesLeft: number;
  stallTimer: number | null;
  hardTimer: number;
  onProgress?: (received: number, total: number) => void;
  resolve: (jpeg: Uint8Array) => void;
  reject: (err: Error) => void;
}

export class HeyCyanBleClient {
  private device: BleDevice | null = null;
  private writeChar: BleCharacteristic | null = null;
  private notifyChar: BleCharacteristic | null = null;
  private reassembler = new PacketReassembler();
  private callbacks: BleCallbacks;

  private pendingDataReport: (() => void) | null = null;
  private activeTransfer: ActiveThumbnailTransfer | null = null;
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
    if (this.activeTransfer) {
      this.abortTransfer(new Error('Очилата се разкачиха по време на прехвърлянето.'));
    }
    this.callbacks.onStatus(false);
  }

  private async discoverChannels(server: BleGattServer): Promise<void> {
    const allChars = new Map<string, BleCharacteristic>();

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
        // Service not present on this model.
      }
    }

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
      `RX 0x${cmdId.toString(16).padStart(2, '0')} (${payload.length}B${crcValid ? '' : ', CRC!'}): ${toHex(payload, 20)}`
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

    if (cmdId === CmdId.PICTURE_THUMBNAILS && payload.length > 0) {
      this.handleThumbnailPacket(payload);
      return;
    }

    if (cmdId === CmdId.DATA_REPORTING) {
      const ev = parseNotifyEvent(payload);
      if (ev) {
        if (ev.battery) this.callbacks.onBattery(ev.battery);
        if (ev.eventType === NotifyEvent.AI_RECOGNITION) {
          if (this.pendingDataReport) {
            const resolve = this.pendingDataReport;
            this.pendingDataReport = null;
            resolve();
          } else if (!this.activeTransfer) {
            // Unowned hardware AI-photo button press on the glasses!
            this.callbacks.onLog('Физически AI бутон на очилата — свалям готовата снимка!');
            this.callbacks.onAiButton();
          }
        } else if (ev.eventType === NotifyEvent.MICROPHONE && ev.micActive !== undefined) {
          this.callbacks.onLog(`Бутон микрофон на очилата: ${ev.micActive ? 'активен' : 'спрян'}`);
          this.callbacks.onMicButton?.(ev.micActive);
        }
        this.callbacks.onNotifyEvent?.(ev);
      } else if (this.pendingDataReport) {
        const resolve = this.pendingDataReport;
        this.pendingDataReport = null;
        resolve();
      }
    }
  }

  private handleThumbnailPacket(payload: Uint8Array): void {
    const tx = this.activeTransfer;
    if (!tx) return;

    const chunk: ThumbnailChunk | null = parseThumbnailChunk(payload);
    if (!chunk) {
      this.callbacks.onLog('Невалиден 0xFD пакет (твърде къс).');
      return;
    }

    const { total, index, data } = chunk;
    if (total === 0) {
      this.abortTransfer(new Error('Очилата върнаха total=0 (няма налична AI снимка).'));
      return;
    }

    // Discard late packets from a previous transfer or duplicate chunks.
    if (tx.expectedIndex === 0 && index !== 0) return;
    if (index < tx.expectedIndex) return;
    if (index !== tx.expectedIndex || index >= total) {
      this.callbacks.onLog(`Неочакван пакет ${index}/${total} (очакван ${tx.expectedIndex}).`);
      return;
    }

    if (tx.stallTimer !== null) {
      window.clearTimeout(tx.stallTimer);
      tx.stallTimer = null;
    }

    tx.totalCount = total;
    tx.chunks.push(data);
    tx.expectedIndex = index + 1;
    tx.retriesLeft = 2;
    tx.onProgress?.(tx.expectedIndex, total);

    if (tx.expectedIndex >= total) {
      // Assemble all chunks into the complete JPEG buffer.
      const totalBytes = tx.chunks.reduce((sum, c) => sum + c.length, 0);
      const merged = new Uint8Array(totalBytes);
      let pos = 0;
      for (const c of tx.chunks) {
        merged.set(c, pos);
        pos += c.length;
      }
      const jpeg = extractJpegFromPayload(merged) ?? merged;
      this.callbacks.onLog(`Снимката е сглобена: ${total}/${total} пакета (${jpeg.length}B)`);

      window.clearTimeout(tx.hardTimer);
      this.activeTransfer = null;
      tx.resolve(jpeg);
      return;
    }

    // Request the next chunk (index + 1) and arm stall retry timer.
    this.requestNextChunkWithRetry(tx);
  }

  private requestNextChunkWithRetry(tx: ActiveThumbnailTransfer): void {
    const idx = tx.expectedIndex;
    tx.stallTimer = window.setTimeout(() => {
      if (this.activeTransfer !== tx) return;
      if (tx.retriesLeft > 0) {
        tx.retriesLeft--;
        this.reassembler.reset();
        this.callbacks.onLog(`Повторен опит за пакет ${idx}/${tx.totalCount || '?'}...`);
        this.requestNextChunkWithRetry(tx);
      } else {
        this.abortTransfer(
          new Error(`Прекъснато сваляне на пакет ${idx}/${tx.totalCount || '?'}.`)
        );
      }
    }, 2200);

    void this.sendCommand(CmdId.PICTURE_THUMBNAILS, buildThumbnailChunkRequest(idx)).catch((err) => {
      if (this.activeTransfer === tx) {
        this.abortTransfer(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private abortTransfer(err: Error): void {
    const tx = this.activeTransfer;
    if (!tx) return;
    if (tx.stallTimer !== null) window.clearTimeout(tx.stallTimer);
    window.clearTimeout(tx.hardTimer);
    this.activeTransfer = null;
    tx.reject(err);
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

  async downloadThumbnail(
    onProgress?: (received: number, total: number) => void,
    timeoutMs = 25000
  ): Promise<Uint8Array> {
    if (this.activeTransfer) {
      this.abortTransfer(new Error('Започна ново сваляне на снимка.'));
    }

    return new Promise<Uint8Array>((resolve, reject) => {
      const hardTimer = window.setTimeout(() => {
        this.abortTransfer(new Error('Таймаут при сваляне на цялата снимка по BLE.'));
      }, timeoutMs);

      const tx: ActiveThumbnailTransfer = {
        chunks: [],
        expectedIndex: 0,
        totalCount: 0,
        retriesLeft: 2,
        stallTimer: null,
        hardTimer,
        onProgress,
        resolve,
        reject,
      };
      this.activeTransfer = tx;
      this.requestNextChunkWithRetry(tx);
    });
  }

  async captureAiPhoto(
    thumbnailSize = 0x02,
    onProgress?: (received: number, total: number) => void,
    timeoutMs = 25000
  ): Promise<Uint8Array> {
    const reportPromise = new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingDataReport = null;
        resolve();
      }, 4500);
      this.pendingDataReport = () => {
        window.clearTimeout(timer);
        resolve();
      };
    });

    await this.sendCommand(CmdId.GLASSES_CONTROL, buildAiPhotoPayload(thumbnailSize));
    await reportPromise;
    await sleep(300);

    return this.downloadThumbnail(onProgress, timeoutMs);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
