const DEFAULT_SERVER_URL = "http://127.0.0.1:18765";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const WORKER_ID = "chrome-mv3-worker";
const KEEPALIVE_ALARM = "gemini-bridge-keepalive";

let pollLoopRunning = false;
let currentJob = null;
let checkCurrentJob = null;
let currentProgress = "";
let currentConversationUrl = "";
let connectionState = "disconnected"; // disconnected | idle | busy | paused | blocked | auth_error
let lastError = "";
let lastJobSummary = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getConfig() {
  const data = await chrome.storage.local.get({
    serverUrl: DEFAULT_SERVER_URL,
    token: "",
    paused: false,
    blockedReason: "",
    workerTabId: null
  });
  return {
    serverUrl: (data.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, ""),
    token: (data.token || "").trim(),
    paused: Boolean(data.paused),
    blockedReason: data.blockedReason || "",
    workerTabId: data.workerTabId
  };
}

async function setWorkerTabId(tabId) {
  await chrome.storage.local.set({ workerTabId: tabId });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchImageAsPayload(url, warnings) {
  try {
    if (url.startsWith("data:image/")) {
      const m = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (m) {
        return { mime_type: m[1], data_base64: m[2], source_url: "data-uri" };
      }
    }
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) {
      warnings.push(`Failed to fetch generated image (${resp.status}): ${url.slice(0, 80)}`);
      return null;
    }
    const mime = (resp.headers.get("content-type") || "image/png").split(";")[0].trim();
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/i.test(mime)) {
      warnings.push("Generated image download returned an unsupported content type.");
      return null;
    }
    const buf = await resp.arrayBuffer();
    if (!buf.byteLength) return null;
    return {
      mime_type: mime.startsWith("image/") ? mime : "image/png",
      data_base64: arrayBufferToBase64(buf),
      source_url: url
    };
  } catch (err) {
    warnings.push(
      `Error fetching generated image (${url.slice(0, 80)}): ${String(err && err.message ? err.message : err)}`
    );
    return null;
  }
}

async function apiRequest(cfg, path, options = {}) {
  const headers = Object.assign(
    { Accept: "application/json" },
    options.headers || {}
  );
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  const resp = await fetch(`${cfg.serverUrl}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const text = await resp.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch (_) {
    json = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, json };
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve(); // proceed and let content script waitForPageReady verify
      }
    }, timeoutMs);

    function onUpdated(updatedId, info) {
      if (updatedId === tabId && info.status === "complete") {
        if (!done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.status === "complete" && !done) {
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }).catch((err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        reject(err);
      }
    });
  });
}

async function ensureWorkerTab(targetUrl, activate = false) {
  const cfg = await getConfig();
  let tab = null;
  if (cfg.workerTabId != null) {
    try {
      tab = await chrome.tabs.get(cfg.workerTabId);
    } catch (_) {
      tab = null;
    }
  }

  if (!tab) {
    tab = await chrome.tabs.create({ url: targetUrl, active: activate });
    await setWorkerTabId(tab.id);
    await waitForTabComplete(tab.id);
    return tab.id;
  }

  // Always navigate explicitly to targetUrl so new_chat starts fresh and conversation_url loads cleanly
  await chrome.tabs.update(tab.id, { url: targetUrl, active: activate });
  await sleep(300);
  await waitForTabComplete(tab.id);
  return tab.id;
}

async function injectContentScripts(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["selectors.js", "content.js"]
  });
}

async function fetchJobAttachments(cfg, job) {
  const list = Array.isArray(job && job.attachments) ? job.attachments : [];
  if (!list.length) return [];
  const payloads = [];
  for (const att of list) {
    const dlPath =
      att.download_url ||
      `/api/worker/jobs/${encodeURIComponent(job.job_id)}/attachments/${encodeURIComponent(att.filename)}`;
    const headers = {};
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const resp = await fetch(`${cfg.serverUrl}${dlPath}`, { method: "GET", headers });
    if (!resp.ok) {
      throw new Error(`Failed to download attachment '${att.filename}' from local bridge (HTTP ${resp.status})`);
    }
    const buf = await resp.arrayBuffer();
    if (!buf.byteLength) {
      throw new Error(`Attachment '${att.filename}' downloaded empty from local bridge`);
    }
    payloads.push({
      filename: att.original_name || att.filename,
      mime_type: att.mime_type || "image/png",
      bytes: buf.byteLength,
      data_base64: arrayBufferToBase64(buf)
    });
  }
  return payloads;
}

async function openWorkerTab() {
  const cfg = await getConfig();
  if (cfg.workerTabId != null) {
    const tab = await chrome.tabs.get(cfg.workerTabId).catch(() => null);
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return tab.id;
    }
  }
  if (currentJob) throw new Error("Worker tab is still opening.");
  return ensureWorkerTab(GEMINI_APP_URL, true);
}

async function postCompletion(cfg, path, payload) {
  // A request can fail after the server commits it. Retry the same data only.
  let body = payload;
  let staged = false;
  for (let attempt = 0; ; attempt++) {
    try {
      // An HTTP server can close a large request before Chrome receives the 413.
      const oversize = !staged && body.images.reduce((n, img) => n + img.data_base64.length, 0) > 44 * 1024 * 1024;
      const reply = oversize ? { status: 413 } :
        await apiRequest(cfg, path + "/complete", { method: "POST", body });
      if (reply.status === 413 && body.images.length && !staged) {
        const images = [];
        const size = 4 * 1024 * 1024; // base64 boundaries, 3 MiB decoded
        for (const [index, image] of body.images.entries()) {
          const { data_base64, ...meta } = image;
          let offset = 0;
          for (let i = 0; i < data_base64.length; i += size) {
            const part = await apiRequest(cfg, path + "/image-part", {
              method: "POST",
              body: { index, offset, data_base64: data_base64.slice(i, i + size) }
            });
            if (!part.ok || !(part.json.offset > offset)) {
              throw new Error("Image transfer failed (HTTP " + part.status + ")");
            }
            offset = part.json.offset;
          }
          images.push({ ...meta, staged_bytes: offset });
        }
        body = { ...body, images };
        staged = true;
        attempt = -1;
        continue;
      }
      if (!reply.ok || !reply.json.status || reply.json.job_id !== currentJob.job_id) {
        throw new Error("Completion not acknowledged (HTTP " + reply.status + ")");
      }
      return reply.json;
    } catch (err) {
      if (attempt >= 1) throw err;
      await sleep(500);
    }
  }
}

async function blockPolling(reason) {
  connectionState = "blocked";
  lastError = reason;
  await chrome.storage.local.set({ paused: true, blockedReason: reason });
}

async function executeJob(cfg, job) {
  currentJob = job;
  currentProgress = "opening_gemini_tab";
  currentConversationUrl = job.conversation_url || "";
  connectionState = "busy";
  lastError = "";
  const path = "/api/worker/jobs/" + encodeURIComponent(job.job_id);
  let tabId = null;
  let stopped = false;
  let timer = null;

  async function check() {
    if (stopped || currentJob !== job) return false;
    const hb = await apiRequest(cfg, path + "/heartbeat", {
      method: "POST",
      body: { worker_id: WORKER_ID, progress: currentProgress,
        conversation_url: currentConversationUrl || undefined }
    });
    if (!hb.ok) throw new Error("Heartbeat failed (HTTP " + hb.status + ")");
    if (hb.json.should_cancel || hb.json.status !== "running") {
      stopped = true;
      if (tabId != null && currentJob === job) {
        chrome.tabs.sendMessage(tabId, { type: "STOP_GENERATION", jobId: job.job_id }).catch(() => {});
      }
    }
    return !stopped && currentJob === job;
  }
  checkCurrentJob = check;
  let payload;
  try {
    try {
      if (!await check()) return;
      timer = setInterval(() => check().catch(() => {}), 3000);
      tabId = await ensureWorkerTab(job.conversation_url || GEMINI_APP_URL, false);
      await sleep(600);
      if (!await check()) return;
      await injectContentScripts(tabId);
      const attachments = await fetchJobAttachments(cfg, job);
      if (!await check()) return;
      const res = await chrome.tabs.sendMessage(tabId, {
        type: "RUN_JOB", job: { ...job, attachment_payloads: attachments }
      });
      if (!res || !res.status) throw new Error("Missing content script response");
      if (res.status === "blocked_user_action") {
        await blockPolling(res.error || "User action required in Chrome.");
      }
      const warnings = [...(res.warnings || [])];
      const images = [...(res.inline_images || [])];
      for (const url of res.image_urls || []) {
        if (stopped) return;
        currentProgress = "downloading_images";
        const image = await fetchImageAsPayload(url, warnings);
        if (image) images.push(image);
      }
      const markdown = res.result_markdown || "";
      const valid = job.mode === "image" ? images.length > 0 :
        Boolean(markdown.trim()) || (job.mode === "fetch" && images.length > 0);
      const empty = res.status === "succeeded" && !valid;
      payload = {
        status: empty ? "failed" : res.status,
        result_markdown: markdown, images, warnings,
        conversation_url: res.conversation_url || currentConversationUrl || null,
        actual_model_tier: res.actual_model_tier || null,
        error: empty ? "No usable result for mode " + job.mode : res.error || null,
        diagnostics: res.diagnostics || null
      };
    } catch (err) {
      payload = { status: "failed", error: "Extension worker error: " + err.message,
        images: [], conversation_url: currentConversationUrl || null };
    }
    const saved = await postCompletion(cfg, path, payload);
    lastJobSummary = {
      job_id: job.job_id, mode: job.mode, status: saved.status,
      chars: saved.result_chars || 0, images: (saved.images || []).length,
      error: saved.error || saved.export_error, finished_at: new Date().toISOString()
    };
  } catch (err) {
    // Do not navigate away from the only remaining copy of an unacknowledged answer.
    await blockPolling("任务 " + job.job_id + " 未确认保存，请先检查工作页和任务状态。 " + err.message);
  } finally {
    if (timer) clearInterval(timer);
    checkCurrentJob = null;
    currentJob = null;
    currentProgress = "";
    if (connectionState === "busy") connectionState = "idle";
  }
}

async function startPollLoop() {
  if (pollLoopRunning) return;
  pollLoopRunning = true;
  let backoffMs = 2000;

  try {
    while (true) {
      const cfg = await getConfig();
      if (cfg.paused) {
        connectionState = cfg.blockedReason ? "blocked" : "paused";
        lastError = cfg.blockedReason;
        await sleep(3000);
        continue;
      }
      if (!cfg.token) {
        connectionState = "auth_error";
        lastError = "Bearer token not configured. Open Popup and paste token from .bridge_token.";
        await sleep(4000);
        continue;
      }

      try {
        const res = await apiRequest(
          cfg,
          `/api/worker/next?wait=20&worker_id=${encodeURIComponent(WORKER_ID)}`
        );
        if (res.status === 401 || res.status === 403) {
          connectionState = "auth_error";
          lastError = `Authentication failed (HTTP ${res.status}). Check token in Popup.`;
          await sleep(5000);
          continue;
        }
        if (!res.ok) {
          connectionState = "disconnected";
          lastError = `Bridge server error (HTTP ${res.status}).`;
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 20000);
          continue;
        }

        const latest = await getConfig();
        if (latest.paused || latest.token !== cfg.token || latest.serverUrl !== cfg.serverUrl) {
          if (res.json.job) {
            await apiRequest(cfg, "/api/worker/jobs/" + encodeURIComponent(res.json.job.job_id) + "/requeue",
              { method: "POST", body: {} });
          }
          continue;
        }
        backoffMs = 2000;
        lastError = "";
        if (connectionState !== "blocked") {
          connectionState = "idle";
        }

        const job = res.json && res.json.job;
        if (job && job.job_id) {
          await executeJob(cfg, job);
        }
      } catch (err) {
        connectionState = "disconnected";
        lastError = `Cannot reach ${cfg.serverUrl} (is bridge_server.py running?)`;
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 20000);
      }
    }
  } finally {
    pollLoopRunning = false;
  }
}

function ensureAlarm() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  startPollLoop();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  startPollLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    startPollLoop();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "CHECK_JOB") {
    if (!checkCurrentJob || currentJob?.job_id !== msg.jobId) {
      sendResponse({ allowed: false });
      return false;
    }
    checkCurrentJob().then(allowed => sendResponse({ allowed }))
      .catch(err => sendResponse({ allowed: false, error: err.message }));
    return true;
  }

  if (msg.type === "JOB_PROGRESS") {
    if (currentJob && msg.jobId === currentJob.job_id) {
      currentProgress = msg.progress || currentProgress;
      if (msg.conversationUrl) currentConversationUrl = msg.conversationUrl;
    }
    return false;
  }

  if (msg.type === "GET_STATE") {
    getConfig().then((cfg) => {
      sendResponse({
        serverUrl: cfg.serverUrl,
        hasToken: Boolean(cfg.token),
        paused: cfg.paused,
        connectionState: cfg.blockedReason ? "blocked" : cfg.paused ? "paused" : connectionState,
        lastError: cfg.blockedReason || lastError,
        currentJob: currentJob
          ? { job_id: currentJob.job_id, mode: currentJob.mode, progress: currentProgress }
          : null,
        lastJobSummary
      });
    });
    return true;
  }

  if (msg.type === "SAVE_CONFIG") {
    chrome.storage.local
      .set({
        serverUrl: (msg.serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, ""),
        token: (msg.token || "").trim()
      })
      .then(() => {
        connectionState = "idle";
        lastError = "";
        startPollLoop();
        sendResponse({ ok: true });
      });
    return true;
  }

  if (msg.type === "TOGGLE_PAUSE") {
    getConfig().then(async (cfg) => {
      const nextPaused = !cfg.paused;
      await chrome.storage.local.set({ paused: nextPaused, blockedReason: "" });
      lastError = "";
      connectionState = nextPaused ? "paused" : "idle";
      if (!nextPaused) startPollLoop();
      sendResponse({ ok: true, paused: nextPaused });
    });
    return true;
  }

  if (msg.type === "TEST_CONNECTION") {
    getConfig().then(async (cfg) => {
      try {
        const health = await apiRequest(cfg, "/api/health");
        if (!health.ok) {
          sendResponse({ ok: false, error: `Health check failed (HTTP ${health.status})` });
          return;
        }
        const authCheck = await apiRequest(cfg, "/api/jobs?limit=1");
        if (!authCheck.ok) {
          sendResponse({
            ok: false,
            error: `Server reachable, but token check failed (HTTP ${authCheck.status}).`
          });
          return;
        }
        sendResponse({ ok: true, health: health.json });
      } catch (err) {
        sendResponse({ ok: false, error: `Cannot connect to ${cfg.serverUrl}` });
      }
    });
    return true;
  }

  if (msg.type === "OPEN_WORKER_TAB") {
    openWorkerTab()
      .then((tabId) => sendResponse({ ok: true, tabId }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});

ensureAlarm();
startPollLoop();
