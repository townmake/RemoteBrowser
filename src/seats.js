import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { CDP_BASE_URL } from "./chrome.js";
import { closeTab, minimizeWindow, openTab, watchPageTargets, activateTab } from "./cdpClient.js";
import { findUser, getSeatIds, verifyPassword, getHomeUrl } from "./dataStore.js";
import { getNewTabUrl } from "./profileUi.js";
import { clearChoosersForOwner } from "./fileChooser.js";
import { isExtensionPopupUrl } from "./extensions.js";
import { openExtensionPopup, targetUrl } from "./extensionPopup.js";
import { logAccess } from "./accessLog.js";

function startUrl() {
  return getHomeUrl() || getNewTabUrl() || "about:blank";
}

export const SESSION_COOKIE = "br_session";
export const SEAT_IDLE_CLOSE = 4003;
export const seatEvents = new EventEmitter();

const IDLE_MS = Math.max(0, Number(process.env.SEAT_IDLE_MS || 30 * 60 * 1000));

const sessions = new Map();
const seatToTab = new Map();
const ownedBySeat = new Map();
const seatToWs = new Map();
const lastActivity = new Map();
const pendingExtPopup = new Map();
const seatPopup = new Map();
let keeperId = null;

async function listPages() {
  const res = await fetch(`${CDP_BASE_URL}/json/list`);
  const targets = await res.json();
  return targets.filter(
    (t) => t.type === "page" && !t.url.startsWith("chrome://") && !t.url.startsWith("chrome-untrusted://"),
  );
}

function ownedSet(seatId) {
  if (!ownedBySeat.has(seatId)) ownedBySeat.set(seatId, new Set());
  return ownedBySeat.get(seatId);
}

export function isKeeperTab(targetId) {
  return Boolean(targetId) && targetId === keeperId;
}

export function findSeatOwning(targetId) {
  if (!targetId || targetId === keeperId) return null;
  for (const [seatId, owned] of ownedBySeat) {
    if (owned.has(targetId)) return seatId;
  }
  return null;
}

export function seatOwnsTab(seatId, tabId) {
  return ownedSet(seatId).has(tabId);
}

export async function listSeatTabs(seatId) {
  const owned = ownedSet(seatId);
  const pages = await listPages();
  return pages
    .filter((p) => owned.has(p.id) && p.id !== keeperId && !isExtensionPopupUrl(p.url))
    .map((p) => ({ id: p.id, title: p.title || p.url, url: p.url }));
}

function emitSeatTabs(seatId) {
  seatEvents.emit("tabs-changed", { seatId });
}

// 本席位允许插件抓取的页面 URL 白名单：即该席位当前拥有的页面标签。
// 多席位共享远程 Chrome 时，这是隔离「只能抓自己页面」依据。
async function seatAllowedUrls(seatId) {
  const tabs = await listSeatTabs(seatId);
  const urls = tabs.map((t) => t.url).filter(Boolean);
  return Array.from(new Set(urls));
}

// 最近「在线且活跃」的席位，用于无法从 openerId 可靠解析归属时，作为自动
// 弹出 popup 的归属兜底（优先已连接、最近有操作的席位）。
function mostRecentActiveSeat(excludeId) {
  let best = null;
  let bestAt = -1;
  for (const [seatId, at] of lastActivity) {
    if (seatId === excludeId) continue;
    if (at > bestAt && seatToWs.has(seatId)) {
      best = seatId;
      bestAt = at;
    }
  }
  return best;
}

export async function adoptOpenedTarget(targetInfo) {
  const targetId = targetInfo.targetId;
  if (!targetId || targetId === keeperId) return false;
  const url = targetInfo.url || "";
  const now = Date.now();
  for (const [seatId, pending] of pendingExtPopup) {
    if (now - pending.at > 8000) {
      pendingExtPopup.delete(seatId);
      continue;
    }
    const match =
      (pending.popupUrl && (url === pending.popupUrl || url.startsWith(pending.popupUrl))) ||
      (pending.chromeId && url.startsWith(`chrome-extension://${pending.chromeId}/`) && isExtensionPopupUrl(url));
    if (!match) continue;
    pendingExtPopup.delete(seatId);
    await bindSeatPopup(seatId, targetId, pending);
    return true;
  }
  if (isExtensionPopupUrl(url)) {
    // 归属优先级：openerId 可解析 → 否则取「最近在线活跃」席位，而非空着
    // 不限范围。无论哪种，bindSeatPopup 都会用该席位白名单兜底，绝不跨席位抓取。
    const ownerSeat = findSeatOwning(targetInfo.openerId) || mostRecentActiveSeat(targetInfo.openerId);
    if (ownerSeat) {
      await bindSeatPopup(ownerSeat, targetId, { openerId: targetInfo.openerId, openerUrl: "" });
      return true;
    }
  }
  const openerId = targetInfo.openerId;
  const seatId = findSeatOwning(openerId);
  if (!seatId) return false;
  if (findSeatOwning(targetId)) return false;
  ownedSet(seatId).add(targetId);
  seatToTab.set(seatId, targetId);
  console.log(`Seat ${seatId} adopted popup/tab ${targetId}`);
  seatEvents.emit("retarget", { seatId, targetId });
  emitSeatTabs(seatId);
  return true;
}

async function bindSeatPopup(seatId, targetId, pending) {
  if (!seatId || !targetId) return;
  if (seatPopup.get(seatId) === targetId) return;
  const prev = seatPopup.get(seatId);
  if (prev && prev !== targetId) {
    closeTab(prev).catch(() => {});
  }
  ownedSet(seatId).add(targetId);
  seatPopup.set(seatId, targetId);
  // 白名单兜底：无论 popup 是手动打开还是自动弹出，都必须限定到该席位
  // 自己的页面，否则 shim 不限制范围，插件会抓到别的席位的页面数据。
  let allowedUrls = pending?.allowedUrls;
  if (!allowedUrls || !Array.isArray(allowedUrls) || allowedUrls.length === 0) {
    allowedUrls = await seatAllowedUrls(seatId);
  }
  const openerUrl = pending?.openerUrl || "";
  if (openerUrl && !allowedUrls.includes(openerUrl)) allowedUrls.push(openerUrl);
  console.log(`Seat ${seatId} opened extension popup ${targetId}`);
  seatEvents.emit("popup-opened", {
    seatId,
    targetId,
    openerId: pending?.openerId || seatToTab.get(seatId) || null,
    openerUrl,
    allowedUrls,
  });
}

export async function openSeatExtensionPopup(seatId, ext, openerTargetId) {
  if (!ext?.popupUrl) return null;
  const openerUrl = openerTargetId ? await targetUrl(openerTargetId) : "";
  const owned = await seatAllowedUrls(seatId);
  if (openerUrl && !owned.includes(openerUrl)) owned.push(openerUrl);
  pendingExtPopup.set(seatId, {
    chromeId: ext.chromeId || "",
    popupUrl: ext.popupUrl,
    openerId: openerTargetId,
    openerUrl,
    allowedUrls: owned,
    at: Date.now(),
  });
    try {
    const id = await openExtensionPopup(ext, openerTargetId);
    const pending = pendingExtPopup.get(seatId);
    if (id && pending) {
      pendingExtPopup.delete(seatId);
      await bindSeatPopup(seatId, id, pending);
    }
    return id;
  } catch (err) {
    pendingExtPopup.delete(seatId);
    throw err;
  }
}

export function selectSeatTab(seatId, tabId) {
  if (!seatOwnsTab(seatId, tabId)) return false;
  if (seatToTab.get(seatId) === tabId) return true;
  seatToTab.set(seatId, tabId);
  seatEvents.emit("retarget", { seatId, targetId: tabId });
  emitSeatTabs(seatId);
  return true;
}

function onTargetDestroyed(targetId) {
  if (targetId === keeperId) {
    keeperId = null;
    ensureKeeperWindow().catch(() => {});
    return;
  }
  const seatId = findSeatOwning(targetId);
  if (!seatId) return;
  const owned = ownedSet(seatId);
  owned.delete(targetId);
  if (seatPopup.get(seatId) === targetId) {
    seatPopup.delete(seatId);
    seatEvents.emit("popup-closed", { seatId, targetId });
  }
  if (seatToTab.get(seatId) === targetId) {
    const popup = seatPopup.get(seatId);
    const fallback = [...owned].find((id) => id !== popup) || [...owned][0];
    if (fallback) {
      seatToTab.set(seatId, fallback);
      seatEvents.emit("retarget", { seatId, targetId: fallback });
    } else {
      seatToTab.delete(seatId);
    }
  }
  emitSeatTabs(seatId);
}

export async function startSeatTargetWatch() {
  await watchPageTargets({
    onCreated: (info) => adoptOpenedTarget(info).catch((err) => console.warn("adopt target:", err.message)),
    onDestroyed: onTargetDestroyed,
    onChanged: (info) => {
      if (!findSeatOwning(info.targetId)) adoptOpenedTarget(info).catch((err) => console.warn("adopt target:", err.message));
      const seatId = findSeatOwning(info.targetId);
      if (seatId) emitSeatTabs(seatId);
    },
  });
}

export async function ensureSeats() {
  const pages = await listPages();
  const alive = new Set(pages.map((p) => p.id));

  for (const seatId of getSeatIds()) {
    const owned = ownedSet(seatId);
    for (const id of [...owned]) {
      if (!alive.has(id) || id === keeperId) owned.delete(id);
    }
    let current = seatToTab.get(seatId);
    if (current && !alive.has(current)) current = [...owned][0];
    if (current) {
      owned.add(current);
      seatToTab.set(seatId, current);
    } else {
      seatToTab.delete(seatId);
    }
  }
}

export async function ensureKeeperWindow() {
  const pages = await listPages();
  if (keeperId && pages.some((p) => p.id === keeperId)) return keeperId;
  const existing = pages.find((p) => p.url === "about:blank") || pages[0];
  if (existing) {
    keeperId = existing.id;
  } else {
    keeperId = await openTab("about:blank", { newWindow: false });
  }
  try {
    await minimizeWindow(keeperId);
  } catch {
    // 最小化失败也不影响：这只是防止 Chrome 在最后一个窗口关掉后自行退出
  }
  return keeperId;
}

export async function closeOrphanPages() {
  await ensureKeeperWindow();
  const pages = await listPages();
  for (const page of pages) {
    if (page.id === keeperId) continue;
    if (findSeatOwning(page.id)) continue;
    try {
      await closeTab(page.id);
    } catch {
      // ignore
    }
  }
}

export function touchSeat(seatId) {
  if (seatId) lastActivity.set(seatId, Date.now());
}

export async function acquireSeat(seatId) {
  if (!getSeatIds().includes(seatId)) return null;
  await ensureSeats();
  let current = seatToTab.get(seatId);
  if (current) {
    touchSeat(seatId);
    return current;
  }
  await ensureKeeperWindow();
  current = await openTab(startUrl(), { newWindow: true });
  ownedSet(seatId).add(current);
  seatToTab.set(seatId, current);
  touchSeat(seatId);
  console.log(`Seat ${seatId} opened ${current}`);
  return current;
}

export async function openSeatHomeTab(seatId, openerTargetId) {
  const url = startUrl();
  if (openerTargetId) {
    try {
      await activateTab(openerTargetId);
    } catch {
      // ignore
    }
  }
  const id = await openTab(url, { newWindow: false });
  if (seatId && getSeatIds().includes(seatId)) {
    ownedSet(seatId).add(id);
    seatToTab.set(seatId, id);
    touchSeat(seatId);
    seatEvents.emit("retarget", { seatId, targetId: id });
    emitSeatTabs(seatId);
  }
  return id;
}

const retiring = new Set();

export async function restoreActiveSeats() {
  const seatIds = new Set();
  for (const session of sessions.values()) seatIds.add(session.seatId);
  for (const seatId of lastActivity.keys()) seatIds.add(seatId);
  for (const seatId of seatToWs.keys()) seatIds.add(seatId);
  for (const seatId of seatIds) {
    try {
      await acquireSeat(seatId);
    } catch (err) {
      console.warn(`restore seat ${seatId}:`, err.message);
    }
  }
}

export async function retireSeat(seatId, { closeCode = 4001 } = {}) {
  if (!seatId || retiring.has(seatId)) return;
  retiring.add(seatId);
  let username = "-";
  for (const session of sessions.values()) {
    if (session.seatId === seatId) {
      username = session.username;
      break;
    }
  }
  lastActivity.delete(seatId);
  pendingExtPopup.delete(seatId);
  seatPopup.delete(seatId);
  const owned = ownedSet(seatId);
  for (const id of [...owned]) {
    try {
      await closeTab(id);
    } catch {
      // 标签可能已随 Chrome 重启消失
    }
  }
  owned.clear();
  seatToTab.delete(seatId);
  const ws = seatToWs.get(seatId);
  if (ws) {
    try {
      ws.close(closeCode, closeCode === SEAT_IDLE_CLOSE ? "idle logout" : "seat closed");
    } catch {
      // ignore
    }
  }
  for (const [token, session] of sessions) {
    if (session.seatId === seatId) sessions.delete(token);
  }
  if (closeCode === SEAT_IDLE_CLOSE) {
    logAccess({ action: "超时退出", username, seatId, reason: "超过 30 分钟无操作" });
  }
  clearChoosersForOwner(seatId);
  try {
    await ensureKeeperWindow();
  } finally {
    retiring.delete(seatId);
  }
}

export async function startSeatIdleWatcher() {
  if (IDLE_MS <= 0) return;
  setInterval(() => {
    const now = Date.now();
    for (const [seatId, at] of lastActivity) {
      if (now - at < IDLE_MS) continue;
      console.log(`Seat ${seatId} idle ${Math.round((now - at) / 60000)}min, recycling`);
      retireSeat(seatId, { closeCode: SEAT_IDLE_CLOSE }).catch((err) => console.warn(err.message));
    }
  }, 15000).unref();
}

export async function resolveSeatTab(seatId) {
  if (!getSeatIds().includes(seatId)) return null;
  await ensureSeats();
  const current = seatToTab.get(seatId);
  const pages = await listPages();
  if (current && pages.some((p) => p.id === current)) return current;
  return acquireSeat(seatId);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function sessionFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  return sessions.get(token) || null;
}

export function login(username, password) {
  const user = findUser(username);
  if (!user || !verifyPassword(password, user.passwordHash)) return null;
  const token = randomBytes(24).toString("hex");
  const session = { username: user.username, seatId: user.seatId };
  sessions.set(token, session);
  touchSeat(user.seatId);
  return { token, session };
}

export function dropSessionsForUser(username) {
  for (const [token, session] of sessions) {
    if (session.username === username) sessions.delete(token);
  }
}

export function logout(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const session = token ? sessions.get(token) : null;
  if (token) sessions.delete(token);
  return session;
}

export function sessionCookieHeader(token, { clear = false } = {}) {
  if (clear) return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;
}

export function claimSeat(seatId, clientWs) {
  const prev = seatToWs.get(seatId);
  if (prev && prev !== clientWs && prev.readyState === prev.OPEN) {
    prev.close(4001, "seat taken");
  }
  seatToWs.set(seatId, clientWs);
  clientWs.on("close", () => {
    if (seatToWs.get(seatId) === clientWs) seatToWs.delete(seatId);
  });
}
