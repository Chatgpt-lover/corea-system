/**
 * Classroom Engagement Monitor - Google Classroom & Live Call (Meet) Bridge
 * Robust host-aware detection of active video calls in Google Meet.
 * Routes communication through the background service worker to prevent
 * HTTPS -> HTTP Mixed-Content browser blocking.
 */

(function () {
  console.log("[Corea Bridge] Active on page:", window.location.href);

  let wasInCall = false;
  let heartbeatTimer = null;

  function isElementVisible(el) {
    if (!el) return false;
    try {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        style.opacity !== "0"
      );
    } catch (e) {
      return false;
    }
  }

  function checkMeetingStatus() {
    const isMeet = window.location.hostname.includes("meet.google.com");
    const isClassroom = window.location.hostname.includes("classroom.google.com");

    if (isClassroom) {
      return {
        url: window.location.href,
        title: document.title || "Google Classroom",
        course_name: (document.title || "Google Classroom").replace("- Google Classroom", "").trim(),
        is_in_call: false,
        in_lobby: false,
        is_host: true,
        timestamp: Date.now() / 1000,
      };
    }

    if (isMeet) {
      const path = window.location.pathname.replace(/^\/+/, "");
      // Valid room URL format like abc-defg-hij or at least 4 characters non-static
      const isRoomUrl = path.length >= 4 && !["landing", "about", "tel", "get-started"].includes(path);

      // 1. Check for Pre-Join Lobby ("Join now" / "Ask to join" buttons)
      const joinNowBtn = document.querySelector(
        'button[jsname="Qx7uuf"], button[aria-label*="Join now" i], button[aria-label*="Ask to join" i]'
      );
      const isLobbyVisible = isElementVisible(joinNowBtn);

      // 2. Check for Dedicated Host Indicators
      const hostBtn = document.querySelector(
        '[aria-label*="Host controls" i], [aria-label*="Host management" i], [data-panel-id="5"], [jsname="C00tIb"]'
      );
      const isHost = Boolean(hostBtn);

      // 3. Check for In-Call Indicators
      const leaveCallBtn = document.querySelector(
        'button[aria-label*="Leave call" i], button[aria-label*="End call" i], button[data-tooltip*="Leave call" i], [jsname="CQylAd"]'
      );
      const callControls = document.querySelector(
        'div[aria-label*="Call controls" i], div[jsname="MEr1Q"], [data-call-ended="false"]'
      );
      const videoElements = document.querySelectorAll("video");
      const inCallMicCam = document.querySelectorAll(
        'button[aria-label*="microphone" i], button[aria-label*="camera" i]'
      );

      // The user is in the call if on a room URL, NOT looking at the pre-join lobby button,
      // and either Host Controls, Leave Call button, Call controls, or in-call media are active.
      const hasInCallControls = Boolean(
        leaveCallBtn ||
        hostBtn ||
        callControls ||
        (videoElements.length > 0 && inCallMicCam.length > 0)
      );

      const isInCall = isRoomUrl && hasInCallControls && !isLobbyVisible;

      let title = document.title || "Google Meet";
      let courseName = title.replace("- Google Meet", "").trim();
      if (!courseName || courseName === "Google Meet") {
        courseName = `Call (${path})`;
      }

      return {
        url: window.location.href,
        title: title,
        course_name: courseName,
        is_in_call: isInCall,
        in_lobby: isLobbyVisible,
        is_host: isHost,
        timestamp: Date.now() / 1000,
      };
    }

    return { is_in_call: false, in_lobby: false, is_host: false, timestamp: Date.now() / 1000 };
  }

  function transmitHeartbeat() {
    const status = checkMeetingStatus();

    if (status.is_in_call && !wasInCall) {
      console.log(`[Corea Bridge] Active call joined! Host: ${status.is_host}. Unlocking Admin Panel.`);
      wasInCall = true;
    } else if (!status.is_in_call && wasInCall) {
      console.log("[Corea Bridge] Left live call. Locking Admin Panel.");
      wasInCall = false;
    }

    // 1. Send via background service worker (Bypasses HTTPS Mixed-Content restrictions!)
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage(
        { type: "CLASSROOM_HEARTBEAT", data: status },
        (response) => {
          if (chrome.runtime.lastError) {
            // Service worker waking up or fallback
            directFetchFallback(status);
          }
        }
      );
    } else {
      directFetchFallback(status);
    }
  }

  function directFetchFallback(status) {
    fetch("http://localhost:8000/api/classroom/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(status),
    }).catch(() => {});
  }

  function transmitDisconnect() {
    wasInCall = false;
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ type: "CLASSROOM_DISCONNECT" });
    }
    try {
      navigator.sendBeacon("http://localhost:8000/api/classroom/disconnect", JSON.stringify({}));
    } catch (e) {}
  }

  // Periodic heartbeat every 2.5 seconds
  transmitHeartbeat();
  heartbeatTimer = setInterval(transmitHeartbeat, 2500);

  // Immediate detection on DOM mutations (e.g. clicking Join Now)
  let lastCheck = 0;
  const observer = new MutationObserver(() => {
    const now = Date.now();
    if (now - lastCheck > 1200) {
      lastCheck = now;
      const status = checkMeetingStatus();
      if (status.is_in_call !== wasInCall) {
        transmitHeartbeat();
      }
    }
  });

  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
  });

  // Listen to End / Leave Call button clicks
  document.addEventListener("click", (e) => {
    const btn = e.target.closest('button[aria-label*="Leave call" i], button[aria-label*="End call" i], [jsname="CQylAd"]');
    if (btn) {
      setTimeout(transmitDisconnect, 200);
    }
  });

  window.addEventListener("beforeunload", transmitDisconnect);
})();
