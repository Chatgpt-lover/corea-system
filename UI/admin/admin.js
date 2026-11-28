/**
 * Classroom Engagement Monitor - Admin Dashboard Client
 * Real-time WebSocket feed, historical analytics, session management & integration tools.
 */

// ---------------------------------------------------------------------------
// Configuration & State
// ---------------------------------------------------------------------------
const CONFIG = {
  get apiBase() {
    const saved = localStorage.getItem("cem_api_base");
    if (saved) return saved;
    if (window.location.protocol.startsWith("http")) {
      return window.location.origin;
    }
    return "http://localhost:8000";
  },
  set apiBase(val) {
    localStorage.setItem("cem_api_base", val.replace(/\/+$/, ""));
  },
  get wsUrl() {
    const base = this.apiBase;
    const isHttps = base.startsWith("https");
    const cleanHost = base.replace(/^https?:\/\//, "");
    return `${isHttps ? "wss" : "ws"}://${cleanHost}/ws/live`;
  },
  soundEnabled: localStorage.getItem("cem_sound_enabled") !== "false",
  soundVolume: parseFloat(localStorage.getItem("cem_sound_vol") || "0.4"),
};

const STATE = {
  activeTab: "live-monitoring",
  ws: null,
  wsConnected: false,
  reconnectAttempts: 0,
  activeStudents: new Map(), // session_id -> { lastSeen, isEngaged, state, score, eventName, clientType }
  allSessions: [],
  analyticsData: null,
  searchQuery: "",
  statusFilter: "all",
  engagementFilter: "all",
  classroomActive: false,
  classroomData: null,
  currentUser: null,
  authToken: sessionStorage.getItem("cem_teacher_token") || null,
};

// ---------------------------------------------------------------------------
// Web Audio Synthesizer (Zero-asset audio alerts)
// ---------------------------------------------------------------------------
class AudioAlertSynth {
  constructor() {
    this.ctx = null;
  }

  init() {
    if (!this.ctx && typeof AudioContext !== "undefined") {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    }
  }

  playChime(isAlert = false) {
    if (!CONFIG.soundEnabled) return;
    try {
      this.init();
      if (!this.ctx) return;
      if (this.ctx.state === "suspended") {
        this.ctx.resume();
      }

      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();

      osc.connect(gain);
      gain.connect(this.ctx.destination);

      const vol = CONFIG.soundVolume * 0.3;

      if (isAlert) {
        // Warning chime: descending 2-tone ping
        osc.type = "sine";
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.exponentialRampToValueAtTime(440, now + 0.22);

        gain.gain.setValueAtTime(vol, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

        osc.start(now);
        osc.stop(now + 0.36);
      } else {
        // Notification chime: pleasant soft ascending tone
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now); // C5
        osc.frequency.exponentialRampToValueAtTime(659.25, now + 0.12); // E5

        gain.gain.setValueAtTime(vol, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);

        osc.start(now);
        osc.stop(now + 0.26);
      }
    } catch (e) {
      console.warn("Audio synth notice:", e);
    }
  }
}

const audioSynth = new AudioAlertSynth();

// ---------------------------------------------------------------------------
// UI Initialization & Tabs
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initSoundToggle();
  initTeacherAuth();
  initWebSocket();
  initClassroomGate();
  loadAnalytics();
  loadSessions();
  initIntegrationSettings();
  initEventListeners();

  // Periodic pruning of stale student cards (e.g. absent for > 90s)
  setInterval(pruneStaleStudents, 15000);
});

function initTabs() {
  const tabBtns = document.querySelectorAll(".tab-btn");
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      switchTab(target);
    });
  });
}

function switchTab(tabId) {
  STATE.activeTab = tabId;

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabId);
  });

  document.querySelectorAll(".view-section").forEach((sec) => {
    sec.classList.toggle("active-view", sec.id === tabId);
  });

  if (tabId === "analytics") {
    loadAnalytics();
  } else if (tabId === "sessions") {
    loadSessions();
  } else if (tabId === "integrations") {
    checkSystemHealth();
  }
}

function initSoundToggle() {
  const soundBtn = document.getElementById("soundToggleBtn");
  if (!soundBtn) return;

  function updateIcon() {
    soundBtn.classList.toggle("active", CONFIG.soundEnabled);
    soundBtn.title = CONFIG.soundEnabled ? "Audio alerts enabled" : "Audio alerts muted";
  }

  updateIcon();

  soundBtn.addEventListener("click", () => {
    CONFIG.soundEnabled = !CONFIG.soundEnabled;
    localStorage.setItem("cem_sound_enabled", String(CONFIG.soundEnabled));
    updateIcon();
    showToast(CONFIG.soundEnabled ? "Audio notifications unmuted" : "Audio notifications muted", "info");
    if (CONFIG.soundEnabled) audioSynth.playChime(false);
  });
}

// ---------------------------------------------------------------------------
// WebSocket Live Feed
// ---------------------------------------------------------------------------
function initWebSocket() {
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");

  try {
    if (STATE.ws) {
      STATE.ws.close();
    }

    const ws = new WebSocket(CONFIG.wsUrl);
    STATE.ws = ws;

    ws.onopen = () => {
      STATE.wsConnected = true;
      STATE.reconnectAttempts = 0;
      if (statusDot) statusDot.className = "status-dot online";
      if (statusText) statusText.textContent = "Live Stream Connected";
      showToast("Connected to live telemetry feed", "success");
    };

    ws.onmessage = (evt) => {
      try {
        const payload = JSON.parse(evt.data);
        handleLiveMessage(payload);
      } catch (err) {
        console.error("Malformed live packet:", err);
      }
    };

    ws.onclose = () => {
      STATE.wsConnected = false;
      STATE.reconnectAttempts++;

      if (STATE.reconnectAttempts >= 2) {
        // Fallback to HTTP polling if WebSocket library is not installed in Python
        if (statusDot) statusDot.className = "status-dot online";
        if (statusText) statusText.textContent = "Live Stream (HTTP Active)";
        startHttpPollingFallback();
        // Check back later without spamming
        setTimeout(initWebSocket, 45000);
      } else {
        if (statusDot) statusDot.className = "status-dot";
        if (statusText) statusText.textContent = "Feed Reconnecting...";
        setTimeout(initWebSocket, 4000);
      }
    };

    ws.onerror = () => {
      STATE.wsConnected = false;
    };
  } catch (err) {
    console.error("WebSocket init failed:", err);
    startHttpPollingFallback();
  }
}

let httpPollInterval = null;

function startHttpPollingFallback() {
  if (httpPollInterval) return;
  httpPollInterval = setInterval(async () => {
    if (STATE.wsConnected) {
      clearInterval(httpPollInterval);
      httpPollInterval = null;
      return;
    }
    // Poll sessions and classroom status via HTTP
    try {
      await checkClassroomStatus();
      if (STATE.activeTab === "live-monitoring") {
        await loadSessions();
      }
    } catch (e) {}
  }, 3000);
}


function handleLiveMessage(msg) {
  // Support real-time classroom status updates
  if (msg.type === "classroom_status" && msg.data) {
    handleClassroomStatusUpdate(msg.data);
    return;
  }

  // Support both heartbeat packets and event_update packets
  if (msg.type === "heartbeat" && msg.data) {
    const data = msg.data;
    const sessionId = data.session_id || "unknown";
    const isEngaged = Boolean(data.is_engaged);
    const score = typeof data.engagement_rate === "number" ? Math.round(data.engagement_rate) : (isEngaged ? 95 : 30);
    const state = data.state || (isEngaged ? "on_screen" : "looking_away");

    updateActiveStudent(sessionId, {
      lastSeen: Date.now(),
      isEngaged: isEngaged,
      score: score,
      state: state,
      eventName: "heartbeat",
      clientType: data.client_type || "extension",
    });
  } else if (msg.type === "event_update") {
    const sessionId = msg.session_id;
    const isEngaged = Boolean(msg.is_engaged);
    const eventName = msg.event_name || (isEngaged ? "Engaged" : "Distraction");
    const state = inferStateFromEvent(eventName);

    updateActiveStudent(sessionId, {
      lastSeen: Date.now(),
      isEngaged: isEngaged,
      score: isEngaged ? 92 : 28,
      state: state,
      eventName: eventName,
    });

    // Add to Live Event Ticker
    appendLiveEventTicker({
      sessionId: sessionId,
      eventName: eventName,
      isEngaged: isEngaged,
      timestamp: msg.timestamp || (Date.now() / 1000),
    });

    // Audio cue
    if (!isEngaged) {
      audioSynth.playChime(true);
    }
  }
}

function inferStateFromEvent(eventName) {
  const lower = (eventName || "").toLowerCase();
  if (lower.includes("phone")) return "phone_use";
  if (lower.includes("left")) return "left_frame";
  if (lower.includes("down") || lower.includes("desk")) return "looking_down_desk";
  if (lower.includes("other_screen")) return "looking_at_other_screen";
  if (lower.includes("object")) return "object_play";
  if (lower.includes("away")) return "looking_away";
  return "on_screen";
}

function updateActiveStudent(sessionId, data) {
  const current = STATE.activeStudents.get(sessionId) || {};
  const updated = { ...current, ...data };
  STATE.activeStudents.set(sessionId, updated);

  renderActiveStudentsGrid();
  updateLiveKPIs();
}

function renderActiveStudentsGrid() {
  const container = document.getElementById("activeStudentsGrid");
  const countBadge = document.getElementById("activeStudentCountBadge");
  if (!container) return;

  const students = Array.from(STATE.activeStudents.entries());
  if (countBadge) countBadge.textContent = `${students.length} Active`;

  if (students.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 6v6l4 2" />
        </svg>
        <h3>No active student sessions detected</h3>
        <p>Telemetry will appear here in real-time as students connect via the Google Classroom / Meet extension.</p>
        <button id="simulateLiveBtn" class="btn btn-secondary btn-sm">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
          Simulate Test Telemetry
        </button>
      </div>
    `;

    const simBtn = document.getElementById("simulateLiveBtn");
    if (simBtn) simBtn.addEventListener("click", simulateTelemetryActivity);
    return;
  }

  container.innerHTML = students
    .map(([sessionId, info]) => {
      const isEngaged = info.isEngaged;
      const state = info.state || "on_screen";
      const score = Math.max(0, Math.min(100, info.score || 85));
      const stateLabel = formatStateLabel(state);
      const isLow = score < 60;
      const cardStateClass = isEngaged ? "state-engaged" : "state-distracted";
      const badgeClass = `badge-${state}`;
      const elapsedSeconds = Math.round((Date.now() - info.lastSeen) / 1000);

      return `
        <div class="student-card ${cardStateClass}" data-session-id="${sessionId}">
          <div class="student-top">
            <div class="student-id-wrap">
              <div class="student-avatar">${sessionId.substring(0, 2).toUpperCase()}</div>
              <div>
                <div class="student-name" title="${sessionId}">${sessionId}</div>
                <div class="student-client-type">${info.clientType || "extension"}</div>
              </div>
            </div>
            <span class="state-badge ${badgeClass}">${stateLabel}</span>
          </div>

          <div class="student-meter">
            <div class="meter-header">
              <span>Attention Score</span>
              <strong style="color: ${isLow ? 'var(--accent-rose)' : 'var(--accent-emerald)'}; font-variant-numeric: tabular-nums;">
                ${score}%
              </strong>
            </div>
            <div class="meter-bar-track">
              <div class="meter-bar-fill ${isLow ? 'low' : ''}" style="width: ${score}%;"></div>
            </div>
          </div>

          <div class="student-footer">
            <span>Active ${elapsedSeconds}s ago</span>
            <button class="btn btn-secondary btn-sm inspect-session-btn" data-session-id="${sessionId}" style="padding: 3px 8px; font-size: 0.72rem;">
              Inspect
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  // Attach inspect listeners
  container.querySelectorAll(".inspect-session-btn").forEach((btn) => {
    btn.addEventListener("click", () => inspectSession(btn.dataset.sessionId));
  });
}

function formatStateLabel(state) {
  const map = {
    on_screen: "On Screen",
    looking_away: "Looking Away",
    looking_down_desk: "Looking Down",
    phone_use: "Phone Alert",
    looking_at_other_screen: "Other Screen",
    left_frame: "Left Frame",
    object_play: "Object Play",
  };
  return map[state] || state.replace(/_/g, " ");
}

function appendLiveEventTicker(eventData) {
  const feedList = document.getElementById("liveEventFeedList");
  if (!feedList) return;

  const item = document.createElement("div");
  const isEngaged = eventData.isEngaged;
  item.className = `event-feed-item ${isEngaged ? "alert-engaged" : "alert-disengaged"}`;

  const iconSvg = isEngaged
    ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>`
    : `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;

  const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  item.innerHTML = `
    <div class="event-item-icon">${iconSvg}</div>
    <div class="event-item-content">
      <div class="event-item-title">
        <span>${escapeHtml(eventData.eventName)}</span>
        <span class="event-item-time">${timeStr}</span>
      </div>
      <div class="event-item-sub">
        Student: <strong style="font-family: monospace; color: var(--accent-cyan);">${escapeHtml(eventData.sessionId)}</strong>
      </div>
    </div>
  `;

  feedList.insertBefore(item, feedList.firstChild);

  // Cap feed list to latest 50 items
  while (feedList.children.length > 50) {
    feedList.removeChild(feedList.lastChild);
  }
}

function pruneStaleStudents() {
  const now = Date.now();
  let changed = false;
  STATE.activeStudents.forEach((val, key) => {
    if (now - val.lastSeen > 90000) {
      STATE.activeStudents.delete(key);
      changed = true;
    }
  });
  if (changed) renderActiveStudentsGrid();
}

function updateLiveKPIs() {
  const liveCountEl = document.getElementById("kpiLiveSessions");
  if (liveCountEl) {
    liveCountEl.textContent = STATE.activeStudents.size;
  }
}

// ---------------------------------------------------------------------------
// Simulated Telemetry (For Teacher Testing & Demos)
// ---------------------------------------------------------------------------
let simInterval = null;

function simulateTelemetryActivity() {
  if (simInterval) {
    clearInterval(simInterval);
    simInterval = null;
    showToast("Live telemetry simulation stopped", "info");
    return;
  }

  showToast("Starting live telemetry test simulation...", "info");

  const demoStudents = ["student_alex", "student_maya", "student_liam", "student_sarah"];
  const demoEvents = [
    { name: "on_screen", engaged: true, state: "on_screen" },
    { name: "phone_use", engaged: false, state: "phone_use" },
    { name: "looking_away", engaged: false, state: "looking_away" },
    { name: "left_frame", engaged: false, state: "left_frame" },
  ];

  let tick = 0;
  simInterval = setInterval(() => {
    tick++;
    const sId = demoStudents[Math.floor(Math.random() * demoStudents.length)];
    const ev = demoEvents[Math.floor(Math.random() * demoEvents.length)];

    // Update active student map
    updateActiveStudent(sId, {
      lastSeen: Date.now(),
      isEngaged: ev.engaged,
      score: ev.engaged ? 88 + Math.floor(Math.random() * 10) : 25 + Math.floor(Math.random() * 25),
      state: ev.state,
      eventName: ev.name,
      clientType: "demo_extension",
    });

    if (!ev.engaged || tick % 3 === 0) {
      appendLiveEventTicker({
        sessionId: sId,
        eventName: ev.name,
        isEngaged: ev.engaged,
        timestamp: Date.now() / 1000,
      });

      if (!ev.engaged) {
        audioSynth.playChime(true);
      }
    }
  }, 2500);
}

// ---------------------------------------------------------------------------
// Analytics & History
// ---------------------------------------------------------------------------
async function loadAnalytics() {
  try {
    const res = await fetch(`${CONFIG.apiBase}/api/analytics`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    STATE.analyticsData = data;
    renderAnalytics(data);
  } catch (err) {
    console.error("Failed to load analytics:", err);
  }
}

function renderAnalytics(data) {
  // Update Overview KPI cards
  const totalSessionsEl = document.getElementById("kpiTotalSessions");
  const avgRateEl = document.getElementById("kpiAvgEngagementRate");
  const totalHoursEl = document.getElementById("kpiTotalHours");
  const totalSwitchesEl = document.getElementById("kpiTotalSwitches");

  if (totalSessionsEl) totalSessionsEl.textContent = data.total_sessions || 0;
  if (avgRateEl) avgRateEl.textContent = `${data.average_engagement_rate || 0}%`;
  if (totalHoursEl) totalHoursEl.textContent = `${data.total_monitored_hours || 0}h`;
  if (totalSwitchesEl) totalSwitchesEl.textContent = data.total_switches || 0;

  // Render Top Distractions List
  renderDistractionBars(data.top_distraction_triggers || []);

  // Render Engagement Trend Chart
  renderTrendChart(STATE.allSessions || []);
}

function renderDistractionBars(triggers) {
  const container = document.getElementById("distractionBarsContainer");
  if (!container) return;

  if (triggers.length === 0) {
    container.innerHTML = `<div style="color: var(--text-dim); font-size: 0.85rem; padding: 20px 0; text-align: center;">No distraction triggers logged yet.</div>`;
    return;
  }

  const maxCount = Math.max(...triggers.map((t) => t.occurrence_count || 1), 1);

  container.innerHTML = triggers
    .map((item) => {
      const count = item.occurrence_count || 0;
      const pct = Math.round((count / maxCount) * 100);
      const label = formatStateLabel(item.event_name);

      return `
        <div class="distraction-item">
          <div class="distraction-meta">
            <span class="distraction-name">${escapeHtml(label)}</span>
            <span class="distraction-count">${count} incidents</span>
          </div>
          <div class="distraction-track">
            <div class="distraction-fill" style="width: ${pct}%;"></div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderTrendChart(sessions) {
  const container = document.getElementById("trendChartContainer");
  if (!container) return;

  const validSessions = sessions
    .filter((s) => typeof s.engagement_rate === "number" && s.status === "completed")
    .slice(0, 15)
    .reverse();

  if (validSessions.length === 0) {
    container.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:center; height:100%; color:var(--text-dim); font-size:0.85rem;">
        Complete at least one session to populate engagement trend charts.
      </div>
    `;
    return;
  }

  const width = container.clientWidth || 600;
  const height = 240;
  const padX = 40;
  const padY = 30;

  const stepX = (width - padX * 2) / Math.max(1, validSessions.length - 1);
  const points = validSessions.map((s, idx) => {
    const x = padX + idx * stepX;
    const y = height - padY - (s.engagement_rate / 100) * (height - padY * 2);
    return { x, y, rate: s.engagement_rate, id: s.session_id };
  });

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${height - padY} L ${points[0].x.toFixed(1)} ${height - padY} Z`;

  // Average benchmark line
  const avgY = height - padY - ((STATE.analyticsData?.average_engagement_rate || 75) / 100) * (height - padY * 2);

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}">
      <defs>
        <linearGradient id="chartGradient" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#6366F1" stop-opacity="0.45" />
          <stop offset="100%" stop-color="#6366F1" stop-opacity="0.0" />
        </linearGradient>
      </defs>

      <!-- Baseline and Gridlines -->
      <line x1="${padX}" y1="${height - padY}" x2="${width - padX}" y2="${height - padY}" stroke="rgba(255,255,255,0.08)" stroke-width="1" />
      <line x1="${padX}" y1="${padY}" x2="${width - padX}" y2="${padY}" stroke="rgba(255,255,255,0.08)" stroke-width="1" />
      
      <!-- Average Line -->
      <line x1="${padX}" y1="${avgY}" x2="${width - padX}" y2="${avgY}" class="chart-benchmark-line" />
      <text x="${width - padX + 5}" y="${avgY + 4}" fill="rgba(255,255,255,0.3)" font-size="10">Avg</text>

      <!-- Shaded Area and Line -->
      <path d="${areaPath}" class="chart-area" />
      <path d="${linePath}" class="chart-line" />

      <!-- Data Dots -->
      ${points
        .map(
          (p) => `
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" class="chart-point">
            <title>${p.id}: ${p.rate}%</title>
          </circle>
        `
        )
        .join("")}
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// Session & Data Management
// ---------------------------------------------------------------------------
async function loadSessions() {
  try {
    const res = await fetch(`${CONFIG.apiBase}/api/sessions?limit=100`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    STATE.allSessions = data.sessions || [];
    renderSessionsTable();
    if (STATE.activeTab === "analytics") {
      renderTrendChart(STATE.allSessions);
    }
  } catch (err) {
    console.error("Failed to load sessions:", err);
  }
}

function renderSessionsTable() {
  const tbody = document.getElementById("sessionsTableBody");
  const countEl = document.getElementById("totalSessionsCountBadge");
  if (!tbody) return;

  let filtered = STATE.allSessions.filter((s) => {
    // Search query match
    if (STATE.searchQuery) {
      const q = STATE.searchQuery.toLowerCase();
      const matchId = (s.session_id || "").toLowerCase().includes(q);
      const matchClient = (s.client_type || "").toLowerCase().includes(q);
      if (!matchId && !matchClient) return false;
    }

    // Status filter
    if (STATE.statusFilter !== "all" && s.status !== STATE.statusFilter) {
      return false;
    }

    // Engagement filter
    const rate = s.engagement_rate || 0;
    if (STATE.engagementFilter === "high" && rate < 80) return false;
    if (STATE.engagementFilter === "moderate" && (rate < 50 || rate >= 80)) return false;
    if (STATE.engagementFilter === "low" && rate >= 50) return false;

    return true;
  });

  if (countEl) countEl.textContent = `${filtered.length} Recorded`;

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" style="text-align: center; padding: 40px; color: var(--text-dim);">
          No matching classroom sessions found.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map((session) => {
      const sId = session.session_id;
      const statusClass = session.status === "active" ? "active" : "completed";
      const rate = typeof session.engagement_rate === "number" ? Math.round(session.engagement_rate) : null;
      const rateStr = rate !== null ? `${rate}%` : "-";
      const rateColor = rate !== null ? (rate >= 80 ? "var(--accent-emerald)" : rate >= 50 ? "var(--accent-amber)" : "var(--accent-rose)") : "var(--text-dim)";
      
      const durationStr = formatDuration(session.start_time, session.end_time);
      const dateStr = session.created_at || new Date(session.start_time * 1000).toLocaleString();

      return `
        <tr data-session-id="${sId}">
          <td class="session-id-cell">${sId}</td>
          <td><span style="font-size: 0.8rem; color: var(--text-muted);">${session.client_type || "extension"}</span></td>
          <td style="font-size: 0.8rem; color: var(--text-muted);">${dateStr}</td>
          <td style="font-size: 0.82rem;">${durationStr}</td>
          <td>
            <strong style="color: ${rateColor};">${rateStr}</strong>
          </td>
          <td>
            <span class="status-tag ${statusClass}">${session.status}</span>
          </td>
          <td class="actions-cell">
            <button class="btn btn-secondary btn-sm inspect-session-action" data-session-id="${sId}" title="View session events timeline">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              View
            </button>
            <a href="${CONFIG.apiBase}/api/sessions/${sId}/export" download class="btn btn-secondary btn-sm" title="Download raw CSV">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              CSV
            </a>
            ${session.status === "active" ? `
              <button class="btn btn-secondary btn-sm end-session-action" data-session-id="${sId}" title="End active session">
                End
              </button>
            ` : ""}
            <button class="btn btn-danger btn-sm delete-session-action" data-session-id="${sId}" title="Delete session">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          </td>
        </tr>
      `;
    })
    .join("");

  // Attach button actions
  tbody.querySelectorAll(".inspect-session-action").forEach((b) => {
    b.addEventListener("click", () => inspectSession(b.dataset.sessionId));
  });

  tbody.querySelectorAll(".end-session-action").forEach((b) => {
    b.addEventListener("click", () => endSession(b.dataset.sessionId));
  });

  tbody.querySelectorAll(".delete-session-action").forEach((b) => {
    b.addEventListener("click", () => deleteSession(b.dataset.sessionId));
  });
}

function formatDuration(startTime, endTime) {
  if (!startTime) return "-";
  const end = endTime || (Date.now() / 1000);
  const diffSec = Math.max(0, Math.round(end - startTime));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

async function inspectSession(sessionId) {
  const modal = document.getElementById("sessionDetailModal");
  const title = document.getElementById("modalSessionTitle");
  const body = document.getElementById("modalSessionBody");
  const exportBtn = document.getElementById("modalExportCsvBtn");

  if (!modal || !body) return;

  if (title) title.textContent = `Session: ${sessionId}`;
  if (exportBtn) exportBtn.href = `${CONFIG.apiBase}/api/sessions/${sessionId}/export`;

  body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted);">Loading session telemetry events...</div>`;
  modal.classList.add("open");

  try {
    const res = await fetch(`${CONFIG.apiBase}/api/sessions/${sessionId}?limit_events=200`);
    if (!res.ok) throw new Error("Could not fetch session details");
    const data = await res.json();
    renderSessionDetailModal(data);
  } catch (err) {
    body.innerHTML = `<div style="color:var(--accent-rose); padding:20px;">Error: ${escapeHtml(err.message)}</div>`;
  }
}

function renderSessionDetailModal(data) {
  const body = document.getElementById("modalSessionBody");
  if (!body) return;

  const s = data.session;
  const events = data.events || [];

  const engagedSec = Math.round(s.engaged_seconds || 0);
  const disengagedSec = Math.round(s.disengaged_seconds || 0);
  const totalSec = engagedSec + disengagedSec;
  const rate = typeof s.engagement_rate === "number" ? Math.round(s.engagement_rate) : (totalSec > 0 ? Math.round((engagedSec / totalSec) * 100) : 0);

  body.innerHTML = `
    <!-- Summary Header Cards -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 14px;">
      <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); padding: 12px; border-radius: var(--radius-sm);">
        <div style="font-size: 0.75rem; color: var(--text-dim);">Engagement Rate</div>
        <div style="font-size: 1.5rem; font-weight: 700; color: ${rate >= 75 ? 'var(--accent-emerald)' : 'var(--accent-rose)'};">${rate}%</div>
      </div>
      <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); padding: 12px; border-radius: var(--radius-sm);">
        <div style="font-size: 0.75rem; color: var(--text-dim);">Engaged Time</div>
        <div style="font-size: 1.5rem; font-weight: 700; color: #fff;">${engagedSec}s</div>
      </div>
      <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); padding: 12px; border-radius: var(--radius-sm);">
        <div style="font-size: 0.75rem; color: var(--text-dim);">Disengaged Time</div>
        <div style="font-size: 1.5rem; font-weight: 700; color: var(--accent-amber);">${disengagedSec}s</div>
      </div>
      <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); padding: 12px; border-radius: var(--radius-sm);">
        <div style="font-size: 0.75rem; color: var(--text-dim);">Total Events</div>
        <div style="font-size: 1.5rem; font-weight: 700; color: #fff;">${events.length}</div>
      </div>
    </div>

    <!-- Timeline of Events -->
    <div>
      <h4 style="font-size: 0.95rem; margin-bottom: 12px; color: var(--text-muted);">Event Timeline (First ${events.length})</h4>
      <div style="max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
        ${events.length === 0 ? `<div style="color: var(--text-dim); font-size: 0.82rem;">No granular events logged for this session.</div>` : ""}
        ${events.map(ev => {
          const isEng = ev.is_engaged;
          const time = new Date(ev.timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          return `
            <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: rgba(255,255,255,0.02); border-left: 3px solid ${isEng ? 'var(--accent-emerald)' : 'var(--accent-rose)'}; border-radius: 4px; font-size: 0.8rem;">
              <div>
                <strong>${escapeHtml(ev.event_name)}</strong>
                ${ev.state ? `<span style="color: var(--text-dim); margin-left: 6px;">(${escapeHtml(ev.state)})</span>` : ""}
              </div>
              <span style="color: var(--text-dim); font-family: monospace;">${time}</span>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

async function endSession(sessionId) {
  try {
    const res = await fetch(`${CONFIG.apiBase}/api/sessions/${sessionId}/end`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error("Could not end session");
    showToast(`Session ${sessionId} finalized`, "success");
    loadSessions();
    loadAnalytics();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function deleteSession(sessionId) {
  if (!confirm(`Are you sure you want to permanently delete session "${sessionId}"?`)) {
    return;
  }

  try {
    const res = await fetch(`${CONFIG.apiBase}/api/sessions/${sessionId}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error("Failed to delete session");
    showToast(`Session ${sessionId} deleted`, "success");
    loadSessions();
    loadAnalytics();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function clearAllSessions() {
  if (!confirm("WARNING: Are you sure you want to delete ALL recorded sessions and telemetry events? This cannot be undone.")) {
    return;
  }

  try {
    const res = await fetch(`${CONFIG.apiBase}/api/sessions`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error("Failed to clear database");
    showToast("All sessions cleared", "success");
    STATE.activeStudents.clear();
    renderActiveStudentsGrid();
    loadSessions();
    loadAnalytics();
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ---------------------------------------------------------------------------
// Integration Settings & Diagnostics
// ---------------------------------------------------------------------------
function initIntegrationSettings() {
  const apiInput = document.getElementById("settingApiBase");
  const wsInput = document.getElementById("settingWsUrl");
  const volSlider = document.getElementById("settingVolumeSlider");
  const testAudioBtn = document.getElementById("testAudioAlertBtn");

  if (apiInput) apiInput.value = CONFIG.apiBase;
  if (wsInput) wsInput.value = CONFIG.wsUrl;
  if (volSlider) {
    volSlider.value = CONFIG.soundVolume * 100;
    volSlider.addEventListener("input", (e) => {
      CONFIG.soundVolume = parseFloat(e.target.value) / 100;
      localStorage.setItem("cem_sound_vol", String(CONFIG.soundVolume));
    });
  }

  if (testAudioBtn) {
    testAudioBtn.addEventListener("click", () => {
      audioSynth.playChime(true);
      showToast("Triggered test audio alert tone", "info");
    });
  }

  const saveBtn = document.getElementById("saveIntegrationSettingsBtn");
  if (saveBtn && apiInput) {
    saveBtn.addEventListener("click", () => {
      CONFIG.apiBase = apiInput.value.trim();
      showToast("Integration settings saved", "success");
      initWebSocket();
      checkSystemHealth();
    });
  }
}

async function checkSystemHealth() {
  const statusBadge = document.getElementById("diagBackendStatus");
  const latencyBadge = document.getElementById("diagLatency");
  const activeWsBadge = document.getElementById("diagActiveWs");

  const start = performance.now();
  try {
    const res = await fetch(`${CONFIG.apiBase}/api/system/status`);
    const duration = Math.round(performance.now() - start);

    if (res.ok) {
      const data = await res.json();
      if (statusBadge) {
        statusBadge.textContent = "ONLINE (FastAPI 1.0.0)";
        statusBadge.style.color = "var(--accent-emerald)";
      }
      if (latencyBadge) latencyBadge.textContent = `${duration} ms`;
      if (activeWsBadge) activeWsBadge.textContent = `${data.active_global_ws || 1} Connected`;
    } else {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (e) {
    if (statusBadge) {
      statusBadge.textContent = "OFFLINE / UNREACHABLE";
      statusBadge.style.color = "var(--accent-rose)";
    }
    if (latencyBadge) latencyBadge.textContent = "-";
  }
}

// ---------------------------------------------------------------------------
// Event Listeners & Modals
// ---------------------------------------------------------------------------
function initEventListeners() {
  // Search input
  const searchInput = document.getElementById("sessionSearchInput");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      STATE.searchQuery = e.target.value.trim();
      renderSessionsTable();
    });
  }

  // Filters
  const statusSel = document.getElementById("statusFilterSelect");
  if (statusSel) {
    statusSel.addEventListener("change", (e) => {
      STATE.statusFilter = e.target.value;
      renderSessionsTable();
    });
  }

  const engSel = document.getElementById("engagementFilterSelect");
  if (engSel) {
    engSel.addEventListener("change", (e) => {
      STATE.engagementFilter = e.target.value;
      renderSessionsTable();
    });
  }

  // Refresh Buttons
  const refreshSessionsBtn = document.getElementById("refreshSessionsBtn");
  if (refreshSessionsBtn) {
    refreshSessionsBtn.addEventListener("click", () => {
      loadSessions();
      showToast("Refreshed session records", "info");
    });
  }

  const clearAllBtn = document.getElementById("clearAllSessionsBtn");
  if (clearAllBtn) {
    clearAllBtn.addEventListener("click", clearAllSessions);
  }

  // Modal Close
  const modalCloseBtn = document.getElementById("closeSessionModalBtn");
  const modalOverlay = document.getElementById("sessionDetailModal");
  if (modalCloseBtn && modalOverlay) {
    modalCloseBtn.addEventListener("click", () => modalOverlay.classList.remove("open"));
    modalOverlay.addEventListener("click", (e) => {
      if (e.target === modalOverlay) modalOverlay.classList.remove("open");
    });
  }

  // Simulate Telemetry button in Live Monitoring header
  const headerSimBtn = document.getElementById("headerSimulateBtn");
  if (headerSimBtn) {
    headerSimBtn.addEventListener("click", simulateTelemetryActivity);
  }
}

// ---------------------------------------------------------------------------
// Google Classroom Gate & Access Guard
// ---------------------------------------------------------------------------
let classroomPollTimer = null;

function initClassroomGate() {
  const manualInput = document.getElementById("manualClassroomInput");
  const verifyBtn = document.getElementById("verifyClassroomCodeBtn");
  const simUnlockBtn = document.getElementById("simulateClassroomUnlockBtn");
  const lockBtn = document.getElementById("lockDashboardBtn");

  if (verifyBtn && manualInput) {
    verifyBtn.addEventListener("click", () => {
      const val = manualInput.value.trim();
      if (!val) {
        showToast("Please paste a call URL or enter a room code", "error");
        manualInput.focus();
        return;
      }
      joinClassroomSession(val);
    });
    manualInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") verifyBtn.click();
    });
  }

  if (simUnlockBtn) {
    simUnlockBtn.addEventListener("click", () => {
      joinClassroomSession("demo-science-101");
    });
  }

  if (lockBtn) {
    lockBtn.addEventListener("click", disconnectClassroomSession);
  }

  // Restore saved active call session if present
  const savedCall = localStorage.getItem("cem_active_call");
  if (savedCall) {
    try {
      const parsed = JSON.parse(savedCall);
      handleClassroomStatusUpdate(parsed);
    } catch (e) {}
  }

  // Check backend verification status
  checkClassroomStatus();
}

async function checkClassroomStatus() {
  try {
    const res = await fetch(`${CONFIG.apiBase}/api/classroom/status`);
    if (res.ok) {
      const data = await res.json();
      handleClassroomStatusUpdate(data);
    }
  } catch (err) {
    // Backend may be offline or loading
  }
}

function handleClassroomStatusUpdate(data) {
  const overlay = document.getElementById("classroomGateOverlay");
  const topPill = document.getElementById("classroomTopPill");
  const topTitle = document.getElementById("classroomTopTitle");

  const wasInCall = STATE.classroomActive;
  const isInCall = Boolean(data.is_in_call || data.is_active);

  STATE.classroomActive = isInCall;
  STATE.classroomData = data;

  if (isInCall) {
    // Unlocked!
    if (overlay) overlay.classList.add("unlocked");
    if (topPill) {
      topPill.style.display = "flex";
      topPill.title = data.url || "Active Call";
    }
    if (topTitle) {
      topTitle.textContent = data.course_title || (data.meeting_code ? `Call: ${data.meeting_code}` : "Active Call");
    }

    try {
      localStorage.setItem("cem_active_call", JSON.stringify(data));
    } catch (e) {}

    if (!wasInCall) {
      showToast(`Connected to ${data.platform || "Classroom"}: ${data.course_title || "Verified"}! Admin Panel unlocked.`, "success");
    }
  } else {
    // Locked!
    if (overlay) overlay.classList.remove("unlocked");
    if (topPill) topPill.style.display = "none";
    try {
      localStorage.removeItem("cem_active_call");
    } catch (e) {}

    if (wasInCall) {
      showToast("Left classroom call. Dashboard locked.", "info");
    }
  }
}

async function joinClassroomSession(codeOrUrl) {
  const verifyBtn = document.getElementById("verifyClassroomCodeBtn");
  if (verifyBtn) {
    verifyBtn.disabled = true;
    verifyBtn.textContent = "Verifying...";
  }

  try {
    const res = await fetch(`${CONFIG.apiBase}/api/classroom/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ classroom_code_or_url: codeOrUrl }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || "Could not verify call session");
    }
    const data = await res.json();
    handleClassroomStatusUpdate(data.state);
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    if (verifyBtn) {
      verifyBtn.disabled = false;
      verifyBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
          <polyline points="10 17 15 12 10 7" />
          <line x1="15" y1="12" x2="3" y2="12" />
        </svg>
        Connect & Unlock
      `;
    }
  }
}

async function disconnectClassroomSession() {
  try {
    await fetch(`${CONFIG.apiBase}/api/classroom/disconnect`, { method: "POST" });
  } catch (e) {}
  handleClassroomStatusUpdate({ is_active: false, is_in_call: false });
}

// ---------------------------------------------------------------------------
// Teacher Account Authentication & Access Control
// ---------------------------------------------------------------------------
function initTeacherAuth() {
  const overlay = document.getElementById("teacherAuthOverlay");
  const loginForm = document.getElementById("teacherLoginForm");
  const registerForm = document.getElementById("teacherRegisterForm");
  const loginError = document.getElementById("loginErrorBanner");

  const modeLoginBtn = document.getElementById("authModeLoginBtn");
  const modeRegBtn = document.getElementById("authModeRegisterBtn");
  const titleText = document.getElementById("authTitleText");
  const subText = document.getElementById("authSubText");
  const hintText = document.getElementById("authHintText");

  const profileBadge = document.getElementById("teacherProfileBadge");
  const avatarText = document.getElementById("userAvatarText");
  const nameText = document.getElementById("userNameText");
  const logoutBtn = document.getElementById("teacherLogoutBtn");

  // Mode Switcher (Sign In vs Create Account)
  if (modeLoginBtn && modeRegBtn) {
    modeLoginBtn.addEventListener("click", () => {
      modeLoginBtn.classList.add("active");
      modeRegBtn.classList.remove("active");
      if (loginForm) loginForm.style.display = "flex";
      if (registerForm) registerForm.style.display = "none";
      if (titleText) titleText.textContent = "Teacher Portal Sign In";
      if (subText) subText.textContent = "Enter your instructor credentials to access the Classroom Engagement Monitor.";
      if (hintText) {
        hintText.innerHTML = `Default Account: <code>username: teacher</code> &bull; <code>password: password123</code>`;
        hintText.style.display = "block";
      }
      if (loginError) loginError.style.display = "none";
    });

    modeRegBtn.addEventListener("click", () => {
      modeRegBtn.classList.add("active");
      modeLoginBtn.classList.remove("active");
      if (loginForm) loginForm.style.display = "none";
      if (registerForm) registerForm.style.display = "flex";
      if (titleText) titleText.textContent = "Create Teacher Account";
      if (subText) subText.textContent = "Register a new instructor account with admin privileges.";
      if (hintText) {
        hintText.innerHTML = `Creates an authorized teacher administrator account stored securely in SQLite.`;
        hintText.style.display = "block";
      }
      if (loginError) loginError.style.display = "none";
    });
  }

  // Handle Login Submit
  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const usernameInput = document.getElementById("loginUsernameInput");
      const passwordInput = document.getElementById("loginPasswordInput");
      const submitBtn = document.getElementById("loginSubmitBtn");

      const username = usernameInput ? usernameInput.value.trim() : "";
      const password = passwordInput ? passwordInput.value : "";

      if (!username || !password) {
        if (loginError) {
          loginError.textContent = "Please enter both username and password.";
          loginError.style.display = "block";
        }
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Signing in...";
      }
      if (loginError) loginError.style.display = "none";

      try {
        const res = await fetch(`${CONFIG.apiBase}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.detail || "Invalid username or password");
        }

        const data = await res.json();
        sessionStorage.setItem("cem_teacher_token", data.token);
        sessionStorage.setItem("cem_teacher_user", JSON.stringify(data.user));

        applyAuthenticatedUser(data.user);
        showToast(`Welcome back, ${data.user.full_name || data.user.username}!`, "success");
      } catch (err) {
        if (loginError) {
          loginError.textContent = err.message;
          loginError.style.display = "block";
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Sign In to Dashboard →";
        }
      }
    });
  }

  // Handle Register Submit
  if (registerForm) {
    registerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const nameInput = document.getElementById("registerFullNameInput");
      const usernameInput = document.getElementById("registerUsernameInput");
      const passwordInput = document.getElementById("registerPasswordInput");
      const submitBtn = document.getElementById("registerSubmitBtn");

      const fullName = nameInput ? nameInput.value.trim() : "";
      const username = usernameInput ? usernameInput.value.trim() : "";
      const password = passwordInput ? passwordInput.value : "";

      if (!username || !password) {
        if (loginError) {
          loginError.textContent = "Please fill in all required fields.";
          loginError.style.display = "block";
        }
        return;
      }
      if (password.length < 4) {
        if (loginError) {
          loginError.textContent = "Password must be at least 4 characters.";
          loginError.style.display = "block";
        }
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Creating account...";
      }
      if (loginError) loginError.style.display = "none";

      try {
        const res = await fetch(`${CONFIG.apiBase}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username,
            password,
            full_name: fullName || "Teacher Admin",
          }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.detail || "Failed to create account");
        }

        const data = await res.json();
        sessionStorage.setItem("cem_teacher_token", data.token);
        sessionStorage.setItem("cem_teacher_user", JSON.stringify(data.user));

        applyAuthenticatedUser(data.user);
        showToast(`Teacher account created! Welcome, ${data.user.full_name || data.user.username}!`, "success");
      } catch (err) {
        if (loginError) {
          loginError.textContent = err.message;
          loginError.style.display = "block";
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Create Teacher Account →";
        }
      }
    });
  }

  // Handle Logout
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      const token = sessionStorage.getItem("cem_teacher_token");
      if (token) {
        try {
          await fetch(`${CONFIG.apiBase}/api/auth/logout`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
        } catch (e) {}
      }
      sessionStorage.removeItem("cem_teacher_token");
      sessionStorage.removeItem("cem_teacher_user");
      applyLoggedOutUser();
      showToast("Signed out of teacher account", "info");
    });
  }

  // Check initial authentication
  checkInitialAuth();
}

async function checkInitialAuth() {
  const token = sessionStorage.getItem("cem_teacher_token");
  if (!token) {
    applyLoggedOutUser();
    return;
  }

  try {
    const res = await fetch(`${CONFIG.apiBase}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const data = await res.json();
      applyAuthenticatedUser(data.user);
    } else {
      // Token is stale or server restarted
      sessionStorage.removeItem("cem_teacher_token");
      sessionStorage.removeItem("cem_teacher_user");
      applyLoggedOutUser();
    }
  } catch (e) {
    // If backend is unreachable momentarily, fallback to cached user in sessionStorage if available
    const cachedUser = sessionStorage.getItem("cem_teacher_user");
    if (cachedUser) {
      try {
        applyAuthenticatedUser(JSON.parse(cachedUser));
      } catch (err) {
        applyLoggedOutUser();
      }
    } else {
      applyLoggedOutUser();
    }
  }
}

function applyAuthenticatedUser(user) {
  STATE.currentUser = user;
  const overlay = document.getElementById("teacherAuthOverlay");
  const profileBadge = document.getElementById("teacherProfileBadge");
  const avatarText = document.getElementById("userAvatarText");
  const nameText = document.getElementById("userNameText");

  if (overlay) overlay.classList.add("authenticated");
  if (profileBadge) {
    profileBadge.style.display = "flex";
    profileBadge.title = `${user.full_name || user.username} (${user.role || 'Teacher'})`;
  }
  if (nameText) nameText.textContent = user.username || "teacher";
  if (avatarText) {
    const initial = (user.full_name || user.username || "T")[0].toUpperCase();
    avatarText.textContent = initial;
  }
}

function applyLoggedOutUser() {
  STATE.currentUser = null;
  const overlay = document.getElementById("teacherAuthOverlay");
  const profileBadge = document.getElementById("teacherProfileBadge");
  const loginError = document.getElementById("loginErrorBanner");

  if (overlay) overlay.classList.remove("authenticated");
  if (profileBadge) profileBadge.style.display = "none";
  if (loginError) loginError.style.display = "none";
}

// ---------------------------------------------------------------------------
// Helpers & Toasts
// ---------------------------------------------------------------------------
function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transition = "opacity 0.3s ease";
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
