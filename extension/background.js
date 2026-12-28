const DEFAULT_SERVER_URL = "http://127.0.0.1:18765";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const WORKER_ID = "chrome-mv3-worker";
const KEEPALIVE_ALARM = "gemini-bridge-keepalive";

let pollLoopRunning = false;
let currentJob = null;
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
    workerTabId: null
  });
  return {
    serverUrl: (data.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, ""),
    token: (data.token || "").trim(),
    paused: Boolean(data.paused),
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

async function executeJob(cfg, job) {
  currentJob = job;
  currentProgress = "preparing_worker_tab";
  currentConversationUrl = job.conversation_url || "";
  connectionState = "busy";
  lastError = "";

  const targetUrl = job.conversation_url || GEMINI_APP_URL;
  let tabId = null;
  let hbTimer = null;

  try {
    // Immediate heartbeat to transition claimed -> running
    await apiRequest(cfg, `/api/worker/jobs/${encodeURIComponent(job.job_id)}/heartbeat`, {
      method: "POST",
      body: {
        worker_id: WORKER_ID,
        progress: "opening_gemini_tab",
        conversation_url: targetUrl
      }
    });

    tabId = await ensureWorkerTab(targetUrl, false);
    await sleep(600);
    await injectContentScripts(tabId);

    // Download local attachments from bridge server BEFORE invoking content script.
    // Fail fast if any attachment cannot be fetched (never silently omit reference images).
    let attachmentPayloads = [];
    if (Array.isArray(job.attachments) && job.attachments.length > 0) {
      currentProgress = `loading_${job.attachments.length}_attachments`;
      attachmentPayloads = await fetchJobAttachments(cfg, job);
    }

    // Periodic heartbeat + cancellation check from bridge server
    hbTimer = setInterval(async () => {
      try {
        const hb = await apiRequest(
          cfg,
          `/api/worker/jobs/${encodeURIComponent(job.job_id)}/heartbeat`,
          {
            method: "POST",
            body: {
              worker_id: WORKER_ID,
              progress: currentProgress || "running",
              conversation_url: currentConversationUrl || undefined
            }
          }
        );
        if (hb.ok && hb.json && hb.json.should_cancel && tabId != null) {
          chrome.tabs.sendMessage(tabId, { type: "STOP_GENERATION" }).catch(() => {});
        }
      } catch (_) {}
    }, 8000);

    const jobForContent = Object.assign({}, job, { attachment_payloads: attachmentPayloads });
    const res = await chrome.tabs.sendMessage(tabId, { type: "RUN_JOB", job: jobForContent });
    const warnings = Array.isArray(res && res.warnings) ? [...res.warnings] : [];
    const images = Array.isArray(res && res.inline_images) ? [...res.inline_images] : [];

    if (res && Array.isArray(res.image_urls) && res.image_urls.length > 0) {
      currentProgress = `downloading_${res.image_urls.length}_images`;
      for (const imgUrl of res.image_urls) {
        const payload = await fetchImageAsPayload(imgUrl, warnings);
        if (payload) images.push(payload);
      }
    }

    const finalStatus = (res && res.status) || "failed";
    if (finalStatus === "blocked_user_action") {
      connectionState = "blocked";
      lastError = (res && res.error) || "User action required in Chrome.";
    }

    await apiRequest(cfg, `/api/worker/jobs/${encodeURIComponent(job.job_id)}/complete`, {
      method: "POST",
      body: {
        status: finalStatus,
        result_markdown: (res && res.result_markdown) || "",
        images,
        conversation_url: (res && res.conversation_url) || currentConversationUrl || null,
        actual_model_tier: (res && res.actual_model_tier) || null,
        warnings,
        error: (res && res.error) || null,
        diagnostics: (res && res.diagnostics) || null
      }
    });

    lastJobSummary = {
      job_id: job.job_id,
      mode: job.mode,
      status: finalStatus,
      chars: ((res && res.result_markdown) || "").length,
      images: images.length,
      finished_at: new Date().toISOString()
    };
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    lastError = msg;
    try {
      await apiRequest(cfg, `/api/worker/jobs/${encodeURIComponent(job.job_id)}/complete`, {
        method: "POST",
        body: {
          status: "failed",
          error: `Extension worker error: ${msg}`,
          conversation_url: currentConversationUrl || null
        }
      });
    } catch (_) {}
    lastJobSummary = {
      job_id: job.job_id,
      mode: job.mode,
      status: "failed",
      error: msg,
      finished_at: new Date().toISOString()
    };
  } finally {
    if (hbTimer) clearInterval(hbTimer);
    currentJob = null;
    currentProgress = "";
    if (connectionState === "busy") {
      connectionState = "idle";
    }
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
        connectionState = "paused";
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
        connectionState,
        lastError,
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
      await chrome.storage.local.set({ paused: nextPaused });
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
    ensureWorkerTab(GEMINI_APP_URL, true)
      .then((tabId) => sendResponse({ ok: true, tabId }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});

ensureAlarm();
startPollLoop();
