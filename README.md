# ARMODD × Gemini Live (HeyCyan Web Bluetooth Controller)

Minimal web app to control **ARMODD / HeyCyan** smart glasses (`QCSDK` BLE protocol) with **Google Gemini 4 Live** (`gemini-4-live`) and **Gemini 4 Hydrogen** (`gemini-4-hydrogen`).

## Security Architecture
- `GEMINI_API_KEY` and `APP_PIN` live **only** in Vercel Environment Variables — never in GitHub or the browser.
- `POST /api/live-token` verifies `x-app-pin` in constant time and mints a single-use 1-minute Gemini Live ephemeral token.
- `POST /api/vision` verifies `x-app-pin` and sends glasses JPEG frames directly to `gemini-4-hydrogen` on the server, returning text straight into the app.
- Only official packages: `@google/genai`, `@vercel/functions`, `vite`, `typescript`.

## Usage on iPhone (iOS)
1. Pair your ARMODD glasses in **iOS Settings → Bluetooth** (for voice mode mic + speakers).
2. Install **Bluefy – Web BLE Browser** (free in the App Store).
3. Open your Vercel URL in **Bluefy**, enter your `APP_PIN` in **Настройки**, tap **Свържи очилата (BLE)**.
4. Leave **Отговор само като текст в app-а** checked to receive Gemini answers silently on screen, or start **Gemini Live** for voice.
