import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { appDataDir } from "./dataStore.js";

let logFile = null;

function pad(n) {
  return String(n).padStart(2, "0");
}

function stamp(d = new Date()) {
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return {
    date,
    time,
    compact: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    datetime: `${date} ${time}`,
  };
}

export function logsDir() {
  return process.env.ACCESS_LOG_DIR || join(appDataDir(), "logs");
}

export function currentAccessLogFile() {
  return logFile;
}

function uniqueLogPath(dir, date, compact) {
  let path = join(dir, `login-${date}_${compact}.txt`);
  let n = 2;
  while (existsSync(path)) {
    path = join(dir, `login-${date}_${compact}-${n}.txt`);
    n += 1;
  }
  return path;
}

export function startAccessLog() {
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const { date, compact, datetime } = stamp();
  logFile = uniqueLogPath(dir, date, compact);
  const header = [
    `======== 服务启动 ${datetime} ========`,
    `日志文件: ${logFile}`,
    `说明: 每次启动按日期+时间新建文件，不会覆盖历史记录。`,
    "",
  ].join("\n");
  appendFileSync(logFile, `${header}\n`, "utf8");
  console.log(`登录记录: ${logFile}`);
  return logFile;
}

export function clientIp(req) {
  if (!req) return "-";
  const xf = req.headers?.["x-forwarded-for"];
  if (xf) return String(xf).split(",")[0].trim();
  const ip = req.socket?.remoteAddress || "-";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function logAccess({ action, role = "席位用户", username = "-", seatId = "-", reason = "", req } = {}) {
  if (!logFile) startAccessLog();
  const ip = req ? clientIp(req) : "-";
  const extra = reason ? `  说明=${reason}` : "";
  const line = `[${stamp().datetime}] ${action}  角色=${role}  用户=${username || "-"}  席位=${seatId || "-"}  IP=${ip}${extra}\n`;
  try {
    appendFileSync(logFile, line, "utf8");
  } catch (err) {
    console.warn("access log:", err.message);
  }
}
