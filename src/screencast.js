
import WebSocket from "ws";
import { CDP_BASE_URL } from "./chrome.js";
import { closeTab, openTab } from "./cdpClient.js";
import { listRuntimeExtensions } from "./extensions.js";
import { getNewTabUrl } from "./profileUi.js";
import { seatEvents, listSeatTabs, selectSeatTab, seatOwnsTab, findSeatOwning, resolveSeatTab, touchSeat, openSeatExtensionPopup, openSeatHomeTab } from "./seats.js";
import { registerFileChooser, cancelFileChooser, clearChoosersForOwner } from "./fileChooser.js";
import { popupTabShimSource, inspectSelectSource, applySelectSource, POPUP_WIDTH, POPUP_HEIGHT } from "./extensionPopup.js";
import { getDisplaySettings, displayEvents, getHomeUrl } from "./dataStore.js";

const CDP_WS_HOST = new URL(CDP_BASE_URL).host;

const MAX_BUFFERED_BYTES = 2.5 * 1024 * 1024;
export const IDLE_CLOSE_CODE = 4002;

const viewedTabs = new Set();

export function getActiveViewedTab() {
  let last = null;
  for (const id of viewedTabs) last = id;
  return last;
}

export function attachScreencast(clientWs, initialTargetId, { seatId } = {}) {
  let targetId = initialTargetId;
  let chromeWs = null;
  let msgId = 0;
  const pending = new Map();
  let lastFrameAt = 0;
  let lastSentData = "";
  let dropCount = 0;
  let lastDropLog = 0;
  let pumpTimer = null;
  let switching = false;
  let lastSize = null;
  let reconnectAttempts = 0;
  let closedByClient = false;
  let keepTimer = null;
  let tabsTimer = null;
  let openedHome = false;
  const owner = seatId || "admin";
  let popupWs = null;
  let popupId = null;
  let popupMsgId = 0;
  let popupOpenerUrl = "";
  let popupAllowedUrls = [];
  const popupPending = new Map();
  let lastPointer = { x: 0, y: 0 };
  let lastPopupPointer = { x: 0, y: 0 };

  viewedTabs.add(initialTargetId);

  const sendRaw = (method, params = {}) => {
    const id = ++msgId;
    if (chromeWs && chromeWs.readyState === WebSocket.OPEN) {
      chromeWs.send(JSON.stringify({ id, method, params }));
    }
    return id;
  };

  const send = (method, params = {}, timeoutMs = 2000) => {
    const id = sendRaw(method, params);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve(undefined);
        }
      }, timeoutMs);
      pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  };

  function touch() {
    if (seatId) touchSeat(seatId);
  }

  function emitFrame(data) {
    if (!data || clientWs.readyState !== clientWs.OPEN) return;
    lastFrameAt = Date.now();
    if (data === lastSentData) return;
    if (clientWs.bufferedAmount > MAX_BUFFERED_BYTES) {
      dropCount += 1;
      if (lastFrameAt - lastDropLog > 15000) {
        console.warn(`screencast: dropped ${dropCount} frames (buffered=${clientWs.bufferedAmount})`);
        dropCount = 0;
        lastDropLog = lastFrameAt;
      }
      return;
    }
    lastSentData = data;
    clientWs.send(`{"type":"frame","data":"${data}"}`);
  }

  function castQuality() {
    return getDisplaySettings().quality;
  }

  function castScale() {
    return getDisplaySettings().scale;
  }

  function applyViewport() {
    if (!lastSize) return;
    sendRaw("Emulation.setDeviceMetricsOverride", {
      width: lastSize.width,
      height: lastSize.height,
      deviceScaleFactor: castScale(),
      mobile: false,
    });
    sendRaw("Page.startScreencast", castParams());
  }

  function onDisplayChanged() {
    applyViewport();
    if (popupWs && popupWs.readyState === WebSocket.OPEN) {
      const scale = castScale();
      popupSend("Emulation.setDeviceMetricsOverride", {
        width: POPUP_WIDTH,
        height: POPUP_HEIGHT,
        deviceScaleFactor: scale,
        mobile: false,
      });
      popupSend("Page.startScreencast", {
        format: "jpeg",
        quality: castQuality(),
        everyNthFrame: 1,
        maxWidth: Math.round(POPUP_WIDTH * scale),
        maxHeight: Math.round(POPUP_HEIGHT * scale),
      });
    }
  }

  function castParams() {
    const scale = castScale();
    const params = { format: "jpeg", quality: castQuality(), everyNthFrame: 1 };
    if (lastSize?.width > 0 && lastSize?.height > 0) {
      params.maxWidth = Math.round(lastSize.width * scale);
      params.maxHeight = Math.round(lastSize.height * scale);
    }
    return params;
  }

  async function wakePage() {
    sendRaw("Page.setWebLifecycleState", { state: "active" });
    sendRaw("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  async function captureFallback() {
    if (!lastSize) return;
    const shot = await send("Page.captureScreenshot", {
      format: "jpeg",
      quality: castQuality(),
      fromSurface: true,
      clip: lastSize
        ? { x: 0, y: 0, width: lastSize.width, height: lastSize.height, scale: castScale() }
        : undefined,
    });
    if (shot?.data) emitFrame(shot.data);
  }

  function scheduleBlankFallback() {
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = setTimeout(() => {
      if (lastFrameAt === 0) captureFallback().catch(() => {});
    }, 2000);
  }

  async function pushTabs() {
    if (!seatId || clientWs.readyState !== clientWs.OPEN) return;
    if (tabsTimer) return;
    tabsTimer = setTimeout(async () => {
      tabsTimer = null;
      if (!seatId || clientWs.readyState !== clientWs.OPEN) return;
      const tabs = await listSeatTabs(seatId);
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify({ type: "tabs", currentId: targetId, tabs }));
      }
    }, 200);
  }

  function homeUrl() {
    return getHomeUrl() || getNewTabUrl() || "";
  }

  function goHome() {
    const url = homeUrl();
    if (url) sendRaw("Page.navigate", { url });
  }

  function popupSend(method, params = {}) {
    const id = ++popupMsgId;
    if (popupWs && popupWs.readyState === WebSocket.OPEN) {
      popupWs.send(JSON.stringify({ id, method, params }));
    }
    return id;
  }

  function popupEvaluate(expression, timeoutMs = 2000) {
    return new Promise((resolve) => {
      if (!popupWs || popupWs.readyState !== WebSocket.OPEN) {
        resolve(undefined);
        return;
      }
      const id = popupSend("Runtime.evaluate", { expression, returnByValue: true });
      const timer = setTimeout(() => {
        popupPending.delete(id);
        resolve(undefined);
      }, timeoutMs);
      popupPending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result?.result?.value);
      });
    });
  }

  function evalSelectResult(hit) {
    return hit && Array.isArray(hit.options) ? hit : null;
  }

  async function maybeOpenHtmlSelect(where, x, y) {
    const expression = inspectSelectSource(x, y);
    const hit = where === "popup"
      ? await popupEvaluate(expression, 400)
      : (await send("Runtime.evaluate", { expression, returnByValue: true }, 400))?.result?.value;
    const data = evalSelectResult(hit);
    if (!data) return false;
    if (clientWs.readyState === clientWs.OPEN) {
      clientWs.send(JSON.stringify({ type: "html-select", where, ...data }));
    }
    return true;
  }

  // 点 <select> 前要先探测，但不能卡住 mouseDown：否则拖动事件会先到，
  // 远程页面收不到「按下后拖动」，文字选不中。按下后先排队，一旦移动超过
  // 阈值就当作拖选，立刻按顺序发给 Chrome。
  const DRAG_SELECT_PX = 4;
  const mouseGates = { page: null, popup: null };

  function mouseMovedEnough(a, b) {
    return Math.hypot((b.x || 0) - (a.x || 0), (b.y || 0) - (a.y || 0)) >= DRAG_SELECT_PX;
  }

  function flushMouseGate(gate) {
    for (const ev of gate.queue) dispatchInput(gate.sendFn, ev);
  }

  function routeMouse(where, msg, sendFn) {
    const isMouse = msg.type === "mouseDown" || msg.type === "mouseMove" || msg.type === "mouseUp";
    if (!isMouse) return false;
    let gate = mouseGates[where];
    if (msg.type === "mouseDown") {
      if (gate) {
        gate.cancelled = true;
        flushMouseGate(gate);
        mouseGates[where] = null;
      }
      gate = { where, queue: [msg], sendFn, cancelled: false };
      mouseGates[where] = gate;
      maybeOpenHtmlSelect(where, msg.x, msg.y)
        .then((opened) => {
          if (gate.cancelled) return;
          if (mouseGates[where] === gate) mouseGates[where] = null;
          if (opened) return;
          flushMouseGate(gate);
        })
        .catch(() => {
          if (gate.cancelled) return;
          if (mouseGates[where] === gate) mouseGates[where] = null;
          flushMouseGate(gate);
        });
      return true;
    }
    if (!gate) return false;
    gate.queue.push(msg);
    if (mouseMovedEnough(gate.queue[0], msg)) {
      gate.cancelled = true;
      mouseGates[where] = null;
      flushMouseGate(gate);
    }
    return true;
  }

  function detachPopup() {
    if (popupWs) {
      try {
        popupSend("Page.stopScreencast");
        popupWs.close();
      } catch {
        // ignore
      }
    }
    popupWs = null;
    popupId = null;
    popupPending.clear();
    if (clientWs.readyState === clientWs.OPEN) {
      clientWs.send(JSON.stringify({ type: "popup-close" }));
    }
  }

    function attachPopup(id, openerUrl, allowedUrls = []) {
    if (!id || id === popupId) return;
    detachPopup();
    popupId = id;
    popupOpenerUrl = openerUrl || popupOpenerUrl;
    popupAllowedUrls = Array.isArray(allowedUrls) ? allowedUrls.filter(Boolean) : [];
    popupWs = new WebSocket(`ws://${CDP_WS_HOST}/devtools/page/${id}`, {
      maxPayload: 8 * 1024 * 1024,
      perMessageDeflate: false,
    });
    popupWs.on("open", () => {
      popupSend("Page.enable");
      popupSend("Runtime.enable");
      const inject = () =>
        popupSend("Runtime.evaluate", {
          expression: popupTabShimSource({ openerUrl: popupOpenerUrl, allowedUrls: popupAllowedUrls }),
          returnByValue: true,
        });
      inject();
      setTimeout(inject, 400);
      popupSend("Emulation.setDeviceMetricsOverride", {
        width: POPUP_WIDTH,
        height: POPUP_HEIGHT,
        deviceScaleFactor: castScale(),
        mobile: false,
      });
      popupSend("Page.startScreencast", {
        format: "jpeg",
        quality: castQuality(),
        everyNthFrame: 1,
        maxWidth: Math.round(POPUP_WIDTH * castScale()),
        maxHeight: Math.round(POPUP_HEIGHT * castScale()),
      });
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify({ type: "popup-open", width: POPUP_WIDTH, height: POPUP_HEIGHT }));
      }
    });
    popupWs.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.id !== undefined && popupPending.has(msg.id)) {
        popupPending.get(msg.id)(msg.result);
        popupPending.delete(msg.id);
        return;
      }
      if (msg.method === "Page.screencastFrame") {
        const { sessionId, data } = msg.params || {};
        popupSend("Page.screencastFrameAck", { sessionId });
        if (data && clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ type: "popup-frame", data }));
        }
        return;
      }
      if (msg.method === "Page.frameNavigated" && !msg.params?.frame?.parentId) {
        popupSend("Runtime.evaluate", {
          expression: popupTabShimSource({ openerUrl: popupOpenerUrl, allowedUrls: popupAllowedUrls }),
          returnByValue: true,
        });
      }
    });
        popupWs.on("close", () => {
      if (popupId === id) {
        popupWs = null;
        popupId = null;
        popupPending.clear();
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ type: "popup-close" }));
        }
      }
    });
    // 重要：popupWs 连接失败（如该 target 已销毁，CDP 返回 500）必须消除，
    // 否则 ws 库会抛未捕获 'error' 事件导致整个 Node 进程崩溃。这里记录日志
    // 并清理状态，避免连接悬挂。
    popupWs.on("error", (err) => {
      console.warn(`popup ws connect error (${id}):`, err.message);
      try {
        popupWs.close();
      } catch {
        // ignore
      }
      if (popupId === id) {
        popupWs = null;
        popupId = null;
        popupPending.clear();
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ type: "popup-close" }));
        }
      }
    });
  }

  function attachChrome(id) {
    targetId = id;
    viewedTabs.add(id);
    chromeWs = new WebSocket(`ws://${CDP_WS_HOST}/devtools/page/${id}`, {
      maxPayload: 8 * 1024 * 1024,
      perMessageDeflate: false,
    });

    chromeWs.on("open", async () => {
      switching = false;
      reconnectAttempts = 0;
      sendRaw("Page.enable");
      sendRaw("Runtime.enable");
      sendRaw("DOM.enable");
      sendRaw("Page.setInterceptFileChooserDialog", { enabled: true });
      await wakePage();
      sendRaw("Page.startScreencast", castParams());
      scheduleBlankFallback();
      if (keepTimer) clearInterval(keepTimer);
      keepTimer = setInterval(() => {
        sendRaw("Page.setWebLifecycleState", { state: "active" });
        sendRaw("Page.getLayoutMetrics");
      }, 8000);
      if (lastSize) applyViewport();
      pushTabs();
      if (seatId && !openedHome) {
        openedHome = true;
        goHome();
      }
    });

    chromeWs.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg.result);
        pending.delete(msg.id);
        return;
      }

      if (msg.method === "Page.screencastFrame") {
        const { sessionId, data } = msg.params;
        sendRaw("Page.screencastFrameAck", { sessionId });
        emitFrame(data);
        return;
      }

      if (msg.method === "Page.frameNavigated" && !msg.params.frame.parentId) {
        send("Page.setWebLifecycleState", { state: "active" });
        sendRaw("Page.setInterceptFileChooserDialog", { enabled: true });
        pushTabs();
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ type: "navigated", url: msg.params.frame.url }));
        }
        return;
      }

      if (msg.method === "Page.fileChooserOpened") {
        const chooserTarget = targetId;
        const backendNodeId = msg.params?.backendNodeId;
        const id = registerFileChooser({
          owner,
          applyFiles: async (paths) => {
            if (targetId !== chooserTarget || !chromeWs || chromeWs.readyState !== WebSocket.OPEN) {
              throw new Error("页面已切换，请重新点击上传");
            }
            const params = { files: paths };
            if (backendNodeId) params.backendNodeId = backendNodeId;
            await send("DOM.setFileInputFiles", params, 30000);
          },
        });
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({
            type: "file-chooser",
            id,
            multiple: msg.params?.mode === "selectMultiple",
          }));
        }
        return;
      }

      if (msg.method === "Page.javascriptDialogOpening") {
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({
            type: "js-dialog",
            dialogType: msg.params?.type || "alert",
            message: msg.params?.message || "",
            defaultPrompt: msg.params?.defaultPrompt || "",
          }));
        }
      }
    });

    chromeWs.on("error", (err) => {
      console.error("screencast chrome ws error:", err.message);
    });
    chromeWs.on("close", () => {
      if (keepTimer) {
        clearInterval(keepTimer);
        keepTimer = null;
      }
      if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      if (switching || closedByClient) return;
      if (seatId && clientWs.readyState === clientWs.OPEN) {
        reconnectChrome();
        return;
      }
      clientWs.close();
    });
  }

  function reconnectChrome() {
    if (closedByClient || !seatId || clientWs.readyState !== clientWs.OPEN) return;
    reconnectAttempts += 1;
    if (reconnectAttempts > 8) {
      clientWs.close();
      return;
    }
    switching = true;
    const delay = Math.min(400 * reconnectAttempts, 3000);
    setTimeout(() => {
      Promise.resolve()
        .then(() => resolveSeatTab(seatId))
        .then(async (id) => {
          if (!id) id = await resolveSeatTab(seatId);
          if (closedByClient || clientWs.readyState !== clientWs.OPEN) return;
          if (id) {
            const old = chromeWs;
            chromeWs = null;
            if (old) {
              try {
                old.close();
              } catch {
                // ignore
              }
            }
            attachChrome(id);
          }
        })
        .catch(() => {
          switching = false;
          reconnectChrome();
        });
    }, delay);
  }
  function switchTo(nextId) {
    if (!nextId || nextId === targetId) return;
    switching = true;
    viewedTabs.delete(targetId);
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    const old = chromeWs;
    chromeWs = null;
    if (old) {
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    attachChrome(nextId);
  }

  function onRetarget(evt) {
    if (!seatId || evt.seatId !== seatId) return;
    switchTo(evt.targetId);
  }

  function onTabsChanged(evt) {
    if (!seatId || evt.seatId !== seatId) return;
    pushTabs();
  }

  function onPopupOpened(evt) {
    if (evt.seatId !== owner) return;
    attachPopup(evt.targetId, evt.openerUrl, evt.allowedUrls);
  }

  function onPopupClosed(evt) {
    if (evt.seatId !== owner) return;
    if (popupId && evt.targetId && evt.targetId !== popupId) return;
    detachPopup();
  }

  seatEvents.on("popup-opened", onPopupOpened);
  seatEvents.on("popup-closed", onPopupClosed);
  displayEvents.on("changed", onDisplayChanged);
  if (seatId) {
    seatEvents.on("retarget", onRetarget);
    seatEvents.on("tabs-changed", onTabsChanged);
    touchSeat(seatId);
  }

  attachChrome(initialTargetId);

  clientWs.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.x === "number" && typeof msg.y === "number") {
      lastPointer = { x: msg.x, y: msg.y };
    }
    if (msg.type === "back" || msg.type === "forward") {
      touch();
      navigateHistory(send, msg.type);
    } else if (msg.type === "reload") {
      touch();
      sendRaw("Page.reload", { ignoreCache: false });
    } else if (msg.type === "navigate" && msg.url) {
      touch();
      sendRaw("Page.navigate", { url: msg.url });
    } else if (msg.type === "select-tab" && seatId && msg.id) {
      touch();
      selectSeatTab(seatId, msg.id);
    } else if (msg.type === "close-tab" && seatId && msg.id) {
      touch();
      if (seatOwnsTab(seatId, msg.id)) closeTab(msg.id).catch(() => {});
    } else if (msg.type === "home") {
      touch();
      const url = homeUrl();
      if (seatId) {
        openSeatHomeTab(seatId, targetId).catch((err) => console.warn("open home tab:", err.message));
      } else if (url) {
        openTab(url).catch((err) => console.warn("open home tab:", err.message));
      }
    } else if (msg.type === "open-extension" && msg.id) {
      touch();
      const ext = listRuntimeExtensions().find((e) => e.id === msg.id || e.chromeId === msg.id);
      if (ext?.popupUrl) {
        openSeatExtensionPopup(owner, ext, targetId).catch((err) => console.warn("open extension popup:", err.message));
      } else if (ext?.openUrl) {
        sendRaw("Page.navigate", { url: ext.openUrl });
      }
    } else if (msg.type === "close-popup") {
      if (popupId) closeTab(popupId).catch(() => {});
    } else if (msg.type === "html-select-pick") {
      touch();
      const expression = applySelectSource(msg.value);
      if (msg.where === "popup") popupEvaluate(expression).catch(() => {});
      else send("Runtime.evaluate", { expression, returnByValue: true });
    } else if (msg.type === "popup-input" && msg.event) {
      touch();
      const ev = msg.event;
      if (typeof ev.x === "number" && typeof ev.y === "number") {
        lastPopupPointer = { x: ev.x, y: ev.y };
      }
      if (routeMouse("popup", ev, popupSend)) return;
      dispatchInput(popupSend, ev);
    } else if (msg.type === "file-chooser-cancel" && msg.id) {
      cancelFileChooser(msg.id, owner);
    } else if (msg.type === "js-dialog-result") {
      sendRaw("Page.handleJavaScriptDialog", {
        accept: !!msg.accept,
        promptText: String(msg.promptText || ""),
      });
    } else if (msg.type === "resize" && msg.width > 0 && msg.height > 0) {
      const next = { width: Math.round(msg.width), height: Math.round(msg.height) };
      if (lastSize && lastSize.width === next.width && lastSize.height === next.height) return;
      touch();
      // 管理员看席位已在用的标签时，不要改视口，否则会和席位互相把页面拉大拉小。
      if (!seatId && findSeatOwning(targetId)) return;
      lastSize = next;
      applyViewport();
    } else if (msg.type === "insert-text" && typeof msg.text === "string" && msg.text) {
      // 中文字符串输入：来自前端隐藏 IME 载体合成后的文本（见 seat.html 的
      // compositionend）。Input.insertText 会把这段文本放进「当前聚焦的
      // 元素」——用户此前已点击过远程输入框（mousedown 已转发使其聚焦），
      // 所以自然落到那个输入框里。这是唯一能走 IME 合成中文的路：逐键
      // 转发只传按键码，不经任何输入法。
      touch();
      send("Input.insertText", { text: msg.text });
    } else if (msg.type === "copy-selection") {
      // 投屏页上的 Ctrl+C 进不了操作端剪贴板（按键只会复制到服务器）。
      // 这里读远程页面选区（含输入框、链接 href），再发回给席位页写入本机。
      touch();
      readRemoteSelection(
        msg.where === "popup" ? popupEvaluate : null,
        send,
        msg.where === "popup" ? lastPopupPointer : lastPointer,
      )
        .then(async (payload) => {
          if (clientWs.readyState === clientWs.OPEN) {
            clientWs.send(JSON.stringify({ type: "clipboard-text", text: payload.text, href: payload.href }));
          }
          if (msg.cut && (payload.text || payload.href)) {
            await deleteRemoteSelection(msg.where === "popup" ? popupEvaluate : null, send);
          }
        })
        .catch((err) => console.warn("copy-selection:", err.message));
    } else {
      touch();
      if (routeMouse("page", msg, sendRaw)) return;
      dispatchInput(sendRaw, msg);
    }
  });

  clientWs.on("close", () => {
    closedByClient = true;
    viewedTabs.delete(targetId);
    seatEvents.off("popup-opened", onPopupOpened);
    seatEvents.off("popup-closed", onPopupClosed);
    displayEvents.off("changed", onDisplayChanged);
    if (seatId) {
      seatEvents.off("retarget", onRetarget);
      seatEvents.off("tabs-changed", onTabsChanged);
    }
    detachPopup();
    if (pumpTimer) clearTimeout(pumpTimer);
    if (tabsTimer) clearTimeout(tabsTimer);
    if (keepTimer) clearInterval(keepTimer);
    lastSentData = "";
    switching = true;
    sendRaw("Page.stopScreencast");
    sendRaw("Page.handleJavaScriptDialog", { accept: false });
    clearChoosersForOwner(owner);
    for (const [id, resolve] of pending) {
      pending.delete(id);
      resolve(undefined);
    }
    if (chromeWs) chromeWs.close();
  });
}

async function navigateHistory(send, direction) {
  const history = await send("Page.getNavigationHistory");
  if (!history) return;
  const targetIndex = history.currentIndex + (direction === "back" ? -1 : 1);
  const entry = history.entries[targetIndex];
  if (entry) send("Page.navigateToHistoryEntry", { entryId: entry.id });
}

const CLIPBOARD_MAX = 2 * 1024 * 1024;

function clipClipboardText(value) {
  const text = String(value || "");
  return text.length > CLIPBOARD_MAX ? text.slice(0, CLIPBOARD_MAX) : text;
}

// 在远程页面里取样：选中的文字、输入框选区、选区所在链接的 href。
// 函数体会被 toString 后丢进 Runtime.evaluate，不能引用外部变量。
function remoteSelectionSnapshot() {
  function hrefFromSel(sel) {
    if (!sel || !sel.rangeCount) return "";
    try {
      const node = sel.getRangeAt(0).commonAncestorContainer;
      const el = node.nodeType === 1 ? node : node.parentElement;
      const a = el && el.closest && el.closest("a[href]");
      return a && a.href ? String(a.href) : "";
    } catch {
      return "";
    }
  }
  function fromFocused(el) {
    if (!el) return { text: "", href: "" };
    try {
      if (typeof el.selectionStart === "number" && typeof el.value === "string" && el.selectionStart !== el.selectionEnd) {
        return { text: el.value.slice(el.selectionStart, el.selectionEnd), href: "" };
      }
      const a = el.tagName === "A" ? el : (el.closest && el.closest("a[href]"));
      if (a && a.href) return { text: "", href: String(a.href) };
    } catch {
      // ignore
    }
    return { text: "", href: "" };
  }
  function fromRoot(root) {
    if (!root) return { text: "", href: "" };
    try {
      const sel = root.getSelection ? root.getSelection() : null;
      const text = sel ? String(sel.toString()) : "";
      const href = hrefFromSel(sel);
      if (text) return { text, href };
      const focused = fromFocused(root.activeElement);
      if (focused.text || focused.href) return focused;
      const ae = root.activeElement;
      if (ae && ae.shadowRoot) {
        const inner = fromRoot(ae.shadowRoot);
        if (inner.text || inner.href) return inner;
      }
    } catch {
      // ignore
    }
    return { text: "", href: "" };
  }
  function walk(win) {
    try {
      const got = fromRoot(win.document);
      if (got.text || got.href) return got;
      for (let i = 0; i < win.frames.length; i++) {
        const inner = walk(win.frames[i]);
        if (inner && (inner.text || inner.href)) return inner;
      }
    } catch {
      // 跨域 iframe 读不到选区
    }
    return { text: "", href: "" };
  }
  return walk(window);
}

function remoteDeleteSelection() {
  function delIn(doc) {
    if (!doc) return false;
    const el = doc.activeElement;
    if (!el) return false;
    try {
      if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && typeof el.selectionStart === "number" && el.selectionStart !== el.selectionEnd) {
        const start = el.selectionStart;
        el.value = el.value.slice(0, start) + el.value.slice(el.selectionEnd);
        el.selectionStart = el.selectionEnd = start;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
      if (el.isContentEditable) {
        doc.execCommand("delete");
        return true;
      }
      if (el.shadowRoot) return delIn(el.shadowRoot);
    } catch {
      // ignore
    }
    return false;
  }
  function walk(win) {
    try {
      if (delIn(win.document)) return true;
      for (let i = 0; i < win.frames.length; i++) {
        if (walk(win.frames[i])) return true;
      }
    } catch {
      // ignore
    }
    return false;
  }
  return walk(window);
}

const SELECTION_EXPRESSION = `(${remoteSelectionSnapshot.toString()})()`;
const DELETE_SELECTION_EXPRESSION = `(${remoteDeleteSelection.toString()})()`;

function remoteLinkAtPoint(x, y) {
  try {
    const el = document.elementFromPoint(x, y);
    const a = el && el.closest && el.closest("a[href]");
    return a && a.href ? String(a.href) : "";
  } catch {
    return "";
  }
}

async function readRemoteSelection(popupEvaluate, send, point) {
  const value = popupEvaluate
    ? await popupEvaluate(SELECTION_EXPRESSION)
    : (await send("Runtime.evaluate", { expression: SELECTION_EXPRESSION, returnByValue: true }))?.result?.value;
  let text = clipClipboardText(value && value.text);
  let href = clipClipboardText(value && value.href);
  if (!text && !href && point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    const expr = `(${remoteLinkAtPoint.toString()})(${Number(point.x)},${Number(point.y)})`;
    const hit = popupEvaluate
      ? await popupEvaluate(expr)
      : (await send("Runtime.evaluate", { expression: expr, returnByValue: true }))?.result?.value;
    href = clipClipboardText(hit);
  }
  return { text, href };
}

async function deleteRemoteSelection(popupEvaluate, send) {
  if (popupEvaluate) {
    await popupEvaluate(DELETE_SELECTION_EXPRESSION);
    return;
  }
  await send("Runtime.evaluate", { expression: DELETE_SELECTION_EXPRESSION, returnByValue: true });
}

const MODIFIER_ALT = 1;
const MODIFIER_CTRL = 2;
const MODIFIER_META = 4;
const MODIFIER_SHIFT = 8;

function modifiersFrom(m) {
  return (
    (m.alt ? MODIFIER_ALT : 0) |
    (m.ctrl ? MODIFIER_CTRL : 0) |
    (m.meta ? MODIFIER_META : 0) |
    (m.shift ? MODIFIER_SHIFT : 0)
  );
}

function dispatchInput(send, msg) {
  const modifiers = modifiersFrom(msg.modifiers || {});

  if (msg.type === "mouseMove" || msg.type === "mouseDown" || msg.type === "mouseUp" || msg.type === "wheel") {
    const cdpType = { mouseMove: "mouseMoved", mouseDown: "mousePressed", mouseUp: "mouseReleased", wheel: "mouseWheel" }[msg.type];
    send("Input.dispatchMouseEvent", {
      type: cdpType,
      x: msg.x,
      y: msg.y,
      button: msg.button || "none",
      buttons: msg.buttons || 0,
      clickCount: msg.type === "mouseDown" || msg.type === "mouseUp" ? (msg.clickCount || 1) : undefined,
      pointerType: "mouse",
      deltaX: msg.deltaX,
      deltaY: msg.deltaY,
      modifiers,
    });
    return;
  }

  if (msg.type === "keyDown" || msg.type === "keyUp") {
    send("Input.dispatchKeyEvent", {
      type: msg.type === "keyDown" ? (msg.text ? "keyDown" : "rawKeyDown") : "keyUp",
      key: msg.key,
      code: msg.code,
      text: msg.text,
      unmodifiedText: msg.text,
      windowsVirtualKeyCode: msg.keyCode,
      nativeVirtualKeyCode: msg.keyCode,
      modifiers,
    });
  }
}
