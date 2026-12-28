// Execute the unmodified MV3 scripts in separate contexts, with a deterministic clock.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(context, ...scripts) {
  vm.createContext(context);
  for (const script of scripts) {
    const filename = path.resolve(__dirname, "../extension", script + ".js");
    vm.runInContext(fs.readFileSync(filename, "utf8"), context, { filename });
  }
}

async function page(options = {}) {
  let now = 100;
  let listener;
  let sends = 0;
  let checks = 0;
  const uploaded = [];
  const attempts = [];
  const previews = [];
  const thumbs = [];
  const chipButtons = [];
  const spinners = [];
  const box = {
    getBoundingClientRect: () => ({ width: 300, height: 300 }),
    getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [],
    closest: () => null
  };
  function response(text, urls) {
    const images = urls.map(src => ({ ...box, naturalWidth: 500, naturalHeight: 500, src }));
    return { ...box, innerText: text, nodeType: 1, tagName: "model-response",
      childNodes: [{ nodeType: 3, nodeValue: text }],
      querySelectorAll: sel => sel === "img" ? images : [] };
  }
  const turns = options.history ? [response("old answer", ["old.png"])] : [];
  const button = { ...box, click() {
    sends++;
    if (options.rerender) {
      turns.splice(0, turns.length, response("older", []), response("old answer", ["old.png"]));
      return;
    }
    if (!options.noResponse) turns.push(response("new answer", options.images || []));
  }};
  const composer = { ...box, tagName: "textarea", focus() {}, dispatchEvent(event) {
    if (event.type === "input" && options.stop) {
      listener({ type: "STOP_GENERATION", jobId: options.stop }, null, () => {});
    }
    if (!["paste", "drop"].includes(event.type)) return;
    for (const file of (event.clipboardData || event.dataTransfer).files) {
      attempts.push(file.name);
      if (file.name === options.reject || (options.retry === file.name && event.type === "paste")) continue;
      uploaded.push(file.name);
      if (options.chipMode) {
        // Simulate Gemini 2026 UI: chips sit inside <side-navigation-v2> -> <bard-sidenav-content>
        // (must NOT be excluded!), while .png is renamed to .jpg + edit/close buttons.
        const inMainShell = sel =>
          sel.split(",").map(s => s.trim()).some(s =>
            s === "side-navigation-v2" || s === "bard-sidenav-container" || s === "bard-sidenav-content"
          ) ? { tagName: "SIDE-NAVIGATION-V2" } : null;
        const chipName = file.name.replace(/\.png$/i, ".jpg");
        chipButtons.push({ ...box, innerText: chipName, closest: inMainShell });
        chipButtons.push({ ...box, innerText: "edit", closest: inMainShell });
        chipButtons.push({ ...box, innerText: "close", closest: inMainShell });
        if (options.uploadSpinnerTicks) {
          spinners.push({ ...box, ticksLeft: options.uploadSpinnerTicks, closest: inMainShell });
        }
        continue;
      }
      const card = { ...box };
      previews.push(card);
      thumbs.push({ ...box, parentElement: card });
      if (options.duplicate) previews.push({ ...box });
    }
  }};
  const doc = { body: { ...box }, execCommand() {}, querySelector: () => null,
    querySelectorAll(sel) {
      switch (sel) {
        case 'textarea[aria-label*="Gemini"]': return [composer];
        case 'button.send-button:not([disabled])': return [button];
        case "model-response": return turns;
        case "img": return turns.flatMap(t => t.querySelectorAll("img"));
        case "uploader-file-preview": return previews;
        case 'input-area-v2 img[src^="blob:"]': return thumbs;
        case 'button, [role="button"]': return [
          ...(options.sidenavChip ? [{
            ...box,
            innerText: "old_chat_photo.jpg",
            closest: sel => sel.split(",").map(s => s.trim()).includes("bard-sidenav")
              ? { tagName: "BARD-SIDENAV" }
              : null
          }] : []),
          ...chipButtons
        ];
        case "mat-progress-spinner": {
          const active = spinners.filter(s => s.ticksLeft > 0);
          for (const s of active) s.ticksLeft--;
          return active;
        }
        default: return [];
      }
    }
  };
  class TransferEvent {
    constructor(type, data) { this.type = type; Object.assign(this, data); }
  }
  const context = {
    document: doc, window: { getComputedStyle: () => ({}) },
    location: { href: "https://gemini.google.com/app/demo" },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, Date: { now: () => now }, atob, File, Event,
    DataTransfer: class { files = []; items = { add: f => this.files.push(f) }; },
    ClipboardEvent: TransferEvent, DragEvent: TransferEvent,
    chrome: { runtime: {
      onMessage: { addListener: callback => { listener = callback; } },
      async sendMessage(msg) {
        if (msg.type === "CHECK_JOB") return { allowed: ++checks !== options.disallow };
      }
    }},
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(cb, ms) { now += ms; cb(); }
  };
  load(context, "selectors", "content");
  const job = { job_id: "j1", mode: options.mode || "text", timeout_sec: 40, prompt: "prompt",
    conversation_url: options.history ? context.location.href : null,
    attachment_payloads: (options.files || []).map(filename => ({ filename, data_base64: "eA==" })) };
  const res = await new Promise(resolve => listener({ type: "RUN_JOB", job }, null, resolve));
  return { res, sends, uploaded, attempts };
}

test("history alone never finishes a new turn or leaks into partial output", async () => {
  const { res } = await page({ history: true, noResponse: true });
  assert.equal(res.status, "timeout");
  assert.equal(res.result_markdown, "");
  assert.equal(res.image_urls.length, 0);
});
test("continuation scopes images and text to the new response", async () => {
  const { res } = await page({ history: true, mode: "image", images: ["old.png", "new.png"] });
  assert.equal(res.status, "succeeded");
  assert.equal(res.result_markdown, "new answer");
  assert.deepEqual([...res.image_urls], ["new.png"]);
});
test("a full history rerender with older turns is not a new answer", async () => {
  const { res } = await page({ history: true, rerender: true });
  assert.equal(res.status, "timeout");
  assert.equal(res.result_markdown, "");
});
test("fetch reads existing turns only, empty fetch fails", async () => {
  for (const history of [true, false]) {
    const { res, sends } = await page({ history, mode: "fetch" });
    assert.equal(res.status, history ? "succeeded" : "failed");
    assert.equal(sends, 0);
  }
});
test("text-only response cannot satisfy an image job", async () => {
  assert.equal((await page({ mode: "image" })).res.status, "failed");
});
test("retry the missing file, never the next file, and deduplicate nested thumbnails", async () => {
  const result = await page({ files: ["a.png", "b.png"], retry: "a.png" });
  assert.deepEqual(result.attempts, ["a.png", "a.png", "b.png"]);
  assert.deepEqual(result.uploaded, ["a.png", "b.png"]);
  assert.equal(result.sends, 1);
  assert.equal(result.res.status, "succeeded");
});
test("missing and duplicate previews both prevent sending", async () => {
  for (const options of [{ reject: "a.png" }, { duplicate: true }]) {
    const result = await page({ files: ["a.png", "b.png"], ...options });
    assert.equal(result.sends, 0);
    assert.equal(result.res.status, "failed");
    assert.ok(!result.attempts.includes("b.png"));
  }
});
test("Gemini 2026 filename chips (.png -> .jpg) + spinner verify single paste without duplicate fallback", async () => {
  const result = await page({
    files: ["kf_01_start.png", "char_protagonist_sheet.webp", "loc_hub_duty_room_night.webp"],
    chipMode: true,
    uploadSpinnerTicks: 2,
    sidenavChip: true
  });
  assert.equal(result.res.status, "succeeded");
  assert.equal(result.sends, 1);
  assert.deepEqual(result.attempts, [
    "kf_01_start.png",
    "char_protagonist_sheet.webp",
    "loc_hub_duty_room_night.webp"
  ]);
  assert.deepEqual(result.uploaded, [
    "kf_01_start.png",
    "char_protagonist_sheet.webp",
    "loc_hub_duty_room_night.webp"
  ]);
});
test("attachment upload failure diagnostics include content_version and chip_candidates", async () => {
  const result = await page({
    files: ["kf_01_start.png"],
    reject: "kf_01_start.png",
    sidenavChip: true
  });
  assert.equal(result.res.status, "failed");
  const diag = result.res.diagnostics.attachment_upload;
  assert.equal(diag.content_version, "1.2.1");
  assert.equal(diag.chip_candidates.length, 1);
  assert.equal(diag.chip_candidates[0].text, "old_chat_photo.jpg");
  assert.equal(diag.chip_candidates[0].excluded, true);
  assert.equal(diag.chip_candidates[0].excluded_by, "bard-sidenav");
});
test("check cancellation before upload and immediately before sending", async () => {
  for (const options of [{ disallow: 2, files: ["a.png"] }, { disallow: 3 }, { stop: "j1" }]) {
    const result = await page(options);
    assert.equal(result.sends, 0);
    assert.equal(result.uploaded.length, 0);
    assert.equal(result.res.status, "cancelled");
  }
  assert.equal((await page({ stop: "prior" })).sends, 1);
});

async function worker(options = {}) {
  let listener;
  const storage = { token: "test", workerTabId: 5 };
  const log = { storage, runs: 0, polls: 0, returns: 0, saves: [], updates: [], parts: [] };
  const event = { addListener() {}, removeListener() {} };
  const message = type => new Promise(resolve => listener({ type }, null, resolve));
  const chrome = {
    alarms: { create() {}, onAlarm: event },
    storage: { local: { get: async defaults => ({ ...defaults, ...storage }),
      set: async values => Object.assign(storage, values) } },
    runtime: { onInstalled: event, onStartup: event,
      onMessage: { addListener: cb => { listener = cb; } } },
    windows: { update: async () => {} },
    tabs: {
      get: async () => ({ id: 5, status: "complete", windowId: 10 }), onUpdated: event,
      update: async (id, changes) => log.updates.push(changes),
      async sendMessage(id, msg) {
        if (msg.type !== "RUN_JOB") return;
        log.runs++;
        if (options.focus) await message("OPEN_WORKER_TAB");
        return options.result || { status: "succeeded", result_markdown: "answer" };
      }
    },
    scripting: { executeScript: async () => {} }
  };
  const reply = (body, status = 200) => ({
    ok: status === 200, status, text: async () => JSON.stringify(body)
  });
  const context = {
    chrome, setTimeout(cb, ms) { if (ms <= 600) cb(); },
    clearTimeout() {}, setInterval() {}, clearInterval() {},
    async fetch(url, opts) {
      if (url.includes("/next?")) {
        if (++log.polls > 1) return new Promise(() => {});
        if (options.pause) await message("TOGGLE_PAUSE");
        return reply({ job: { job_id: "j", mode: options.mode || "text" } });
      }
      if (url.endsWith("/heartbeat")) return reply({ status: "running", should_cancel: options.cancel });
      if (url.endsWith("/requeue")) { log.returns++; return reply({ ok: true }); }
      if (url.endsWith("/image-part")) {
        const part = JSON.parse(opts.body);
        log.parts.push(part);
        return reply({ offset: part.offset + Buffer.from(part.data_base64, "base64").length });
      }
      if (url.endsWith("/complete")) {
        const body = JSON.parse(opts.body);
        log.saves.push(body);
        if (options.reject || (options.tooLarge && !log.parts.length)) return reply({}, 413);
        if (options.lost && log.saves.length === 1) throw new Error("lost acknowledgement");
        return reply({ job_id: "j", status: options.saved || body.status,
          images: body.images, result_chars: body.result_markdown?.length });
      }
      return reply({}, 403);
    }
  };
  load(context, "background");
  await new Promise(setImmediate);
  log.popup = await message("GET_STATE");
  return log;
}

test("pause during long polling returns the claim without executing", async () => {
  const log = await worker({ pause: true });
  assert.equal(log.returns, 1);
  assert.equal(log.runs, 0);
  assert.equal(log.polls, 1);
});
test("blocked login pauses future claims and keeps the reason", async () => {
  const log = await worker({ result: { status: "blocked_user_action", error: "login" } });
  assert.equal(log.storage.paused, true);
  assert.equal(log.popup.lastError, "login");
  assert.equal(log.polls, 1);
});
test("opening a running worker tab only focuses it", async () => {
  const log = await worker({ focus: true });
  assert.equal(log.updates.length, 2);
  assert.equal(log.updates[1].active, true);
  assert.ok(!("url" in log.updates[1]));
});
test("first heartbeat cancellation prevents navigation and dispatch", async () => {
  const log = await worker({ cancel: true });
  assert.equal(log.updates.length, 0);
  assert.equal(log.runs, 0);
});
test("download failure overrides successful image response", async () => {
  const log = await worker({ mode: "image", result: {
    status: "succeeded", image_urls: ["https://example.invalid/img"] } });
  assert.equal(log.saves[0].status, "failed");
  assert.equal(log.popup.lastJobSummary.status, "failed");
});
test("retry a lost acknowledgement with the same result and trust the persisted status", async () => {
  const log = await worker({ lost: true, saved: "timeout" });
  assert.equal(log.saves.length, 2);
  assert.deepEqual(log.saves[1], log.saves[0]);
  assert.equal(log.popup.lastJobSummary.status, "timeout");
});
test("413 falls back to staged binary images before final acknowledgement", async () => {
  const data = Buffer.alloc(3 * 1024 * 1024 + 4).toString("base64");
  const log = await worker({ tooLarge: true, mode: "image",
    result: { status: "succeeded", inline_images: [{ data_base64: data, mime_type: "image/png" }] } });
  assert.deepEqual(log.parts.map(p => p.offset), [0, 3 * 1024 * 1024]);
  assert.equal(log.saves[1].images[0].staged_bytes, 3 * 1024 * 1024 + 4);
  assert.equal(log.popup.lastJobSummary.status, "succeeded");
});
test("unacknowledged completion preserves the page and never reports success", async () => {
  const log = await worker({ reject: true });
  assert.equal(log.polls, 1);
  assert.equal(log.storage.paused, true);
  assert.equal(log.popup.lastJobSummary, null);
  assert.match(log.popup.lastError, /413/);
  assert.ok(log.saves.every(s => s.result_markdown === "answer"));
});
