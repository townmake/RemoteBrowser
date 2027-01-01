import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CDP_BASE_URL } from "./chrome.js";
import { activateTab, openTab, closeTab } from "./cdpClient.js";
import { INDEX_HTML, LOGIN_HTML, SEAT_HTML, ADMIN_HTML, ADMIN_LOGIN_HTML } from "./assets.js";
import {
  login,
  logout,
  sessionFromRequest,
  sessionCookieHeader,
  listSeatTabs,
  acquireSeat,
  retireSeat,
  dropSessionsForUser,
  isKeeperTab,
} from "./seats.js";
import {
  adminFromRequest,
  adminLogin,
  adminLogout,
  adminCookieHeader,
} from "./adminAuth.js";
import {
  listUsersPublic,
  createUser,
  updateUserPassword,
  deleteUser,
  updateAdminPassword,
  listDisplayPresets,
  getDisplaySettings,
  setDisplayPreset,
  listBookmarks,
  getHomeUrl,
  createBookmark,
  updateBookmark,
  deleteBookmark,
} from "./dataStore.js";
import {
  listInstalledExtensions,
  getSeatBrowserUi,
  resolveExtensionIcon,
  installExtensionZip,
  removeExtension,
  withExtensionLock,
} from "./extensions.js";
import { parseMultipartFile, parseMultipartForm, readRequestBuffer } from "./upload.js";
import { applyChooserFiles } from "./fileChooser.js";
import { logAccess } from "./accessLog.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body ? JSON.parse(body) : {}));
    req.on("error", reject);
  });
}

async function listTabs() {
  const res = await fetch(`${CDP_BASE_URL}/json/list`);
  const targets = await res.json();
  return targets
    .filter((t) => t.type === "page")
    .filter((t) => !t.url.startsWith("chrome://") && !t.url.startsWith("chrome-untrusted://") && !isKeeperTab(t.id))
    .map((t) => ({ id: t.id, title: t.title || t.url, url: t.url }));
}

function sendHtml(res, html) {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function requireAdmin(req, res) {
  const admin = adminFromRequest(req);
  if (!admin) {
    sendJson(res, 401, { error: "需要管理员登录" });
    return null;
  }
  return admin;
}

export async function handleAppRoute(req, res, pathname) {
  if (req.method === "GET" && pathname === "/") {
    return redirect(res, sessionFromRequest(req) ? "/seat" : "/login");
  }

  if (req.method === "GET" && pathname === "/login") {
    return sendHtml(res, LOGIN_HTML);
  }

  if (req.method === "GET" && pathname === "/admin/login") {
    if (adminFromRequest(req)) return redirect(res, "/admin");
    return sendHtml(res, ADMIN_LOGIN_HTML);
  }

  if (req.method === "GET" && pathname === "/admin") {
    if (!adminFromRequest(req)) return redirect(res, "/admin/login");
    return sendHtml(res, ADMIN_HTML);
  }

  if (req.method === "GET" && pathname === "/admin/browser") {
    if (!adminFromRequest(req)) return redirect(res, "/admin/login");
    return sendHtml(res, INDEX_HTML);
  }

  if (req.method === "GET" && pathname === "/seat") {
    if (!sessionFromRequest(req)) return redirect(res, "/login");
    return sendHtml(res, SEAT_HTML);
  }

  if (req.method === "GET" && pathname === "/remote-dialogs.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
    return createReadStream(join(PUBLIC_DIR, "remote-dialogs.js")).pipe(res);
  }

  if (req.method === "POST" && pathname === "/api/remote-upload") {
    const session = sessionFromRequest(req);
    const admin = adminFromRequest(req);
    if (!session && !admin) return sendJson(res, 401, { error: "未登录" });
    try {
      const buf = await readRequestBuffer(req, 80 * 1024 * 1024);
      const form = parseMultipartForm(buf, req.headers["content-type"]);
      const chooserId = String(form.fields.chooserId || "").trim();
      if (!chooserId) return sendJson(res, 400, { error: "缺少上传窗口" });
      if (!form.files.length) return sendJson(res, 400, { error: "请选择文件" });
      await applyChooserFiles(chooserId, session?.seatId || "admin", form.files);
      return sendJson(res, 200, { ok: true, count: form.files.length });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/login") {
    const { username, password } = await readBody(req);
    const name = String(username || "");
    const result = login(name, String(password || ""));
    if (!result) {
      logAccess({ action: "登录失败", username: name || "-", req, reason: "账号或密码错误" });
      return sendJson(res, 401, { error: "账号或密码错误" });
    }
    logAccess({
      action: "登录成功",
      username: result.session.username,
      seatId: result.session.seatId,
      req,
    });
    try {
      await acquireSeat(result.session.seatId);
    } catch (err) {
      console.warn("acquireSeat after login:", err.message);
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": sessionCookieHeader(result.token),
    });
    return res.end(JSON.stringify({ ok: true, username: result.session.username, seatId: result.session.seatId }));
  }

  if (req.method === "POST" && pathname === "/api/logout") {
    const session = logout(req);
    if (session) {
      logAccess({
        action: "退出",
        username: session.username,
        seatId: session.seatId,
        req,
      });
    }
    if (session?.seatId) {
      try {
        await retireSeat(session.seatId);
      } catch (err) {
        console.warn("retireSeat after logout:", err.message);
      }
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": sessionCookieHeader("", { clear: true }),
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === "GET" && pathname === "/api/me") {
    const session = sessionFromRequest(req);
    if (!session) return sendJson(res, 401, { error: "未登录" });
    const tabs = await listSeatTabs(session.seatId);
    return sendJson(res, 200, {
      username: session.username,
      seatId: session.seatId,
      tabs,
      homeUrl: getHomeUrl() || getSeatBrowserUi().homeUrl,
      bookmarks: listBookmarks(),
    });
  }

  if (req.method === "GET" && pathname === "/api/bookmarks") {
    if (!sessionFromRequest(req) && !adminFromRequest(req)) {
      return sendJson(res, 401, { error: "未登录" });
    }
    return sendJson(res, 200, { bookmarks: listBookmarks(), homeUrl: getHomeUrl() });
  }

  if (req.method === "POST" && pathname === "/api/admin/login") {
    const { username, password } = await readBody(req);
    const name = String(username || "");
    const result = adminLogin(name, String(password || ""));
    if (!result) {
      logAccess({ action: "登录失败", role: "管理员", username: name || "-", req, reason: "账号或密码错误" });
      return sendJson(res, 401, { error: "账号或密码错误" });
    }
    logAccess({ action: "登录成功", role: "管理员", username: result.session.username, req });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": adminCookieHeader(result.token),
    });
    return res.end(JSON.stringify({ ok: true, username: result.session.username }));
  }

  if (req.method === "POST" && pathname === "/api/admin/logout") {
    const session = adminLogout(req);
    if (session) logAccess({ action: "退出", role: "管理员", username: session.username, req });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": adminCookieHeader("", { clear: true }),
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === "GET" && pathname === "/api/admin/me") {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    return sendJson(res, 200, { username: admin.username, role: "admin" });
  }

  if (req.method === "GET" && pathname === "/api/admin/users") {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, { users: listUsersPublic() });
  }

  if (req.method === "POST" && pathname === "/api/admin/users") {
    if (!requireAdmin(req, res)) return;
    try {
      const { username, password } = await readBody(req);
      const user = createUser(username, password);
      return sendJson(res, 200, { user });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const userPatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (userPatch && req.method === "PATCH") {
    if (!requireAdmin(req, res)) return;
    try {
      const { password } = await readBody(req);
      updateUserPassword(decodeURIComponent(userPatch[1]), password);
      dropSessionsForUser(decodeURIComponent(userPatch[1]));
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (userPatch && req.method === "DELETE") {
    if (!requireAdmin(req, res)) return;
    try {
      const username = decodeURIComponent(userPatch[1]);
      const before = listUsersPublic().find((u) => u.username === username);
      deleteUser(username);
      logAccess({ action: "账号删除退出", username, seatId: before?.seatId, req, reason: "管理员删除用户" });
      if (before) await retireSeat(before.seatId);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/admin/password") {
    if (!requireAdmin(req, res)) return;
    try {
      const { password } = await readBody(req);
      updateAdminPassword(password);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/admin/display") {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, { current: getDisplaySettings(), presets: listDisplayPresets() });
  }

  if (req.method === "POST" && pathname === "/api/admin/display") {
    if (!requireAdmin(req, res)) return;
    try {
      const { preset } = await readBody(req);
      const current = setDisplayPreset(preset);
      return sendJson(res, 200, { current, presets: listDisplayPresets() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/admin/bookmarks") {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, { bookmarks: listBookmarks() });
  }

  if (req.method === "POST" && pathname === "/api/admin/bookmarks") {
    if (!requireAdmin(req, res)) return;
    try {
      const { name, url } = await readBody(req);
      const bookmark = createBookmark(name, url);
      return sendJson(res, 200, { bookmark, bookmarks: listBookmarks() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const bookmarkMatch = pathname.match(/^\/api\/admin\/bookmarks\/([^/]+)$/);
  if (bookmarkMatch && req.method === "PATCH") {
    if (!requireAdmin(req, res)) return;
    try {
      const body = await readBody(req);
      const bookmark = updateBookmark(decodeURIComponent(bookmarkMatch[1]), body);
      return sendJson(res, 200, { bookmark, bookmarks: listBookmarks() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (bookmarkMatch && req.method === "DELETE") {
    if (!requireAdmin(req, res)) return;
    try {
      deleteBookmark(decodeURIComponent(bookmarkMatch[1]));
      return sendJson(res, 200, { bookmarks: listBookmarks() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/extensions") {
    if (!sessionFromRequest(req) && !adminFromRequest(req)) {
      return sendJson(res, 401, { error: "未登录" });
    }
    return sendJson(res, 200, getSeatBrowserUi());
  }

  const iconMatch = pathname.match(/^\/api\/extensions\/([^/]+)\/icon$/);
  if (req.method === "GET" && iconMatch) {
    if (!sessionFromRequest(req) && !adminFromRequest(req)) {
      return sendJson(res, 401, { error: "未登录" });
    }
    const icon = resolveExtensionIcon(decodeURIComponent(iconMatch[1]));
    if (!icon) return sendJson(res, 404, { error: "无图标" });
    res.writeHead(200, { "Content-Type": icon.contentType, "Cache-Control": "no-store" });
    return createReadStream(icon.file).pipe(res);
  }

  if (req.method === "GET" && pathname === "/api/admin/extensions") {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, { extensions: listInstalledExtensions() });
  }

  if (req.method === "POST" && pathname === "/api/admin/extensions") {
    if (!requireAdmin(req, res)) return;
    try {
      const extension = await withExtensionLock(async () => {
        const buf = await readRequestBuffer(req);
        const file = parseMultipartFile(buf, req.headers["content-type"]);
        return installExtensionZip(file.filename, file.data);
      });
      return sendJson(res, 200, { extension });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const extMatch = pathname.match(/^\/api\/admin\/extensions\/([^/]+)$/);
  if (extMatch && req.method === "DELETE") {
    if (!requireAdmin(req, res)) return;
    try {
      const extensions = await withExtensionLock(() => removeExtension(decodeURIComponent(extMatch[1])));
      return sendJson(res, 200, { extensions });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/tabs") {
    if (!requireAdmin(req, res)) return;
    const tabs = await listTabs();
    return sendJson(res, 200, { tabs });
  }

  if (req.method === "POST" && pathname === "/api/tabs") {
    if (!requireAdmin(req, res)) return;
    const { url } = await readBody(req);
    if (!url) return sendJson(res, 400, { error: "body must be { url: string }" });
    const id = await openTab(url);
    return sendJson(res, 200, { id });
  }

  const activateMatch = pathname.match(/^\/api\/tabs\/([^/]+)\/activate$/);
  if (req.method === "POST" && activateMatch) {
    if (!requireAdmin(req, res)) return;
    await activateTab(activateMatch[1]);
    return sendJson(res, 200, { ok: true });
  }

  const tabMatch = pathname.match(/^\/api\/tabs\/([^/]+)$/);
  if (req.method === "DELETE" && tabMatch) {
    if (!requireAdmin(req, res)) return;
    await closeTab(tabMatch[1]);
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: "not found" });
}
