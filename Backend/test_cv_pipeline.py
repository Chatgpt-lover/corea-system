"""
Verification script for Engagement_monitor.py upgraded features.
Tests One-Euro filter, EAR calculation, iris gaze math, and binary engagement state.
"""

import os
import sys
import math
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from Engagement_monitor import (
    Config,
    OneEuroFilter,
    Tracker,
    eye_aspect_ratio,
    estimate_iris_gaze,
    STATE_ON_SCREEN,
    STATE_LOOKING_AWAY,
    STATE_PHONE_USE,
    LEFT_EYE_EAR_INDICES,
    RIGHT_EYE_EAR_INDICES,
)

def test_cv_features():
    print("[1/4] Testing One-Euro Filter...")
    f = OneEuroFilter(t0=0.0, x0=10.0, min_cutoff=1.0, beta=0.007)
    val1 = f.filter(0.05, 10.2)
    val2 = f.filter(0.10, 10.1)
    assert abs(val1 - 10.0) < 1.0
    print("  [PASS] One-Euro filter smoothed values correctly.")

    print("[2/4] Testing Eye Aspect Ratio (EAR)...")
    # Mock landmarks for open eye
    class MockPoint:
        def __init__(self, x, y):
            self.x, self.y = x, y

    # 6 points: [p1(corner1), p2(top1), p3(top2), p4(corner2), p5(bot2), p6(bot1)]
    landmarks = [MockPoint(0, 0)] * 500
    # Left eye: [362, 385, 387, 263, 373, 380]
    landmarks[362] = MockPoint(0.40, 0.50) # inner
    landmarks[263] = MockPoint(0.50, 0.50) # outer (width = 0.10)
    landmarks[385] = MockPoint(0.43, 0.48) # top1
    landmarks[380] = MockPoint(0.43, 0.52) # bot1 (height1 = 0.04)
    landmarks[387] = MockPoint(0.47, 0.48) # top2
    landmarks[373] = MockPoint(0.47, 0.52) # bot2 (height2 = 0.04)

    ear_open = eye_aspect_ratio(landmarks, LEFT_EYE_EAR_INDICES)
    # EAR = (0.04 + 0.04) / (2 * 0.10) = 0.08 / 0.20 = 0.40
    assert 0.35 < ear_open < 0.45
    print(f"  [PASS] Open eye EAR = {ear_open:.2f} (above 0.20 threshold).")

    # Mock closed eye (drowsy)
    landmarks[385] = MockPoint(0.43, 0.50)
    landmarks[380] = MockPoint(0.43, 0.50)
    landmarks[387] = MockPoint(0.47, 0.50)
    landmarks[373] = MockPoint(0.47, 0.50)
    ear_closed = eye_aspect_ratio(landmarks, LEFT_EYE_EAR_INDICES)
    assert ear_closed < 0.10
    print(f"  [PASS] Closed eye EAR = {ear_closed:.2f} (triggers drowsiness).")

    print("[3/4] Testing Iris Gaze Estimation...")
    cfg = Config()
    # Left eye outer: 263 (0.60), inner: 362 (0.40). Center = 0.50
    landmarks[263] = MockPoint(0.60, 0.50)
    landmarks[362] = MockPoint(0.40, 0.50)
    landmarks[473] = MockPoint(0.50, 0.50) # Iris centered

    # Right eye outer: 33 (0.20), inner: 133 (0.40). Center = 0.30
    landmarks[33] = MockPoint(0.20, 0.50)
    landmarks[133] = MockPoint(0.40, 0.50)
    landmarks[468] = MockPoint(0.30, 0.50) # Iris centered

    gaze_center = estimate_iris_gaze(landmarks, cfg)
    assert not gaze_center["looking_away"]
    assert 0.45 <= gaze_center["horizontal"] <= 0.55
    print("  [PASS] Centered iris gaze recognized as ON SCREEN.")

    # Looking far left
    landmarks[473] = MockPoint(0.42, 0.50)
    landmarks[468] = MockPoint(0.22, 0.50)
    gaze_away = estimate_iris_gaze(landmarks, cfg)
    assert gaze_away["looking_away"]
    print("  [PASS] Shifted iris gaze recognized as LOOKING AWAY.")

    print("[4/4] Testing Binary Engagement State Transitions...")
    tracker = Tracker(cfg=cfg)
    now = 100.0
    tracker.last_eval_t = now

    # 1. Neutral on-screen: should be ENGAGED: YES
    tracker.state = STATE_ON_SCREEN
    tracker.evaluate_binary_engagement(now + 1.0)
    assert tracker.is_engaged is True
    assert tracker.engaged_seconds == 1.0
    print("  [PASS] STATE_ON_SCREEN evaluated to ENGAGED: YES.")

    # 2. State changes to phone_use: should be ENGAGED: NO
    tracker.state = STATE_PHONE_USE
    tracker.evaluate_binary_engagement(now + 2.0)
    assert tracker.is_engaged is False
    assert tracker.disengaged_seconds == 1.0
    print("  [PASS] STATE_PHONE_USE evaluated to ENGAGED: NO.")

    # 3. Yawning on screen: should be ENGAGED: NO
    tracker.state = STATE_ON_SCREEN
    tracker.is_yawning = True
    tracker.evaluate_binary_engagement(now + 3.0)
    assert tracker.is_engaged is False
    print("  [PASS] Yawning on screen evaluated to ENGAGED: NO.")

    print("\nAll CV and Binary Engagement unit tests PASSED successfully!")

if __name__ == "__main__":
    test_cv_features()
