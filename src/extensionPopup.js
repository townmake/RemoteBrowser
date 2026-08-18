import WebSocket from "ws";
import { CDP_BASE_URL } from "./chrome.js";
import { activateTab, getTargetInfo, openTab, setWindowBounds } from "./cdpClient.js";

const POPUP_WIDTH = 400;
const POPUP_HEIGHT = 560;

async function listRawTargets() {
  const res = await fetch(`${CDP_BASE_URL}/json/list`);
  return res.json();
}

function evaluateOnWs(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error("extension worker timeout"));
    }, 4000);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, userGesture: true, awaitPromise: true },
        }),
      );
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.id !== 1) return;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
  });
}

async function waitForPopupTarget(popupUrl, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await listRawTargets();
    const hit = list.find(
      (t) => t.type === "page" && t.url && (t.url === popupUrl || t.url.startsWith(popupUrl)),
    );
    if (hit) return hit.id;
    await new Promise((r) => setTimeout(r, 80));
  }
  return null;
}

async function tryActionOpenPopup(chromeId, popupUrl) {
  if (!chromeId) return null;
  const targets = await listRawTargets();
  const worker = targets.find(
    (t) =>
      (t.type === "service_worker" || t.type === "worker" || t.type === "background_page") &&
      String(t.url || "").includes(`chrome-extension://${chromeId}/`),
  );
  if (!worker?.webSocketDebuggerUrl) return null;
  try {
    await evaluateOnWs(
      worker.webSocketDebuggerUrl,
      "chrome.action && chrome.action.openPopup ? chrome.action.openPopup() : Promise.resolve()",
    );
  } catch {
    return null;
  }
  return waitForPopupTarget(popupUrl);
}

export function popupTabShimSource({ openerUrl = "", allowedUrls = [] } = {}) {
  // allowedUrls：本席位（发起弹窗的座位）允许抓取的页面 URL 白名单。
  // 多席位共享同一远程 Chrome 时，插件 chrome.tabs.query 会看到所有窗口的
  // tab（含别的席位的页面）；用白名单把它们过滤掉，保证只抓自己席位的
  // 页面，避免 A 抓取到 B 的数据。allowedUrls 为空时退化为原来的启发式。
  return `(() => {
    if (globalThis.__brTabShim) return true;
    globalThis.__brTabShim = true;
    const opener = ${JSON.stringify(openerUrl || "")};
    const allowed = ${JSON.stringify(allowedUrls && Array.isArray(allowedUrls) ? allowedUrls.filter(Boolean) : [])};
    const restrict = allowed.length > 0;
    const orig = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = function (queryInfo, callback) {
      const q = Object.assign({}, queryInfo || {});
      if (!(q.currentWindow || q.lastFocusedWindow)) return orig(queryInfo, callback);
            const finish = (tabs) => {
        const list = (tabs || []).filter((t) => {
          if (!t || !t.url) return false;
          if (String(t.url).startsWith("chrome-extension:") || String(t.url).startsWith("chrome://")) return false;
          if (restrict && !allowed.includes(t.url)) return false;
          return true;
        });
        const page = (t) => t && t.url && !String(t.url).startsWith("chrome-extension:") && !String(t.url).startsWith("chrome://");
        const match =
          (opener && list.find((t) => t.url === opener)) ||
          list.find((t) => page(t) && String(t.url).indexOf("damaishuju.com") >= 0) ||
          list.find((t) => t.active && page(t)) ||
          list.find(page);
        const result = match ? [match] : [];
        if (typeof callback === "function") callback(result);
        return result;
      };
      const req = orig({});
      if (typeof callback === "function") {
        Promise.resolve(req).then(finish);
        return;
      }
      return Promise.resolve(req).then(finish);
    };
    return true;
  })()`;
}

export async function openExtensionPopupWindow(popupUrl, openerTargetId) {
  if (openerTargetId) {
    try {
      await activateTab(openerTargetId);
    } catch {
      // ignore
    }
  }
  const id = await openTab(popupUrl, { newWindow: true });
  try {
    await setWindowBounds(id, {
      width: POPUP_WIDTH,
      height: POPUP_HEIGHT,
      windowState: "normal",
    });
  } catch {
    // ignore
  }
  if (openerTargetId) {
    try {
      await activateTab(openerTargetId);
    } catch {
      // ignore
    }
  }
  return id;
}

export async function openExtensionPopup(ext, openerTargetId) {
  const popupUrl = ext.popupUrl;
  if (!popupUrl) return null;
  const nativeId = await tryActionOpenPopup(ext.chromeId, popupUrl);
  if (nativeId) return nativeId;
  return openExtensionPopupWindow(popupUrl, openerTargetId);
}

export async function targetUrl(targetId) {
  try {
    const info = await getTargetInfo(targetId);
    return info?.url || "";
  } catch {
    return "";
  }
}

export function inspectSelectSource(x, y) {
  return `(() => {
    const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
    if (!el) return null;
    const select = el.closest ? el.closest("select") : null;
    if (!select) return null;
    document.querySelectorAll("select[data-br-pick]").forEach((s) => s.removeAttribute("data-br-pick"));
    select.setAttribute("data-br-pick", "1");
    const r = select.getBoundingClientRect();
    return {
      value: select.value,
      multiple: !!select.multiple,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      options: Array.from(select.options).map((o) => ({
        value: o.value,
        label: o.textContent || o.label || o.value,
        disabled: !!o.disabled,
      })),
    };
  })()`;
}

export function applySelectSource(value) {
  return `(() => {
    const select = document.querySelector("select[data-br-pick='1']");
    if (!select) return false;
    select.value = ${JSON.stringify(String(value ?? ""))};
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    select.removeAttribute("data-br-pick");
    return true;
  })()`;
}

export { POPUP_WIDTH, POPUP_HEIGHT };
