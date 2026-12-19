import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CmdId,
  DeviceMode,
  NotifyEvent,
  PacketReassembler,
  buildAiPhotoPayload,
  buildDeviceModePayload,
  buildPacket,
  buildSyncTimePayload,
  buildThumbnailChunkRequest,
  crc16Modbus,
  extractJpegFromPayload,
  parseBatteryPayload,
  parseNotifyEvent,
  parsePacket,
  parseThumbnailChunk,
  parseWifiTransferPayload,
  shouldAutoCaptureFromSpeech,
} from './protocol.ts';

test('crc16Modbus matches standard check vector "123456789"', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc16Modbus(bytes), 0x4b37);
});

test('buildPacket and parsePacket round-trip AI photo command', () => {
  const payload = buildAiPhotoPayload(0x02);
  assert.deepEqual([...payload], [0x02, 0x01, 0x06, 0x02, 0x02, 0x02]);

  const pkt = buildPacket(CmdId.GLASSES_CONTROL, payload);
  assert.equal(pkt[0], 0xbc);
  assert.equal(pkt[1], 0x41);
  assert.equal(pkt[2], 6);
  assert.equal(pkt[3], 0);

  const parsed = parsePacket(pkt);
  assert.ok(parsed);
  assert.equal(parsed.cmdId, CmdId.GLASSES_CONTROL);
  assert.equal(parsed.crcValid, true);
  assert.deepEqual([...parsed.payload], [...payload]);
});

test('buildPacket handles empty payload (battery / thumbnail request)', () => {
  const pkt = buildPacket(CmdId.PICTURE_THUMBNAILS);
  assert.deepEqual([...pkt], [0xbc, 0xfd, 0x00, 0x00, 0xff, 0xff]);
  const parsed = parsePacket(pkt);
  assert.ok(parsed);
  assert.equal(parsed.cmdId, CmdId.PICTURE_THUMBNAILS);
  assert.equal(parsed.payload.length, 0);
  assert.equal(parsed.crcValid, true);
});

test('PacketReassembler reassembles fragmented BLE JPEG thumbnail', () => {
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x11, 0x22, 0xff, 0xd9]);
  const payload = new Uint8Array(4 + fakeJpeg.length + 2);
  payload.set([0x01, 0x02, 0x03, 0x04], 0);
  payload.set(fakeJpeg, 4);
  payload.set([0x00, 0x00], 4 + fakeJpeg.length);

  const pkt = buildPacket(CmdId.PICTURE_THUMBNAILS, payload);
  const reassembler = new PacketReassembler();

  // Split into 5-byte chunks like small MTU BLE notifications
  const parsed: ReturnType<PacketReassembler['push']> = [];
  for (let i = 0; i < pkt.length; i += 5) {
    parsed.push(...reassembler.push(pkt.subarray(i, Math.min(i + 5, pkt.length))));
  }

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].cmdId, CmdId.PICTURE_THUMBNAILS);
  assert.equal(parsed[0].crcValid, true);

  const extracted = extractJpegFromPayload(parsed[0].payload);
  assert.ok(extracted);
  assert.deepEqual([...extracted], [...fakeJpeg]);
});

test('parseBatteryPayload, buildSyncTimePayload, buildDeviceModePayload, parseNotifyEvent', () => {
  assert.deepEqual(parseBatteryPayload(new Uint8Array([87, 1])), { level: 87, charging: true });
  assert.equal(parseBatteryPayload(new Uint8Array([150, 0])), null);

  assert.deepEqual([...buildSyncTimePayload(0x01020304)], [0x04, 0x03, 0x02, 0x01]);
  assert.deepEqual([...buildDeviceModePayload(DeviceMode.PHOTO)], [0x02, 0x01, 0x01]);

  // Real 0x73 DATA_REPORTING payloads start directly with eventType at payload[0]
  const aiBtnPayload = new Uint8Array([0x02, 0x00, 0x0c, 0x01, 0x00]);
  const ev = parseNotifyEvent(aiBtnPayload);
  assert.ok(ev);
  assert.equal(ev.eventType, NotifyEvent.AI_RECOGNITION);

  const micEv = parseNotifyEvent(new Uint8Array([0x03, 0x01]));
  assert.ok(micEv);
  assert.equal(micEv.eventType, NotifyEvent.MICROPHONE);
  assert.equal(micEv.micActive, true);
});

test('multi-chunk 0xFD thumbnail request and chunk parsing', () => {
  assert.deepEqual([...buildThumbnailChunkRequest(0)], [0x01, 0x00, 0x00]);
  assert.deepEqual([...buildThumbnailChunkRequest(12)], [0x01, 0x0c, 0x00]);
  assert.deepEqual([...buildThumbnailChunkRequest(0x0102)], [0x01, 0x02, 0x01]);

  const chunk0Payload = new Uint8Array([0x01, 0x02, 0x00, 0x00, 0x00, 0xff, 0xd8, 0xff, 0xe0]);
  const chunk1Payload = new Uint8Array([0x01, 0x02, 0x00, 0x01, 0x00, 0x11, 0x22, 0xff, 0xd9]);

  const c0 = parseThumbnailChunk(chunk0Payload);
  const c1 = parseThumbnailChunk(chunk1Payload);
  assert.ok(c0 && c1);
  assert.equal(c0.total, 2);
  assert.equal(c0.index, 0);
  assert.equal(c1.total, 2);
  assert.equal(c1.index, 1);

  const combined = new Uint8Array(c0.data.length + c1.data.length);
  combined.set(c0.data, 0);
  combined.set(c1.data, c0.data.length);
  assert.deepEqual([...combined], [0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0xff, 0xd9]);
});

test('shouldAutoCaptureFromSpeech detects Bulgarian and English vision keywords', () => {
  assert.equal(shouldAutoCaptureFromSpeech('Какво виждаш пред мен?'), true);
  assert.equal(shouldAutoCaptureFromSpeech('Я виж това'), true);
  assert.equal(shouldAutoCaptureFromSpeech('Погледни етикета и прочети'), true);
  assert.equal(shouldAutoCaptureFromSpeech('Снимай това'), true);
  assert.equal(shouldAutoCaptureFromSpeech('What do you see?'), true);
  assert.equal(shouldAutoCaptureFromSpeech('Колко е часът в София?'), false);
  assert.equal(shouldAutoCaptureFromSpeech('Движението е спокойно'), false);
});

test('parseWifiTransferPayload extracts SSID and password', () => {
  const ssid = new TextEncoder().encode('HeyCyan_1234');
  const pass = new TextEncoder().encode('123456789');
  const payload = new Uint8Array(8 + ssid.length + pass.length);
  payload[0] = 0x02;
  payload[1] = 0x01;
  payload[2] = DeviceMode.TRANSFER;
  payload[3] = 0x01;
  payload[4] = ssid.length & 0xff;
  payload[5] = (ssid.length >>> 8) & 0xff;
  payload[6] = pass.length & 0xff;
  payload[7] = (pass.length >>> 8) & 0xff;
  payload.set(ssid, 8);
  payload.set(pass, 8 + ssid.length);

  assert.deepEqual(parseWifiTransferPayload(payload), {
    ssid: 'HeyCyan_1234',
    password: '123456789',
  });
});
