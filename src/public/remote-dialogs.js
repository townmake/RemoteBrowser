(function (global) {
  function el(html) {
    const wrap = document.createElement("div");
    wrap.innerHTML = html.trim();
    return wrap.firstElementChild;
  }

  const BUTTON_NAMES = ["left", "middle", "right"];

  global.installRemotePointer = function installRemotePointer({ canvas, sendEvent, onPointerDown }) {
    let lastHoverAt = 0;
    let dragging = false;
    let lastClickAt = 0;
    let lastClickX = 0;
    let lastClickY = 0;
    let clickCount = 1;

    function modifiersOf(e) {
      return { alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey };
    }
    function coords(e) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    }

    canvas.addEventListener("pointerdown", (e) => {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      e.preventDefault();
      dragging = true;
      const { x, y } = coords(e);
      const now = performance.now();
      if (now - lastClickAt < 400 && Math.hypot(x - lastClickX, y - lastClickY) < 8) {
        clickCount = Math.min(clickCount + 1, 3);
      } else {
        clickCount = 1;
      }
      lastClickAt = now;
      lastClickX = x;
      lastClickY = y;
      if (onPointerDown) onPointerDown(e);
      sendEvent({
        type: "mouseDown",
        x,
        y,
        button: BUTTON_NAMES[e.button] || "left",
        buttons: e.buttons || 1,
        clickCount,
        modifiers: modifiersOf(e),
      });
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!dragging && !e.buttons) {
        const now = performance.now();
        if (now - lastHoverAt < 24) return;
        lastHoverAt = now;
      }
      const { x, y } = coords(e);
      sendEvent({
        type: "mouseMove",
        x,
        y,
        button: e.buttons & 1 ? "left" : "none",
        buttons: e.buttons,
        modifiers: modifiersOf(e),
      });
    });
    function endPointer(e) {
      if (!dragging && e.type === "pointercancel") return;
      dragging = false;
      e.preventDefault();
      const { x, y } = coords(e);
      sendEvent({
        type: "mouseUp",
        x,
        y,
        button: BUTTON_NAMES[e.button] || "left",
        buttons: e.buttons,
        clickCount,
        modifiers: modifiersOf(e),
      });
      try {
        if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    canvas.addEventListener("pointerup", endPointer);
    canvas.addEventListener("pointercancel", endPointer);
  };

  global.installRemoteDialogs = function installRemoteDialogs({ uploadUrl, send }) {
    if (!document.getElementById("br-dialog-style")) {
      const style = document.createElement("style");
      style.id = "br-dialog-style";
      style.textContent = `
        #br-dialog-mask {
          display: none; position: fixed; inset: 0; z-index: 80;
          background: #0009; place-content: center; padding: 24px;
        }
        #br-dialog-mask.open { display: grid; }
        #br-dialog {
          width: min(440px, 100%); background: #1c1c1e; color: #e4e4e7;
          border-radius: 12px; padding: 20px 20px 16px; box-shadow: 0 16px 48px #0008;
          font-family: inherit;
        }
        #br-dialog h3 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
        #br-dialog p { margin: 0 0 14px; font-size: 13px; color: #a1a1aa; line-height: 1.5; white-space: pre-wrap; }
        #br-dialog input[type="text"] {
          width: 100%; height: 36px; margin: 0 0 14px; padding: 0 10px;
          border: 0; border-radius: 8px; background: #2c2c2e; color: #e4e4e7; font-size: 14px;
        }
        #br-dialog .drop {
          border: 1px dashed #3f3f46; border-radius: 10px; padding: 18px 12px;
          text-align: center; color: #a1a1aa; font-size: 13px; margin-bottom: 14px; cursor: pointer;
        }
        #br-dialog .drop.over { border-color: #3b82f6; background: #3b82f61a; color: #e4e4e7; }
        #br-dialog .names { font-size: 12px; color: #d4d4d8; margin: -8px 0 14px; word-break: break-all; }
        #br-dialog .row { display: flex; justify-content: flex-end; gap: 8px; }
        #br-dialog button {
          border: 0; border-radius: 8px; padding: 8px 14px; font-size: 13px; cursor: pointer;
        }
        #br-dialog .ghost { background: #2c2c2e; color: #e4e4e7; }
        #br-dialog .primary { background: #3b82f6; color: #fff; }
        #br-dialog button:disabled { opacity: 0.5; cursor: default; }
      `;
      document.head.appendChild(style);
    }

    const mask = el('<div id="br-dialog-mask"></div>');
    document.body.appendChild(mask);
    const fileInput = el('<input type="file" hidden />');
    document.body.appendChild(fileInput);

    let mode = null;
    let chooserId = null;
    let selectedFiles = [];

    function closeMask() {
      mode = null;
      chooserId = null;
      selectedFiles = [];
      fileInput.value = "";
      mask.classList.remove("open");
      mask.innerHTML = "";
    }

    function renderFileDialog(multiple) {
      mask.innerHTML = "";
      const box = el(`
        <div id="br-dialog">
          <h3>从这台电脑选择文件</h3>
          <p>远程页面需要上传内容。请在本地选择图片或文件，系统会传到远程 Chrome 里，不会打开服务器上的系统对话框。</p>
          <div class="drop" id="br-drop">点击选择，或把文件拖到这里</div>
          <div class="names" id="br-names"></div>
          <div class="row">
            <button type="button" class="ghost" id="br-cancel">取消</button>
            <button type="button" class="primary" id="br-ok">传到远程页面</button>
          </div>
        </div>`);
      mask.appendChild(box);
      mask.classList.add("open");
      fileInput.multiple = !!multiple;
      const names = box.querySelector("#br-names");
      const ok = box.querySelector("#br-ok");
      const drop = box.querySelector("#br-drop");
      ok.disabled = true;

      function setFiles(list) {
        selectedFiles = [...list];
        names.textContent = selectedFiles.length
          ? selectedFiles.map((f) => f.name).join("、")
          : "";
        ok.disabled = selectedFiles.length === 0;
      }

      drop.addEventListener("click", () => fileInput.click());
      box.querySelector("#br-cancel").addEventListener("click", () => {
        if (chooserId) send({ type: "file-chooser-cancel", id: chooserId });
        closeMask();
      });
      ok.addEventListener("click", () => uploadSelected());
      ["dragenter", "dragover"].forEach((type) => {
        drop.addEventListener(type, (e) => {
          e.preventDefault();
          drop.classList.add("over");
        });
      });
      drop.addEventListener("dragleave", () => drop.classList.remove("over"));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        if (e.dataTransfer?.files?.length) setFiles(e.dataTransfer.files);
      });
      fileInput.onchange = () => {
        if (fileInput.files?.length) setFiles(fileInput.files);
      };
    }

    async function uploadSelected() {
      if (!chooserId || !selectedFiles.length) return;
      const ok = mask.querySelector("#br-ok");
      const cancel = mask.querySelector("#br-cancel");
      if (ok) ok.disabled = true;
      if (cancel) cancel.disabled = true;
      if (ok) ok.textContent = "正在传到远程…";
      const body = new FormData();
      body.append("chooserId", chooserId);
      for (const file of selectedFiles) body.append("file", file, file.name);
      try {
        const res = await fetch(uploadUrl, { method: "POST", body });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "上传失败");
        closeMask();
      } catch (err) {
        const p = mask.querySelector("p");
        if (p) p.textContent = err.message || "上传失败";
        if (ok) {
          ok.disabled = false;
          ok.textContent = "传到远程页面";
        }
        if (cancel) cancel.disabled = false;
      }
    }

    function renderJsDialog(msg) {
      mask.innerHTML = "";
      const isPrompt = msg.dialogType === "prompt";
      const isAlert = msg.dialogType === "alert";
      const box = el(`
        <div id="br-dialog">
          <h3>${isAlert ? "页面提示" : msg.dialogType === "confirm" ? "页面确认" : "页面输入"}</h3>
          <p></p>
          ${isPrompt ? '<input type="text" id="br-prompt" />' : ""}
          <div class="row">
            ${isAlert ? "" : '<button type="button" class="ghost" id="br-cancel">取消</button>'}
            <button type="button" class="primary" id="br-ok">确定</button>
          </div>
        </div>`);
      box.querySelector("p").textContent = msg.message || "";
      const promptInput = box.querySelector("#br-prompt");
      if (promptInput) promptInput.value = msg.defaultPrompt || "";
      mask.appendChild(box);
      mask.classList.add("open");
      const finish = (accept) => {
        send({
          type: "js-dialog-result",
          accept,
          promptText: promptInput ? promptInput.value : "",
        });
        closeMask();
      };
      box.querySelector("#br-ok").addEventListener("click", () => finish(true));
      box.querySelector("#br-cancel")?.addEventListener("click", () => finish(false));
    }

    function onWindowDrag(e) {
      if (mode !== "file") return;
      if (e.type === "dragover" || e.type === "dragenter") e.preventDefault();
      if (e.type === "drop") {
        e.preventDefault();
        if (e.dataTransfer?.files?.length) {
          selectedFiles = [...e.dataTransfer.files];
          const names = mask.querySelector("#br-names");
          const ok = mask.querySelector("#br-ok");
          if (names) names.textContent = selectedFiles.map((f) => f.name).join("、");
          if (ok) ok.disabled = false;
        }
      }
    }
    document.addEventListener("dragover", onWindowDrag);
    document.addEventListener("drop", onWindowDrag);

    return {
      handleMessage(msg) {
        if (msg.type === "file-chooser") {
          mode = "file";
          chooserId = msg.id;
          selectedFiles = [];
          renderFileDialog(msg.multiple);
          return true;
        }
        if (msg.type === "js-dialog") {
          mode = "js";
          renderJsDialog(msg);
          return true;
        }
        return false;
      },
    };
  };

  global.installExtPopup = function installExtPopup({ send }) {
    if (!document.getElementById("br-ext-popup-style")) {
      const style = document.createElement("style");
      style.id = "br-ext-popup-style";
      style.textContent = `
        #br-ext-popup {
          display: none; position: absolute; top: 12px; right: 12px; z-index: 40;
          width: 400px; max-width: calc(100% - 24px);
          background: #fff; border-radius: 12px; overflow: visible;
          box-shadow: 0 16px 48px #0006; color: #222;
        }
        #br-ext-popup.open { display: flex; flex-direction: column; }
        #br-ext-popup .bar {
          display: flex; align-items: center; justify-content: space-between;
          padding: 6px 8px 6px 12px; background: #1c1c1e; color: #e4e4e7; font-size: 12px;
        }
        #br-ext-popup .bar button {
          border: 0; background: transparent; color: #e4e4e7; font-size: 18px;
          width: 28px; height: 28px; border-radius: 8px; cursor: pointer;
        }
        #br-ext-popup .bar button:hover { background: #2c2c2e; }
        #br-ext-popup canvas {
          width: 100%; height: 560px; display: block; background: #fff;
          touch-action: none; user-select: none; outline: none;
        }
      `;
      document.head.appendChild(style);
    }
    const box = el(`
      <div id="br-ext-popup">
        <div class="bar"><span>插件</span><button type="button" id="br-ext-popup-x" title="关闭">×</button></div>
        <canvas id="br-ext-popup-screen" tabindex="0"></canvas>
      </div>`);
    const stage = document.getElementById("stage") || document.body;
    if (getComputedStyle(stage).position === "static") stage.style.position = "relative";
    stage.appendChild(box);
    const canvas = box.querySelector("#br-ext-popup-screen");
    const ctx = canvas.getContext("2d");
    const img = new Image();
    img.onload = () => {
      if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
      }
      canvas.style.height = "560px";
      ctx.drawImage(img, 0, 0);
    };
    box.querySelector("#br-ext-popup-x").addEventListener("click", () => {
      send({ type: "close-popup" });
      box.classList.remove("open");
    });
    function remoteCoords(e) {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }
    function modifiersOf(e) {
      return { alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey };
    }
    function sendEvt(event) {
      send({ type: "popup-input", event });
    }
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const { x, y } = remoteCoords(e);
      sendEvt({ type: "wheel", x, y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiersOf(e) });
    }, { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    global.installRemotePointer({
      canvas,
      sendEvent: sendEvt,
      onPointerDown() {
        canvas.focus();
      },
    });
    const SPECIAL_TEXT = { Enter: "\r", Tab: "\t" };
    canvas.addEventListener("keydown", (e) => {
      const chord = global.remoteClipboardChord(e);
      if (chord) {
        e.preventDefault();
        send({ type: "copy-selection", where: "popup", cut: chord === "cut" });
        return;
      }
      e.preventDefault();
      const text = e.key.length === 1 ? e.key : SPECIAL_TEXT[e.key];
      sendEvt({ type: "keyDown", key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiersOf(e) });
    });
    canvas.addEventListener("keyup", (e) => {
      if (global.remoteClipboardChord(e)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      sendEvt({ type: "keyUp", key: e.key, code: e.code, keyCode: e.keyCode, modifiers: modifiersOf(e) });
    });
    return {
      handleMessage(msg) {
        if (msg.type === "popup-open") {
          box.classList.add("open");
          canvas.width = msg.width || 400;
          canvas.height = msg.height || 560;
          canvas.style.height = (msg.height || 560) + "px";
          return true;
        }
        if (msg.type === "popup-frame") {
          box.classList.add("open");
          img.src = "data:image/jpeg;base64," + msg.data;
          return true;
        }
        if (msg.type === "popup-close") {
          box.classList.remove("open");
          return true;
        }
        return false;
      },
    };
  };

  global.installHtmlSelectBridge = function installHtmlSelectBridge({ send, getCanvas }) {
    if (!document.getElementById("br-html-select-style")) {
      const style = document.createElement("style");
      style.id = "br-html-select-style";
      style.textContent = `
        #br-html-select {
          display: none; position: fixed; z-index: 90; min-width: 180px; max-width: min(420px, 90vw);
          max-height: 260px; overflow: auto; background: #fff; color: #222;
          border: 1px solid #d0d0d0; border-radius: 8px; box-shadow: 0 10px 28px #0004;
          font: 12px/1.4 -apple-system, "Segoe UI", "PingFang SC", sans-serif;
        }
        #br-html-select.open { display: block; }
        #br-html-select button {
          display: block; width: 100%; text-align: left; border: 0; background: #fff;
          padding: 8px 10px; cursor: pointer; color: inherit; font: inherit;
        }
        #br-html-select button:hover, #br-html-select button.active { background: #e6f4ff; }
        #br-html-select button:disabled { color: #999; cursor: default; }
      `;
      document.head.appendChild(style);
    }
    let menu = document.getElementById("br-html-select");
    if (!menu) {
      menu = el('<div id="br-html-select"></div>');
      document.body.appendChild(menu);
    }
    function hide() {
      menu.classList.remove("open");
      menu.innerHTML = "";
    }
    document.addEventListener("mousedown", (e) => {
      if (menu.classList.contains("open") && !menu.contains(e.target)) hide();
    });
    return {
      handleMessage(msg) {
        if (msg.type === "popup-close") {
          hide();
          return false;
        }
        if (msg.type !== "html-select") return false;
        const canvas = typeof getCanvas === "function" ? getCanvas(msg.where) : null;
        const rect = msg.rect || { x: 0, y: 0, width: 200, height: 32 };
        const cr = canvas && canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { left: 24, top: 80, width: 400, height: 560 };
        const scaleX = canvas && canvas.clientWidth ? cr.width / canvas.clientWidth : 1;
        const scaleY = canvas && canvas.clientHeight ? cr.height / canvas.clientHeight : 1;
        menu.innerHTML = "";
        const options = msg.options || [];
        if (!options.length) {
          const empty = document.createElement("button");
          empty.type = "button";
          empty.disabled = true;
          empty.textContent = "暂无选项";
          menu.appendChild(empty);
        }
        for (const opt of options) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = opt.label || opt.value || "(空)";
          btn.disabled = !!opt.disabled;
          if (String(opt.value) === String(msg.value)) btn.classList.add("active");
          btn.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            send({ type: "html-select-pick", where: msg.where, value: opt.value });
            hide();
          });
          menu.appendChild(btn);
        }
        menu.style.left = Math.round(cr.left + rect.x * scaleX) + "px";
        menu.style.top = Math.round(cr.top + (rect.y + rect.height) * scaleY) + "px";
        menu.style.minWidth = Math.round(Math.max(rect.width * scaleX, 180)) + "px";
        menu.classList.add("open");
        return true;
      },
    };
  };
  global.writeLocalClipboard = async function writeLocalClipboard(text) {
    const value = String(text || "");
    if (!value) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // 无权限时改用隐藏文本框
    }
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  };

  global.remoteClipboardChord = function remoteClipboardChord(e) {
    if (e.altKey) return "";
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && e.key.toLowerCase() === "c") return "copy";
    if (mod && !e.shiftKey && e.key === "Insert") return "copy";
    if (mod && !e.shiftKey && e.key.toLowerCase() === "x") return "cut";
    return "";
  };
})(window);
