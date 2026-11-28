"""
SQLite database layer for Classroom Engagement Monitor.
Stores session metadata, timeline events, and engagement summaries.
"""

import hashlib
import json
import os
import secrets
import sqlite3
import time
from typing import Any, Dict, List, Optional

DB_PATH = os.environ.get("COREA_DB_PATH", os.path.join(os.path.dirname(os.path.abspath(__file__)), "engagement_monitor.db"))


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _hash_pw(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100000).hex()


def init_db():
    """Create database tables and indices if they do not exist."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                full_name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'teacher',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                session_id TEXT PRIMARY KEY,
                client_type TEXT NOT NULL DEFAULT 'extension',
                start_time REAL NOT NULL,
                end_time REAL,
                status TEXT NOT NULL DEFAULT 'active',
                total_events INTEGER DEFAULT 0,
                total_switches INTEGER DEFAULT 0,
                engaged_seconds REAL DEFAULT 0.0,
                disengaged_seconds REAL DEFAULT 0.0,
                engagement_rate REAL DEFAULT 0.0,
                summary_data TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                timestamp REAL NOT NULL,
                event_name TEXT NOT NULL,
                is_engaged INTEGER NOT NULL,
                state TEXT,
                metadata_json TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (session_id) REFERENCES sessions (session_id) ON DELETE CASCADE
            );
        """)

        cursor.execute("CREATE INDEX IF NOT EXISTS idx_events_session_id ON events (session_id);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events (timestamp);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_sessions_start_time ON sessions (start_time);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_users_username ON users (username);")
        conn.commit()

    seed_default_teacher()


def create_user(username: str, password: str, full_name: str = "Teacher Admin", role: str = "teacher") -> Optional[Dict[str, Any]]:
    salt = secrets.token_hex(16)
    pw_hash = _hash_pw(password, salt)
    with get_connection() as conn:
        cursor = conn.cursor()
        try:
            cursor.execute(
                """
                INSERT INTO users (username, password_hash, salt, full_name, role)
                VALUES (?, ?, ?, ?, ?)
                """,
                (username.strip().lower(), pw_hash, salt, full_name, role),
            )
            conn.commit()
            return {"username": username.strip().lower(), "full_name": full_name, "role": role}
        except sqlite3.IntegrityError:
            return None


def verify_user(username: str, password: str) -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE username = ?", (username.strip().lower(),))
        user = cursor.fetchone()
        if not user:
            return None
        pw_hash = _hash_pw(password, user["salt"])
        if pw_hash == user["password_hash"]:
            return {
                "username": user["username"],
                "full_name": user["full_name"],
                "role": user["role"],
            }
        return None


def seed_default_teacher():
    """Ensure a default teacher account exists on startup."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE username = 'teacher'")
        user = cursor.fetchone()
        if not user:
            create_user(
                username="teacher",
                password="password123",
                full_name="Teacher Admin",
                role="teacher"
            )
            print("[Database] Default teacher account initialized: username='teacher', password='password123'")



def create_session(session_id: str, client_type: str = "extension", start_time: Optional[float] = None) -> Dict[str, Any]:
    st = start_time if start_time is not None else time.time()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            INSERT INTO sessions (session_id, client_type, start_time, status)
            VALUES (?, ?, ?, 'active')
            """,
            (session_id, client_type, st),
        )
        conn.commit()
    return {"session_id": session_id, "client_type": client_type, "start_time": st, "status": "active"}


def add_events(session_id: str, events: List[Dict[str, Any]]) -> int:
    """Insert a batch of events for a session."""
    if not events:
        return 0

    rows = []
    for ev in events:
        ts = ev.get("timestamp", time.time())
        name = ev.get("event_name", "unknown")
        # Ensure is_engaged is stored as 1 (Yes) or 0 (No)
        is_eng = 1 if ev.get("is_engaged", True) else 0
        state = ev.get("state", None)
        meta = json.dumps(ev.get("metadata", {}))
        rows.append((session_id, ts, name, is_eng, state, meta))

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.executemany(
            """
            INSERT INTO events (session_id, timestamp, event_name, is_engaged, state, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        cursor.execute(
            """
            UPDATE sessions
            SET total_events = total_events + ?
            WHERE session_id = ?
            """,
            (len(rows), session_id),
        )
        conn.commit()
    return len(rows)


def close_session(
    session_id: str,
    end_time: Optional[float] = None,
    engaged_seconds: Optional[float] = None,
    disengaged_seconds: Optional[float] = None,
    total_switches: Optional[int] = None,
    summary_data: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Finalize an active session and calculate aggregate engagement metrics."""
    et = end_time if end_time is not None else time.time()

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,))
        session = cursor.fetchone()
        if not session:
            return None

        st = session["start_time"]
        total_duration = max(0.1, et - st)

        # If durations are not directly supplied by client, estimate from events
        if engaged_seconds is None or disengaged_seconds is None:
            cursor.execute(
                "SELECT is_engaged, COUNT(*) as count FROM events WHERE session_id = ? GROUP BY is_engaged",
                (session_id,),
            )
            counts = {row["is_engaged"]: row["count"] for row in cursor.fetchall()}
            yes_count = counts.get(1, 0)
            no_count = counts.get(0, 0)
            total_c = max(1, yes_count + no_count)
            eng_sec = total_duration * (yes_count / total_c)
            dis_sec = total_duration * (no_count / total_c)
        else:
            eng_sec = engaged_seconds
            dis_sec = disengaged_seconds

        engagement_rate = (eng_sec / max(0.1, eng_sec + dis_sec)) * 100.0
        switches = total_switches if total_switches is not None else session["total_switches"]
        summary_json = json.dumps(summary_data or {})

        cursor.execute(
            """
            UPDATE sessions
            SET end_time = ?,
                status = 'completed',
                engaged_seconds = ?,
                disengaged_seconds = ?,
                engagement_rate = ?,
                total_switches = ?,
                summary_data = ?
            WHERE session_id = ?
            """,
            (et, eng_sec, dis_sec, round(engagement_rate, 1), switches, summary_json, session_id),
        )
        conn.commit()

    return get_session(session_id)


def get_session(session_id: str) -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,))
        row = cursor.fetchone()
        if not row:
            return None
        d = dict(row)
        if d.get("summary_data"):
            try:
                d["summary_data"] = json.loads(d["summary_data"])
            except Exception:
                pass
        return d


def get_session_events(session_id: str, limit: int = 500, offset: int = 0) -> List[Dict[str, Any]]:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT id, session_id, timestamp, event_name, is_engaged, state, metadata_json, created_at
            FROM events
            WHERE session_id = ?
            ORDER BY timestamp ASC
            LIMIT ? OFFSET ?
            """,
            (session_id, limit, offset),
        )
        results = []
        for r in cursor.fetchall():
            item = dict(r)
            item["is_engaged"] = bool(item["is_engaged"])
            if item.get("metadata_json"):
                try:
                    item["metadata"] = json.loads(item["metadata_json"])
                except Exception:
                    item["metadata"] = {}
            del item["metadata_json"]
            results.append(item)
        return results


def get_all_sessions(limit: int = 50, offset: int = 0) -> List[Dict[str, Any]]:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT * FROM sessions
            ORDER BY start_time DESC
            LIMIT ? OFFSET ?
            """,
            (limit, offset),
        )
        return [dict(r) for r in cursor.fetchall()]


def get_overall_analytics() -> Dict[str, Any]:
    """Calculate high-level summary metrics across all recorded sessions."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) as total_sessions FROM sessions;")
        total_sessions = cursor.fetchone()["total_sessions"]

        cursor.execute("""
            SELECT 
                COALESCE(AVG(engagement_rate), 0.0) as avg_engagement_rate,
                COALESCE(SUM(engaged_seconds), 0.0) as total_engaged_sec,
                COALESCE(SUM(disengaged_seconds), 0.0) as total_disengaged_sec,
                COALESCE(SUM(total_switches), 0) as total_switches
            FROM sessions
            WHERE status = 'completed';
        """)
        stats = dict(cursor.fetchone())

        cursor.execute("""
            SELECT event_name, COUNT(*) as occurrence_count
            FROM events
            WHERE is_engaged = 0
            GROUP BY event_name
            ORDER BY occurrence_count DESC
            LIMIT 5;
        """)
        top_distractions = [dict(r) for r in cursor.fetchall()]

        return {
            "total_sessions": total_sessions,
            "average_engagement_rate": round(stats["avg_engagement_rate"], 1),
            "total_monitored_hours": round((stats["total_engaged_sec"] + stats["total_disengaged_sec"]) / 3600.0, 2),
            "total_engaged_hours": round(stats["total_engaged_sec"] / 3600.0, 2),
            "total_switches": stats["total_switches"],
            "top_distraction_triggers": top_distractions,
        }


def delete_session(session_id: str) -> bool:
    """Delete a session and all its associated events."""
    with get_connection() as conn:
        cursor = conn.cursor()
        # Clean up events first in case foreign key cascades aren't active in the SQLite connection
        cursor.execute("DELETE FROM events WHERE session_id = ?", (session_id,))
        cursor.execute("DELETE FROM sessions WHERE session_id = ?", (session_id,))
        conn.commit()
        return cursor.rowcount > 0


def delete_all_sessions() -> int:
    """Remove all sessions and events from database."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM events;")
        cursor.execute("DELETE FROM sessions;")
        conn.commit()
        return cursor.rowcount

