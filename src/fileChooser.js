import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { dataDir } from "./paths.js";

const pending = new Map();

function uploadRoot(owner) {
  const safe = String(owner || "anon").replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(dataDir(), "app-data", "uploads", safe);
}

function sanitizeName(name) {
  return String(name || "file").replace(/[/\\]/g, "").replace(/^\.+/, "") || "file";
}

export function registerFileChooser(entry) {
  for (const [oldId, old] of pending) {
    if (old.owner === entry.owner) pending.delete(oldId);
  }
  const id = randomBytes(12).toString("hex");
  pending.set(id, { ...entry, createdAt: Date.now() });
  return id;
}

export async function applyChooserFiles(id, owner, files) {
  const chooser = pending.get(id);
  if (!chooser || chooser.owner !== owner) {
    throw new Error("上传窗口已失效，请在页面上重新点击上传");
  }
  if (!files.length) throw new Error("请选择文件");
  const dir = join(uploadRoot(owner), id);
  mkdirSync(dir, { recursive: true });
  const paths = [];
  for (const file of files) {
    const path = join(dir, sanitizeName(file.filename));
    writeFileSync(path, file.data);
    paths.push(path);
  }
  try {
    await chooser.applyFiles(paths);
  } finally {
    pending.delete(id);
  }
}

export function cancelFileChooser(id, owner) {
  const chooser = pending.get(id);
  if (!chooser || chooser.owner !== owner) return false;
  pending.delete(id);
  try {
    chooser.cancel?.();
  } catch {
    // ignore
  }
  return true;
}

export function clearChoosersForOwner(owner) {
  for (const [id, chooser] of pending) {
    if (chooser.owner !== owner) continue;
    pending.delete(id);
    try {
      chooser.cancel?.();
    } catch {
      // ignore
    }
  }
  try {
    rmSync(uploadRoot(owner), { recursive: true, force: true });
  } catch {
    // ignore
  }
}
