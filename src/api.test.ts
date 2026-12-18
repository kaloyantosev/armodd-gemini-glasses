import test from 'node:test';
import assert from 'node:assert/strict';
import { POST as liveTokenPost } from '../api/live-token.ts';
import { POST as visionPost } from '../api/vision.ts';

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
