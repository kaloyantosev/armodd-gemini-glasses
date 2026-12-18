# ARMODD × Gemini Live (HeyCyan Web Bluetooth Controller)

Minimal, static web app to control **ARMODD / HeyCyan** smart glasses (`QCSDK` BLE protocol) and replace the built-in AI with **Google Gemini 4 Live** (`gemini-4-live`) and **Gemini 4 Hydrogen** (`gemini-4-hydrogen`).

## Security
- Only official packages: `@google/genai`, `vite`, `typescript`.
- Zero backend server, zero telemetry, strict Content-Security-Policy connecting only to `generativelanguage.googleapis.com`.
- Your Gemini API key is stored only in `localStorage` on your phone.

## Usage on iPhone (iOS)
1. Pair your ARMODD glasses in **iOS Settings → Bluetooth** (for hands-free mic + open-ear speakers).
2. Install **Bluefy – Web BLE Browser** (free in the App Store), because iOS Safari blocks Web Bluetooth.
3. Open this site in **Bluefy**, paste your Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey), tap **Свържи очилата (BLE)**, then **Стартирай Gemini Live**.
4. Tap **Снимай от очилата → Gemini** or press the physical AI button on the glasses to pull a JPEG thumbnail over BLE straight into Gemini.

## Local Development
```bash
npm install
npm test
npm run dev
npm run build
```
