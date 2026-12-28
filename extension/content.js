(function () {
  if (globalThis.__GEMINI_BRIDGE_CONTENT_LOADED__) {
    return;
  }
  globalThis.__GEMINI_BRIDGE_CONTENT_LOADED__ = true;

  const S = () => globalThis.GEMINI_BRIDGE_SELECTORS;
  let activeAbort = false;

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

  function extractLatestResponse(containers, beforeImgUrls = new Set()) {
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

    // Collect newly appeared high-res images anywhere in the page (handles Shadow DOM & image cards)
    const pageUrls = collectLargeImageUrls(document).filter((u) => !beforeImgUrls.has(u));
    const latestUrls = latest ? collectLargeImageUrls(latest) : [];
    const merged = Array.from(new Set([...pageUrls, ...latestUrls]));
    return { markdown, imageUrls: merged };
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

  function countAttachmentPreviews() {
    const previewNodes = new Set();
    for (const sel of S().attachmentPreviewContainers || []) {
      for (const el of deepQueryAll(sel)) {
        const style = window.getComputedStyle(el);
        if (style.display !== "none" && style.visibility !== "hidden") {
          previewNodes.add(el);
        }
      }
    }
    const removeBtns = new Set();
    for (const sel of S().attachmentRemoveButtons || []) {
      for (const el of deepQueryAll(sel)) {
        if (isVisible(el)) removeBtns.add(el);
      }
    }
    return Math.max(previewNodes.size, removeBtns.size);
  }

  function isAttachmentUploading() {
    for (const sel of S().attachmentUploadingIndicators || []) {
      for (const el of deepQueryAll(sel)) {
        if (isVisible(el)) return true;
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
      if (newCount >= expectedNewCount && !uploading) {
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

    // Strategy 1: Paste files one-by-one into composer (most reliable on Quill/ProseMirror without native OS dialog)
    try {
      for (const f of files) {
        dispatchPasteFiles(composer, [f]);
        await sleep(450);
      }
      attempts.push({ strategy: "paste_single", after_count: countAttachmentPreviews() - beforeCount });
    } catch (err) {
      attempts.push({ strategy: "paste_single", error: String(err) });
    }

    await sleep(900);
    let currentNew = Math.max(0, countAttachmentPreviews() - beforeCount);

    // Strategy 2: Drag & Drop remaining files onto composer / input-area dropzone
    if (currentNew < expectedCount) {
      const remaining = files.slice(currentNew);
      const dropTarget = queryFirst(S().composerDropTargets) || composer.parentElement || composer;
      try {
        dispatchDropFiles(dropTarget, remaining);
        await sleep(1200);
        currentNew = Math.max(0, countAttachmentPreviews() - beforeCount);
        attempts.push({ strategy: "drag_drop", after_count: currentNew });
      } catch (err) {
        attempts.push({ strategy: "drag_drop", error: String(err) });
      }
    }

    // Strategy 3: Existing input[type="file"] in DOM (if present)
    if (currentNew < expectedCount) {
      const remaining = files.slice(currentNew);
      try {
        const usedInput = injectIntoFileInput(remaining);
        if (usedInput) {
          await sleep(1200);
          currentNew = Math.max(0, countAttachmentPreviews() - beforeCount);
        }
        attempts.push({ strategy: "file_input", used_input: usedInput, after_count: currentNew });
      } catch (err) {
        attempts.push({ strategy: "file_input", error: String(err) });
      }
    }

    const waitRes = await waitForAttachmentsUploaded(expectedCount, beforeCount, 35000);
    if (!waitRes.ok) {
      const reasonMsg =
        waitRes.reason === "still_uploading_timeout"
          ? `Attachment upload timed out while files were still uploading (${waitRes.detectedNew}/${expectedCount} ready).`
          : `Failed to verify uploaded attachment previews (${waitRes.detectedNew}/${expectedCount} detected). Aborted before sending so reference images are not silently omitted.`;
      warnings.push(reasonMsg);
      return {
        ok: false,
        error: reasonMsg,
        details: {
          expected_count: expectedCount,
          before_preview_count: beforeCount,
          detected_new_previews: waitRes.detectedNew,
          still_uploading: waitRes.stillUploading,
          file_inputs_found: deepQueryAll('input[type="file"]').length,
          attempts
        }
      };
    }

    return {
      ok: true,
      details: {
        expected_count: expectedCount,
        detected_new_previews: waitRes.detectedNew,
        attempts
      }
    };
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
    activeAbort = false;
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
      const extracted = extractLatestResponse(containers, new Set());
      if (!extracted.markdown && extracted.imageUrls.length === 0) {
        await sleep(3000);
      }
      const finalExtracted = extractLatestResponse(getResponseContainers(), new Set());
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

    reportProgress(jobId, "configuring_model_and_mode");
    const actualModelTier = await trySelectModelTier(job.model_tier, warnings);
    await tryActivateMode(mode, warnings);

    const beforeCount = getResponseContainers().length;
    const composer = queryFirst(S().composer) || ready.composer;

    const attachmentPayloads = Array.isArray(job.attachment_payloads) ? job.attachment_payloads : [];
    if (attachmentPayloads.length > 0) {
      const attRes = await attachFiles(composer, attachmentPayloads, warnings, jobId);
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

    const beforeImgUrls = new Set(collectLargeImageUrls(document));

    reportProgress(jobId, "submitting_prompt");
    await injectPrompt(composer, job.prompt || "");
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
        const extracted = extractLatestResponse(containers, beforeImgUrls);
        const hasNewResponse = containers.length > beforeCount || extracted.imageUrls.length > 0;

        if (hasNewResponse) {
          const isEchoOfPrompt =
            extracted.imageUrls.length === 0 &&
            extracted.markdown.trim() === promptNormalized;
          const hasPayload = !isEchoOfPrompt && (extracted.markdown.length > 0 || extracted.imageUrls.length > 0);
          const sig = `${extracted.markdown.length}:${extracted.imageUrls.length}:${extracted.markdown.slice(-80)}`;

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
                  status: "succeeded",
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
    const partial = extractLatestResponse(containers, beforeImgUrls);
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
      activeAbort = true;
      const stop = queryFirst(S().stopButton);
      if (stop) stop.click();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "RUN_JOB") {
      runJob(msg.job)
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            status: "failed",
            error: String(err && err.message ? err.message : err),
            conversation_url: location.href,
            diagnostics: collectDiagnostics()
          })
        );
      return true; // keep channel open for async response
    }
    return false;
  });
})();
