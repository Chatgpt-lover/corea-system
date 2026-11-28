"""
Classroom Engagement / Attention Monitor
=========================================

IMPORTANT — READ BEFORE USE
----------------------------
This script detects OBSERVABLE BEHAVIORS from webcam video (head pose, gaze
direction, yawning, blinking/drowsiness, hand/object activity, presence in frame).
It does NOT diagnose ADHD or any medical/psychological condition, and it should never be
used to label a student as having ADHD. Distraction, yawning, and fidgeting
have countless ordinary causes (boredom, fatigue, poor sleep, room
temperature, an interesting bug on the desk, etc.) and are not, by
themselves, evidence of any disorder. Treat the output purely as a rough,
error-prone engagement/attention signal — useful for a teacher to notice
patterns, never as a diagnostic or disciplinary tool.

WHAT IT DETECTS
----------------
1. looking_away              - head or eyes turned away from the screen
2. looking_around            - repeated head-turn direction changes (scanning room)
3. phone_use (heuristic)     - looking down + hand raised near lower-face/chest area
4. yawning                   - mouth-aspect-ratio spike sustained over time
5. drowsiness / microsleep   - prolonged eye closure (low EAR) beyond threshold
6. looking_down_desk         - sustained downward head pitch, no hand near face
7. looking_at_other_screen   - sustained sideways gaze into a configurable zone
8. left_frame                - face not detected (out of camera view)
9. object_play               - hand fidgeting near desk while not using laptop
10. staring_away             - any away state sustained beyond a long threshold
11. activity_switching       - rapid state fluctuations in rolling window
12. ENGAGED: YES / NO        - Binary overall engagement status

REQUIREMENTS
------------
pip install mediapipe opencv-python numpy sounddevice requests

USAGE
-----
python Engagement_monitor.py                              # webcam, live overlay
python Engagement_monitor.py --backend-url http://localhost:8000  # live sync to backend
python Engagement_monitor.py --video in.mp4               # process a video file
python Engagement_monitor.py --no-display --csv log.csv    # headless CSV logging
"""

import argparse
import csv
import math
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Optional, Tuple

import cv2
import numpy as np
import mediapipe as mp

try:
    import sounddevice as sd
    _SOUND_AVAILABLE = True
except Exception:
    _SOUND_AVAILABLE = False


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

@dataclass
class Config:
    # Head-pose thresholds, in degrees
    yaw_away_deg: float = 25.0
    pitch_down_deg: float = 18.0
    pitch_up_deg: float = 20.0

    # Optional second-screen zone
    other_screen_yaw_range: tuple = (25.0, 55.0)

    # Sustained-state timing (seconds)
    min_state_duration: float = 0.6
    staring_away_duration: float = 8.0
    left_frame_duration: float = 1.0

    # Yawning (mouth aspect ratio)
    mar_threshold: float = 0.55
    yawn_min_frames: int = 8

    # Eye Aspect Ratio (EAR) & Drowsiness
    ear_threshold: float = 0.20
    drowsiness_duration: float = 1.2   # seconds of eyes-closed to trigger alert

    # Iris Eye Gaze Tracking
    gaze_enabled: bool = True
    gaze_away_thresh_low: float = 0.32
    gaze_away_thresh_high: float = 0.68

    # Hand / object heuristics
    hand_near_face_margin: float = 0.18
    object_play_motion_window: float = 3.0
    object_play_motion_thresh: float = 0.05

    # Activity switching
    switch_window_seconds: float = 60.0
    switch_alert_count: int = 6

    # Filtering (One-Euro filter for low-jitter, low-lag tracking)
    use_one_euro_filter: bool = True
    one_euro_min_cutoff: float = 1.0
    one_euro_beta: float = 0.007
    one_euro_d_cutoff: float = 1.0
    ema_alpha: float = 0.3

    # Audible alerts
    sound_enabled: bool = True
    sound_cooldown: float = 5.0
    siren_duration: float = 1.2
    siren_low_hz: float = 500.0
    siren_high_hz: float = 1100.0
    siren_sweep_hz: float = 3.0
    siren_volume: float = 0.35
    sample_rate: int = 44100
    alert_on: tuple = (
        "-> phone_use",
        "-> left_frame",
        "staring_away_sustained",
        "activity_switching_alert",
        "drowsiness_alert",
    )


CFG = Config()


# --------------------------------------------------------------------------
# One-Euro Filter (Adaptive Low-Pass Filter)
# --------------------------------------------------------------------------

class OneEuroFilter:
    def __init__(self, t0: float, x0: float, dx0: float = 0.0, min_cutoff: float = 1.0, beta: float = 0.007, d_cutoff: float = 1.0):
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.x_prev = float(x0)
        self.dx_prev = float(dx0)
        self.t_prev = float(t0)

    @staticmethod
    def _alpha(dt: float, cutoff: float) -> float:
        r = 2 * math.pi * cutoff * dt
        return r / (r + 1)

    def filter(self, t: float, x: float) -> float:
        dt = max(1e-4, t - self.t_prev)
        self.t_prev = t

        dx = (x - self.x_prev) / dt
        a_d = self._alpha(dt, self.d_cutoff)
        dx_hat = a_d * dx + (1.0 - a_d) * self.dx_prev
        self.dx_prev = dx_hat

        cutoff = self.min_cutoff + self.beta * abs(dx_hat)
        a = self._alpha(dt, cutoff)
        x_hat = a * x + (1.0 - a) * self.x_prev
        self.x_prev = x_hat
        return x_hat


# --------------------------------------------------------------------------
# Threaded Camera for Zero-Lag Frame Acquisition
# --------------------------------------------------------------------------

class ThreadedCamera:
    """Reads webcam frames in a separate thread to prevent buffer buildup."""
    def __init__(self, src=0):
        self.cap = cv2.VideoCapture(src)
        self.grabbed, self.frame = self.cap.read()
        self.started = False
        self.lock = threading.Lock()

    def start(self):
        if self.started:
            return self
        self.started = True
        self.thread = threading.Thread(target=self._update, daemon=True)
        self.thread.start()
        return self

    def _update(self):
        while self.started:
            grabbed, frame = self.cap.read()
            with self.lock:
                self.grabbed = grabbed
                self.frame = frame
            if not grabbed:
                break
            time.sleep(0.005)

    def read(self) -> Tuple[bool, Optional[np.ndarray]]:
        with self.lock:
            if not self.grabbed or self.frame is None:
                return False, None
            return True, self.frame.copy()

    def release(self):
        self.started = False
        if hasattr(self, "thread"):
            self.thread.join(timeout=0.5)
        self.cap.release()

    def isOpened(self) -> bool:
        return self.cap.isOpened()


# --------------------------------------------------------------------------
# Audible alert (synthesized siren)
# --------------------------------------------------------------------------

def generate_siren(cfg: Config) -> np.ndarray:
    t = np.linspace(0, cfg.siren_duration, int(cfg.sample_rate * cfg.siren_duration), endpoint=False)
    freq = cfg.siren_low_hz + (cfg.siren_high_hz - cfg.siren_low_hz) * (
        0.5 + 0.5 * np.sin(2 * np.pi * cfg.siren_sweep_hz * t)
    )
    phase = 2 * np.pi * np.cumsum(freq) / cfg.sample_rate
    wave = np.sin(phase)
    fade_len = int(0.03 * cfg.sample_rate)
    envelope = np.ones_like(wave)
    envelope[:fade_len] = np.linspace(0, 1, fade_len)
    envelope[-fade_len:] = np.linspace(1, 0, fade_len)
    wave = wave * envelope * cfg.siren_volume
    return wave.astype(np.float32)


class AlertSound:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.waveform = generate_siren(cfg) if (cfg.sound_enabled and _SOUND_AVAILABLE) else None
        self.last_played = -1e9
        if cfg.sound_enabled and not _SOUND_AVAILABLE:
            print("[warning] sounddevice not available — alerts will be silent.")

    def maybe_play(self, event: str, now: float, log_fn):
        if not self.cfg.sound_enabled or self.waveform is None:
            return
        if not any(trigger in event for trigger in self.cfg.alert_on):
            return
        if now - self.last_played < self.cfg.sound_cooldown:
            return
        self.last_played = now
        try:
            sd.play(self.waveform, self.cfg.sample_rate)
        except Exception as e:
            print(f"[warning] failed to play alert sound: {e}")
        log_fn(now, f"alert_sound_played (trigger={event})")


# --------------------------------------------------------------------------
# Computer Vision & MediaPipe Landmarks
# --------------------------------------------------------------------------

mp_face_mesh = mp.solutions.face_mesh
mp_hands = mp.solutions.hands
mp_drawing = mp.solutions.drawing_utils
mp_styles = mp.solutions.drawing_styles

# Head pose landmarks
NOSE_TIP = 1
CHIN = 152
LEFT_EYE_OUTER = 33
RIGHT_EYE_OUTER = 263
MOUTH_LEFT = 61
MOUTH_RIGHT = 291
UPPER_LIP = 13
LOWER_LIP = 14

# Eye & Iris landmarks for gaze tracking (from 478-point topology)
IRIS_RIGHT_CENTER = 468
IRIS_LEFT_CENTER = 473
GAZE_LEFT_OUTER = 263
GAZE_LEFT_INNER = 362
GAZE_RIGHT_OUTER = 33
GAZE_RIGHT_INNER = 133

# Eye Aspect Ratio (EAR) contours: [p1, p2, p3, p4, p5, p6]
LEFT_EYE_EAR_INDICES = [362, 385, 387, 263, 373, 380]
RIGHT_EYE_EAR_INDICES = [33, 160, 158, 133, 153, 144]

MODEL_POINTS_3D = np.array([
    (0.0, 0.0, 0.0),          # Nose tip
    (0.0, -63.6, -12.5),      # Chin
    (-43.3, 32.7, -26.0),     # Left eye outer corner
    (43.3, 32.7, -26.0),      # Right eye outer corner
    (-28.9, -28.9, -24.1),    # Mouth left corner
    (28.9, -28.9, -24.1),     # Mouth right corner
], dtype=np.float64)


def rotation_matrix_to_euler(R):
    sy = math.sqrt(R[0, 0] ** 2 + R[1, 0] ** 2)
    singular = sy < 1e-6
    if not singular:
        pitch = math.atan2(-R[2, 0], sy)
        yaw = math.atan2(R[1, 0], R[0, 0])
        roll = math.atan2(R[2, 1], R[2, 2])
    else:
        pitch = math.atan2(-R[2, 0], sy)
        yaw = 0
        roll = math.atan2(-R[1, 2], R[1, 1])
    return math.degrees(yaw), math.degrees(pitch), math.degrees(roll)


def estimate_head_pose(landmarks, frame_w, frame_h):
    image_points = np.array([
        (landmarks[NOSE_TIP].x * frame_w, landmarks[NOSE_TIP].y * frame_h),
        (landmarks[CHIN].x * frame_w, landmarks[CHIN].y * frame_h),
        (landmarks[LEFT_EYE_OUTER].x * frame_w, landmarks[LEFT_EYE_OUTER].y * frame_h),
        (landmarks[RIGHT_EYE_OUTER].x * frame_w, landmarks[RIGHT_EYE_OUTER].y * frame_h),
        (landmarks[MOUTH_LEFT].x * frame_w, landmarks[MOUTH_LEFT].y * frame_h),
        (landmarks[MOUTH_RIGHT].x * frame_w, landmarks[MOUTH_RIGHT].y * frame_h),
    ], dtype=np.float64)

    focal_length = frame_w
    center = (frame_w / 2, frame_h / 2)
    camera_matrix = np.array([
        [focal_length, 0, center[0]],
        [0, focal_length, center[1]],
        [0, 0, 1],
    ], dtype=np.float64)
    dist_coeffs = np.zeros((4, 1))

    ok, rvec, tvec = cv2.solvePnP(
        MODEL_POINTS_3D, image_points, camera_matrix, dist_coeffs,
        flags=cv2.SOLVEPNP_ITERATIVE,
    )
    if not ok:
        return None
    R, _ = cv2.Rodrigues(rvec)
    return rotation_matrix_to_euler(R)


def mouth_aspect_ratio(landmarks):
    upper = np.array([landmarks[UPPER_LIP].x, landmarks[UPPER_LIP].y])
    lower = np.array([landmarks[LOWER_LIP].x, landmarks[LOWER_LIP].y])
    left = np.array([landmarks[MOUTH_LEFT].x, landmarks[MOUTH_LEFT].y])
    right = np.array([landmarks[MOUTH_RIGHT].x, landmarks[MOUTH_RIGHT].y])
    vertical = np.linalg.norm(upper - lower)
    horizontal = np.linalg.norm(left - right)
    if horizontal < 1e-6:
        return 0.0
    return vertical / horizontal


def eye_aspect_ratio(landmarks, indices):
    """Compute Eye Aspect Ratio (EAR) for blink and drowsiness detection."""
    p1 = np.array([landmarks[indices[0]].x, landmarks[indices[0]].y])
    p2 = np.array([landmarks[indices[1]].x, landmarks[indices[1]].y])
    p3 = np.array([landmarks[indices[2]].x, landmarks[indices[2]].y])
    p4 = np.array([landmarks[indices[3]].x, landmarks[indices[3]].y])
    p5 = np.array([landmarks[indices[4]].x, landmarks[indices[4]].y])
    p6 = np.array([landmarks[indices[5]].x, landmarks[indices[5]].y])

    dist_v1 = np.linalg.norm(p2 - p6)
    dist_v2 = np.linalg.norm(p3 - p5)
    dist_h = np.linalg.norm(p1 - p4)
    if dist_h < 1e-6:
        return 0.0
    return float((dist_v1 + dist_v2) / (2.0 * dist_h))


def estimate_iris_gaze(landmarks, cfg: Config) -> dict:
    """Calculate eye iris gaze ratios and whether user is looking away."""
    if len(landmarks) < 478:
        return {"horizontal": 0.5, "looking_away": False, "r_left": 0.5, "r_right": 0.5}

    outer_left = landmarks[GAZE_LEFT_OUTER]
    inner_left = landmarks[GAZE_LEFT_INNER]
    iris_left = landmarks[IRIS_LEFT_CENTER]

    outer_right = landmarks[GAZE_RIGHT_OUTER]
    inner_right = landmarks[GAZE_RIGHT_INNER]
    iris_right = landmarks[IRIS_RIGHT_CENTER]

    w_left = outer_left.x - inner_left.x
    w_right = inner_right.x - outer_right.x

    r_left = 0.5
    r_right = 0.5
    if abs(w_left) > 1e-6:
        r_left = (iris_left.x - inner_left.x) / w_left
    if abs(w_right) > 1e-6:
        r_right = (iris_right.x - outer_right.x) / w_right

    h_gaze = (r_left + r_right) / 2.0
    looking_left = r_left < cfg.gaze_away_thresh_low and r_right < cfg.gaze_away_thresh_low
    looking_right = r_left > cfg.gaze_away_thresh_high and r_right > cfg.gaze_away_thresh_high
    looking_away = looking_left or looking_right

    return {
        "horizontal": h_gaze,
        "looking_away": looking_away,
        "r_left": r_left,
        "r_right": r_right,
    }


# --------------------------------------------------------------------------
# State Tracking & Binary YES / NO Engagement
# --------------------------------------------------------------------------

STATE_ON_SCREEN = "on_screen"
STATE_LOOKING_AWAY = "looking_away"
STATE_LOOKING_DOWN_DESK = "looking_down_desk"
STATE_PHONE_USE = "phone_use"
STATE_OTHER_SCREEN = "looking_at_other_screen"
STATE_LEFT_FRAME = "left_frame"
STATE_OBJECT_PLAY = "object_play"

AWAY_STATES = {
    STATE_LOOKING_AWAY, STATE_LOOKING_DOWN_DESK, STATE_PHONE_USE,
    STATE_OTHER_SCREEN, STATE_LEFT_FRAME,
}


@dataclass
class Tracker:
    cfg: Config
    state: str = STATE_ON_SCREEN
    state_start_t: float = field(default_factory=time.time)
    pending_state: str = STATE_ON_SCREEN
    pending_since: float = field(default_factory=time.time)

    # Filtering
    filter_yaw: Optional[OneEuroFilter] = None
    filter_pitch: Optional[OneEuroFilter] = None
    ema_yaw: float = 0.0
    ema_pitch: float = 0.0
    ema_init: bool = False

    # Metrics
    yawn_run: int = 0
    yawn_count: int = 0
    is_yawning: bool = False

    # Blinks & Drowsiness
    blink_count: int = 0
    eyes_closed: bool = False
    eyes_closed_since: Optional[float] = None
    is_drowsy: bool = False
    drowsiness_alert_triggered: bool = False

    # Iris Gaze
    gaze_looking_away: bool = False
    gaze_h: float = 0.5

    # Head scanning & Presence
    no_face_since: Optional[float] = None
    left_frame_count: int = 0
    last_yaw_sign: int = 0
    direction_changes: deque = field(default_factory=lambda: deque())
    looking_around_count: int = 0

    # Switching & Hand motion
    switch_log: deque = field(default_factory=lambda: deque())
    total_switches: int = 0
    hand_motion_history: deque = field(default_factory=lambda: deque())
    object_play_count: int = 0

    # Binary YES/NO tracking
    is_engaged: bool = True
    engaged_seconds: float = 0.0
    disengaged_seconds: float = 0.0
    last_eval_t: float = field(default_factory=time.time)

    state_durations: dict = field(default_factory=lambda: {})
    events: list = field(default_factory=list)
    staring_away_triggered: bool = False

    def smooth(self, yaw: float, pitch: float, now: float):
        if self.cfg.use_one_euro_filter:
            if self.filter_yaw is None:
                self.filter_yaw = OneEuroFilter(now, yaw, min_cutoff=self.cfg.one_euro_min_cutoff, beta=self.cfg.one_euro_beta)
                self.filter_pitch = OneEuroFilter(now, pitch, min_cutoff=self.cfg.one_euro_min_cutoff, beta=self.cfg.one_euro_beta)
            return self.filter_yaw.filter(now, yaw), self.filter_pitch.filter(now, pitch)
        else:
            if not self.ema_init:
                self.ema_yaw, self.ema_pitch = yaw, pitch
                self.ema_init = True
            else:
                a = self.cfg.ema_alpha
                self.ema_yaw = a * yaw + (1 - a) * self.ema_yaw
                self.ema_pitch = a * pitch + (1 - a) * self.ema_pitch
            return self.ema_yaw, self.ema_pitch

    def _commit_state(self, new_state: str, now: float, log_fn):
        if new_state != self.state:
            elapsed = now - self.state_start_t
            self.state_durations[self.state] = self.state_durations.get(self.state, 0.0) + elapsed
            log_fn(now, f"state_change: {self.state} -> {new_state} (after {elapsed:.1f}s)")
            self.switch_log.append(now)
            self.total_switches += 1
            self.state = new_state
            self.state_start_t = now
            self.staring_away_triggered = False

    def update_state(self, candidate_state: str, now: float, log_fn):
        if candidate_state != self.pending_state:
            self.pending_state = candidate_state
            self.pending_since = now
        elif now - self.pending_since >= self.cfg.min_state_duration:
            self._commit_state(candidate_state, now, log_fn)

    def evaluate_binary_engagement(self, now: float):
        """Update real-time binary YES / NO engagement flag and time counters."""
        dt = max(0.0, now - self.last_eval_t)
        self.last_eval_t = now

        # Engaged = ON SCREEN, eyes open, not yawning, not drowsy, not looking away
        self.is_engaged = (
            self.state == STATE_ON_SCREEN
            and not self.is_yawning
            and not self.is_drowsy
            and not self.gaze_looking_away
        )

        if self.is_engaged:
            self.engaged_seconds += dt
        else:
            self.disengaged_seconds += dt

    def prune_switch_log(self, now: float):
        window = self.cfg.switch_window_seconds
        while self.switch_log and now - self.switch_log[0] > window:
            self.switch_log.popleft()

    def switches_in_window(self) -> int:
        return len(self.switch_log)

    def finalize(self, now: float):
        elapsed = now - self.state_start_t
        self.state_durations[self.state] = self.state_durations.get(self.state, 0.0) + elapsed
        self.evaluate_binary_engagement(now)


# --------------------------------------------------------------------------
# Frame Classifier
# --------------------------------------------------------------------------

def classify_frame(face_landmarks, hand_landmarks_list, frame_w, frame_h,
                   tracker: Tracker, cfg: Config, now: float, log_fn):
    if face_landmarks is None:
        if tracker.no_face_since is None:
            tracker.no_face_since = now
        if now - tracker.no_face_since >= cfg.left_frame_duration:
            return STATE_LEFT_FRAME
        return tracker.state

    tracker.no_face_since = None
    landmarks = face_landmarks.landmark

    pose = estimate_head_pose(landmarks, frame_w, frame_h)
    if pose is None:
        return tracker.state
    yaw, pitch, _roll = pose
    yaw, pitch = tracker.smooth(yaw, pitch, now)

    # 1. Iris Gaze Estimation
    if cfg.gaze_enabled:
        gaze_res = estimate_iris_gaze(landmarks, cfg)
        tracker.gaze_looking_away = gaze_res["looking_away"]
        tracker.gaze_h = gaze_res["horizontal"]
    else:
        tracker.gaze_looking_away = False

    # 2. Eye Aspect Ratio & Drowsiness
    ear_left = eye_aspect_ratio(landmarks, LEFT_EYE_EAR_INDICES)
    ear_right = eye_aspect_ratio(landmarks, RIGHT_EYE_EAR_INDICES)
    avg_ear = (ear_left + ear_right) / 2.0

    if avg_ear < cfg.ear_threshold:
        if not tracker.eyes_closed:
            tracker.eyes_closed = True
            tracker.eyes_closed_since = now
        elif now - tracker.eyes_closed_since >= cfg.drowsiness_duration:
            if not tracker.is_drowsy:
                tracker.is_drowsy = True
                log_fn(now, "drowsiness_alert (sustained eyes closed)")
    else:
        if tracker.eyes_closed:
            # Reopened eyes — count as blink if short duration
            if now - tracker.eyes_closed_since < cfg.drowsiness_duration:
                tracker.blink_count += 1
            tracker.eyes_closed = False
            tracker.eyes_closed_since = None
            tracker.is_drowsy = False

    # 3. Scanning room check
    sign = 1 if yaw > 5 else (-1 if yaw < -5 else 0)
    if sign != 0 and sign != tracker.last_yaw_sign and tracker.last_yaw_sign != 0:
        tracker.direction_changes.append(now)
        tracker.looking_around_count += 1
        log_fn(now, "head_direction_change (scanning room)")
    if sign != 0:
        tracker.last_yaw_sign = sign
    while tracker.direction_changes and now - tracker.direction_changes[0] > 10.0:
        tracker.direction_changes.popleft()

    # 4. Yawning check
    mar = mouth_aspect_ratio(landmarks)
    if mar > cfg.mar_threshold:
        tracker.yawn_run += 1
        if tracker.yawn_run == cfg.yawn_min_frames and not tracker.is_yawning:
            tracker.is_yawning = True
            tracker.yawn_count += 1
            log_fn(now, f"yawn_detected (count={tracker.yawn_count})")
    else:
        tracker.yawn_run = 0
        tracker.is_yawning = False

    # 5. Hand near lower face/chest heuristic
    hand_near_face = False
    hand_center = None
    if hand_landmarks_list:
        for hand_landmarks in hand_landmarks_list:
            xs = [lm.x for lm in hand_landmarks.landmark]
            ys = [lm.y for lm in hand_landmarks.landmark]
            cx, cy = sum(xs) / len(xs), sum(ys) / len(ys)
            hand_center = (cx, cy)
            if abs(cx - 0.5) < 0.30 and cy > (0.5 - cfg.hand_near_face_margin):
                hand_near_face = True

    if hand_center is not None:
        tracker.hand_motion_history.append((now, hand_center))
        while (tracker.hand_motion_history and
               now - tracker.hand_motion_history[0][0] > cfg.object_play_motion_window):
            tracker.hand_motion_history.popleft()

    def hand_motion_score():
        pts = [p for _, p in tracker.hand_motion_history]
        if len(pts) < 2:
            return 0.0
        total = 0.0
        for i in range(1, len(pts)):
            dx = pts[i][0] - pts[i - 1][0]
            dy = pts[i][1] - pts[i - 1][1]
            total += math.hypot(dx, dy)
        return total

    looking_down = pitch < -cfg.pitch_down_deg
    looking_up_or_side_extreme = pitch > cfg.pitch_up_deg

    lo, hi = cfg.other_screen_yaw_range if cfg.other_screen_yaw_range else (None, None)
    in_other_screen_zone = (
        cfg.other_screen_yaw_range is not None and lo <= abs(yaw) <= hi
    )

    if looking_down:
        if hand_near_face:
            return STATE_PHONE_USE
        motion = hand_motion_score()
        if motion > cfg.object_play_motion_thresh:
            tracker.object_play_count += 1
            return STATE_OBJECT_PLAY
        return STATE_LOOKING_DOWN_DESK

    if in_other_screen_zone:
        return STATE_OTHER_SCREEN

    if abs(yaw) > cfg.yaw_away_deg or looking_up_or_side_extreme or tracker.gaze_looking_away:
        return STATE_LOOKING_AWAY

    motion = hand_motion_score()
    if motion > cfg.object_play_motion_thresh and hand_near_face:
        tracker.object_play_count += 1
        return STATE_OBJECT_PLAY

    return STATE_ON_SCREEN


# --------------------------------------------------------------------------
# Backend Synchronization Client
# --------------------------------------------------------------------------

class BackendSyncClient:
    """Streams events and session lifecycle to the FastAPI backend."""
    def __init__(self, backend_url: str):
        self.backend_url = backend_url.rstrip("/")
        self.session_id = f"cv_{int(time.time())}"
        self.buffer = []
        self.last_flush = time.time()
        self.active = True

    def start_session(self):
        try:
            import requests
            res = requests.post(f"{self.backend_url}/api/sessions/start", json={
                "session_id": self.session_id,
                "client_type": "python_cv",
                "start_time": time.time()
            }, timeout=2.0)
            if res.status_code == 200:
                print(f"[BackendSync] Connected to backend: session {self.session_id}")
        except Exception as e:
            print(f"[BackendSync] Could not reach backend at {self.backend_url}: {e}")

    def log_event(self, ts: float, event: str, is_engaged: bool, state: str):
        self.buffer.append({
            "timestamp": ts,
            "event_name": event,
            "is_engaged": is_engaged,
            "state": state,
        })
        if time.time() - self.last_flush >= 3.0 or len(self.buffer) >= 15:
            self.flush()

    def flush(self):
        if not self.buffer:
            return
        try:
            import requests
            requests.post(
                f"{self.backend_url}/api/sessions/{self.session_id}/events",
                json={"events": self.buffer},
                timeout=2.0,
            )
            self.buffer.clear()
            self.last_flush = time.time()
        except Exception:
            pass

    def end_session(self, engaged_sec: float, disengaged_sec: float, switches: int, summary: dict):
        self.flush()
        try:
            import requests
            requests.post(f"{self.backend_url}/api/sessions/{self.session_id}/end", json={
                "end_time": time.time(),
                "engaged_seconds": engaged_sec,
                "disengaged_seconds": disengaged_sec,
                "total_switches": switches,
                "summary_data": summary,
            }, timeout=2.0)
            print(f"[BackendSync] Session finalized on backend.")
        except Exception:
            pass


# --------------------------------------------------------------------------
# Visualization & HUD
# --------------------------------------------------------------------------

def draw_overlay(frame, tracker: Tracker, cfg: Config, now: float):
    h, w = frame.shape[:2]

    # --- TOP BINARY ENGAGED BADGE ---
    is_eng = tracker.is_engaged
    badge_label = "ENGAGED: YES" if is_eng else f"ENGAGED: NO ({tracker.state})"
    badge_color = (30, 200, 30) if is_eng else (30, 30, 220)  # Bright Green vs Bright Red

    cv2.rectangle(frame, (12, 12), (380, 52), (0, 0, 0), -1)
    cv2.rectangle(frame, (10, 10), (378, 50), badge_color, -1)
    cv2.putText(frame, badge_label, (20, 38), cv2.FONT_HERSHEY_DUPLEX, 0.75, (255, 255, 255), 2, cv2.LINE_AA)

    # --- STATS HUD ---
    y = 76
    total_time = max(0.1, tracker.engaged_seconds + tracker.disengaged_seconds)
    eng_pct = (tracker.engaged_seconds / total_time) * 100.0

    lines = [
        f"Engagement: {eng_pct:.1f}% (YES: {tracker.engaged_seconds:.1f}s | NO: {tracker.disengaged_seconds:.1f}s)",
        f"Gaze: {'LOOKING AWAY' if tracker.gaze_looking_away else 'ON SCREEN'} | EAR Blinks: {tracker.blink_count}",
        f"Yawns: {tracker.yawn_count} | Drowsiness: {'ALERT' if tracker.is_drowsy else 'NORMAL'}",
        f"Looking around: {tracker.looking_around_count} | Left frame: {tracker.left_frame_count}",
        f"Switches / {int(cfg.switch_window_seconds)}s: {tracker.switches_in_window()} (total: {tracker.total_switches})",
    ]
    if tracker.state in AWAY_STATES and (now - tracker.state_start_t) >= cfg.staring_away_duration:
        lines.append("!! STARING AWAY (SUSTAINED) !!")

    for line in lines:
        cv2.putText(frame, line, (12, y), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 0, 0), 3, cv2.LINE_AA)
        color = (0, 255, 255) if "ALERT" in line or "LOOKING AWAY" in line else (0, 255, 0)
        cv2.putText(frame, line, (12, y), cv2.FONT_HERSHEY_SIMPLEX, 0.55, color, 1, cv2.LINE_AA)
        y += 22


# --------------------------------------------------------------------------
# Main Execution Runner
# --------------------------------------------------------------------------

def run(args):
    cfg = CFG
    cfg.sound_enabled = cfg.sound_enabled and not args.no_sound
    if args.alert_cooldown is not None:
        cfg.sound_cooldown = args.alert_cooldown
    if args.alert_volume is not None:
        cfg.siren_volume = max(0.0, min(1.0, args.alert_volume))

    # Initialize video capture (threaded or standard)
    if args.video or args.no_threading:
        cap = cv2.VideoCapture(args.video if args.video else args.camera_index)
        is_threaded = False
    else:
        cap = ThreadedCamera(src=args.camera_index).start()
        is_threaded = True

    if not cap.isOpened():
        raise RuntimeError("Could not open video source.")

    tracker = Tracker(cfg=cfg)
    alert = AlertSound(cfg)

    # Optional Backend sync
    backend_sync = BackendSyncClient(args.backend_url) if args.backend_url else None
    if backend_sync:
        backend_sync.start_session()

    # Optional CSV logging
    csv_writer = None
    csv_file = None
    if args.csv:
        csv_file = open(args.csv, "w", newline="")
        csv_writer = csv.writer(csv_file)
        csv_writer.writerow(["timestamp", "is_engaged", "state", "event"])

    def log_fn(ts, event):
        tracker.events.append((ts, event))
        is_eng_str = "YES" if tracker.is_engaged else "NO"
        if csv_writer:
            csv_writer.writerow([f"{ts:.2f}", is_eng_str, tracker.state, event])
        if backend_sync:
            backend_sync.log_event(ts, event, tracker.is_engaged, tracker.state)
        alert.maybe_play(event, ts, lambda t, e: tracker.events.append((t, e)))

    last_summary_t = time.time()

    with mp_face_mesh.FaceMesh(
        max_num_faces=1, refine_landmarks=True,
        min_detection_confidence=0.5, min_tracking_confidence=0.5,
    ) as face_mesh, mp_hands.Hands(
        max_num_hands=2, min_detection_confidence=0.5, min_tracking_confidence=0.5,
    ) as hands:

        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                if args.video:
                    break
                continue

            now = time.time()
            if not args.video:
                frame = cv2.flip(frame, 1)
            h, w = frame.shape[:2]
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)

            face_results = face_mesh.process(rgb)
            hand_results = hands.process(rgb)

            face_landmarks = None
            if face_results.multi_face_landmarks:
                face_landmarks = face_results.multi_face_landmarks[0]

            hand_landmarks_list = hand_results.multi_hand_landmarks or []

            candidate = classify_frame(
                face_landmarks, hand_landmarks_list, w, h, tracker, cfg, now, log_fn,
            )
            tracker.update_state(candidate, now, log_fn)
            tracker.evaluate_binary_engagement(now)

            if tracker.state == STATE_LEFT_FRAME and tracker.pending_since == now:
                tracker.left_frame_count += 1

            tracker.prune_switch_log(now)
            if tracker.switches_in_window() >= cfg.switch_alert_count:
                log_fn(now, f"activity_switching_alert ({tracker.switches_in_window()} switches/{int(cfg.switch_window_seconds)}s)")

            if (tracker.state in AWAY_STATES
                    and now - tracker.state_start_t >= cfg.staring_away_duration
                    and not tracker.staring_away_triggered):
                tracker.staring_away_triggered = True
                log_fn(now, f"staring_away_sustained (state={tracker.state})")

            if not args.no_display:
                if face_landmarks:
                    mp_drawing.draw_landmarks(
                        image=frame, landmark_list=face_landmarks,
                        connections=mp_face_mesh.FACEMESH_CONTOURS,
                        landmark_drawing_spec=None,
                        connection_drawing_spec=mp_styles.get_default_face_mesh_contours_style(),
                    )
                for hl in hand_landmarks_list:
                    mp_drawing.draw_landmarks(frame, hl, mp_hands.HAND_CONNECTIONS)

                draw_overlay(frame, tracker, cfg, now)
                cv2.imshow("Engagement Monitor (YES / NO)", frame)
                if cv2.waitKey(1) & 0xFF == ord("q"):
                    break

            if args.summary_every and now - last_summary_t >= args.summary_every:
                print_summary(tracker, now)
                last_summary_t = now

    tracker.finalize(time.time())
    cap.release()
    if not args.no_display:
        cv2.destroyAllWindows()
    if csv_file:
        csv_file.close()

    total_time = max(0.1, tracker.engaged_seconds + tracker.disengaged_seconds)
    eng_pct = (tracker.engaged_seconds / total_time) * 100.0
    summary_dict = {
        "yawn_count": tracker.yawn_count,
        "blink_count": tracker.blink_count,
        "left_frame_count": tracker.left_frame_count,
        "total_switches": tracker.total_switches,
        "engagement_rate": round(eng_pct, 1),
    }
    if backend_sync:
        backend_sync.end_session(
            tracker.engaged_seconds, tracker.disengaged_seconds, tracker.total_switches, summary_dict
        )

    print_summary(tracker, time.time(), final=True)


def print_summary(tracker: Tracker, now: float, final: bool = False):
    header = "===== FINAL ENGAGEMENT SUMMARY =====" if final else "----- periodic summary -----"
    total_time = max(0.1, tracker.engaged_seconds + tracker.disengaged_seconds)
    eng_rate = (tracker.engaged_seconds / total_time) * 100.0

    print(header)
    print(f"  Overall Engagement:    {eng_rate:5.1f}% (YES: {tracker.engaged_seconds:.1f}s | NO: {tracker.disengaged_seconds:.1f}s)")
    print(f"  Current Status:        {'ENGAGED (YES)' if tracker.is_engaged else 'NOT ENGAGED (NO)'}")
    print(f"  Blinks detected (EAR): {tracker.blink_count}")
    print(f"  Yawns detected:        {tracker.yawn_count}")
    print(f"  Left-frame events:     {tracker.left_frame_count}")
    print(f"  Looking-around events: {tracker.looking_around_count}")
    print(f"  Object-play events:    {tracker.object_play_count}")
    print(f"  Total state switches:  {tracker.total_switches}")
    if tracker.state_durations:
        print("  Time in each state (s):")
        for state, dur in sorted(tracker.state_durations.items(), key=lambda kv: -kv[1]):
            print(f"    {state:26s} {dur:8.1f}")
    print()


def parse_args():
    p = argparse.ArgumentParser(description="Behavioral engagement/attention monitor with Binary YES/NO evaluation.")
    p.add_argument("--video", type=str, default=None, help="Path to a video file instead of live webcam.")
    p.add_argument("--camera-index", type=int, default=0, help="Webcam index (default 0).")
    p.add_argument("--no-display", action="store_true", help="Run headless (no preview window).")
    p.add_argument("--no-threading", action="store_true", help="Disable threaded camera capture.")
    p.add_argument("--backend-url", type=str, default=None, help="Backend server URL (e.g. http://localhost:8000).")
    p.add_argument("--csv", type=str, default=None, help="Write an event log to this CSV path.")
    p.add_argument("--summary-every", type=float, default=0, help="Print running summary every N seconds.")
    p.add_argument("--no-sound", action="store_true", help="Disable audible alerts.")
    p.add_argument("--alert-cooldown", type=float, default=None, help="Minimum seconds between sirens.")
    p.add_argument("--alert-volume", type=float, default=None, help="Siren volume (0.0 - 1.0).")
    return p.parse_args()


if __name__ == "__main__":
    run(parse_args())