import express from "express";
import { config, ROOT } from "./config.js";
import { installAuth, authEnabled } from "./auth.js";
import * as store from "./db.js";
import { state, relink, runBackfill, listChats, phoneFor, resolvePhones, editMessage, deleteMessage, forwardMessage, forwardMessages, messageInfo } from "./whatsapp.js";
import { buildDigest, localDateKey } from "./digest.js";
import { summary } from "./status.js";
import { syncCalendar, calState, inCalendar } from "./calendar.js";
import { checkForUpdates, updState } from "./updater.js";
import { openMedia, saveToDownloads, requestMedia, isQueued, makePreview, previewBytes } from "./media.js";
import pkg from "whatsapp-web.js";
const { MessageMedia } = pkg;
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { processPending } from "./processor.js";
import { checkSpelling, learnWord, warmUpSpelling } from "./spell.js";
import { EN, tr, englishPage } from "./i18n.js";

// Group messages often carry only the sender's WhatsApp id (…@lid); show the contact's name or number instead.
const senderNames = new Map();
async function nameGroupSenders(client, messages) {
  const ids = [...new Set(messages.map((m) => m.sender).filter((s) => /@(lid|c\.us)$/.test(s || "") && !senderNames.has(s)))];
  if (client && state.status === "ready") {
    await Promise.all(ids.map(async (id) => {
      try {
        const c = await client.getContactById(id);
        const num = c.number ? store.fmtPhone(c.number) : "";
        senderNames.set(id, c.name || c.pushname || c.verifiedName || num || "");
      } catch { senderNames.set(id, ""); }
    }));
  }
  for (const m of messages) if (senderNames.get(m.sender)) m.sender = senderNames.get(m.sender);
}

/** Addresses of this Mac on the local network, so we can print a URL the phone can actually use. */
function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== "IPv4" || a.internal) continue;
      // Skip link-local (169.254.x) and the bridges macOS creates for VMs/containers.
      if (a.address.startsWith("169.254.")) continue;
      out.push({ name, address: a.address });
    }
  }
  // en0/en1 are the built-in Wi-Fi and Ethernet; prefer them over bridge/utun interfaces.
  out.sort((x, y) => (x.name.startsWith("en") ? 0 : 1) - (y.name.startsWith("en") ? 0 : 1));
  return out;
}

export function startServer(getClient) {
  const app = express();
  app.disable("x-powered-by");

  // The password gate goes before the body parser and before every data route, so an
  // unauthenticated request never reaches message content and never gets 60mb buffered.
  installAuth(app, express);

  // Home-screen install support. No message data here, so these stay readable before sign-in.
  app.get("/manifest.webmanifest", (req, res) => res.type("application/manifest+json").send(MANIFEST));
  for (const [route, file] of [["/icon-180.png", "icon-180.png"], ["/icon-192.png", "icon-192.png"], ["/icon-512.png", "icon-512.png"]]) {
    app.get(route, (req, res) => res.sendFile(path.join(ROOT, "assets", file), (err) => { if (err) res.status(404).end(); }));
  }

  app.use(express.json({ limit: "60mb" })); // attachments arrive base64-encoded in JSON

  // Phone switcher: this copy plus the other copies listed in OTHER_ACCOUNTS (each a separate tracker
  // with its own data). The others are asked over localhost, which skips their password gate.
  app.get("/api/whoami", (req, res) => res.json({ me: state.me, status: state.status }));
  app.get("/api/accounts", async (req, res) => {
    const others = await Promise.all(config.otherAccounts.map(async (a) => {
      let info = { me: null, status: "off" };
      try { const r = await fetch(`http://127.0.0.1:${a.port}/api/whoami`, { signal: AbortSignal.timeout(1500) }); if (r.ok) info = await r.json(); } catch {}
      return { name: a.name, port: a.port, ...info };
    }));
    const all = [{ name: config.accountName, port: config.port, me: state.me, status: state.status, current: true }, ...others];
    res.json(all.sort((x, y) => x.port - y.port));
  });

  app.get("/api/state", (req, res) => {
    res.json({
      status: state.status, qr: state.qrDataUrl, me: state.me, backfill: state.backfill, lastError: state.lastError, health: state.health, summary: summary(), calendar: calState, startedAt: state.health.startedAt,
      today: localDateKey(), timezone: config.timezone, stats: store.stats(), items: store.allItems().map((i) => ({ ...i, in_calendar: inCalendar(i.id), tentative: store.isTentative(i) })),
    });
  });
  app.post("/api/items/:id/status", (req, res) => {
    const { status } = req.body || {};
    if (!["open", "done", "cancelled"].includes(status)) return res.status(400).json({ error: "bad status" });
    store.setStatus(Number(req.params.id), status, "from dashboard");
    res.json({ ok: true });
    syncCalendar();
  });
  app.post("/api/items/:id/confirm", (req, res) => {
    if (!store.confirmItem(Number(req.params.id))) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
    syncCalendar();
  });
  app.post("/api/update/check", async (req, res) => res.json(await checkForUpdates()));
  app.get("/api/update", (req, res) => res.json(updState));
  app.post("/api/calendar/sync", async (req, res) => { const n = await syncCalendar(); res.json({ ok: !calState.lastError, touched: n ?? 0, error: calState.lastError }); });
  app.post("/api/items/:id", (req, res) => {
    const { title, when_iso, notes, type } = req.body || {};
    store.editItem(Number(req.params.id), { title, when_iso, notes, type });
    res.json({ ok: true });
    syncCalendar();
  });
  app.post("/api/items", (req, res) => {
    const { type = "follow_up", title, who, when_iso, notes } = req.body || {};
    if (!title) return res.status(400).json({ error: "title required" });
    const id = store.insertItem({ type, title, who, when_iso, all_day: when_iso && when_iso.length === 10, notes, confidence: "high", source_quote: "added manually" });
    res.json({ ok: true, id });
  });
  app.get("/api/items/:id/history", (req, res) => res.json(store.historyFor(Number(req.params.id))));
  app.get("/api/digest", (req, res) => res.type("text/plain").send(buildDigest()));
  app.post("/api/process", async (req, res) => {
    const { busy } = await import("./processor.js");
    if (busy || state.backfill) return res.json({ ok: true, touched: 0, note: "already working through messages" });
    res.json({ ok: true, started: true });
    // re-read recent chat history from WhatsApp (safety net), then extract anything pending
    runBackfill().then(() => processPending()).catch((e) => console.error("[process]", e.message));
  });
  app.post("/api/digest/send", async (req, res) => {
    const client = getClient?.();
    if (!client || state.status !== "ready") return res.status(409).json({ error: "WhatsApp not linked" });
    const { sendToSelf } = await import("./whatsapp.js");
    await sendToSelf(client, buildDigest());
    res.json({ ok: true });
  });

  // Preview of a file the user is about to send (Quick Look, nothing is kept).
  app.post("/api/preview", async (req, res) => {
    const { name, data } = req.body || {};
    if (!data) return res.status(400).end();
    const png = await previewBytes(name, data);
    if (!png) return res.status(404).end();
    res.type("image/png").send(png);
  });

  // Spelling suggestions for the text boxes (the Mac's own speller, Hebrew + English).
  app.post("/api/spell", async (req, res) => res.json(await checkSpelling(req.body?.text)));
  app.post("/api/spell/learn", async (req, res) => res.json(await learnWord(req.body?.word)));
  warmUpSpelling();

  // Send an image or a file through the linked account. Body: { name, mimetype, data (base64), caption, asDocument }
  app.post("/api/chats/:chatId/send-file", async (req, res) => {
    const { name, mimetype, data, caption = "", asDocument = false, replyTo } = req.body || {};
    if (!data || !mimetype) return res.status(400).json({ error: "missing file" });
    if (Buffer.byteLength(data, "base64") > 45 * 1024 * 1024) return res.status(413).json({ error: tr("הקובץ גדול מ-45MB", "The file is larger than 45MB") });
    const client = getClient?.();
    if (!client || state.status !== "ready") return res.status(409).json({ error: "WhatsApp not linked" });
    try {
      const media = new MessageMedia(mimetype, data, name || "file");
      const isImage = /^image\/(jpeg|png|webp|gif)$/.test(mimetype) && !asDocument;
      await client.sendMessage(req.params.chatId, media, { caption: caption || undefined, sendMediaAsDocument: !isImage, sendSeen: false, quotedMessageId: replyTo || undefined });
      store.closeNoReply(req.params.chatId, "you sent a file from the dashboard");
      console.log(`[send] ${isImage ? "image" : "file"} "${name}" -> ${req.params.chatId}`);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e.message).slice(0, 200) });
    }
  });

  // Send a recording from the dashboard microphone as a WhatsApp voice note. Body: { mimetype, data (base64) }
  // Browsers record webm/mp4; WhatsApp phones only play voice notes in Ogg/Opus, so convert with ffmpeg first.
  app.post("/api/chats/:chatId/send-voice", async (req, res) => {
    const { mimetype = "", data, replyTo } = req.body || {};
    if (!data) return res.status(400).json({ error: "missing recording" });
    const client = getClient?.();
    if (!client || state.status !== "ready") return res.status(409).json({ error: "WhatsApp not linked" });
    const ff = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p));
    if (!ff) return res.status(500).json({ error: tr("חסר ffmpeg במחשב (brew install ffmpeg)", "ffmpeg is missing on this Mac (brew install ffmpeg)") });
    const tmp = path.join(os.tmpdir(), `voice-${Date.now()}`);
    const ext = mimetype.includes("webm") ? "webm" : mimetype.includes("ogg") ? "ogg" : "m4a";
    try {
      fs.writeFileSync(`${tmp}.${ext}`, Buffer.from(data, "base64"));
      await new Promise((ok, fail) => execFile(ff, ["-y", "-loglevel", "error", "-i", `${tmp}.${ext}`, "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", `${tmp}.ogg`], (e) => (e ? fail(e) : ok())));
      const media = new MessageMedia("audio/ogg; codecs=opus", fs.readFileSync(`${tmp}.ogg`).toString("base64"), "voice.ogg");
      await client.sendMessage(req.params.chatId, media, { sendAudioAsVoice: true, sendSeen: false, quotedMessageId: replyTo || undefined });
      store.closeNoReply(req.params.chatId, "you sent a voice note from the dashboard");
      console.log(`[send] voice note -> ${req.params.chatId}`);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e.message).slice(0, 200) });
    } finally {
      for (const f of [`${tmp}.${ext}`, `${tmp}.ogg`]) fs.rmSync(f, { force: true });
    }
  });

  app.get("/api/chats", async (req, res) => res.json(await listChats()));

  // Numbers and links found in the chat history (phones, bank details, IDs, references, addresses, URLs).
  app.get("/api/refs", async (req, res) => {
    const { allRefs, refStats, REF_TYPES } = await import("./refs.js");
    res.json({ refs: allRefs(), stats: refStats(), types: REF_TYPES });
  });
  app.get("/api/refs/export", async (req, res) => {
    const { refsText } = await import("./refs.js");
    res.type("text/plain").send(refsText());
  });

  // Chat panel: recent messages of one chat (refreshed from WhatsApp when linked) and sending through the linked account.
  app.get("/api/chats/:chatId/messages", async (req, res) => {
    const chatId = req.params.chatId;
    const client = getClient?.();
    const wa = await import("./whatsapp.js");
    if (client && state.status === "ready") wa.refreshStatuses(); // in the background; the count shows on the next refresh
    if (client && state.status === "ready" && !state.backfill) {
      try {
        const { toRecord, storeRecord, syncReactions } = await import("./whatsapp.js");
        const chat = await client.getChatById(chatId);
        const msgs = await chat.fetchMessages({ limit: 60 });
        for (const m of msgs) {
          const rec = toRecord(m, chat);
          if (rec) storeRecord(rec, 1); // history for display only; extraction already saw anything relevant
        }
        await Promise.all(msgs.map((m) => syncReactions(m))); // 👍 ❤️ given while the tracker was off
      } catch (e) {
        console.warn(`[chat] could not refresh ${chatId}: ${String(e.message).slice(0, 120)}`);
      }
    }
    const messages = store.recentMessages(chatId, 80);
    if (messages.length) store.markSeenHere(chatId, messages[messages.length - 1].ts); // opened here: no more "new" circle (WhatsApp is not told)
    for (const m of messages) if (m.media_type && isQueued(m.id)) m.media_status = "downloading";
    if (chatId.endsWith("@g.us")) await nameGroupSenders(client, messages);
    let phone = phoneFor(chatId);
    if (!phone && !chatId.endsWith("@g.us")) { await resolvePhones([chatId]); phone = phoneFor(chatId); }
    const sts = wa.statusesOf(chatId), seen = Number(store.getMeta("status_seen:" + chatId) || 0);
    res.json({ chatId, phone, messages, statuses: sts.length, unseenStatuses: sts.filter((m) => m.ts > seen).length });
  });
  // One contact's statuses. Opening them downloads their pictures and videos (only theirs, nothing else).
  app.get("/api/chats/:chatId/statuses", async (req, res) => {
    const { statusesOf, refreshStatuses } = await import("./whatsapp.js");
    if (getClient?.() && state.status === "ready") await refreshStatuses({ force: true }); // exactly what is on WhatsApp now
    const messages = statusesOf(req.params.chatId);
    // seen on the dashboard: statuses newer than this were not opened before (shown bold this time, regular after)
    const key = "status_seen:" + req.params.chatId, seenBefore = Number(store.getMeta(key) || 0);
    if (messages.length && messages.at(-1).ts > seenBefore) store.setMeta(key, messages.at(-1).ts);
    for (const m of messages) {
      m.sender = "";
      if (m.media_type && m.media_type !== "sticker" && (!m.media_status || m.media_status === "thumb")) requestMedia(m.id);
      if (m.media_type && isQueued(m.id)) m.media_status = "downloading";
    }
    res.json({ chatId: req.params.chatId, messages, seenBefore });
  });
  // Diagnostic: what WhatsApp attaches to a raw message (used to locate preview thumbnails). Local only.
  app.get("/api/debug/msg/:id", async (req, res) => {
    try {
      const client = getClient?.();
      const msg = await client.getMessageById(req.params.id);
      const d = msg?._data || {};
      const out = {};
      for (const [k, v] of Object.entries(d)) out[k] = typeof v === "string" ? `${v.length} chars${v.length < 60 ? ": " + v : ""}` : Array.isArray(v) ? `array(${v.length})` : typeof v === "object" && v ? "object{" + Object.keys(v).slice(0, 8).join(",") + "}" : v;
      res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post("/api/media/:id/download", (req, res) => { requestMedia(req.params.id); res.json({ ok: true }); });
  app.get("/api/media/:id", (req, res) => {
    const row = store.getMedia(req.params.id);
    if (!row || !["ok", "thumb"].includes(row.status) || !fs.existsSync(row.path)) return res.status(404).end();
    res.type(row.mimetype || "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.sendFile(row.path);
  });
  app.get("/api/media/:id/thumb", async (req, res) => {
    const p = await makePreview(req.params.id);
    if (!p) return res.status(404).end();
    res.type("image/png"); res.setHeader("Cache-Control", "private, max-age=86400"); res.sendFile(p);
  });
  app.post("/api/media/:id/open", async (req, res) => {
    try { await openMedia(req.params.id); res.json({ ok: true }); }
    catch (e) { res.status(404).json({ error: e.message }); }
  });
  app.post("/api/media/:id/save", async (req, res) => {
    try { const file = await saveToDownloads(req.params.id); res.json({ ok: true, file, name: path.basename(file) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post("/api/media/:id/retry", (req, res) => { requestMedia(req.params.id); res.json({ ok: true }); });
  // Start a chat with a number that may not be in the list yet ("050-1234567", "+972 50…", "+1 …").
  app.post("/api/chats/by-number", async (req, res) => {
    let digits = String(req.body?.number || "").replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (digits.startsWith("0")) digits = "972" + digits.slice(1); // Israeli local format
    if (digits.length < 8 || digits.length > 15) return res.status(400).json({ error: "bad number" });
    const known = store.chatByPhone(digits); // an existing chat (usually an "@lid" id) with this number
    if (known) return res.json({ chatId: known, phone: store.fmtPhone(digits), existing: true });
    const client = getClient?.();
    if (!client || state.status !== "ready") return res.status(409).json({ error: "WhatsApp not linked" });
    try {
      const wid = await client.getNumberId(digits);
      if (!wid) return res.status(404).json({ error: "not on WhatsApp", phone: store.fmtPhone(digits) });
      res.json({ chatId: wid._serialized, phone: store.fmtPhone(digits), existing: false });
    } catch (e) {
      res.status(500).json({ error: String(e.message).slice(0, 200) });
    }
  });
  app.post("/api/chats/:chatId/send", async (req, res) => {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "empty message" });
    const client = getClient?.();
    if (!client || state.status !== "ready") return res.status(409).json({ error: "WhatsApp not linked" });
    try {
      // replyTo: the id of the message this one answers (תגובה), shown quoted above it on both phones
      await client.sendMessage(req.params.chatId, text, { sendSeen: false, quotedMessageId: req.body?.replyTo || undefined });
      store.closeNoReply(req.params.chatId, "you followed up from the dashboard");
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e.message).slice(0, 200) });
    }
  });

  // Edit or delete a message from the chat panel; both change it on the other person's phone too
  // (except "delete for me", which removes it only from this account's own devices and from this app).
  app.post("/api/messages/:id/edit", async (req, res) => {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "empty message" });
    try { await editMessage(req.params.id, text); res.json({ ok: true }); }
    catch (e) { res.status(e.code || 500).json({ error: String(e.message).slice(0, 200) }); }
  });
  app.post("/api/messages/:id/delete", async (req, res) => {
    try { await deleteMessage(req.params.id, !!req.body?.everyone); res.json({ ok: true }); }
    catch (e) { res.status(e.code || 500).json({ error: String(e.message).slice(0, 200) }); }
  });

  // Calls through the tracker (see calls.js). GET /api/call is polled by the page for the call bar.
  const calls = () => import("./calls.js");
  const callRoute = (fn) => async (req, res) => {
    try { res.json((await fn(await calls(), req.body || {})) || { ok: true }); }
    catch (e) { res.status(500).json({ error: String(e.message).slice(0, 200) }); }
  };
  app.get("/api/call", async (req, res) => {
    if (state.status !== "ready") return res.json({ available: false, call: null });
    try { const c = await calls(); res.json({ available: await c.available(), call: await c.current() }); }
    catch (e) { res.json({ available: false, call: null, error: String(e.message).slice(0, 120) }); }
  });
  app.get("/api/call/frame", async (req, res) => {
    try {
      const buf = await (await calls()).frame();
      if (!buf) return res.status(204).end();
      res.set("Cache-Control", "no-store").type("image/jpeg").send(buf);
    } catch { res.status(204).end(); }
  });
  app.post("/api/call/start", callRoute((c, b) => c.start(String(b.chatId || ""), !!b.video)));
  app.post("/api/call/end", callRoute((c) => c.end()));
  app.post("/api/call/accept", callRoute((c, b) => c.accept(!!b.video)));
  app.post("/api/call/decline", callRoute((c) => c.decline()));
  app.post("/api/call/mute", callRoute(async (c, b) => ({ status: await c.mute(!!b.on) })));
  app.post("/api/call/camera", callRoute(async (c, b) => ({ status: await c.camera(!!b.on) })));
  app.post("/api/call/share", callRoute(async (c, b) => ({ status: await c.share(!!b.on, b.source || null) })));
  // the screen-share picker: screens and windows with small previews
  app.get("/api/call/screens", callRoute((c) => c.screens()));
  // my own camera picture, for the "me" tile
  app.get("/api/call/self", async (req, res) => {
    try {
      const buf = await (await calls()).selfFrame();
      if (!buf) return res.status(204).end();
      res.set("Cache-Control", "no-store").type("image/jpeg").send(buf);
    } catch { res.status(204).end(); }
  });
  // what the other side sees while I share (the newest picture sent into the call)
  app.get("/api/call/shared", async (req, res) => {
    const buf = (await calls()).sharedFrame();
    if (!buf) return res.status(204).end();
    res.set("Cache-Control", "no-store").type("image/jpeg").send(buf);
  });

  // Forward a message to up to 5 chats at once (WhatsApp's own limit). Body: { to: [chatId, ...] }
  app.get("/api/messages/:id/info", async (req, res) => {
    try { res.json(await messageInfo(req.params.id)); } catch (e) { res.status(e.code || 500).json({ error: String(e.message).slice(0, 200) }); }
  });
  app.post("/api/messages/:id/forward", async (req, res) => {
    const to = [...new Set(Array.isArray(req.body?.to) ? req.body.to.map(String) : [])];
    if (!to.length || to.length > 5) return res.status(400).json({ error: "choose 1-5 chats" });
    try {
      await forwardMessage(req.params.id, to);
      for (const c of to) store.closeNoReply(c, "you forwarded a message from the dashboard");
      console.log(`[send] forwarded ${req.params.id} -> ${to.join(", ")}`);
      res.json({ ok: true });
    } catch (e) {
      console.error(`[send] forward of ${req.params.id} failed: ${String(e.stack || e.message).slice(0, 600)}`);
      res.status(e.code || 500).json({ error: String(e.message).slice(0, 200) });
    }
  });
  // Forward several messages (in the order given) to up to 5 chats. Body: { ids: [msgId, ...], to: [chatId, ...] }
  app.post("/api/messages/forward", async (req, res) => {
    const ids = [...new Set(Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [])];
    const to = [...new Set(Array.isArray(req.body?.to) ? req.body.to.map(String) : [])];
    if (!ids.length || ids.length > 30) return res.status(400).json({ error: "choose 1-30 messages" });
    if (!to.length || to.length > 5) return res.status(400).json({ error: "choose 1-5 chats" });
    const progress = {};
    try {
      await forwardMessages(ids, to, progress);
      for (const c of to) store.closeNoReply(c, "you forwarded messages from the dashboard");
      console.log(`[send] forwarded ${ids.length} messages -> ${to.join(", ")}`);
      res.json({ ok: true });
    } catch (e) {
      console.error(`[send] forward of ${ids.length} messages failed after ${progress.done || 0}: ${String(e.stack || e.message).slice(0, 600)}`);
      res.status(e.code || 500).json({ error: String(e.message).slice(0, 200), done: progress.done || 0, total: ids.length * to.length });
    }
  });
  // Diagnostic: is WhatsApp Web's forward function where the library expects it? Sends nothing. Local only.
  app.get("/api/debug/forward-check", async (req, res) => {
    try {
      const page = getClient?.()?.pupPage;
      res.json(await page.evaluate(async () => {
        const out = {};
        const look = () => { try { const m = window.require("WAWebChatForwardMessage"); return m ? Object.keys(m) : null; } catch (e) { return "err " + e.message; } };
        out.before = look();
        try { await window.require("WAWebForwardMessageFlowLoadable").requireBundle(); out.loaded = true; } catch (e) { out.loadError = e.message; }
        out.after = look();
        try { out.src = String(window.require("WAWebChatForwardMessage").forwardMessages).slice(0, 1800); } catch {}
        const map = window.require("__debug").modulesMap;
        out.withForwardMessages = Object.keys(map).filter((n) => { try { const m = map[n]?.exports ?? null; return m && typeof m.forwardMessages === "function"; } catch { return false; } });
        out.chatForward = Object.keys(map).filter((n) => /ChatForward|ForwardMessage/i.test(n));
        return out;
      }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Disconnect the current phone and show a QR code for another one.
  app.post("/api/unlink", async (req, res) => {
    const clearData = !!req.body?.clearData;
    res.json({ ok: true });
    relink({ clearData }).catch((e) => console.error("[whatsapp] switch failed:", e.message));
  });
  app.post("/api/quit", (req, res) => {
    res.json({ ok: true });
    setTimeout(async () => { try { (await import("./index.js")).shutdown(); } catch { process.exit(0); } }, 300);
  });

  app.get("/", (req, res) => res.type("html").send(EN ? (PAGE_EN ??= englishPage(PAGE)) : PAGE));

  // Resolves once the port is open; rejects (e.g. EADDRINUSE: another copy already has it) before
  // anything else starts, so a second copy never goes on to open WhatsApp and Chrome.
  return new Promise((resolve, reject) => {
    httpServer = app.listen(config.port, config.bindHost, (err) => {
      if (err) { httpServer = null; return reject(err); }
      logListening();
      resolve(app);
    });
  });
}

let httpServer = null;
/** Stop taking requests (app quitting), so a restart can open the port at once. */
export function closeServer() {
  if (!httpServer) return;
  try { httpServer.close(); httpServer.closeAllConnections?.(); } catch {}
  httpServer = null;
}

function logListening() {
  {
    console.log(`[dashboard] on this Mac:  http://localhost:${config.port}`);
    if (config.bindHost === "127.0.0.1" || config.bindHost === "localhost") {
      console.log("[dashboard] BIND_HOST limits this to the Mac only - other devices cannot reach it");
      return;
    }
    const lan = lanAddresses();
    if (!lan.length) {
      console.log("[dashboard] no local network address found - is this Mac on Wi-Fi?");
    } else {
      for (const { name, address } of lan) console.log(`[dashboard] from your phone: http://${address}:${config.port}   (${name})`);
    }
    if (!authEnabled()) {
      console.log("[dashboard] WARNING: no DASHBOARD_PASSWORD set. Anyone on this Wi-Fi network can read your messages,");
      console.log("[dashboard]          including bank details and ID numbers. Set DASHBOARD_PASSWORD in .env.");
    }
  }
}

const MANIFEST = JSON.stringify({
  name: tr("פגישות ומעקבים", "Meetings & follow-ups"),
  short_name: tr("פגישות", "Meetings"),
  lang: tr("he", "en"),
  dir: tr("rtl", "ltr"),
  start_url: "/",
  scope: "/",
  display: "standalone",
  orientation: "portrait",
  background_color: "#eaedf3",
  theme_color: "#1b7a4a",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

let PAGE_EN = null;
const PAGE = /* html */ `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-180.png">
<link rel="icon" type="image/png" href="/icon-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="פגישות">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="theme-color" content="#eaedf3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#171a22" media="(prefers-color-scheme: dark)">
<title>פגישות ומעקבים</title>
<style>
  :root{--ink:#17181c;--muted:#5f6470;--line:rgba(255,255,255,.65);--accent:#1b7a4a;--accent2:#2fb673;--warn:#b4471d;--tent:#6b4d00;
    --glass:rgba(255,255,255,.52);--glass2:rgba(255,255,255,.34);--glass-strong:rgba(255,255,255,.72);
    --shadow:0 12px 32px rgba(25,35,70,.12),0 1px 0 rgba(255,255,255,.9) inset;--r:22px;--r2:16px}
  *{box-sizing:border-box}
  html{min-height:100%}
  body{margin:0;font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Helvetica,Arial,sans-serif;color:var(--ink);min-height:100vh;
    background:#eaedf3;background-image:
      radial-gradient(900px 600px at 85% -10%,rgba(120,190,255,.55),transparent 60%),
      radial-gradient(700px 500px at -10% 30%,rgba(120,240,200,.45),transparent 60%),
      radial-gradient(800px 600px at 60% 110%,rgba(200,170,255,.45),transparent 60%),
      radial-gradient(500px 400px at 30% 80%,rgba(255,210,150,.35),transparent 60%);
    background-attachment:fixed}
  html.native body{background:transparent}
  .glass{background:var(--glass);-webkit-backdrop-filter:blur(26px) saturate(170%);backdrop-filter:blur(26px) saturate(170%);border:1px solid var(--line);box-shadow:var(--shadow)}
  header{position:sticky;top:0;z-index:5;margin:14px 18px 0;padding:12px 18px;border-radius:var(--r);display:flex;gap:12px;align-items:center;flex-wrap:wrap;
    background:var(--glass);-webkit-backdrop-filter:blur(26px) saturate(170%);backdrop-filter:blur(26px) saturate(170%);border:1px solid var(--line);box-shadow:var(--shadow)}
  h1{font-size:19px;margin:0;font-weight:700;letter-spacing:-.01em}
  .pill{font-size:12.5px;padding:4px 11px;border-radius:99px;background:rgba(27,122,74,.14);color:var(--accent);font-weight:600;border:1px solid rgba(27,122,74,.18)}
  .pill.off{background:rgba(180,71,29,.12);color:var(--warn);border-color:rgba(180,71,29,.2)}.pill.warn{background:rgba(209,154,0,.14);color:#6b4d00;border-color:rgba(209,154,0,.25)}
  .grow{flex:1}.muted{color:var(--muted)}
  #hdracts{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  button{font:inherit;border:1px solid var(--line);background:var(--glass-strong);color:var(--ink);border-radius:99px;padding:7px 14px;cursor:pointer;
    -webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);box-shadow:0 2px 8px rgba(25,35,70,.08),0 1px 0 rgba(255,255,255,.9) inset;transition:transform .12s,background .15s}
  button:hover{background:rgba(255,255,255,.92)}button:active{transform:scale(.97)}
  button.primary{background:linear-gradient(135deg,var(--accent2),var(--accent));color:#fff;border-color:rgba(255,255,255,.35);box-shadow:0 6px 18px rgba(27,122,74,.28),0 1px 0 rgba(255,255,255,.35) inset}
  button.primary:hover{background:linear-gradient(135deg,#37c47e,#1f8a54)}
  main{max-width:900px;margin:0 auto;padding:18px 22px 60px}main.wide{max-width:1400px}
  .strip{margin:12px 18px 0;padding:11px 18px;border-radius:var(--r);display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;
    -webkit-backdrop-filter:blur(22px) saturate(170%);backdrop-filter:blur(22px) saturate(170%);border:1px solid var(--line);box-shadow:var(--shadow)}
  .strip .dot{width:12px;height:12px;border-radius:99px;flex:none;box-shadow:0 0 0 4px rgba(255,255,255,.55)}
  .strip.ok{background:rgba(120,240,180,.28)}.strip.ok .dot{background:var(--accent)}
  .strip.warn{background:rgba(255,215,110,.32)}.strip.warn .dot{background:#d19a00}.strip.bad{background:rgba(255,150,120,.32)}.strip.bad .dot{background:var(--warn)}
  .strip b{font-weight:650}.strip .d{display:none;font-size:13px;color:var(--muted);margin-inline-start:8px}.strip.open .d{display:inline}
  .qr{border-radius:var(--r);padding:22px;text-align:center;margin:12px 0 22px;background:var(--glass);-webkit-backdrop-filter:blur(26px);backdrop-filter:blur(26px);border:1px solid var(--line);box-shadow:var(--shadow)}
  .qr img{width:260px;height:260px;border-radius:14px;background:#fff;padding:8px}
  .vrow{display:flex;align-items:center;gap:10px;margin:0 0 14px}
  #tsearch{font:inherit;width:300px;margin-inline-start:auto;padding:9px 14px;border:1px solid var(--line);border-radius:99px;background:var(--glass-strong);color:var(--ink);outline:none;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}
  #tsearch:focus{border-color:rgba(27,122,74,.5);box-shadow:0 0 0 3px rgba(27,122,74,.15)}
  .accts{display:flex;gap:4px;padding:3px;border-radius:99px;background:var(--glass2);border:1px solid var(--line)}
  .accts button{border:0;background:transparent;box-shadow:none;padding:5px 13px;font-size:13px;white-space:nowrap}
  .accts button.on{background:var(--ink);color:#fff}
  .accts button .muted{font-size:11.5px}
  .views{display:flex;gap:6px;margin:0;padding:4px;border-radius:99px;width:max-content;background:var(--glass2);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);border:1px solid var(--line)}
  .views button{border:0;background:transparent;box-shadow:none;padding:6px 16px}.views button.on{background:var(--ink);color:#fff}
  nav{display:flex;gap:6px;margin:6px 0 16px;flex-wrap:wrap}nav button{padding:6px 12px}nav button.on{background:var(--ink);color:#fff;border-color:var(--ink)}
  .card{border-radius:var(--r2);padding:13px 15px;margin-bottom:10px;display:grid;grid-template-columns:34px 1fr auto;gap:10px;align-items:start;
    background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(160%);backdrop-filter:blur(24px) saturate(160%);border:1px solid var(--line);box-shadow:var(--shadow);transition:transform .15s}
  .card:hover{transform:translateY(-1px)}
  .card.done{opacity:.6}.ico{font-size:20px;line-height:1.2}.title{font-weight:650;cursor:pointer}.title:hover{text-decoration:underline}.when{font-weight:650;color:var(--accent)}.when.overdue{color:var(--warn)}.card.tent{border-style:dashed;opacity:.85}.card.tent .when{color:var(--muted)}.tentag{display:inline-block;font-size:12px;font-weight:650;color:var(--tent);background:rgba(209,154,0,.16);border-radius:999px;padding:1px 8px;margin-inline-start:6px}.day.tenthead{color:var(--tent)}
  .meta{font-size:13px;color:var(--muted);margin-top:2px}.quote{font-size:13px;color:var(--muted);margin-top:6px;border-right:2px solid rgba(0,0,0,.12);padding-right:8px;white-space:pre-wrap}
  .actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}.actions button{padding:4px 11px;font-size:13px}
  .empty{color:var(--muted);padding:30px;text-align:center}
  .day{font-size:12.5px;font-weight:700;letter-spacing:.02em;color:var(--muted);margin:18px 6px 8px}
  .add{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px}
  .add input,.add select,.clist input,#fwdq,.compose textarea{font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:14px;background:var(--glass-strong);color:var(--ink);outline:none;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}
  .add input:focus,.add select:focus,#fwdq:focus,.compose textarea:focus,.clist input:focus{border-color:rgba(27,122,74,.5);box-shadow:0 0 0 3px rgba(27,122,74,.15)}
  .add input.t{flex:1;min-width:200px}
  .stat{font-size:13px;color:var(--muted)}
  .alert{border-radius:var(--r2);padding:12px 16px;margin:0 0 16px;font-weight:600;background:rgba(255,150,120,.35);color:#7a2e10;border:1px solid rgba(255,255,255,.6);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px)}
  .alert.soft{background:rgba(255,215,110,.35);color:#6b4d00;font-weight:500}
  #chatsview{display:none}#chatsview.on{display:flex;gap:14px;align-items:stretch;height:calc(100vh - 230px);min-height:420px}
  .clist{width:340px;flex:none;border-radius:var(--r);display:flex;flex-direction:column;overflow:hidden;background:var(--glass);-webkit-backdrop-filter:blur(26px) saturate(160%);backdrop-filter:blur(26px) saturate(160%);border:1px solid var(--line);box-shadow:var(--shadow)}
  .clist input{margin:10px;border-radius:12px}
  .csrow{display:flex;align-items:center}.csrow input{flex:1;min-width:0;margin-inline-end:6px}.csrow .newchat{margin-inline-end:10px;white-space:nowrap;font-size:13px}
  .ci.nc b{color:var(--accent)}
  .cl{flex:1;overflow:auto}.ci{padding:10px 14px;border-bottom:1px solid rgba(255,255,255,.5);cursor:pointer;display:grid;grid-template-columns:1fr auto;gap:2px 8px;transition:background .12s}
  .ci:hover{background:rgba(255,255,255,.45)}.ci.on{background:rgba(27,122,74,.14)}.ci b{font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ci .t{font-size:11.5px;color:var(--muted)}
  .ci .p{grid-column:1/3;font-size:13px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ci .ph{grid-column:1/3;justify-self:start;font-size:12px;color:var(--muted);direction:ltr;unicode-bidi:isolate;letter-spacing:.01em}
  .ph .pn{display:table;font-size:12px;font-weight:400;color:var(--muted);direction:ltr;unicode-bidi:isolate;margin-top:1px}
  .ci .u{background:var(--accent);color:#fff;border-radius:99px;font-size:11px;padding:1px 7px;justify-self:end}
  .cempty{flex:1;display:flex;align-items:center;justify-content:center;color:var(--muted);border-radius:var(--r);background:var(--glass2);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px);border:1px solid var(--line)}
  /* numbers & links */
  #refsview{display:none}#refsview.on{display:block}
  .rtools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
  .rtools input{font:inherit;flex:1;min-width:220px;padding:9px 14px;border:1px solid var(--line);border-radius:14px;background:var(--glass-strong);color:var(--ink);outline:none;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}
  .rtools input:focus{border-color:rgba(27,122,74,.5);box-shadow:0 0 0 3px rgba(27,122,74,.15)}
  .rcard{border-radius:var(--r2);padding:12px 15px;margin-bottom:9px;display:grid;grid-template-columns:30px 1fr auto;gap:10px;align-items:start;
    background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(160%);backdrop-filter:blur(24px) saturate(160%);border:1px solid var(--line);box-shadow:var(--shadow)}
  .rcard.self{border-color:rgba(27,122,74,.45);box-shadow:var(--shadow),0 0 0 1px rgba(27,122,74,.25)}
  /* values are isolated from the Hebrew around them; dir="auto" keeps digits/URLs LTR and Hebrew values RTL */
  .rval{font-weight:650;font-size:15.5px;unicode-bidi:isolate;display:inline-block;max-width:100%;overflow-wrap:anywhere}
  a.rval{color:var(--accent);text-decoration:none}a.rval:hover{text-decoration:underline}
  .rtag{font-size:11.5px;padding:2px 9px;border-radius:99px;background:rgba(120,130,150,.16);color:var(--muted);font-weight:600;margin-inline-start:8px;vertical-align:2px;white-space:nowrap}
  .rtag.mine{background:rgba(27,122,74,.16);color:var(--accent)}
  .rctx{font-size:13px;color:var(--muted);margin-top:5px;overflow-wrap:anywhere}
  .rctx b{color:var(--ink);font-weight:650;unicode-bidi:isolate;display:inline-block}
  .rmeta{font-size:12.5px;color:var(--muted);margin-top:4px}
  .rmore{font-size:12.5px;color:var(--muted);background:none;border:0;box-shadow:none;padding:2px 0;cursor:pointer;text-decoration:underline}
  .ract{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}.ract button{padding:4px 10px;font-size:12.5px}
  #panel{position:fixed;top:14px;left:14px;bottom:14px;width:min(460px,calc(100vw - 28px));border-radius:var(--r);display:flex;flex-direction:column;overflow:hidden;transform:translateX(-110%);transition:transform .22s;z-index:20;
    background:var(--glass);-webkit-backdrop-filter:blur(30px) saturate(170%);backdrop-filter:blur(30px) saturate(170%);border:1px solid var(--line);box-shadow:0 20px 60px rgba(25,35,70,.22),0 1px 0 rgba(255,255,255,.9) inset}
  #panel.open{transform:none}
  body.chats #panel{position:static;transform:none;width:auto;flex:1;min-width:0;box-shadow:var(--shadow)}
  body.chats #panel .ph button{display:none}
  .ph{padding:12px 16px;border-bottom:1px solid rgba(255,255,255,.5);display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.25)}.ph b{flex:1;font-size:15px}
  .msgs{flex:1;overflow:auto;padding:14px 12px;display:flex;flex-direction:column;gap:6px;background:rgba(255,255,255,.12)}
  .b{max-width:82%;padding:8px 11px;border-radius:16px;font-size:14px;white-space:pre-wrap;word-break:break-word;align-self:flex-start;
    background:rgba(255,255,255,.78);border:1px solid rgba(255,255,255,.7);box-shadow:0 2px 8px rgba(25,35,70,.08);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
  .b.me{background:rgba(205,248,214,.82);align-self:flex-end}.b .t{display:block;font-size:11px;color:var(--muted);margin-top:3px;text-align:left}
  /* each line takes its direction from its own text, so English ends with its punctuation and Hebrew stays RTL.
     Not on text boxes: there WebKit leaves the cursor at the left edge while English is typed (setDir handles them) */
  .b .tx{unicode-bidi:plaintext;text-align:start}
  .b:has(.rx){margin-bottom:14px}.b .rx{position:absolute;bottom:-14px;inset-inline-start:10px;padding:1px 6px;border-radius:12px;font-size:13px;line-height:20px;background:var(--card,#fff);border:1px solid rgba(0,0,0,.12);box-shadow:0 1px 3px rgba(0,0,0,.15);white-space:nowrap}.b .rx small{font-size:11px;color:var(--muted);margin-inline-start:2px}
  .b.hl{outline:2px solid var(--accent)}
  .b{position:relative;padding-inline-end:28px}.b .mact{position:absolute;top:2px;inset-inline-end:4px;padding:0 7px;font-size:14px;line-height:18px;opacity:.45;background:rgba(255,255,255,.85)}.b:hover .mact,.b .mact:focus-visible{opacity:1}@media (hover:none){.b .mact{opacity:.85}}
  .b.sel{outline:2px solid var(--accent);background-image:linear-gradient(rgba(0,120,255,.12),rgba(0,120,255,.12))}.msgs.selmode .b{cursor:pointer}.msgs.selmode .b .mact{display:none}
  .selbar{display:flex;align-items:center;gap:8px;margin:8px 12px 0;padding:6px 10px;border-radius:10px;background:rgba(0,0,0,.05);font-size:13px}.selbar .nm{flex:1}.selbar[hidden]{display:none}
  .mmenu{position:fixed;z-index:50;display:flex;flex-direction:column;gap:2px;padding:6px;border-radius:14px;background:rgba(255,255,255,.95);box-shadow:var(--shadow);border:1px solid rgba(0,0,0,.08)}.mmenu button{text-align:start;border-radius:9px}
  .fwd{width:min(400px,calc(100% - 32px));max-height:min(560px,calc(100vh - 32px));padding:14px;border:0;border-radius:var(--r);background:rgba(255,255,255,.97);color:var(--ink);box-shadow:var(--shadow)}
  .fwd[open]{display:flex;flex-direction:column;gap:8px}.fwd:modal{overscroll-behavior:contain}
  .fwd::backdrop{background:rgba(0,0,0,.3);overflow:hidden;overscroll-behavior:contain}
  .fwd .what{font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;unicode-bidi:plaintext}
  .fwd .cl{flex:1;min-height:120px;overflow-x:hidden;border-radius:10px;border:1px solid var(--line)}.fwd .ci{grid-template-columns:auto 1fr;align-items:center}.fwd .ci input{margin:0}
  .fwd .row{display:flex;gap:8px;align-items:center}.fwd .row .n{flex:1;font-size:12.5px;color:var(--muted)}
  .b.del{border-color:rgba(180,71,29,.45)}.b .flag{display:block;font-size:11px;color:var(--warn);margin-top:3px}.b .flag.ed{color:var(--muted);cursor:help}
  .b .tk{cursor:pointer;letter-spacing:-3px;margin-inline-start:4px;font-weight:700}.b .tk.rd{color:#2a9df4}
  .compose{display:flex;gap:8px;padding:10px 12px;border-top:1px solid rgba(255,255,255,.5);background:rgba(255,255,255,.25)}.compose textarea{flex:1;resize:none;height:44px}
  .sent{font-size:12px;color:var(--accent);padding:0 14px 8px}
  /* spelling: words the Mac's speller doesn't know, with suggestions to click */
  .spell{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;padding:8px 12px 0;font-size:13px}.spell[hidden]{display:none}
  .spell .sw{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
  .spell .bad{font-weight:600;text-decoration:underline wavy #e5484d;text-underline-offset:3px}
  .spell button{padding:3px 10px;font-size:12.5px}.spell button.ok{color:var(--muted)}
  #nspell{padding:0 4px;margin:-8px 0 14px}
  .b .q{display:block;margin:0 0 4px;padding:4px 8px;border-inline-start:3px solid var(--accent);border-radius:8px;background:rgba(0,0,0,.05);font-size:12px;color:var(--muted);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;unicode-bidi:plaintext}.b .q b{display:block;color:var(--accent);font-weight:600}
  .b .q.st{display:flex;gap:8px;align-items:center;cursor:default;white-space:normal}.b .q.st img{width:40px;height:52px;object-fit:cover;border-radius:6px;flex:none}.b .q.st>span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
  .b .vc{display:flex;gap:10px;align-items:center;margin:2px 0 4px;padding:8px 10px;border-radius:10px;background:rgba(0,0,0,.05)}.b .vc .av{font-size:22px;width:36px;height:36px;display:grid;place-items:center;border-radius:50%;background:rgba(0,0,0,.08);flex:none}.b .vc .nm{flex:1;min-width:0;display:flex;flex-direction:column;font-size:13px}.b .vc .nm span{color:var(--muted);text-align:end}.b .vc button{flex:none;font-size:12px}
  .replybar{display:flex;align-items:center;gap:10px;margin:8px 12px 0;padding:6px 10px;border-inline-start:3px solid var(--accent);border-radius:10px;background:rgba(0,0,0,.05);font-size:13px}.replybar .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.replybar .x{cursor:pointer}.replybar[hidden]{display:none}
  .attach{display:flex;align-items:center;gap:10px;padding:8px 12px 0;font-size:13px}.attach img{max-height:120px;max-width:180px;border-radius:10px;border:1px solid rgba(0,0,0,.08);background:#fff}
  .attach .big{font-size:34px;width:56px;height:56px;display:flex;align-items:center;justify-content:center;border-radius:10px;background:rgba(255,255,255,.7)}
  .attach .nm{display:flex;flex-direction:column;gap:2px}
  .attach .x{cursor:pointer;color:var(--muted)}.attach .x:hover{color:var(--warn)}
  .compose .clip{padding:0 12px;font-size:18px;line-height:1}
  .compose .clip.rec{background:#e5484d;color:#fff;border-color:#e5484d}
  .attach .recdot{width:12px;height:12px;border-radius:50%;background:#e5484d;animation:recblink 1s infinite}@keyframes recblink{50%{opacity:.25}}
  .attach audio{height:36px;max-width:260px}
  #panel.drop .msgs{outline:3px dashed var(--accent);outline-offset:-8px}
  .mimg{max-width:260px;max-height:280px;border-radius:12px;display:block;cursor:zoom-in;margin-bottom:4px}
  .maud{width:260px;display:block;margin-bottom:4px}.mvid{max-width:260px;border-radius:12px;display:block;margin-bottom:4px}
  .mfile{display:inline-flex;gap:6px;align-items:center;font-size:13px;margin-bottom:4px}
  .mdoc{display:block;max-width:220px;max-height:260px;border-radius:10px;border:1px solid rgba(0,0,0,.08);cursor:pointer;margin-bottom:6px;background:#fff}.mnote{font-size:12px;color:var(--muted);display:block;margin-bottom:4px}
  .mph{position:relative;width:220px;height:150px;border-radius:12px;overflow:hidden;background:rgba(120,130,150,.25);display:flex;align-items:center;justify-content:center;margin-bottom:4px}
  .mph img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:blur(8px);transform:scale(1.1)}
  .mph.small{width:220px;height:54px}
  .mph .dl{position:relative;z-index:1;background:rgba(255,255,255,.85);border:1px solid var(--line);border-radius:99px;padding:6px 12px;font-size:13px;cursor:pointer;display:inline-flex;gap:6px;align-items:center;box-shadow:0 2px 8px rgba(0,0,0,.15);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
  .mph .dl:hover{background:#fff}.mph .lbl{position:absolute;bottom:4px;inset-inline:8px;font-size:11px;color:#333;background:rgba(255,255,255,.7);border-radius:8px;padding:1px 6px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  @media (prefers-color-scheme: dark){
    :root{--ink:#f1f2f6;--muted:#a7acb8;--line:rgba(255,255,255,.14);--glass:rgba(30,34,44,.55);--glass2:rgba(30,34,44,.4);--glass-strong:rgba(50,55,68,.7);--accent:#3ed48c;--accent2:#1b7a4a;--warn:#ff9a7a;--tent:#f2c94c;--shadow:0 12px 32px rgba(0,0,0,.35),0 1px 0 rgba(255,255,255,.08) inset}
    body{background:#171a22;background-image:radial-gradient(900px 600px at 85% -10%,rgba(60,120,220,.45),transparent 60%),radial-gradient(700px 500px at -10% 30%,rgba(40,170,130,.35),transparent 60%),radial-gradient(800px 600px at 60% 110%,rgba(140,90,220,.35),transparent 60%)}
    .pill{background:rgba(62,212,140,.16)}.views button.on,.accts button.on,nav button.on{background:#fff;color:#111;border-color:#fff}
    .b{background:rgba(60,66,80,.8);border-color:rgba(255,255,255,.1)}.b.me{background:rgba(35,110,70,.7)}.b .q,.b .vc,.replybar{background:rgba(255,255,255,.08)}.mmenu,.fwd{background:rgba(40,44,56,.96);border-color:rgba(255,255,255,.12)}.b .mact{background:rgba(40,44,56,.85)}.b .rx{background:rgb(50,55,68);border-color:rgba(255,255,255,.15)}.mph .lbl,.mph .dl{color:#111}
    .strip.ok{background:rgba(40,170,110,.25)}.strip.warn{background:rgba(200,150,30,.25)}.strip.bad{background:rgba(200,80,50,.3)}
    .alert{background:rgba(200,80,50,.3);color:#ffd9cc}.alert.soft{background:rgba(200,150,30,.28);color:#ffe9b0}.qr img{background:#fff}
  }

  /* ---- phone layout. The dashboard was built for a desktop window; below ~640px the
         header button row, the side-by-side chat view and the three-column cards all
         overflow a 390px screen. These rules re-flow them without changing the design. ---- */
  @media (max-width:640px){
    /* iOS reports the notch/home-bar insets; keep content clear of them in standalone mode */
    header{margin:8px 8px 0;padding:9px 11px;gap:8px;row-gap:7px;
      padding-top:max(9px,env(safe-area-inset-top))}
    h1{font-size:16.5px}
    header .grow{display:none}
    /* five buttons wrap into a five-row wall on a phone and the sticky header eats the
       screen; one horizontally-scrolling row keeps them all reachable in ~44px */
    #hdracts{width:100%;flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;
      scrollbar-width:none;padding-bottom:2px}
    #hdracts::-webkit-scrollbar{display:none}
    #hdracts button{flex:none;white-space:nowrap;min-height:40px;padding:8px 14px}

    .strip{margin:8px 8px 0;padding:10px 12px;font-size:13.5px}
    .strip .stat{display:none}
    .strip .d{margin-inline-start:0}
    .strip.open{flex-wrap:wrap}.strip.open .d{display:block;width:100%}

    main,main.wide{padding:12px 10px calc(48px + env(safe-area-inset-bottom));max-width:100%}

    .vrow{flex-wrap:wrap}#tsearch{width:100%;font-size:16px;min-height:44px}
    .views{width:100%;justify-content:stretch}
    .views button{flex:1;padding:9px 4px;font-size:13.5px;min-height:40px;text-align:center}
    nav button{min-height:38px;padding:7px 13px}

    /* 16px is the threshold below which iOS Safari zooms the page in on focus */
    .add input,.add select,.clist input,#fwdq,.rtools input,.compose textarea{font-size:16px;min-height:44px}
    .add{gap:8px}
    .add select{flex:none;min-width:110px}
    .add input.t{flex:1 1 100%;min-width:0}
    .add input#nwhen{flex:1}
    .add button{min-height:44px;flex:none}
    .rtools{gap:8px}.rtools input{flex:1 1 100%;min-width:0}.rtools button{min-height:44px}

    /* the auto-width third column squeezed the title to a few characters; give the
       buttons their own full-width row instead */
    .card,.rcard{grid-template-columns:28px minmax(0,1fr);padding:12px 13px}
    .card .actions,.rcard .ract{grid-column:1/-1;justify-content:flex-start;margin-top:9px}
    .card .when{display:block}
    .actions button,.ract button{padding:8px 14px;font-size:14px;min-height:40px}
    .rmore{min-height:34px}
    .rval{font-size:16px}
    .rtag{margin-inline-start:6px}

    .qr{padding:14px;margin:10px 0 18px}
    .qr img{width:min(260px,100%);height:auto}

    /* 340px of chat list plus a conversation pane cannot share a 390px screen; stack them */
    #chatsview.on{flex-direction:column;height:auto;min-height:0;gap:10px}
    .clist{width:auto;max-height:42vh}
    .clist input{margin:8px}
    .ci{padding:12px 14px}
    .cempty{min-height:130px;padding:24px;text-align:center}
    body.chats #panel{min-height:58vh}

    /* full-screen conversation overlay outside the stacked chats view */
    body:not(.chats) #panel{top:0;left:0;right:0;bottom:0;width:auto;border-radius:0;border:0;
      padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}
    .ph{padding:12px 14px}.ph b{font-size:15px}
    .ph button{min-height:40px}
    .msgs{padding:12px 10px}
    .b{max-width:88%}
    .compose textarea{height:46px}
    .compose .clip{min-height:46px;padding:0 14px}
    .compose button{min-height:46px}
    .spell button{min-height:34px}

    /* media was pinned to desktop pixel widths and overflowed the bubble */
    .mimg,.mvid,.mdoc{max-width:100%}
    .maud{width:100%;max-width:100%}
    .mph,.mph.small{width:100%;max-width:100%}
    .attach img{max-width:46%}
    .attach audio{max-width:100%;flex:1;min-width:0}
  }

  /* iOS Safari's 100vh includes the toolbars, so a 100vh pane is taller than the screen */
  @supports (height:100dvh){
    @media (max-width:640px){
      body:not(.chats) #panel{height:100dvh}
      .clist{max-height:42dvh}
      body.chats #panel{min-height:58dvh}
    }
  }
  /* box-shadow focus rings disappear in Forced Colors / High Contrast mode: fall back to a real outline there */
  @media (forced-colors: active){ input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid CanvasText;outline-offset:2px} }
  [role="button"]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
#panel.stview .compose,#panel.stview #replybar{display:none!important}
#panel.stview .ph .pc,body.chats #panel.stview .ph button.pc{display:none}
#callbar{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:14px;flex-wrap:wrap;justify-content:center;max-width:calc(100vw - 32px);padding:10px 16px;border-radius:22px;background:rgba(20,120,70,.92);color:#fff;box-shadow:0 8px 30px rgba(0,0,0,.25);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}
#cbvideo{position:fixed;top:74px;left:50%;transform:translateX(-50%);z-index:59;width:min(640px,calc(100vw - 32px));border-radius:18px;overflow:hidden;background:#000;box-shadow:0 10px 40px rgba(0,0,0,.35)}#cbvideo[hidden]{display:none}#cbvideo img{display:block;width:100%;height:auto;min-height:120px}
#cbvideo.two{display:grid;grid-template-columns:repeat(var(--n,2),1fr);align-items:center;gap:2px;width:min(1100px,calc(100vw - 32px))}#cbvideo.two figure{height:100%;display:grid;place-items:center}#cbvideo.two img{min-height:0;max-height:62vh;object-fit:contain}#cbvideo figure{margin:0;position:relative;background:#000}#cbvideo figure[hidden]{display:none}#cbvideo figcaption{position:absolute;inset:auto 8px 8px auto;padding:4px 10px;border-radius:999px;background:rgba(0,0,0,.6);color:#fff;font-size:12.5px}
.shp{width:min(760px,calc(100% - 32px))}.shp .shg{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;max-height:min(460px,calc(100vh - 180px));overflow:auto;padding:2px}.shp .shi{display:flex;flex-direction:column;gap:4px;align-items:stretch;text-align:start;padding:8px;border:1px solid var(--line);border-radius:12px;background:transparent;color:inherit;font:inherit;cursor:pointer}.shp .shi:hover,.shp .shi:focus-visible{border-color:#16a34a;background:rgba(22,163,74,.08)}.shp .shi img,.shp .shi .ph{width:100%;aspect-ratio:16/10;object-fit:contain;background:#111;border-radius:8px;display:grid;place-items:center;font-size:30px}.shp .shi b{font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.shp .shi span{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;unicode-bidi:plaintext}
#callbar[hidden]{display:none}#callbar.ring{background:rgba(30,90,200,.94)}
#callbar .cb-who{display:flex;flex-direction:column;line-height:1.3}#callbar .cb-who b{font-size:15px}#callbar .cb-who span{font-size:13px;opacity:.9;font-variant-numeric:tabular-nums}
#callbar .cb-btns{display:flex;gap:8px;flex-wrap:wrap}#callbar button{border:0;border-radius:999px;padding:8px 14px;min-height:38px;font:inherit;font-size:14px;cursor:pointer;background:rgba(255,255,255,.2);color:#fff}
#callbar button:hover{background:rgba(255,255,255,.32)}#callbar button.on{background:#fff;color:#14532d}#callbar button.end{background:#dc2626}#callbar button.end:hover{background:#b91c1c}#callbar button.ok{background:#16a34a}
body.chats #panel .ph button.pst,.ph .pst{display:inline-block;white-space:nowrap}.ph .pst[hidden],body.chats #panel .ph button.pst[hidden]{display:none}.ph .pst{font-weight:400}.ph .pst.new{font-weight:800}.b.unseen .tx,.b.unseen .t{font-weight:800}
</style></head><body>
<header><h1>פגישות ומעקבים</h1><div id="accts" class="accts" role="group" aria-label="החלפה בין טלפונים" hidden></div><span id="status" class="pill">…</span><span id="bf" class="stat"></span><span class="grow"></span>
<div id="hdracts"><button id="checkbtn" onclick="checkNow()">לבדוק הודעות חדשות עכשיו</button><button onclick="openDigest()">סדר היום</button><button onclick="checkUpdates()" title="לבדוק אם יש גרסה חדשה ב-GitHub ולהתקין אותה">בדיקת עדכונים</button><button id="switchbtn" onclick="switchPhone()">החלפת טלפון</button><button onclick="quitApp()" title="לעצור את התוכנה">יציאה</button></div></header>
<div id="strip" class="strip" onclick="this.classList.toggle('open')"><span class="dot"></span><b id="stext">בודק…</b><span class="d" id="sdetails"></span><span class="grow"></span><span class="stat">לחיצה לפרטים</span></div>
<main id="main">
<div class="vrow"><div class="views"><button id="v-tasks" class="on" onclick="setView('tasks')">משימות</button><button id="v-refs" onclick="setView('refs')">מספרים וקישורים</button><button id="v-chats" onclick="setView('chats')">צ'אטים</button><button id="v-groups" onclick="setView('groups')">קבוצות</button></div><input id="tsearch" type="search" aria-label="חיפוש משימה" enterkeyhint="search" spellcheck="false" autocorrect="off" placeholder="חיפוש משימה, שם, צ'אט או מילה מההודעה…" oninput="render()"></div>
<div id="alerts"></div>
<div id="qr" class="qr" style="display:none"><div style="margin-bottom:10px">בטלפון שרוצים לעקוב אחריו: <b>וואטסאפ ← הגדרות ← מכשירים מקושרים ← קישור מכשיר</b>, ואז לסרוק:</div><img id="qrimg" alt="קוד QR"></div>
<form class="add" onsubmit="return addItem(event)"><select id="ntype" aria-label="סוג"><option value="follow_up">מעקב</option><option value="meeting">פגישה</option><option value="call">שיחה</option></select>
<input class="t" id="ntitle" aria-label="משימה חדשה" spellcheck="true" placeholder="להוסיף משהו בעצמך, למשל: להתקשר לבנק בקשר לכרטיס"><input id="nwhen" type="datetime-local" aria-label="מתי"><button class="primary">הוספה</button></form>
<div class="spell" id="nspell" hidden></div>
<div id="tasksview">
<nav id="tabs"></nav>
<div id="list"></div>
</div>
<div id="refsview">
<div class="rtools"><input id="rsearch" type="search" aria-label="חיפוש מספרים וקישורים" enterkeyhint="search" spellcheck="false" autocorrect="off" placeholder="חיפוש מספר, קישור, שם או מילה מההודעה…" oninput="renderRefs()"><button onclick="copyAllRefs()">העתקת הכל</button></div>
<nav id="rtabs"></nav>
<div id="rlist"></div>
</div>
<div id="chatsview"><div class="clist"><div class="csrow"><input id="csearch" type="search" aria-label="חיפוש צ'אט" spellcheck="false" autocorrect="off" placeholder="חיפוש צ'אט או מספר טלפון…" oninput="renderChats()"><button class="newchat" title="צ'אט חדש לפי מספר טלפון" onclick="newChatPrompt()">＋ מספר</button></div><div class="cl" id="clist"></div></div><div id="cslot" class="cempty">בוחרים צ'אט מהרשימה</div></div>
</main>
<div id="callbar" hidden role="status" aria-live="polite"><span class="cb-who"><b id="cb-name"></b><span id="cb-state"></span></span><span class="cb-btns" id="cb-btns"></span></div><div id="cbvideo" hidden><figure id="cbpeer" hidden><img id="cbimg" alt="הווידאו של השיחה"></figure><figure id="cbself" hidden><img id="cbmimg" alt="אני"><figcaption>🙂 אני</figcaption></figure><figure id="cbshare" hidden><img id="cbsimg" alt="מה שרואים אצל הצד השני"><figcaption>👁 מה שרואים אצל הצד השני</figcaption></figure></div><dialog class="fwd shp" id="shp" closedby="any" aria-labelledby="shpTitle"><b id="shpTitle">🖥 מה לשתף?</b><div class="what">כל המסך, או חלון אחד בלבד. החלון של התוכנה עצמה לא נכלל בשיתוף.</div><div class="shg" id="shpg"></div><div class="row"><span class="n"></span><button onclick="document.getElementById('shp').close()">ביטול</button></div></dialog>
<div id="panel"><div class="ph"><b id="pname"><span id="pname-t"></span><span class="pn" id="pphone"></span></b><span id="pstatus" class="stat"></span><button class="pst pc" onclick="callStart(false)" title="שיחה קולית" aria-label="שיחה קולית">📞</button><button class="pst pc" onclick="callStart(true)" title="שיחת וידאו" aria-label="שיחת וידאו">🎥</button><button id="pst" class="pst" hidden onclick="toggleStatuses()">📢 סטטוסים</button><button onclick="closeChat()">סגירה</button></div>
<div class="msgs" id="pmsgs"></div><div class="sent" id="psent" role="status"></div>
<div class="selbar" id="pselbar" hidden><span class="nm" id="pseln"></span><button class="primary" onclick="fwdSelected()">↪️ העברה</button><button onclick="endSelect()">ביטול</button></div><div class="replybar" id="preply" hidden></div><div class="attach" id="pattach" hidden></div>
<div class="spell" id="pspell" hidden></div>
<div class="compose"><button class="clip" title="לצרף תמונה או קובץ" aria-label="לצרף תמונה או קובץ" onclick="document.getElementById('pfile').click()">📎</button><input type="file" id="pfile" hidden onchange="pickFile(this.files[0]); this.value=''"><button class="clip" title="לצרף תיקייה (נשלחת כקובץ zip)" aria-label="לצרף תיקייה" onclick="document.getElementById('pdir').click()">📁</button><input type="file" id="pdir" hidden webkitdirectory onchange="pickDir(this.files); this.value=''"><button class="clip" id="pmic" title="להקליט הודעה קולית" aria-label="להקליט הודעה קולית" onclick="toggleRec()">🎤</button><textarea id="ptext" aria-label="הודעה" enterkeyhint="send" spellcheck="true" placeholder="לכתוב הודעה… (Enter לשליחה, Shift+Enter לשורה חדשה)"></textarea><button class="primary" onclick="sendMsg()">שליחה</button></div></div>
<dialog class="fwd" id="fwd" closedby="any" aria-labelledby="fwdTitle"><b id="fwdTitle">↪️ העברה ל…</b><div class="what" id="fwdwhat"></div><input id="fwdq" type="search" aria-label="חיפוש צ'אט או קבוצה" spellcheck="false" autocorrect="off" placeholder="חיפוש צ'אט או קבוצה…" oninput="renderFwd()"><div class="cl" id="fwdlist"></div><div class="row"><span class="n" id="fwdn">אפשר לבחור עד 5 צ'אטים</span><button onclick="closeFwd()">ביטול</button><button class="primary" id="fwdgo" onclick="doFwd()" disabled>העברה</button></div></dialog>
<script>
const ICON={meeting:'📅',call:'📞',follow_up:'✅'};
const L='he-IL';
let rec=null; // voice recording in progress: {mr, stream, chunks, start, timer, cancelled}
let S=null, tab=localStorage.getItem('tab')||'upcoming';
const key=it=>(it.when_iso||'').slice(0,10);
function fmtWhen(it){ if(!it.when_iso) return it.when_text||'בלי תאריך עדיין'; const [d,t]=it.when_iso.split('T'); const day=new Date(d+'T12:00:00').toLocaleDateString(L,{weekday:'short',day:'numeric',month:'short'}); return t&&!it.all_day?day+' · '+t:day; }
function dayLabel(d,today){ if(!d) return 'בלי תאריך'; if(d===today) return 'היום'; const t=new Date(today+'T12:00:00'), x=new Date(d+'T12:00:00'); const diff=Math.round((x-t)/864e5); if(diff===1) return 'מחר'; if(diff===-1) return 'אתמול'; return x.toLocaleDateString(L,{weekday:'long',day:'numeric',month:'long'}); }
function groups(items){ const today=S.today, open=items.filter(i=>i.status==='open'); return {
  today: open.filter(i=>key(i)===today),
  upcoming: open.filter(i=>key(i)>=today),
  overdue: open.filter(i=>key(i)&&key(i)<today),
  followups: open.filter(i=>i.type==='follow_up'),
  undated: open.filter(i=>!key(i)),
  all: open,
  done: items.filter(i=>i.status!=='open'),
};}
const STATUS_HE={done:'בוצע',cancelled:'בוטל'};
function matchItem(it,q){ if(!q) return true; const qd=q.replace(/\\D/g,'').replace(/^0/,'');
  const txt=[it.title,it.who,it.chat_name,it.location,it.notes,it.source_quote,fmtWhen(it)].filter(Boolean).join(' ').toLowerCase();
  if(q.split(/\\s+/).every(w=>txt.includes(w))) return true;
  return qd.length>=4&&[it.who,it.chat_name,it.title,it.notes,it.source_quote].some(x=>(x||'').replace(/\\D/g,'').includes(qd)); }
function render(){
  const q=(document.getElementById('tsearch').value||'').trim().toLowerCase();
  const g=groups(S.items.filter(it=>matchItem(it,q)));
  const tabs=[['today','היום',g.today.length],['upcoming','קרוב',g.upcoming.length],['overdue','באיחור',g.overdue.length],['followups','מעקבים',g.followups.length],['undated','בלי תאריך',g.undated.length],['all','כל הפתוחים',g.all.length],['done','בוצע / בוטל',g.done.length]];
  document.getElementById('tabs').innerHTML=tabs.map(([k,l,n])=>'<button class="'+(tab===k?'on':'')+'" onclick="setTab(\\''+k+'\\')">'+l+' <span class="muted">'+n+'</span></button>').join('');
  const items=g[tab]; const list=document.getElementById('list');
  if(!items.length){ list.innerHTML='<div class="empty">'+(q?'לא נמצא כלום שמתאים לחיפוש בלשונית הזו. המספרים ליד כל לשונית מראים איפה יש תוצאות.':'אין כאן כלום.')+'</div>'; return; }
  let html='', last=null;
  // Unconfirmed meetings/calls are not part of the agenda: they come after the rest, under their own heading.
  const tent=it=>it.status==='open'&&it.tentative;
  const ordered=tab==='done'?items:[...items.filter(it=>!tent(it)),...items.filter(tent)];
  let inTent=false;
  for(const it of ordered){ const d=key(it);
    if(tab!=='done'&&tent(it)&&!inTent){ inTent=true; last=null; html+='<div class="day tenthead">⏳ ממתין לאישור – לא בסדר היום</div>'; }
    if(tab!=='done'&&d!==last){ html+='<div class="day">'+dayLabel(d,S.today)+'</div>'; last=d; }
    const over=it.status==='open'&&d&&d<S.today;
    html+='<div class="card '+(it.status!=='open'?'done':'')+(tent(it)?' tent':'')+'"><div class="ico">'+ICON[it.type]+'</div><div>'
      +'<div><span class="when '+(over?'overdue':'')+'">'+esc(fmtWhen(it))+'</span> &nbsp;<span class="title" title="לפתוח את הצ\\'אט" onclick="openChat('+it.id+')">'+esc(it.title)+'</span>'+(tent(it)?'<span class="tentag">ממתין לאישור</span>':'')+'</div>'
      +'<div class="meta">'+[it.who, it.chat_name&&it.chat_name!==it.who?'צ\\'אט: '+it.chat_name:null, it.location, STATUS_HE[it.status]||null, it.confidence==='medium'?'ביטחון בינוני':it.confidence==='low'&&!tent(it)?'ביטחון נמוך':null, it.in_calendar?'📅 ביומן':null].filter(Boolean).map(esc).join(' · ')+'</div>'
      +(otherZone(it)?'<div class="meta">🕓 '+esc(it.when_text)+'</div>':'')
      +(it.notes?'<div class="meta">'+esc(it.notes)+'</div>':'')
      +(it.source_quote?'<div class="quote">„'+esc(it.source_quote)+'”</div>':'')
      +'</div><div class="actions">'
      +(it.status==='open'?(tent(it)?'<button onclick="confirmItem('+it.id+')" title="הצד השני אישר – להכניס לסדר היום וליומן">אושר</button>':'')+'<button onclick="setStatus('+it.id+',\\'done\\')">בוצע</button><button onclick="setStatus('+it.id+',\\'cancelled\\')">ביטול</button><button onclick="editWhen('+it.id+')">תאריך</button>':'<button onclick="setStatus('+it.id+',\\'open\\')">לפתוח מחדש</button>')
      +'</div></div>'; }
  list.innerHTML=html;
}
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function setTab(t){tab=t;localStorage.setItem('tab',t);render()}
let serverStart=null;
async function load(){ try{ S=await (await fetch('/api/state')).json(); }catch{ return; }
  if(serverStart===null) serverStart=S.startedAt; else if(S.startedAt&&S.startedAt!==serverStart){ const busy=pending||rec||(document.getElementById('ptext').value.trim())||[...document.querySelectorAll('audio,video')].some(el=>!el.paused&&!el.ended); if(!busy){ location.reload(); return; } }
  const st=document.getElementById('status'); const map={starting:'מתחיל…',qr:'ממתין לסריקת QR',authenticating:'מתחבר…',ready:'מחובר'+(S.me?': '+S.me:''),disconnected:'מנותק',switching:'מנתק את הטלפון…'};
  document.getElementById('switchbtn').textContent=S.status==='qr'?'ביטול / לנסות שוב':'החלפת טלפון';
  st.textContent=map[S.status]||S.status; st.className='pill '+(S.status==='ready'?'':'off');
  if(S.summary){ const sp=document.getElementById('strip'); sp.className='strip '+S.summary.level+(sp.classList.contains('open')?' open':''); document.getElementById('stext').textContent=S.summary.text; document.getElementById('sdetails').textContent=S.summary.details.join(' · '); }
  document.getElementById('bf').textContent=S.backfill?('קורא צ\\'אטים '+S.backfill.done+'/'+S.backfill.total+(S.backfill.chat?' – '+S.backfill.chat:'')):(S.stats.pending?S.stats.pending+' הודעות ממתינות לקריאה':'');
  document.getElementById('qr').style.display=S.qr?'block':'none'; if(S.qr) document.getElementById('qrimg').src=S.qr;
  const al=[]; const h=S.health||{};
  if(h.whatsapp) al.push('<div class="alert">⚠️ '+esc(h.whatsapp)+'</div>');
  if(S.status==='disconnected') al.push('<div class="alert">⚠️ החיבור לוואטסאפ נותק'+(S.lastError?' ('+esc(S.lastError)+')':'')+'. התוכנה מנסה להתחבר מחדש; אם זה לא עוזר, לוחצים "החלפת טלפון" וסורקים שוב.</div>');
  if(h.gemini) al.push('<div class="alert soft">ℹ️ '+esc(h.gemini)+'</div>');
  document.getElementById('alerts').innerHTML=al.join('');
  render(); }
async function run(url,body){ await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})}); load(); }
// The time was converted from the other person's time zone: their wording names a different hour.
function otherZone(it){ const t=(it.when_iso||'').split('T')[1]; const m=(it.when_text||'').match(/(\\d{1,2})[:.](\\d{2})/); return !!(t&&m&&!it.all_day&&(m[1].padStart(2,'0')+':'+m[2])!==t.slice(0,5)); }
function setStatus(id,status){ run('/api/items/'+id+'/status',{status}); }
function confirmItem(id){ run('/api/items/'+id+'/confirm'); }
let checking=false;
async function checkNow(){ if(checking) return; const b=document.getElementById('checkbtn'); checking=true; b.disabled=true; b.textContent='בודק…';
  try{ await fetch('/api/process',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}); }catch{}
  const t0=Date.now(); const tick=setInterval(async()=>{ await load(); const busy=S&&(S.backfill||S.stats.pending>0); b.textContent=busy?('בודק… '+(S.backfill?S.backfill.done+'/'+S.backfill.total:S.stats.pending+' ממתינות')):'הבדיקה הושלמה ✓'; if(!busy||Date.now()-t0>600000){ clearInterval(tick); setTimeout(()=>{b.textContent='לבדוק הודעות חדשות עכשיו'; b.disabled=false; checking=false;},2500); } },3000); }
function editWhen(id){ const it=S.items.find(i=>i.id===id); const v=prompt('תאריך ושעה (YYYY-MM-DD או YYYY-MM-DD HH:MM):',(it.when_iso||'').replace('T',' ')); if(v==null) return; run('/api/items/'+id,{when_iso:v.trim().replace(' ','T')||null}); }
function addItem(e){ e.preventDefault(); const title=document.getElementById('ntitle').value.trim(); if(!title) return false; run('/api/items',{type:document.getElementById('ntype').value,title,when_iso:document.getElementById('nwhen').value||null}); resetBox(document.getElementById('ntitle')); document.getElementById('nwhen').value=''; return false; }
async function switchPhone(){
  if(S.status==='ready'&&!confirm('לנתק את '+(S.me||'הטלפון הזה')+' מהמעקב?\\n\\nהמכשיר המקושר יוסר מהטלפון ויופיע כאן קוד QR חדש.')) return;
  const clearData=confirm('למחוק גם את הפגישות, המעקבים וההודעות שהגיעו מהטלפון הנוכחי?\\n\\nאישור = למחוק (התחלה נקייה לטלפון החדש)\\nביטול = לשמור אותם');
  await run('/api/unlink',{clearData}); setTab('upcoming'); }
async function checkUpdates(){ const b=event&&event.target; if(b) b.disabled=true; let u; try{ u=await (await fetch('/api/update/check',{method:'POST'})).json(); }catch{ u={lastResult:'error',lastError:'אין תשובה'}; } if(b) b.disabled=false;
  const msg={ 'up-to-date':'התוכנה מעודכנת (גרסה '+(u.current||'')+')', 'updated':'נמצאה גרסה חדשה - מותקנת עכשיו, התוכנה תופעל מחדש בעוד רגע', 'local-changes':'יש גרסה חדשה ב-GitHub, אבל במחשב הזה יש שינויים שלא נשמרו שם, אז לא עדכנתי', 'postponed':'יש גרסה חדשה; תותקן כשהתוכנה תסיים את מה שהיא עושה', 'available':'יש גרסה חדשה', 'error':'הבדיקה נכשלה: '+(u.lastError||'') }[u.lastResult]||'לא ידוע'; alert(msg); }
async function quitApp(){ if(!confirm('לעצור את התוכנה? היא תפסיק לקרוא הודעות עד שתפתחו אותה שוב.')) return; await fetch('/api/quit',{method:'POST'}); document.getElementById('status').textContent='נעצר'; document.getElementById('status').className='pill off'; }
async function openDigest(){ const t=await (await fetch('/api/digest')).text(); alert(t.replace(/\\*/g,'')); }
let cur=null, ptimer=null, view=localStorage.getItem('view')||'tasks', chats=[], ctimer=null;
// "groups" is the same chat screen as "chats", listing only WhatsApp groups.
const isChatView=v=>v==='chats'||v==='groups';
function setView(v){ const prev=view; view=v; localStorage.setItem('view',v); const cv=isChatView(v); document.body.classList.toggle('chats',cv);
  if(cv&&isChatView(prev)&&prev!==v&&cur){ closeChat(); }
  document.getElementById('csearch').placeholder=v==='groups'?'חיפוש קבוצה…':'חיפוש צ\\'אט או מספר טלפון…'; document.querySelector('#chatsview .newchat').style.display=v==='groups'?'none':'';
  for(const k of ['tasks','refs','chats','groups']) document.getElementById('v-'+k).classList.toggle('on',v===k);
  document.getElementById('tasksview').style.display=v==='tasks'?'':'none'; document.querySelector('.add').style.display=v==='tasks'?'':'none'; document.getElementById('tsearch').style.display=v==='tasks'?'':'none';
  document.getElementById('refsview').classList.toggle('on',v==='refs'); if(v==='refs') loadRefs();
  document.getElementById('chatsview').classList.toggle('on',cv); document.getElementById('main').classList.toggle('wide',cv);
  const panel=document.getElementById('panel');
  if(cv){ renderChats(); if(cur){ const slot=document.getElementById('cslot'); if(slot) slot.replaceWith(panel); panel.classList.add('open'); } else panel.classList.remove('open'); loadChats(); clearInterval(ctimer); ctimer=setInterval(loadChats,5000); }
  else { clearInterval(ctimer); if(panel.parentElement!==document.body){ const slot=document.createElement('div'); slot.id='cslot'; slot.className='cempty'; slot.textContent='בוחרים צ\\'אט מהרשימה'; panel.replaceWith(slot); document.body.appendChild(panel); } closeChat(); } }
async function loadChats(){ try{ chats=await (await fetch('/api/chats')).json(); }catch{ return; } if(cur&&cur.name===cur.chatId){ const c=chats.find(x=>x.id===cur.chatId); if(c){ cur.name=c.name; document.getElementById('pname-t').textContent=c.name; } } renderChats(); }
function renderChats(){ const q=(document.getElementById('csearch').value||'').trim().toLowerCase(); const qd=q.replace(/\\D/g,'').replace(/^0/,''); const list=chats.filter(c=>!!c.isGroup===(view==='groups')).filter(c=>!q||(c.name||'').toLowerCase().includes(q)||(c.last_body||'').toLowerCase().includes(q)||(qd.length>=4&&(c.phone||'').replace(/\\D/g,'').includes(qd)));
  const asNum=view!=='groups'&&/^[+\\d][\\d\\s()\\-]{7,}$/.test(q)?'<div class="ci nc" onclick="startChatByNumber(document.getElementById(\\'csearch\\').value)"><b>💬 צ\\'אט חדש עם <bdi>'+esc(q)+'</bdi></b><span class="p">לפתוח שיחה עם המספר הזה, גם אם הוא לא ברשימה</span></div>':'';
  document.getElementById('clist').innerHTML=asNum+list.map(c=>'<div class="ci '+(cur&&cur.chatId===c.id?'on':'')+'" onclick="openChatById(\\''+esc(c.id)+'\\')"><b>'+esc(c.name||c.id)+'</b><span class="t">'+(c.timestamp?fmtChatTime(c.timestamp):'')+'</span>'+'<span class="p">'+(c.last_from_me?'את: ':'')+esc(mlbl(c.last_body||''))+'</span>'+(c.unread?'<span class="u">'+c.unread+'</span>':'')+'</div>').join('')||(asNum?'':'<div class="stat" style="padding:14px">'+(view==='groups'?'אין קבוצות להצגה.':'אין צ\\'אטים להצגה.')+'</div>'); }
function fmtChatTime(ts){ const d=new Date(ts*1000), now=new Date(); return d.toDateString()===now.toDateString()?d.toLocaleTimeString(L,{hour:'2-digit',minute:'2-digit'}):d.toLocaleDateString(L,{day:'numeric',month:'short'}); }
function newChatPrompt(){ const v=prompt('לאיזה מספר לשלוח? (למשל 050-1234567 או ‎+1 555 123 4567)'); if(v&&v.trim()) startChatByNumber(v); }
async function startChatByNumber(num){ let r, j; try{ r=await fetch('/api/chats/by-number',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({number:num})}); j=await r.json().catch(()=>({})); }catch{ alert('אין תשובה מהתוכנה'); return; }
  if(r.status===400){ alert('המספר לא נראה תקין. כותבים למשל 050-1234567.'); return; }
  if(r.status===404){ alert('המספר '+(j.phone||num)+' לא רשום בוואטסאפ.'); return; }
  if(r.status===409){ alert('וואטסאפ לא מחובר כרגע, אי אפשר לפתוח צ\\'אט חדש.'); return; }
  if(!r.ok){ alert('לא הצלחתי לפתוח את הצ\\'אט: '+(j.error||r.status)); return; }
  document.getElementById('csearch').value=''; setDir(document.getElementById('csearch')); const c=chats.find(x=>x.id===j.chatId);
  await showChat({chatId:j.chatId, name:c?c.name:j.phone, msgId:null}); renderChats(); }
async function openChatById(chatId){ const c=chats.find(x=>x.id===chatId); await showChat({chatId, name:c?c.name:chatId, msgId:null}); renderChats(); }
async function openChat(itemId){ const it=S.items.find(i=>i.id===itemId); if(!it||!it.chat_id){ alert('הפריט הזה לא מקושר לצ\\'אט.'); return; }
  await showChat({chatId:it.chat_id,name:it.chat_name||it.who||it.chat_id,msgId:it.source_msg_id}); }
async function showChat(c){ if(cur?.chatId!==c.chatId){ clearReply(); endSelect(); } cur=c; const panel=document.getElementById('panel');
  if(isChatView(view)&&panel.parentElement===document.body){ const slot=document.getElementById('cslot'); if(slot) slot.replaceWith(panel); }
  panel.classList.remove('stview'); document.getElementById('pst').hidden=true;
  document.getElementById('pname-t').textContent=cur.name; document.getElementById('pphone').textContent=''; document.getElementById('pmsgs').innerHTML='<div class="stat">טוען…</div>';
  panel.classList.add('open'); await loadChat(true); clearInterval(ptimer); ptimer=setInterval(()=>loadChat(false),8000); document.getElementById('ptext').focus(); }
// edit / delete menu on a message bubble
let pmsgs={};
function msgMenu(e){ e.stopPropagation(); const id=e.target.closest('.b').dataset.id, m=pmsgs[id]; if(!m) return; closeMsgMenu();
  const age=Date.now()/1000-m.ts, opts=[];
  if(!m.deleted_at&&!cur.statuses) opts.push(['↩️ תגובה',()=>replyMsg(m)]);
  if(!m.deleted_at) opts.push(['↪️ העברה',()=>fwdMsg(m)],['☑️ בחירת כמה הודעות להעברה',()=>startSelect(m)]);
  if(m.media_type&&m.media_type!=='sticker'&&!m.deleted_at&&m.media_status!=='too_large') opts.push(['💾 שמירה בתיקיית ההורדות',()=>{ saveMedia(m.id,null); setTimeout(()=>loadChat(false),2000); }]);
  if(m.from_me&&!m.deleted_at) opts.push(['👁 מי קרא',()=>readInfo(m)]);
  if(m.from_me&&!m.deleted_at&&!m.media_type&&age<15*60) opts.push(['✏️ עריכה',()=>editMsg(m)]);
  if(m.from_me&&!m.deleted_at&&age<60*3600) opts.push(['🗑 מחיקה אצל כולם',()=>delMsg(m,true)]);
  opts.push([m.deleted_at?'🗑 להסיר מכאן':'מחיקה רק אצלי',()=>delMsg(m,false)]);
  const menu=document.createElement('div'); menu.id='mmenu'; menu.className='mmenu';
  for(const [label,fn] of opts){ const b=document.createElement('button'); b.textContent=label; b.onclick=()=>{ closeMsgMenu(); fn(); }; menu.appendChild(b); }
  document.body.appendChild(menu); const r=e.type==='contextmenu'?{bottom:e.clientY,left:e.clientX}:e.target.getBoundingClientRect();
  menu.style.top=Math.min(r.bottom+4,innerHeight-menu.offsetHeight-8)+'px'; menu.style.left=Math.max(8,Math.min(r.left,innerWidth-menu.offsetWidth-8))+'px'; }
// right-click a message: the same menu (reply, forward, …) as its ⋯ button; links and selected text keep the normal menu
document.getElementById('pmsgs').addEventListener('contextmenu',e=>{ const b=e.target.closest('.b'); if(!b||e.target.closest('a')||String(getSelection())) return; e.preventDefault(); msgMenu(e); });
// ticks on my messages, as in WhatsApp: ✓ sent, ✓✓ grey delivered, ✓✓ blue read. Click them for who read it.
function ticks(m){ if(!m.from_me||m.deleted_at) return '';
  if(/^(📞|🎥) (\\u05e9\\u05d9\\u05d7[\\u05d4\\u05ea]|Voice call|Video call)/.test(m.body||'')) return ''; // call lines never get WhatsApp's sent/delivered marks
  const a=m.ack||0, t=a>=3?['✓✓','rd','נקראה']:a===2?['✓✓','','נמסרה, עדיין לא נקראה']:a===1?['✓','','נשלחה, עדיין לא נמסרה']:['🕓','','ממתינה לשליחה'];
  return ' <span class="tk '+t[1]+'" title="'+t[2]+' (לחיצה: מי קרא)" onclick="event.stopPropagation();readInfo(pmsgs[this.closest(&quot;.b&quot;).dataset.id])">'+t[0]+'</span>'; }
async function readInfo(m){ if(!m) return; let j; try{ const r=await fetch('/api/messages/'+encodeURIComponent(m.id)+'/info'); j=await r.json(); if(!r.ok) throw new Error(j.error||''); }catch(e){ alert('לא הצלחתי לבדוק מי קרא: '+(e.message||'')); return; }
  const tm=x=>x.t?' ('+new Date(x.t*1000).toLocaleString(L,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})+')':'';
  const lines=[];
  if(j.read.length) lines.push('✓✓ קראו:',...j.read.map(x=>'   '+x.name+tm(x)));
  if(j.delivered.length) lines.push('✓✓ קיבלו ועוד לא קראו:',...j.delivered.map(x=>'   '+x.name+tm(x)));
  if(j.waiting) lines.push("✓ עוד לא קיבלו: "+j.waiting);
  if(!lines.length) lines.push(j.ack>=3?'✓✓ ההודעה נקראה.':j.ack===2?'✓✓ ההודעה נמסרה ועוד לא נקראה.':'✓ ההודעה נשלחה ועוד לא נמסרה.');
  alert(lines.join(String.fromCharCode(10))); loadChat(false); }
// reply (תגובה): the next message sent quotes this one, as in WhatsApp
let replyTo=null;
// mlbl: the media labels stored in message text ([תמונה] …); the English page swaps in English ones
const mlbl=t=>t;
const msgSnippet=t=>{ t=mlbl(t); return t.length>90?t.slice(0,90)+'…':t; };
function whoSent(m){ return m.from_me?'אני':(m.sender||''); }
function replyMsg(m){ replyTo=m; renderReply(); document.getElementById('ptext').focus(); }
function renderReply(){ const a=document.getElementById('preply'); if(!replyTo){ a.hidden=true; a.innerHTML=''; return; }
  a.hidden=false; a.innerHTML='<span>↩️</span><span class="nm"><b>תגובה ל'+esc(whoSent(replyTo))+':</b> '+esc(msgSnippet(replyTo.body))+'</span><span class="x" onclick="clearReply()" title="לבטל את התגובה">✕</span>'; }
function clearReply(){ replyTo=null; renderReply(); }
// a reply to a Status: says whose Status it answered and shows that Status (its preview picture, or its text)
function statusQuoteHtml(m){ const whose=m.quoted_status==='mine'?'סטטוס שלי':'סטטוס של '+(cur.name||'איש הקשר');
  return '<span class="q st" title="ההודעה הזאת היא תגובה ל'+esc(whose)+'">'+(m.quoted_thumb?'<img alt="" src="data:image/jpeg;base64,'+esc(m.quoted_thumb)+'">':'')+'<span><b>📱 תגובה ל'+esc(whose)+'</b>'+esc(msgSnippet(m.quoted_body||''))+'</span></span>'; }
function quoteHtml(m,all){ if(!m.quoted_body) return ''; if(m.quoted_status) return statusQuoteHtml(m); const src=m.quoted_stanza&&all.find(x=>x.id.endsWith('_'+m.quoted_stanza));
  return '<span class="q"'+(m.quoted_stanza?' onclick="jumpToMsg(this)" data-stanza="'+esc(m.quoted_stanza)+'" title="מעבר להודעה המקורית"':'')+'>'+(src?'<b>'+esc(whoSent(src))+'</b>':'')+esc(msgSnippet(src?src.body:m.quoted_body||''))+'</span>'; }
function jumpToMsg(el){ const s=el.dataset.stanza; const b=[...document.querySelectorAll('#pmsgs .b')].find(x=>x.dataset.id.endsWith('_'+s));
  if(!b){ alert('ההודעה המקורית ישנה מדי ולא מוצגת כאן.'); return; } b.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'}); b.classList.add('hl'); setTimeout(()=>b.classList.remove('hl'),1600); }
// forward (העברה): send this message - text, picture, voice note or file - to up to 5 other chats
// choose several messages (☑️ in a message's menu), then forward them all together, in chat order
let selIds=new Set();
function startSelect(m){ selIds=new Set([m.id]); document.getElementById('pmsgs').classList.add('selmode'); paintSel(); }
function endSelect(){ if(!selIds.size&&document.getElementById('pselbar').hidden) return; selIds=new Set(); document.getElementById('pmsgs').classList.remove('selmode'); paintSel(); }
function paintSel(){ for(const b of document.querySelectorAll('#pmsgs .b')) b.classList.toggle('sel',selIds.has(b.dataset.id));
  const bar=document.getElementById('pselbar'), on=document.getElementById('pmsgs').classList.contains('selmode'); bar.hidden=!on;
  const n=selIds.size; document.getElementById('pseln').textContent=n===1?'נבחרה הודעה אחת · לחיצה על הודעות נוספות כדי לבחור':'נבחרו '+n+' הודעות'+(n>=30?' (המקסימום)':''); bar.querySelector('.primary').disabled=!n; }
document.getElementById('pmsgs').addEventListener('click',e=>{ if(!document.getElementById('pmsgs').classList.contains('selmode')) return; const b=e.target.closest('.b'); if(!b) return;
  e.preventDefault(); e.stopPropagation(); const id=b.dataset.id, m=pmsgs[id]; if(!m||m.deleted_at) return;
  if(selIds.has(id)) selIds.delete(id); else if(selIds.size<30) selIds.add(id); else { alert('אפשר לבחור עד 30 הודעות בבת אחת'); return; } paintSel(); },true);
document.addEventListener('keydown',e=>{ if(e.key==='Escape'&&selIds.size&&!document.getElementById('fwd').open) endSelect(); });
function fwdSelected(){ const order=Object.keys(pmsgs), ids=order.filter(id=>selIds.has(id)); if(!ids.length) return;
  if(ids.length===1){ fwdMsg(pmsgs[ids[0]]); return; } openFwd(ids,ids.length+' הודעות'); }
let fwd=null;
function fwdMsg(m){ const k=m.media_type?{image:'📷 תמונה',audio:'🎤 הודעה קולית',ptt:'🎤 הודעה קולית',video:'🎬 סרטון',sticker:'מדבקה',document:'📄 קובץ'}[m.media_type]||'📎 קובץ':'';
  const t=bodyText(m); openFwd([m.id],[k,t&&msgSnippet(t)].filter(Boolean).join(' · ')); }
async function openFwd(ids,what){ fwd={ids,sel:new Set()}; document.getElementById('fwdq').value=''; document.getElementById('fwdwhat').textContent=what;
  document.getElementById('fwd').showModal(); renderFwd(); document.getElementById('fwdq').focus();
  if(!chats.length){ try{ chats=await (await fetch('/api/chats')).json(); }catch{} if(fwd) renderFwd(); } }
function renderFwd(){ if(!fwd) return; const q=(document.getElementById('fwdq').value||'').trim().toLowerCase(), qd=q.replace(/\\D/g,'').replace(/^0/,'');
  const list=chats.filter(c=>fwd.sel.has(c.id)||!q||(c.name||'').toLowerCase().includes(q)||(qd.length>=4&&(c.phone||'').replace(/\\D/g,'').includes(qd))).slice(0,200);
  document.getElementById('fwdlist').innerHTML=list.map(c=>'<label class="ci"><input type="checkbox" data-id="'+esc(c.id)+'"'+(fwd.sel.has(c.id)?' checked':'')+(!fwd.sel.has(c.id)&&fwd.sel.size>=5?' disabled':'')+' onchange="pickFwd(this)"><b>'+(c.isGroup?'👥 ':'')+esc(c.name||c.id)+'</b></label>').join('')||'<div class="stat" style="padding:14px">'+(chats.length?'לא נמצא צ\\'אט כזה.':'טוען…')+'</div>';
  const n=fwd.sel.size; document.getElementById('fwdn').textContent=n?'נבחרו '+n+(n>=5?' (המקסימום)':''):'אפשר לבחור עד 5 צ\\'אטים'; document.getElementById('fwdgo').disabled=!n; }
function pickFwd(el){ el.checked?fwd.sel.add(el.dataset.id):fwd.sel.delete(el.dataset.id); renderFwd(); }
function closeFwd(){ fwd=null; const d=document.getElementById('fwd'); if(d.open) d.close(); }
// Esc, the back gesture and clicking outside close the native dialog; reset the state whichever way it closed
document.getElementById('fwd').addEventListener('close',()=>{ fwd=null; });
if(!('closedBy' in HTMLDialogElement.prototype)){ const d=document.getElementById('fwd'), out=e=>{ const r=d.getBoundingClientRect(); return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom; }; let po=false; d.addEventListener('pointerdown',e=>{ po=out(e); }); d.addEventListener('pointerup',e=>{ if(po&&out(e)) d.close(); }); }
async function doFwd(){ if(!fwd||!fwd.sel.size) return; const {ids,sel}=fwd, many=ids.length>1, go=document.getElementById('fwdgo'); go.disabled=true; go.textContent='מעביר…'; let r,j;
  try{ r=await fetch(many?'/api/messages/forward':'/api/messages/'+encodeURIComponent(ids[0])+'/forward',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(many?{ids,to:[...sel]}:{to:[...sel]})}); j=await r.json().catch(()=>({})); }catch{ r=null; }
  go.textContent='העברה';
  if(!r){ go.disabled=false; alert('אין תשובה מהתוכנה'); return; }
  if(!r.ok){ go.disabled=false; const part=many&&j.done?' (הספקתי להעביר '+j.done+' מתוך '+j.total+')':''; alert((r.status===409?'WhatsApp לא מחובר כרגע':r.status===404?(many?'אחת ההודעות כבר לא נמצאת ב-WhatsApp, אי אפשר להעביר אותה.':'ההודעה כבר לא נמצאת ב-WhatsApp, אי אפשר להעביר אותה.'):'ההעברה נכשלה: '+(j.error||r.status))+part); return; }
  closeFwd(); if(many) endSelect(); document.getElementById('psent').textContent='הועבר ✓'; setTimeout(()=>document.getElementById('psent').textContent='',2500); setTimeout(load,1500); }
// Clickable non-button elements (chat rows, ✕ on reply/attachment, quoted message, read ticks, task titles, media):
// make them focusable buttons for keyboard and screen-reader users. Enter acts on keydown, Space on keyup, like a <button>.
function kbdify(root){ for(const el of (root||document).querySelectorAll('[onclick]:not(button,a,input,select,textarea,label,dialog)')){ if(el.hasAttribute('role')) continue; el.setAttribute('role','button'); el.tabIndex=0; if(el.title&&!el.hasAttribute('aria-label')&&el.tagName!=='IMG'&&el.textContent.trim().length<3) el.setAttribute('aria-label',el.title); } }
new MutationObserver(()=>kbdify()).observe(document.body,{childList:true,subtree:true}); kbdify();
document.addEventListener('keydown',e=>{ const t=e.target; if(t.getAttribute&&t.getAttribute('role')==='button'&&!/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(t.tagName)){ if(e.key==='Enter'){ e.preventDefault(); t.click(); } else if(e.key===' ') e.preventDefault(); } });
document.addEventListener('keyup',e=>{ const t=e.target; if(e.key===' '&&t.getAttribute&&t.getAttribute('role')==='button'&&!/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) t.click(); });
function closeMsgMenu(){ document.getElementById('mmenu')?.remove(); }
document.addEventListener('click',closeMsgMenu);
async function msgAction(m,what,body,failMsg){ let r,j; try{ r=await fetch('/api/messages/'+encodeURIComponent(m.id)+'/'+what,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}); j=await r.json().catch(()=>({})); }catch{ alert('אין תשובה מהתוכנה'); return; }
  if(!r.ok) alert(r.status===409&&/too late/.test(j.error||'')?failMsg:r.status===409?'WhatsApp לא מחובר כרגע':'זה לא הצליח: '+(j.error||r.status)); loadChat(false); }
function editMsg(m){ const v=prompt('עריכת ההודעה (תשתנה גם בטלפון של מי שקיבל אותה):',m.body); if(v==null||!v.trim()||v.trim()===m.body) return;
  msgAction(m,'edit',{text:v.trim()},'WhatsApp מאפשר לערוך הודעה רק ב-15 הדקות הראשונות אחרי השליחה.'); }
function delMsg(m,everyone){ if(!confirm(m.deleted_at&&!everyone?'להסיר את ההודעה מכאן? היא כבר נמחקה ב-WhatsApp, וההעתק ששמרנו כאן יימחק.':everyone?'למחוק את ההודעה אצל כולם? היא תימחק גם מהטלפון של מי שקיבל אותה. (כאן היא תישאר מסומנת כמחוקה)':'למחוק את ההודעה רק אצלך? אצל הצד השני היא תישאר.')) return;
  msgAction(m,'delete',{everyone},'WhatsApp מאפשר למחוק אצל כולם רק בערך יומיים אחרי השליחה. אפשר עדיין למחוק רק אצלך.'); }
function closeChat(){ cancelRec(); clearReply(); document.getElementById('panel').classList.remove('open'); clearInterval(ptimer); cur=null; }
setView(view);
// a contact's statuses, opened from the 📢 button in their chat (and back to the chat with the same button)
function toggleStatuses(){ if(!cur) return; cur.statuses=!cur.statuses; cur.stSeen=null; const b=document.getElementById('pst'); if(cur.statuses){ b.classList.remove('new'); cur.stUnseen=0; }
  b.textContent=cur.statuses?'💬 חזרה לצ\\'אט':'📢 סטטוסים'+(cur.stCount?' ('+cur.stCount+')':''); document.getElementById('panel').classList.toggle('stview',cur.statuses);
  const box=document.getElementById('pmsgs'); box.dataset.sig=''; box.innerHTML='<div class="stat">טוען…</div>'; endSelect(); clearReply(); loadChat(true); }
async function loadChat(scroll){ if(!cur) return; const id=cur.chatId, st=!!cur.statuses; let d; try{ d=await (await fetch('/api/chats/'+encodeURIComponent(id)+(st?'/statuses':'/messages'))).json(); }catch{ return; } if(!cur||cur.chatId!==id||!!cur.statuses!==st) return;
  if(!st){ cur.stCount=d.statuses||0; const b=document.getElementById('pst'); b.hidden=!cur.stCount; b.textContent='📢 סטטוסים ('+cur.stCount+')';  cur.stUnseen=d.unseenStatuses||0; b.classList.toggle('new',cur.stUnseen>0); }
  if(st&&cur.stSeen==null) cur.stSeen=d.seenBefore||0; // remembered for this opening, so new ones stay bold while looking
  if(st&&!d.messages.length){ document.getElementById('pmsgs').innerHTML='<div class="stat">אין סטטוסים שמורים מאיש הקשר הזה.</div>'; return; }
  if(d.phone&&d.phone!==cur.name) document.getElementById('pphone').textContent=d.phone;
  const box=document.getElementById('pmsgs'); const atBottom=box.scrollHeight-box.scrollTop-box.clientHeight<40;
  // never rebuild the list while a voice note or video is playing (it would restart it), and only rebuild when something changed
  if([...box.querySelectorAll('audio,video')].some(el=>!el.paused&&!el.ended)) return;
  const sig=d.messages.map(m=>m.id+':'+(m.quoted_body||'')+':'+(m.media_status||'')+':'+(m.deleted_at||'')+':'+(m.reactions||'')+':'+m.body).join('|');
  if(!scroll&&sig===box.dataset.sig) return;
  box.dataset.sig=sig;
  pmsgs={}; for(const m of d.messages) pmsgs[m.id]=m; { const c=chats.find(x=>x.id===cur.chatId); if(c&&c.unread){ c.unread=0; if(isChatView(view)) renderChats(); } }
  box.innerHTML=d.messages.map(m=>'<div class="b '+(m.from_me?'me':'')+(st&&m.ts>cur.stSeen?' unseen':'')+(m.id===cur.msgId?' hl':'')+(m.deleted_at?' del':'')+(selIds.has(m.id)?' sel':'')+'" data-id="'+esc(m.id)+'"><button class="mact" onclick="msgMenu(event)" title="תגובה, העברה, עריכה או מחיקה" aria-label="פעולות להודעה">⋯</button>'+quoteHtml(m,d.messages)+mediaHtml(m)+contactHtml(m)+(bodyText(m)?'<div class="tx">'+esc(bodyText(m))+'</div>':'')+(m.deleted_at?'<span class="flag">🚫 '+(m.from_me?'מחקת את ההודעה הזאת':'נמחקה על ידי השולח')+(m.deleted_at==='unknown'?'':' · '+esc(new Date(m.deleted_at.replace(' ','T')+'Z').toLocaleString(L,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})))+' · הטקסט נשמר כאן</span>':'')+(m.edited_from?'<span class="flag ed" title="'+esc('לפני העריכה: '+m.edited_from)+'">✏️ נערכה (להצגת המקור: לרחף)</span>':'')+'<span class="t">'+(m.from_me?'':esc(m.sender||'')+' · ')+new Date(m.ts*1000).toLocaleString(L,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})+ticks(m)+'</span>'+reactHtml(m)+'</div>').join('')||'<div class="stat">עדיין אין הודעות שמורות לצ\\'אט הזה.</div>';
  if(scroll||atBottom) box.scrollTop=box.scrollHeight; }
// reactions under a bubble, like WhatsApp: each emoji once, with a count when several people chose it
function reactHtml(m){ if(!m.reactions) return ''; const n=new Map(); for(const e of Array.from(new Intl.Segmenter().segment(m.reactions),x=>x.segment)) n.set(e,(n.get(e)||0)+1);
  return '<span class="rx" title="תגובות">'+[...n].map(([e,c])=>esc(e)+(c>1?'<small>'+c+'</small>':'')).join('')+'</span>'; }
function fmtSize(n){ if(!n) return ''; return n>1048576?(n/1048576).toFixed(1)+' MB':Math.max(1,Math.round(n/1024))+' KB'; }
// a shared contact card: name, number, and a button that opens a chat with that number
function contactHtml(m){ if(!(m.body||'').startsWith('[איש קשר]')) return ''; const isTel=p=>p.replace(/[^0-9]/g,'').length>=7; const rows=m.body.slice(9).trim().split(String.fromCharCode(10)).filter(Boolean);
  return rows.map(r=>{ const parts=r.split(' · '); const name=isTel(parts[0])?'':parts[0]; const tel=parts.find(isTel)||'';
    return '<div class="vc"><span class="av" aria-hidden="true">👤</span><span class="nm"><b>'+esc(name||'איש קשר')+'</b>'+parts.slice(name?1:0).map(p=>'<span dir="ltr">'+esc(p)+'</span>').join('')+'</span>'+(tel?'<button type="button" onclick="startChatByNumber(this.dataset.n)" data-n="'+esc(tel)+'">לפתוח צ\\'אט</button>':'')+'</div>'; }).join('')||'<div class="vc"><span class="av">👤</span><span class="nm"><b>איש קשר</b></span></div>'; }
function bodyText(m){ if(contactHtml(m)) return ''; if(m.media_type&&m.media_type!=='sticker'&&m.body&&m.body.startsWith('[')){ const i=m.body.indexOf(']'); return i>0?m.body.slice(i+1).trim():''; } return mlbl(m.body||''); }
function mediaHtml(m){ if(!m.media_type||m.media_type==='sticker') return ''; const url='/api/media/'+encodeURIComponent(m.id); const id=esc(m.id);
  if(m.media_status==='ok'){ const mime=m.media_mime||'';
    if(mime.startsWith('image/')) return '<img class="mimg" alt="לפתוח את התמונה" src="'+url+'" onclick="openMedia(\\''+id+'\\')" title="לפתיחה בגודל מלא">';
    if(mime.startsWith('audio/')) return '<audio class="maud" controls preload="metadata" src="'+url+'"></audio>';
    if(mime.startsWith('video/')) return '<video class="mvid" controls preload="metadata" src="'+url+'"></video>';
    const prev=m.media_thumb?'<img class="mdoc" alt="לפתוח את הקובץ" src="'+url+'/thumb" onclick="openMedia(\\''+id+'\\')" title="לפתיחה" onerror="this.remove()">':'';
    return prev+'<button class="mfile" onclick="openMedia(\\''+id+'\\')">📎 '+esc(m.media_filename||'קובץ')+' <span class="muted">'+fmtSize(m.media_size)+'</span></button>'; }
  const ICONS={image:'🖼️',video:'🎬',ptt:'🎤',audio:'🎵',document:'📎'}; const LBL={image:'תמונה',video:'סרטון',ptt:'הודעה קולית',audio:'קובץ שמע',document:'קובץ'};
  const small=!(m.media_type==='image'||m.media_type==='video'); const bg=m.media_status==='thumb'?'<img src="'+url+'" alt="">':'';
  const name=m.media_type==='document'&&m.body&&m.body.startsWith('[קובץ:')?m.body.slice(6,m.body.indexOf(']')).trim():LBL[m.media_type]||'קובץ';
  let btn;
  if(m.media_status==='downloading') btn='<span class="dl">⏳ מוריד…</span>';
  else if(m.media_status==='too_large') btn='<span class="dl">קובץ גדול מדי ('+fmtSize(m.media_size)+')</span>';
  else btn='<button class="dl" onclick="downloadMedia(\\''+id+'\\')">⬇️ '+(m.media_status==='failed'?'לנסות שוב':m.media_status==='expired'?'להוריד שוב':'הורדה')+'</button>';
  const note=m.media_status==='failed'||m.media_status==='expired'?'<span class="lbl">'+esc(m.media_error||'לא הצלחתי להוריד')+'</span>':(small?'':'<span class="lbl">'+ICONS[m.media_type]+' '+esc(name)+'</span>');
  return '<div class="mph'+(small?' small':'')+'">'+bg+(small?'<span style="position:relative;z-index:1;margin-inline-end:8px">'+ICONS[m.media_type]+' '+esc(name)+'</span>':'')+btn+note+'</div>'; }
async function downloadMedia(id){ await fetch('/api/media/'+encodeURIComponent(id)+'/download',{method:'POST'}); setTimeout(()=>loadChat(false),1500); setTimeout(()=>loadChat(false),6000); }
async function saveMedia(id,btn){ const old=btn&&btn.textContent; if(btn){ btn.disabled=true; btn.textContent='⏳ שומר…'; }
  try{ const r=await fetch('/api/media/'+encodeURIComponent(id)+'/save',{method:'POST'}); const j=await r.json().catch(()=>({}));
    if(!r.ok){ alert('השמירה נכשלה: '+(j.error||r.status)); if(btn) btn.textContent=old; return; }
    if(btn) btn.textContent='✅ נשמר בהורדות'; else alert('נשמר בתיקיית ההורדות: '+j.name);
  }finally{ if(btn){ btn.disabled=false; setTimeout(()=>{ if(btn.isConnected) btn.textContent=old; },4000); } } }
async function openMedia(id){ const r=await fetch('/api/media/'+encodeURIComponent(id)+'/open',{method:'POST'}); if(!r.ok) alert('הקובץ לא זמין'); }
async function retryMedia(id){ await fetch('/api/media/'+encodeURIComponent(id)+'/retry',{method:'POST'}); setTimeout(()=>loadChat(false),3000); }
let pending=null; // {file, name, mimetype, data(base64), previewUrl}
const EXT_MIME={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',heic:'image/heic',pdf:'application/pdf',doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',txt:'text/plain',csv:'text/csv',mp4:'video/mp4',mov:'video/quicktime',mp3:'audio/mpeg',m4a:'audio/mp4',zip:'application/zip'};
function guessMime(file){ if(file.type) return file.type; const e=(file.name||'').split('.').pop().toLowerCase(); return EXT_MIME[e]||'application/octet-stream'; }
function niceName(n){ try{ return (n||'').replace(/=\\?utf-8\\?B\\?([A-Za-z0-9+/_=]+)\\?=/gi,(m,b)=>{ try{ return decodeURIComponent(escape(atob(b.replace(/_/g,'/')))); }catch{ return m; } }).replace(/=\\?utf-8\\?Q\\?([^?]+)\\?=/gi,(m,q)=>{ try{ return decodeURIComponent(q.replace(/_/g,' ').replace(/=([0-9A-F]{2})/gi,'%$1')); }catch{ return m; } }); }catch{ return n; } }
function pickFile(file){ if(!file||!cur) return; if(file.size>45*1024*1024){ alert('הקובץ גדול מ-45MB'); return; }
  const r=new FileReader(); r.onload=async()=>{ const mime=guessMime(file); pending={name:niceName(file.name)||'image.png', mimetype:mime, data:String(r.result).split(',')[1], previewUrl:null, size:file.size, loading:true}; renderAttach(); document.getElementById('ptext').focus();
    const mine=pending;
    try{ const rs=await fetch('/api/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:mine.name,data:mine.data})}); if(rs.ok){ const b=await rs.blob(); if(pending===mine) mine.previewUrl=URL.createObjectURL(b); } }catch{}
    if(!mine.previewUrl&&mime.startsWith('image/')) mine.previewUrl=URL.createObjectURL(file);
    mine.loading=false; if(pending===mine) renderAttach(); }; r.readAsDataURL(file); }
// Folders: WhatsApp sends files only, so a folder is packed into one .zip here and attached like any file.
const CRC_T=(()=>{ const t=new Uint32Array(256); for(let n=0;n<256;n++){ let c=n; for(let k=0;k<8;k++) c=c&1?0xEDB88320^(c>>>1):c>>>1; t[n]=c>>>0; } return t; })();
function crc32(b){ let c=0xFFFFFFFF; for(let i=0;i<b.length;i++) c=CRC_T[(c^b[i])&255]^(c>>>8); return (c^0xFFFFFFFF)>>>0; }
async function deflateRaw(b){ if(typeof CompressionStream==='undefined') return null; try{ const s=new Blob([b]).stream().pipeThrough(new CompressionStream('deflate-raw')); return new Uint8Array(await new Response(s).arrayBuffer()); }catch{ return null; } }
async function zipFiles(list){ const enc=new TextEncoder(), parts=[], cd=[]; let off=0;
  for(const it of list){ const data=new Uint8Array(await it.file.arrayBuffer()), name=enc.encode(it.path), crc=crc32(data); let body=await deflateRaw(data), method=8; if(!body||body.length>=data.length){ body=data; method=0; }
    const d=new Date(it.file.lastModified||Date.now()), time=(d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1), date=((Math.max(d.getFullYear(),1980)-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate();
    const h=new DataView(new ArrayBuffer(30)); h.setUint32(0,0x04034b50,true); h.setUint16(4,20,true); h.setUint16(6,0x0800,true); h.setUint16(8,method,true); h.setUint16(10,time,true); h.setUint16(12,date,true); h.setUint32(14,crc,true); h.setUint32(18,body.length,true); h.setUint32(22,data.length,true); h.setUint16(26,name.length,true);
    const c=new DataView(new ArrayBuffer(46)); c.setUint32(0,0x02014b50,true); c.setUint16(4,20,true); c.setUint16(6,20,true); c.setUint16(8,0x0800,true); c.setUint16(10,method,true); c.setUint16(12,time,true); c.setUint16(14,date,true); c.setUint32(16,crc,true); c.setUint32(20,body.length,true); c.setUint32(24,data.length,true); c.setUint16(28,name.length,true); c.setUint32(42,off,true);
    parts.push(h,name,body); cd.push(c,name); off+=30+name.length+body.length; }
  const cdSize=cd.reduce((s,x)=>s+x.byteLength,0), e=new DataView(new ArrayBuffer(22)); e.setUint32(0,0x06054b50,true); e.setUint16(8,list.length,true); e.setUint16(10,list.length,true); e.setUint32(12,cdSize,true); e.setUint32(16,off,true);
  return new Blob([...parts,...cd,e],{type:'application/zip'}); }
async function pickFolder(folder,list){ if(!cur) return; list=list.filter(it=>!it.path.split('/').some(p=>p.startsWith('.')));
  if(!list.length){ alert('התיקייה ריקה'); return; }
  const total=list.reduce((s,it)=>s+it.file.size,0); if(total>300*1024*1024){ alert('התיקייה גדולה מדי לשליחה'); return; }
  const mine={name:(folder||'תיקייה')+'.zip', mimetype:'application/zip', data:null, previewUrl:null, size:total, loading:true, loadingText:' · מכווץ '+list.length+' קבצים…'}; pending=mine; renderAttach();
  try{ const blob=await zipFiles(list); if(pending!==mine) return;
    if(blob.size>45*1024*1024){ clearAttach(); alert('גם אחרי הכיווץ התיקייה גדולה מ-45MB. אפשר לשלוח אותה בכמה חלקים.'); return; }
    const fr=new FileReader(); fr.onload=()=>{ if(pending!==mine) return; mine.data=String(fr.result).split(',')[1]; mine.size=blob.size; mine.loading=false; renderAttach(); document.getElementById('ptext').focus(); }; fr.readAsDataURL(blob);
  }catch(err){ if(pending===mine) clearAttach(); alert('לא הצלחתי לכווץ את התיקייה'); } }
function pickDir(files){ const list=[...files].map(f=>({path:f.webkitRelativePath||f.name,file:f})); if(!list.length) return; pickFolder(list[0].path.split('/')[0],list); }
async function walkEntry(entry,prefix,out){ if(entry.isFile){ out.push({path:prefix+entry.name,file:await new Promise((ok,no)=>entry.file(ok,no))}); return; }
  const rd=entry.createReader(); for(;;){ const batch=await new Promise((ok,no)=>rd.readEntries(ok,no)); if(!batch.length) break; for(const x of batch) await walkEntry(x,prefix+entry.name+'/',out); } }
async function dropFolder(entry){ const out=[]; try{ await walkEntry(entry,'',out); }catch{ alert('לא הצלחתי לקרוא את התיקייה'); return; } pickFolder(entry.name,out); }
function fileIcon(mime,name){ const e=(name||'').split('.').pop().toLowerCase(); if(mime.startsWith('image/')) return '🖼️'; if(mime.startsWith('video/')) return '🎬'; if(mime.startsWith('audio/')) return '🎵'; if(e==='pdf') return '📕'; if(['doc','docx'].includes(e)) return '📘'; if(['xls','xlsx','csv'].includes(e)) return '📗'; if(['ppt','pptx'].includes(e)) return '📙'; if(e==='zip') return '🗜️'; return '📄'; }
function renderAttach(){ const a=document.getElementById('pattach'); if(!pending){ a.hidden=true; a.innerHTML=''; return; }
  if(pending.voice){ a.hidden=false; a.innerHTML='<span class="big">🎤</span><span class="nm"><b>הודעה קולית</b><audio controls src="'+pending.audioUrl+'"></audio></span><span class="x" onclick="clearAttach()" title="למחוק את ההקלטה">✕</span>'; return; }
  a.hidden=false; a.innerHTML=(pending.previewUrl?'<img src="'+pending.previewUrl+'">':'<span class="big">'+(pending.loading?'⏳':fileIcon(pending.mimetype,pending.name))+'</span>')+'<span class="nm"><b>'+esc(pending.name)+'</b><span class="muted">'+fmtSize(pending.size)+(pending.loading?(pending.loadingText||' · מכין תצוגה…'):'')+'</span></span><span class="x" onclick="clearAttach()" title="להסיר">✕</span>'; }
function clearAttach(){ pending=null; renderAttach(); }
document.getElementById('panel').addEventListener('dragover',e=>{ if(!cur) return; e.preventDefault(); document.getElementById('panel').classList.add('drop'); });
document.getElementById('panel').addEventListener('dragleave',()=>document.getElementById('panel').classList.remove('drop'));
document.getElementById('panel').addEventListener('drop',e=>{ e.preventDefault(); document.getElementById('panel').classList.remove('drop'); const dt=e.dataTransfer; const it=dt&&dt.items&&dt.items[0]; const en=it&&it.webkitGetAsEntry&&it.webkitGetAsEntry(); if(en&&en.isDirectory){ dropFolder(en); return; } const f=dt&&dt.files[0]; if(f) pickFile(f); });
document.getElementById('ptext').addEventListener('paste',e=>{ const it=[...(e.clipboardData&&e.clipboardData.items||[])].find(i=>i.kind==='file'); if(it){ e.preventDefault(); pickFile(it.getAsFile()); } });
// Voice note recorder: 🎤 starts, 🎤 again (or ■) stops; the recording waits above the box to be heard and sent like an attachment.
async function toggleRec(){ if(rec){ stopRec(); return; } if(!cur) return;
  if(!navigator.mediaDevices||!window.MediaRecorder){ alert('ההקלטה לא נתמכת בחלון הזה. אפשר לפתוח בדפדפן (תפריט ← לפתוח בדפדפן).'); return; }
  let stream; try{ stream=await navigator.mediaDevices.getUserMedia({audio:true}); }catch(e){ alert('אין גישה למיקרופון. צריך לאשר גישה למיקרופון בהגדרות המערכת ← פרטיות ואבטחה ← מיקרופון.'); return; }
  clearAttach(); const mr=new MediaRecorder(stream); rec={mr,stream,chunks:[],start:Date.now(),cancelled:false};
  mr.ondataavailable=e=>{ if(e.data&&e.data.size) rec.chunks.push(e.data); };
  mr.onstop=()=>{ const r=rec; rec=null; clearInterval(r.timer); r.stream.getTracks().forEach(t=>t.stop()); document.getElementById('pmic').classList.remove('rec'); document.getElementById('pmic').textContent='🎤';
    if(r.cancelled||!r.chunks.length){ renderAttach(); return; }
    const blob=new Blob(r.chunks,{type:mr.mimeType||'audio/mp4'}); const fr=new FileReader();
    fr.onload=()=>{ pending={voice:true,name:'הודעה קולית',mimetype:blob.type,data:String(fr.result).split(',')[1],size:blob.size,audioUrl:URL.createObjectURL(blob)}; renderAttach(); }; fr.readAsDataURL(blob); };
  // no timeslice: WebKit (the app window) drops audio a second or two in when asked for small pieces every 250ms; one piece at stop keeps it whole
  mr.start(); const b=document.getElementById('pmic'); b.classList.add('rec'); b.textContent='■'; b.title='לעצור את ההקלטה';
  const tick=()=>{ if(!rec) return; const s=Math.floor((Date.now()-rec.start)/1000); const a=document.getElementById('pattach'); a.hidden=false; a.innerHTML='<span class="recdot"></span><span class="nm"><b>מקליט… '+Math.floor(s/60)+':'+String(s%60).padStart(2,'0')+'</b><span class="muted">לחיצה על ■ לסיום</span></span><span class="x" onclick="cancelRec()" title="לבטל">✕</span>'; if(s>=600) stopRec(); };
  tick(); rec.timer=setInterval(tick,500); }
function stopRec(){ if(rec&&rec.mr.state!=='inactive') rec.mr.stop(); }
function cancelRec(){ if(!rec) return; rec.cancelled=true; stopRec(); }
async function sendMsg(){ if(!cur) return; const ta=document.getElementById('ptext'); const text=ta.value.trim();
  if(rec) return; if(pending&&!pending.voice&&!pending.data){ alert('רגע, הקובץ עוד בהכנה'); return; } let rid=replyTo?.id;
  if(pending&&pending.voice){ ta.disabled=true; document.getElementById('psent').textContent='שולח הודעה קולית…';
    const r=await fetch('/api/chats/'+encodeURIComponent(cur.chatId)+'/send-voice',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mimetype:pending.mimetype,data:pending.data,replyTo:rid})}); const j=await r.json().catch(()=>({})); ta.disabled=false;
    if(!r.ok){ document.getElementById('psent').textContent=''; alert('השליחה נכשלה: '+(j.error||r.status)); return; }
    clearAttach(); clearReply(); rid=undefined; document.getElementById('psent').textContent='נשלח ✓'; setTimeout(()=>document.getElementById('psent').textContent='',2500);
    if(!text){ setTimeout(()=>{loadChat(true);load();},2000); return; } }
  if(pending){ ta.disabled=true; document.getElementById('psent').textContent='שולח קובץ…';
    const r=await fetch('/api/chats/'+encodeURIComponent(cur.chatId)+'/send-file',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:pending.name,mimetype:pending.mimetype,data:pending.data,caption:text,replyTo:rid})}); const j=await r.json().catch(()=>({})); ta.disabled=false;
    if(!r.ok){ document.getElementById('psent').textContent=''; alert('השליחה נכשלה: '+(j.error||r.status)); return; }
    clearAttach(); clearReply(); resetBox(ta); document.getElementById('psent').textContent='נשלח ✓'; setTimeout(()=>document.getElementById('psent').textContent='',2500); setTimeout(()=>{loadChat(true);load();},2000); return; }
  if(!text) return; ta.disabled=true;
  const r=await fetch('/api/chats/'+encodeURIComponent(cur.chatId)+'/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text,replyTo:rid})}); const j=await r.json(); ta.disabled=false;
  if(!r.ok){ alert('השליחה נכשלה: '+(j.error||r.status)); return; } resetBox(ta); clearReply(); document.getElementById('psent').textContent='נשלח ✓'; setTimeout(()=>document.getElementById('psent').textContent='',2500); setTimeout(()=>{loadChat(true);load();},1500); }
// text boxes take their direction from the first letter typed (English -> left-to-right, Hebrew or empty -> right-to-left)
function setDir(el){ const m=el.value.match(/[A-Za-z\\u00C0-\\u024F\\u0590-\\u05FF\\u0600-\\u06FF]/); el.dir=m&&/[A-Za-z\\u00C0-\\u024F]/.test(m[0])?'ltr':'rtl'; }
document.addEventListener('input',e=>{ if(e.target.matches('textarea,input:not([type])')) setDir(e.target); spellSoon(e.target,true); });
function resetBox(el){ el.value=''; setDir(el); spellSoon(el); }

/* ---- spelling: words the Mac's speller (Hebrew + English) doesn't know get a row of suggestions under the box ---- */
const SPELL={ptext:'pspell',ntitle:'nspell'}; const spellT={}, spellN={}, spellCur={}, spellOk=new Set(); let spellOff=false;
function spellSoon(el,typing){ if(spellOff||!SPELL[el.id]) return; clearTimeout(spellT[el.id]); spellT[el.id]=setTimeout(()=>spellCheck(el,typing),typing?450:0); }
async function spellCheck(el,typing){ const text=el.value, n=spellN[el.id]=(spellN[el.id]||0)+1;
  if(!text.trim()){ spellShow(el,[]); return; }
  let j; try{ j=await (await fetch('/api/spell',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text})})).json(); }catch{ return; }
  if(n!==spellN[el.id]||el.value!==text) return; // the text changed meanwhile; a newer check is on its way
  if(!j.ok){ if(j.unavailable) spellOff=true; spellShow(el,[]); return; }
  // the word the cursor is in is judged only once the user moves past it
  const caret=document.activeElement===el?el.selectionEnd:-1;
  spellShow(el,j.issues.filter(i=>!spellOk.has(i.word)&&!(typing&&caret>=i.start&&caret<=i.start+i.len))); }
function spellShow(el,issues){ const box=document.getElementById(SPELL[el.id]), sig=JSON.stringify(issues);
  if(box.dataset.sig===sig) return; box.dataset.sig=sig; spellCur[el.id]=issues.slice(0,3);
  if(!issues.length){ box.hidden=true; box.innerHTML=''; return; }
  box.hidden=false;
  box.innerHTML='<span class="muted">בדיקת איות:</span>'+spellCur[el.id].map((i,k)=>'<span class="sw"><bdi class="bad">'+esc(i.word)+'</bdi>'
    +(i.guesses.length?'<span class="muted">←</span>'+i.guesses.slice(0,3).map((g,m)=>'<button type="button" onclick="spellFix(\\''+el.id+'\\','+k+','+m+')"><bdi>'+esc(g)+'</bdi></button>').join(''):'<span class="muted">אין הצעות</span>')
    +'<button type="button" class="ok" title="המילה נכונה: לא לסמן אותה יותר (נוספת למילון של המק)" onclick="spellLearn(\\''+el.id+'\\','+k+')">✓ נכון</button></span>').join('')
    +(issues.length>3?'<span class="muted">ועוד '+(issues.length-3)+'</span>':''); }
function spellFix(id,k,m){ const el=document.getElementById(id), i=spellCur[id]&&spellCur[id][k]; if(!i) return; const g=i.guesses[m];
  if(el.value.substr(i.start,i.len)!==i.word){ spellSoon(el); return; }
  const caret=el.selectionEnd, after=caret>=i.start+i.len?caret+g.length-i.len:caret;
  el.focus(); el.setSelectionRange(i.start,i.start+i.len);
  // insertText keeps Cmd+Z working; setRangeText is the fallback where it is not supported
  if(!document.execCommand('insertText',false,g)) el.setRangeText(g,i.start,i.start+i.len,'end');
  el.setSelectionRange(after,after); setDir(el); spellSoon(el); }
function spellLearn(id,k){ const el=document.getElementById(id), i=spellCur[id]&&spellCur[id][k]; if(!i) return; spellOk.add(i.word);
  fetch('/api/spell/learn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({word:i.word})}).catch(()=>{}); spellSoon(el); }
// clicking a suggestion must not take the focus (and the keyboard, on a phone) away from the text box
for(const id of Object.values(SPELL)) document.getElementById(id).addEventListener('mousedown',e=>e.preventDefault());
document.addEventListener('focusout',e=>{ if(SPELL[e.target.id]) spellSoon(e.target,false); });
document.getElementById('ptext').addEventListener('keydown',e=>{ if(e.key==='Enter'&&!e.shiftKey){ e.preventDefault(); if(e.isComposing||e.keyCode===229) return; sendMsg(); } });

/* ---- מספרים וקישורים ---- */
let R=null, rtab=localStorage.getItem('rtab')||'all', rOpen={};
const RSELF='פתק לעצמי';
async function loadRefs(){ const list=document.getElementById('rlist');
  if(!R) list.innerHTML='<div class="empty">קורא את ההיסטוריה…</div>';
  try{ R=await (await fetch('/api/refs')).json(); }catch{ list.innerHTML='<div class="empty">לא הצלחתי לטעון.</div>'; return; }
  renderRefs(); }
function refText(e){ return [e.display,e.value,e.label,e.type_he,...e.occurrences.map(o=>o.context+' '+(o.chat_name||'')+' '+(o.sender||''))].filter(Boolean).join(' ').toLowerCase(); }
function refMatches(e,q){ if(!q) return true; return q.split(/\\s+/).filter(Boolean).every(w=>refText(e).includes(w)||e.value.replace(/\\D/g,'').includes(w.replace(/\\D/g,''))&&/\\d/.test(w)); }
function renderRefs(){ if(!R) return;
  const q=(document.getElementById('rsearch').value||'').trim().toLowerCase();
  const found=R.refs.filter(e=>refMatches(e,q));
  const counts={all:found.length,self:found.filter(e=>e.self_note).length};
  for(const e of found) counts[e.type]=(counts[e.type]||0)+1;
  const order=['link','phone','bank','ref','id','code','email','address','number'];
  const tabs=[['all','הכל',counts.all]];
  if(counts.self) tabs.push(['self',RSELF,counts.self]);
  for(const t of order) if(counts[t]) tabs.push([t,R.types[t].icon+' '+R.types[t].he,counts[t]]);
  if(!tabs.some(t=>t[0]===rtab)) rtab='all';
  document.getElementById('rtabs').innerHTML=tabs.map(([k,l,n])=>'<button class="'+(rtab===k?'on':'')+'" onclick="setRtab(\\''+k+'\\')">'+esc(l)+' <span class="muted">'+n+'</span></button>').join('');
  const items=found.filter(e=>rtab==='all'||(rtab==='self'?e.self_note:e.type===rtab));
  const box=document.getElementById('rlist');
  if(!items.length){ box.innerHTML='<div class="empty">'+(q?'לא נמצא כלום שמתאים לחיפוש.':'עוד לא נמצאו מספרים או קישורים בהודעות.')+'</div>'; return; }
  box.innerHTML=items.map(e=>refCard(e,q)).join(''); }
function setRtab(t){ rtab=t; localStorage.setItem('rtab',t); renderRefs(); }
function fmtRefDate(ts){ return new Date(ts*1000).toLocaleDateString(L,{day:'numeric',month:'short',year:'numeric'}); }
// highlight the value inside its Hebrew context without letting the digits reorder the sentence
function ctxHtml(ctx,e){ const v=e.type==='bank'?null:e.display; let h=esc(ctx);
  if(v){ const i=ctx.indexOf(v); if(i>=0) h=esc(ctx.slice(0,i))+'<b dir="auto">'+esc(v)+'</b>'+esc(ctx.slice(i+v.length)); }
  return h; }
function refCard(e,q){ const o=e.occurrences[0]; const open=rOpen[e.key];
  const val=e.type==='link'
    ? '<a class="rval" dir="auto" href="'+esc(e.value)+'" target="_blank" rel="noopener noreferrer">'+esc(e.display.length>78?e.display.slice(0,78)+'…':e.display)+'</a>'
    : '<span class="rval" dir="auto">'+esc(e.display)+'</span>';
  const tags=(e.self_note?'<span class="rtag mine">'+RSELF+'</span>':(o.from_me?'<span class="rtag mine">שלחת</span>':''))
    +'<span class="rtag">'+e.icon+' '+esc(e.type_he)+'</span>'+(e.count>1?'<span class="rtag">'+e.count+' פעמים</span>':'');
  const occ=(open?e.occurrences:e.occurrences.slice(0,1)).map(x=>
    '<div class="rctx">'+ctxHtml(x.context,e)+'</div>'
    +'<div class="rmeta"><bdi>'+esc(x.chat_name||x.chat_id)+'</bdi> · <bdi>'+esc(x.sender||'')+'</bdi> · '+fmtRefDate(x.ts)+'</div>').join('');
  return '<div class="rcard'+(e.self_note?' self':'')+'"><div class="ico">'+e.icon+'</div><div>'
    +'<div>'+val+tags+'</div>'+occ
    +(e.count>1?'<button class="rmore" onclick="toggleRef(\\''+esc(e.key)+'\\')">'+(open?'פחות':e.count===2?'עוד מקום אחד':'עוד '+(e.count-1)+' מקומות')+'</button>':'')
    +'</div><div class="ract">'
    +'<button onclick="copyRef(this,\\''+esc(encodeURIComponent(e.display))+'\\')">העתקה</button>'
    +'<button onclick="openRefChat(\\''+esc(o.chat_id)+'\\',\\''+esc(o.msg_id)+'\\',\\''+esc(encodeURIComponent(o.chat_name||o.chat_id))+'\\')">לצ\\'אט</button>'
    +'</div></div>'; }
function toggleRef(k){ rOpen[k]=!rOpen[k]; renderRefs(); }
async function copyRef(btn,enc){ const t=decodeURIComponent(enc); try{ await navigator.clipboard.writeText(t); const o=btn.textContent; btn.textContent='הועתק ✓'; setTimeout(()=>btn.textContent=o,1500); }catch{ prompt('להעתיק:',t); } }
async function copyAllRefs(){ try{ const t=await (await fetch('/api/refs/export')).text(); await navigator.clipboard.writeText(t); alert('הרשימה הועתקה.'); }catch{ alert('ההעתקה לא עבדה.'); } }
async function openRefChat(chatId,msgId,encName){ setView(chatId.endsWith('@g.us')?'groups':'chats'); await showChat({chatId,name:decodeURIComponent(encName),msgId}); }

// Phone switcher in the header: each phone is a separate tracker on its own port, so switching opens that one.
async function loadAccounts(){ let a; try{ a=await (await fetch('/api/accounts')).json(); }catch{ return; }
  const box=document.getElementById('accts'); if(!Array.isArray(a)||a.length<2){ box.hidden=true; return; }
  box.hidden=false;
  box.innerHTML=a.map(x=>'<button class="'+(x.current?'on':'')+'" '+(x.current?'aria-current="true"':'onclick="goAcct('+x.port+')"')+' title="'+esc(x.status==='ready'?(x.me||''):x.status==='off'?'לא פועל כרגע':'לא מחובר עדיין')+'">📱 '+esc(x.name)+(x.status==='ready'?'':' <span class="muted">'+(x.status==='off'?'(כבוי)':'(לא מחובר)')+'</span>')+'</button>').join(''); }
function goAcct(port){ location.href=location.protocol+'//'+location.hostname+':'+port+'/'; }
// Calls: the 📞/🎥 buttons in a chat start a WhatsApp call through the tracker; the bar at the top shows it.
let CALL=null, callBusy=false;
async function callPost(what,body){ const r=await fetch('/api/call/'+what,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})}); const j=await r.json().catch(()=>({})); if(!r.ok) throw new Error(j.error||r.status); pollCall(); return j; }
async function callStart(video){ if(!cur||cur.statuses) return; if(CALL&&CALL.call){ alert('כבר יש שיחה פעילה.'); return; }
  try{ const j=await callPost('start',{chatId:cur.chatId,video}); if(j.fallback) alert('בחשבון הזה וואטסאפ עוד לא הפעיל שיחות דרך התוכנה, אז פתחתי את הצ\\'אט באפליקציית WhatsApp במק. לוחצים שם על '+(video?'🎥':'📞')+' כדי להתקשר.'); }
  catch(e){ alert('השיחה לא התחילה: '+(e.message||'')); } }
async function callAct(what,body){ if(callBusy) return; callBusy=true; try{ const j=await callPost(what,body); if(j&&j.status&&j.status!==0&&what==='share') alert('שיתוף המסך לא התחיל (קוד '+j.status+').'); }catch(e){ alert('הפעולה לא הצליחה: '+(e.message||'')); } finally{ callBusy=false; } }
function mmss(ms){ const t=Math.max(0,Math.floor(ms/1000)); return Math.floor(t/60)+':'+String(t%60).padStart(2,'0'); }
function paintCall(){ const bar=document.getElementById('callbar'), c=CALL&&CALL.call; if(!c){ bar.hidden=true; return; }
  bar.hidden=false; bar.classList.toggle('ring',!!c.incoming);
  document.getElementById('cb-name').textContent=(c.video?'🎥 ':'📞 ')+(c.name||'שיחה');
  document.getElementById('cb-state').textContent=(c.shareNote?c.shareNote+' · ':'')+(c.cameraProblem&&!c.incoming?'המצלמה של המק לא נותנת תמונה (צריך הרשאת מצלמה במק) · ':'')+(c.pending?'מתחבר…':c.incoming?(c.video?'שיחת וידאו נכנסת…':'מתקשר/ת אליך…'):c.connected?('בשיחה · '+mmss(Date.now()-(c.connectedAt||Date.now()))):(c.outgoing?'מחייג…':'מתחבר…'));
  const B=(label,fn,cls,title)=>'<button class="'+(cls||'')+'" onclick="'+fn+'" title="'+(title||label)+'">'+label+'</button>';
  const cam=!!(c.cameraOn||c.selfPreview);
  const sig=[c.incoming,c.connected,c.muted,cam,c.sharing,c.video,!!c.pending].join();
  const box=document.getElementById('cb-btns'); if(box.dataset.sig===sig) return; box.dataset.sig=sig;
  box.innerHTML=c.incoming?(B('📞 לענות',"callAct('accept',{video:false})",'ok')+(c.video?B('🎥 לענות עם וידאו',"callAct('accept',{video:true})",'ok'):'')+B('לדחות',"callAct('decline')",'end'))
    :(c.pending?'':B(c.muted?'🎙 להפעיל מיקרופון':'🔇 להשתיק',"callAct('mute',{on:"+!c.muted+"})",c.muted?'on':'')
      +B(cam?'📷 לכבות מצלמה':'📷 להפעיל מצלמה',"callAct('camera',{on:"+!cam+"})",cam?'on':'')
      +(c.sharing?B('🔁 להחליף מה משותף','openSharePicker()')+B('🖥 להפסיק שיתוף',"callAct('share',{on:false})",'on'):B('🖥 לשתף מסך','openSharePicker()')))
    +(c.incoming?'':B('לנתק',"callAct('end')",'end')); }
// screen sharing: choose the whole screen or one window, like in Google Meet
let SHP=[];
async function openSharePicker(){ const d=document.getElementById('shp'), g=document.getElementById('shpg');
  g.innerHTML='<div class="stat">טוען את החלונות…</div>'; if(!d.open) d.showModal();
  try{ const r=await fetch('/api/call/screens',{cache:'no-store'}); const j=await r.json(); if(!r.ok) throw new Error(j.error||r.status); SHP=j.sources||[]; }
  catch(e){ g.innerHTML='<div class="stat">'+esc(e.message||'')+'</div>'; return; }
  g.innerHTML=SHP.map((x,i)=>'<button class="shi" onclick="pickShare('+i+')">'+(x.thumb?'<img src="data:image/jpeg;base64,'+x.thumb+'" alt="">':'<span class="ph">🖥</span>')
    +'<b>'+esc(x.kind==='display'?(x.count>1?'מסך מספר '+x.n:'כל המסך'):x.app)+'</b>'+(x.kind==='window'&&x.title?'<span>'+esc(x.title)+'</span>':'')+'</button>').join('')||'<div class="stat">לא נמצא מה לשתף.</div>'; }
function pickShare(i){ const x=SHP[i]; document.getElementById('shp').close(); if(x) callAct('share',{on:true,source:{kind:x.kind,id:x.id}}); }
// the call's video: fresh pictures from the tracker several times a second, while a video call is connected.
// While sharing, a second picture shows exactly what the other side sees.
let vidOn=false; const vidUrls={};
async function showPic(path,img,fig,key){ try{ const r=await fetch(path,{cache:'no-store'}); if(r.status!==200) return false;
  const u=URL.createObjectURL(await r.blob()); await new Promise(ok=>{ img.onload=img.onerror=ok; img.src=u; }); if(vidUrls[key]) URL.revokeObjectURL(vidUrls[key]); vidUrls[key]=u; fig.hidden=false; return true; }catch{ return false; } }
async function videoLoop(){ if(vidOn) return; vidOn=true; const box=document.getElementById('cbvideo'), peer=document.getElementById('cbpeer'), shr=document.getElementById('cbshare'), me=document.getElementById('cbself');
  while(true){ const c=CALL&&CALL.call; if(!c||!c.connected||!(c.video||c.peerVideo||c.peerSharing||c.cameraOn||c.sharing)) break;
    const a=await showPic('/api/call/frame',document.getElementById('cbimg'),peer,'p'); if(!a) peer.hidden=true;
    const b=c.sharing&&await showPic('/api/call/shared',document.getElementById('cbsimg'),shr,'s'); if(!b) shr.hidden=true;
    const m=(c.cameraOn||c.selfPreview)&&await showPic('/api/call/self',document.getElementById('cbmimg'),me,'m'); if(!m) me.hidden=true;
    const n=[peer,me,shr].filter(f=>!f.hidden).length; box.style.setProperty('--n',n); box.classList.toggle('two',n>1); box.hidden=!n;
    await new Promise(ok=>setTimeout(ok,90)); }
  box.hidden=true; peer.hidden=true; shr.hidden=true; me.hidden=true; vidOn=false; }
async function pollCall(){ try{ CALL=await (await fetch('/api/call')).json(); }catch{ CALL=null; } paintCall(); const c=CALL&&CALL.call; if(c&&c.connected&&(c.video||c.peerVideo||c.peerSharing||c.cameraOn||c.sharing)) videoLoop(); }
pollCall(); setInterval(pollCall,1500);
load(); setInterval(load,10000); loadAccounts(); setInterval(loadAccounts,30000);
</script></body></html>`;
