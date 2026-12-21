import pkg from "whatsapp-web.js";
import fs from "node:fs";
import dns from "node:dns";
import qrcodeTerminal from "qrcode-terminal";
import QRCode from "qrcode";
import { config, chatAllowed } from "./config.js";
import * as store from "./db.js";
import { processPending } from "./processor.js";
import { notify } from "./notify.js";
import { tr } from "./i18n.js";
import { ReconnectPolicy, closeProfileChrome, profileDirFor } from "./lifecycle.js";

const { Client, LocalAuth } = pkg;

export const state = {
  status: "starting", // starting | qr | authenticating | ready | disconnected | switching
  qrDataUrl: null,
  me: null,
  backfill: null, // { total, done, chat }
  lastError: null,
  health: {
    whatsapp: null, gemini: null,          // human-readable problems, or null
    lastOkAt: null, readErrors: 0,         // last successful chat read
    lastMessageAt: null,                   // last message seen arriving (in or out)
    lastHeartbeatAt: null, heartbeatFails: 0, // last time the WhatsApp page proved it is alive
    lastGeminiOkAt: null, lastNoReplyCheckAt: null,
    startedAt: Date.now(),
  },
};

// Errors that look like the WhatsApp library being out of step with WhatsApp Web
// (minified one-letter errors, failed page evaluation, missing internal functions).
const looksLikeBreakage = (msg) => /^[a-z]{1,2}$/i.test(msg.trim()) || /Evaluation failed|is not a function|Cannot read propert|Execution context/i.test(msg);

export function reportRead(ok, err) {
  const h = state.health;
  if (ok) {
    h.readErrors = 0; h.lastOkAt = Date.now();
    if (h.whatsapp) { h.whatsapp = null; console.log("[health] WhatsApp reading works again"); }
    return;
  }
  h.readErrors++;
  const msg = String(err?.message || err);
  // The WhatsApp Web page reloaded underneath us and the library kept a stale handle:
  // every read now fails with "detached Frame". Treat it as a dropped link so the watchdog reconnects.
  if (h.readErrors >= 4 && transientPage(msg) && state.status === "ready") {
    state.status = "disconnected";
    state.lastError = tr("החיבור לוואטסאפ התנתק מאחורי הקלעים", "the WhatsApp connection dropped in the background");
    console.warn("[health] page handle is stale (detached frame) - marking link as dropped so it reconnects");
    return;
  }
  if (h.readErrors >= 2 && looksLikeBreakage(msg) && !h.whatsapp) {
    h.whatsapp = tr("התוכנה מחוברת אבל לא מצליחה לקרוא הודעות. כנראה וואטסאפ שינה משהו וצריך עדכון של התוכנה.", "The tracker is connected but can't read messages. WhatsApp probably changed something and the tracker needs an update.");
    console.error(`[health] WhatsApp reading is broken (error "${msg.slice(0, 60)}")`);
    notify(tr("מעקב פגישות - בעיה", "Tracker - problem"), tr("וואטסאפ שינה משהו; התוכנה לא מצליחה לקרוא הודעות. צריך עדכון.", "WhatsApp changed something; the tracker can't read messages. It needs an update."));
  }
}
export function reportGemini(ok, err) {
  const h = state.health;
  if (ok) { h.lastGeminiOkAt = Date.now(); if (h.gemini) { h.gemini = null; console.log("[health] Gemini works again"); } return; }
  const msg = String(err?.message || err);
  const quota = /RESOURCE_EXHAUSTED|quota/i.test(msg);
  const text = /API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)
    ? tr("מפתח ה-Gemini לא תקין. יש לבדוק את GEMINI_API_KEY בקובץ .env.", "The Gemini key isn't valid. Check GEMINI_API_KEY in the .env file.")
    : quota ? tr("מכסת Gemini החינמית נגמרה להיום; הקריאה תמשיך כשהמכסה תתחדש (או להפעיל חיוב על המפתח).", "The free Gemini quota is used up for today; reading continues when it renews (or turn on billing for the key).")
    : tr("Gemini לא זמין כרגע: ", "Gemini isn't available right now: ") + msg.slice(0, 80);
  if (h.gemini !== text) {
    h.gemini = text;
    console.error(`[health] Gemini problem: ${text}`);
    if (!quota) notify(tr("מעקב פגישות - בעיה", "Tracker - problem"), text);
  }
}

function senderName(msg, chat) {
  if (msg.fromMe) return "Me";
  if (!chat.isGroup) return chat.name || msg.from;
  return msg._data?.notifyName || msg.author || "Someone";
}

const MEDIA_TYPES = new Set(["image", "video", "ptt", "audio", "document", "sticker"]);
function messageText(msg) {
  if (msg.type === "chat") return msg.body;
  const caption = msg.body ? ` ${msg.body}` : "";
  if (msg.type === "image") return `[תמונה]${caption}`;
  if (msg.type === "video") return `[סרטון]${caption}`;
  if (msg.type === "ptt") return "[הודעה קולית]";
  if (msg.type === "audio") return "[קובץ שמע]";
  if (msg.type === "document") return `[קובץ${msg._data?.filename ? ": " + msg._data.filename : ""}]${caption}`;
  if (msg.type === "sticker") return "[סטיקר]";
  if (msg.type === "location") return "[shared a location]";
  if (msg.type === "vcard") return contactText([msg.body]);
  if (msg.type === "call_log") return callText(msg);
  if (msg.type === "multi_vcard") return contactText((msg._data?.vcardList || []).map((v) => v.vcard).concat(msg.vCards || []));
  // An invitation to join a WhatsApp group (a card with the group's name and a "join" button on the phone)
  if (msg.type === "groups_v4_invite") {
    const name = String(msg._data?.inviteGrpName || msg.inviteV4?.groupName || "").trim();
    const note = String(msg._data?.comment || "").replace(/[\u200e\u200f]/g, "").trim();
    return tr("[הזמנה לקבוצה", "[Group invitation") + (name ? `: ${name}` : "") + "]" + (note ? ` ${note}` : "");
  }
  return null; // reactions, call logs, etc.
}
// A WhatsApp call, as a line in the chat: "📞 Voice call · missed", "🎥 Video call · 3:12"
export function callText(msg) {
  const d = msg._data || {};
  const video = !!d.isVideoCall;
  const kind = video ? tr("🎥 שיחת וידאו", "🎥 Video call") : tr("📞 שיחה קולית", "📞 Voice call");
  const secs = Number(d.callDuration) || 0;
  const outcome = String(d.callOutcome || "");
  let how;
  if (secs > 0) how = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  else if (/reject|declin/i.test(outcome)) how = msg.fromMe ? tr("לא נענתה", "not answered") : tr("נדחתה", "declined");
  else if (/miss|unanswer|timeout|cancel/i.test(outcome) || !outcome) how = msg.fromMe ? tr("לא נענתה", "not answered") : tr("לא נענתה (שיחה שפספסת)", "missed");
  else if (/ongoing|progress|ringing|connecting/i.test(outcome)) how = tr("מתקיימת עכשיו", "in progress");
  else if (/busy/i.test(outcome)) how = tr("קו תפוס", "busy");
  else if (/accept|connect/i.test(outcome)) how = tr("נענתה", "answered");
  else how = outcome;
  return `${kind}${msg.fromMe ? tr(" יוצאת", " (outgoing)") : ""} · ${how}`;
}

// A shared contact card (vCard): "[איש קשר] Name · +972 50-123-4567", one line per contact
function parseVcard(v) {
  const lines = String(v || "").replace(/\r/g, "").split("\n");
  const val = (l) => l.slice(l.indexOf(":") + 1).trim();
  const fn = lines.find((l) => /^FN[:;]/i.test(l));
  const tels = lines.filter((l) => /^(item\d+\.)?TEL[:;]/i.test(l)).map(val).filter(Boolean);
  return { name: fn ? val(fn) : "", tels };
}
function contactText(vcards) {
  const seen = new Set();
  const cards = vcards.map(parseVcard).filter((c) => (c.name || c.tels.length) && !seen.has(c.name + c.tels) && seen.add(c.name + c.tels));
  if (!cards.length) return "[איש קשר]";
  return "[איש קשר] " + cards.map((c) => [c.name, ...c.tels].filter(Boolean).join(" · ")).join("\n");
}
const jidOf = (w) => (typeof w === "string" ? w : w?._serialized || (w?.user ? `${w.user}@${w.server}` : ""));
// The message a reply quotes, as WhatsApp ships it with the reply (an image's body there is its thumbnail, so use the caption)
function quoteOf(msg) {
  const q = msg._data?.quotedMsg;
  if (!msg.hasQuotedMsg || !q) return null;
  const quote = { stanza: msg._data.quotedStanzaID || null, body: messageText({ type: q.type, body: q.type === "chat" ? q.body : q.caption || "", _data: q }) || "הודעה" };
  // A reply to a Status (סטטוס): whose Status it was, plus the Status's own tiny preview picture when it had one.
  // In a private chat, my reply answers their Status and theirs answers mine.
  if (jidOf(msg._data.quotedRemoteJid) === "status@broadcast") {
    quote.status = msg.fromMe ? "theirs" : "mine";
    const raw = q.body;
    quote.thumb = ["image", "video"].includes(q.type) && typeof raw === "string" && raw.length > 200 && !/\s/.test(raw) ? raw : null;
  }
  return quote;
}
/** Save a message record plus its preview thumbnail (if any). Returns true when the message is new. */
export function storeRecord(rec, processed = 0) {
  // a call line is shown in the chat but needs no appointment analysis (saves Gemini quota)
  const isNew = store.saveMessage(rec, rec.isCall ? 1 : processed);
  if (rec.thumb || (isNew && rec.mediaType)) {
    import("./media.js").then((m) => {
      if (rec.thumb) m.rememberThumb(rec); // shown until the full picture arrives
      if (isNew && rec.chatId !== STATUS_ID) m.autoDownload(rec); // statuses download only when opened
    });
  }
  return isNew;
}
export const mediaKind = (msg) => (MEDIA_TYPES.has(msg.type) && msg.hasMedia ? msg.type : null);
// WhatsApp Web's minifier renamed a message key's _serialized to "$1". The patched library restores it
// on msg.id, but not on protocolMessageKey (the key of a deleted message).
const keyId = (k) => k?._serialized ?? k?.$1;

/** Bring a fetched message's reactions in line with WhatsApp (catches reactions given while the tracker was off). */
export async function syncReactions(msg) {
  const id = msg?.id?._serialized;
  if (!id) return;
  if (!msg.hasReaction) { store.replaceReactions(id, []); return; }
  let groups;
  try { groups = (await msg.getReactions()) || []; } catch { return; } // could not read them now: keep what is stored
  const list = [];
  for (const g of groups) for (const s of g.senders || []) list.push({ sender: jidOf(s.senderId) || s.senderId, emoji: s.reaction || g.aggregateEmoji, ts: s.timestamp });
  store.replaceReactions(id, list);
}

export function toRecord(msg, chat) {
  const body = messageText(msg);
  if (!body || !body.trim()) return null;
  return {
    id: msg.id._serialized,
    chatId: chat.id._serialized,
    chatName: chat.name || chat.id.user,
    fromMe: !!msg.fromMe,
    sender: senderName(msg, chat),
    body,
    ts: msg.timestamp,
    mediaType: mediaKind(msg),
    ack: msg.fromMe ? msg.ack ?? null : null,
    quote: quoteOf(msg),
    isCall: msg.type === "call_log",
    // for images/videos WhatsApp ships a tiny base64 JPEG preview in the raw body
    thumb: ["image", "video"].includes(msg.type) && typeof msg._data?.body === "string" && msg._data.body.length > 200 && !/\s/.test(msg._data.body) ? msg._data.body : null,
  };
}

// Status updates (סטטוסים): kept as one read-only "chat" so they show on the dashboard, never scanned for appointments.
export const STATUS_ID = "status@broadcast";
export const STATUS_NAME = tr("📢 סטטוסים", "📢 Statuses");
export function statusRecord(msg) {
  const body = messageText(msg);
  if (!body || !body.trim()) return null;
  return {
    id: msg.id._serialized,
    chatId: STATUS_ID,
    chatName: STATUS_NAME,
    fromMe: !!msg.fromMe,
    // who posted it: their WhatsApp id, turned into a name when the chat is opened
    sender: msg.fromMe ? "Me" : jidOf(msg.author) || msg._data?.notifyName || "Someone",
    body,
    ts: msg.timestamp,
    mediaType: mediaKind(msg),
    ack: null,
    quote: null,
    thumb: ["image", "video"].includes(msg.type) && typeof msg._data?.body === "string" && msg._data.body.length > 200 && !/\s/.test(msg._data.body) ? msg._data.body : null,
  };
}
/** Read every status currently on WhatsApp. Only those are kept: any status no longer there (expired or deleted) is removed here too, with its files. Returns how many were new. */
export async function fetchStatuses() {
  if (!current || state.status !== "ready") return 0;
  const raw = await withTimeout(current.pupPage.evaluate(() => {
    const out = [];
    for (const s of window.require("WAWebCollections").Status.getModelsArray()) {
      const msgs = s.msgs?.getModelsArray?.() || s._msgs?.getModelsArray?.() || [];
      for (const m of msgs) { try { out.push(window.WWebJS.getMessageModel(m)); } catch {} }
    }
    return out;
  }), 30000);
  const { default: Message } = await import("whatsapp-web.js/src/structures/Message.js");
  if (!Array.isArray(raw)) return 0; // could not read the list: leave what is stored
  let added = 0;
  const live = [];
  for (const d of raw) {
    const rec = statusRecord(new Message(current, d));
    if (!rec) continue;
    live.push(rec.id);
    if (storeRecord(rec, 1)) added++;
  }
  if (added) console.log(`[status] ${added} new status updates`);
  const gone = store.forgetStatusesExcept(live);
  if (gone.length) {
    console.log(`[status] ${gone.length} statuses no longer on WhatsApp - removed`);
    import("./media.js").then((m) => m.deleteStatusFiles(gone)).catch(() => {});
  }
  resolvePhones([...new Set(store.allStatuses().map((m) => m.sender).filter((id) => id?.endsWith("@lid")))]); // in the background
  return added;
}

let current = null;
let readyHook = null;
export const getClient = () => current;

let shuttingDown = false;
/** Reconnect pacing: 5 s doubling to 5 min, and give up after 10 in a row that never got back to "ready". */
export const reconnectPolicy = new ReconnectPolicy();

/** Start (or restart) the WhatsApp client. Never a second one while one exists: close it first (hardReconnect / relink). */
export function startClient({ onReady } = {}) {
  if (onReady) readyHook = onReady;
  if (shuttingDown) return null;
  if (current) {
    console.warn("[whatsapp] a WhatsApp client is already running - not starting a second one (and no second Chrome)");
    return current;
  }
  state.status = "starting";
  state.qrDataUrl = null;
  state.me = null;
  state.lastError = null;
  const client = createClient({ onReady: readyHook });
  current = client;
  client.initialize().catch(async (e) => {
    state.status = "disconnected";
    state.lastError = String(e.message || e);
    console.error("[whatsapp] failed to start:", e.message);
    // Close the half-started Chrome now, gently, so the retry doesn't have to kill it mid-write.
    try { await withTimeout(client.pupBrowser?.close() ?? Promise.resolve(), 20000); } catch {}
  });
  return current;
}

/**
 * Unlink the current phone and show a fresh QR code for another one.
 * Logs the linked device out on the phone when possible, removes the saved session,
 * optionally wipes the messages and items that came from the old phone.
 */
export async function relink({ clearData = false } = {}) {
  if (shuttingDown) return;
  // Let a reconnect that is already running finish first, then hold the flag so none starts meanwhile:
  // two of them at once could close each other's freshly started Chrome.
  for (let i = 0; i < 600 && reconnecting; i++) await sleep(500);
  reconnecting = true;
  try { await relinkNow({ clearData }); } finally { reconnecting = false; }
}
async function relinkNow({ clearData }) {
  state.status = "switching";
  state.qrDataUrl = null;
  const old = current;
  current = null;
  if (old) {
    try { await withTimeout(old.logout(), 15000); console.log("[whatsapp] logged out of the old phone"); }
    catch (e) { console.warn("[whatsapp] logout skipped:", String(e.message).slice(0, 100)); }
    try { await withTimeout(old.destroy(), 15000); } catch {}
  }
  await closeProfileChrome(profileDirFor(config.authDir)); // the old Chrome must be gone before its folder is removed
  try { fs.rmSync(config.authDir, { recursive: true, force: true }); } catch {}
  reconnectPolicy.reset();
  if (clearData) {
    store.wipeAll();
    console.log("[whatsapp] cleared messages and items from the previous phone");
  }
  startClient();
}

/**
 * Active self-test: ask the hidden WhatsApp page whether it is alive and connected.
 * Two failures in a row mean the page is dead (typically after the Mac slept) -> reconnect.
 */
export async function heartbeat() {
  const h = state.health;
  if (state.status !== "ready" || !current) return false;
  try {
    const alive = await withTimeout(current.pupPage.evaluate(() => 1 + 1), 10000);
    const st = await withTimeout(current.getState(), 15000);
    if (alive !== 2 || st !== "CONNECTED") throw new Error(`state ${st}`);
    h.lastHeartbeatAt = Date.now();
    h.heartbeatFails = 0;
    return true;
  } catch (e) {
    // No internet (e.g. just after waking): the page can't answer, but that's not a dead link - don't reconnect yet.
    if (!(await internetUp())) { console.warn("[heartbeat] no internet right now - not counting this"); return false; }
    h.heartbeatFails++;
    console.warn(`[heartbeat] WhatsApp page did not answer (${h.heartbeatFails}): ${String(e.message).slice(0, 80)}`);
    if (h.heartbeatFails >= 2) {
      h.heartbeatFails = 0;
      await hardReconnect("self-test failed");
    }
    return false;
  }
}

/** Can this Mac reach WhatsApp's servers right now? (a name lookup fails while Wi-Fi is still coming back) */
const internetUp = () => Promise.race([
  new Promise((resolve) => dns.lookup("web.whatsapp.com", (err) => resolve(!err))),
  new Promise((resolve) => setTimeout(() => resolve(false), 5000)), // a lookup that hangs counts as offline
]);

/**
 * Wait until the internet works, up to 15 minutes. Starting WhatsApp Web while the Mac is still
 * offline after waking makes the page reload in the middle of starting ("Execution context was
 * destroyed"), and the retries that follow lost the saved login on 2026-11-21 (Mac off ~19 h,
 * battery empty) - the phone had to scan the QR code again.
 */
export async function waitForInternet() {
  if (await internetUp()) return true;
  console.warn("[whatsapp] no internet yet - waiting for it before reconnecting");
  state.lastError = tr("ממתין לחיבור לאינטרנט לפני התחברות מחדש", "waiting for the internet before reconnecting");
  const until = Date.now() + 15 * 60_000;
  while (Date.now() < until) {
    await sleep(5000);
    if (await internetUp()) {
      console.log("[whatsapp] internet is back - waiting 20 s more for it to settle");
      await sleep(20_000);
      return true;
    }
  }
  console.warn("[whatsapp] still no internet after 15 min - trying anyway");
  return false;
}

let reconnecting = false;
/** True while a reconnect is running (including waiting for the internet), so the watchdog doesn't start another. */
export const isReconnecting = () => reconnecting;

/** Reconnect from scratch: close the old client, kill any hidden Chrome still holding the login folder, start again. */
export async function hardReconnect(reason = "") {
  if (shuttingDown) return;
  if (reconnecting) { console.log(`[whatsapp] reconnect already in progress - skipping (${reason})`); return; }
  if (reconnectPolicy.gaveUp) { console.warn(`[whatsapp] automatic reconnects are stopped after repeated failures - not reconnecting (${reason})`); return; }
  reconnecting = true;
  try {
    console.warn(`[whatsapp] reconnecting${reason ? ` (${reason})` : ""} - attempt ${reconnectPolicy.failures + 1} of ${reconnectPolicy.maxFailures}`);
    const old = current;
    current = null;
    state.status = "starting";
    state.lastError = null;
    if (old) {
      try { await withTimeout(old.destroy(), 10000); }
      catch (e) { console.warn("[whatsapp] old client did not close cleanly:", String(e.message).slice(0, 80)); }
    }
    // The old Chrome must be fully gone before a new one opens the same profile folder.
    await closeProfileChrome(profileDirFor(config.authDir));
    // Only start WhatsApp Web again once the internet is back (the old browser is already closed, so nothing is lost by waiting).
    const online = await waitForInternet();
    if (shuttingDown) return;
    // Count this attempt until it reaches "ready" (an offline attempt doesn't count: a long Wi-Fi outage is not a failure).
    if (online && reconnectPolicy.failed()) {
      const msg = tr(
        `וואטסאפ לא הצליח להתחבר אחרי ${reconnectPolicy.maxFailures} ניסיונות. הניסיונות האוטומטיים נעצרו - יש לסגור ולפתוח את התוכנה מחדש.`,
        `WhatsApp failed to connect ${reconnectPolicy.maxFailures} times in a row. Automatic retries stopped - quit and reopen the app.`);
      console.error(`[whatsapp] ${msg} (last reason: ${reason})`);
      notify(tr("מעקב פגישות", "Tracker"), msg);
      // This is the last try; if it fails too, the watchdog will not start another one.
    }
    state.lastError = null;
    startClient();
  } finally {
    reconnecting = false;
  }
}

/** Close the WhatsApp client and its Chrome for good (app quitting). Safe to call more than once. */
export async function closeForShutdown() {
  shuttingDown = true;
  const old = current;
  current = null;
  if (old) {
    try { await withTimeout(old.destroy(), 10000); }
    catch (e) { console.warn("[whatsapp] client did not close cleanly:", String(e.message).slice(0, 80)); }
  }
  // Whatever is still holding this folder's profile (a Chrome that ignored destroy, or a half-started one).
  await closeProfileChrome(profileDirFor(config.authDir), { graceMs: 10_000 });
}

/** Startup: close any Chrome a crashed earlier copy left on this folder's profile, and clear its lock files. */
export const closeLeftoverChrome = () => closeProfileChrome(profileDirFor(config.authDir));

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), ms))]);

function createClient({ onReady } = {}) {
  const client = new Client({
    authStrategy: new LocalAuth({ dataPath: config.authDir }),
    puppeteer: {
      headless: true,
      executablePath: config.chromePath,
      // Right after waking from deep sleep Chrome can take well over the default 30 s to start.
      timeout: 120000,
      // Quitting is handled by index.js (close WhatsApp, let Chrome finish writing, then exit). Puppeteer's own
      // handlers would hard-kill Chrome and exit first on Ctrl+C / SIGTERM, which can lose the login.
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      // Calls: the hidden browser plays the call's sound on the Mac and uses the Mac's microphone
      // (puppeteer mutes it by default, and there is no one to click "allow" on its microphone prompt).
      ignoreDefaultArgs: ["--mute-audio"],
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream"],
    },
  });

  client.on("qr", async (qr) => {
    state.status = "qr";
    state.qrDataUrl = await QRCode.toDataURL(qr, { width: 320 });
    console.log("\nScan this QR code with the phone whose WhatsApp you want to track:");
    console.log("WhatsApp > Settings (or the three dots) > Linked devices > Link a device\n");
    qrcodeTerminal.generate(qr, { small: true });
    console.log(`(You can also open http://localhost:${config.port} to scan it from the dashboard.)\n`);
  });
  client.on("authenticated", () => { state.status = "authenticating"; state.qrDataUrl = null; console.log("[whatsapp] authenticated, loading chats..."); });
  client.on("auth_failure", (m) => { state.status = "disconnected"; state.lastError = String(m); console.error("[whatsapp] auth failure:", m); });
  client.on("disconnected", (r) => {
    if (current && current !== client) return; // an old client going away during a phone switch
    if (reconnecting && current !== client) return; // the old client closing during a reconnect - not a new drop
    state.status = "disconnected"; state.lastError = String(r); console.error("[whatsapp] disconnected:", r);
    // After a LOGOUT the library re-injects into the same page, which breaks it: the page keeps
    // spinning and the QR codes it hands out can't be scanned. The "qr" event that follows also
    // hides the drop from the watchdog, so start over in a fresh browser right away (2026-11-02).
    if (String(r) === "LOGOUT" && !client._reconnecting) {
      client._reconnecting = true;
      setTimeout(() => {
        if (current === client) hardReconnect("logged out").catch((e) => console.error("[whatsapp] reconnect failed:", e.message));
      }, 3000);
    }
  });

  // Privacy: the tracker never marks chats as read (no blue ticks for the other side), whatever calls it.
  client.sendSeen = async () => false;

  client.on("ready", async () => {
    state.status = "ready";
    reconnectPolicy.succeeded();
    state.health.readErrors = 0;
    state.qrDataUrl = null;
    state.me = client.info?.pushname || client.info?.wid?.user || "me";
    // remembered so the "numbers and links" view can tell the "message yourself" chat apart
    if (client.info?.wid?._serialized) store.setMeta("me_wid", client.info.wid._serialized);
    console.log(`[whatsapp] linked as ${state.me}`);
    await sleep(8000); // WhatsApp Web reloads itself right after linking; reading during that fails
    heartbeat().catch(() => {}); // prove the link is alive right away so the status line is honest from the start
    await runBackfill();
    await markDeletedOnPage();
    import("./calls.js").then((c) => c.setUpCalls(client)).catch((e) => console.warn("[call] setup:", e.message));
    onReady?.(client);
    setTimeout(() => repairMissedOnce(), 30_000); // in the background, after startup has settled
    processPending().catch((e) => console.error("[process]", e.message)); // analyse whatever the read found, in the background
    setTimeout(() => resolveAllPhones(), 60_000);
  });

  // "Delete for everyone": WhatsApp removes the text on the phone, but we already have it. Keep it, mark it.
  // The deleted message is protocolMessageKey (msg.id is the "deleted" placeholder's own id, which we never stored).
  client.on("message_revoke_everyone", async (msg, before) => {
    try {
      const id = keyId(msg.protocolMessageKey) || keyId(before?.id);
      if (!id) return;
      if (before) {
        // the library copies protocolMessageKey into before.id, so it has no _serialized either
        before.id = { ...before.id, _serialized: id };
        // if the app somehow missed the original (e.g. arrived during a reconnect), store it now from the library's cache
        const chat = await msg.getChat().catch(() => null);
        if (chat && chatAllowed(chat)) { const rec = toRecord(before, chat); if (rec) storeRecord(rec); }
      }
      if (store.markDeleted(id)) console.log(`[msg] deleted for everyone (original kept): ${id.slice(-20)}`);
    } catch (e) {
      console.warn("[whatsapp] revoke handling:", String(e.message).slice(0, 100));
    }
  });

  // Edited messages: keep the original text alongside the new one.
  // Unread count changed (a new message, or the chat was read on the phone): update the cached chat list right away.
  client.on("unread_count", (chat) => {
    if (chat?.unreadCount) scheduleCatchUp(chat.id?._serialized);
    const e = chatListCache.list.find((c) => c.id === chat?.id?._serialized);
    if (e && e.unread !== (chat.unreadCount || 0)) {
      e.unread = chat.unreadCount || 0;
      if (!e.unread) console.log(`[chats] read on the phone: ${e.name}`);
    }
  });

  // A message that arrived still locked: WhatsApp has to set up the secure connection with that person again
  // (typical for someone's first message after a long silence). When it unlocks it often doesn't come through
  // as a new message, so read the chat again shortly.
  client.on("message_ciphertext", (msg) => {
    const id = msg.fromMe ? msg.to : msg.from;
    console.log(`[msg] a message is still locked (waiting for WhatsApp to unlock it): ${String(id).slice(-20)}`);
    scheduleCatchUp(id);
  });
  client.on("message_ciphertext_failed", (msg) => scheduleCatchUp(msg.fromMe ? msg.to : msg.from));

  // My message was delivered / read / played: update its ticks.
  client.on("message_ack", (msg, ack) => {
    try { if (msg?.fromMe && msg.id?._serialized) store.setAck(msg.id._serialized, ack); } catch {}
  });

  // Someone (or I) reacted to a message, changed the reaction, or took it back (empty reaction).
  client.on("message_reaction", (r) => {
    try {
      const msgId = keyId(r?.msgId), sender = jidOf(r?.senderId) || r?.senderId;
      if (msgId && sender) store.setReaction(msgId, sender, r.reaction || "", r.timestamp);
    } catch {}
  });

  client.on("message_edit", (msg, newBody, prevBody) => {
    try {
      const id = msg.id?._serialized;
      if (!id || typeof newBody !== "string") return;
      // After a picture or video is sent, WhatsApp fills its body with the hidden preview (a long base64 string)
      // and the library reports that as an edit. Not a real edit: keep the stored "[תמונה]" label.
      if (msg.type !== "chat" && /^[A-Za-z0-9+/=]{100,}$/.test(newBody)) return;
      // a real caption edit keeps the media label in front, like a newly stored picture
      store.markEdited(id, msg.type === "chat" ? newBody : (messageText({ type: msg.type, body: newBody, _data: msg._data }) || newBody), prevBody ?? null);
    } catch {}
  });

  // message_create fires for both incoming and outgoing messages
  client.on("message_create", async (msg) => {
    try {
      if (msg.isStatus || msg.from === STATUS_ID || msg.to === STATUS_ID) {
        // a status update: keep it for the dashboard, but it is not a chat (no appointment scanning, no reply reminders)
        const rec = msg.type === "protocol" ? null : statusRecord(msg);
        if (rec && storeRecord(rec, 1)) console.log(`[status] ${rec.sender}: ${rec.body.slice(0, 60)}`);
        return;
      }
      const chat = await msg.getChat();
      if (!chatAllowed(chat)) return;
      scheduleCatchUp(chat.id._serialized); // in case a message just before this one never came through (see catchUpChat)
      const rec = toRecord(msg, chat);
      reportRead(true);
      state.health.lastMessageAt = Date.now();
      if (rec && storeRecord(rec)) {
        console.log(`[msg] ${rec.chatName} / ${rec.sender}: ${rec.body.slice(0, 80)}`);
        if (rec.isCall) import("./calls.js").then((c) => c.callLineArrived(msg, rec)).catch(() => {});
        if (!rec.fromMe && store.closeNoReply(rec.chatId)) console.log(`  x [done] ${rec.chatName} replied - reminder closed`);
      }
    } catch (e) {
      console.error("[whatsapp] message handling error:", e.message);
      reportRead(false, e);
    }
  });

  return client;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const transientPage = (e) => /detached Frame|Execution context|Target closed|Session closed|Protocol error/i.test(String(e?.message || e));

let backfillRunning = false;
/** Read recent messages from every allowed chat (since the last read). Safe to call any time; retries page reloads. */
export async function runBackfill() {
  if (backfillRunning || !current || state.status !== "ready") return false;
  backfillRunning = true;
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await backfill(current);
        reportRead(true);
        return true;
      } catch (e) {
        console.error(`[whatsapp] backfill error (attempt ${attempt}): ${e.message}`);
        if (transientPage(e)) {
          // the page reloaded under us; retrying on the stale handle never works - reconnect and resume on "ready"
          if (attempt >= 2 && state.status === "ready") {
            state.status = "disconnected";
            state.lastError = tr("וואטסאפ ווב נטען מחדש באמצע הקריאה; מתחבר מחדש וממשיך", "WhatsApp Web reloaded during the read; reconnecting and continuing");
            console.warn("[whatsapp] page reloaded during backfill - reconnecting, the read will resume");
            return false;
          }
          await sleep(10000);
          continue;
        }
        reportRead(false, e); reportRead(false, e);
        return false;
      }
    }
  } finally {
    backfillRunning = false;
    state.backfill = null;
  }
  return false;
}

// Most chats use WhatsApp's internal ids ("...@lid"), not phone numbers. Ask WhatsApp for the
// number behind each id once, cache it, and refresh a "none" answer after a week.
let resolving = false;
export async function resolvePhones(chatIds) {
  if (resolving || !current || state.status !== "ready") return;
  const todo = chatIds.filter((id) => {
    if (!id.endsWith("@lid") && !id.endsWith("@c.us")) return false;
    const row = store.getPhone(id);
    if (!row) return true;
    return !row.phone && Date.now() - new Date(row.updated_at + "Z").getTime() > 7 * 86400_000;
  }).slice(0, 40);
  if (!todo.length) return;
  resolving = true;
  try {
    const res = await withTimeout(current.getContactLidAndPhone(todo), 30000);
    todo.forEach((id, i) => {
      const pn = res?.[i]?.pn || (id.endsWith("@c.us") ? id : null);
      store.setPhone(id, pn ? pn.replace(/@.*$/, "").replace(/\D/g, "") : null);
    });
    console.log(`[contacts] resolved ${res.filter((r) => r?.pn).length}/${todo.length} phone numbers`);
    chatListCache.at = 0; // let the next list pick the numbers up
  } catch (e) {
    console.warn("[contacts] could not resolve phone numbers:", String(e.message).slice(0, 100));
  } finally {
    resolving = false;
  }
}
export const phoneFor = (chatId) => store.fmtPhone(store.getPhone(chatId)?.phone);

/** Work through every chat once in the background (40 at a time) so numbers are there before the list is opened. */
export async function resolveAllPhones() {
  try {
    const list = await listChats();
    const pending = list.filter((c) => !c.isGroup && !c.phone).map((c) => c.id);
    for (let i = 0; i < pending.length; i += 40) {
      if (!current || state.status !== "ready") return;
      await resolvePhones(pending.slice(i, i + 40));
      await sleep(2000);
    }
  } catch (e) {
    console.warn("[contacts] background resolve stopped:", String(e.message).slice(0, 80));
  }
}

/**
 * Catch deletions the live event missed (made while the tracker was off, or during a reconnect):
 * WhatsApp Web still holds those messages as "deleted" placeholders that point at the original.
 */
export async function markDeletedOnPage() {
  if (!current || state.status !== "ready") return;
  try {
    const ids = await withTimeout(current.pupPage.evaluate(() =>
      window.require("WAWebCollections").Msg.getModelsArray()
        .filter((m) => m.type === "revoked" && m.protocolMessageKey)
        .map((m) => m.protocolMessageKey._serialized ?? m.protocolMessageKey.$1)), 30000);
    let n = 0;
    for (const id of ids) if (id) n += store.markDeletedEarlier(id);
    if (n) console.log(`[msg] ${n} messages were deleted for everyone earlier (originals kept)`);
  } catch (e) {
    console.warn("[whatsapp] could not check for deleted messages:", String(e.message).slice(0, 100));
  }
}

// WhatsApp now files private chats under an internal id (…@lid) whose title is just the number;
// the name saved in the phone's address book sits on the separate phone-number contact (…@c.us).
// Build a phone -> name map from the full contact list (refreshed every 10 minutes).
let contactNames = { at: 0, byPhone: new Map(), byId: new Map() };
let loadingNames = false;
async function loadContactNames() {
  if (loadingNames || Date.now() - contactNames.at < 600_000) return;
  loadingNames = true;
  try {
    // read WhatsApp Web's contact store directly: client.getContacts() builds a full model per contact and takes minutes
    const all = await withTimeout(current.pupPage.evaluate(() => {
      const G = window.require("WAWebContactGetters");
      const { getIsMyContact } = window.require("WAWebFrontendContactGetters");
      return window.require("WAWebCollections").Contact.getModelsArray().map((c) => ({
        id: c.id?._serialized, server: c.id?.server, user: c.id?.user,
        saved: getIsMyContact(c) ? G.getName(c) || "" : "", pushname: G.getPushname(c) || "", verified: G.getVerifiedName(c) || "",
      }));
    }), 60000);
    const byPhone = new Map(), byId = new Map();
    for (const c of all) {
      const label = c.saved || (c.pushname ? `~ ${c.pushname}` : "") || c.verified;
      if (!label || !c.id) continue;
      byId.set(c.id, label);
      if (c.server === "c.us" && (c.saved || !byPhone.has(c.user))) byPhone.set(c.user, label);
    }
    contactNames = { at: Date.now(), byPhone, byId };
    chatListCache.at = 0; // let the next list pick the names up
    console.log(`[contacts] ${byPhone.size} names from the address book`);
  } catch (e) {
    contactNames.at = Date.now() - 300_000; // retry in 5 minutes
    console.warn("[contacts] could not load names:", String(e.message).slice(0, 100));
  } finally {
    loadingNames = false;
  }
}
const looksLikeNumber = (s) => !s || !/[\p{L}]/u.test(s);
function contactName(chatId, title) {
  if (!looksLikeNumber(title)) return title;
  const phone = store.getPhone(chatId)?.phone;
  return (phone && contactNames.byPhone.get(phone)) || contactNames.byId.get(chatId) || title;
}

/**
 * Per chat, from WhatsApp Web's own models: the newest notice a quiet group holds (e.g. "you joined",
 * which the chat's own time ignores), whether it is a community's parent entry, and whether it is a community's announcements group.
 */
async function chatExtras() {
  try {
    const rows = await withTimeout(current.pupPage.evaluate(() =>
      window.require("WAWebCollections").Chat.getModelsArray().map((c) => {
        const gm = c.groupMetadata;
        let t = 0;
        // Only for a group with no message since it was created (e.g. a community just joined): use the newest
        // notice the page holds ("you joined", "sharing is limited", ...). After a restart only the last one is
        // loaded, and it can be any kind of notice. Busy groups keep WhatsApp's own time, so "X left" doesn't move them up.
        if (gm && (c.t || 0) <= (gm.creation || 0))
          for (const m of c.msgs?.getModelsArray?.() || []) if (m.t > t) t = m.t;
        return [c.id._serialized, t, !!gm?.isParentGroup, !!(gm?.defaultSubgroup && gm?.parentGroup)];
      })), 10000);
    return new Map(rows.map(([id, t, parent, community]) => [id, { t, parent, community }]));
  } catch (e) {
    console.warn("[chats] could not read chat details:", String(e.message).slice(0, 100));
    return new Map();
  }
}

let chatListCache = { at: 0, list: [] };
/** A chat's name as the dashboard shows it (for the call bar and call notifications). */
export const chatTitle = (chatId) => {
  const known = contactName(chatId, chatListCache.list.find((c) => c.id === chatId)?.name || "");
  return known || phoneFor(chatId) || String(chatId).split("@")[0];
};
/** Chat list for the dashboard (live from WhatsApp when linked, else from stored messages). */
export async function listChats() {
  if (current && state.status === "ready") {
    const here = (list) => list.map((c) => (c.unread ? { ...c, unread: store.unreadHere(c.id, c.unread) } : c));
    if (Date.now() - chatListCache.at < 15000) return here(chatListCache.list);
    try {
      const chats = await current.getChats();
      loadContactNames(); // in the background
      const extra = await chatExtras();
      const list = chats
        .filter((c) => c.id._serialized !== "status@broadcast" && chatAllowed(c, { includeGroups: true }))
        // A community's own "parent" entry only holds system notices; its messages live in the announcements group.
        .filter((c) => !extra.get(c.id._serialized)?.parent)
        .map((c) => ({
          id: c.id._serialized,
          name: c.isGroup
            ? (c.name || c.id.user) + (extra.get(c.id._serialized)?.community ? tr(" › הכרזות", " › Announcements") : "") // as WhatsApp names it inside the community
            : contactName(c.id._serialized, c.name || c.id.user),
          phone: c.isGroup ? "" : phoneFor(c.id._serialized),
          isGroup: !!c.isGroup,
          // A newly joined community keeps the date it was created (maybe years ago) as its chat time,
          // which buried it at the bottom of the list; the join notice on the page carries the real time.
          timestamp: Math.max(c.timestamp || 0, extra.get(c.id._serialized)?.t || 0),
          unread: c.unreadCount || 0,
          ...previewOf(c),
        }))
        .sort((a, b) => b.timestamp - a.timestamp);
      chatListCache = { at: Date.now(), list };
      reportRead(true);
      resolvePhones(list.filter((c) => !c.isGroup && !c.phone).map((c) => c.id)); // in the background
      return here(list);
    } catch (e) {
      console.warn("[chats] could not list chats:", String(e.message).slice(0, 100));
      reportRead(false, e);
    }
  }
  return store.chatSummaries().map((c) => ({ ...c, name: contactName(c.id, c.name), phone: phoneFor(c.id), isGroup: false, unread: 0, last_from_me: !!c.last_from_me }));
}

// The chat list's grey preview line. WhatsApp's own "last message" for a chat follows its lastReceivedKey,
// which can stay stuck on an old item (a call from days ago) while newer messages come and go, so the
// newest message saved here wins whenever it is at least as new as WhatsApp's.
function previewOf(c) {
  const wa = c.lastMessage;
  const mine = store.newestInChat(c.id._serialized);
  if (mine && (!wa || mine.ts >= (wa.timestamp || 0))) {
    return {
      last_body: mine.deleted_at ? tr("🚫 ההודעה נמחקה", "🚫 Message deleted") : mine.body || "",
      last_from_me: !!mine.from_me,
    };
  }
  return { last_body: wa ? messageText(wa) || "" : "", last_from_me: !!wa?.fromMe };
}

/** One contact's statuses. A status names its poster by phone (@c.us) or by WhatsApp's internal id (@lid), the chat may use the other. */
const digitsOf = (id) => (id.endsWith("@c.us") ? id.replace(/@.*$/, "") : store.getPhone(id)?.phone || "");
export function statusesOf(chatId) {
  if (!chatId || chatId.endsWith("@g.us") || chatId === STATUS_ID) return [];
  const phone = digitsOf(chatId);
  // a status lasts 24 hours on WhatsApp: never show an older one, even before the next read clears it out
  const since = Date.now() / 1000 - 24 * 3600;
  return store.allStatuses().filter((m) => m.ts > since && (m.sender === chatId || (phone && digitsOf(m.sender || "") === phone)));
}
let statusesReadAt = 0;
/** fetchStatuses at most once a minute (a chat refreshes every few seconds); force reads now (opening the statuses). */
export async function refreshStatuses({ force = false } = {}) {
  if (!force && Date.now() - statusesReadAt < 60000) return;
  if (force && Date.now() - statusesReadAt < 5000) return;
  statusesReadAt = Date.now();
  try { await fetchStatuses(); } catch (e) { console.warn(`[status] could not read statuses: ${String(e.message).slice(0, 120)}`); }
}

async function fetchWithRetry(chat, opts) {
  try { return await chat.fetchMessages(opts); }
  catch (e) { if (!transientPage(e)) throw e; await sleep(6000); return chat.fetchMessages(opts); }
}

async function backfill(client) {
  const cutoff = Math.floor(Date.now() / 1000) - config.backfillDays * 86400;
  const lastBackfill = Number(store.getMeta("last_backfill_ts") || 0);
  const since = Math.max(cutoff, lastBackfill - 3600); // small overlap; duplicates are ignored by the DB
  const all = (await client.getChats()).filter((c) => chatAllowed(c) && c.id._serialized !== "status@broadcast");
  // only chats with activity since the last read need reading; the rest are skipped without counting
  const chats = all.filter((c) => (c.timestamp || 0) >= since);
  state.backfill = { total: chats.length, done: 0, chat: null };
  console.log(`[backfill] ${chats.length} of ${all.length} chats have activity since ${new Date(since * 1000).toLocaleString()}`);
  let failed = 0;

  for (const chat of chats) {
    state.backfill.chat = chat.name;
    try {
      let msgs = await fetchWithRetry(chat, { limit: 100 });
      if (msgs.length === 100 && msgs[0].timestamp > since) msgs = await fetchWithRetry(chat, { limit: 400 });
      let added = 0;
      for (const m of msgs) {
        if (m.timestamp < since) continue;
        const rec = toRecord(m, chat);
        if (rec && storeRecord(rec)) added++;
      }
      if (added) console.log(`[backfill] ${chat.name}: ${added} new messages`);
    } catch (e) {
      console.error(`[backfill] ${chat.name}: ${e.message}`);
      if (transientPage(e)) throw e; // the page reloaded under us - let runBackfill retry the whole pass
      failed++;
    }
    state.backfill.done++;
  }
  if (failed === 0) store.setMeta("last_backfill_ts", Math.floor(Date.now() / 1000)); // a pass with failures gets re-read next time
  state.backfill = null;
  console.log(`[backfill] finished${failed ? ` (${failed} chats could not be read; they will be retried)` : ""}`);
}

/**
 * Someone's first message after a long silence often arrives locked ("waiting for this message"): WhatsApp has to
 * set up the secure connection with them again. When it unlocks a few seconds later, WhatsApp Web often doesn't
 * announce it as a new message, so only the automatic greeting (or my reply) got saved and their message was lost
 * for good (the next catch-up read only looks at messages newer than the last read). So after any activity in a chat,
 * read its newest messages again a little later and save whatever is missing.
 */
const CATCH_UP_AFTER = [20_000, 3 * 60_000]; // once soon, once more in case unlocking took longer
const catchUps = new Set();
function scheduleCatchUp(chatId) {
  if (!chatId || typeof chatId !== "string" || chatId === STATUS_ID || catchUps.has(chatId)) return;
  catchUps.add(chatId);
  CATCH_UP_AFTER.forEach((ms, i) => setTimeout(async () => {
    try { await catchUpChat(chatId); }
    catch (e) { if (!transientPage(e)) console.warn(`[catch-up] ${chatId.slice(-20)}: ${String(e.message).slice(0, 80)}`); }
    finally { if (i === CATCH_UP_AFTER.length - 1) catchUps.delete(chatId); }
  }, ms));
}
/** Save messages WhatsApp holds for this chat that the app doesn't have. Returns how many were added. */
async function catchUpChat(chatId, { limit = 20, since = 0 } = {}) {
  if (!current || state.status !== "ready") return 0;
  const chat = await current.getChatById(chatId);
  if (!chat || !chatAllowed(chat)) return 0;
  const recent = Math.floor(Date.now() / 1000) - 2 * 86400;
  let added = 0;
  for (const m of await fetchWithRetry(chat, { limit })) {
    if (m.timestamp < since) continue;
    const rec = toRecord(m, chat);
    // older ones are just kept for the record, not sent for analysis again
    if (rec && storeRecord(rec, rec.ts < recent ? 1 : 0)) {
      added++;
      console.log(`[catch-up] missed message saved: ${rec.chatName} / ${rec.sender}: ${rec.body.slice(0, 60)}`);
    }
  }
  return added;
}
/** One-time pass for messages lost this way before the fix: re-read every chat with activity in the backfill window. */
async function repairMissedOnce() {
  if (store.getMeta("repair_missed_v1") || !current || state.status !== "ready") return;
  try {
    const since = Math.floor(Date.now() / 1000) - config.backfillDays * 86400;
    const chats = (await current.getChats()).filter((c) => chatAllowed(c) && c.id._serialized !== STATUS_ID && (c.timestamp || 0) >= since);
    let added = 0;
    for (const c of chats) {
      try { added += await catchUpChat(c.id._serialized, { limit: 60, since }); }
      catch (e) { if (transientPage(e)) throw e; }
    }
    store.setMeta("repair_missed_v1", String(Date.now()));
    console.log(`[catch-up] one-time check of ${chats.length} chats: ${added} missed messages saved`);
  } catch (e) {
    console.warn("[catch-up] one-time check stopped (will retry next start):", String(e.message).slice(0, 100));
  }
}

export async function sendToSelf(client, text) {
  client = client || current;
  const me = client?.info?.wid?._serialized;
  if (!me) throw new Error("not linked");
  await client.sendMessage(me, text, { sendSeen: false });
}

// Editing and deleting from the dashboard. WhatsApp allows editing only your own text messages (about 15 minutes
// after sending) and deleting for everyone only your own messages (about 2 days); msg.delete(true) quietly deletes
// just for you when that has passed, so the permission is asked from WhatsApp Web first.
async function ownMessage(id) {
  if (!current || state.status !== "ready") throw Object.assign(new Error("WhatsApp not linked"), { code: 409 });
  const msg = await current.getMessageById(id).catch(() => null);
  if (!msg) throw Object.assign(new Error("message not found in WhatsApp"), { code: 404 });
  return msg;
}
// Who has read / received one of my messages (groups: per person; private chats: the one other person).
export async function messageInfo(id) {
  const msg = await ownMessage(id);
  if (!msg.fromMe) throw Object.assign(new Error("not your message"), { code: 403 });
  const info = await msg.getInfo().catch(() => null);
  const names = async (list) => {
    const out = [];
    for (const r of list || []) {
      const wid = r.id?._serialized || r.id;
      let name = wid;
      try { const c = await current.getContactById(wid); name = c.name || c.pushname || c.number || wid; } catch {}
      out.push({ name, t: r.t || null });
    }
    return out;
  };
  const read = await names([...(info?.read || []), ...(info?.played || [])].filter((r, i, a) => a.findIndex((x) => (x.id?._serialized || x.id) === (r.id?._serialized || r.id)) === i));
  const readIds = new Set(read.map((r) => r.name));
  const delivered = (await names(info?.delivery)).filter((r) => !readIds.has(r.name));
  store.setAck(id, msg.ack);
  return { ack: msg.ack, read, delivered, waiting: info ? (info.deliveryRemaining ?? null) : null, readRemaining: info ? (info.readRemaining ?? null) : null };
}
export async function editMessage(id, text) {
  const msg = await ownMessage(id);
  if (!msg.fromMe) throw Object.assign(new Error("not your message"), { code: 403 });
  const before = msg.body;
  if (!(await msg.edit(text))) throw Object.assign(new Error("too late to edit"), { code: 409 });
  store.markEdited(id, text, before);
}
// Forward (העברה) a message as it is - text, picture, voice note or file - to other chats; WhatsApp marks it "Forwarded".
export async function forwardMessage(id, chatIds) {
  return forwardMessages([id], chatIds);
}
/** Forward several messages, in the order given, to each chat. Returns how many forwards were sent before any failure. */
export async function forwardMessages(ids, chatIds, progress = {}) {
  const msgs = [];
  for (const id of ids) msgs.push(await ownMessage(id));
  // WhatsApp Web now loads its forwarding code only when the forward window is first opened; load it ourselves
  await current.pupPage.evaluate(async () => {
    let ready = null;
    try { ready = window.require("WAWebChatForwardMessage"); } catch {}
    if (!ready) await window.require("WAWebForwardMessageFlowLoadable").requireBundle();
  });
  progress.done = 0;
  for (const chatId of chatIds) for (const msg of msgs) { await msg.forward(chatId); progress.done++; }
}
export async function deleteMessage(id, everyone) {
  // A message already deleted for everyone may be gone from WhatsApp; "delete for me" then only removes the copy kept here.
  const msg = await ownMessage(id).catch((e) => {
    if (!everyone && e.code === 404 && store.getMessage(id)?.deleted_at) return null;
    throw e;
  });
  if (!msg) return forgetHere(id);
  if (everyone) {
    const can = await current.pupPage.evaluate(async (id) => {
      const C = window.require("WAWebCollections");
      const m = C.Msg.get(id) || (await C.Msg.getMessagesById([id]))?.messages?.[0];
      return !!m && window.require("WAWebMsgActionCapability").canSenderRevokeMsg(m);
    }, id);
    if (!can) throw Object.assign(new Error("too late to delete for everyone"), { code: 409 });
    await msg.delete(true);
    store.markDeleted(id); // the original text stays visible here, as for messages others delete
  } else {
    await msg.delete(false);
    forgetHere(id);
  }
}
function forgetHere(id) {
  const media = store.getMedia(id);
  if (media?.path) fs.rmSync(media.path, { force: true });
  if (media?.thumb) fs.rmSync(media.thumb, { force: true });
  store.forgetMessage(id);
}
