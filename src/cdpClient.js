import puppeteerCore from "puppeteer-core";
import { addExtra } from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { CDP_BASE_URL, STEALTH_ENABLED, isHeadless } from "./chrome.js";

// La plupart des évasions du plugin stealth s'accrochent à `onPageCreated`
// (injection de script sur chaque nouveau document), ce qui fonctionne aussi
// bien en `.connect()` qu'en `.launch()`. Seules celles basées sur
// `beforeLaunch` (ex: navigator.webdriver) ne se déclenchent pas ici — voir
// le flag ajouté à la main dans chrome.js.
const puppeteer = STEALTH_ENABLED ? addExtra(puppeteerCore).use(StealthPlugin()) : puppeteerCore;

let browserPromise = null;
let sessionPromise = null;
let watchSession = null;
let watchHandlers = null;

// Dev uniquement : cibler le Chrome d'un conteneur browser-remote DISTANT
// (ex: le service déployé, http://browser-remote:3000) pour tester la couche
// agent sans rebuild d'image. Chrome annonce son ws interne (127.0.0.1:9222)
// dans /json/version — non joignable de l'extérieur — donc on reconstruit
// l'URL ws avec le host externe (qui, lui, est proxié avec le Host rewriting
// nécessaire). Absent en prod → on se connecte au Chrome local via browserURL.
const EXTERNAL_CDP_URL = process.env.CDP_EXTERNAL_URL || "";

async function connectArgs() {
  if (!EXTERNAL_CDP_URL) return { browserURL: CDP_BASE_URL };
  const res = await fetch(`${EXTERNAL_CDP_URL}/json/version`);
  const { webSocketDebuggerUrl } = await res.json();
  const path = new URL(webSocketDebuggerUrl).pathname;
  return { browserWSEndpoint: `${EXTERNAL_CDP_URL.replace(/^http/, "ws")}${path}` };
}

// Connexion Puppeteer partagée vers le Chrome du conteneur. Réutilisée par la
// gestion des onglets (getSession, plus bas) ET par la couche agent
// (src/agent/*) — une seule connexion `.connect()` pour tout le process.
export async function getBrowser() {
  if (browserPromise) {
    const browser = await browserPromise;
    if (browser.connected) return browser;
    // reconnexion : la session CDP en cache est morte avec l'ancien browser.
    sessionPromise = null;
  }
  browserPromise = puppeteer.connect(await connectArgs());
  return browserPromise;
}

export async function resetBrowserConnection() {
  const pending = browserPromise;
  browserPromise = null;
  sessionPromise = null;
  watchSession = null;
  watchHandlers = null;
  if (!pending) return;
  try {
    const browser = await pending;
    browser.disconnect();
  } catch {
    // Chrome 已重启，旧连接失效是正常的
  }
}

async function getSession() {
  const browser = await getBrowser();
  if (!sessionPromise) sessionPromise = browser.target().createCDPSession();
  return sessionPromise;
}

export async function watchPageTargets({ onCreated, onDestroyed, onChanged }) {
  const session = await getSession();
  if (watchSession === session && watchHandlers) return;

  if (watchSession && watchHandlers) {
    watchSession.off("Target.targetCreated", watchHandlers.created);
    watchSession.off("Target.targetDestroyed", watchHandlers.destroyed);
    watchSession.off("Target.targetInfoChanged", watchHandlers.changed);
  }

  const handlers = {
    created: ({ targetInfo }) => {
      if (!isWatchablePage(targetInfo)) return;
      onCreated?.(targetInfo);
    },
    destroyed: ({ targetId }) => onDestroyed?.(targetId),
    changed: ({ targetInfo }) => {
      if (!isWatchablePage(targetInfo)) return;
      onChanged?.(targetInfo);
    },
  };
  await session.send("Target.setDiscoverTargets", { discover: true });
  session.on("Target.targetCreated", handlers.created);
  session.on("Target.targetDestroyed", handlers.destroyed);
  session.on("Target.targetInfoChanged", handlers.changed);
  watchSession = session;
  watchHandlers = handlers;
}

function isWatchablePage(info) {
  if (!info || info.type !== "page") return false;
  const url = info.url || "";
  return !url.startsWith("chrome://") && !url.startsWith("chrome-untrusted://") && !url.startsWith("devtools://");
}

// Chrome headless n'expose pas de notion de "page active/focus" via
// /json/list — Target.activateTarget est la seule façon fiable de désigner
// un onglet comme actif. On passe par une session CDP sur la cible
// navigateur elle-même : les commandes du domaine Target y sont valides pour
// n'importe quel targetId, pas seulement la cible de la session.
export async function activateTab(id) {
  const session = await getSession();
  await session.send("Target.activateTarget", { targetId: id });
}

export async function openTab(url, { newWindow = false } = {}) {
  const session = await getSession();
  try {
    const { targetId } = await session.send("Target.createTarget", { url, newWindow });
    return targetId;
  } catch (err) {
    // 无头模式下部分 Chrome 对 newWindow 支持不完整，退回普通新标签，席位仍可投屏。
    if (!newWindow) throw err;
    const { targetId } = await session.send("Target.createTarget", { url, newWindow: false });
    return targetId;
  }
}

export async function closeTab(id) {
  const session = await getSession();
  await session.send("Target.closeTarget", { targetId: id });
}

export async function minimizeWindow(targetId) {
  await setWindowBounds(targetId, { windowState: "minimized" });
}

export async function setWindowBounds(targetId, bounds) {
  try {
    const session = await getSession();
    const { windowId } = await session.send("Browser.getWindowForTarget", { targetId });
    await session.send("Browser.setWindowBounds", { windowId, bounds });
  } catch (err) {
    if (isHeadless()) return;
    throw err;
  }
}

export async function getTargetInfo(targetId) {
  const session = await getSession();
  const { targetInfo } = await session.send("Target.getTargetInfo", { targetId });
  return targetInfo;
}

// Garantit qu'au démarrage du serveur, un onglet about:blank est déjà ouvert
// (l'utilisateur n'a qu'à taper une adresse, pas besoin de cliquer sur +).
export async function ensureDefaultTab() {
  const res = await fetch(`${CDP_BASE_URL}/json/list`);
  const targets = await res.json();
  const pages = targets.filter(
    (t) => t.type === "page" && !t.url.startsWith("chrome://") && !t.url.startsWith("chrome-untrusted://")
  );
  if (pages.length === 0) await openTab("about:blank");
}
