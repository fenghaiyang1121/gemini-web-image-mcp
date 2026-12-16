// Gemini Web Image Bridge - Content Script v1.5.10 (https://gemini.google.com/*)
// 设计原则：纯原子 DOM 指令（无长 while/setTimeout 轮询），所有轮询节奏由 background.js 统一驱动，
// 彻底免疫 Chrome 后台标签页 Intensive Wake Up Throttling（60秒定时器冻结）！

(() => {
  const CONTENT_VER = "1.5.10";
  if (window.__GEMINI_WEB_IMAGE_CONTENT_VER__ === CONTENT_VER) {
    return;
  }
  if (window.__GEMINI_WEB_IMAGE_MSG_LISTENER__) {
    try {
      chrome.runtime.onMessage.removeListener(window.__GEMINI_WEB_IMAGE_MSG_LISTENER__);
    } catch (_) {}
  }
  if (window.__GEMINI_WEB_IMAGE_KEEPALIVE_TIMER__) {
    clearInterval(window.__GEMINI_WEB_IMAGE_KEEPALIVE_TIMER__);
  }
  window.__GEMINI_WEB_IMAGE_CONTENT_VER__ = CONTENT_VER;

  window.__GEMINI_WEB_IMAGE_KEEPALIVE_TIMER__ = setInterval(() => {
    try {
      chrome.runtime.sendMessage({ type: "keepalive" }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }, 22000);

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirstVisible(selectors, root = document) {
    for (const sel of selectors) {
      const nodes = root.querySelectorAll(sel);
      for (const el of nodes) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function findPromptInput() {
    return queryFirstVisible([
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      "textarea[placeholder]",
    ]);
  }

  function findInputContainer() {
    return (
      queryFirstVisible([
        "input-area-v2",
        ".input-area-container",
        "fieldset.input-area-container",
        "rich-textarea",
        ".text-input-field",
      ]) || findPromptInput()
    );
  }

  function getPromptInputText(inputEl) {
    if (!inputEl) return "";
    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      return (inputEl.value || "").trim();
    }
    return (inputEl.innerText || inputEl.textContent || "").replace(/\u200B/g, "").trim();
  }

  function findSendButton() {
    // 严格在输入区范围内寻找真正的发送按钮，绝不回退全 document 误点“发送反馈”等无关按钮
    const inputEl = findPromptInput();
    const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
    const container =
      (inputEl &&
        inputEl.closest(
          "input-area-v2, .input-area-container, fieldset.input-area-container, form, .bottom-container"
        )) ||
      findInputContainer() ||
      document;

    const isValidSendBtn = (btn) => {
      if (!btn || !isVisible(btn)) return false;
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
      if (btn.classList.contains("disabled")) return false;
      const style = window.getComputedStyle(btn);
      if (style.pointerEvents === "none") return false;
      const label = `${btn.getAttribute("aria-label") || ""} ${btn.innerText || ""}`.toLowerCase();
      if (/(反馈|feedback|分享|share|复制|copy|语音|麦克风|microphone|voice|live|停止|stop)/i.test(label)) {
        return false;
      }
      // 距离输入框不应太远（防跨区域误匹配）
      if (inputRect && container === document) {
        const r = btn.getBoundingClientRect();
        if (Math.abs(r.top - inputRect.top) > 260) return false;
      }
      return true;
    };

    const selectors = [
      "button.send-button",
      'button[data-test-id="send-button"]',
      'button[aria-label="发送消息"]',
      'button[aria-label="Send message"]',
      'button[aria-label="发送"]',
      'button[aria-label="Send"]',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="提交"]',
      'button[aria-label*="Submit"]',
    ];

    for (const sel of selectors) {
      for (const el of container.querySelectorAll(sel)) {
        if (isValidSendBtn(el)) return el;
      }
    }

    const icons = container.querySelectorAll(
      'mat-icon[fonticon="send"], mat-icon[data-mat-icon-name="send"], span.google-symbols'
    );
    for (const icon of icons) {
      const txt = (icon.textContent || "").trim().toLowerCase();
      const attr = (
        icon.getAttribute("fonticon") ||
        icon.getAttribute("data-mat-icon-name") ||
        ""
      ).toLowerCase();
      if (attr === "send" || txt === "send") {
        const btn = icon.closest("button");
        if (isValidSendBtn(btn)) return btn;
      }
    }
    return null;
  }

  function getAttachmentPreviews() {
    // 扫描整个文档但严格排除聊天历史、顶栏与侧边栏，彻底避免 findInputContainer 过窄导致漏检预览图！
    const selectors = [
      "uploader-file-preview",
      "uploader-file-preview-container img",
      "file-preview-chip",
      "xap-deferred-loader-container img",
      ".file-preview",
      ".file-preview-container img",
      ".attachment-preview",
      ".image-preview",
      '[data-test-id*="image-preview"]',
      '[data-test-id*="file-preview"]',
      '[data-test-id*="attachment"]',
      "img.preview-image",
      'button[aria-label*="移除"]',
      'button[aria-label*="Remove"]',
      'button[aria-label*="Delete file"]',
      'button[aria-label*="删除文件"]',
      'button[aria-label*="取消上传"]',
      'button[aria-label*="Cancel upload"]',
    ];
    const isOutsideChatAndNav = (el) =>
      !el.closest(
        "model-response, user-query, message-content, header, nav, side-navigation, bard-sidenav, conversations-list"
      );

    const found = new Set();
    const isDomAttachedNotHidden = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden";
    };
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        // 后台页尚未重排时 rect 可能为 0，只要节点已挂载且非 display:none 即计入预览，防误判重复传图！
        if ((isVisible(el) || isDomAttachedNotHidden(el)) && isOutsideChatAndNav(el)) {
          found.add(el);
        }
      }
    }

    // 也捕获输入区附近（底部 380px 内）任何新增的 blob:/data:image 缩略图（适配 Gemini 任何新版类名）
    const inputEl = findPromptInput();
    const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
    for (const img of document.querySelectorAll('img[src^="blob:"], img[src^="data:image/"]')) {
      if (!isVisible(img) || !isOutsideChatAndNav(img)) continue;
      if (inputRect) {
        const r = img.getBoundingClientRect();
        if (Math.abs(r.top - inputRect.top) <= 380) {
          found.add(img);
        }
      } else {
        found.add(img);
      }
    }
    return Array.from(found);
  }

  function isAttachmentUploading() {
    const isOutsideChatAndNav = (el) =>
      !el.closest(
        "model-response, user-query, message-content, header, nav, side-navigation, bard-sidenav, conversations-list"
      );
    const spinners = document.querySelectorAll(
      "mat-progress-spinner, mat-progress-bar, .uploading, .upload-progress, .loading-indicator, [role='progressbar'], .spinner, .loader, svg.spinner, uploader-file-preview [aria-busy='true'], file-preview-chip [aria-busy='true']"
    );
    for (const sp of spinners) {
      if (isVisible(sp) && isOutsideChatAndNav(sp)) return true;
    }
    return false;
  }

  function closeResidualMenuOverlaysSync() {
    let closed = false;
    // 若存在无内容或菜单类 CDK 遮罩层（如未关闭的“上传和工具”下拉菜单），主动点 backdrop + Escape 清场，防拦截发送按钮
    const backdrops = Array.from(document.querySelectorAll(".cdk-overlay-backdrop")).filter(isVisible);
    for (const bd of backdrops) {
      // 若正在显示的是重要模态确认弹窗（mat-dialog），留给 dismissBlockingDialogsSync 点“好的”，不误点 backdrop
      const hasModalDialog = Array.from(
        document.querySelectorAll("mat-dialog-container, .mat-mdc-dialog-surface, [role='dialog'], [role='alertdialog']")
      ).some(isVisible);
      if (hasModalDialog) continue;
      try {
        bd.click();
        closed = true;
      } catch (_) {}
    }
    if (closed) {
      try {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      } catch (_) {}
    }
    return closed;
  }

  function clearStaleDraftAndAttachments() {
    const container = findInputContainer();
    let cleared = false;
    if (container) {
      // 点击移除按钮清掉上次失败残留的附件预览
      const removeBtns = container.querySelectorAll(
        'button[aria-label*="移除"], button[aria-label*="Remove"], button[aria-label*="Delete file"], button[aria-label*="删除文件"], uploader-file-preview button'
      );
      for (const btn of removeBtns) {
        if (isVisible(btn) && !btn.closest("model-response, user-query")) {
          try {
            btn.click();
            cleared = true;
          } catch (_) {}
        }
      }
    }
    const input = findPromptInput();
    if (input && getPromptInputText(input).length > 0) {
      try {
        input.focus();
        input.innerHTML = "";
        input.classList.add("ql-blank");
        input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        cleared = true;
      } catch (_) {}
    }
    return cleared;
  }

  function dismissBlockingDialogsSync() {
    const dialogSelectors = [
      "mat-dialog-container",
      ".mat-mdc-dialog-surface",
      ".mdc-dialog--open",
      '[role="dialog"]',
      '[role="alertdialog"]',
      ".cdk-overlay-pane",
    ];
    const clickedLabels = [];

    for (const sel of dialogSelectors) {
      const dialogs = document.querySelectorAll(sel);
      for (const dlg of dialogs) {
        if (!isVisible(dlg)) continue;
        if (dlg.querySelector("generated-image, single-image, .image-preview-container")) {
          continue;
        }
        if (
          sel === ".cdk-overlay-pane" &&
          (dlg.querySelector('[role="menu"], [role="listbox"], .mat-mdc-tooltip, .mdc-tooltip') ||
            (dlg.innerText || "").trim().length < 8)
        ) {
          continue;
        }
        const text = (dlg.innerText || "").trim();
        if (!text) continue;

        const buttons = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(isVisible);
        let confirmBtn = null;

        for (const btn of buttons) {
          const label = `${btn.innerText || ""} ${btn.getAttribute("aria-label") || ""}`.trim();
          if (
            !label ||
            /(取消|删除|移除|退出|拒绝|不同意|Cancel|Delete|Remove|Sign out|Decline)/i.test(label)
          ) {
            continue;
          }
          if (
            /^(好的|好|知道了|我明白了|明白了|同意|我同意|继续|确认|接受|确定|了解|OK|Okay|Got it|Agree|I agree|Continue|Accept|Understood|I understand|Confirm)$/i.test(
              label
            )
          ) {
            confirmBtn = btn;
            break;
          }
        }

        if (!confirmBtn) {
          for (const btn of buttons) {
            const label = (btn.innerText || "").trim();
            if (
              label.length > 0 &&
              label.length <= 16 &&
              !/(取消|删除|移除|退出|拒绝|不同意|Cancel|Delete|Remove|Decline)/i.test(label) &&
              /(好的|知道了|同意|明白|继续|接受|Got it|Agree|Continue|Accept|OK)/i.test(label)
            ) {
              confirmBtn = btn;
              break;
            }
          }
        }

        if (confirmBtn) {
          const btnText = (confirmBtn.innerText || confirmBtn.getAttribute("aria-label") || "").trim();
          confirmBtn.click();
          clickedLabels.push(btnText);
        }
      }
    }

    return clickedLabels;
  }

  function isGeneratingNow() {
    const stopBtn = queryFirstVisible([
      'button[aria-label*="停止"]',
      'button[aria-label*="Stop"]',
      "button.stop-button",
      ".stop-icon",
      'mat-icon[fonticon="stop"]',
      'mat-icon[data-mat-icon-name="stop"]',
    ]);
    if (stopBtn) return true;

    const spinners = document.querySelectorAll(
      "model-response:last-of-type mat-progress-spinner, model-response:last-of-type .loading, model-response:last-of-type .shimmer, generated-image .loading, image-loader"
    );
    for (const sp of spinners) {
      if (isVisible(sp)) return true;
    }
    return false;
  }

  function findNewChatButton() {
    const direct = queryFirstVisible([
      'button[aria-label*="发起新对话"]',
      'button[aria-label*="新对话"]',
      'button[aria-label*="New chat"]',
      'a[aria-label*="新对话"]',
      'a[aria-label*="New chat"]',
      'side-nav-action-button[data-test-id="new-chat-button"] button',
      '[data-test-id="new-chat-button"]',
    ]);
    if (direct) return direct;

    const buttons = document.querySelectorAll("button, a[role='button']");
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const text = (btn.innerText || btn.getAttribute("aria-label") || "").trim();
      if (/^(发起新对话|新对话|New chat)$/i.test(text)) {
        return btn;
      }
    }
    return null;
  }

  function getUserQueries() {
    return Array.from(document.querySelectorAll("user-query, .user-query-container"));
  }

  function getModelResponses() {
    const primary = Array.from(document.querySelectorAll("model-response"));
    if (primary.length > 0) return primary;
    return Array.from(document.querySelectorAll("message-content, [data-message-id]"));
  }

  function hasImageIntent(prompt) {
    return /(生成.*图|画一张|画一幅|绘制|插画|立绘|改成|变为|参考图|generate.*image|create.*image|draw\s|illustration|render\s.*image|picture of|photo of|based on the attached|change the)/i.test(
      prompt
    );
  }

  function tryClickImageToolSync() {
    const matchRegex =
      /(制作图片|生成图片|图片生成|创建图片|Create image|Create images|Generate image|Imagen)/i;

    const isInExcludedChrome = (el) =>
      Boolean(
        el.closest(
          "model-response, user-query, message-content, header, nav, side-navigation, bard-sidenav, conversations-list"
        )
      );

    const findVisibleChip = () => {
      const candidates = document.querySelectorAll(
        'button, [role="button"], [role="menuitem"], mat-chip, .toolbox-drawer-item-button'
      );
      for (const el of candidates) {
        if (!isVisible(el)) continue;
        if (isInExcludedChrome(el)) continue;
        const label = `${el.innerText || ""} ${el.getAttribute("aria-label") || ""}`.trim();
        if (label.length > 0 && label.length < 48 && matchRegex.test(label)) {
          return el;
        }
      }
      return null;
    };

    const existingChip = findVisibleChip();
    if (existingChip) {
      const selected =
        existingChip.getAttribute("aria-pressed") === "true" ||
        existingChip.getAttribute("aria-selected") === "true" ||
        existingChip.classList.contains("selected") ||
        existingChip.classList.contains("active");
      if (!selected) {
        existingChip.click();
      }
      return { activated: true, openedToolsMenu: false };
    }

    const inputScope = findInputContainer() || document;
    const toolsBtn = queryFirstVisible(
      [
        'button[aria-label*="工具"]',
        'button[aria-label*="Tools"]',
        "toolbox-drawer button",
      ],
      inputScope
    );
    // Carbon UI 将上传与工具合并为“上传和工具”(+)，点击它会弹出遮挡上传区的菜单且后台页易残留；
    // Carbon 模式下无需手动点该菜单，靠提示词即可原生直出 Nano Banana 3 图片！
    if (toolsBtn && !isInExcludedChrome(toolsBtn)) {
      const lbl = `${toolsBtn.getAttribute("aria-label") || ""} ${toolsBtn.innerText || ""}`;
      if (/(上传|upload|添加文件|add files)/i.test(lbl)) {
        return { activated: false, openedToolsMenu: false, skippedMergedUploadTools: true };
      }
      toolsBtn.click();
      return { activated: false, openedToolsMenu: true };
    }
    return { activated: false, openedToolsMenu: false };
  }

  function trySelectImageToolFromMenuSync() {
    const matchRegex =
      /(制作图片|生成图片|图片生成|创建图片|Create image|Create images|Generate image|Imagen)/i;
    const candidates = document.querySelectorAll(
      '.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="button"], .toolbox-drawer-item-button'
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (
        el.closest(
          "model-response, user-query, message-content, side-navigation, bard-sidenav, conversations-list"
        )
      ) {
        continue;
      }
      const label = `${el.innerText || ""} ${el.getAttribute("aria-label") || ""}`.trim();
      if (label.length > 0 && label.length < 48 && matchRegex.test(label)) {
        el.click();
        return true;
      }
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    closeResidualMenuOverlaysSync();
    return false;
  }

  function buildDataTransferFromRefs(referenceImages) {
    const dt = new DataTransfer();
    for (const ref of referenceImages) {
      const binaryStr = atob(ref.base64);
      const len = binaryStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const file = new File([bytes], ref.name || "reference.png", {
        type: ref.mimeType || "image/png",
      });
      dt.items.add(file);
    }
    return dt;
  }

  function dispatchUploadRefsSync(referenceImages, channel, inputIndex = -1) {
    const inputEl = findPromptInput();
    if (!inputEl) return { ok: false, error: "no_input" };

    const dt = buildDataTransferFromRefs(referenceImages);
    if (channel === "paste") {
      inputEl.focus();
      inputEl.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        })
      );
      return { ok: true, channel };
    }

    if (channel === "drop") {
      const dropTarget =
        inputEl.closest("input-area-v2, .input-area-container, fieldset.input-area-container") ||
        findInputContainer() ||
        inputEl;
      dropTarget.dispatchEvent(
        new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt })
      );
      dropTarget.dispatchEvent(
        new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt })
      );
      dropTarget.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })
      );
      return { ok: true, channel };
    }

    if (channel === "file_input") {
      const allInputs = Array.from(document.querySelectorAll('input[type="file"]'));
      if (allInputs.length === 0) {
        return { ok: false, error: "no_file_input", totalFileInputs: 0 };
      }
      // 优先精准命中 accept 包含 image 的图片上传 input（Gemini 中 index=1 为 image/*,video/*，避免往只收文档的 input 塞图弹报错）
      const imageInputs = allInputs.filter((fi) =>
        /(image\/|\*\/\*)/i.test(fi.getAttribute("accept") || "")
      );
      const candidates = imageInputs.length > 0 ? imageInputs : allInputs;
      const targets =
        inputIndex >= 0 && inputIndex < allInputs.length ? [allInputs[inputIndex]] : candidates;
      let triggered = 0;
      for (const fi of targets) {
        try {
          const dtEach = buildDataTransferFromRefs(referenceImages);
          fi.files = dtEach.files;
          fi.dispatchEvent(new Event("input", { bubbles: true }));
          fi.dispatchEvent(new Event("change", { bubbles: true }));
          triggered += 1;
        } catch (_) {}
      }
      return {
        ok: triggered > 0,
        channel,
        triggered,
        totalFileInputs: allInputs.length,
      };
    }

    return { ok: false, error: "unknown_channel" };
  }

  function setPromptTextSync(text) {
    const inputEl = findPromptInput();
    if (!inputEl) return { ok: false, error: "no_input" };

    inputEl.focus();
    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      inputEl.value = text;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, textLen: getPromptInputText(inputEl).length };
    }

    // 先清空旧文本
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false, null);
    } catch (_) {
      inputEl.innerHTML = "";
    }

    // 方式 1: execCommand
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (_) {
      inserted = false;
    }

    // 方式 2: ClipboardEvent('paste', text/plain)（在后台未激活标签页同样可靠触发 Quill 更新）
    if (!inserted || !getPromptInputText(inputEl)) {
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        inputEl.focus();
        inputEl.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          })
        );
      } catch (_) {}
    }

    // 方式 3: 直接构建 <p> + InputEvent 兜底
    if (!getPromptInputText(inputEl)) {
      inputEl.classList.remove("ql-blank");
      inputEl.innerHTML = "";
      for (const line of text.split("\n")) {
        const p = document.createElement("p");
        p.textContent = line || "\u200B";
        inputEl.appendChild(p);
      }
      inputEl.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        })
      );
      inputEl.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        })
      );
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      inputEl.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
    }

    return { ok: true, textLen: getPromptInputText(inputEl).length };
  }

  function clickButtonProperly(btn) {
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    btn.dispatchEvent(new PointerEvent("pointerdown", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    btn.dispatchEvent(new MouseEvent("mousedown", evInit));
    btn.dispatchEvent(new PointerEvent("pointerup", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    btn.dispatchEvent(new MouseEvent("mouseup", evInit));
    btn.click();
  }

  function trySubmitOnceSync(strategy) {
    const dismissed = dismissBlockingDialogsSync();
    const closedOverlay = closeResidualMenuOverlaysSync();
    const inputEl = findPromptInput();
    const sendBtn = findSendButton();

    if (strategy === "click" && sendBtn) {
      clickButtonProperly(sendBtn);
      return { tried: "click", foundSendBtn: true, closedOverlay, dismissed };
    }

    if (strategy === "enter" && inputEl) {
      inputEl.focus();
      inputEl.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
      inputEl.dispatchEvent(
        new KeyboardEvent("keypress", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
      inputEl.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
      return { tried: "enter", foundSendBtn: Boolean(sendBtn), closedOverlay, dismissed };
    }

    if (strategy === "nudge_click" && inputEl) {
      // 在标签页激活态下通过原生 execCommand 触活 Quill/Angular 表单脏状态，解决全新后台页填字后发送按钮不响应的问题
      inputEl.focus();
      const curText = getPromptInputText(inputEl);
      if (curText) {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(inputEl);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand("insertText", false, " ");
          document.execCommand("delete", false, null);
        } catch (_) {
          inputEl.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              cancelable: true,
              inputType: "insertText",
              data: " ",
            })
          );
        }
      }
      const retryBtn = findSendButton();
      if (retryBtn) {
        clickButtonProperly(retryBtn);
        return { tried: "nudge_click", foundSendBtn: true, closedOverlay, dismissed };
      }
    }

    if (sendBtn) {
      clickButtonProperly(sendBtn);
      return { tried: "fallback_click", foundSendBtn: true, closedOverlay, dismissed };
    }
    return { tried: "none", foundSendBtn: false, closedOverlay, dismissed };
  }

  function isLikelyGeneratedImage(img, existingSrcSet) {
    if (!img || !img.src) return false;
    const src = img.src;
    if (existingSrcSet.has(src)) return false;

    if (img.closest("user-query, uploader-file-preview, header, nav, side-navigation")) {
      return false;
    }

    const cls = `${img.className || ""} ${img.alt || ""}`.toLowerCase();
    if (/(avatar|profile|favicon|logo|emoji|spinner|bard-avatar)/i.test(cls)) {
      return false;
    }
    if (/=s(16|24|32|36|40|48|64|72|80|96)(-|$)/i.test(src)) {
      return false;
    }
    if (src.endsWith(".svg") || src.startsWith("data:image/svg")) {
      return false;
    }

    if (!img.complete) return false;
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (nw < 256 || nh < 256) return false;

    const inGenContainer = Boolean(
      img.closest("generated-image, single-image, .generated-image, model-response, message-content")
    );
    const isGoogleImg =
      src.includes("googleusercontent.com") ||
      src.startsWith("blob:") ||
      src.startsWith("data:image/");

    return inGenContainer && isGoogleImg;
  }

  function collectCandidateImages(prevResponseCount, existingSrcSet) {
    const responses = getModelResponses();
    const newResponses = responses.slice(prevResponseCount);
    const seen = new Set();
    const results = [];

    const scanRoot = (root) => {
      const imgs = root.querySelectorAll("generated-image img, single-image img, img");
      for (const img of imgs) {
        if (isLikelyGeneratedImage(img, existingSrcSet) && !seen.has(img.src)) {
          seen.add(img.src);
          results.push(img);
        }
      }
    };

    if (newResponses.length > 0) {
      for (const r of newResponses) scanRoot(r);
    }
    if (results.length === 0) {
      const containers = document.querySelectorAll("generated-image, single-image");
      for (const c of containers) scanRoot(c);
    }

    return results;
  }

  function extractLatestResponseText(prevResponseCount) {
    const responses = getModelResponses();
    const newResponses = responses.slice(prevResponseCount);
    if (newResponses.length === 0) return "";
    return newResponses
      .map((el) => (el.innerText || "").trim())
      .filter(Boolean)
      .join("\n\n");
  }

  async function readInlineImageBase64(url) {
    if (url.startsWith("data:image/")) {
      const idx = url.indexOf(",");
      return idx >= 0 ? url.slice(idx + 1) : url;
    }
    if (url.startsWith("blob:")) {
      const resp = await fetch(url);
      const blob = await resp.blob();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const dataUrl = String(reader.result || "");
          const idx = dataUrl.indexOf(",");
          resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
        };
        reader.onerror = () => reject(new Error("读取 blob 图片失败"));
        reader.readAsDataURL(blob);
      });
    }
    return null;
  }

  function snapshotBaseline() {
    const existingSrcs = Array.from(document.querySelectorAll("img"))
      .map((img) => img.src)
      .filter(Boolean);
    return {
      prevUserQueryCount: getUserQueries().length,
      prevResponseCount: getModelResponses().length,
      existingSrcs,
      attachmentPreviewCount: getAttachmentPreviews().length,
    };
  }

  function extractChatIdFromElement(el) {
    if (!el) return "";
    const href = el.getAttribute("href") || "";
    const m = href.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
    if (m) return m[1];
    const jslog = el.getAttribute("jslog") || "";
    const m2 = jslog.match(/c_([a-zA-Z0-9_-]{6,})/);
    if (m2) return m2[1];
    const dataId = el.getAttribute("data-test-id") || el.id || "";
    return dataId;
  }

  function findSidebarConversationElements() {
    // 兼容 Gemini 2025/2026 多种侧边栏历史对话容器结构
    const selectors = [
      'conversations-list a[href*="/app/"]',
      'conversations-list [data-test-id="conversation"]',
      'side-navigation-content a[href*="/app/"]',
      'bard-sidenav a[href*="/app/"]',
      '.conversations-container a[href*="/app/"]',
      '.conversation-items-container [role="button"]',
      'a.conversation[href*="/app/"]',
      'div.conversation[role="button"]',
    ];
    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter((el) => {
        if (!isVisible(el)) return false;
        const txt = (el.innerText || "").trim();
        if (!txt || /^(发起新对话|新对话|New chat|Gems|探索 Gem|Explore Gems)$/i.test(txt)) {
          return false;
        }
        return true;
      });
      if (nodes.length > 0) return nodes;
    }
    return [];
  }

  function ensureSidebarExpandedSync() {
    if (findSidebarConversationElements().length > 0) {
      return { expanded: true, clickedMenu: false };
    }
    const menuBtn = queryFirstVisible([
      'button[data-test-id="side-nav-menu-button"]',
      'button[aria-label*="主菜单"]',
      'button[aria-label*="Main menu"]',
      'button[aria-label*="展开菜单"]',
      'button[aria-label*="Expand menu"]',
      'mat-icon[fonticon="menu"]',
    ]);
    if (menuBtn) {
      const btn = menuBtn.tagName === "BUTTON" ? menuBtn : menuBtn.closest("button");
      if (btn) {
        btn.click();
        return { expanded: false, clickedMenu: true };
      }
    }
    return { expanded: false, clickedMenu: false };
  }

  function listSidebarChatsSync() {
    const nodes = findSidebarConversationElements();
    const seen = new Set();
    const chats = [];
    for (const el of nodes) {
      const title = (el.innerText || el.getAttribute("aria-label") || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)[0] || "(无标题)";
      const chatId = extractChatIdFromElement(el) || `idx_${chats.length + 1}`;
      const href = el.getAttribute("href") || "";
      const key = `${chatId}::${title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chats.push({
        index: chats.length + 1,
        chatId,
        title,
        href,
      });
    }
    return { ok: true, count: chats.length, chats };
  }

  function openChatItemMenuSync(targetChatId, targetTitle) {
    const nodes = findSidebarConversationElements();
    let targetEl = null;
    for (const el of nodes) {
      const cid = extractChatIdFromElement(el);
      const title = (el.innerText || el.getAttribute("aria-label") || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)[0] || "";
      if (targetChatId && !targetChatId.startsWith("idx_") && cid === targetChatId) {
        targetEl = el;
        break;
      }
      if (targetTitle && title === targetTitle) {
        targetEl = el;
        break;
      }
    }
    if (!targetEl) {
      return { ok: false, error: "not_found" };
    }

    targetEl.scrollIntoView({ block: "center" });
    const row =
      targetEl.closest(".conversation-items-container > *, .conversation-item, li, [role='listitem']") ||
      targetEl.parentElement ||
      targetEl;

    // 触发 hover 让三点操作按钮显现
    for (const evName of ["pointerenter", "mouseenter", "mouseover"]) {
      targetEl.dispatchEvent(new MouseEvent(evName, { bubbles: true }));
      row.dispatchEvent(new MouseEvent(evName, { bubbles: true }));
    }

    const findActionBtn = (scope) => {
      if (!scope) return null;
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]'));
      for (const b of btns) {
        if (b === targetEl) continue;
        const label = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-test-id") || ""} ${b.innerText || ""}`;
        if (/(更多|选项|操作|More|options|actions-menu|more_vert)/i.test(label)) {
          return b;
        }
      }
      return null;
    };

    const actionBtn =
      findActionBtn(row) ||
      findActionBtn(row.parentElement) ||
      (targetEl.nextElementSibling && findActionBtn(targetEl.nextElementSibling.parentElement));

    if (!actionBtn) {
      return { ok: false, error: "menu_btn_not_found" };
    }
    actionBtn.click();
    return { ok: true };
  }

  function clickDeleteInOpenMenuSync() {
    const menuItems = Array.from(
      document.querySelectorAll(
        '.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], mat-menu button, [data-test-id="delete-button"]'
      )
    ).filter(isVisible);
    for (const item of menuItems) {
      const label = `${item.innerText || ""} ${item.getAttribute("aria-label") || ""} ${item.getAttribute("data-test-id") || ""}`.trim();
      if (/^(删除|Delete)$/i.test((item.innerText || "").trim()) || /delete-button/i.test(label)) {
        item.click();
        return { ok: true, label };
      }
    }
    return { ok: false, error: "delete_menu_item_not_found" };
  }

  function clickConfirmDeleteDialogSync() {
    const dialogs = Array.from(
      document.querySelectorAll('mat-dialog-container, .mat-mdc-dialog-surface, [role="dialog"], [role="alertdialog"]')
    ).filter(isVisible);
    for (const dlg of dialogs) {
      const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(isVisible);
      for (const b of btns) {
        const txt = (b.innerText || b.getAttribute("aria-label") || "").trim();
        const tid = b.getAttribute("data-test-id") || "";
        if (/^(删除|确认删除|Delete|Confirm)$/i.test(txt) || /confirm-button/i.test(tid)) {
          b.click();
          return { ok: true, label: txt || tid };
        }
      }
    }
    return { ok: false, error: "confirm_dialog_not_found" };
  }

  function probeDom() {
    const input = findPromptInput();
    const sendBtn = findSendButton();
    const newChatBtn = findNewChatButton();
    const responses = getModelResponses();
    const userQueries = getUserQueries();
    const previews = getAttachmentPreviews();
    const fileInputs = document.querySelectorAll('input[type="file"]');
    const allImgs = Array.from(
      document.querySelectorAll("model-response img, generated-image img, single-image img")
    );
    const largeImgs = allImgs.filter((i) => (i.naturalWidth || 0) >= 256);

    const overlayTexts = Array.from(
      document.querySelectorAll(".cdk-overlay-pane, [role='dialog'], [role='alertdialog']")
    )
      .filter(isVisible)
      .map((el) => (el.innerText || "").trim().slice(0, 180))
      .filter(Boolean);

    const snackbarTexts = Array.from(
      document.querySelectorAll(
        "mat-snack-bar-container, .mdc-snackbar, [role='alert'], [role='status'], .error-message, .upload-error"
      )
    )
      .filter(isVisible)
      .map((el) => (el.innerText || "").trim().slice(0, 220))
      .filter(Boolean);

    const hasOverlayBackdrop = Array.from(document.querySelectorAll(".cdk-overlay-backdrop")).some(isVisible);

    let sendButtonHitTest = null;
    if (sendBtn) {
      const r = sendBtn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      sendButtonHitTest = {
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        hitInsideSendBtn: Boolean(topEl && (topEl === sendBtn || sendBtn.contains(topEl))),
        topElement: topEl
          ? `${topEl.tagName.toLowerCase()}.${String(topEl.className || "").slice(0, 80)}[${topEl.getAttribute("aria-label") || ""}]`
          : null,
      };
    }

    const attachmentPreviewDetails = previews.slice(0, 8).map((el) => ({
      tag: el.tagName.toLowerCase(),
      ariaLabel: el.getAttribute("aria-label") || "",
      text: (el.innerText || "").trim().slice(0, 80),
      srcPrefix: el.tagName === "IMG" ? String(el.src || "").slice(0, 60) : "",
      naturalSize: el.tagName === "IMG" ? [el.naturalWidth || 0, el.naturalHeight || 0] : null,
    }));

    let recentUploadResources = [];
    try {
      recentUploadResources = performance
        .getEntriesByType("resource")
        .filter((e) => /upload|content-push/i.test(e.name || ""))
        .slice(-6)
        .map((e) => ({
          url: String(e.name || "").slice(0, 100),
          status: typeof e.responseStatus === "number" ? e.responseStatus : null,
          durationMs: Math.round(e.duration || 0),
        }));
    } catch (_) {}

    const fileInputDetails = Array.from(fileInputs).map((fi, idx) => ({
      index: idx,
      accept: fi.getAttribute("accept") || "",
      name: fi.getAttribute("name") || "",
      id: fi.id || "",
      multiple: Boolean(fi.multiple),
      parentTag: fi.parentElement ? fi.parentElement.tagName.toLowerCase() : "",
    }));

    const inputScope =
      (input && input.closest("input-area-v2, .input-area-container, fieldset.input-area-container")) ||
      findInputContainer();
    const inputAreaButtons = inputScope
      ? Array.from(inputScope.querySelectorAll("button"))
          .filter(isVisible)
          .slice(0, 12)
          .map((b) => ({
            ariaLabel: b.getAttribute("aria-label") || "",
            text: (b.innerText || "").trim().slice(0, 30),
            disabled: Boolean(b.disabled),
            ariaDisabled: b.getAttribute("aria-disabled"),
            classes: String(b.className || "").slice(0, 160),
          }))
      : [];

    return {
      contentVersion: CONTENT_VER,
      url: location.href,
      title: document.title,
      loggedInLikely: Boolean(input) && !location.hostname.includes("accounts.google.com"),
      foundPromptInput: Boolean(input),
      promptInputTag: input ? `${input.tagName.toLowerCase()}.${input.className}` : null,
      promptInputTextPreview: getPromptInputText(input).slice(0, 80),
      foundSendButton: Boolean(sendBtn),
      sendButtonInfo: sendBtn
        ? {
            tag: sendBtn.tagName.toLowerCase(),
            className: String(sendBtn.className || "").slice(0, 220),
            ariaLabel: sendBtn.getAttribute("aria-label") || "",
            disabled: Boolean(sendBtn.disabled),
            ariaDisabled: sendBtn.getAttribute("aria-disabled"),
          }
        : null,
      inputAreaButtons,
      overlayTexts,
      snackbarTexts,
      hasOverlayBackdrop,
      sendButtonHitTest,
      attachmentPreviewDetails,
      recentUploadResources,
      foundNewChatButton: Boolean(newChatBtn),
      attachmentPreviewCount: previews.length,
      isAttachmentUploading: isAttachmentUploading(),
      fileInputCount: fileInputs.length,
      fileInputDetails,
      userQueryCount: userQueries.length,
      modelResponseCount: responses.length,
      existingLargeImageCount: largeImgs.length,
      isGeneratingNow: isGeneratingNow(),
    };
  }

  const msgListener = (message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    try {
      if (message.type === "step_expand_sidebar") {
        dismissBlockingDialogsSync();
        sendResponse(ensureSidebarExpandedSync());
        return;
      }

      if (message.type === "step_list_chats") {
        sendResponse(listSidebarChatsSync());
        return;
      }

      if (message.type === "step_open_chat_menu") {
        sendResponse(openChatItemMenuSync(message.chatId || "", message.title || ""));
        return;
      }

      if (message.type === "step_click_delete_menu") {
        sendResponse(clickDeleteInOpenMenuSync());
        return;
      }

      if (message.type === "step_confirm_delete") {
        sendResponse(clickConfirmDeleteDialogSync());
        return;
      }

      if (message.type === "probe_dom") {
        sendResponse(probeDom());
        return;
      }

      if (message.type === "step_check_ready") {
        const dismissed = dismissBlockingDialogsSync();
        const input = findPromptInput();
        const staleDraft =
          Boolean(input && getPromptInputText(input).length > 0) || getAttachmentPreviews().length > 0;
        sendResponse({
          ready: Boolean(input),
          staleDraft,
          dismissed,
          url: location.href,
        });
        return;
      }

      if (message.type === "step_clear_draft") {
        const cleared = clearStaleDraftAndAttachments();
        sendResponse({ ok: true, cleared, previewCount: getAttachmentPreviews().length });
        return;
      }

      if (message.type === "step_baseline") {
        sendResponse(snapshotBaseline());
        return;
      }

      if (message.type === "step_enable_image_tool") {
        dismissBlockingDialogsSync();
        sendResponse(tryClickImageToolSync());
        return;
      }

      if (message.type === "step_select_image_tool_menu") {
        const activated = trySelectImageToolFromMenuSync();
        dismissBlockingDialogsSync();
        sendResponse({ activated });
        return;
      }

      if (message.type === "step_upload_refs") {
        dismissBlockingDialogsSync();
        sendResponse(
          dispatchUploadRefsSync(
            message.referenceImages || [],
            message.channel || "paste",
            typeof message.inputIndex === "number" ? message.inputIndex : -1
          )
        );
        return;
      }

      if (message.type === "step_check_upload") {
        const dismissed = dismissBlockingDialogsSync();
        const existingSrcs = Array.from(document.querySelectorAll("img"))
          .map((img) => img.src)
          .filter(Boolean);
        sendResponse({
          previewCount: getAttachmentPreviews().length,
          isUploading: isAttachmentUploading(),
          foundSendButton: Boolean(findSendButton()),
          existingSrcs,
          dismissed,
        });
        return;
      }

      if (message.type === "step_set_prompt") {
        dismissBlockingDialogsSync();
        let finalPrompt = String(message.prompt || "").trim();
        if (!message.toolActivated && !hasImageIntent(finalPrompt)) {
          finalPrompt = `Generate an image: ${finalPrompt}`;
        }
        sendResponse(setPromptTextSync(finalPrompt));
        return;
      }

      if (message.type === "step_try_submit") {
        sendResponse(trySubmitOnceSync(message.strategy || "click"));
        return;
      }

      if (message.type === "step_check_submitted") {
        const dismissed = dismissBlockingDialogsSync();
        const input = findPromptInput();
        const inputCleared = !input || getPromptInputText(input).length === 0;
        const queryAdded = getUserQueries().length > (message.prevUserQueryCount || 0);
        const respAdded = getModelResponses().length > (message.prevResponseCount || 0);
        const generating = isGeneratingNow();
        const urlChangedToChat =
          Boolean(message.startedAtRootApp) &&
          /^https:\/\/gemini\.google\.com\/app\/[a-zA-Z0-9_-]{6,}/.test(location.href);
        sendResponse({
          submitted: queryAdded || respAdded || generating || inputCleared || urlChangedToChat,
          queryAdded,
          respAdded,
          generating,
          inputCleared,
          urlChangedToChat,
          isUploading: isAttachmentUploading(),
          foundSendButton: Boolean(findSendButton()),
          dismissed,
        });
        return;
      }

      if (message.type === "step_poll_generation") {
        const dismissed = dismissBlockingDialogsSync();
        const prevResponseCount = message.prevResponseCount || 0;
        const existingSrcSet = new Set(message.existingSrcs || []);
        const generating = isGeneratingNow();
        const candidateImgs = collectCandidateImages(prevResponseCount, existingSrcSet);
        const replyText = extractLatestResponseText(prevResponseCount);
        sendResponse({
          generating,
          imageCount: candidateImgs.length,
          imageUrls: candidateImgs.map((i) => i.src),
          replyText,
          dismissed,
        });
        return;
      }

      if (message.type === "step_extract_images") {
        const prevResponseCount = message.prevResponseCount || 0;
        const existingSrcSet = new Set(message.existingSrcs || []);
        const candidateImgs = collectCandidateImages(prevResponseCount, existingSrcSet);
        const replyText = extractLatestResponseText(prevResponseCount);

        Promise.all(
          candidateImgs.map(async (img) => ({
            url: img.src,
            width: img.naturalWidth,
            height: img.naturalHeight,
            alt: img.alt || "",
            inlineBase64: await readInlineImageBase64(img.src),
          }))
        )
          .then((serialized) => sendResponse({ ok: true, images: serialized, responseText: replyText }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
      }
    } catch (err) {
      sendResponse({ ok: false, error: `content.js 原子指令异常: ${err.message}` });
    }
  };

  window.__GEMINI_WEB_IMAGE_MSG_LISTENER__ = msgListener;
  chrome.runtime.onMessage.addListener(msgListener);
})();
