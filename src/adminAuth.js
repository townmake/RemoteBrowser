import { randomBytes } from "node:crypto";
import { parseCookies } from "./seats.js";
import { verifyAdmin } from "./dataStore.js";

export const ADMIN_COOKIE = "br_admin";
const sessions = new Map();

export function adminFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  if (!token) return null;
  return sessions.get(token) || null;
}

export function adminLogin(username, password) {
  if (!verifyAdmin(username, password)) return null;
  const token = randomBytes(24).toString("hex");
  const session = { username, role: "admin" };
  sessions.set(token, session);
  return { token, session };
}

export function adminLogout(req) {
  const token = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  const session = token ? sessions.get(token) : null;
  if (token) sessions.delete(token);
  return session;
}

export function adminCookieHeader(token, { clear = false } = {}) {
  if (clear) return `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  return `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;
}
