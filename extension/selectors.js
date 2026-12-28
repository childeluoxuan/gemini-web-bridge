/* Centralized DOM selectors & keyword tables for gemini.google.com.
 * When Google updates the Gemini web UI, update selectors here first.
 */
(function () {
  globalThis.GEMINI_BRIDGE_SELECTORS = {
    composer: [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[aria-label*="Gemini"]',
      '[contenteditable="true"][aria-label]'
    ],
    sendButton: [
      'button.send-button:not([disabled])',
      'button[aria-label*="Send"]:not([disabled])',
      'button[aria-label*="发送"]:not([disabled])',
      'button[aria-label*="Submit"]:not([disabled])',
      'button[mattooltip*="Send"]:not([disabled])',
      'button[mattooltip*="发送"]:not([disabled])'
    ],
    stopButton: [
      'button[aria-label*="Stop"]',
      'button[aria-label*="停止"]',
      'button.stop-button',
      'button[mattooltip*="Stop"]',
      'button[mattooltip*="停止"]'
    ],
    loadingIndicators: [
      'chat-loading-animation',
      'mat-progress-bar',
      '.thinking-indicator',
      '[aria-busy="true"]',
      'model-response .loading',
      '.image-generation-loading'
    ],
    newChatButton: [
      'a[href="/app"]',
      'button[aria-label*="New chat"]',
      'button[aria-label*="新对话"]',
      'button[aria-label*="发起新对话"]'
    ],
    modelPickerButton: [
      '[data-test-id="bard-mode-menu-button"]',
      'button[aria-label*="model"]',
      'button[aria-label*="Model"]',
      'button[aria-label*="模型"]',
      'bard-mode-switcher button'
    ],
    menuItemSelectors: [
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '[role="option"]',
      'button.mat-mdc-menu-item',
      '.mat-mdc-menu-content button'
    ],
    defaultModelTierFallback: ["helium_medium", "neon_medium"],
    modelTierKeywords: {
      helium_medium: ["氦中", "helium 中", "helium medium", "helium", "氦"],
      neon_medium: ["neon中", "neon 中", "neon medium", "neon 4 中", "氖中", "neon", "氖"],
      hydrogen_medium: ["氢中", "hydrogen 中", "hydrogen medium", "hydrogen 4 中", "hydrogen", "氢"],
      fast: ["fast", "flash", "快速", "极速", "2.0 flash", "2.5 flash", "helium", "氦"],
      helium: ["helium", "氦"],
      neon: ["neon", "氖"],
      carbon: ["carbon", "碳"],
      hydrogen: ["hydrogen", "氢"],
      thinking: ["thinking", "推理", "思考", "deep think", "carbon", "碳"],
      pro: ["pro", "advanced", "专业", "2.5 pro", "3 pro", "neon", "氖"]
    },
    toolsMenuButton: [
      'button[aria-label*="Tools"]',
      'button[aria-label*="工具"]',
      'toolbox-drawer button',
      'button[data-test-id*="toolbox"]',
      'button[aria-label*="Add"]',
      'button[aria-label*="添加"]',
      'button[aria-label*="更多"]'
    ],
    deepResearchKeywords: [
      "deep research",
      "深度研究",
      "深度调研"
    ],
    deepResearchStartKeywords: [
      "start research",
      "开始研究",
      "开始调研",
      "begin research"
    ],
    imageModeKeywords: [
      "create image",
      "imagen",
      "generate image",
      "生成图片",
      "图像生成",
      "创建图片",
      "画图"
    ],
    responseContainers: [
      'model-response',
      'structured-content-container',
      'message-content',
      '.markdown-main-panel',
      '[id^="model-response-message-content"]',
      '[data-message-author-role="model"]',
      '[data-test-id*="model-response"]',
      '.response-container',
      '.model-response-text'
    ],
    responseBodyInsideContainer: [
      '.markdown-main-panel',
      '.markdown',
      'message-content',
      '.model-response-text',
      '.response-content'
    ],
    generatedImages: [
      'generated-image img',
      'single-image img',
      '.generated-image img',
      'img[src*="googleusercontent.com"]',
      'img[src*="ggpht.com"]',
      'img[src^="blob:"]',
      'img[src^="data:image/"]'
    ],
    fileInputs: [
      'input[type="file"]'
    ],
    composerDropTargets: [
      'input-area-v2',
      '.input-area-container',
      'rich-textarea',
      'form'
    ],
    attachmentPreviewContainers: [
      'uploader-file-preview',
      'file-preview',
      '.file-preview',
      '.file-preview-container',
      '[data-test-id*="image-preview"]',
      '[data-test-id*="file-preview"]',
      'input-area-v2 img[src^="blob:"]',
      'input-area-v2 img[src^="data:image/"]',
      'input-area-v2 img[src*="googleusercontent.com"]'
    ],
    attachmentRemoveButtons: [
      'uploader-file-preview button',
      'file-preview button',
      'input-area-v2 button[aria-label*="Remove"]',
      'input-area-v2 button[aria-label*="Delete"]',
      'input-area-v2 button[aria-label*="移除"]',
      'input-area-v2 button[aria-label*="删除"]',
      'input-area-v2 button[aria-label*="取消"]'
    ],
    attachmentChipFilenamePattern: /\.(png|jpe?g|webp|gif|bmp|avif|heic|pdf|txt|md)(\s|$)/i,
    attachmentUploadingIndicators: [
      'uploader-file-preview mat-progress-spinner',
      'uploader-file-preview mat-progress-bar',
      'uploader-file-preview [aria-busy="true"]',
      'file-preview mat-progress-spinner',
      'file-preview mat-progress-bar',
      'input-area-v2 mat-progress-spinner',
      'input-area-v2 mat-progress-bar',
      'input-area-v2 [aria-label*="Uploading"]',
      'input-area-v2 [aria-label*="上传中"]',
      '[aria-label*="Uploading"]',
      '[aria-label*="上传中"]',
      'mat-progress-spinner',
      'mat-spinner',
      '[role="progressbar"]'
    ],
    blockedTextPatterns: [
      /verify\s+you\s+are\s+human/i,
      /unusual\s+traffic/i,
      /complete\s+the\s+captcha/i,
      /i'm\s+not\s+a\s+robot/i,
      /人机身份验证/,
      /异常流量/,
      /请完成验证/,
      /sign\s+in\s+to\s+continue/i,
      /登录以继续/
    ],
    captchaSelectors: [
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="turnstile"]',
      '#captcha-form',
      '.g-recaptcha'
    ]
  };
})();
