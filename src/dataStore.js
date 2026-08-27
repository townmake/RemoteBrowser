import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "./paths.js";

const MAX_USERS = 6;

export function appDataDir() {
  if (process.env.CHROME_USER_DATA_DIR) {
    return join(dirname(process.env.CHROME_USER_DATA_DIR), "app-data");
  }
  return join(dataDir(), "app-data");
}

function configPath() {
  return join(appDataDir(), "config.json");
}

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !password) return false;
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  const actual = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function defaultConfig() {
  return {
    admin: { username: "admin", passwordHash: hashPassword("admin") },
    users: [
      { username: "user1", passwordHash: hashPassword("user1"), seatId: "seat-1" },
      { username: "user2", passwordHash: hashPassword("user2"), seatId: "seat-2" },
      { username: "user3", passwordHash: hashPassword("user3"), seatId: "seat-3" },
    ],
    extensions: [],
    display: { preset: "hd" },
  };
}

let cache = null;

export function loadConfig() {
  if (cache) return cache;
  mkdirSync(appDataDir(), { recursive: true });
  const file = configPath();
  if (!existsSync(file)) {
    cache = defaultConfig();
    saveConfig(cache);
    return cache;
  }
  try {
    cache = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    cache = defaultConfig();
  }
  if (!cache.admin) cache.admin = defaultConfig().admin;
  if (!Array.isArray(cache.users)) cache.users = defaultConfig().users;
  if (!Array.isArray(cache.extensions)) cache.extensions = [];
  cache.display = normalizeDisplay(cache.display);
  return cache;
}

export function saveConfig(next = cache) {
  cache = next;
  mkdirSync(appDataDir(), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(cache, null, 2), "utf8");
}

export function listUsersPublic() {
  return loadConfig().users.map(({ username, seatId }) => ({ username, seatId }));
}

export function findUser(username) {
  return loadConfig().users.find((u) => u.username === username) || null;
}

export function getSeatIds() {
  return loadConfig().users.map((u) => u.seatId);
}

export function createUser(username, password) {
  const name = String(username || "").trim();
  if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,32}$/.test(name)) {
    throw new Error("用户名需为 2–32 位字母、数字、下划线或中文");
  }
  if (!password || String(password).length < 3) throw new Error("密码至少 3 位");
  const cfg = loadConfig();
  if (cfg.users.some((u) => u.username === name) || cfg.admin.username === name) {
    throw new Error("用户名已存在");
  }
  if (cfg.users.length >= MAX_USERS) throw new Error(`最多 ${MAX_USERS} 个席位用户`);
  const used = new Set(cfg.users.map((u) => u.seatId));
  let n = 1;
  while (used.has(`seat-${n}`)) n += 1;
  const user = { username: name, passwordHash: hashPassword(password), seatId: `seat-${n}` };
  cfg.users.push(user);
  saveConfig(cfg);
  return { username: user.username, seatId: user.seatId };
}

export function updateUserPassword(username, password) {
  if (!password || String(password).length < 3) throw new Error("密码至少 3 位");
  const cfg = loadConfig();
  const user = cfg.users.find((u) => u.username === username);
  if (!user) throw new Error("用户不存在");
  user.passwordHash = hashPassword(password);
  saveConfig(cfg);
}

export function deleteUser(username) {
  const cfg = loadConfig();
  if (cfg.users.length <= 1) throw new Error("至少保留一个席位用户");
  const next = cfg.users.filter((u) => u.username !== username);
  if (next.length === cfg.users.length) throw new Error("用户不存在");
  cfg.users = next;
  saveConfig(cfg);
}

export function verifyAdmin(username, password) {
  const { admin } = loadConfig();
  return username === admin.username && verifyPassword(password, admin.passwordHash);
}

export function updateAdminPassword(password) {
  if (!password || String(password).length < 3) throw new Error("密码至少 3 位");
  const cfg = loadConfig();
  cfg.admin.passwordHash = hashPassword(password);
  saveConfig(cfg);
}

export function listExtensions() {
  return loadConfig().extensions;
}

export function saveExtensions(list) {
  const cfg = loadConfig();
  cfg.extensions = list;
  saveConfig(cfg);
}

export function enabledExtensionPaths() {
  return loadConfig()
    .extensions.filter((e) => e.enabled && e.path)
    .map((e) => e.path);
}

export const displayEvents = new EventEmitter();

export const DISPLAY_PRESETS = [
  { id: "smooth", label: "流畅", hint: "省带宽，画面略糊，适合网络较差", quality: 70, scale: 1 },
  { id: "standard", label: "标准", hint: "与原先默认接近，清晰度与流畅度平衡", quality: 80, scale: 1 },
  { id: "hd", label: "高清", hint: "文字更清楚，适合局域网（推荐）", quality: 90, scale: 1.5 },
  { id: "ultra", label: "超清", hint: "最清晰，流量和 CPU 占用最高", quality: 92, scale: 2 },
];

function normalizeDisplay(display) {
  const id = display?.preset;
  if (DISPLAY_PRESETS.some((p) => p.id === id)) return { preset: id };
  return { preset: "hd" };
}

export function listDisplayPresets() {
  return DISPLAY_PRESETS.map(({ id, label, hint, quality, scale }) => ({ id, label, hint, quality, scale }));
}

export function getDisplaySettings() {
  const preset = DISPLAY_PRESETS.find((p) => p.id === loadConfig().display.preset) || DISPLAY_PRESETS[2];
  return { id: preset.id, label: preset.label, hint: preset.hint, quality: preset.quality, scale: preset.scale };
}

export function setDisplayPreset(id) {
  const preset = DISPLAY_PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error("无效的清晰度档位");
  const cfg = loadConfig();
  cfg.display = { preset: preset.id };
  saveConfig(cfg);
  const settings = getDisplaySettings();
  displayEvents.emit("changed", settings);
  return settings;
}
