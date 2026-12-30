import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, extname } from "node:path";
import { chromeUserDataDir } from "./chrome.js";

const ICON_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const SKIP_NAME = /PDF Viewer|Hangouts|网上应用店付款|网络语音|Network Speech/i;

function profileDefault() {
  return join(chromeUserDataDir(), "Default");
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function extensionSettings() {
  const dir = profileDefault();
  const out = {};
  for (const name of ["Secure Preferences", "Preferences"]) {
    const json = readJson(join(dir, name));
    const settings = json?.extensions?.settings;
    if (settings) Object.assign(out, settings);
  }
  return out;
}

function isEnabled(info) {
  if (!info) return false;
  const reasons = info.disable_reasons;
  if (Array.isArray(reasons) && reasons.length > 0) return false;
  if (typeof reasons === "number" && reasons !== 0) return false;
  if (info.state === 0) return false;
  return true;
}

function resolveInstallDir(chromeId, info) {
  const raw = String(info.path || "").trim();
  if (!raw) return null;
  if (existsSync(join(raw, "manifest.json"))) return raw;
  const fromDefault = join(profileDefault(), "Extensions", raw);
  if (existsSync(join(fromDefault, "manifest.json"))) return fromDefault;
  const idDir = join(profileDefault(), "Extensions", chromeId);
  if (!existsSync(idDir)) return null;
  try {
    const versions = readdirSync(idDir)
      .map((name) => join(idDir, name))
      .filter((p) => {
        try {
          return statSync(p).isDirectory() && existsSync(join(p, "manifest.json"));
        } catch {
          return false;
        }
      })
      .sort();
    return versions.at(-1) || null;
  } catch {
    return null;
  }
}

function pickIcon(manifest) {
  const icons = manifest.action?.default_icon || manifest.browser_action?.default_icon || manifest.icons || {};
  if (typeof icons === "string") return icons;
  return icons["32"] || icons["48"] || icons["16"] || icons["128"] || "";
}

function localizeName(dir, name) {
  if (!name?.startsWith("__MSG_")) return name || "";
  const key = name.slice(6, -2);
  for (const locale of ["zh_CN", "zh_TW", "en", "en_US"]) {
    const messages = readJson(join(dir, "_locales", locale, "messages.json"));
    const value = messages?.[key]?.message;
    if (value) return value;
  }
  return key || name;
}

function isBundledChromePath(p) {
  const n = String(p || "").replace(/\\/g, "/").toLowerCase();
  if (n.includes("/application/") && n.includes("/resources/")) return true;
  return (
    n.includes("/opt/google/chrome/") ||
    n.includes("/usr/lib/chromium") ||
    n.includes("/usr/lib/chromium-browser") ||
    n.includes("/usr/share/chromium") ||
    n.includes("/snap/chromium/")
  );
}

export function listProfileExtensions() {
  const settings = extensionSettings();
  const list = [];
  for (const [chromeId, info] of Object.entries(settings)) {
    if (!isEnabled(info) || isBundledChromePath(info.path)) continue;
    const dir = resolveInstallDir(chromeId, info);
    if (!dir) continue;
    const manifest = readJson(join(dir, "manifest.json")) || info.manifest || {};
    const name = localizeName(dir, manifest.name || info.manifest?.name || chromeId);
    if (SKIP_NAME.test(name)) continue;
    const popup = manifest.action?.default_popup || manifest.browser_action?.default_popup || "";
    const newtab = manifest.chrome_url_overrides?.newtab || "";
    if (!popup && !newtab) continue;
    const iconRel = pickIcon(manifest);
    list.push({
      id: chromeId,
      name,
      enabled: true,
      chromeId,
      popupUrl: popup ? `chrome-extension://${chromeId}/${popup}` : "",
      openUrl: newtab ? `chrome-extension://${chromeId}/${newtab}` : "",
      iconUrl: iconRel ? `/api/extensions/${chromeId}/icon` : "",
      path: dir,
      iconRel,
    });
  }
  return list;
}

export function resolveProfileExtensionIcon(id) {
  const ext = listProfileExtensions().find((e) => e.id === id || e.chromeId === id);
  if (!ext?.path || !ext.iconRel) return null;
  const file = resolve(ext.path, ext.iconRel);
  const rel = relative(ext.path, file);
  if (!rel || rel.startsWith("..") || rel.startsWith("/") || rel.startsWith("\\")) return null;
  if (!existsSync(file)) return null;
  return { file, contentType: ICON_TYPES[extname(file).toLowerCase()] || "application/octet-stream" };
}

function mapBookmark(node, depth = 0) {
  if (!node || depth > 3) return null;
  if (node.type === "url" && node.url) {
    return { type: "url", name: node.name || node.url, url: node.url };
  }
  if (node.type === "folder") {
    const children = (node.children || []).map((c) => mapBookmark(c, depth + 1)).filter(Boolean);
    return { type: "folder", name: node.name || "文件夹", children };
  }
  return null;
}

export function getBookmarkBar() {
  const dir = profileDefault();
  const prefs = readJson(join(dir, "Preferences")) || {};
  const visible = prefs.bookmark_bar?.show_on_all_tabs !== false;
  const bookmarks = readJson(join(dir, "Bookmarks"));
  const items = (bookmarks?.roots?.bookmark_bar?.children || []).map((c) => mapBookmark(c)).filter(Boolean);
  return { visible, items };
}

export function getChromeUi() {
  return {
    bookmarkBar: getBookmarkBar(),
    extensions: listProfileExtensions(),
  };
}

export function getNewTabUrl() {
  const list = listProfileExtensions();
  const named = list.find((e) => /re-?newtab/i.test(e.name) && e.openUrl);
  return named?.openUrl || list.find((e) => e.openUrl)?.openUrl || "";
}
