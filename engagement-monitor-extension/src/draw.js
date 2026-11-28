import { AWAY_STATES, STATE_LABELS, STATE_ON_SCREEN } from "./config.js";

export function drawOverlay(ctx, w, h, tracker, cfg, now, faceLandmarks, hands, connections) {
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.scale(-1, 1);
  ctx.translate(-w, 0);

  if (faceLandmarks && connections.face) {
    strokeConnections(ctx, faceLandmarks, connections.face, w, h, "rgba(120, 230, 190, 0.7)", 1.25);
  }

  if (faceLandmarks && faceLandmarks.length >= 478 && tracker.gaze) {
    const gaze = tracker.gaze;
    const isAway = cfg.eyeGazeEnabled && gaze.lookingAway;

    const drawIris = (centerLm) => {
      ctx.beginPath();
      ctx.arc(centerLm.x * w, centerLm.y * h, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = isAway ? "rgba(255, 90, 90, 0.85)" : "rgba(90, 220, 255, 0.9)";
      ctx.fill();

      ctx.beginPath();
      ctx.arc(centerLm.x * w, centerLm.y * h, 5, 0, Math.PI * 2);
      ctx.strokeStyle = isAway ? "rgba(255, 90, 90, 0.4)" : "rgba(90, 220, 255, 0.4)";
      ctx.lineWidth = 1;
      ctx.stroke();
    };

    drawIris(faceLandmarks[473]);
    drawIris(faceLandmarks[468]);

    const drawGazeVector = (irisCenter, hRatio, vRatio) => {
      const dx = (0.5 - hRatio) * 60;
      const dy = (vRatio - 0.5) * 60;

      ctx.beginPath();
      ctx.moveTo(irisCenter.x * w, irisCenter.y * h);
      ctx.lineTo(irisCenter.x * w + dx, irisCenter.y * h + dy);
      ctx.strokeStyle = isAway ? "rgba(255, 90, 90, 0.9)" : "rgba(100, 255, 100, 0.9)";
      ctx.lineWidth = 2.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(irisCenter.x * w + dx, irisCenter.y * h + dy, 3, 0, Math.PI * 2);
      ctx.fillStyle = isAway ? "rgba(255, 90, 90, 0.9)" : "rgba(100, 255, 100, 0.9)";
      ctx.fill();
    };

    drawGazeVector(faceLandmarks[473], gaze.rLeft, gaze.vLeft);
    drawGazeVector(faceLandmarks[468], gaze.rRight, gaze.vRight);
  }

  if (hands && connections.hand) {
    for (const hand of hands) {
      strokeConnections(ctx, hand, connections.hand, w, h, "rgba(255, 196, 90, 0.85)", 2);
      for (const lm of hand) {
        ctx.beginPath();
        ctx.arc(lm.x * w, lm.y * h, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255, 220, 140, 0.9)";
        ctx.fill();
      }
    }
  }
  ctx.restore();

  const away = AWAY_STATES.has(tracker.state);
  const staring =
    away && now - tracker.stateStartT >= cfg.staringAwayDuration;

  ctx.fillStyle = "rgba(8, 14, 22, 0.62)";
  ctx.fillRect(12, 12, 360, staring ? 148 : 126);
  ctx.strokeStyle = staring ? "rgba(255, 92, 92, 0.8)" : "rgba(120, 230, 190, 0.25)";
  ctx.lineWidth = 1;
  ctx.strokeRect(12.5, 12.5, 359, staring ? 147 : 125);

  ctx.font = "600 15px Segoe UI, system-ui, sans-serif";
  ctx.fillStyle = tracker.state === STATE_ON_SCREEN ? "#8ef0c4" : "#ffd27a";
  ctx.fillText(`state: ${STATE_LABELS[tracker.state] || tracker.state}`, 24, 36);

  ctx.font = "13px Segoe UI, system-ui, sans-serif";
  ctx.fillStyle = "#d5e2ef";
  const lines = [
    `yaw ${tracker.yaw.toFixed(0)}°   pitch ${tracker.pitch.toFixed(0)}°`,
    `yawns ${tracker.yawnCount}    left frame ${tracker.leftFrameCount}`,
    `looking around (10s) ${tracker.lookingAroundCount}`,
    `object play ${tracker.objectPlayCount}    switches/${Math.floor(cfg.switchWindowSeconds)}s ${tracker.switchesInWindow()}`,
  ];
  if (staring) lines.push("STARING AWAY (sustained)");
  let y = 58;
  for (const line of lines) {
    ctx.fillStyle = line.startsWith("STARING") ? "#ff7a7a" : "#d5e2ef";
    ctx.fillText(line, 24, y);
    y += 20;
  }
}

function strokeConnections(ctx, landmarks, conns, w, h, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  for (const c of conns) {
    const a = landmarks[c.start];
    const b = landmarks[c.end];
    if (!a || !b) continue;
    ctx.moveTo(a.x * w, a.y * h);
    ctx.lineTo(b.x * w, b.y * h);
  }
  ctx.stroke();
}
