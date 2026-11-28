/**
 * Classroom Engagement Monitor - Extension Background Service Worker
 * Acts as a secure HTTP bridge between HTTPS web pages (Google Meet/Classroom)
 * and the local FastAPI backend (http://localhost:8000), completely eliminating
 * browser Mixed-Content blocking.
 */

const BACKEND_URL = "http://localhost:8000";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "CLASSROOM_HEARTBEAT") {
    fetch(`${BACKEND_URL}/api/classroom/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message.data),
    })
      .then((res) => res.json())
      .then((data) => {
        sendResponse({ success: true, data });
      })
      .catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
    return true; // Keep message channel open for async response
  }

  if (message.type === "CLASSROOM_DISCONNECT") {
    fetch(`${BACKEND_URL}/api/classroom/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
      .then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  if (message.type === "CHECK_BACKEND_STATUS") {
    fetch(`${BACKEND_URL}/api/system/status`)
      .then((res) => res.json())
      .then((data) => sendResponse({ success: true, data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
