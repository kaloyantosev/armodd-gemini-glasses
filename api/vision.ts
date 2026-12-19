import { createHash, timingSafeEqual } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { metric } from '@vercel/functions';

const VISION_MODEL = 'gemini-4-hydrogen';
const TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const MAX_IMAGE_BASE64_CHARS = 5_500_000; // ~4 MB decoded, below Vercel 4.5 MB body cap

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

interface VisionRequestBody {
  imageBase64?: unknown;
  prompt?: unknown;
  systemInstruction?: unknown;
  voice?: unknown;
  speak?: unknown;
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  const expectedPin = process.env.APP_PIN;
  const apiKey = process.env.GEMINI_API_KEY;

  if (!expectedPin || !apiKey) {
    console.error('Server misconfiguration: missing APP_PIN or GEMINI_API_KEY');
    metric('gemini.vision.requests', 1, { outcome: 'misconfigured' });
    return new Response(
      JSON.stringify({ error: 'Сървърът няма зададени APP_PIN или GEMINI_API_KEY във Vercel.' }),
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }

  if (!verifyPin(request.headers.get('x-app-pin'), expectedPin)) {
    metric('gemini.vision.requests', 1, { outcome: 'unauthorized' });
    return new Response(JSON.stringify({ error: 'Грешен PIN код.' }), {
      status: 401,
      headers: NO_STORE_HEADERS,
    });
  }

  let body: VisionRequestBody;
  try {
    body = (await request.json()) as VisionRequestBody;
  } catch {
    metric('gemini.vision.requests', 1, { outcome: 'bad_request' });
    return new Response(JSON.stringify({ error: 'Невалиден JSON формат.' }), {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  if (!imageBase64 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
    metric('gemini.vision.requests', 1, { outcome: 'bad_request' });
    return new Response(JSON.stringify({ error: 'Липсва или е твърде голяма снимката.' }), {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  const prompt =
    typeof body.prompt === 'string' && body.prompt.trim()
      ? body.prompt.trim().slice(0, 2000)
      : 'Какво виждаш на тази снимка? Отговори кратко и ясно.';
  const systemInstruction =
    typeof body.systemInstruction === 'string' && body.systemInstruction.trim()
      ? body.systemInstruction.trim().slice(0, 2000)
      : 'Ти си AI асистент в умни очила. Отговаряй кратко, ясно и директно на български.';

  const voice =
    typeof body.voice === 'string' && /^[A-Za-z0-9_-]{2,40}$/.test(body.voice.trim())
      ? body.voice.trim()
      : 'Kore';
  const speak = body.speak !== false;

  try {
    const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
    const interaction = await ai.interactions.create({
      model: VISION_MODEL,
      system_instruction: systemInstruction,
      input: [
        { type: 'text', text: prompt },
        {
          type: 'image',
          data: imageBase64,
          mime_type: 'image/jpeg',
        },
      ],
    });

    const text = interaction.output_text || 'Не успях да разчета снимката.';
    let audioBase64: string | undefined;
    let audioMimeType: string | undefined;

    if (speak && text) {
      try {
        const ttsClient = new GoogleGenAI({
          apiKey: apiKey.trim(),
          httpOptions: { apiVersion: 'v1beta' },
        });
        const tts = await ttsClient.interactions.create({
          model: TTS_MODEL,
          input: [
            {
              type: 'user_input',
              content: [{ type: 'text', text }],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [{ voice }],
          },
        });
        if (tts.output_audio?.data) {
          audioBase64 = tts.output_audio.data;
          audioMimeType = tts.output_audio.mime_type || 'audio/wav';
        }
      } catch (ttsErr) {
        // Non-fatal: client falls back to browser speechSynthesis if TTS fails.
        console.error('Gemini TTS generation failed:', ttsErr);
      }
    }

    metric('gemini.vision.requests', 1, { outcome: 'success', model: VISION_MODEL });
    return new Response(JSON.stringify({ text, audioBase64, audioMimeType }), {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error('Gemini vision request failed:', err);
    metric('gemini.vision.requests', 1, { outcome: 'error', model: VISION_MODEL });
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : 'Грешка при заявка към Gemini Vision.',
      }),
      { status: 502, headers: NO_STORE_HEADERS }
    );
  } finally {
    metric('gemini.vision.duration_ms', performance.now() - startedAt, { model: VISION_MODEL });
  }
}
