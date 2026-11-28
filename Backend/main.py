"""
Classroom Engagement Monitor - FastAPI Backend Server
Provides REST endpoints and WebSocket live feeds for tracking student engagement.
"""

import csv
import io
import os
import secrets
import uuid
from typing import Dict, List, Optional, Set

from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .database import (
    add_events,
    close_session,
    create_session,
    create_user,
    delete_all_sessions,
    delete_session,
    get_all_sessions,
    get_overall_analytics,
    get_session,
    get_session_events,
    init_db,
    verify_user,
)
from .schemas import (
    ClassroomHeartbeatPayload,
    ClassroomJoinRequest,
    EventBatchRequest,
    LiveHeartbeatPayload,
    LoginRequest,
    LoginResponse,
    RegisterRequest,
    SessionEndRequest,
    SessionResponse,
    SessionStartRequest,
    SessionStartResponse,
)

# Initialize database schema on startup
init_db()

app = FastAPI(
    title="Classroom Engagement Monitor API",
    description="Privacy-first telemetry and analytics backend for engagement monitoring.",
    version="1.0.0",
)

# Enable CORS for Chrome Extensions and local frontend clients
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Allows chrome-extension://*, http://localhost:*
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Live WebSocket Manager
# ---------------------------------------------------------------------------
class LiveConnectionManager:
    def __init__(self):
        # Maps session_id -> Set of WebSockets listening to this session
        self.session_subscribers: Dict[str, Set[WebSocket]] = {}
        # Broadcast channel (e.g. Teacher Dashboard viewing all active students)
        self.global_subscribers: Set[WebSocket] = set()

    async def connect_global(self, websocket: WebSocket):
        await websocket.accept()
        self.global_subscribers.add(websocket)

    def disconnect_global(self, websocket: WebSocket):
        self.global_subscribers.discard(websocket)

    async def connect_session(self, session_id: str, websocket: WebSocket):
        await websocket.accept()
        if session_id not in self.session_subscribers:
            self.session_subscribers[session_id] = set()
        self.session_subscribers[session_id].add(websocket)

    def disconnect_session(self, session_id: str, websocket: WebSocket):
        if session_id in self.session_subscribers:
            self.session_subscribers[session_id].discard(websocket)
            if not self.session_subscribers[session_id]:
                del self.session_subscribers[session_id]

    async def broadcast_session_event(self, session_id: str, payload: dict):
        # Notify subscribers specifically watching this session
        if session_id in self.session_subscribers:
            for ws in list(self.session_subscribers[session_id]):
                try:
                    await ws.send_json(payload)
                except Exception:
                    self.disconnect_session(session_id, ws)

        # Notify global teacher dashboard
        for ws in list(self.global_subscribers):
            try:
                await ws.send_json(payload)
            except Exception:
                self.disconnect_global(ws)


live_manager = LiveConnectionManager()


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------

@app.get("/")
def root():
    return {
        "status": "online",
        "service": "Engagement Monitor Backend",
        "version": "1.0.0",
        "endpoints": {
            "admin": "/admin",
            "docs": "/docs",
            "sessions": "/api/sessions",
            "analytics": "/api/analytics",
            "auth_login": "/api/auth/login",
            "classroom_status": "/api/classroom/status",
            "websocket_feed": "/ws/live",
        },
    }


# ---------------------------------------------------------------------------
# Teacher Authentication & Sessions
# ---------------------------------------------------------------------------
ACTIVE_TEACHER_TOKENS: Dict[str, dict] = {}


@app.post("/api/auth/login", response_model=LoginResponse)
def login_teacher(req: LoginRequest):
    user = verify_user(req.username, req.password)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password. Default is username: 'teacher', password: 'password123'",
        )

    token = f"auth_{secrets.token_hex(20)}"
    ACTIVE_TEACHER_TOKENS[token] = user
    return {
        "status": "ok",
        "token": token,
        "user": user,
    }


@app.post("/api/auth/register", response_model=LoginResponse)
def register_teacher(req: RegisterRequest):
    uname = req.username.strip().lower()
    if not uname or not req.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Username and password are required",
        )
    if len(req.password) < 4:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password must be at least 4 characters long",
        )
    user = create_user(
        username=uname,
        password=req.password,
        full_name=req.full_name or "Teacher Admin",
        role="teacher",
    )
    if not user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Username '{uname}' already exists. Please choose a different username.",
        )

    token = f"auth_{secrets.token_hex(20)}"
    ACTIVE_TEACHER_TOKENS[token] = user
    return {
        "status": "ok",
        "token": token,
        "user": user,
    }


@app.get("/api/auth/me")
def get_current_user(authorization: Optional[str] = Header(None)):
    if not authorization:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing authorization header")

    token = authorization.replace("Bearer ", "").strip()
    if token not in ACTIVE_TEACHER_TOKENS:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session expired or invalid")

    return {"status": "authenticated", "user": ACTIVE_TEACHER_TOKENS[token]}


@app.post("/api/auth/logout")
def logout_teacher(authorization: Optional[str] = Header(None)):
    if authorization:
        token = authorization.replace("Bearer ", "").strip()
        ACTIVE_TEACHER_TOKENS.pop(token, None)
    return {"status": "logged_out"}



# ---------------------------------------------------------------------------
# Google Classroom & Live Call Verification (URL or Code Input)
# ---------------------------------------------------------------------------
import re

active_classroom_state = {
    "is_active": False,
    "is_in_call": False,
    "course_title": None,
    "meeting_code": None,
    "url": None,
    "is_host": True,
    "joined_at": None,
}


def normalize_meeting_input(input_val: str) -> dict:
    raw = input_val.strip()

    # 1. Google Classroom URL (e.g. classroom.google.com/c/12345678 or /u/0/c/12345678)
    classroom_match = re.search(r"classroom\.google\.com/(?:u/\d+/)?c/([a-zA-Z0-9_\-]+)", raw, re.IGNORECASE)
    if classroom_match:
        course_id = classroom_match.group(1)
        short_id = course_id if len(course_id) <= 12 else f"{course_id[:10]}..."
        return {
            "platform": "Google Classroom",
            "meeting_code": course_id,
            "url": raw,
            "display_title": f"Google Classroom (Course #{short_id})",
        }

    # 2. Google Meet room URL or code (e.g. meet.google.com/abc-defg-hij or abc-defg-hij)
    meet_match = re.search(r"(?:meet\.google\.com/)?([a-z0-9]{3,4}-[a-z0-9]{3,4}-[a-z0-9]{3,4})", raw, re.IGNORECASE)
    if meet_match:
        meeting_code = meet_match.group(1).lower()
        return {
            "platform": "Google Meet",
            "meeting_code": meeting_code,
            "url": f"https://meet.google.com/{meeting_code}",
            "display_title": f"Google Meet ({meeting_code})",
        }

    # 3. Generic HTTP link
    if raw.startswith("http"):
        short = raw.split("?")[0].rstrip("/").split("/")[-1]
        return {
            "platform": "Classroom Link",
            "meeting_code": short,
            "url": raw,
            "display_title": f"Classroom: {short}",
        }

    # 4. Plain Classroom Code (e.g. bio101, math-7)
    clean_code = raw.strip()
    return {
        "platform": "Google Classroom",
        "meeting_code": clean_code,
        "url": f"https://classroom.google.com/c/{clean_code}",
        "display_title": f"Google Classroom ({clean_code})",
    }


@app.get("/api/classroom/status")
def get_classroom_status():
    return active_classroom_state


@app.post("/api/classroom/join")
async def join_classroom(req: ClassroomJoinRequest):
    import time
    if not req.classroom_code_or_url or not req.classroom_code_or_url.strip():
        raise HTTPException(status_code=400, detail="Meeting URL or room code is required")

    parsed = normalize_meeting_input(req.classroom_code_or_url)
    active_classroom_state["is_active"] = True
    active_classroom_state["is_in_call"] = True
    active_classroom_state["platform"] = parsed["platform"]
    active_classroom_state["course_title"] = parsed["display_title"]
    active_classroom_state["meeting_code"] = parsed["meeting_code"]
    active_classroom_state["url"] = parsed["url"]
    active_classroom_state["is_host"] = True
    active_classroom_state["joined_at"] = time.time()

    print(f"[Admin Panel] Connected to {parsed['platform']}: {parsed['display_title']} ({parsed['url']})")

    await live_manager.broadcast_session_event(
        "global",
        {
            "type": "classroom_status",
            "data": active_classroom_state,
        },
    )
    return {"status": "joined", "state": active_classroom_state}


@app.post("/api/classroom/disconnect")
async def disconnect_classroom():
    active_classroom_state["is_active"] = False
    active_classroom_state["is_in_call"] = False
    active_classroom_state["course_title"] = None
    active_classroom_state["meeting_code"] = None
    active_classroom_state["url"] = None
    active_classroom_state["joined_at"] = None

    await live_manager.broadcast_session_event(
        "global",
        {
            "type": "classroom_status",
            "data": active_classroom_state,
        },
    )
    return {"status": "disconnected"}





@app.post("/api/sessions/start", response_model=SessionStartResponse)
def start_session(req: SessionStartRequest):
    session_id = req.session_id or f"sess_{uuid.uuid4().hex[:12]}"
    res = create_session(session_id=session_id, client_type=req.client_type, start_time=req.start_time)
    return res


@app.post("/api/sessions/{session_id}/events")
async def log_events(session_id: str, batch: EventBatchRequest):
    session = get_session(session_id)
    if not session:
        # Automatically register session if not explicitly started
        create_session(session_id=session_id)

    raw_events = [ev.model_dump() for ev in batch.events]
    count = add_events(session_id, raw_events)

    # Broadcast the latest event to live subscribers
    if raw_events:
        last_event = raw_events[-1]
        await live_manager.broadcast_session_event(
            session_id,
            {
                "type": "event_update",
                "session_id": session_id,
                "is_engaged": last_event.get("is_engaged"),
                "event_name": last_event.get("event_name"),
                "timestamp": last_event.get("timestamp"),
            },
        )

    return {"status": "ok", "inserted": count}


@app.post("/api/sessions/{session_id}/heartbeat")
async def receive_heartbeat(session_id: str, payload: LiveHeartbeatPayload):
    """Low-overhead heartbeat for live engagement visualization."""
    await live_manager.broadcast_session_event(
        session_id,
        {
            "type": "heartbeat",
            "data": payload.model_dump(),
        },
    )
    return {"status": "ok"}


@app.post("/api/sessions/{session_id}/end")
def end_session(session_id: str, req: SessionEndRequest):
    session = close_session(
        session_id=session_id,
        end_time=req.end_time,
        engaged_seconds=req.engaged_seconds,
        disengaged_seconds=req.disengaged_seconds,
        total_switches=req.total_switches,
        summary_data=req.summary_data,
    )
    if not session:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    return {"status": "completed", "session": session}


@app.get("/api/sessions")
def list_sessions(limit: int = 50, offset: int = 0):
    sessions = get_all_sessions(limit=limit, offset=offset)
    return {"total": len(sessions), "sessions": sessions}


@app.get("/api/sessions/{session_id}")
def get_session_detail(session_id: str, limit_events: int = 500):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    events = get_session_events(session_id, limit=limit_events)
    return {"session": session, "events": events}


@app.get("/api/sessions/{session_id}/export")
def export_session_csv(session_id: str):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    events = get_session_events(session_id, limit=50000)

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["session_id", "timestamp", "is_engaged", "event_name", "state", "created_at"])
    for ev in events:
        writer.writerow([
            session_id,
            f"{ev['timestamp']:.2f}",
            "YES" if ev["is_engaged"] else "NO",
            ev["event_name"],
            ev.get("state") or "",
            ev.get("created_at") or "",
        ])

    output.seek(0)
    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="session_{session_id}.csv"'},
    )


@app.delete("/api/sessions/{session_id}")
def remove_session(session_id: str):
    success = delete_session(session_id)
    if not success:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    return {"status": "deleted", "session_id": session_id}


@app.delete("/api/sessions")
def clear_all_sessions():
    deleted_count = delete_all_sessions()
    return {"status": "cleared", "deleted_count": deleted_count}


@app.get("/api/system/status")
def get_system_status():
    analytics = get_overall_analytics()
    return {
        "status": "online",
        "service": "Engagement Monitor Backend",
        "active_global_ws": len(live_manager.global_subscribers),
        "active_monitored_sessions": len(live_manager.session_subscribers),
        "total_sessions_in_db": analytics.get("total_sessions", 0),
        "endpoints": {
            "admin": "/admin",
            "docs": "/docs",
            "sessions": "/api/sessions",
            "analytics": "/api/analytics",
            "ws_live": "/ws/live",
        },
    }


# Path to the Admin Panel UI
_ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ADMIN_DIR = os.path.join(_ROOT_DIR, "UI", "admin")
_ADMIN_HTML_PATH = os.path.join(_ADMIN_DIR, "index.html")
_ADMIN_CSS_PATH = os.path.join(_ADMIN_DIR, "admin.css")
_ADMIN_JS_PATH = os.path.join(_ADMIN_DIR, "admin.js")


# Serve the monitor UI over HTTP (file:// blocks ES modules)
app.mount("/ui", StaticFiles(directory=os.path.join(_ROOT_DIR, "UI")), name="ui")


@app.get("/monitor", response_class=HTMLResponse)
def get_monitor_page():
    monitor_path = os.path.join(_ROOT_DIR, "UI", "monitor.html")
    with open(monitor_path, "r", encoding="utf-8") as f:
        return HTMLResponse(content=f.read())


@app.get("/admin", response_class=HTMLResponse)
@app.get("/admin/", response_class=HTMLResponse)
def get_admin_dashboard():
    if os.path.exists(_ADMIN_HTML_PATH):
        with open(_ADMIN_HTML_PATH, "r", encoding="utf-8") as f:
            return HTMLResponse(content=f.read())
    return HTMLResponse("<h1>Admin Dashboard not found at UI/admin/index.html</h1>", status_code=404)


@app.get("/admin/admin.css")
@app.get("/admin.css")
def get_admin_css():
    if os.path.exists(_ADMIN_CSS_PATH):
        with open(_ADMIN_CSS_PATH, "r", encoding="utf-8") as f:
            return HTMLResponse(content=f.read(), media_type="text/css")
    return HTMLResponse("/* css not found */", status_code=404, media_type="text/css")


@app.get("/admin/admin.js")
@app.get("/admin.js")
def get_admin_js():
    if os.path.exists(_ADMIN_JS_PATH):
        with open(_ADMIN_JS_PATH, "r", encoding="utf-8") as f:
            return HTMLResponse(content=f.read(), media_type="application/javascript")
    return HTMLResponse("// js not found", status_code=404, media_type="application/javascript")



@app.get("/api/analytics")
def get_analytics():
    return get_overall_analytics()


# ---------------------------------------------------------------------------
# WebSockets
# ---------------------------------------------------------------------------

@app.websocket("/ws/live")
async def websocket_global(websocket: WebSocket):
    """Global live feed channel (e.g. for instructors or dashboards)."""
    await live_manager.connect_global(websocket)
    try:
        while True:
            # Keep connection open; receive heartbeats / pings
            _ = await websocket.receive_text()
    except WebSocketDisconnect:
        live_manager.disconnect_global(websocket)


@app.websocket("/ws/live/{session_id}")
async def websocket_session(websocket: WebSocket, session_id: str):
    """Per-session live feed channel."""
    await live_manager.connect_session(session_id, websocket)
    try:
        while True:
            _ = await websocket.receive_text()
    except WebSocketDisconnect:
        live_manager.disconnect_session(session_id, websocket)
