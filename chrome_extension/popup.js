const statusBadge = document.getElementById("statusBadge");
const portInput = document.getElementById("portInput");
const reconnectBtn = document.getElementById("reconnectBtn");
const openGeminiBtn = document.getElementById("openGeminiBtn");
const probeBtn = document.getElementById("probeBtn");
const tabsInfo = document.getElementById("tabsInfo");
const logBox = document.getElementById("logBox");

function renderState(state) {
  if (!state) return;
  portInput.value = state.port || 18923;

  if (state.activeTaskCount > 0) {
    statusBadge.textContent = `并行生图 (${state.activeTaskCount})`;
    statusBadge.className = "badge busy";
  } else if (state.connected) {
    statusBadge.textContent = `已连接 v${state.version || ""}`.trim();
    statusBadge.className = "badge ok";
  } else {
    statusBadge.textContent = "未连接";
    statusBadge.className = "badge off";
  }

  const tabs = state.geminiTabs || [];
  const managed = state.managedSessions || [];
  const managedText =
    managed.length > 0
      ? `\n托管会话: ${managed.map((m) => `${m.sessionId}->#${m.tabId}`).join(", ")}`
      : "";
  if (tabs.length === 0) {
    tabsInfo.textContent = `当前无打开的 Gemini 页（生图时自动后台开独立页）${managedText}`;
  } else {
    tabsInfo.textContent =
      tabs
        .map((t) => `#${t.id} ${t.title || t.url}${t.active ? " [当前]" : ""}`)
        .join("\n") + managedText;
  }

  if (state.logs && state.logs.length > 0) {
    logBox.textContent = state.logs.join("\n");
  } else {
    logBox.textContent = "暂无日志";
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: "popup_get_state" }, (resp) => {
    if (chrome.runtime.lastError) {
      logBox.textContent = `获取状态失败: ${chrome.runtime.lastError.message}`;
      return;
    }
    renderState(resp);
  });
}

reconnectBtn.addEventListener("click", () => {
  const port = Number(portInput.value) || 18923;
  reconnectBtn.disabled = true;
  chrome.runtime.sendMessage({ type: "popup_reconnect", port }, () => {
    setTimeout(() => {
      reconnectBtn.disabled = false;
      refresh();
    }, 600);
  });
});

openGeminiBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: "https://gemini.google.com/app", active: true });
});

probeBtn.addEventListener("click", () => {
  probeBtn.disabled = true;
  logBox.textContent = "正在诊断 gemini.google.com DOM...";
  chrome.runtime.sendMessage({ type: "popup_probe" }, (resp) => {
    probeBtn.disabled = false;
    if (chrome.runtime.lastError) {
      logBox.textContent = `诊断失败: ${chrome.runtime.lastError.message}`;
      return;
    }
    logBox.textContent = JSON.stringify(resp, null, 2);
  });
});

refresh();
setInterval(refresh, 3000);
