// WhatsApp calls through the tracker.
// WhatsApp Web can place and answer calls itself when WhatsApp has switched calling on for the account
// (WAWebVoipGatingUtils.isCallingEnabled). The tracker drives WhatsApp's own call code inside its hidden
// browser: the call's sound plays on the Mac's speakers and the Mac's microphone is used.
// When calling is off for the account, the call button opens the chat in the WhatsApp Mac app instead.
import { execFile } from "node:child_process";
import { getClient, state, chatTitle, toRecord, storeRecord } from "./whatsapp.js";
import * as store from "./db.js";
import { notify } from "./notify.js";
import { tr } from "./i18n.js";

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), ms))]);
const page = () => {
  const c = getClient();
  if (!c?.pupPage || state.status !== "ready") throw new Error(tr("וואטסאפ לא מחובר כרגע", "WhatsApp is not connected right now"));
  return c.pupPage;
};
const run = (fn, ...args) => withTimeout(page().evaluate(fn, ...args), 20000);

/** Once WhatsApp is ready: let its page use the microphone and camera, and announce incoming calls. */
export async function setUpCalls(client) {
  try {
    await client.pupBrowser.defaultBrowserContext().overridePermissions("https://web.whatsapp.com", ["microphone", "camera", "notifications"]);
  } catch (e) {
    console.warn("[call] could not allow the microphone:", String(e.message).slice(0, 100));
  }
  // The hidden browser's sound is on for calls; keep WhatsApp's message beeps off so only calls make a sound.
  try {
    await client.pupPage.evaluate(() => {
      const P = window.require("WAWebUserPrefsNotifications");
      for (const f of ["setGlobalSounds", "setGlobalSoundsEnabled", "setGlobalGroupSoundsEnabled", "setGlobalStatusSoundsEnabled", "setOutgoingMessageSound"])
        try { P[f]?.(false); } catch {}
    });
  } catch (e) {
    console.warn("[call] could not turn message sounds off:", String(e.message).slice(0, 100));
  }
  if (client.__callsHooked) return;
  client.__callsHooked = true;
  client.on("incoming_call", (call) => {
    if (call.fromMe) return;
    const name = chatTitle(String(call.from || ""));
    console.log(`[call] incoming ${call.isVideo ? "video" : "voice"} call from ${name}`);
    notify(call.isVideo ? tr("שיחת וידאו נכנסת", "Incoming video call") : tr("שיחה נכנסת", "Incoming call"), `${name} · ${tr("אפשר לענות מהלוח", "Answer from the dashboard")}`);
    watch({ id: call.id, chatId: String(call.from || ""), incoming: true, video: !!call.isVideo });
  });
  const on = await available().catch(() => false);
  console.log(`[call] WhatsApp calling for this account: ${on ? "on - calls go through the tracker" : "off - the call button opens the WhatsApp app"}`);
}

// Follow a call until it ends: then refresh that chat's call line ("in progress" -> "3:12" / "missed"),
// and for an incoming call nobody answered, send a "missed call" notification.
const watched = new Map();
function watch(w) {
  if (!w.id || watched.has(w.id)) return;
  watched.set(w.id, { ...w, since: Date.now() });
  if (!watchTimer) watchTimer = setInterval(checkWatched, 3000);
}
let watchTimer = null;
async function checkWatched() {
  for (const [id, w] of watched) {
    let ended;
    try {
      ended = await run((id) => {
        const C = window.require("WAWebCallCollection");
        if (C.activeCall && C.activeCall.id === id) return null;
        const e = C.lastEndedCall;
        return { connected: !!(e && e.id === id && e.wasEverConnected) };
      }, id);
    } catch { ended = Date.now() - w.since > 10 * 60_000 ? { connected: true } : null; } // not readable now: give up after 10 min
    if (!ended) continue;
    watched.delete(id);
    // give WhatsApp a moment to write the call's result into the chat; that result also says whether it was missed
    // (a call answered on the phone instead of here is not missed)
    setTimeout(() => refreshCallLines(w.chatId, w.incoming && !ended.connected && !w.handled ? w : null), 4000);
  }
  if (!watched.size) { clearInterval(watchTimer); watchTimer = null; }
}
async function refreshCallLines(chatId, maybeMissed = null) {
  try {
    const client = getClient();
    const chat = await withTimeout(client.getChatById(chatId), 15000);
    const msgs = await withTimeout(chat.fetchMessages({ limit: 15 }), 15000);
    const calls = msgs.filter((m) => m.type === "call_log");
    for (const m of calls) { const rec = toRecord(m, chat); if (rec) storeRecord(rec, 1); }
    const last = calls[calls.length - 1];
    if (maybeMissed && last && !last.fromMe && last.timestamp * 1000 >= maybeMissed.since - 60_000 && /miss/i.test(String(last._data?.callOutcome || "")))
      notify(tr("שיחה שלא נענתה", "Missed call"), `${chatTitle(chatId)} · ${maybeMissed.video ? tr("שיחת וידאו", "video call") : tr("שיחה קולית", "voice call")}`);
  } catch (e) {
    console.warn("[call] could not refresh the call line:", String(e.message).slice(0, 100));
  }
}

/** Has WhatsApp switched calling on for this account's web connection? */
let availCache = { at: 0, on: false };
export async function available() {
  if (Date.now() - availCache.at < 60_000) return availCache.on;
  const on = await run(() => {
    try { return !!window.require("WAWebVoipGatingUtils").isCallingEnabled(); } catch { return false; }
  });
  availCache = { at: Date.now(), on };
  return on;
}

/** The call going on now (ringing, connecting or connected), or null. */
let stateCache = { at: 0, value: null };
export async function current() {
  if (Date.now() - stateCache.at < 800) return stateCache.value;
  const raw = await run(() => {
    const r = window.require;
    const C = r("WAWebCallCollection");
    const a = C.activeCall;
    if (!a) return C.pendingOutgoingCall ? { pending: true, video: !!C.pendingOutgoingCall.isVideo } : null;
    const E = r("WAWebVoipWaCallEnums").CallState || {};
    const st = typeof a.getState === "function" ? a.getState() : null;
    const name = Object.getOwnPropertyNames(E).find((k) => E[k] === st) || String(st);
    const jid = (w) => (w == null ? null : w._serialized || (typeof w.toString === "function" ? w.toString() : String(w)));
    let sharing = false;
    try { sharing = !!a.isSelfScreenSharing(); } catch {}
    return {
      id: a.id, peer: jid(a.peerJid), group: jid(a.groupJid), video: !!a.isVideo, outgoing: !!a.outgoing,
      state: name, connected: !!C.isInConnectedCall, everConnected: !!a.wasEverConnected,
      muted: !!a.selfMicMuted, cameraOn: a.selfVideoState != null && String(a.selfVideoState) !== "0" && !/stop|off|disabled/i.test(String(a.selfVideoState)),
      sharing, offerTime: a.offerTime || null,
    };
  });
  if (raw && !raw.pending) {
    const chatId = raw.group || raw.peer;
    raw.chatId = chatId;
    raw.name = chatId ? chatTitle(chatId) : "";
    // incoming = still ringing here, not yet answered
    raw.incoming = !raw.outgoing && !raw.everConnected && !raw.connected && !/end|fail|reject/i.test(raw.state);
    if (raw.connected && !connectedAt.has(raw.id)) connectedAt.set(raw.id, Date.now());
    raw.connectedAt = connectedAt.get(raw.id) || null;
  }
  stateCache = { at: Date.now(), value: raw };
  return raw;
}
const connectedAt = new Map();
const markHandled = () => { for (const w of watched.values()) if (w.incoming) w.handled = true; };
const fresh = () => (stateCache.at = 0);

/** Start a voice or video call with a chat (a person, or a group). */
export async function start(chatId, video = false) {
  if (!(await available())) {
    await openInWhatsAppApp(chatId);
    return { ok: true, fallback: true };
  }
  const res = await run(async (chatId, video) => {
    const r = window.require;
    if (r("WAWebCallCollection").activeCall || r("WAWebCallCollection").pendingOutgoingCall) return { error: "busy" };
    const fromUi = r("WAWebWamEnumCallFromUi").CALL_FROM_UI;
    const cfu = fromUi.CALL_PHONE_NUMBER_DEEPLINK ?? Object.values(fromUi)[0];
    if (chatId.endsWith("@g.us")) {
      const chat = r("WAWebCollections").Chat.get(chatId);
      if (!chat) return { error: "no chat" };
      await r("WAWebVoipStartCall").startWAWebVoipGroupCallFromChat(chat, video, cfu, 0);
      return { ok: true };
    }
    const wid = r("WAWebWidFactory").createWid(chatId);
    const ok = await r("WAWebVoipStartCall").startWAWebVoipCall(wid, video, cfu, 0, null, { entryTrust: "user_gesture" });
    return ok === false ? { error: "refused" } : { ok: true };
  }, chatId, !!video);
  fresh();
  if (res?.error === "busy") throw new Error(tr("כבר יש שיחה פעילה", "A call is already going on"));
  if (res?.error) throw new Error(tr("וואטסאפ לא התחיל את השיחה", "WhatsApp did not start the call") + ` (${res.error})`);
  console.log(`[call] ${video ? "video" : "voice"} call started with ${chatTitle(chatId)}`);
  setTimeout(async () => { const c = await current().catch(() => null); if (c?.id) watch({ id: c.id, chatId, incoming: false, video }); }, 3000);
  return { ok: true };
}

/** Hang up (or stop a call that is still being set up). */
export async function end() {
  await run(async () => {
    const r = window.require;
    const C = r("WAWebCallCollection");
    if (!C.activeCall && C.pendingOutgoingCall) { r("WAWebVoipCancelOutgoingCall").cancelPendingOutgoingCall(); return; }
    const s = await r("WAWebVoipStackInterface").getVoipStackInterface();
    if (s) await s.endCall(r("WAWebVoipSignalingEnums").EndCallReason.Self, true);
  });
  fresh();
}

/** Answer the ringing call (voice, or with the camera on). */
export async function accept(video = false) {
  await run(async (video) => {
    const r = window.require;
    try { r("WAWebCallRingtone").stopCallRingtone(); } catch {}
    try { r("WAWebVoipCallAudioUnlock").prepareCallAudioElement(); } catch {}
    const s = await r("WAWebVoipStackInterface").getVoipStackInterface();
    await s.acceptCall(true, video, null);
  }, !!video);
  markHandled();
  fresh();
}

/** Decline the ringing call. */
export async function decline() {
  await run(async () => {
    const r = window.require;
    try { r("WAWebCallRingtone").stopCallRingtone(); } catch {}
    const s = await r("WAWebVoipStackInterface").getVoipStackInterface();
    await s.rejectCallWithEndReason(r("WAWebVoipWaCallEnums").RejectEndReason.Self);
  });
  markHandled();
  fresh();
}

/** Turn my microphone off (true) or back on (false). */
export async function mute(on) {
  const status = await run(async (on) => (await window.require("WAWebVoipStackInterface").getVoipStackInterface()).setCallMute(on), !!on);
  fresh();
  return status;
}

/** Turn my camera on or off during a call. */
export async function camera(on) {
  const status = await run(async (on) => (await window.require("WAWebVoipStackInterface").getVoipStackInterface()).setCallVideoMute(!on), !!on);
  fresh();
  return status;
}

/** Share my screen (true) or stop sharing (false). */
export async function share(on) {
  const status = await run(async (on) => {
    const s = await window.require("WAWebVoipStackInterface").getVoipStackInterface();
    return on ? s.startScreenShare() : s.stopScreenShare();
  }, !!on);
  fresh();
  return status;
}

/** Fallback when WhatsApp has calling off for this account: open the chat in the WhatsApp Mac app. */
function openInWhatsAppApp(chatId) {
  const digits = store.getPhone(chatId)?.phone || (/^\d+@c\.us$/.test(chatId) ? chatId.split("@")[0] : null);
  const url = digits ? `whatsapp://send?phone=${digits}` : "whatsapp://";
  return new Promise((ok, fail) => execFile("open", [url], (e) => (e ? fail(new Error(tr("לא הצלחתי לפתוח את אפליקציית WhatsApp", "Could not open the WhatsApp app"))) : ok())));
}
