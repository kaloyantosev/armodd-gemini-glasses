import { createHash, timingSafeEqual } from 'node:crypto';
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

export function wmoCodeToBg(code: number): string {
  if (code === 0) return 'ясно';
  if (code === 1) return 'предимно ясно';
  if (code === 2) return 'частично облачно';
  if (code === 3) return 'облачно';
  if (code === 45 || code === 48) return 'мъгла';
  if (code >= 51 && code <= 57) return 'ръмеж';
  if (code >= 61 && code <= 65) return 'дъжд';
  if (code === 66 || code === 67) return 'леден дъжд';
  if (code >= 71 && code <= 77) return 'сняг';
  if (code >= 80 && code <= 82) return 'краткотраен дъжд';
  if (code === 85 || code === 86) return 'снеговалеж';
  if (code >= 95) return 'гръмотевична буря';
  return 'променливо време';
}

interface WeatherReqBody {
  lat?: unknown;
  lon?: unknown;
}

interface OpenMeteoResponse {
  timezone?: string;
  current?: {
    temperature_2m?: number;
    apparent_temperature?: number;
    relative_humidity_2m?: number;
    wind_speed_10m?: number;
    weather_code?: number;
  };
  daily?: {
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    precipitation_probability_max?: number[];
  };
}

interface ReverseGeoResponse {
  city?: string;
  locality?: string;
  principalSubdivision?: string;
  countryName?: string;
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  const expectedPin = process.env.APP_PIN;

  if (!expectedPin) {
    console.error('Server misconfiguration: missing APP_PIN');
    metric('weather.requests', 1, { outcome: 'misconfigured' });
    return new Response(JSON.stringify({ error: 'Липсва APP_PIN във Vercel.' }), {
      status: 500,
      headers: NO_STORE_HEADERS,
    });
  }

  if (!verifyPin(request.headers.get('x-app-pin'), expectedPin)) {
    metric('weather.requests', 1, { outcome: 'unauthorized' });
    return new Response(JSON.stringify({ error: 'Грешен PIN код.' }), {
      status: 401,
      headers: NO_STORE_HEADERS,
    });
  }

  let body: WeatherReqBody;
  try {
    body = (await request.json()) as WeatherReqBody;
  } catch {
    metric('weather.requests', 1, { outcome: 'bad_request' });
    return new Response(JSON.stringify({ error: 'Невалиден JSON.' }), {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  const lat = typeof body.lat === 'number' ? body.lat : Number.NaN;
  const lon = typeof body.lon === 'number' ? body.lon : Number.NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    metric('weather.requests', 1, { outcome: 'bad_request' });
    return new Response(JSON.stringify({ error: 'Невалидни GPS координати.' }), {
      status: 400,
      headers: NO_STORE_HEADERS,
    });
  }

  try {
    const meteoUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat.toFixed(4))}` +
      `&longitude=${encodeURIComponent(lon.toFixed(4))}` +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2';

    const geoUrl =
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat.toFixed(4))}` +
      `&longitude=${encodeURIComponent(lon.toFixed(4))}&localityLanguage=bg`;

    const [meteoRes, geoRes] = await Promise.all([
      fetch(meteoUrl, { signal: AbortSignal.timeout(6000) }),
      fetch(geoUrl, { signal: AbortSignal.timeout(4000) }).catch(() => null),
    ]);

    if (!meteoRes.ok) {
      throw new Error(`Open-Meteo HTTP ${meteoRes.status}`);
    }

    const meteo = (await meteoRes.json()) as OpenMeteoResponse;
    const geo = geoRes && geoRes.ok ? ((await geoRes.json()) as ReverseGeoResponse) : {};

    const city = geo.city || geo.locality || geo.principalSubdivision || 'твоята локация';
    const country = geo.countryName || '';
    const tempC = Math.round(meteo.current?.temperature_2m ?? 0);
    const feelsLikeC = Math.round(meteo.current?.apparent_temperature ?? tempC);
    const humidityPct = Math.round(meteo.current?.relative_humidity_2m ?? 0);
    const windKmh = Math.round(meteo.current?.wind_speed_10m ?? 0);
    const condition = wmoCodeToBg(meteo.current?.weather_code ?? -1);

    const todayMinC = meteo.daily?.temperature_2m_min?.[0];
    const todayMaxC = meteo.daily?.temperature_2m_max?.[0];
    const rainChancePct = meteo.daily?.precipitation_probability_max?.[0];
    const tomorrowMinC = meteo.daily?.temperature_2m_min?.[1];
    const tomorrowMaxC = meteo.daily?.temperature_2m_max?.[1];

    const place = country ? `${city}, ${country}` : city;
    const parts = [
      `Локация: ${place}.`,
      `В момента: ${tempC}°C (усеща се като ${feelsLikeC}°C), ${condition}, влажност ${humidityPct}%, вятър ${windKmh} км/ч.`,
    ];
    if (todayMinC !== undefined && todayMaxC !== undefined) {
      parts.push(
        `Днес: от ${Math.round(todayMinC)}°C до ${Math.round(todayMaxC)}°C` +
          (rainChancePct !== undefined ? `, шанс за валежи ${Math.round(rainChancePct)}%.` : '.')
      );
    }
    if (tomorrowMinC !== undefined && tomorrowMaxC !== undefined) {
      parts.push(`Утре: от ${Math.round(tomorrowMinC)}°C до ${Math.round(tomorrowMaxC)}°C.`);
    }

    metric('weather.requests', 1, { outcome: 'success' });
    return new Response(
      JSON.stringify({
        city,
        country,
        timezone: meteo.timezone || 'Europe/Sofia',
        tempC,
        feelsLikeC,
        humidityPct,
        windKmh,
        condition,
        summary: parts.join(' '),
      }),
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error('Weather lookup failed:', err);
    metric('weather.requests', 1, { outcome: 'error' });
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : 'Грешка при зареждане на времето.',
      }),
      { status: 502, headers: NO_STORE_HEADERS }
    );
  } finally {
    metric('weather.duration_ms', performance.now() - startedAt);
  }
}
