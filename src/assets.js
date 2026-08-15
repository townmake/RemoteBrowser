import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Un binaire compilé n'a pas de `src/public/` à côté de lui : l'UI doit voyager
// DANS l'exécutable. `scripts/build.mjs` écrit donc `src/generated/assets.js`
// (l'index.html transformé en module) juste avant le build, et le supprime
// juste après — il n'existe que le temps que le bundler l'avale.
//
// Conséquence : en dev et dans l'image Docker (où `src/public/` est bien là),
// ce module est absent, on retombe sur la lecture du fichier — donc éditer
// l'HTML reste immédiat, sans étape de génération. Et comme le fichier généré
// ne survit pas au build, il ne peut pas non plus servir une UI périmée.
let html;
let loginHtml;
let seatHtml;
let adminHtml;
let adminLoginHtml;
try {
  ({
    INDEX_HTML: html,
    LOGIN_HTML: loginHtml,
    SEAT_HTML: seatHtml,
    ADMIN_HTML: adminHtml,
    ADMIN_LOGIN_HTML: adminLoginHtml,
  } = await import("./generated/assets.js"));
} catch {
  const dir = dirname(fileURLToPath(import.meta.url));
  html = await readFile(join(dir, "public", "index.html"), "utf8");
  loginHtml = await readFile(join(dir, "public", "login.html"), "utf8");
  seatHtml = await readFile(join(dir, "public", "seat.html"), "utf8");
  adminHtml = await readFile(join(dir, "public", "admin.html"), "utf8");
  adminLoginHtml = await readFile(join(dir, "public", "admin-login.html"), "utf8");
}

export const INDEX_HTML = html;
export const LOGIN_HTML = loginHtml;
export const SEAT_HTML = seatHtml;
export const ADMIN_HTML = adminHtml;
export const ADMIN_LOGIN_HTML = adminLoginHtml;
