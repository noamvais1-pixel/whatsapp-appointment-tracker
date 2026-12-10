import path from "node:path";
import { config, DATA_DIR } from "./config.js";
import { startClient, state, getClient, sendToSelf, hardReconnect, isReconnecting, waitForInternet, markDeletedOnPage, reconnectPolicy, closeForShutdown, closeLeftoverChrome } from "./whatsapp.js";
import { startServer, closeServer } from "./server.js";
import { acquireLock, releaseLock } from "./lifecycle.js";
import { processPending } from "./processor.js";
import { buildDigest, localDateKey } from "./digest.js";
import * as store from "./db.js";
import { checkNoReplies } from "./noreply.js";
import { closePastAppointments } from "./expire.js";
import { heartbeat } from "./whatsapp.js";
import { summary } from "./status.js";
import { syncCalendar } from "./calendar.js";
import { startUpdater } from "./updater.js";
import { notify } from "./notify.js";
import { maintainAutoMedia } from "./media.js";
import { tr } from "./i18n.js";

if (!config.geminiKey) {
  console.error("\nGEMINI_API_KEY is not set. Open the .env file, paste your Gemini API key after GEMINI_API_KEY=, then run again.\n");
  process.exit(1);
}

// Only one copy of the tracker per project folder: two copies would share one WhatsApp login and keep
// closing each other's hidden Chrome. The lock is taken before anything else starts.
const LOCK_FILE = path.join(DATA_DIR, "tracker.pid");
const lock = acquireLock(LOCK_FILE);
if (!lock.ok) {
  console.error(`\nThe tracker is already running from this folder${lock.pid ? ` (process ${lock.pid})` : ""}. ` +
    `Not starting a second copy, and no Chrome was opened.\nOpen http://localhost:${config.port} to use it, or quit it first.\n`);
  process.exit(1);
}
process.on("exit", () => releaseLock(LOCK_FILE));

console.log(`Model: ${config.geminiModel} | Timezone: ${config.timezone} | backfill: ${config.backfillDays} days | groups: ${config.ignoreGroups ? "ignored" : "included"}`);

// The dashboard port: if it is taken (another program, or a copy started some other way), stop here, before Chrome.
try {
  await startServer(getClient);
} catch (e) {
  console.error(e.code === "EADDRINUSE"
    ? `\nPort ${config.port} is already in use - another copy of the tracker (or another program) has it. Not starting, and no Chrome was opened.\n`
    : `\nThe dashboard could not start: ${e.message}\n`);
  releaseLock(LOCK_FILE);
  process.exit(1);
}

// Keep the Mac from going to idle-sleep while the tracker runs (it cannot read messages while asleep).
// Closing the lid still sleeps the Mac. Set KEEP_AWAKE=false in .env to turn this off.
if ((process.env.KEEP_AWAKE || "true").toLowerCase() !== "false" && process.platform === "darwin") {
  import("node:child_process").then(({ spawn }) => {
    const c = spawn("caffeinate", ["-i", "-w", String(process.pid)], { detached: true, stdio: "ignore" });
    c.unref();
    console.log("[power] keeping the Mac awake while the tracker runs (KEEP_AWAKE=false to disable)");
  });
}

// A Chrome left on this folder's WhatsApp profile by a copy that crashed would block the new one.
await closeLeftoverChrome();
// After a restart with no network yet (e.g. the Mac just booted), wait for it before opening WhatsApp Web.
await waitForInternet();
startClient({
  onReady: () => {
    console.log("[tracker] watching for new messages");
    checkNoReplies().catch((e) => console.error("[noreply]", e.message));
    try { maintainAutoMedia(); } catch (e) { console.error("[media]", e.message); }
  },
});
// Download voice notes and pictures that were missed and delete the ones past MEDIA_KEEP_DAYS, every hour.
setInterval(() => { try { maintainAutoMedia(); } catch (e) { console.error("[media]", e.message); } }, 60 * 60_000);
setInterval(() => {
  if (state.status !== "ready" || state.backfill) return;
  try { closePastAppointments(); } catch (e) { console.error("[expire]", e.message); }
  checkNoReplies().catch((e) => console.error("[noreply]", e.message));
}, 10 * 60_000);
try { closePastAppointments(); } catch (e) { console.error("[expire]", e.message); }

// Every 45 seconds, extract from chats whose newest message is at least 90s old (lets a back-and-forth finish first).
setInterval(async () => {
  if (state.status !== "ready" || state.backfill) return;
  try {
    await processPending({ minAgeSec: 90 });
  } catch (e) {
    console.error("[tracker] processing error:", e.message);
  }
}, 45_000);

// Optional daily agenda sent to your own WhatsApp number ("message yourself").
if (config.dailyDigestTime) {
  setInterval(async () => {
    const now = new Date();
    const hm = now.toLocaleTimeString("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit" });
    const today = localDateKey(now);
    if (hm !== config.dailyDigestTime || store.getMeta("last_digest_day") === today || state.status !== "ready") return;
    try {
      await sendToSelf(getClient(), buildDigest(now));
      store.setMeta("last_digest_day", today);
      console.log("[digest] sent today's agenda to your own WhatsApp");
    } catch (e) {
      console.error("[digest] failed:", e.message);
    }
  }, 30_000);
}

startUpdater();

// Mirror meetings and calls into the Mac Calendar (which iCloud carries to the iPhone).
setTimeout(() => syncCalendar(), 30_000);
setInterval(() => syncCalendar(), 3 * 60_000);

// Deletions the live event missed (e.g. during a reconnect) still show up on the page as "deleted" placeholders.
setInterval(() => markDeletedOnPage(), 10 * 60_000);

// Self-test every minute; if the Mac was asleep (the timer jumped), skip one tick so it can finish waking.
let lastTick = Date.now();
setInterval(() => {
  const gap = Date.now() - lastTick;
  lastTick = Date.now();
  if (gap > 3 * 60_000) {
    // Give the Mac a minute to finish waking (network, disk) before judging the link.
    console.log(`[power] the Mac was asleep for ~${Math.round(gap / 60_000)} min - checking the WhatsApp link in a minute`);
    return;
  }
  heartbeat().catch((e) => console.error("[heartbeat]", e.message));
}, 60_000);
setTimeout(() => heartbeat().catch(() => {}), 20_000);

// Tell the user when the overall status changes (working <-> not working).
let lastLevel = null;
setInterval(() => {
  try {
    const s = summary();
    if (lastLevel && s.level !== lastLevel) {
      if (s.level === "bad") notify(tr("מעקב פגישות - לא עובד", "Tracker - not working"), s.text);
      else if (lastLevel === "bad" && s.level === "ok") notify(tr("מעקב פגישות", "Tracker"), tr("חזר לעבוד: ", "Working again: ") + s.text);
    }
    lastLevel = s.level;
  } catch {}
}, 30_000);

// Watchdog: WhatsApp Web occasionally hangs while "loading chats" and never reports ready.
// If we sit in a connecting state for more than 5 minutes, restart the connection (a gentle
// reconnect alone can take ~3 min: closing Chrome, up to 2 min to start it again).
// A failed start or a dropped link ("disconnected") is retried after 5 s, then 10 s, 20 s ... up to 5 min
// between tries; after 10 tries in a row that never got back to "ready", it stops and says so.
let stuckSince = null;
setInterval(() => {
  const connecting = ["starting", "authenticating"].includes(state.status);
  const dropped = state.status === "disconnected";
  if ((!connecting && !dropped) || isReconnecting() || reconnectPolicy.gaveUp) { stuckSince = null; return; }
  stuckSince ??= Date.now();
  const limit = dropped ? reconnectPolicy.delay() : 5 * 60_000;
  if (Date.now() - stuckSince > limit) {
    stuckSince = null;
    hardReconnect(dropped ? "link dropped" : "connection hung").catch((e) => console.error("[watchdog] reconnect failed:", e.message));
  }
}, 5_000);

// Quitting (Ctrl+C, the dashboard's Exit button, an update, launch.sh, a crash): stop the dashboard, close
// WhatsApp and its hidden Chrome, remove the lock, then exit. If closing hangs, exit anyway after 30 s
// (a Chrome left behind is closed by the next start).
let stopping = null;
export function shutdown(code = 0, why = "") {
  if (stopping) return stopping;
  console.log(`\nShutting down${why ? ` (${why})` : ""}... closing WhatsApp and its hidden Chrome`);
  setTimeout(() => { console.error("[shutdown] closing took too long - exiting now"); releaseLock(LOCK_FILE); process.exit(code || 1); }, 30_000);
  stopping = (async () => {
    closeServer();
    try { await closeForShutdown(); } catch (e) { console.error("[shutdown]", e.message); }
    releaseLock(LOCK_FILE);
    console.log("[shutdown] done");
    process.exit(code);
  })();
  return stopping;
}
process.on("SIGINT", () => shutdown(0, "Ctrl+C"));
process.on("SIGTERM", () => shutdown(0, "asked to stop"));
process.on("SIGHUP", () => shutdown(0, "terminal closed"));
// Force a reconnect from a terminal (kill -USR2 <pid>), e.g. to test that a reconnect leaves exactly one Chrome.
process.on("SIGUSR2", () => hardReconnect("asked by SIGUSR2").catch((e) => console.error("[whatsapp] reconnect failed:", e.message)));
process.on("uncaughtException", (e) => { console.error("[error] crash:", e?.stack || e); shutdown(1, "crash"); });

// When WhatsApp logs the tracker out, whatsapp-web.js re-injects into the page twice at once and
// throws where nothing catches it (2026-10-08: "window['onQRChangedEvent'] already exists").
// Stay up instead of dying: the watchdog reconnects, the dashboard shows a fresh QR code and the
// status notification tells the user to scan it. (So unlike a crash, this does not shut the tracker down.)
process.on("unhandledRejection", (e) => console.error("[error] unexpected:", e?.stack || e));
