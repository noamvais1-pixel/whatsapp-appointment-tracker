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
import { startScreen, stopScreen, screenRunning, listSources, helper } from "./screen.js";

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
  helper().catch(() => {}); // build the screen-sharing helper ahead of the first share
  installScreenRelay(client.pupPage).catch((e) => console.warn("[call] could not prepare the camera/screen helper:", String(e.message).slice(0, 100)));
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
/**
 * A call line just arrived in a chat. When WhatsApp has calling off for this account (phone 1), the tracker is
 * never told while a call rings, only afterwards by this line: so a missed call is announced here.
 * (When calling is on, the watcher above announces it, from the same result.)
 */
const announced = new Set();
export function callLineArrived(msg, rec) {
  if (msg.fromMe || !/miss/i.test(String(msg._data?.callOutcome || ""))) return;
  if ([...watched.values()].some((w) => w.chatId === rec.chatId) || announced.has(rec.id)) return;
  if (Date.now() / 1000 - (rec.ts || 0) > 30 * 60) return; // an old call read during a catch-up is not news
  announced.add(rec.id);
  notify(tr("שיחה שלא נענתה", "Missed call"), `${rec.chatName} · ${msg._data?.isVideoCall ? tr("שיחת וידאו", "video call") : tr("שיחה קולית", "voice call")}`);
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
      announced.has(last.id._serialized) || (announced.add(last.id._serialized), notify(tr("שיחה שלא נענתה", "Missed call"), `${chatTitle(chatId)} · ${maybeMissed.video ? tr("שיחת וידאו", "video call") : tr("שיחה קולית", "voice call")}`));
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
    // WhatsApp's own "Camera isn't working" box would cover the video picture: close it, and tell the dashboard instead
    let cameraProblem = false;
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      if (!/camera|מצלמה/i.test(d.textContent || "")) continue;
      cameraProblem = true;
      const btns = [...d.querySelectorAll("button")];
      (btns.find((x) => /^(ok|אישור)$/i.test((x.textContent || "").trim())) || btns[btns.length - 1])?.click();
    }
    let sharing = false, peerVideo = !!a.isVideo, peerSharing = false;
    try { sharing = !!a.isSelfScreenSharing(); } catch {}
    try { peerVideo = !!a.shouldShowPeerVideo(); } catch {}
    try { peerSharing = !!a.isAnyPeerScreenSharing(); } catch {}
    return {
      id: a.id, peer: jid(a.peerJid), group: jid(a.groupJid), video: !!a.isVideo, outgoing: !!a.outgoing,
      state: name, connected: !!C.isInConnectedCall, everConnected: !!a.wasEverConnected,
      muted: !!a.selfMicMuted, cameraOn: a.selfVideoState != null && String(a.selfVideoState) !== "0" && !/stop|off|disabled/i.test(String(a.selfVideoState)),
      sharing, peerVideo, peerSharing, cameraProblem, offerTime: a.offerTime || null,
    };
  });
  if (raw?.cameraProblem) cameraProblemSeen = Date.now();
  if (raw && !raw.pending) {
    raw.cameraProblem = Date.now() - cameraProblemSeen < 5 * 60_000;
    const chatId = raw.group || raw.peer;
    raw.chatId = chatId;
    raw.name = chatId ? chatTitle(chatId) : "";
    // incoming = still ringing here, not yet answered
    raw.incoming = !raw.outgoing && !raw.everConnected && !raw.connected && !/end|fail|reject/i.test(raw.state);
    if (raw.connected && !connectedAt.has(raw.id)) connectedAt.set(raw.id, Date.now());
    raw.connectedAt = connectedAt.get(raw.id) || null;
  }
  if (raw && !raw.pending && Date.now() - shareNote.at < 12000) raw.shareNote = shareNote.text;
  if (raw && !raw.pending && raw.connected && raw.video && raw.cameraOn && !raw.sharing) cameraWasOn.add(raw.id);
  // while sharing, my own preview stands in for the camera WhatsApp paused: the camera button turns it off
  if (raw && !raw.pending) raw.selfPreview = !!(raw.sharing && cameraWasOn.has(raw.id) && !cameraTurnedOff.has(raw.id) && !raw.cameraProblem);
  if (!raw) { cameraWasOn.clear(); cameraTurnedOff.clear(); } // no call: forget the last call's camera choices
  const scr = screenRunning();
  if (scr && !shareStarting && Date.now() - scr.since > 8000 && !(raw && !raw.pending && raw.sharing)) stopScreen();
  stateCache = { at: Date.now(), value: raw };
  return raw;
}
const connectedAt = new Map();
let cameraProblemSeen = 0;
const markHandled = () => { for (const w of watched.values()) if (w.incoming) w.handled = true; };
const fresh = () => (stateCache.at = 0);

/** Start a voice or video call with a chat (a person, or a group). */
export async function start(chatId, video = false) {
  if (!(await available())) {
    await openInWhatsAppApp(chatId);
    return { ok: true, fallback: true };
  }
  await installScreenRelay().catch(() => {});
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
  await installScreenRelay().catch(() => {});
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
const cameraTurnedOff = new Set(); // calls where I switched my camera off myself
const cameraWasOn = new Set(); // calls where my camera was on (so my own preview may stay while sharing)
export async function camera(on) {
  const c = await current().catch(() => null);
  if (c?.id) on ? (cameraTurnedOff.delete(c.id), cameraWasOn.add(c.id)) : cameraTurnedOff.add(c.id);
  const status = await run(async (on) => (await window.require("WAWebVoipStackInterface").getVoipStackInterface()).setCallVideoMute(!on), !!on);
  fresh();
  return status;
}

/**
 * Share my screen or one window (on=true, source={kind:"display"|"window", id}), switch to something else
 * while already sharing (same call, new source), or stop sharing (on=false).
 * Headless Chrome has no screen to capture, so WhatsApp's request for the screen is answered with a canvas
 * on its page, and the tracker paints the pictures from screen.js into that canvas.
 */
let shareStarting = false, shareQueue = Promise.resolve(), shareNote = { at: 0, text: "" };
export function share(on, source = null) {
  // one share action at a time, so quick clicks never leave two captures running
  const job = shareQueue.then(async () => {
    if (on) shareStarting = true;
    try { return await shareInner(on, source); } finally { if (on) shareStarting = false; }
  });
  shareQueue = job.catch(() => {});
  return job;
}
// The shared window was closed (or the capture stopped) in the middle of a call: stop sharing in WhatsApp
// too, so the other side is not left looking at a frozen picture, and say why on the call bar.
function sharedSourceEnded(why) {
  console.log(`[screen] the shared ${why === "window-gone" ? "window closed" : "picture stopped"} - sharing stopped`);
  shareNote = { at: Date.now(), text: why === "window-gone" ? tr("החלון המשותף נסגר, אז השיתוף נעצר", "The shared window closed, so sharing stopped")
    : tr("שיתוף המסך נעצר", "Screen sharing stopped") };
  share(false).catch(() => {});
}
const SCREEN_ERRORS = {
  "window-gone": ["החלון הזה נסגר או הוסתר. צריך לבחור משהו אחר לשתף.", "That window was closed or hidden. Choose something else to share."],
  "no-helper": ["אי אפשר לשתף חלון בודד במק הזה, רק את כל המסך.", "This Mac can only share the whole screen, not a single window."],
};
async function shareInner(on, source) {
  if (on) {
    await installScreenRelay();
    const before = screenRunning()?.source || null;
    try {
      await startScreen(pushScreenFrame, source, sharedSourceEnded);
    } catch (e) {
      stopScreen();
      // switching failed while already sharing: go back to what was shared, so the call never freezes
      if (before) await startScreen(pushScreenFrame, before, sharedSourceEnded).catch(() => share(false).catch(() => {}));
      const m = SCREEN_ERRORS[e.message];
      throw new Error(m ? tr(...m) : tr("אין גישה למסך. צריך להפעיל את 'מעקב פגישות' בהגדרות המערכת > פרטיות ואבטחה > הקלטת מסך, ולפתוח את התוכנה מחדש.",
        "No access to the screen. Turn on 'מעקב פגישות' in System Settings > Privacy & Security > Screen Recording, then reopen the app."));
    }
    await pushScreenFrame.flush();
    // already sharing in this call: the new pictures simply replace the old ones
    const c = await current().catch(() => null);
    if (c && !c.pending && c.sharing) { fresh(); return 0; }
  }
  const status = await run(async (on) => {
    window.__trkScreen && (window.__trkScreen.on = on);
    const s = await window.require("WAWebVoipStackInterface").getVoipStackInterface();
    return on ? s.startScreenShare() : s.stopScreenShare();
  }, !!on);
  if (!on || (status && status !== 0)) stopScreen();
  fresh();
  return status;
}

/** What can be shared, for the dashboard's picker (screens and windows, with small previews). */
export async function screens() {
  try {
    return { sources: await listSources() };
  } catch (e) {
    if (e.message === "no-permission")
      throw new Error(tr("אין גישה למסך. צריך להפעיל את 'מעקב פגישות' בהגדרות המערכת > פרטיות ואבטחה > הקלטת מסך, ולפתוח את התוכנה מחדש.",
        "No access to the screen. Turn on 'מעקב פגישות' in System Settings > Privacy & Security > Screen Recording, then reopen the app."));
    throw e;
  }
}

/** My own camera picture during a call (for the dashboard's "me" tile), as JPEG. null when my camera is off. */
let selfJob = null, lastSelf = { at: 0, buf: null };
export function selfFrame() {
  if (Date.now() - lastSelf.at < 80) return Promise.resolve(lastSelf.buf);
  selfJob ??= (async () => {
    try {
      const c = await current().catch(() => null);
      // The preview-only camera may open only in a call where my camera really was on (seen sending to
      // the call, or switched on by me), and never after I turned it off or when the camera failed.
      const allow = !!(c && !c.pending && c.connected && c.sharing && cameraWasOn.has(c.id) && !cameraTurnedOff.has(c.id) && !c.cameraProblem);
      const r = await withTimeout(page().evaluate((a) => window.__trkScreen?.self?.(a) || null, allow), 3000).catch(() => null);
      if (r?.fromCall && c?.id && c.connected && c.cameraOn) cameraWasOn.add(c.id);
      lastSelf = { at: Date.now(), buf: r?.b64 ? Buffer.from(r.b64, "base64") : null };
      return lastSelf.buf;
    } finally { selfJob = null; }
  })();
  return selfJob;
}

/** The newest picture being shared (what the other side sees), for the dashboard's preview. null when not sharing. */
export const sharedFrame = () => (screenRunning() ? lastShared : null);

// The canvas WhatsApp gets instead of the screen. Installed once per page (again after a page reload or
// when this code changes: v). Its track is marked "detail" so WhatsApp's encoder keeps text sharp
// (fewer pictures a second rather than a blurry picture).
async function installScreenRelay(onPage = null) {
  const install = () => {
    const V = 6;
    if (window.__trkScreen?.v === V) return;
    const md = navigator.mediaDevices;
    const orig = window.__trkScreen?.orig || md.getDisplayMedia.bind(md);
    const origUM = window.__trkScreen?.origUM || md.getUserMedia.bind(md);
    const cv = document.createElement("canvas");
    cv.width = 1280; cv.height = 720;
    const ctx = cv.getContext("2d");
    ctx.fillRect(0, 0, cv.width, cv.height);
    const T = (window.__trkScreen = { v: V, on: false, orig, origUM, cam: null });
    // keep hold of the camera WhatsApp opens for a call, so the dashboard can show me my own picture
    md.getUserMedia = async (c) => {
      const st = await origUM(c);
      if (st.getVideoTracks().length) T.cam = st;
      return st;
    };
    // While sharing the screen WhatsApp may stop sending (or drop) the camera; then the camera is opened
    // just for my own preview (never sent to the call), and closed again 3 seconds after nobody asks for it.
    const usable = (st) => st && st.getVideoTracks().some((x) => x.readyState === "live" && x.enabled && !x.muted);
    T.self = (allowPreview) => {
      T.selfAskedAt = Date.now();
      T.previewWanted = !!allowPreview;
      let src = usable(T.cam) ? T.cam : null;
      if (!src && allowPreview) {
        if (usable(T.preview)) src = T.preview;
        else if (!T.previewOpening && Date.now() - (T.previewFailedAt || 0) > 5000) {
          T.previewOpening = true;
          origUM({ video: true })
            .then((st) => {
              // no longer wanted by the time the camera opened: close it straight away
              if (!T.previewWanted || Date.now() - T.selfAskedAt > 3000) st.getTracks().forEach((x) => x.stop());
              else T.preview = st;
            })
            .catch(() => { T.previewFailedAt = Date.now(); }) // camera busy or refused: wait a little before trying again
            .finally(() => { T.previewOpening = false; });
        }
      }
      if (!allowPreview || src !== T.preview) T.stopPreview();
      if (!src) return null;
      if (!T.camVid || T.camVid.srcObject !== src) {
        T.camVid = Object.assign(document.createElement("video"), { muted: true, playsInline: true, srcObject: src });
        T.camVid.play().catch(() => {});
      }
      const v = T.camVid;
      if (!v.videoWidth) return null;
      T.camCv ??= document.createElement("canvas");
      const k = Math.min(1, 640 / v.videoWidth);
      T.camCv.width = Math.round(v.videoWidth * k); T.camCv.height = Math.round(v.videoHeight * k);
      const g = T.camCv.getContext("2d");
      g.setTransform(-1, 0, 0, 1, T.camCv.width, 0); // mirrored, like a mirror and like WhatsApp's own preview
      g.drawImage(v, 0, 0, T.camCv.width, T.camCv.height);
      return { b64: T.camCv.toDataURL("image/jpeg", 0.75).split(",")[1], fromCall: src === T.cam };
    };
    T.stopPreview = () => {
      if (!T.preview) return;
      T.preview.getTracks().forEach((x) => x.stop());
      if (T.camVid?.srcObject === T.preview) T.camVid.srcObject = null;
      T.preview = null;
    };
    setInterval(() => { if (T.preview && Date.now() - (T.selfAskedAt || 0) > 3000) T.stopPreview(); }, 1000);
    md.getDisplayMedia = async (c) => {
      if (!T.on) return orig(c);
      const st = cv.captureStream(15);
      for (const t of st.getVideoTracks()) try { t.contentHint = "detail"; } catch {}
      return st;
    };
    T.draw = async (b64) => {
      const bin = atob(b64);
      const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u], { type: "image/jpeg" }));
      const k = Math.min(1, 1920 / bmp.width), w = Math.round(bmp.width * k) & ~1, h = Math.round(bmp.height * k) & ~1;
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close();
    };
  };
  await (onPage ? withTimeout(onPage.evaluate(install), 20000) : run(install));
}

// Paint the newest picture into the page; pictures that arrive while one is being painted replace each
// other, so a slow moment never builds a queue. A still screen sends no new pictures, so the last one is
// painted again every second to keep the call's video going.
let screenBusy = false, screenNext = null, lastShared = null, lastPushAt = 0;
function pushScreenFrame(buf) {
  screenNext = buf;
  lastShared = buf;
  if (screenBusy) return;
  screenBusy = true;
  (async () => {
    try {
      while (screenNext) {
        const b = screenNext;
        screenNext = null;
        lastPushAt = Date.now();
        await withTimeout(page().evaluate((x) => window.__trkScreen?.draw(x), b.toString("base64")), 5000).catch(() => {});
      }
    } finally { screenBusy = false; }
  })();
}
pushScreenFrame.flush = async () => { for (let i = 0; i < 50 && (screenBusy || screenNext); i++) await new Promise((r) => setTimeout(r, 100)); };
setInterval(() => {
  if (!screenRunning()) { lastShared = null; return; }
  if (lastShared && Date.now() - lastPushAt > 1000) pushScreenFrame(lastShared);
}, 1000).unref();

/**
 * One picture of the call's video (the other person, with my own small preview in its corner), as JPEG.
 * WhatsApp draws a call's video into a canvas on its hidden page; the dashboard shows it by asking for
 * a fresh picture several times a second. null when no video is on screen.
 */
let frameJob = null, lastFrame = { at: 0, buf: null };
export function frame() {
  if (Date.now() - lastFrame.at < 80) return Promise.resolve(lastFrame.buf);
  frameJob ??= (async () => {
    try {
      const p = page();
      const r = await withTimeout(p.evaluate(() => {
        const c = document.querySelector("canvas.waweb-canvas-voipui");
        const b = c && c.getBoundingClientRect();
        return b && b.width > 30 && b.height > 30 ? { x: b.x, y: b.y, width: b.width, height: b.height } : null;
      }), 4000);
      const buf = r ? await withTimeout(p.screenshot({ type: "jpeg", quality: 72, clip: { ...r, scale: 2 } }), 4000) : null;
      lastFrame = { at: Date.now(), buf };
      return buf;
    } finally { frameJob = null; }
  })();
  return frameJob;
}

/** Fallback when WhatsApp has calling off for this account: open the chat in the WhatsApp Mac app. */
function openInWhatsAppApp(chatId) {
  const digits = store.getPhone(chatId)?.phone || (/^\d+@c\.us$/.test(chatId) ? chatId.split("@")[0] : null);
  const url = digits ? `whatsapp://send?phone=${digits}` : "whatsapp://";
  return new Promise((ok, fail) => execFile("open", [url], (e) => (e ? fail(new Error(tr("לא הצלחתי לפתוח את אפליקציית WhatsApp", "Could not open the WhatsApp app"))) : ok())));
}
