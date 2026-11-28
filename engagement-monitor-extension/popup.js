document.getElementById("openAdminPanel").addEventListener("click", () => {
  chrome.tabs.create({ url: "http://localhost:8000/admin" });
});

document.getElementById("openEntrance").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("entrance.html") });
});

document.getElementById("openMonitorDirect").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("monitor.html") });
});

