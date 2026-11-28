export const DEFAULT_CONFIG = {
  yawAwayDeg: 25.0,
  pitchDownDeg: 18.0,
  pitchUpDeg: 20.0,
  otherScreenYawMin: 25.0,
  otherScreenYawMax: 55.0,
  otherScreenEnabled: true,
  minStateDuration: 0.6,
  staringAwayDuration: 8.0,
  leftFrameDuration: 1.0,
  marThreshold: 0.55,
  yawnMinFrames: 8,
  handNearFaceMargin: 0.18,
  objectPlayMotionWindow: 3.0,
  objectPlayMotionThresh: 0.05,
  switchWindowSeconds: 60.0,
  switchAlertCount: 6,
  emaAlpha: 0.3,
  soundEnabled: true,
  soundCooldown: 5.0,
  sirenDuration: 1.2,
  sirenLowHz: 500.0,
  sirenHighHz: 1100.0,
  sirenSweepHz: 3.0,
  sirenVolume: 0.35,
  sampleRate: 44100,
  eyeGazeEnabled: true,
  gazeAwayThreshLow: 0.32,
  gazeAwayThreshHigh: 0.68,
  alertOn: [
    "-> phone_use",
    "-> left_frame",
    "staring_away_sustained",
    "activity_switching_alert",
  ],
};

export const STATE_ON_SCREEN = "on_screen";
export const STATE_LOOKING_AWAY = "looking_away";
export const STATE_LOOKING_DOWN_DESK = "looking_down_desk";
export const STATE_PHONE_USE = "phone_use";
export const STATE_OTHER_SCREEN = "looking_at_other_screen";
export const STATE_LEFT_FRAME = "left_frame";
export const STATE_OBJECT_PLAY = "object_play";

export const AWAY_STATES = new Set([
  STATE_LOOKING_AWAY,
  STATE_LOOKING_DOWN_DESK,
  STATE_PHONE_USE,
  STATE_OTHER_SCREEN,
  STATE_LEFT_FRAME,
]);

export const STATE_LABELS = {
  [STATE_ON_SCREEN]: "On screen",
  [STATE_LOOKING_AWAY]: "Looking away",
  [STATE_LOOKING_DOWN_DESK]: "Looking down",
  [STATE_PHONE_USE]: "Phone use (heuristic)",
  [STATE_OTHER_SCREEN]: "Other screen (heuristic)",
  [STATE_LEFT_FRAME]: "Left frame",
  [STATE_OBJECT_PLAY]: "Object play",
};
