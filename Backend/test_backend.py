"""
Automated verification tests for the FastAPI Engagement Monitor backend.
"""

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient
from Backend.main import app
from Backend.database import DB_PATH

client = TestClient(app)

def test_api_flow():
    print(f"Testing API against database at: {DB_PATH}")

    # 1. Health check
    res = client.get("/")
    assert res.status_code == 200
    assert res.json()["status"] == "online"
    print("[PASS] Health check passed")

    # 2. Start session
    session_id = f"test_sess_{int(time.time())}"
    res = client.post("/api/sessions/start", json={
        "session_id": session_id,
        "client_type": "unit_test",
        "start_time": time.time()
    })
    assert res.status_code == 200
    data = res.json()
    assert data["session_id"] == session_id
    assert data["status"] == "active"
    print("[PASS] Session start passed")

    # 3. Log event batch (with binary is_engaged)
    now = time.time()
    events_payload = {
        "events": [
            {
                "timestamp": now,
                "event_name": "state_change: on_screen",
                "is_engaged": True,
                "state": "on_screen",
                "metadata": {"yaw": 1.2, "pitch": -2.1}
            },
            {
                "timestamp": now + 5.0,
                "event_name": "phone_use",
                "is_engaged": False,
                "state": "phone_use",
                "metadata": {"reason": "pitch_and_hand_proximity"}
            },
            {
                "timestamp": now + 10.0,
                "event_name": "state_change: on_screen",
                "is_engaged": True,
                "state": "on_screen"
            }
        ]
    }
    res = client.post(f"/api/sessions/{session_id}/events", json=events_payload)
    assert res.status_code == 200
    assert res.json()["inserted"] == 3
    print("[PASS] Event logging with binary YES/NO passed")

    # 4. End session
    res = client.post(f"/api/sessions/{session_id}/end", json={
        "end_time": now + 20.0,
        "engaged_seconds": 15.0,
        "disengaged_seconds": 5.0,
        "total_switches": 2,
        "summary_data": {"yawn_count": 0, "notes": "good session"}
    })
    assert res.status_code == 200
    session_data = res.json()["session"]
    assert session_data["status"] == "completed"
    assert session_data["engagement_rate"] == 75.0
    print("[PASS] Session closing and aggregate engagement calculation passed (75.0% engagement)")

    # 5. Get session details
    res = client.get(f"/api/sessions/{session_id}")
    assert res.status_code == 200
    assert len(res.json()["events"]) == 3
    print("[PASS] Session query passed")

    # 6. Export CSV
    res = client.get(f"/api/sessions/{session_id}/export")
    assert res.status_code == 200
    csv_text = res.text
    assert "YES" in csv_text
    assert "NO" in csv_text
    print("[PASS] CSV export with YES/NO columns passed")

    # 7. Overall analytics
    res = client.get("/api/analytics")
    assert res.status_code == 200
    analytics = res.json()
    assert analytics["total_sessions"] >= 1
    print("[PASS] Analytics aggregation passed")

    print("\nAll Backend tests PASSED successfully!")

if __name__ == "__main__":
    test_api_flow()
