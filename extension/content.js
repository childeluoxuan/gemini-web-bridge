(function () {
  if (globalThis.__GEMINI_BRIDGE_CONTENT_LOADED__) {
    return;
  }
  globalThis.__GEMINI_BRIDGE_CONTENT_LOADED__ = true;

  const S = () => globalThis.GEMINI_BRIDGE_SELECTORS;
  const CONTENT_VERSION = "1.2.1";
  const EXCLUDED_ATTACHMENT_SELECTOR =
    'bard-sidenav, [role="navigation"], model-response, user-query, [data-message-author-role="model"], [data-message-author-role="user"]';
  let activeAbort = false;
  let activeJobId = null;

  async function checkAllowed(jobId) {
    if (activeAbort || jobId !== activeJobId) throw new Error("Job stopped");
    const blocked = detectBlockedReason();
    if (blocked) throw new Error(blocked);
    const ack = await chrome.runtime.sendMessage({ type: "CHECK_JOB", jobId });
    if (ack?.error) throw new Error(ack.error);
    if (activeAbort || !ack?.allowed || jobId !== activeJobId) {
      activeAbort = true;
      throw new Error("Job stopped");
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirst(selectorList, root = document) {
    for (const sel of selectorList || []) {
      try {
        const nodes = root.querySelectorAll(sel);
        for (const node of nodes) {
          if (isVisible(node)) return node;
        }
      } catch (_) {}
    }
    return null;
  }

  function queryAllVisible(selectorList, root = document) {
    const seen = new Set();
    const out = [];
    for (const sel of selectorList || []) {
      try {
        for (const node of root.querySelectorAll(sel)) {
          if (!seen.has(node) && isVisible(node)) {
            seen.add(node);
            out.push(node);
          }
        }
      } catch (_) {}
    }
    return out;
  }

  function findClickableByKeywords(keywords, root = document) {
    const lowerKeys = (keywords || []).map((k) => k.toLowerCase());
    const candidates = root.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], a'
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || ""))
        .trim()
        .toLowerCase();
      if (!text) continue;
      if (lowerKeys.some((k) => text.includes(k))) {
        return el;
      }
    }
    return null;
  }

  function collectDiagnostics() {
    const btns = Array.from(document.querySelectorAll("button, [role='button']"))
      .filter(isVisible)
      .slice(0, 20)
      .map((b) => (b.innerText || b.getAttribute("aria-label") || "").trim())
      .filter(Boolean);
    const main = document.querySelector("main") || document.body;
    const customTags = Array.from(
      new Set(
        Array.from(main.querySelectorAll("*"))
          .map((e) => e.tagName.toLowerCase())
          .filter((t) => t.includes("-"))
      )
    ).slice(0, 25);
    return {
      url: location.href,
      title: document.title,
      has_composer: Boolean(queryFirst(S().composer)),
      response_count: getResponseContainers().length,
      custom_tags_in_main: customTags,
      main_text_preview: (main.innerText || "").trim().slice(0, 300),
      visible_buttons: btns.slice(0, 12)
    };
  }

  function detectBlockedReason() {
    const url = location.href;
    if (url.includes("accounts.google.com") || url.includes("/signin")) {
      return "Google account login required (redirected to accounts.google.com).";
    }
    for (const sel of S().captchaSelectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) {
        return `Anti-bot / CAPTCHA element detected (${sel}). Please solve manually in Chrome.`;
      }
    }
    const bodyText = (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 4000);
    for (const re of S().blockedTextPatterns) {
      if (re.test(bodyText)) {
        return `Page requires human verification or login (matched ${re}).`;
      }
    }
    return null;
  }

  async function waitForPageReady(timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (activeAbort) throw new Error("Job stopped");
      const blocked = detectBlockedReason();
      if (blocked) return { ready: false, blocked };
      const composer = queryFirst(S().composer);
      if (composer) return { ready: true, composer };
      await sleep(400);
    }
    return { ready: false, blocked: detectBlockedReason() };
  }

  function deepQueryAll(selector, root = document) {
    const results = [];
    const visited = new Set();

    function walk(node) {
      if (!node || visited.has(node)) return;
      visited.add(node);
      try {
        for (const el of node.querySelectorAll(selector)) {
          results.push(el);
        }
      } catch (_) {}
      const all = node.querySelectorAll ? node.querySelectorAll("*") : [];
      for (const el of all) {
        if (el.shadowRoot) {
          walk(el.shadowRoot);
        }
      }
    }

    walk(root);
    return results;
  }

  function isContainerActive(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const text = (el.innerText || el.textContent || "").trim();
    if (text.length > 0) return true;
    if (el.querySelector("img")) return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getResponseContainers() {
    for (const sel of S().responseContainers) {
      const nodes = deepQueryAll(sel).filter(isContainerActive);
      if (nodes.length > 0) return nodes;
    }
    // Structural fallback: locate model response blocks via Copy buttons inside <main>,
    // strictly excluding user query bubbles (which contain an Edit button or user-query host).
    const main = document.querySelector("main") || document.body;
    const copyBtns = deepQueryAll(
      'button[aria-label*="Copy"], button[aria-label*="复制"], button[mattooltip*="Copy"], button[mattooltip*="复制"]',
      main
    );
    const blocks = [];
    const seen = new Set();
    for (const btn of copyBtns) {
      if (btn.closest('user-query, [data-message-author-role="user"], .user-query-container')) {
        continue;
      }
      let cur = btn.parentElement;
      for (let depth = 0; depth < 8 && cur && cur !== main && cur !== document.body; depth++) {
        if (cur.matches && cur.matches('user-query, [data-message-author-role="user"], .user-query-container')) {
          break;
        }
        // User prompt turns typically have an adjacent edit button; skip them
        const hasEditBtn = Boolean(
          cur.querySelector('button[aria-label*="Edit"], button[aria-label*="编辑"]')
        );
        const txt = (cur.innerText || "").trim();
        if (!hasEditBtn && (txt.length > 20 || cur.querySelector("img")) && !seen.has(cur)) {
          seen.add(cur);
          blocks.push(cur);
          break;
        }
        cur = cur.parentElement;
      }
    }
    return blocks;
  }

  function extractMarkdown(root) {
    if (!root) return "";

    function walk(node) {
      if (!node) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue || "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return "";
      }
      const tag = node.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "svg" || tag === "button" || tag === "mat-icon") {
        return "";
      }
      if (node.getAttribute("aria-hidden") === "true" && tag !== "code" && tag !== "pre") {
        return "";
      }

      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n";

      if (tag === "pre") {
        const codeEl = node.querySelector("code") || node;
        let lang = "";
        const cls = codeEl.className || "";
        const m = cls.match(/language-([a-zA-Z0-9_+-]+)/);
        if (m) lang = m[1];
        const codeText = (codeEl.innerText || codeEl.textContent || "").replace(/\n+$/, "");
        return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      }

      if (tag === "code") {
        const txt = (node.textContent || "").replace(/`/g, "\\`");
        return `\`${txt}\``;
      }

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const inner = childrenText(node).trim();
        return `\n${"#".repeat(level)} ${inner}\n\n`;
      }

      if (tag === "strong" || tag === "b") {
        const inner = childrenText(node).trim();
        return inner ? `**${inner}**` : "";
      }

      if (tag === "em" || tag === "i") {
        const inner = childrenText(node).trim();
        return inner ? `*${inner}*` : "";
      }

      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const inner = childrenText(node).trim() || href;
        return href ? `[${inner}](${href})` : inner;
      }

      if (tag === "blockquote") {
        const inner = childrenText(node)
          .trim()
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n");
        return `\n${inner}\n\n`;
      }

      if (tag === "ul" || tag === "ol") {
        const items = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === "li");
        const lines = items.map((li, idx) => {
          const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
          return prefix + childrenText(li).trim().replace(/\n+/g, "\n  ");
        });
        return `\n${lines.join("\n")}\n\n`;
      }

      if (tag === "table") {
        const rows = Array.from(node.querySelectorAll("tr"));
        if (!rows.length) return "";
        const matrix = rows.map((tr) =>
          Array.from(tr.querySelectorAll("th, td")).map((cell) =>
            childrenText(cell).trim().replace(/\|/g, "\\|").replace(/\n+/g, " ")
          )
        );
        const header = `| ${matrix[0].join(" | ")} |`;
        const sep = `| ${matrix[0].map(() => "---").join(" | ")} |`;
        const body = matrix.slice(1).map((r) => `| ${r.join(" | ")} |`).join("\n");
        return `\n${header}\n${sep}\n${body}\n\n`;
      }

      if (tag === "p") {
        const inner = childrenText(node).trim();
        return inner ? `${inner}\n\n` : "";
      }

      return childrenText(node);
    }

    function childrenText(el) {
      let out = "";
      for (const child of el.childNodes) {
        out += walk(child);
      }
      return out;
    }

    const md = walk(root).replace(/\n{3,}/g, "\n\n").trim();
    if (md) return md;
    return (root.innerText || root.textContent || "").trim();
  }

  function collectLargeImageUrls(root = document) {
    const imgs = deepQueryAll("img", root);
    const urls = [];
    const seen = new Set();
    for (const img of imgs) {
      if (
        img.closest &&
        img.closest('uploader-file-preview, file-preview, .file-preview, input-area-v2, rich-textarea, user-query, [data-message-author-role="user"]')
      ) {
        continue;
      }
      const style = window.getComputedStyle(img);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const src = img.currentSrc || img.src || "";
      if (!src || seen.has(src)) continue;
      // Exclude small UI icons, avatars, and google static chrome assets
      if (src.includes("gstatic.com/lamda/images/gemini") || src.includes("googleusercontent.com/a/")) {
        continue;
      }
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      const looksGenerated =
        src.includes("googleusercontent.com") ||
        src.includes("ggpht.com") ||
        src.startsWith("blob:") ||
        src.startsWith("data:image/");
      if ((w >= 256 && h >= 256) || (looksGenerated && w >= 128 && h >= 128)) {
        seen.add(src);
        urls.push(src);
      }
    }
    return urls;
  }

  async function blobUrlToDataPayload(url) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (!m) return null;
      return { mime_type: m[1], data_base64: m[2], source_url: url };
    } catch (_) {
      return null;
    }
  }

  async function resolveInlineImages(imageUrls) {
    const inlineImages = [];
    const remainingUrls = [];
    for (const url of imageUrls || []) {
      if (url.startsWith("blob:") || url.startsWith("data:image/")) {
        const payload = await blobUrlToDataPayload(url);
        if (payload) {
          inlineImages.push(payload);
          continue;
        }
      }
      remainingUrls.push(url);
    }
    return { inlineImages, remainingUrls };
  }

  function extractLatestResponse(containers, before = null) {
    // Continuations must have a new turn. Never merge history or unrelated page images.
    if (before && (containers.length <= before.nodes.size || before.nodes.has(containers.at(-1)))) {
      return { markdown: "", imageUrls: [] };
    }
    let markdown = "";
    let latest = null;
    if (containers.length) {
      latest = containers[containers.length - 1];
      let body = null;
      for (const sel of S().responseBodyInsideContainer || []) {
        const found = latest.querySelector(sel);
        if (found && isContainerActive(found)) {
          body = found;
          break;
        }
      }
      body = body || latest;
      markdown = extractMarkdown(body);
    }

    const scopedUrls = before ? collectLargeImageUrls(latest) :
      [...new Set(containers.flatMap(node => collectLargeImageUrls(node)))];
    let imageUrls = scopedUrls.filter(url => !before?.images.has(url));
    if (before && !imageUrls.length) {
      // Gemini 2026 sometimes renders generated image cards as siblings outside `latest`.
      // Because we already verified a new turn exists and exclude `before.images`, page-level
      // diffing captures the new image without leaking historical turns.
      imageUrls = collectLargeImageUrls(document).filter(url => !before.images.has(url));
    }
    if (before && !imageUrls.length && before.lastText === markdown &&
        !containers.some(node => before.nodes.has(node))) {
      // History was entirely re-rendered. A larger count can mean older turns loaded.
      return { markdown: "", imageUrls: [] };
    }
    return { markdown, imageUrls };
  }

  async function snapshotConversation(job) {
    // The composer can appear before the history during client-side navigation.
    const deadline = Date.now() + 12000;
    let signature = null;
    let since = 0;
    while (true) {
      if (activeAbort) throw new Error("Job stopped");
      const nodes = getResponseContainers();
      const images = collectLargeImageUrls(document);
      const snapshot = { nodes: new Set(nodes), images: new Set(images),
        lastText: nodes.length ? extractLatestResponse([nodes.at(-1)]).markdown : "" };
      if (!job.conversation_url) return snapshot;
      const sig = JSON.stringify([nodes.length, nodes.at(-1)?.innerText, images]);
      if (!nodes.length || isGenerating() || signature !== sig) {
        signature = sig;
        since = Date.now();
      } else if (Date.now() - since >= 1200) {
        return snapshot;
      }
      if (Date.now() >= deadline) throw new Error("Could not verify loaded conversation history.");
      await sleep(300);
    }
  }

  function readCurrentModelTier() {
    const btn = queryFirst(S().modelPickerButton);
    if (!btn) return null;
    return (btn.innerText || btn.getAttribute("aria-label") || "").trim() || null;
  }

  async function trySelectModelTier(requestedTier, warnings) {
    const tierList = requestedTier
      ? String(requestedTier)
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : (S().defaultModelTierFallback || []);
    if (!tierList.length) return readCurrentModelTier();

    const picker = queryFirst(S().modelPickerButton);
    if (!picker) {
      warnings.push(
        `Model picker button not found; keeping default model (requested: ${tierList.join(" -> ")}).`
      );
      return null;
    }

    const currentText = (picker.innerText || "").toLowerCase();
    // If already on the top preferred tier, no click needed
    const firstKey = tierList[0].toLowerCase();
    const firstKeywords = S().modelTierKeywords[firstKey] || [firstKey];
    if (firstKeywords.some((k) => currentText.includes(k))) {
      return (picker.innerText || "").trim();
    }

    picker.click();
    await sleep(500);

    const menuItems = queryAllVisible(S().menuItemSelectors);
    let matched = null;
    let matchedTier = null;
    for (const tier of tierList) {
      const tierKey = tier.toLowerCase();
      const keywords = S().modelTierKeywords[tierKey] || [tierKey];
      for (const kw of keywords) {
        for (const item of menuItems) {
          const text = (item.innerText || item.textContent || "").toLowerCase();
          if (text.includes(kw)) {
            matched = item;
            matchedTier = tier;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) break;
    }

    if (matched) {
      matched.click();
      await sleep(500);
      if (matchedTier !== tierList[0]) {
        warnings.push(
          `Primary model tier '${tierList[0]}' not found; fell back to '${matchedTier}'.`
        );
      }
      return readCurrentModelTier() || matchedTier;
    }

    // Close menu if nothing matched
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(200);
    warnings.push(
      `Requested model tiers [${tierList.join(", ")}] were not found in model menu; used current tier.`
    );
    return readCurrentModelTier();
  }

  async function tryActivateMode(mode, warnings) {
    if (mode === "text") return;
    const keywords = mode === "deep_research" ? S().deepResearchKeywords : S().imageModeKeywords;

    // 1. Check if the mode toggle chip is already visible on the toolbar
    let btn = findClickableByKeywords(keywords);
    if (btn) {
      btn.click();
      await sleep(400);
      return;
    }

    // 2. Try opening the Tools menu
    const toolsBtn = queryFirst(S().toolsMenuButton);
    if (toolsBtn) {
      toolsBtn.click();
      await sleep(450);
      btn = findClickableByKeywords(keywords);
      if (btn) {
        btn.click();
        await sleep(400);
        return;
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(200);
    }

    warnings.push(
      `Could not find explicit UI toggle for mode '${mode}'; proceeding via standard prompt submission.`
    );
  }

  function base64ToFile(payload) {
    const binary = atob(payload.data_base64 || "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], payload.filename || "reference.png", {
      type: payload.mime_type || "image/png",
      lastModified: Date.now()
    });
  }

  function getExcludedAttachmentMatch(el) {
    if (!el || !el.closest) return null;
    // NOTE: Do NOT exclude `side-navigation-v2` or `bard-sidenav-container` — in Gemini 2026
    // those are root shell wrappers containing BOTH `<bard-sidenav>` and `<bard-sidenav-content>`!
    const matched = el.closest(EXCLUDED_ATTACHMENT_SELECTOR);
    if (!matched) return null;
    return (matched.tagName || "").toLowerCase() || matched.getAttribute?.("role") || "excluded";
  }

  function isInsideExcludedAttachmentArea(el) {
    return Boolean(getExcludedAttachmentMatch(el));
  }

  function inspectAttachmentChipCandidates() {
    const extPattern =
      S().attachmentChipFilenamePattern ||
      /\.(png|jpe?g|webp|gif|bmp|avif|heic|pdf|txt|md)(\s|$)/i;
    const out = [];
    for (const el of deepQueryAll('button, [role="button"]')) {
      const rawText = (el.innerText || el.textContent || "").trim();
      const ariaLabel = (el.getAttribute?.("aria-label") || "").trim();
      const combined = (rawText + " " + ariaLabel).trim();
      if (!combined || combined.length > 160) continue;
      if (!extPattern.test(combined)) continue;
      const excludedBy = getExcludedAttachmentMatch(el);
      out.push({
        el,
        text: rawText,
        aria_label: ariaLabel || null,
        visible: isVisible(el),
        excluded: Boolean(excludedBy),
        excluded_by: excludedBy
      });
    }
    return out;
  }

  function getAttachmentChipButtons() {
    const chips = new Set();
    for (const item of inspectAttachmentChipCandidates()) {
      if (item.visible && !item.excluded) {
        chips.add(item.el);
      }
    }
    return [...chips];
  }

  function collectAttachmentUploadDiagnostics(expectedCount, beforeCount, attempts) {
    const candidates = inspectAttachmentChipCandidates().map(({ el: _el, ...info }) => info);
    return {
      content_version: CONTENT_VERSION,
      expected_count: expectedCount,
      before_count: beforeCount,
      final_count: countAttachmentPreviews(),
      file_inputs_found: deepQueryAll((S().fileInputs || ['input[type="file"]']).join(", ")).length,
      chip_candidates: candidates,
      attempts
    };
  }

  function countAttachmentPreviews() {
    const previewNodes = new Set();
    for (const sel of S().attachmentPreviewContainers || []) {
      for (const el of deepQueryAll(sel)) {
        if (isInsideExcludedAttachmentArea(el)) continue;
        const style = window.getComputedStyle(el);
        if (style.display !== "none" && style.visibility !== "hidden") {
          previewNodes.add(el);
        }
      }
    }
    const removeBtns = new Set();
    for (const sel of S().attachmentRemoveButtons || []) {
      for (const el of deepQueryAll(sel)) {
        if (isVisible(el) && !isInsideExcludedAttachmentArea(el)) removeBtns.add(el);
      }
    }
    // A preview card and its nested thumbnail represent the same file.
    const cards = [...previewNodes].filter(node => {
      for (let p = node.parentElement || node.getRootNode?.().host; p;
           p = p.parentElement || p.getRootNode?.().host) {
        if (previewNodes.has(p)) return false;
      }
      return true;
    });
    const chipButtons = getAttachmentChipButtons();
    return Math.max(cards.length, chipButtons.length) || removeBtns.size;
  }

  function isAttachmentUploading() {
    for (const sel of S().attachmentUploadingIndicators || []) {
      for (const el of deepQueryAll(sel)) {
        if (isVisible(el) && !isInsideExcludedAttachmentArea(el)) return true;
      }
    }
    return false;
  }

  function dispatchPasteFiles(target, files) {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    const evt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt
    });
    target.dispatchEvent(evt);
  }

  function dispatchDropFiles(target, files) {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    for (const type of ["dragenter", "dragover", "drop"]) {
      const evt = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt
      });
      target.dispatchEvent(evt);
    }
  }

  function injectIntoFileInput(files) {
    const inputs = deepQueryAll((S().fileInputs || ['input[type="file"]']).join(", "));
    if (!inputs.length) return false;
    const input = inputs[0];
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  async function waitForAttachmentsUploaded(expectedNewCount, beforeCount, timeoutMs = 35000) {
    const deadline = Date.now() + timeoutMs;
    let stableSince = 0;
    let lastCount = -1;
    while (Date.now() < deadline) {
      if (activeAbort) {
        return { ok: false, reason: "aborted", detectedNew: 0, stillUploading: false };
      }
      const curCount = countAttachmentPreviews();
      const newCount = Math.max(0, curCount - beforeCount);
      const uploading = isAttachmentUploading();
      if (newCount > expectedNewCount) {
        return { ok: false, reason: "duplicate_preview", detectedNew: newCount, stillUploading: uploading };
      }
      if (newCount === expectedNewCount && !uploading) {
        if (newCount === lastCount) {
          if (stableSince === 0) stableSince = Date.now();
          if (Date.now() - stableSince >= 1200) {
            return { ok: true, detectedNew: newCount, stillUploading: false };
          }
        } else {
          lastCount = newCount;
          stableSince = Date.now();
        }
      } else {
        lastCount = newCount;
        stableSince = 0;
      }
      await sleep(350);
    }
    const finalNew = Math.max(0, countAttachmentPreviews() - beforeCount);
    const stillUploading = isAttachmentUploading();
    return {
      ok: false,
      reason: stillUploading ? "still_uploading_timeout" : "preview_count_mismatch",
      detectedNew: finalNew,
      stillUploading
    };
  }

  async function attachFiles(composer, attachmentPayloads, warnings, jobId) {
    const files = attachmentPayloads.map(base64ToFile);
    const expectedCount = files.length;
    const beforeCount = countAttachmentPreviews();
    const attempts = [];

    reportProgress(jobId, `uploading_${expectedCount}_attachments`);
    composer.focus();
    await sleep(150);

    const strategies = [
      ["paste", file => dispatchPasteFiles(composer, [file])],
      ["drag_drop", file => dispatchDropFiles(queryFirst(S().composerDropTargets) || composer, [file])],
      ["file_input", file => injectIntoFileInput([file])]
    ];
    // Never advance to the next file until exactly one new preview is ready.
    for (const [index, file] of files.entries()) {
      const baseline = beforeCount + index;
      let verified = false;
      for (const [strategy, send] of strategies) {
        await checkAllowed(jobId);
        if (countAttachmentPreviews() !== baseline || isAttachmentUploading()) break;
        const attempt = { index, strategy };
        attempts.push(attempt);
        try {
          if (send(file) === false) continue;
        } catch (err) {
          attempt.error = String(err);
        }
        let result = await waitForAttachmentsUploaded(1, baseline, 5000);
        if (!result.ok && result.reason !== "aborted" &&
            result.detectedNew <= 1 && (result.stillUploading || result.detectedNew)) {
          result = await waitForAttachmentsUploaded(1, baseline, 35000);
        }
        attempt.detected = result.detectedNew;
        if (result.stillUploading) attempt.still_uploading = true;
        if (result.ok) {
          verified = true;
          break;
        }
        if (result.detectedNew || result.stillUploading || activeAbort) break;
      }
      if (!verified) {
        const error = "Could not verify a single upload of attachment #" + (index + 1);
        warnings.push(error);
        return {
          ok: false,
          error,
          details: collectAttachmentUploadDiagnostics(expectedCount, beforeCount, attempts)
        };
      }
    }
    return { ok: true, expectedPreviews: beforeCount + expectedCount };
  }

  async function injectPrompt(composer, promptText) {
    composer.focus();
    await sleep(100);

    // Clear existing draft
    try {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch (_) {}

    if (composer.tagName.toLowerCase() === "textarea") {
      composer.value = promptText;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }

    // Primary: synthetic ClipboardEvent('paste') preserves multiline Markdown cleanly in Quill/ProseMirror
    let pasted = false;
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", promptText);
      const evt = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      composer.dispatchEvent(evt);
      await sleep(150);
      if ((composer.innerText || "").trim().length >= Math.min(promptText.trim().length, 10)) {
        pasted = true;
      }
    } catch (_) {}

    if (!pasted) {
      // Fallback: paragraph nodes + InputEvent
      composer.innerHTML = "";
      for (const line of promptText.split("\n")) {
        const p = document.createElement("p");
        p.textContent = line || "\u200B";
        composer.appendChild(p);
      }
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    }
    await sleep(250);
  }

  async function clickSend(composer) {
    const sendBtn = queryFirst(S().sendButton);
    if (sendBtn) {
      sendBtn.click();
      return true;
    }
    // Fallback: Enter key
    composer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
    );
    return true;
  }

  function isGenerating() {
    if (queryFirst(S().stopButton)) return true;
    if (queryFirst(S().loadingIndicators)) return true;
    return false;
  }

  function reportProgress(jobId, progress) {
    try {
      chrome.runtime.sendMessage({
        type: "JOB_PROGRESS",
        jobId,
        progress,
        conversationUrl: location.href
      });
    } catch (_) {}
  }

  async function runJob(job) {
    const warnings = [];
    const jobId = job.job_id;
    const mode = job.mode || "text";
    const timeoutMs = Math.max(15000, ((job.timeout_sec || 180) - 5) * 1000);
    const deadline = Date.now() + timeoutMs;

    reportProgress(jobId, "waiting_for_page_ready");
    const ready = await waitForPageReady(20000);
    if (ready.blocked) {
      return {
        status: "blocked_user_action",
        error: ready.blocked,
        warnings,
        conversation_url: location.href,
        diagnostics: collectDiagnostics()
      };
    }
    if (!ready.ready || !ready.composer) {
      return {
        status: "failed",
        error: "Gemini composer input not found within 20s. Check if Gemini UI changed or tab failed to load.",
        warnings,
        conversation_url: location.href,
        diagnostics: collectDiagnostics()
      };
    }

    // Fetch-only mode: do NOT send any new prompt; extract existing response & images on this conversation_url
    if (mode === "fetch") {
      reportProgress(jobId, "fetching_existing_conversation");
      await sleep(2500);
      const containers = getResponseContainers();
      const extracted = extractLatestResponse(containers);
      if (!extracted.markdown && extracted.imageUrls.length === 0) {
        await sleep(3000);
      }
      const finalExtracted = extractLatestResponse(getResponseContainers());
      if (!finalExtracted.markdown.trim() && !finalExtracted.imageUrls.length) {
        throw new Error("No existing response or images found.");
      }
      const resolved = await resolveInlineImages(finalExtracted.imageUrls);
      return {
        status: "succeeded",
        result_markdown: finalExtracted.markdown,
        inline_images: resolved.inlineImages,
        image_urls: resolved.remainingUrls,
        actual_model_tier: readCurrentModelTier(),
        conversation_url: location.href,
        warnings,
        diagnostics: finalExtracted.imageUrls.length === 0 && !finalExtracted.markdown ? collectDiagnostics() : null
      };
    }

    await checkAllowed(jobId);
    reportProgress(jobId, "configuring_model_and_mode");
    const actualModelTier = await trySelectModelTier(job.model_tier, warnings);
    await tryActivateMode(mode, warnings);

    let expectedPreviews = null;
    const composer = queryFirst(S().composer) || ready.composer;

    const attachmentPayloads = Array.isArray(job.attachment_payloads) ? job.attachment_payloads : [];
    if (attachmentPayloads.length > 0) {
      const attRes = await attachFiles(composer, attachmentPayloads, warnings, jobId);
      expectedPreviews = attRes.expectedPreviews;
      if (!attRes.ok) {
        const diag = collectDiagnostics();
        diag.attachment_upload = attRes.details;
        return {
          status: "failed",
          error: attRes.error,
          warnings,
          actual_model_tier: actualModelTier,
          conversation_url: location.href,
          diagnostics: diag
        };
      }
    }

    const before = await snapshotConversation(job);
    const beforeCount = before.nodes.size;
    await checkAllowed(jobId);

    reportProgress(jobId, "submitting_prompt");
    await injectPrompt(composer, job.prompt || "");
    await checkAllowed(jobId);
    if (expectedPreviews != null &&
        (countAttachmentPreviews() !== expectedPreviews || isAttachmentUploading())) {
      throw new Error("Attachment previews changed before submission.");
    }
    await clickSend(composer);
    await sleep(800);

    reportProgress(jobId, "waiting_for_response");
    let clickedDeepResearchStart = false;
    let lastSignature = "";
    let stableSince = 0;
    const stableRequiredMs = mode === "deep_research" ? 6000 : mode === "image" ? 5000 : 3500;
    const imageNoImgGraceMs = 18000;
    const promptNormalized = (job.prompt || "").trim();
    let lastProgressReport = Date.now();

    // Observe DOM mutations to wake up promptly even in background tabs
    let mutationBump = 0;
    const observer = new MutationObserver(() => {
      mutationBump += 1;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    try {
      while (Date.now() < deadline) {
        if (activeAbort) {
          const stop = queryFirst(S().stopButton);
          if (stop) stop.click();
          return {
            status: "cancelled",
            error: "Cancelled by bridge server.",
            warnings,
            actual_model_tier: actualModelTier,
            conversation_url: location.href
          };
        }

        const blocked = detectBlockedReason();
        if (blocked) {
          return {
            status: "blocked_user_action",
            error: blocked,
            warnings,
            actual_model_tier: actualModelTier,
            conversation_url: location.href,
            diagnostics: collectDiagnostics()
          };
        }

        // Deep Research often shows a plan confirmation button before running
        if (mode === "deep_research" && !clickedDeepResearchStart) {
          const startBtn = findClickableByKeywords(S().deepResearchStartKeywords);
          if (startBtn) {
            await checkAllowed(jobId);
            startBtn.click();
            clickedDeepResearchStart = true;
            stableSince = 0;
            reportProgress(jobId, "deep_research_confirmed_running");
            await sleep(1000);
            continue;
          }
        }

        const containers = getResponseContainers();
        const generating = isGenerating();
        const extracted = extractLatestResponse(containers, before);
        const hasNewResponse = Boolean(extracted.markdown || extracted.imageUrls.length);

        if (hasNewResponse) {
          const isEchoOfPrompt =
            extracted.imageUrls.length === 0 &&
            extracted.markdown.trim() === promptNormalized;
          const hasPayload = !isEchoOfPrompt && (extracted.markdown.length > 0 || extracted.imageUrls.length > 0);
          const sig = JSON.stringify([extracted.markdown, extracted.imageUrls]);

          if (!generating && hasPayload) {
            if (sig === lastSignature) {
              if (stableSince === 0) stableSince = Date.now();
              const requiredMs =
                mode === "image" && extracted.imageUrls.length === 0
                  ? imageNoImgGraceMs
                  : stableRequiredMs;
              if (Date.now() - stableSince >= requiredMs) {
                if (mode === "image" && extracted.imageUrls.length === 0) {
                  warnings.push("Image mode completed but no generated image >=256px was detected.");
                }
                const resolved = await resolveInlineImages(extracted.imageUrls);
                return {
                  status: mode === "image" && !extracted.imageUrls.length ? "failed" : "succeeded",
                  error: mode === "image" && !extracted.imageUrls.length ? "No generated image found." : null,
                  result_markdown: extracted.markdown,
                  inline_images: resolved.inlineImages,
                  image_urls: resolved.remainingUrls,
                  actual_model_tier: actualModelTier,
                  conversation_url: location.href,
                  warnings,
                  diagnostics: warnings.length ? collectDiagnostics() : null
                };
              }
            } else {
              lastSignature = sig;
              stableSince = Date.now();
            }
          } else {
            lastSignature = sig;
            stableSince = 0;
          }
        }

        if (Date.now() - lastProgressReport > 5000) {
          lastProgressReport = Date.now();
          reportProgress(
            jobId,
            generating
              ? `generating (mutations=${mutationBump}, containers=${containers.length}/${beforeCount})`
              : `awaiting_response_completion (containers=${containers.length}/${beforeCount})`
          );
        }

        await sleep(600);
      }
    } finally {
      observer.disconnect();
    }

    // Timeout: return partial result if available
    const containers = getResponseContainers();
    const partial = extractLatestResponse(containers, before);
    return {
      status: "timeout",
      error: `Timed out after ${job.timeout_sec || 180}s waiting for Gemini response.`,
      result_markdown: partial.markdown,
      image_urls: partial.imageUrls,
      actual_model_tier: actualModelTier,
      conversation_url: location.href,
      warnings,
      diagnostics: collectDiagnostics()
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "PING") {
      sendResponse({ ok: true, url: location.href });
      return false;
    }
    if (msg.type === "STOP_GENERATION") {
      if (!activeJobId || msg.jobId !== activeJobId) {
        sendResponse({ ok: false });
        return false;
      }
      activeAbort = true;
      const stop = queryFirst(S().stopButton);
      if (stop) stop.click();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "RUN_JOB") {
      if (activeJobId) {
        sendResponse({ status: "failed", error: "Worker already running a job" });
        return false;
      }
      activeJobId = msg.job.job_id;
      activeAbort = false;
      runJob(msg.job)
        .catch(err => {
          const blocked = detectBlockedReason();
          return {
            status: blocked ? "blocked_user_action" : "failed", error: blocked || String(err.message || err),
            conversation_url: location.href, diagnostics: collectDiagnostics()
          };
        })
        .then(res => {
          activeJobId = null;
          sendResponse(activeAbort ? { status: "cancelled", error: "Job stopped" } : res);
        });
      return true; // keep channel open for async response
    }
    return false;
  });
})();
