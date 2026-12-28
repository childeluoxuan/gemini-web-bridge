const stateLabels = {
  idle: "已连接 · 空闲",
  busy: "执行任务中",
  paused: "已暂停",
  blocked: "需人工处理",
  auth_error: "Token 未配置/错误",
  disconnected: "未连接服务"
};

const badgeEl = document.getElementById("stateBadge");
const serverUrlEl = document.getElementById("serverUrl");
const tokenEl = document.getElementById("token");
const infoEl = document.getElementById("infoText");
const pauseBtn = document.getElementById("pauseBtn");

async function refreshState() {
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (!state) return;

  if (!serverUrlEl.value) {
    serverUrlEl.value = state.serverUrl || "http://127.0.0.1:18765";
  }
  badgeEl.textContent = stateLabels[state.connectionState] || state.connectionState;
  badgeEl.className = `badge ${state.connectionState}`;
  pauseBtn.textContent = state.paused ? "恢复接单" : "暂停接单";

  if (state.currentJob) {
    infoEl.className = "status-text";
    infoEl.textContent = `当前任务: ${state.currentJob.job_id} (${state.currentJob.mode}) · ${state.currentJob.progress}`;
  } else if (state.lastError) {
    infoEl.className = "status-text error";
    infoEl.textContent = state.lastError;
  } else if (state.lastJobSummary) {
    const s = state.lastJobSummary;
    infoEl.className = s.error || s.status !== "succeeded" ? "status-text error" : "status-text ok";
    infoEl.textContent = `最近完成: ${s.job_id} [${s.status}] (${s.chars || 0} 字, ${s.images || 0} 图)` +
      (s.error ? " · " + s.error : "");
  } else {
    infoEl.className = "status-text";
    infoEl.textContent = state.hasToken
      ? "等待本地桥接服务派发任务..."
      : "请先运行 start_bridge.ps1 并粘贴 Token。";
  }
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  const payload = {
    type: "SAVE_CONFIG",
    serverUrl: serverUrlEl.value.trim(),
    token: tokenEl.value.trim()
  };
  await chrome.runtime.sendMessage(payload);
  infoEl.className = "status-text ok";
  infoEl.textContent = "配置已保存，正在重连...";
  setTimeout(refreshState, 400);
});

document.getElementById("testBtn").addEventListener("click", async () => {
  infoEl.className = "status-text";
  infoEl.textContent = "正在测试连接与鉴权...";
  const res = await chrome.runtime.sendMessage({ type: "TEST_CONNECTION" });
  if (res && res.ok) {
    infoEl.className = "status-text ok";
    infoEl.textContent = `连接成功！队列待处理: ${res.health.queue_len}，扩展状态: ${res.health.worker_status}`;
  } else {
    infoEl.className = "status-text error";
    infoEl.textContent = (res && res.error) || "连接失败";
  }
});

pauseBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "TOGGLE_PAUSE" });
  await refreshState();
});

document.getElementById("openTabBtn").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "OPEN_WORKER_TAB" });
});

chrome.storage.local.get({ token: "", serverUrl: "http://127.0.0.1:18765" }).then((cfg) => {
  serverUrlEl.value = cfg.serverUrl;
  tokenEl.value = cfg.token;
  refreshState();
});
