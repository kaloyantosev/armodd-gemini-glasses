import test from 'node:test';
import assert from 'node:assert/strict';
import { POST as liveTokenPost } from '../api/live-token.ts';
import { POST as visionPost } from '../api/vision.ts';
import { POST as weatherPost, wmoCodeToBg } from '../api/weather.ts';

test('live-token rejects missing or wrong PIN with 401', async () => {
  process.env.APP_PIN = '123456';
  process.env.GEMINI_API_KEY = 'fake-test-key';

  const resNoPin = await liveTokenPost(new Request('http://localhost/api/live-token', { method: 'POST' }));
  assert.equal(resNoPin.status, 401);

  const resWrongPin = await liveTokenPost(
    new Request('http://localhost/api/live-token', {
      method: 'POST',
      headers: { 'x-app-pin': '000000' },
    })
  );
  assert.equal(resWrongPin.status, 401);
});

test('vision rejects wrong PIN with 401 and empty image with 400', async () => {
  process.env.APP_PIN = '123456';
  process.env.GEMINI_API_KEY = 'fake-test-key';

  const resWrongPin = await visionPost(
    new Request('http://localhost/api/vision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': 'wrong' },
      body: JSON.stringify({ imageBase64: 'abc' }),
    })
  );
  assert.equal(resWrongPin.status, 401);

  const resEmptyImg = await visionPost(
    new Request('http://localhost/api/vision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': '123456' },
      body: JSON.stringify({ imageBase64: '' }),
    })
  );
  assert.equal(resEmptyImg.status, 400);
});

test('weather rejects wrong PIN (401) and out-of-range coords (400), maps WMO codes', async () => {
  process.env.APP_PIN = '123456';

  const resWrongPin = await weatherPost(
    new Request('http://localhost/api/weather', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': 'bad' },
      body: JSON.stringify({ lat: 42.6977, lon: 23.3219 }),
    })
  );
  assert.equal(resWrongPin.status, 401);

  const resBadCoords = await weatherPost(
    new Request('http://localhost/api/weather', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-pin': '123456' },
      body: JSON.stringify({ lat: 999, lon: 23 }),
    })
  );
  assert.equal(resBadCoords.status, 400);

  assert.equal(wmoCodeToBg(0), 'ясно');
  assert.equal(wmoCodeToBg(61), 'дъжд');
  assert.equal(wmoCodeToBg(95), 'гръмотевична буря');
});
