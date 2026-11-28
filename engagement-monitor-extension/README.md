# Corea (Chrome Extension)

Intelligent behavioral telemetry and attention monitor. It tracks the webcam for **observable behaviors** (head pose, yawning, hands near the lower face, leaving the frame). It does **not** diagnose ADHD or any medical condition and should not be used to grade, punish, or label anyone.

Features a modern **React Bits**-inspired entrance landing page with an interactive 3D glowing WebGL Orb and glassmorphic dashboard.

## Load in Chrome

1. Open `chrome://extensions`
2. Turn on **Developer mode**
3. Click **Load unpacked**
4. Select this folder (`engagement-monitor-extension`)
5. Pin the extension, click it, then **Launch Corea** (opens `entrance.html`)
6. From the entrance page, click **Launch Corea Monitor** to start tracking
7. Allow camera access when Chrome asks

First start can take a few seconds while MediaPipe WASM and the face/hand models load (they are bundled locally under `vendor/` and `models/`).

## What it flags

Same labels as the Python script:

- looking away / looking down
- phone use (heuristic: looking down + hand near lower face)
- other screen (heuristic yaw zone)
- yawning
- left frame
- object play / fidgeting
- staring away (sustained)
- activity switching (many state changes in a rolling window)

Alerts play a short synthesized siren (Web Audio). Export the event log as CSV from the monitor page.

## Privacy

Video stays on your machine. There is no network call for inference; models run in the extension page.
