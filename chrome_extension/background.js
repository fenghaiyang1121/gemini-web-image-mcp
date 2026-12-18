// Gemini Web Image Bridge - MV3 Service Worker v1.3.0
// 核心架构：所有轮询计时（等待加载、上传完成、长耐心发送确认、生图检测）全部在 Service Worker 驱动，
// content.js 仅执行 10ms 级原子 DOM 指令，彻底根治 Chrome 后台标签页 60 秒定时器冻结问题！

const DEFAULT_PORT = 18923;
const EXT_VERSION = "1.5.14";
const KEEPALIVE_ALARM = "gemini_web_image_keepalive";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const MAX_OPEN_MANAGED_TABS = 12; // 最多同时常驻 12 个托管 Gemini 标签页（匹配 10 路并行），超出自动休眠释放内存（保留永久对话 URL）
const IDLE_TAB_TTL_MS = 10 * 60 * 1000; // 空闲超过 10 分钟的后台托管页自动休眠（至少保留最近 2 个热页）
const MAX_REFS_PER_CONVERSATION = 6; // 单条 Gemini 对话累计传图安全上限，超限自动无感轮换新对话防上传被拒

let ws = null;
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelayMs = 2000;
let currentPort = DEFAULT_PORT;
let activeTaskCount = 0;
let lastLogs = [];
let lastTabCreateAt = 0;
let pruneRunning = false;

// 正在执行生图任务的标签页集合（绝不被休眠回收误关）
const busyTabIds = new Set();

// 按 tabId 精确追踪 Google 图片上传接口（push.clients6.google.com/upload/ 等）的网络生命周期：
// 1. startedCount: 已发出的上传请求数（只要 paste 触发了真实上传请求，绝不重复补传导致 1 张图变 3 张！）
// 2. inFlightIds: 正在传输中的 requestId 集合（只要还有上传在途，绝不抢先点击发送！）
// 3. lastStatusCode / lastError: 真实 HTTP 状态码（精准区分 200 慢上传 vs 429/403 限流！）
const uploadTrackerByTab = new Map();
const submitTrackerByTab = new Map();
let consecutiveSilentRefRejects = 0;
let uploadRateLimitSeenAt = 0;

function getTabSubmitTracker(tabId) {
  let rec = submitTrackerByTab.get(tabId);
  if (!rec) {
    rec = { startedCount: 0, completedCount: 0, lastStatusCode: null, lastError: null, lastEventTs: 0 };
    submitTrackerByTab.set(tabId, rec);
  }
  return rec;
}

function getTabUploadTracker(tabId) {
  let rec = uploadTrackerByTab.get(tabId);
  if (!rec) {
    rec = {
      startedCount: 0,
      completedCount: 0,
      inFlightIds: new Set(),
      lastStatusCode: null,
      lastUrl: "",
      lastError: null,
      lastEventTs: 0,
      recentEvents: [],
    };
    uploadTrackerByTab.set(tabId, rec);
  }
  return rec;
}

if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  const uploadFilter = {
    urls: [
      "https://push.clients6.google.com/*",
      "https://content-push.googleapis.com/*",
      "https://*.googleapis.com/*upload*",
      "https://gemini.google.com/*upload*",
    ],
  };

  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabUploadTracker(details.tabId);
      rec.startedCount += 1;
      rec.inFlightIds.add(details.requestId);
      rec.lastUrl = String(details.url || "").slice(0, 120);
      rec.lastEventTs = Date.now();
    }
  }, uploadFilter);

  chrome.webRequest.onCompleted.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabUploadTracker(details.tabId);
      rec.inFlightIds.delete(details.requestId);
      rec.completedCount += 1;
      rec.lastStatusCode = details.statusCode;
      rec.lastError = null;
      rec.lastUrl = String(details.url || "").slice(0, 120);
      rec.lastEventTs = Date.now();
      rec.recentEvents.push({
        status: details.statusCode,
        url: rec.lastUrl,
        ts: rec.lastEventTs,
      });
      if (rec.recentEvents.length > 8) rec.recentEvents.shift();

      if (details.statusCode === 429 || details.statusCode === 403 || details.statusCode >= 500) {
        uploadRateLimitSeenAt = Date.now();
        pushLog(`捕获到标签页 #${details.tabId} 上传接口异常 HTTP ${details.statusCode}: ${rec.lastUrl.slice(0, 80)}`);
      }
    }
  }, uploadFilter);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabUploadTracker(details.tabId);
      rec.inFlightIds.delete(details.requestId);
      rec.lastStatusCode = 0;
      rec.lastError = details.error || "network_error";
      rec.lastUrl = String(details.url || "").slice(0, 120);
      rec.lastEventTs = Date.now();
      rec.recentEvents.push({
        status: 0,
        error: rec.lastError,
        url: rec.lastUrl,
        ts: rec.lastEventTs,
      });
      if (rec.recentEvents.length > 8) rec.recentEvents.shift();
    }
  }, uploadFilter);

  const submitFilter = {
    urls: [
      "https://gemini.google.com/_/BardChatUi/data/*StreamGenerate*",
      "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/*",
    ],
  };
  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabSubmitTracker(details.tabId);
      rec.startedCount += 1;
      rec.lastEventTs = Date.now();
    }
  }, submitFilter);
  chrome.webRequest.onCompleted.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabSubmitTracker(details.tabId);
      rec.completedCount += 1;
      rec.lastStatusCode = details.statusCode;
      rec.lastError = null;
      rec.lastEventTs = Date.now();
    }
  }, submitFilter);
  chrome.webRequest.onErrorOccurred.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0) {
      const rec = getTabSubmitTracker(details.tabId);
      rec.lastStatusCode = 0;
      rec.lastError = details.error || "network_error";
      rec.lastEventTs = Date.now();
    }
  }, submitFilter);
}

function getRecentTabUploadEvent(tabId, withinMs = 90000) {
  const rec = uploadTrackerByTab.get(tabId);
  if (!rec || !rec.lastEventTs) return null;
  if (Date.now() - rec.lastEventTs > withinMs) return null;
  return {
    statusCode: rec.lastStatusCode,
    inFlight: rec.inFlightIds.size,
    startedCount: rec.startedCount,
    completedCount: rec.completedCount,
    url: rec.lastUrl,
    ts: rec.lastEventTs,
    error: rec.lastError,
  };
}

function isTabUploadBlocked(tabId) {
  const ev = getRecentTabUploadEvent(tabId, 90000);
  if (!ev) return false;
  return ev.statusCode === 429 || ev.statusCode === 403 || ev.statusCode >= 500 || Boolean(ev.error);
}

// sessionId -> { tabId: number | null, conversationUrl: string | null, lastUsedAt: number }
// 持久化保存在 chrome.storage.local，即使关闭闲置标签页、重载扩展或重启 Chrome 也能找回同一条 Gemini 永久对话链接，绝不重复新建对话！
const sessionMap = new Map();

function isConversationChatUrl(url) {
  return typeof url === "string" && /^https:\/\/gemini\.google\.com\/app\/[a-zA-Z0-9_-]{6,}/.test(url);
}

const swSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pushLog(msg) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const line = `[${ts}] ${msg}`;
  console.log("[GeminiWebImage]", line);
  lastLogs.unshift(line);
  if (lastLogs.length > 50) lastLogs.length = 50;
}

function refreshBadge() {
  try {
    if (activeTaskCount > 0) {
      chrome.action.setBadgeText({ text: String(activeTaskCount) });
      chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      chrome.action.setBadgeText({ text: "ON" });
      chrome.action.setBadgeBackgroundColor({ color: "#16A34A" });
    } else {
      chrome.action.setBadgeText({ text: "OFF" });
      chrome.action.setBadgeBackgroundColor({ color: "#64748B" });
    }
  } catch (_) {}
}

async function persistSessionTabs() {
  try {
    const obj = {};
    for (const [sid, rec] of sessionMap.entries()) {
      obj[sid] = {
        tabId: typeof rec.tabId === "number" ? rec.tabId : null,
        conversationUrl: rec.conversationUrl || null,
        lastUsedAt: Number(rec.lastUsedAt) || 0,
        uploadedRefCount: Number(rec.uploadedRefCount) || 0,
      };
    }
    await chrome.storage.local.set({ sessionMapObj: obj });
  } catch (_) {}
}

async function restoreSessionTabs() {
  try {
    const data = await chrome.storage.local.get(["sessionMapObj"]);
    const obj = data.sessionMapObj || {};
    for (const [sid, rec] of Object.entries(obj)) {
      if (rec && typeof rec === "object") {
        sessionMap.set(sid, {
          tabId: typeof rec.tabId === "number" ? rec.tabId : null,
          conversationUrl: isConversationChatUrl(rec.conversationUrl) ? rec.conversationUrl : null,
          lastUsedAt: Number(rec.lastUsedAt) || 0,
          uploadedRefCount: Number(rec.uploadedRefCount) || 0,
        });
      }
    }
  } catch (_) {}
}

async function loadPort() {
  try {
    const data = await chrome.storage.local.get(["bridgePort"]);
    const parsed = Number(data.bridgePort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
      currentPort = parsed;
    } else {
      currentPort = DEFAULT_PORT;
    }
  } catch (_) {
    currentPort = DEFAULT_PORT;
  }
  return currentPort;
}

async function listGeminiTabs() {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  return tabs.map((t) => ({
    id: t.id,
    url: t.url || "",
    title: t.title || "",
    active: Boolean(t.active),
  }));
}

function getManagedSessionsList() {
  return Array.from(sessionMap.entries()).map(([sessionId, rec]) => ({
    sessionId,
    tabId: rec.tabId,
    conversationUrl: rec.conversationUrl || null,
  }));
}

function safeSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function emitProgress(requestId, message) {
  pushLog(message);
  safeSend({ type: "progress", requestId, message });
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      safeSend({ type: "ping", ts: Date.now() });
    }
  }, 20000);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs + 2000, 10000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

async function connectWebSocket(force = false) {
  await loadPort();
  if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    const oldWs = ws;
    ws = null;
    oldWs.onopen = null;
    oldWs.onmessage = null;
    oldWs.onerror = null;
    oldWs.onclose = null;
    try {
      oldWs.close();
    } catch (_) {}
  }
  stopPing();

  const url = `ws://127.0.0.1:${currentPort}/ws`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    pushLog(`创建 WebSocket 失败: ${err.message}`);
    refreshBadge();
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = async () => {
    if (ws !== socket) return;
    reconnectDelayMs = 2000;
    refreshBadge();
    pushLog(`已连接本地 Bridge (${url})`);
    startPing();
    const geminiTabs = await listGeminiTabs();
    if (ws !== socket) return;
    safeSend({
      type: "hello",
      version: EXT_VERSION,
      geminiTabs,
      managedSessions: getManagedSessionsList(),
    });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    if (msg.type === "pong") return;
    if (msg.type === "probe_dom") {
      void handleProbeDom(msg);
    } else if (msg.type === "list_chats") {
      void handleListChats(msg);
    } else if (msg.type === "delete_chats") {
      void handleDeleteChats(msg);
    } else if (msg.type === "prune_idle_tabs") {
      void handlePruneIdleTabs(msg);
    } else if (msg.type === "generate_image") {
      void handleGenerateImage(msg);
    }
  };

  socket.onerror = () => {};

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    stopPing();
    ws = null;
    refreshBadge();
    if (ev && ev.reason === "replaced") {
      reconnectDelayMs = 15000;
    }
    scheduleReconnect();
  };
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        if (!done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(resolve, 900);
        }
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab && tab.status === "complete" && !done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(resolve, 500);
        }
      })
      .catch((err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          reject(err);
        }
      });
  });
}

async function createFreshGeminiTab(targetUrl = GEMINI_APP_URL) {
  const now = Date.now();
  const waitMs = Math.max(0, 300 - (now - lastTabCreateAt));
  lastTabCreateAt = now + waitMs;
  if (waitMs > 0) {
    await swSleep(waitMs);
  }
  const tab = await chrome.tabs.create({
    url: targetUrl,
    active: false,
  });
  await waitForTabComplete(tab.id);
  return await chrome.tabs.get(tab.id);
}

/**
 * LRU + 闲置超时自动休眠回收托管标签页：
 * - 绝不关闭正在生图的标签页 (busyTabIds) 与当前前台激活标签页 (tab.active)
 * - 绝不关闭用户手动打开的非托管标签页
 * - 关闭前强制同步并持久化最新永久对话 URL (/app/<chatId>)，下次同 session_id 无缝恢复原对话
 */
async function pruneIdleManagedTabs(maxKeep = MAX_OPEN_MANAGED_TABS, applyIdleTtl = false) {
  if (pruneRunning) return { closedCount: 0, remainingManagedOpen: 0 };
  pruneRunning = true;
  const closed = [];
  let remainingOpen = 0;

  try {
    const openEntries = [];
    let dirty = false;

    for (const [sid, rec] of sessionMap.entries()) {
      if (typeof rec.tabId !== "number") continue;
      try {
        const t = await chrome.tabs.get(rec.tabId);
        if (!t || !t.url || !t.url.startsWith("https://gemini.google.com/")) {
          rec.tabId = null;
          sessionMap.set(sid, rec);
          dirty = true;
          continue;
        }
        if (isConversationChatUrl(t.url) && rec.conversationUrl !== t.url) {
          rec.conversationUrl = t.url;
          sessionMap.set(sid, rec);
          dirty = true;
        }
        openEntries.push({
          sid,
          rec,
          tabId: t.id,
          active: Boolean(t.active),
          busy: busyTabIds.has(t.id),
          lastUsedAt: Number(rec.lastUsedAt) || 0,
        });
      } catch (_) {
        rec.tabId = null;
        sessionMap.set(sid, rec);
        dirty = true;
      }
    }

    if (dirty) await persistSessionTabs();

    // 按最近使用时间从旧到新排序（最旧优先休眠）
    openEntries.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    remainingOpen = openEntries.length;
    const now = Date.now();

    // 0. 顺手回收未在忙碌且未激活的「空白失败 /app 托管页」，避免 Chrome 堆积大量空 /app 标签页
    for (const item of openEntries) {
      if (item.busy || item.active) continue;
      if (!isConversationChatUrl(item.rec.conversationUrl) && item.lastUsedAt > 0 && now - item.lastUsedAt > 60000) {
        try {
          const curTab = await chrome.tabs.get(item.tabId);
          if (curTab && !isConversationChatUrl(curTab.url || "")) {
            await chrome.tabs.remove(item.tabId);
            item.rec.tabId = null;
            sessionMap.set(item.sid, item.rec);
            closed.push({
              sessionId: item.sid,
              tabId: item.tabId,
              savedUrl: null,
              reason: "empty_app_tab",
            });
            remainingOpen -= 1;
            item._closed = true;
          }
        } catch (_) {}
      }
    }

    for (const item of openEntries) {
      if (item._closed || item.busy || item.active) continue;
      const overCap = remainingOpen > maxKeep;
      const overIdleTtl =
        applyIdleTtl && remainingOpen > 2 && item.lastUsedAt > 0 && now - item.lastUsedAt > IDLE_TAB_TTL_MS;
      if (!overCap && !overIdleTtl) continue;

      try {
        await chrome.tabs.remove(item.tabId);
        item.rec.tabId = null;
        sessionMap.set(item.sid, item.rec);
        closed.push({
          sessionId: item.sid,
          tabId: item.tabId,
          savedUrl: item.rec.conversationUrl || null,
        });
        remainingOpen -= 1;
      } catch (_) {}
    }

    if (closed.length > 0) {
      await persistSessionTabs();
      pushLog(`已自动休眠回收 ${closed.length} 个闲置托管标签页（当前保留 ${remainingOpen} 个，永久对话 URL 均已存档）`);
      const tabs = await listGeminiTabs();
      safeSend({
        type: "tabs_update",
        geminiTabs: tabs,
        managedSessions: getManagedSessionsList(),
      });
    }
  } finally {
    pruneRunning = false;
  }

  return { closedCount: closed.length, remainingManagedOpen: remainingOpen, closed };
}

async function handlePruneIdleTabs(msg) {
  const reqId = msg.requestId;
  const maxKeep = typeof msg.maxKeep === "number" ? Math.max(0, msg.maxKeep) : MAX_OPEN_MANAGED_TABS;
  try {
    const res = await pruneIdleManagedTabs(maxKeep, Boolean(msg.applyIdleTtl));
    safeSend({ type: "result", requestId: reqId, ok: true, ...res });
  } catch (err) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: err.message });
  }
}

async function acquireIsolatedTaskTab(sessionId, newChat) {
  if (!sessionId) {
    const tab = await createFreshGeminiTab(GEMINI_APP_URL);
    return { tab, isEphemeral: true };
  }

  const now = Date.now();
  const rec = sessionMap.get(sessionId) || {
    tabId: null,
    conversationUrl: null,
    lastUsedAt: now,
    uploadedRefCount: 0,
  };
  rec.lastUsedAt = now;

  // 1. 优先复用已绑定的存活标签页
  if (typeof rec.tabId === "number") {
    try {
      let existingTab = await chrome.tabs.get(rec.tabId);
      if (existingTab && existingTab.url && existingTab.url.startsWith("https://gemini.google.com/")) {
        if (newChat) {
          pushLog(`重置会话 [${sessionId}] 专属标签页 #${rec.tabId} 到全新对话`);
          await chrome.tabs.update(rec.tabId, { url: GEMINI_APP_URL });
          await waitForTabComplete(rec.tabId);
          existingTab = await chrome.tabs.get(rec.tabId);
          rec.conversationUrl = null;
          rec.uploadedRefCount = 0;
        } else if (isConversationChatUrl(existingTab.url)) {
          rec.conversationUrl = existingTab.url;
        }
        sessionMap.set(sessionId, rec);
        await persistSessionTabs();
        return { tab: existingTab, isEphemeral: false };
      }
    } catch (_) {
      rec.tabId = null;
    }
  }

  // 开新标签页前先做一次 LRU 休眠回收，控制常驻标签页数量
  await pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS - 1, false);

  // 2. 若原标签页已休眠关闭/扩展重载，但有已持久化的永久对话 URL，直接恢复原永久对话（不新建重复对话！）
  if (!newChat && isConversationChatUrl(rec.conversationUrl)) {
    const allGeminiTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    const matched = allGeminiTabs.find((t) => t.url === rec.conversationUrl);
    if (matched) {
      rec.tabId = matched.id;
      sessionMap.set(sessionId, rec);
      await persistSessionTabs();
      pushLog(`重新接管会话 [${sessionId}] 已有永久对话标签页 #${matched.id}`);
      return { tab: matched, isEphemeral: false };
    }
    pushLog(`唤醒休眠会话 [${sessionId}] 永久对话: ${rec.conversationUrl}`);
    const restoredTab = await createFreshGeminiTab(rec.conversationUrl);
    rec.tabId = restoredTab.id;
    sessionMap.set(sessionId, rec);
    await persistSessionTabs();
    return { tab: restoredTab, isEphemeral: false };
  }

  // 3. 首次使用该 sessionId（或明确要求 newChat）：仅创建 1 个专属独立标签页并持久绑定
  pushLog(`为会话 [${sessionId}] 创建专属独立 Gemini 标签页...`);
  const freshTab = await createFreshGeminiTab(GEMINI_APP_URL);
  sessionMap.set(sessionId, {
    tabId: freshTab.id,
    conversationUrl: null,
    lastUsedAt: now,
    uploadedRefCount: 0,
  });
  await persistSessionTabs();
  return { tab: freshTab, isEphemeral: false };
}

async function findProbeTab(sessionId) {
  if (sessionId && sessionMap.has(sessionId)) {
    const rec = sessionMap.get(sessionId);
    if (rec && typeof rec.tabId === "number") {
      try {
        return await chrome.tabs.get(rec.tabId);
      } catch (_) {
        rec.tabId = null;
        await persistSessionTabs();
      }
    }
  }
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const target = tabs.find((t) => t.active) || tabs[0];
  if (target) return target;
  return await createFreshGeminiTab(GEMINI_APP_URL);
}

async function sendToContentWithInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err);
    if (
      errMsg.includes("Receiving end does not exist") ||
      errMsg.includes("Could not establish connection")
    ) {
      pushLog(`向标签页 #${tabId} 动态注入 content.js (v${EXT_VERSION})...`);
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"],
      });
      await swSleep(350);
      return await chrome.tabs.sendMessage(tabId, message);
    }
    throw err;
  }
}

/**
 * 全局严格串行化瞬时激活互斥锁（Mutex Queue）：
 * - 同一时刻全扩展只允许 1 个标签页持有前台焦点，杜绝 10 路并发时互相把对方踢回后台导致补发/补传全军覆没！
 * - 仅在队列最外层记录用户原本正在看的标签页，整批排队激活全部做完后再一次性干净切回，不乱跳。
 */
let activationQueueTail = Promise.resolve();
let activationPendingCount = 0;
const savedOrigActiveTabByWindow = new Map();

async function callWin32WindowApi(action, extra = {}) {
  try {
    const resp = await fetch(`http://127.0.0.1:${currentPort}/api/win32_window`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_) {
    return null;
  }
}

async function withUnminimizedWindow(tabId, fn) {
  let win32Token = null;
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    if (win && win.state === "minimized") {
      // Windows 屏幕外隐身唤醒（-3200px + HWND_BOTTOM）：0 弹屏、0 闪屏，彻底解决最小化下点击发送被吞！
      const w32 = await callWin32WindowApi("wake_offscreen", {
        titleHint: tab.title || "Chrome",
        maxHoldSeconds: 12,
      });
      if (w32 && w32.ok && w32.woken && w32.token) {
        win32Token = w32.token;
        await swSleep(300);
      }
    }
  } catch (_) {}

  try {
    return await fn();
  } finally {
    if (win32Token) {
      try {
        await callWin32WindowApi("restore", { token: win32Token });
      } catch (_) {}
    }
  }
}

async function withBriefTabActivation(tabId, fn) {
  activationPendingCount += 1;
  const runTask = async () => {
    let windowId = null;
    try {
      const tab = await chrome.tabs.get(tabId);
      windowId = tab.windowId;
      if (!savedOrigActiveTabByWindow.has(windowId)) {
        const actives = await chrome.tabs.query({ windowId, active: true });
        if (actives && actives[0]) {
          savedOrigActiveTabByWindow.set(windowId, actives[0].id);
        }
      }
      return await withUnminimizedWindow(tabId, async () => {
        if (!tab.active) {
          await chrome.tabs.update(tabId, { active: true });
          await swSleep(380);
        }
        return await fn();
      });
    } finally {
      activationPendingCount = Math.max(0, activationPendingCount - 1);
      if (activationPendingCount === 0 && savedOrigActiveTabByWindow.size > 0) {
        for (const [, origTabId] of savedOrigActiveTabByWindow.entries()) {
          if (typeof origTabId === "number") {
            try {
              await chrome.tabs.update(origTabId, { active: true });
            } catch (_) {}
          }
        }
        savedOrigActiveTabByWindow.clear();
      }
    }
  };

  const resultPromise = activationQueueTail.then(runTask, runTask);
  activationQueueTail = resultPromise.then(
    () => {},
    () => {}
  );
  return await resultPromise;
}

function summarizeProbeDebug(debug) {
  if (!debug || typeof debug !== "object") return "debug=null";
  const parts = [];
  parts.push(`url=${debug.url || "?"}`);
  parts.push(`sendBtn=${debug.foundSendButton}`);
  if (debug.sendButtonHitTest) {
    parts.push(`hitInside=${debug.sendButtonHitTest.hitInsideSendBtn}`);
    if (!debug.sendButtonHitTest.hitInsideSendBtn && debug.sendButtonHitTest.topElement) {
      parts.push(`blockedBy=${debug.sendButtonHitTest.topElement}`);
    }
  }
  parts.push(`previews=${debug.attachmentPreviewCount}`);
  parts.push(`uploading=${debug.isAttachmentUploading}`);
  parts.push(`backdrop=${Boolean(debug.hasOverlayBackdrop)}`);
  if (Array.isArray(debug.snackbarTexts) && debug.snackbarTexts.length > 0) {
    parts.push(`snackbar=${JSON.stringify(debug.snackbarTexts)}`);
  }
  if (Array.isArray(debug.overlayTexts) && debug.overlayTexts.length > 0) {
    parts.push(`overlay=${JSON.stringify(debug.overlayTexts.slice(0, 2))}`);
  }
  if (debug.uploadHttpEvent) {
    parts.push(
      `uploadHttp=${debug.uploadHttpEvent.statusCode}(inFlight=${debug.uploadHttpEvent.inFlight || 0},started=${debug.uploadHttpEvent.startedCount || 0})${debug.uploadHttpEvent.error ? `(${debug.uploadHttpEvent.error})` : ""}`
    );
  }
  if (debug.submitHttpEvent) {
    parts.push(
      `submitHttp=${debug.submitHttpEvent.statusCode}(startedDelta=${debug.submitHttpEvent.startedDelta},completedDelta=${debug.submitHttpEvent.completedDelta})${debug.submitHttpEvent.error ? `(${debug.submitHttpEvent.error})` : ""}`
    );
  }
  return parts.join(" | ");
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

function buildFullResCandidateUrl(rawUrl) {
  if (!rawUrl || !rawUrl.includes("googleusercontent.com")) {
    return null;
  }
  const sizeParamRegex = /=([sw]\d+[^/?#&]*)$/i;
  if (sizeParamRegex.test(rawUrl)) {
    const upgraded = rawUrl.replace(sizeParamRegex, "=s0");
    return upgraded !== rawUrl ? upgraded : null;
  }
  if (!rawUrl.includes("=") && !rawUrl.includes("?")) {
    return `${rawUrl}=s0`;
  }
  return null;
}

async function fetchImageBinary(url) {
  const resp = await fetch(url, {
    credentials: "include",
    cache: "no-store",
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const contentType = resp.headers.get("content-type") || "";
  if (contentType && !contentType.toLowerCase().startsWith("image/")) {
    throw new Error(`非图片响应: ${contentType}`);
  }
  const buf = await resp.arrayBuffer();
  if (buf.byteLength < 2048) {
    throw new Error(`图片体积过小 (${buf.byteLength} bytes)`);
  }
  return { buf, contentType };
}

async function downloadBestResolutionImage(item) {
  if (item.inlineBase64) {
    return {
      base64: item.inlineBase64,
      width: item.width,
      height: item.height,
      sourceUrl: item.url,
      upgradedFullRes: false,
    };
  }

  const rawUrl = item.url;
  const fullUrl = buildFullResCandidateUrl(rawUrl);

  if (fullUrl) {
    try {
      const { buf } = await fetchImageBinary(fullUrl);
      return {
        base64: arrayBufferToBase64(buf),
        width: item.width,
        height: item.height,
        sourceUrl: fullUrl,
        upgradedFullRes: true,
      };
    } catch (err) {
      pushLog(`原分辨率 =s0 尝试失败，回退原始 URL (${err.message})`);
    }
  }

  const { buf } = await fetchImageBinary(rawUrl);
  return {
    base64: arrayBufferToBase64(buf),
    width: item.width,
    height: item.height,
    sourceUrl: rawUrl,
    upgradedFullRes: false,
  };
}

async function acquireUtilityGeminiTab() {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const managedTabIds = new Set(
    Array.from(sessionMap.values())
      .map((r) => r.tabId)
      .filter((id) => typeof id === "number")
  );
  // 优先选用未被会话绑定的闲置 Gemini 标签页，避免干扰正在生图的项目标签页
  const idle = tabs.find((t) => !managedTabIds.has(t.id)) || tabs[0];
  if (idle) return { tab: idle, created: false };
  const fresh = await createFreshGeminiTab(GEMINI_APP_URL);
  return { tab: fresh, created: true };
}

async function handleListChats(msg) {
  const reqId = msg.requestId;
  let util = null;
  try {
    util = await acquireUtilityGeminiTab();
    const tabId = util.tab.id;
    const exp = await sendToContentWithInject(tabId, { type: "step_expand_sidebar" });
    if (exp && exp.clickedMenu) {
      await swSleep(800);
    }
    const res = await sendToContentWithInject(tabId, { type: "step_list_chats" });
    const managedUrlMap = new Map();
    for (const [sid, rec] of sessionMap.entries()) {
      if (rec.conversationUrl) {
        const m = rec.conversationUrl.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
        if (m) managedUrlMap.set(m[1], sid);
      }
    }
    const chats = ((res && res.chats) || []).map((c) => ({
      ...c,
      boundSessionId: managedUrlMap.get(c.chatId) || null,
    }));
    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId,
      count: chats.length,
      chats,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `读取历史对话列表失败: ${err.message}`,
    });
  } finally {
    if (util && util.created && util.tab && typeof util.tab.id === "number") {
      try {
        await chrome.tabs.remove(util.tab.id);
      } catch (_) {}
    }
  }
}

async function handleDeleteChats(msg) {
  const reqId = msg.requestId;
  const targets = Array.isArray(msg.targets) ? msg.targets : [];
  if (targets.length === 0) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "未指定要删除的 targets 列表" });
    return;
  }

  let util = null;
  const deleted = [];
  const failed = [];

  try {
    util = await acquireUtilityGeminiTab();
    const tabId = util.tab.id;

    // 侧边栏悬停和菜单弹出在前台激活态下最稳定，批量删完后自动切回用户原标签页
    await withBriefTabActivation(tabId, async () => {
      const exp = await sendToContentWithInject(tabId, { type: "step_expand_sidebar" });
      if (exp && exp.clickedMenu) await swSleep(800);

      for (const t of targets) {
        const chatId = t.chatId || "";
        const title = t.title || "";
        const opened = await sendToContentWithInject(tabId, {
          type: "step_open_chat_menu",
          chatId,
          title,
        });
        if (!opened || !opened.ok) {
          failed.push({ chatId, title, step: "open_menu", error: (opened && opened.error) || "unknown" });
          continue;
        }
        await swSleep(450);

        const clickedDel = await sendToContentWithInject(tabId, { type: "step_click_delete_menu" });
        if (!clickedDel || !clickedDel.ok) {
          failed.push({ chatId, title, step: "click_delete", error: (clickedDel && clickedDel.error) || "unknown" });
          continue;
        }
        await swSleep(450);

        const confirmed = await sendToContentWithInject(tabId, { type: "step_confirm_delete" });
        if (!confirmed || !confirmed.ok) {
          failed.push({ chatId, title, step: "confirm_delete", error: (confirmed && confirmed.error) || "unknown" });
          continue;
        }
        await swSleep(650);

        // 同步清理已持久化映射里指向该已删除对话的记录
        for (const [sid, rec] of sessionMap.entries()) {
          if (chatId && rec.conversationUrl && rec.conversationUrl.includes(chatId)) {
            rec.conversationUrl = null;
            sessionMap.set(sid, rec);
          }
        }
        deleted.push({ chatId, title });
      }
    });

    await persistSessionTabs();
    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      deletedCount: deleted.length,
      failedCount: failed.length,
      deleted,
      failed,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `批量删除异常: ${err.message}`,
      deleted,
      failed,
    });
  } finally {
    if (util && util.created && util.tab && typeof util.tab.id === "number") {
      try {
        await chrome.tabs.remove(util.tab.id);
      } catch (_) {}
    }
  }
}

async function handleProbeDom(msg) {
  const reqId = msg.requestId;
  try {
    const tab = await findProbeTab(msg.sessionId || null);
    const probe = await sendToContentWithInject(tab.id, { type: "probe_dom" });
    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      tab: { id: tab.id, url: tab.url, title: tab.title },
      managedSessions: getManagedSessionsList(),
      probe,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `DOM 诊断失败: ${err.message}`,
    });
  }
}

/**
 * Service Worker 端全流程编排（零后台定时器冻结！）
 */
async function orchestrateGenerationInTab(tabId, reqId, msg) {
  const refImages = msg.referenceImages || [];
  const useImageTool = msg.useImageTool !== false;
  const timeoutSeconds = Number(msg.timeoutSeconds) || 150;

  // 1. 等待输入框加载就绪（最多 20 秒，每 500ms 检一次）
  let readyState = null;
  for (let i = 0; i < 40; i++) {
    readyState = await sendToContentWithInject(tabId, { type: "step_check_ready" });
    if (readyState && readyState.dismissed && readyState.dismissed.length > 0) {
      emitProgress(reqId, `标签页 #${tabId} 已自动关闭提示弹窗: [${readyState.dismissed.join(", ")}]`);
    }
    if (readyState && readyState.ready) break;
    await swSleep(500);
  }

  if (!readyState || !readyState.ready) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return {
      ok: false,
      error: "未找到 Gemini 输入框，请确认已在当前 Chrome 窗口登录 https://gemini.google.com 并能正常对话。",
      debug,
    };
  }

  const startedAtRootApp = !isConversationChatUrl(readyState.url || "");
  if (startedAtRootApp) {
    // 全新空白 /app 页面多留 1.2 秒给 Angular SPA 彻底完成水合，防首次传图/填字与事件监听脱节
    await swSleep(1200);
  }

  // 清理上次失败可能残留的草稿与旧附件
  if (readyState.staleDraft) {
    emitProgress(reqId, `标签页 #${tabId} 检测到残留草稿/附件，正在清理...`);
    const clr = await sendToContentWithInject(tabId, { type: "step_clear_draft" });
    await swSleep(450);
    if (clr && clr.previewCount > 0 && /\/app\/?(\?.*)?$/.test(readyState.url || "")) {
      await chrome.tabs.update(tabId, { url: GEMINI_APP_URL });
      await waitForTabComplete(tabId);
      await swSleep(600);
    }
  }

  // 2. 抓取发送前基线
  const baseline = await sendToContentWithInject(tabId, { type: "step_baseline" });
  const prevUserQueryCount = baseline.prevUserQueryCount || 0;
  const prevResponseCount = baseline.prevResponseCount || 0;
  const existingSrcSet = new Set(baseline.existingSrcs || []);
  const beforePreviewCount = baseline.attachmentPreviewCount || 0;

  // 3. 尝试启用「图片生成」工具模式
  let toolActivated = false;
  if (useImageTool) {
    try {
      const toolRes = await sendToContentWithInject(tabId, { type: "step_enable_image_tool" });
      if (toolRes && toolRes.activated) {
        toolActivated = true;
      } else if (toolRes && toolRes.openedToolsMenu) {
        await swSleep(450);
        const menuRes = await sendToContentWithInject(tabId, { type: "step_select_image_tool_menu" });
        toolActivated = Boolean(menuRes && menuRes.activated);
      }
      if (toolActivated) await swSleep(350);
    } catch (_) {
      toolActivated = false;
    }
  }

  // 4. 逐张参考图防重复上传（v1.5.9 网络级防重锁）：
  // - 发出第 1 次 paste 后，同时监测 DOM 预览与底层 push.clients6.google.com/upload/ 网络请求；
  // - 只要浏览器已发起真实图片上传请求（tracker.startedCount 增加），说明页面 100% 已接住该图，
  //   严格禁止任何二次 file_input / paste 补传（彻底根治 1 张图被连贴 3 份！），耐心等待上传完成渲染预览（最多 18s）！
  // - 仅当 3.5s 内既无 DOM 预览也完全未发起上传请求时，才激活刷新复查 2.5s；确认仍无请求且无预览，才最多补传 1 次 file_input（永久移除第 3 次 active_paste）。
  let uploadMethod = "none";
  if (refImages.length > 0) {
    const tracker = getTabUploadTracker(tabId);
    const uploadOneRef = async (singleRef, refIdx, totalRefs) => {
      const preSt = await sendToContentWithInject(tabId, { type: "step_check_upload" });
      const basePrev = (preSt && preSt.previewCount) || 0;
      const baseStarted = tracker.startedCount;

      const waitPreview = async (maxMs) => {
        const end = Date.now() + maxMs;
        while (Date.now() < end) {
          await swSleep(350);
          const st = await sendToContentWithInject(tabId, { type: "step_check_upload" });
          if (st && st.dismissed && st.dismissed.length > 0) {
            emitProgress(reqId, `已自动关闭上传政策弹窗: [${st.dismissed.join(", ")}]`);
          }
          if (st && st.previewCount > basePrev) {
            return true;
          }
          // 若上传明确遇到 429/403，直接提前退出等待
          if (tracker.startedCount > baseStarted && (tracker.lastStatusCode === 429 || tracker.lastStatusCode === 403)) {
            return false;
          }
        }
        return false;
      };

      // 第 1 步：后台只发 1 次 paste
      emitProgress(
        reqId,
        `标签页 #${tabId} 尝试通过 paste 上传参考图 (${refIdx + 1}/${totalRefs})...`
      );
      await sendToContentWithInject(tabId, {
        type: "step_upload_refs",
        referenceImages: [singleRef],
        channel: "paste",
      });
      if (await waitPreview(3500)) {
        return "paste";
      }

      // 关键防重检查：如果后台 paste 已经触发了真实网络上传请求（push.clients6.google.com/upload/），
      // 严禁再补发 file_input 或二次 paste！只耐心等待云端传完 + 瞬时激活刷新渲染预览！
      if (tracker.startedCount > baseStarted) {
        emitProgress(
          reqId,
          `标签页 #${tabId} 检测到 paste 已触发云端上传（防重复贴图，不补传），等待预览渲染 (${refIdx + 1}/${totalRefs})...`
        );
        if (await waitPreview(12000)) {
          return "paste_slow_upload";
        }
        let seenAfterRefresh = false;
        await withBriefTabActivation(tabId, async () => {
          if (await waitPreview(4000)) {
            seenAfterRefresh = true;
          }
        });
        return seenAfterRefresh ? "paste_slow_after_refresh" : null;
      }

      // 第 2 步：完全未见上传请求也未见预览 → 先「只激活刷新、不补传」复查 2.2s
      emitProgress(
        reqId,
        `标签页 #${tabId} 后台暂未见预览与上传请求，瞬时激活刷新复查（不重复粘贴） (${refIdx + 1}/${totalRefs})...`
      );
      let resolvedMethod = null;
      await withBriefTabActivation(tabId, async () => {
        if (await waitPreview(2200)) {
          resolvedMethod = "paste_after_refresh";
          return;
        }
        // 激活期间若突然冒出了上传请求，同样禁止补传，再多等 10s
        if (tracker.startedCount > baseStarted) {
          emitProgress(
            reqId,
            `标签页 #${tabId} 激活后检测到原 paste 正在上传（防重复贴图，不补传），继续等待预览 (${refIdx + 1}/${totalRefs})...`
          );
          if (await waitPreview(10000)) {
            resolvedMethod = "paste_after_refresh_slow";
          }
          return;
        }
        // 第 3 步（最多补传 1 次，永不发第 3 份）：确认既无预览也无任何上传请求，才在前台用精准 image/* file_input 补传 1 次
        emitProgress(
          reqId,
          `标签页 #${tabId} 激活复查确认未触发上传，前台通过 file_input 补传 1 次 (${refIdx + 1}/${totalRefs})...`
        );
        await sendToContentWithInject(tabId, {
          type: "step_upload_refs",
          referenceImages: [singleRef],
          channel: "file_input",
        });
        if (await waitPreview(6000)) {
          resolvedMethod = "active_file_input";
        } else if (tracker.startedCount > baseStarted && (await waitPreview(10000))) {
          resolvedMethod = "active_file_input_slow";
        }
      });
      return resolvedMethod;
    };

    const usedMethods = [];
    for (let i = 0; i < refImages.length; i++) {
      const m = await uploadOneRef(refImages[i], i, refImages.length);
      if (!m) {
        const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
        const uploadEv = getRecentTabUploadEvent(tabId, 60000);
        if (debug && uploadEv) debug.uploadHttpEvent = uploadEv;
        const rateLimited =
          isTabUploadBlocked(tabId) || Date.now() - uploadRateLimitSeenAt < 180000;
        emitProgress(reqId, `标签页 #${tabId} 参考图挂载失败现场: ${summarizeProbeDebug(debug)}`);
        return {
          ok: false,
          uploadRateLimited: rateLimited,
          uploadHttpStatus: uploadEv ? uploadEv.statusCode : null,
          uploadLimitSuspected: !startedAtRootApp && !rateLimited,
          error: rateLimited
            ? `Gemini 网页版图片上传接口疑似触发账号级短时限流（HTTP ${uploadEv ? uploadEv.statusCode : "429/rejected"}），通常 10~15 分钟自动恢复；纯文字/续写生图不受影响，带参考图任务请改走 builtin 或 flow。`
            : `第 ${i + 1}/${refImages.length} 张参考图未能挂载到 Gemini 上传区，已中止以防退化为纯文生图。`,
          debug,
        };
      }
      usedMethods.push(m);
      if (i + 1 < refImages.length) {
        await swSleep(500);
      }
    }
    uploadMethod = usedMethods.join("+");

    // 耐心等待上传进度条结束 + 底层网络在途上传（inFlightIds）归零（最多 45 秒，稳定窗口 2.2s）
    emitProgress(reqId, `标签页 #${tabId} ${refImages.length} 张参考图已挂载 (${uploadMethod})，等待云端上传完成...`);
    const uploadDeadline = Date.now() + 45000;
    let idleSince = 0;
    while (Date.now() < uploadDeadline) {
      // 若底层 webRequest 已明确捕获到 429 / 403 上传被拒，立刻中止，不再空等盲点发送！
      const uploadEv = getRecentTabUploadEvent(tabId, 45000);
      if (uploadEv && (uploadEv.statusCode === 429 || uploadEv.statusCode === 403)) {
        const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
        if (debug) debug.uploadHttpEvent = uploadEv;
        emitProgress(reqId, `标签页 #${tabId} 捕获图片上传限流 HTTP ${uploadEv.statusCode}: ${summarizeProbeDebug(debug)}`);
        return {
          ok: false,
          uploadRateLimited: true,
          uploadHttpStatus: uploadEv.statusCode,
          error: `Gemini 网页版图片上传接口返回 HTTP ${uploadEv.statusCode}（账号级短时上传限流，通常 10~15 分钟自动恢复）；纯文字/续写生图不受影响，带参考图任务请改走 builtin 或 flow。`,
          debug,
        };
      }
      const st = await sendToContentWithInject(tabId, { type: "step_check_upload" });
      if (st && st.dismissed && st.dismissed.length > 0) {
        emitProgress(reqId, `已自动关闭提示弹窗: [${st.dismissed.join(", ")}]`);
      }
      for (const s of (st && st.existingSrcs) || []) {
        existingSrcSet.add(s);
      }
      const netInFlight = tracker.inFlightIds.size > 0;
      if (st && !st.isUploading && !netInFlight) {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= 2200) break;
      } else {
        idleSince = 0;
      }
      await swSleep(500);
    }
  }

  // 5. 写入提示词
  const setRes = await sendToContentWithInject(tabId, {
    type: "step_set_prompt",
    prompt: msg.prompt,
    toolActivated,
  });
  if (!setRes || !setRes.ok || !setRes.textLen) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return { ok: false, error: "写入提示词到输入框失败", debug };
  }
  await swSleep(450);

  // 6. 严控发送次数防刷屏建重复对话：先耐心等上传完，最多发 2 次（第 1 次后台点后耐心等 7 秒；仅在 7 秒后仍完全未发出时，才做第 2 次前台瞬时触活发送并再等 8 秒）
  const waitUploadReadyEnd = Date.now() + 25000;
  while (Date.now() < waitUploadReadyEnd) {
    const pre = await sendToContentWithInject(tabId, {
      type: "step_check_submitted",
      prevUserQueryCount,
      prevResponseCount,
      startedAtRootApp,
    });
    if (pre && pre.dismissed && pre.dismissed.length > 0) {
      emitProgress(reqId, `已自动关闭提示弹窗: [${pre.dismissed.join(", ")}]`);
    }
    if (pre && pre.submitted) {
      break;
    }
    if (!pre || (!pre.isUploading && pre.foundSendButton)) {
      break;
    }
    await swSleep(600);
  }

  const waitSubmitted = async (waitMs) => {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      await swSleep(500);
      const chk = await sendToContentWithInject(tabId, {
        type: "step_check_submitted",
        prevUserQueryCount,
        prevResponseCount,
        startedAtRootApp,
      });
      if (chk && chk.dismissed && chk.dismissed.length > 0) {
        emitProgress(reqId, `已自动关闭提示弹窗: [${chk.dismissed.join(", ")}]`);
      }
      if (chk && chk.submitted) {
        return true;
      }
    }
    return false;
  };

  const submitTracker = getTabSubmitTracker(tabId);
  const submitStartedBefore = submitTracker.startedCount;
  const submitCompletedBefore = submitTracker.completedCount;

  let submitted = await waitSubmitted(500);

  // 第 1 次尝试：后台直接点击发送，然后耐心等待 7 秒（避免网络慢半拍时误判而重复连点刷出多个新对话！）
  if (!submitted) {
    const sub1 = await sendToContentWithInject(tabId, {
      type: "step_try_submit",
      strategy: "click",
    });
    if (sub1 && sub1.dismissed && sub1.dismissed.length > 0) {
      emitProgress(reqId, `已自动关闭发送前提示弹窗: [${sub1.dismissed.join(", ")}]`);
    }
    submitted = await waitSubmitted(7000);
    if (submitted) {
      emitProgress(reqId, `标签页 #${tabId} 已确认消息发出 (第 1 次尝试, 策略:click)`);
    }
  }

  // 第 2 次（也是最后一次）尝试：后台标签页渲染被 Chrome 冻结时，第 1 次点击往往其实已发到服务器、只是 DOM 没刷新。
  // 持全局互斥锁切到前台，先「只激活不点击」等 2 秒复查；若确实未发出，在前台持锁完成 nudge_click + (未发则补 Enter) 双保险！
  let verifiedWithoutRetry = false;
  let activeRetryStrategy = "active_nudge_click";
  let activeFailDebug = null;
  if (!submitted) {
    emitProgress(reqId, `标签页 #${tabId} 后台首次发送 7s 未见回显，排队瞬时激活刷新复查（不重复点击）...`);
    await withBriefTabActivation(tabId, async () => {
      await swSleep(2000);
      const recheck = await sendToContentWithInject(tabId, {
        type: "step_check_submitted",
        prevUserQueryCount,
        prevResponseCount,
        startedAtRootApp,
      });
      if (recheck && recheck.submitted) {
        submitted = true;
        verifiedWithoutRetry = true;
        emitProgress(reqId, `标签页 #${tabId} 激活刷新后确认第 1 次已成功发出（未重复发送）`);
        return;
      }
      emitProgress(reqId, `标签页 #${tabId} 激活后确认确实未发出，前台补发 1 次 (nudge_click)...`);
      await sendToContentWithInject(tabId, { type: "step_try_submit", strategy: "nudge_click" });
      if (await waitSubmitted(1800)) {
        submitted = true;
        activeRetryStrategy = "active_nudge_click";
        return;
      }
      // 前台 nudge_click 后 1.8s 仍未发出，仍在持锁前台态补发 1 次 Enter 键兜底
      emitProgress(reqId, `标签页 #${tabId} 前台点击未触发提交，持锁补发 Enter 键 1 次...`);
      await sendToContentWithInject(tabId, { type: "step_try_submit", strategy: "enter" });
      if (await waitSubmitted(1800)) {
        submitted = true;
        activeRetryStrategy = "active_enter";
        return;
      }
      activeFailDebug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    });
    if (!submitted) {
      submitted = await waitSubmitted(8000);
    }
    if (submitted) {
      const label = verifiedWithoutRetry ? "click_verified_after_refresh" : activeRetryStrategy;
      emitProgress(reqId, `标签页 #${tabId} 已确认消息发出 (${verifiedWithoutRetry ? "第 1 次尝试" : "第 2 次尝试"}, 策略:${label})`);
    }
  }

  if (!submitted) {
    const debug = activeFailDebug || (await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null));
    const uploadEv = getRecentTabUploadEvent(tabId, 90000);
    if (debug && uploadEv) debug.uploadHttpEvent = uploadEv;
    if (debug) {
      debug.submitHttpEvent = {
        startedDelta: submitTracker.startedCount - submitStartedBefore,
        completedDelta: submitTracker.completedCount - submitCompletedBefore,
        statusCode: submitTracker.lastStatusCode,
        error: submitTracker.lastError,
      };
    }
    const submitStartedDelta = submitTracker.startedCount - submitStartedBefore;
    let likelyUploadRateLimited = isTabUploadBlocked(tabId);
    if (
      refImages.length > 0 &&
      debug &&
      debug.foundSendButton &&
      debug.sendButtonHitTest &&
      debug.sendButtonHitTest.hitInsideSendBtn &&
      !debug.hasOverlayBackdrop
    ) {
      consecutiveSilentRefRejects += 1;
      // 若浏览器连 StreamGenerate 请求都完全未发出 (startedDelta === 0)，说明附件在前端被静默拒收（账号短时传图频控），第 1 次即精准标记！
      if (submitStartedDelta === 0 || consecutiveSilentRefRejects >= 2) {
        likelyUploadRateLimited = true;
        uploadRateLimitSeenAt = Date.now();
      }
    }
    emitProgress(reqId, `标签页 #${tabId} 发送失败现场诊断: ${summarizeProbeDebug(debug)}`);
    return {
      ok: false,
      uploadRateLimited: likelyUploadRateLimited,
      uploadHttpStatus: uploadEv ? uploadEv.statusCode : null,
      error: likelyUploadRateLimited
        ? `提示词与参考图本地预览已填入，但 Gemini 前端静默拒收带图提交（submitStarted=${submitStartedDelta}，通常为账号短时传图频控，10~15 分钟自动恢复）。纯文字/同对话续写仍可继续用 gemini_web，带参考图任务请临时分流至 builtin 或 flow。`
        : "提示词与参考图已填入，但在后台点击与前台激活补发后仍未发出（为防重复建对话已停止重试），请查看对应标签页状态。",
      debug,
    };
  }

  if (refImages.length > 0) {
    consecutiveSilentRefRejects = 0;
  }

  // 7. Service Worker 驱动的 1 秒级生图轮询（永不被后台冻结！）
  const genDeadline = Date.now() + timeoutSeconds * 1000;
  let firstImagesSeenAt = 0;
  let lastImageCount = 0;
  let lastText = "";
  let textStableSince = 0;
  let sawGenerating = false;
  const existingSrcsArr = Array.from(existingSrcSet);

  await swSleep(1500);
  const genStartedAt = Date.now();
  let lastFlushAt = Date.now();
  let flushCount = 0;

  while (Date.now() < genDeadline) {
    const poll = await sendToContentWithInject(tabId, {
      type: "step_poll_generation",
      prevResponseCount,
      existingSrcs: existingSrcsArr,
    });

    if (poll && poll.dismissed && poll.dismissed.length > 0) {
      emitProgress(reqId, `生图期间已自动关闭提示弹窗: [${poll.dismissed.join(", ")}]`);
    }

    const generating = Boolean(poll && poll.generating);
    if (generating) sawGenerating = true;

    const imgCount = (poll && poll.imageCount) || 0;
    const replyText = (poll && poll.replyText) || "";

    if (imgCount > 0) {
      if (imgCount !== lastImageCount) {
        lastImageCount = imgCount;
        firstImagesSeenAt = Date.now();
      }
      const stableMs = Date.now() - firstImagesSeenAt;
      if ((!generating && stableMs >= 1200) || stableMs >= 4000) {
        const extracted = await sendToContentWithInject(tabId, {
          type: "step_extract_images",
          prevResponseCount,
          existingSrcs: existingSrcsArr,
        });
        if (extracted && extracted.ok && extracted.images && extracted.images.length > 0) {
          return {
            ok: true,
            images: extracted.images,
            responseText: extracted.responseText || replyText,
            toolActivated,
            uploadMethod,
          };
        }
      }
    } else if (replyText && !generating) {
      if (replyText !== lastText) {
        lastText = replyText;
        textStableSince = Date.now();
      } else if (Date.now() - textStableSince >= (sawGenerating ? 4500 : 7500)) {
        return {
          ok: false,
          error: "Gemini 未生成图片，仅返回了文字回复（可能触发内容审核、冷却上限或未识别为生图请求）。",
          responseText: replyText,
          debug: { toolActivated, uploadMethod, prevResponseCount },
        };
      }
    }

    // 后台标签页渲染被 Chrome 冻结时生成完的图不会出现在 DOM 里：超过 30s 仍未见图，则每 25s 瞬时激活 1.5s 刷新一次（最多 5 次）
    if (
      imgCount === 0 &&
      Date.now() - genStartedAt > 30000 &&
      Date.now() - lastFlushAt > 25000 &&
      flushCount < 5
    ) {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && !t.active) {
          flushCount += 1;
          emitProgress(reqId, `标签页 #${tabId} 后台暂未见图，瞬时激活刷新页面 (第 ${flushCount} 次)...`);
          await withBriefTabActivation(tabId, async () => {
            await swSleep(1500);
          });
        }
      } catch (_) {}
      lastFlushAt = Date.now();
    }

    await swSleep(1000);
  }

  const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
  return {
    ok: false,
    error: `等待 Gemini 生图超时（${timeoutSeconds}s），页面未捕获到新生成的有效图片。`,
    responseText: lastText,
    debug,
  };
}

async function handleGenerateImage(msg) {
  const reqId = msg.requestId;
  const sessionId = msg.sessionId || null;
  const keepTab = Boolean(msg.keepTab);
  const startedAt = Date.now();

  activeTaskCount += 1;
  refreshBadge();
  pushLog(`收到生图任务 [${sessionId || "独立新页"}]: "${String(msg.prompt || "").slice(0, 42)}..."`);

  let tab = null;
  let isEphemeral = false;
  let tabClosed = false;

  try {
    const refCount = Array.isArray(msg.referenceImages) ? msg.referenceImages.length : 0;
    let forceNewChat = Boolean(msg.newChat);
    // 若该会话累计上传参考图已达安全上限且本次仍需传参考图，提前无感轮换到全新对话，防止撞上单会话附件上限
    if (!forceNewChat && sessionId && refCount > 0 && sessionMap.has(sessionId)) {
      const existingRec = sessionMap.get(sessionId);
      if (existingRec && (Number(existingRec.uploadedRefCount) || 0) >= MAX_REFS_PER_CONVERSATION) {
        pushLog(
          `会话 [${sessionId}] 累计已传 ${existingRec.uploadedRefCount} 张参考图，达到单对话安全上限(${MAX_REFS_PER_CONVERSATION})，自动轮换至新对话`
        );
        emitProgress(
          reqId,
          `会话 [${sessionId}] 已达单对话参考图上限(${MAX_REFS_PER_CONVERSATION})，自动切到全新对话...`
        );
        forceNewChat = true;
      }
    }

    let acquired = await acquireIsolatedTaskTab(sessionId, forceNewChat);
    tab = acquired.tab;
    isEphemeral = acquired.isEphemeral;
    if (tab && typeof tab.id === "number") {
      busyTabIds.add(tab.id);
    }

    emitProgress(
      reqId,
      `已分配独立标签页 #${tab.id} (${sessionId ? `会话:${sessionId}` : "临时新对话"})`
    );

    let domResp = await orchestrateGenerationInTab(tab.id, reqId, msg);

    // 仅当老会话确实已累计传过 >=4 张图且当前未处于全账号上传限流期时，才自动切换新对话重试（避免限流期间误毁老会话 URL！）
    const prevUploadedCount =
      sessionId && sessionMap.has(sessionId) ? Number(sessionMap.get(sessionId).uploadedRefCount) || 0 : 0;
    if (
      domResp &&
      !domResp.ok &&
      domResp.uploadLimitSuspected &&
      !domResp.uploadRateLimited &&
      prevUploadedCount >= 4 &&
      sessionId &&
      !forceNewChat
    ) {
      emitProgress(
        reqId,
        `标签页 #${tab.id} 历史对话已传 ${prevUploadedCount} 张图后挂载受阻，自动切换全新对话重试 1 次...`
      );
      if (tab && typeof tab.id === "number") {
        busyTabIds.delete(tab.id);
      }
      acquired = await acquireIsolatedTaskTab(sessionId, true);
      tab = acquired.tab;
      isEphemeral = acquired.isEphemeral;
      if (tab && typeof tab.id === "number") {
        busyTabIds.add(tab.id);
      }
      domResp = await orchestrateGenerationInTab(tab.id, reqId, msg);
    }

    if (!domResp || !domResp.ok) {
      const errMsg = (domResp && domResp.error) || "页面脚本未返回有效结果";
      pushLog(`标签页 #${tab.id} 生图失败: ${errMsg}`);
      // 若本次失败停留在全新的空 /app 首页（从未成功发起过对话），自动关闭该空页防止 Chrome 堆满遗留空标签！
      let autoClosedEmptyTab = false;
      if (tab && typeof tab.id === "number") {
        try {
          const curTab = await chrome.tabs.get(tab.id);
          const curUrl = (curTab && curTab.url) || "";
          if (!isConversationChatUrl(curUrl)) {
            await chrome.tabs.remove(tab.id);
            autoClosedEmptyTab = true;
            if (sessionId && sessionMap.has(sessionId)) {
              const rec = sessionMap.get(sessionId);
              if (rec.tabId === tab.id) {
                rec.tabId = null;
                sessionMap.set(sessionId, rec);
                await persistSessionTabs();
              }
            }
            pushLog(`已自动清理发送失败的空 /app 废标签页 #${tab.id}`);
          }
        } catch (_) {}
      }
      safeSend({
        type: "result",
        requestId: reqId,
        ok: false,
        error: errMsg,
        tabId: tab.id,
        tabClosed: autoClosedEmptyTab,
        uploadRateLimited: Boolean(domResp && domResp.uploadRateLimited),
        uploadHttpStatus: domResp ? domResp.uploadHttpStatus || null : null,
        responseText: domResp ? domResp.responseText : "",
        debug: domResp ? domResp.debug : null,
      });
      return;
    }

    // 累加本会话已成功上传的参考图计数
    if (sessionId && refCount > 0 && sessionMap.has(sessionId)) {
      const rec = sessionMap.get(sessionId);
      rec.uploadedRefCount = (Number(rec.uploadedRefCount) || 0) + refCount;
      sessionMap.set(sessionId, rec);
      await persistSessionTabs();
    }

    const rawImages = domResp.images || [];
    emitProgress(reqId, `标签页 #${tab.id} 已捕获 ${rawImages.length} 张图，正在下载原图...`);

    const downloaded = [];
    const errors = [];
    for (const imgItem of rawImages) {
      try {
        const fileData = await downloadBestResolutionImage(imgItem);
        downloaded.push(fileData);
      } catch (err) {
        errors.push(`${imgItem.url}: ${err.message}`);
      }
    }

    if (downloaded.length === 0) {
      throw new Error(`原图拉取全部失败: ${errors.join("; ")}`);
    }

    if (isEphemeral && !keepTab && tab && typeof tab.id === "number") {
      try {
        await chrome.tabs.remove(tab.id);
        tabClosed = true;
      } catch (_) {}
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(
      `完成！下载 ${downloaded.length} 张图（耗时 ${elapsedSeconds}s，标签页 #${tab.id}${tabClosed ? " 已自动关闭" : " 已保留"}）`
    );

    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      tabClosed,
      uploadMethod: domResp.uploadMethod || "none",
      images: downloaded,
      responseText: domResp.responseText || "",
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`任务异常: ${err.message}`);
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      tabId: tab ? tab.id : null,
      error: err.message || String(err),
    });
  } finally {
    if (tab && typeof tab.id === "number") {
      busyTabIds.delete(tab.id);
      if (sessionId && sessionMap.has(sessionId)) {
        const rec = sessionMap.get(sessionId);
        rec.lastUsedAt = Date.now();
        sessionMap.set(sessionId, rec);
      }
    }
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  uploadTrackerByTab.delete(closedTabId);
  submitTrackerByTab.delete(closedTabId);
  busyTabIds.delete(closedTabId);
  let changed = false;
  for (const [sid, rec] of sessionMap.entries()) {
    if (rec.tabId === closedTabId) {
      // 仅置空 tabId，保留已持久化的 conversationUrl 以便下次无缝恢复原对话不新建！
      rec.tabId = null;
      sessionMap.set(sid, rec);
      changed = true;
    }
  }
  if (changed) {
    await persistSessionTabs();
    const tabs = await listGeminiTabs();
    safeSend({
      type: "tabs_update",
      geminiTabs: tabs,
      managedSessions: getManagedSessionsList(),
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === "keepalive") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    }
    sendResponse({ ok: true });
    return;
  }

  if (message.type === "popup_get_state") {
    listGeminiTabs().then((tabs) => {
      sendResponse({
        version: EXT_VERSION,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        activeTaskCount,
        port: currentPort,
        geminiTabs: tabs,
        managedSessions: getManagedSessionsList(),
        logs: lastLogs,
      });
    });
    return true;
  }

  if (message.type === "popup_reconnect") {
    const newPort = Number(message.port);
    const savePromise =
      Number.isInteger(newPort) && newPort > 0 && newPort < 65536
        ? chrome.storage.local.set({ bridgePort: newPort })
        : Promise.resolve();
    savePromise.then(async () => {
      reconnectDelayMs = 2000;
      await connectWebSocket(true);
      sendResponse({ ok: true, port: currentPort });
    });
    return true;
  }

  if (message.type === "popup_probe") {
    findProbeTab(null)
      .then((tab) => sendToContentWithInject(tab.id, { type: "probe_dom" }))
      .then((probe) => sendResponse({ ok: true, probe }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    } else {
      safeSend({ type: "ping", ts: Date.now() });
    }
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, true);
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const curUrl = changeInfo.url || (tab && tab.url) || "";
  if (isConversationChatUrl(curUrl)) {
    for (const [sid, rec] of sessionMap.entries()) {
      if (rec.tabId === tabId && rec.conversationUrl !== curUrl) {
        rec.conversationUrl = curUrl;
        sessionMap.set(sid, rec);
        await persistSessionTabs();
        pushLog(`已持久化绑定会话 [${sid}] 永久对话地址: ${curUrl}`);
      }
    }
  }
  if (changeInfo.status === "complete" && tab.url && tab.url.startsWith("https://gemini.google.com/")) {
    const tabs = await listGeminiTabs();
    safeSend({
      type: "tabs_update",
      geminiTabs: tabs,
      managedSessions: getManagedSessionsList(),
    });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  pushLog(`扩展 v${EXT_VERSION} 已安装/更新，启动连接...`);
  restoreSessionTabs().then(() => connectWebSocket(false));
});

chrome.runtime.onStartup.addListener(() => {
  restoreSessionTabs().then(() => connectWebSocket(false));
});

restoreSessionTabs().then(() => {
  connectWebSocket();
  setTimeout(() => void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false), 3000);
});
