import { createHash, timingSafeEqual } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { metric } from '@vercel/functions';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

function verifyPin(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided.trim()).digest();
  const b = createHash('sha256').update(expected.trim()).digest();
  return timingSafeEqual(a, b);
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  const expectedPin = process.env.APP_PIN;
  const apiKey = process.env.GEMINI_API_KEY;

  if (!expectedPin || !apiKey) {
    console.error('Server misconfiguration: missing APP_PIN or GEMINI_API_KEY');
    metric('gemini.live_token.requests', 1, { outcome: 'misconfigured' });
    return new Response(
      JSON.stringify({ error: 'Сървърът няма зададени APP_PIN или GEMINI_API_KEY във Vercel.' }),
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }

  if (!verifyPin(request.headers.get('x-app-pin'), expectedPin)) {
    metric('gemini.live_token.requests', 1, { outcome: 'unauthorized' });
    return new Response(JSON.stringify({ error: 'Грешен PIN код.' }), {
      status: 401,
      headers: NO_STORE_HEADERS,
    });
  }

  try {
    const ai = new GoogleGenAI({
      apiKey: apiKey.trim(),
      httpOptions: { apiVersion: 'v1beta' },
    });

    const now = Date.now();
    const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 60 * 1000).toISOString();

    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime,
        newSessionExpireTime,
      },
    });

    if (!token.name) {
      throw new Error('Gemini API не върна ephemeral token.');
    }

    metric('gemini.live_token.requests', 1, { outcome: 'success' });
    return new Response(JSON.stringify({ token: token.name, expireTime }), {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error('Failed to create Gemini ephemeral token:', err);
    metric('gemini.live_token.requests', 1, { outcome: 'error' });
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : 'Грешка при издаване на Gemini token.',
      }),
      { status: 502, headers: NO_STORE_HEADERS }
    );
  } finally {
    metric('gemini.live_token.duration_ms', performance.now() - startedAt);
  }
}
