import {
  FaceLandmarker,
  FilesetResolver,
  HandLandmarker,
} from "../vendor/mediapipe/vision_bundle.mjs";
import { AlertSound } from "./audio.js";
import { AWAY_STATES, DEFAULT_CONFIG, STATE_LABELS, STATE_LEFT_FRAME } from "./config.js";
import { drawOverlay } from "./draw.js";
import { classifyFrame, summaryLines, tickAlerts, Tracker } from "./tracker.js";

const video = document.getElementById("webcam");
const canvas = document.getElementById("overlay");
const ctx = canvas.getContext("2d");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const exportBtn = document.getElementById("exportBtn");
const statusEl = document.getElementById("runStatus");
const stateBadge = document.getElementById("stateBadge");
const engagedBadge = document.getElementById("engagedBadge");
const backendBadge = document.getElementById("backendBadge");
const statsGrid = document.getElementById("statsGrid");
const eventLog = document.getElementById("eventLog");
const summaryPre = document.getElementById("summary");
const settingsForm = document.getElementById("settingsForm");
const disclaimer = document.getElementById("disclaimer");
const dismissDisclaimer = document.getElementById("dismissDisclaimer");

// Served by the backend itself, so same-origin works on any host/port
const BACKEND_URL = location.origin.startsWith("http") ? location.origin : "http://localhost:8000";
let backendSessionId = null;
let backendConnected = false;
let backendBuffer = [];
let lastBackendFlush = 0;

let cfg = { ...DEFAULT_CONFIG };
let tracker = new Tracker(cfg);
let alertSound = new AlertSound(cfg);
let faceLandmarker = null;
let handLandmarker = null;
let running = false;
let stream = null;
let rafId = 0;
let lastVideoTime = -1;
const connections = { face: [], hand: [] };

function url(path) {
  return new URL(path, document.baseURI).href;
}

const store = {
  get(keys, cb) {
    cb(Object.fromEntries(
      keys.filter((k) => localStorage[k] !== undefined)
          .map((k) => [k, JSON.parse(localStorage[k])]),
    ));
  },
  set(obj) {
    for (const k of Object.keys(obj)) localStorage[k] = JSON.stringify(obj[k]);
  },
};

function nowSec() {
  return performance.now() / 1000;
}

async function checkBackend() {
  try {
    const res = await fetch(`${BACKEND_URL}/`, { method: "GET" });
    if (res.ok) {
      backendConnected = true;
      if (backendBadge) {
        backendBadge.textContent = "Backend: Connected";
        backendBadge.className = "badge backend-status backend-connected";
      }
      return true;
    }
  } catch {
    backendConnected = false;
    if (backendBadge) {
      backendBadge.textContent = "Backend: Offline (Local)";
      backendBadge.className = "badge backend-status";
    }
  }
  return false;
}

async function startBackendSession() {
  backendSessionId = `ext_${Date.now()}`;
  backendBuffer = [];
  if (!backendConnected && !(await checkBackend())) return;
  try {
    await fetch(`${BACKEND_URL}/api/sessions/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: backendSessionId,
        client_type: "extension",
        start_time: nowSec(),
      }),
    });
  } catch (err) {
    console.warn("Could not start backend session", err);
  }
}

async function flushBackendEvents() {
  if (!backendConnected || !backendSessionId || !backendBuffer.length) return;
  const toSend = [...backendBuffer];
  backendBuffer = [];
  lastBackendFlush = nowSec();
  try {
    await fetch(`${BACKEND_URL}/api/sessions/${backendSessionId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: toSend }),
    });
  } catch (err) {
    console.warn("Could not send events to backend", err);
    backendBuffer.unshift(...toSend);
  }
}

async function endBackendSession() {
  if (!backendConnected || !backendSessionId) return;
  await flushBackendEvents();
  try {
    const total = Math.max(0.1, tracker.engagedSeconds + tracker.disengagedSeconds);
    const rate = (tracker.engagedSeconds / total) * 100;
    await fetch(`${BACKEND_URL}/api/sessions/${backendSessionId}/end`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        end_time: nowSec(),
        engaged_seconds: tracker.engagedSeconds,
        disengaged_seconds: tracker.disengagedSeconds,
        total_switches: tracker.totalSwitches,
        summary_data: {
          engagement_rate: rate,
          yawn_count: tracker.yawnCount,
          left_frame_count: tracker.leftFrameCount,
        },
      }),
    });
  } catch (err) {
    console.warn("Could not finalize backend session", err);
  }
  backendSessionId = null;
}

function logFn(ts, event) {
  tracker.events.push([ts, event]);
  alertSound.maybePlay(event, ts, (t, e) => tracker.events.push([t, e]));
  prependLog(ts, event);

  backendBuffer.push({
    timestamp: ts,
    event_name: event,
    is_engaged: tracker.isEngaged,
    state: tracker.state,
  });
  if (nowSec() - lastBackendFlush > 3 || backendBuffer.length >= 15) {
    flushBackendEvents();
  }
}

function prependLog(ts, event) {
  const elapsed = ts - tracker.sessionStart;
  const row = document.createElement("div");
  row.className = "log-row";
  row.innerHTML = `<span class="t">+${elapsed.toFixed(1)}s</span><span>${escapeHtml(event)}</span>`;
  eventLog.prepend(row);
  while (eventLog.children.length > 200) eventLog.lastChild.remove();
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function renderHud() {
  const now = nowSec();
  tracker.evaluateBinaryEngagement(now);

  if (engagedBadge) {
    if (tracker.isEngaged) {
      engagedBadge.textContent = "ENGAGED: YES";
      engagedBadge.className = "badge engaged-yes";
    } else {
      engagedBadge.textContent = "ENGAGED: NO";
      engagedBadge.className = "badge engaged-no";
    }
  }

  const away = AWAY_STATES.has(tracker.state);
  stateBadge.textContent = STATE_LABELS[tracker.state] || tracker.state;
  stateBadge.className = `badge ${away ? "away" : "ok"}`;
  if (away && now - tracker.stateStartT >= cfg.staringAwayDuration) {
    stateBadge.classList.add("stare");
  }

  const total = Math.max(0.1, tracker.engagedSeconds + tracker.disengagedSeconds);
  const rate = (tracker.engagedSeconds / total) * 100;

  statsGrid.innerHTML = [
    ["Engagement Rate", `${rate.toFixed(1)}%`],
    ["Status", tracker.isEngaged ? "YES" : "NO"],
    ["Yawns", tracker.yawnCount],
    ["Left frame", tracker.leftFrameCount],
    ["Looking around", tracker.lookingAroundCount],
    ["Object play", tracker.objectPlayCount],
    [`Switches / ${Math.floor(cfg.switchWindowSeconds)}s`, tracker.switchesInWindow()],
    ["Total switches", tracker.totalSwitches],
  ]
    .map(
      ([k, v]) =>
        `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`,
    )
    .join("");
  summaryPre.textContent = summaryLines(tracker).join("\n");
}

async function loadModels() {
  statusEl.textContent = "Loading MediaPipe models…";
  const fileset = await FilesetResolver.forVisionTasks(url("vendor/mediapipe/wasm"));
  const tryCreate = async (delegate) => {
    faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: url("models/face_landmarker.task"),
        delegate,
      },
      runningMode: "VIDEO",
      numFaces: 1,
      minFaceDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    handLandmarker = await HandLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: url("models/hand_landmarker.task"),
        delegate,
      },
      runningMode: "VIDEO",
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
  };
  try {
    await tryCreate("GPU");
  } catch (err) {
    console.warn("GPU delegate failed, using CPU", err);
    await tryCreate("CPU");
  }
  connections.face = FaceLandmarker.FACE_LANDMARKS_CONTOURS || [];
  connections.hand = HandLandmarker.HAND_CONNECTIONS || [];
}

async function start() {
  startBtn.disabled = true;
  try {
    await alertSound.unlock();
    if (!faceLandmarker) await loadModels();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    tracker = new Tracker(cfg);
    alertSound = new AlertSound(cfg);
    await alertSound.unlock();
    await startBackendSession();
    eventLog.innerHTML = "";
    running = true;
    stopBtn.disabled = false;
    exportBtn.disabled = false;
    statusEl.textContent = "Monitoring";
    loop();
  } catch (err) {
    console.error(err);
    statusEl.textContent = `Could not start: ${err.message}`;
    startBtn.disabled = false;
  }
}

async function stop() {
  running = false;
  cancelAnimationFrame(rafId);
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  video.srcObject = null;
  tracker.finalize(nowSec());
  await endBackendSession();
  startBtn.disabled = false;
  stopBtn.disabled = true;
  statusEl.textContent = "Stopped";
  renderHud();
  persistLastSummary();
}

function loop() {
  if (!running) return;
  rafId = requestAnimationFrame(loop);
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  const tsMs = performance.now();
  const now = tsMs / 1000;

  const faceRes = faceLandmarker.detectForVideo(video, tsMs);
  const handRes = handLandmarker.detectForVideo(video, tsMs);
  const face = faceRes.faceLandmarks && faceRes.faceLandmarks[0];
  const hands = handRes.landmarks || [];

  const candidate = classifyFrame(
    face,
    hands,
    canvas.width,
    canvas.height,
    tracker,
    cfg,
    now,
    logFn,
  );
  tracker.updateState(candidate, now, logFn);
  tracker.evaluateBinaryEngagement(now);
  tickAlerts(tracker, cfg, now, logFn);
  drawOverlay(ctx, canvas.width, canvas.height, tracker, cfg, now, face, hands, connections);
  renderHud();
}

function exportCsv() {
  const rows = [
    ["timestamp", "is_engaged", "event"],
    ...tracker.events.map(([t, e]) => [t.toFixed(2), tracker.isEngaged ? "YES" : "NO", e]),
  ];
  const csv = rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `engagement-log-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function persistLastSummary() {
  store.set({
    lastSummary: {
      at: Date.now(),
      lines: summaryLines(tracker),
      state: tracker.state,
    },
  });
}

function fillSettings() {
  settingsForm.yawAwayDeg.value = cfg.yawAwayDeg;
  settingsForm.pitchDownDeg.value = cfg.pitchDownDeg;
  settingsForm.staringAwayDuration.value = cfg.staringAwayDuration;
  settingsForm.soundEnabled.checked = cfg.soundEnabled;
  settingsForm.sirenVolume.value = cfg.sirenVolume;
  settingsForm.soundCooldown.value = cfg.soundCooldown;
  settingsForm.otherScreenEnabled.checked = cfg.otherScreenEnabled;
  settingsForm.eyeGazeEnabled.checked = cfg.eyeGazeEnabled;
}

function readSettings(ev) {
  if (ev) ev.preventDefault();
  cfg.yawAwayDeg = Number(settingsForm.yawAwayDeg.value);
  cfg.pitchDownDeg = Number(settingsForm.pitchDownDeg.value);
  cfg.staringAwayDuration = Number(settingsForm.staringAwayDuration.value);
  cfg.soundEnabled = settingsForm.soundEnabled.checked;
  cfg.sirenVolume = Number(settingsForm.sirenVolume.value);
  cfg.soundCooldown = Number(settingsForm.soundCooldown.value);
  cfg.otherScreenEnabled = settingsForm.otherScreenEnabled.checked;
  cfg.eyeGazeEnabled = settingsForm.eyeGazeEnabled.checked;
  tracker.cfg = cfg;
  alertSound.cfg = cfg;
  store.set({ settings: cfg });
}

startBtn.addEventListener("click", start);
stopBtn.addEventListener("click", stop);
exportBtn.addEventListener("click", exportCsv);
settingsForm.addEventListener("change", readSettings);
settingsForm.addEventListener("submit", readSettings);
dismissDisclaimer.addEventListener("click", () => {
  disclaimer.hidden = true;
  store.set({ disclaimerDismissed: true });
});

store.get(["settings", "disclaimerDismissed"], (res) => {
  if (res.settings) cfg = { ...DEFAULT_CONFIG, ...res.settings };
  fillSettings();
  if (res.disclaimerDismissed) disclaimer.hidden = true;
});
checkBackend();

window.addEventListener("beforeunload", () => {
  if (running) stop();
});
