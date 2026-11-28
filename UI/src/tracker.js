import {
  AWAY_STATES,
  STATE_LEFT_FRAME,
  STATE_LOOKING_AWAY,
  STATE_LOOKING_DOWN_DESK,
  STATE_OBJECT_PLAY,
  STATE_ON_SCREEN,
  STATE_OTHER_SCREEN,
  STATE_PHONE_USE,
} from "./config.js";
import { estimateHeadPose, mouthAspectRatio, estimateGaze } from "./pose.js";

export class Tracker {
  constructor(cfg) {
    this.cfg = cfg;
    this.reset();
  }

  reset() {
    const now = performance.now() / 1000;
    this.state = STATE_ON_SCREEN;
    this.stateStartT = now;
    this.pendingState = STATE_ON_SCREEN;
    this.pendingSince = now;
    this.emaYaw = 0;
    this.emaPitch = 0;
    this.emaInit = false;
    this.yaw = 0;
    this.pitch = 0;
    this.yawnRun = 0;
    this.yawnCount = 0;
    this.isYawning = false;
    this.noFaceSince = null;
    this.leftFrameCount = 0;
    this.lastYawSign = 0;
    this.directionChanges = [];
    this.lookingAroundCount = 0;
    this.switchLog = [];
    this.totalSwitches = 0;
    this.handMotionHistory = [];
    this.objectPlayCount = 0;
    this.stateDurations = {};
    this.events = [];
    this.staringAwayTriggered = false;
    this.switchAlertTriggered = false;
    this.sessionStart = now;
    this.gaze = { horizontal: 0.5, vertical: 0.5, lookingAway: false, rLeft: 0.5, rRight: 0.5, vLeft: 0.5, vRight: 0.5 };
    this.isEngaged = true;
    this.engagedSeconds = 0;
    this.disengagedSeconds = 0;
    this.lastEvalT = now;
  }

  evaluateBinaryEngagement(now) {
    const dt = Math.max(0, now - this.lastEvalT);
    this.lastEvalT = now;
    const isAway = AWAY_STATES.has(this.state);
    const gazeAway = this.cfg.eyeGazeEnabled && this.gaze && this.gaze.lookingAway;
    this.isEngaged = (!isAway && !this.isYawning && !gazeAway);

    if (this.isEngaged) {
      this.engagedSeconds += dt;
    } else {
      this.disengagedSeconds += dt;
    }
  }

  smooth(yaw, pitch) {
    if (!this.emaInit) {
      this.emaYaw = yaw;
      this.emaPitch = pitch;
      this.emaInit = true;
    } else {
      const a = this.cfg.emaAlpha;
      this.emaYaw = a * yaw + (1 - a) * this.emaYaw;
      this.emaPitch = a * pitch + (1 - a) * this.emaPitch;
    }
    return [this.emaYaw, this.emaPitch];
  }

  _commitState(newState, now, logFn) {
    if (newState !== this.state) {
      const elapsed = now - this.stateStartT;
      this.stateDurations[this.state] =
        (this.stateDurations[this.state] || 0) + elapsed;
      logFn(now, `state_change: ${this.state} -> ${newState} (after ${elapsed.toFixed(1)}s)`);
      this.switchLog.push(now);
      this.totalSwitches += 1;
      this.state = newState;
      this.stateStartT = now;
      this.staringAwayTriggered = false;
      if (newState === STATE_LEFT_FRAME) this.leftFrameCount += 1;
    }
  }

  updateState(candidateState, now, logFn) {
    if (candidateState !== this.pendingState) {
      this.pendingState = candidateState;
      this.pendingSince = now;
    } else if (now - this.pendingSince >= this.cfg.minStateDuration) {
      this._commitState(candidateState, now, logFn);
    }
  }

  pruneSwitchLog(now) {
    const window = this.cfg.switchWindowSeconds;
    while (this.switchLog.length && now - this.switchLog[0] > window) {
      this.switchLog.shift();
    }
  }

  switchesInWindow() {
    return this.switchLog.length;
  }

  finalize(now) {
    const elapsed = now - this.stateStartT;
    this.stateDurations[this.state] =
      (this.stateDurations[this.state] || 0) + elapsed;
    this.evaluateBinaryEngagement(now);
  }

  timeInState() {
    return performance.now() / 1000 - this.stateStartT;
  }
}

export function classifyFrame(faceLandmarks, handLandmarksList, frameW, frameH, tracker, cfg, now, logFn) {
  if (!faceLandmarks) {
    if (tracker.noFaceSince === null) tracker.noFaceSince = now;
    if (now - tracker.noFaceSince >= cfg.leftFrameDuration) {
      return STATE_LEFT_FRAME;
    }
    return tracker.state;
  }

  tracker.noFaceSince = null;
  const pose = estimateHeadPose(faceLandmarks, frameW, frameH);
  if (!pose) return tracker.state;
  let { yaw, pitch } = pose;
  [yaw, pitch] = tracker.smooth(yaw, pitch);
  tracker.yaw = yaw;
  tracker.pitch = pitch;

  const gaze = estimateGaze(faceLandmarks, cfg);
  tracker.gaze = gaze;

  const sign = yaw > 5 ? 1 : yaw < -5 ? -1 : 0;
  if (sign !== 0 && sign !== tracker.lastYawSign && tracker.lastYawSign !== 0) {
    tracker.directionChanges.push(now);
    tracker.lookingAroundCount += 1;
    logFn(now, "head_direction_change (scanning room)");
  }
  if (sign !== 0) tracker.lastYawSign = sign;
  while (tracker.directionChanges.length && now - tracker.directionChanges[0] > 10) {
    tracker.directionChanges.shift();
  }

  const mar = mouthAspectRatio(faceLandmarks);
  if (mar > cfg.marThreshold) {
    tracker.yawnRun += 1;
    if (tracker.yawnRun === cfg.yawnMinFrames && !tracker.isYawning) {
      tracker.isYawning = true;
      tracker.yawnCount += 1;
      logFn(now, `yawn_detected (count=${tracker.yawnCount})`);
    }
  } else {
    tracker.yawnRun = 0;
    tracker.isYawning = false;
  }

  let handNearFace = false;
  let handCenter = null;
  if (handLandmarksList && handLandmarksList.length) {
    for (const hand of handLandmarksList) {
      let sx = 0;
      let sy = 0;
      for (const lm of hand) {
        sx += lm.x;
        sy += lm.y;
      }
      const cx = sx / hand.length;
      const cy = sy / hand.length;
      handCenter = [cx, cy];
      if (Math.abs(cx - 0.5) < 0.3 && cy > 0.5 - cfg.handNearFaceMargin) {
        handNearFace = true;
      }
    }
  }

  if (handCenter) {
    tracker.handMotionHistory.push([now, handCenter]);
    while (
      tracker.handMotionHistory.length &&
      now - tracker.handMotionHistory[0][0] > cfg.objectPlayMotionWindow
    ) {
      tracker.handMotionHistory.shift();
    }
  }

  const handMotionScore = () => {
    const pts = tracker.handMotionHistory.map(([, p]) => p);
    if (pts.length < 2) return 0;
    let total = 0;
    for (let i = 1; i < pts.length; i += 1) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    return total;
  };

  const lookingDown = pitch < -cfg.pitchDownDeg;
  const lookingUpOrSideExtreme = pitch > cfg.pitchUpDeg;
  const inOtherScreenZone =
    cfg.otherScreenEnabled &&
    Math.abs(yaw) >= cfg.otherScreenYawMin &&
    Math.abs(yaw) <= cfg.otherScreenYawMax;

  if (lookingDown) {
    if (handNearFace) return STATE_PHONE_USE;
    const motion = handMotionScore();
    if (motion > cfg.objectPlayMotionThresh) {
      tracker.objectPlayCount += 1;
      return STATE_OBJECT_PLAY;
    }
    return STATE_LOOKING_DOWN_DESK;
  }

  if (inOtherScreenZone) return STATE_OTHER_SCREEN;

  const gazeAway = cfg.eyeGazeEnabled && gaze.lookingAway;
  if (Math.abs(yaw) > cfg.yawAwayDeg || lookingUpOrSideExtreme || gazeAway) {
    return STATE_LOOKING_AWAY;
  }

  const motion = handMotionScore();
  if (motion > cfg.objectPlayMotionThresh && handNearFace) {
    tracker.objectPlayCount += 1;
    return STATE_OBJECT_PLAY;
  }

  return STATE_ON_SCREEN;
}

export function tickAlerts(tracker, cfg, now, logFn) {
  tracker.pruneSwitchLog(now);
  if (tracker.switchesInWindow() >= cfg.switchAlertCount) {
    if (!tracker.switchAlertTriggered) {
      tracker.switchAlertTriggered = true;
      logFn(
        now,
        `activity_switching_alert (${tracker.switchesInWindow()} switches/${Math.floor(cfg.switchWindowSeconds)}s)`,
      );
    }
  } else {
    tracker.switchAlertTriggered = false;
  }

  if (
    AWAY_STATES.has(tracker.state) &&
    now - tracker.stateStartT >= cfg.staringAwayDuration &&
    !tracker.staringAwayTriggered
  ) {
    tracker.staringAwayTriggered = true;
    logFn(now, `staring_away_sustained (state=${tracker.state})`);
  }
}

export function summaryLines(tracker) {
  const total = Math.max(0.1, tracker.engagedSeconds + tracker.disengagedSeconds);
  const rate = (tracker.engagedSeconds / total) * 100;
  const lines = [
    `Overall Engagement:    ${rate.toFixed(1)}% (${tracker.isEngaged ? "ENGAGED: YES" : "NOT ENGAGED: NO"})`,
    `Engaged (YES):         ${tracker.engagedSeconds.toFixed(1)}s`,
    `Disengaged (NO):       ${tracker.disengagedSeconds.toFixed(1)}s`,
    `yawns detected:        ${tracker.yawnCount}`,
    `left-frame events:     ${tracker.leftFrameCount}`,
    `looking-around events: ${tracker.lookingAroundCount}`,
    `object-play events:    ${tracker.objectPlayCount}`,
    `total state switches:  ${tracker.totalSwitches}`,
  ];
  const entries = Object.entries(tracker.stateDurations).sort((a, b) => b[1] - a[1]);
  if (entries.length) {
    lines.push("time in each state (s):");
    for (const [state, dur] of entries) {
      lines.push(`  ${state.padEnd(26)} ${dur.toFixed(1).padStart(8)}`);
    }
  }
  return lines;
}
