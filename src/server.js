import http from "node:http";
import { WebSocketServer } from "ws";
import { spawnChrome, waitForChrome, restartChrome } from "./chrome.js";
import { resolveChrome } from "./chromeResolver.js";
import { proxyHttp, proxyWs, isProxiedPath } from "./proxy.js";
import { handleAppRoute } from "./routes.js";
import { handleAgentRoute } from "./agent/routes.js";
import { attachScreencast } from "./screencast.js";
import {
  closeOrphanPages,
  restoreActiveSeats,
  sessionFromRequest,
  resolveSeatTab,
  claimSeat,
  startSeatTargetWatch,
  startSeatIdleWatcher,
} from "./seats.js";
import { adminFromRequest } from "./adminAuth.js";
import { resetBrowserConnection } from "./cdpClient.js";
import { bindExtensionsToChrome, setChromeRestarter } from "./extensions.js";
import { loadConfig } from "./dataStore.js";
import { startAccessLog } from "./accessLog.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const SCREENCAST_RE = /^\/api\/tabs\/([^/]+)\/screencast$/;
const SEAT_CAST_RE = /^\/api\/seat\/screencast$/;

// Toute erreur de mise en route de Chrome porte déjà un message rédigé pour
// l'utilisateur (chemin cherché, paquet manquant, quoi faire) : on l'affiche
// tel quel plutôt qu'une stack trace, qui n'apprendrait rien de plus.
try {
  loadConfig();
  startAccessLog();
  spawnChrome(await resolveChrome());
  await waitForChrome();
} catch (err) {
  console.error(err.userFacing ? `\n${err.message}\n` : err);
  process.exit(1);
}
console.log("Chrome CDP prêt.");
await closeOrphanPages();
await startSeatTargetWatch();
await startSeatIdleWatcher();
await bindExtensionsToChrome();

setChromeRestarter(async () => {
  console.log("Restarting Chrome to apply extensions…");
  await restartChrome();
  await resetBrowserConnection();
  await closeOrphanPages();
  await restoreActiveSeats();
  await startSeatTargetWatch();
  await bindExtensionsToChrome();
  console.log("Chrome restarted.");
});

const screencastWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 2 * 1024 * 1024 });

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (isProxiedPath(pathname)) {
    return proxyHttp(req, res);
  }
  const onError = (err) => {
    console.error(err);
    if (res.headersSent) return;
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err.message }));
  };
  // La couche agent (/api/agent/*) est tentée d'abord ; si elle ne prend pas la
  // route, on retombe sur les routes app classiques (UI, /api/tabs).
  handleAgentRoute(req, res, pathname)
    .then((handled) => {
      if (!handled) return handleAppRoute(req, res, pathname);
    })
    .catch(onError);
});

server.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (SEAT_CAST_RE.test(pathname)) {
    const session = sessionFromRequest(req);
    if (!session) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    resolveSeatTab(session.seatId)
      .then((tabId) => {
        if (!tabId) {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        screencastWss.handleUpgrade(req, socket, head, (clientWs) => {
          claimSeat(session.seatId, clientWs);
          attachScreencast(clientWs, tabId, { seatId: session.seatId });
        });
      })
      .catch(() => socket.destroy());
    return;
  }
  const screencastMatch = pathname.match(SCREENCAST_RE);
  if (screencastMatch) {
    if (!adminFromRequest(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    screencastWss.handleUpgrade(req, socket, head, (clientWs) => {
      attachScreencast(clientWs, screencastMatch[1]);
    });
  } else if (isProxiedPath(pathname)) {
    proxyWs(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`browser-remote listening on http://${HOST}:${PORT}`);
});
