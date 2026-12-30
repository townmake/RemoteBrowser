import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { getBrowser } from "./cdpClient.js";
import { appDataDir, listExtensions, saveExtensions } from "./dataStore.js";
import { getChromeUi, getNewTabUrl, listProfileExtensions, resolveProfileExtensionIcon } from "./profileUi.js";

let restarter = null;
let chain = Promise.resolve();

export function setChromeRestarter(fn) {
  restarter = fn;
}

function extensionsRoot() {
  return join(appDataDir(), "extensions");
}

function unpackedChromeId(absPath) {
  const hash = createHash("sha256").update(String(absPath).replace(/\//g, "\\")).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function manifestMeta(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const icons = raw.action?.default_icon || raw.icons || {};
    const iconRel = icons["32"] || icons["48"] || icons["16"] || icons["128"] || "";
    const popup = raw.action?.default_popup || "";
    return { iconRel, popup };
  } catch {
    return { iconRel: "", popup: "" };
  }
}

function publicList() {
  return listExtensions().map((ext) => {
    const meta = ext.path ? manifestMeta(ext.path) : { iconRel: "", popup: "" };
    const chromeId = ext.chromeId || (ext.path ? unpackedChromeId(ext.path) : "");
    return {
      id: ext.id,
      name: ext.name,
      enabled: !!ext.enabled,
      error: ext.error || "",
      uploadedAt: ext.uploadedAt || "",
      filename: ext.filename || "",
      chromeId,
      popupUrl: chromeId && meta.popup ? `chrome-extension://${chromeId}/${meta.popup}` : "",
      openUrl: "",
      iconUrl: meta.iconRel ? `/api/extensions/${ext.id}/icon` : "",
    };
  });
}

function findManifestDir(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (basename(dir) === "__MACOSX") continue;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    if (names.includes("manifest.json")) return dir;
    for (const name of names) {
      const p = join(dir, name);
      try {
        if (statSync(p).isDirectory()) stack.push(p);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function unzip(zipPath, dest) {
  mkdirSync(dest, { recursive: true });
  const tar = spawnSync("tar", ["-xf", zipPath, "-C", dest], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (tar.status === 0) return;

  if (platform() !== "win32") {
    const unzipBin = spawnSync("unzip", ["-o", zipPath, "-d", dest], { encoding: "utf8" });
    if (unzipBin.status === 0) return;
    const detail = [tar.stderr, tar.stdout, unzipBin.stderr, unzipBin.stdout].filter(Boolean).join("\n").trim();
    throw new Error(detail || "解压失败。请安装 tar 或 unzip，并上传未打包扩展的 zip（根目录或子目录里要有 manifest.json）");
  }

  const ps = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Expand-Archive -LiteralPath ${JSON.stringify(zipPath)} -DestinationPath ${JSON.stringify(dest)} -Force`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (ps.status !== 0) {
    const detail = [tar.stderr, tar.stdout, ps.stderr, ps.stdout].filter(Boolean).join("\n").trim();
    throw new Error(detail || "解压失败。请上传未打包扩展的 zip（根目录或子目录里要有 manifest.json）");
  }
}

function extensionName(manifestDir, fallback) {
  try {
    const raw = JSON.parse(readFileSync(join(manifestDir, "manifest.json"), "utf8"));
    const name = String(raw.name || "").trim();
    if (name && !name.startsWith("__MSG_")) return name;
  } catch {
    // ignore
  }
  return fallback;
}

async function applyChrome() {
  if (!restarter) throw new Error("Chrome 重启未就绪");
  await restarter();
}

export function listInstalledExtensions() {
  return publicList();
}

export function listRuntimeExtensions() {
  const uploaded = publicList().filter((e) => e.enabled && (e.popupUrl || e.openUrl));
  const seen = new Set(uploaded.map((e) => e.chromeId).filter(Boolean));
  const fromProfile = listProfileExtensions().filter((e) => !seen.has(e.chromeId));
  return [...uploaded, ...fromProfile];
}

export function isExtensionPopupUrl(url) {
  if (!url || !String(url).startsWith("chrome-extension://")) return false;
  if (String(url).includes("newtab")) return false;
  return listRuntimeExtensions().some((e) => {
    if (!e.popupUrl) return false;
    return url === e.popupUrl || url.startsWith(e.popupUrl);
  });
}

export function getSeatBrowserUi() {
  const { bookmarkBar } = getChromeUi();
  return { bookmarkBar, extensions: listRuntimeExtensions(), homeUrl: getNewTabUrl() };
}

const ICON_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export function resolveExtensionIcon(id) {
  const ext = listExtensions().find((e) => e.id === id || e.chromeId === id);
  if (ext?.path) {
    const { iconRel } = manifestMeta(ext.path);
    if (iconRel) {
      const file = resolve(ext.path, iconRel);
      const rel = relative(ext.path, file);
      if (rel && !rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\") && existsSync(file)) {
        return { file, contentType: ICON_TYPES[extname(file).toLowerCase()] || "application/octet-stream" };
      }
    }
  }
  return resolveProfileExtensionIcon(id);
}

export async function bindExtensionsToChrome() {
  const all = listExtensions();
  const pending = all.filter((e) => e.enabled && e.path);
  if (!pending.length) return;
  let session;
  try {
    const browser = await getBrowser();
    session = await browser.target().createCDPSession();
  } catch (err) {
    console.warn("bindExtensionsToChrome: no CDP session", err.message);
    return;
  }
  let changed = false;
  for (const ext of pending) {
    try {
      const result = await session.send("Extensions.loadUnpacked", { path: ext.path });
      const chromeId = result?.id;
      if (chromeId && ext.chromeId !== chromeId) {
        ext.chromeId = chromeId;
        changed = true;
        console.log(`Extension loaded: ${ext.name} (${chromeId})`);
      }
    } catch (err) {
      if (!ext.chromeId) {
        ext.chromeId = unpackedChromeId(ext.path);
        changed = true;
      }
      console.warn(`Extensions.loadUnpacked ${ext.name}: ${err.message}`);
    }
  }
  try {
    await session.detach();
  } catch {
    // ignore
  }
  if (changed) saveExtensions(all);
}

export async function installExtensionZip(filename, data) {
  if (!/\.zip$/i.test(filename)) throw new Error("请上传 .zip（未打包扩展，内含 manifest.json）");
  if (!data?.length) throw new Error("空文件");

  const id = randomBytes(8).toString("hex");
  const root = join(extensionsRoot(), id);
  mkdirSync(root, { recursive: true });
  const zipPath = join(root, "upload.zip");
  writeFileSync(zipPath, data);

  const record = {
    id,
    name: filename.replace(/\.zip$/i, ""),
    filename,
    path: "",
    enabled: false,
    error: "",
    uploadedAt: new Date().toISOString(),
  };
  const all = listExtensions();
  all.push(record);
  saveExtensions(all);

  try {
    unzip(zipPath, join(root, "unpacked"));
    const manifestDir = findManifestDir(join(root, "unpacked"));
    if (!manifestDir) {
      throw new Error("压缩包里没有 manifest.json。请上传 Chrome「已解压扩展」打成的 zip，不要上传 .crx 商店安装包");
    }
    record.name = extensionName(manifestDir, record.name);
    record.path = manifestDir;
    record.enabled = true;
    saveExtensions(all);
  } catch (err) {
    record.enabled = false;
    record.error = err.message || String(err);
    saveExtensions(all);
    return publicList().find((e) => e.id === id);
  }

  try {
    await applyChrome();
  } catch (err) {
    record.enabled = false;
    record.error = `文件已保存，但加载到 Chrome 失败：${err.message || err}`;
    saveExtensions(all);
  }
  return publicList().find((e) => e.id === id);
}

export async function removeExtension(id) {
  const all = listExtensions();
  const found = all.find((e) => e.id === id);
  if (!found) throw new Error("扩展不存在");
  const next = all.filter((e) => e.id !== id);
  saveExtensions(next);
  const dir = join(extensionsRoot(), id);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  if (found.enabled && found.path) await applyChrome();
  return publicList();
}

export function withExtensionLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => {},
    () => {},
  );
  return run;
}
