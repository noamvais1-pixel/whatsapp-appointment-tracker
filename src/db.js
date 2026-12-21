import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

export const db = new DatabaseSync(config.dbPath);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_name TEXT,
  from_me INTEGER NOT NULL,
  sender TEXT,
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_id, ts);
CREATE INDEX IF NOT EXISTS messages_unprocessed ON messages(processed) WHERE processed = 0;

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,              -- meeting | call | follow_up
  title TEXT NOT NULL,
  who TEXT,
  chat_id TEXT,
  chat_name TEXT,
  when_iso TEXT,                   -- ISO 8601 local time, or NULL if unknown
  all_day INTEGER NOT NULL DEFAULT 0,
  when_text TEXT,                  -- how it was phrased ("next Tuesday afternoon")
  location TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'open',   -- open | done | cancelled
  confidence TEXT,
  source_msg_id TEXT,
  source_quote TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS items_status_when ON items(status, when_iso);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

// Media attachments (voice notes, images, videos, documents) downloaded on demand.
db.exec(`CREATE TABLE IF NOT EXISTS media (
  msg_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,          -- ok | failed | too_large | expired
  mimetype TEXT, filename TEXT, path TEXT, size INTEGER, error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
if (!db.prepare("PRAGMA table_info(media)").all().some((c) => c.name === "thumb")) {
  db.exec("ALTER TABLE media ADD COLUMN thumb TEXT"); // Quick Look preview of a downloaded document/video
}
// Deleted-for-everyone and edited messages keep their original text; these columns record what happened.
// A reply (תגובה) keeps the quoted message's id within its chat (WhatsApp's stanza id) and its text as WhatsApp showed it.
for (const col of ["deleted_at TEXT", "edited_from TEXT", "quoted_stanza TEXT", "quoted_body TEXT", "quoted_status TEXT", "quoted_thumb TEXT"]) {
  const name = col.split(" ")[0];
  if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === name)) db.exec(`ALTER TABLE messages ADD COLUMN ${col}`);
}
// For my own messages: how far it got (1 sent ✓, 2 delivered ✓✓, 3 read ✓✓ blue, 4 voice note played).
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "ack")) {
  db.exec("ALTER TABLE messages ADD COLUMN ack INTEGER");
}
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "media_type")) {
  db.exec("ALTER TABLE messages ADD COLUMN media_type TEXT");
}

// Emoji reactions (👍 ❤️ …) on messages: one row per person per message; a removed reaction deletes its row.
db.exec(`CREATE TABLE IF NOT EXISTS reactions (
  msg_id TEXT NOT NULL,
  sender TEXT NOT NULL,            -- WhatsApp id of whoever reacted
  emoji TEXT NOT NULL,
  ts INTEGER,
  PRIMARY KEY (msg_id, sender)
)`);

// Phone numbers behind WhatsApp's internal chat ids (resolved lazily, cached here).
db.exec(`CREATE TABLE IF NOT EXISTS contacts (
  chat_id TEXT PRIMARY KEY,
  phone TEXT,                      -- digits only, e.g. 972501234567; NULL when WhatsApp gave none
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// Added later: which mechanism created the item ('' = extracted from chat text, 'noreply' = unanswered-message reminder)
if (!db.prepare("PRAGMA table_info(items)").all().some((c) => c.name === "kind")) {
  db.exec("ALTER TABLE items ADD COLUMN kind TEXT NOT NULL DEFAULT ''");
}

const stmts = {
  insertMsg: db.prepare(
    `INSERT OR IGNORE INTO messages (id, chat_id, chat_name, from_me, sender, body, ts, processed, media_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  setMediaType: db.prepare(`UPDATE messages SET media_type = ? WHERE id = ? AND media_type IS NULL`),
  setCallBody: db.prepare(`UPDATE messages SET body = ? WHERE id = ? AND body != ?`),
  // only ever moves forward (a late "delivered" must not undo "read")
  setAck: db.prepare(`UPDATE messages SET ack = ? WHERE id = ? AND from_me = 1 AND (ack IS NULL OR ack < ?)`),
  setQuote: db.prepare(`UPDATE messages SET quoted_stanza = ?, quoted_body = ? WHERE id = ? AND quoted_body IS NULL`),
  // a reply to a Status: whose Status ('mine' | 'theirs') and its preview picture
  setQuoteStatus: db.prepare(`UPDATE messages SET quoted_status = ?, quoted_thumb = ? WHERE id = ? AND quoted_status IS NULL`),
  // contact cards saved before their name and number were read
  fixContactBody: db.prepare(`UPDATE messages SET body = ? WHERE id = ? AND body = '[shared a contact]'`),
  markDeleted: db.prepare(`UPDATE messages SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`),
  // found already deleted on the page (e.g. deleted while the tracker was off): when it happened is not known
  markDeletedEarlier: db.prepare(`UPDATE messages SET deleted_at = 'unknown' WHERE id = ? AND deleted_at IS NULL`),
  markEdited: db.prepare(`UPDATE messages SET edited_from = COALESCE(edited_from, ?), body = ? WHERE id = ?`),
  getMessage: db.prepare(`SELECT * FROM messages WHERE id = ?`),
  forgetMessage: db.prepare(`DELETE FROM messages WHERE id = ?`),
  recentMessages: db.prepare(
    `SELECT m.*, md.status AS media_status, md.mimetype AS media_mime, md.filename AS media_filename, md.size AS media_size, md.error AS media_error, (md.thumb IS NOT NULL) AS media_thumb,
            (SELECT group_concat(r.emoji, '') FROM reactions r WHERE r.msg_id = m.id) AS reactions
       FROM messages m LEFT JOIN media md ON md.msg_id = m.id WHERE m.chat_id = ? ORDER BY m.ts DESC LIMIT ?`,
  ),
  setReaction: db.prepare(`INSERT OR REPLACE INTO reactions (msg_id, sender, emoji, ts) VALUES (?, ?, ?, ?)`),
  clearReaction: db.prepare(`DELETE FROM reactions WHERE msg_id = ? AND sender = ?`),
  clearReactions: db.prepare(`DELETE FROM reactions WHERE msg_id = ?`),
  getMedia: db.prepare(`SELECT * FROM media WHERE msg_id = ?`),
  saveMedia: db.prepare(`INSERT OR REPLACE INTO media (msg_id, status, mimetype, filename, path, size, error) VALUES (?, ?, ?, ?, ?, ?, ?)`),
  deleteMedia: db.prepare(`DELETE FROM media WHERE msg_id = ?`),
  setMediaThumb: db.prepare(`UPDATE media SET thumb = ? WHERE msg_id = ?`),
  staleFailedMedia: db.prepare(
    `SELECT md.msg_id FROM media md JOIN messages m ON m.id = md.msg_id
      WHERE md.status = 'failed' AND m.chat_id = ? AND m.ts >= ? AND md.created_at < datetime('now', '-30 minutes')`,
  ),
  // auto-kept types are passed as a JSON array, e.g. ["ptt","image"]
  autoMediaToFetch: db.prepare(
    `SELECT m.id FROM messages m LEFT JOIN media md ON md.msg_id = m.id
      WHERE m.media_type IN (SELECT value FROM json_each(?)) AND m.ts >= ? AND (md.msg_id IS NULL OR md.status = 'thumb')
        AND m.chat_id != 'status@broadcast'
      ORDER BY m.ts DESC`,
  ),
  oldAutoMedia: db.prepare(
    `SELECT md.* FROM media md JOIN messages m ON m.id = md.msg_id
      WHERE m.media_type IN (SELECT value FROM json_each(?)) AND md.status = 'ok' AND md.created_at < datetime('now', ?)`,
  ),
  unprocessedChats: db.prepare(
    `SELECT chat_id, chat_name, COUNT(*) AS n, MIN(ts) AS oldest FROM messages WHERE processed = 0 GROUP BY chat_id ORDER BY oldest`,
  ),
  unprocessedInChat: db.prepare(
    `SELECT * FROM messages WHERE chat_id = ? AND processed = 0 ORDER BY ts`,
  ),
  contextBefore: db.prepare(
    `SELECT * FROM messages WHERE chat_id = ? AND processed = 1 AND ts < ? ORDER BY ts DESC LIMIT ?`,
  ),
  markProcessed: db.prepare(`UPDATE messages SET processed = 1 WHERE id = ?`),
  openItemsForChat: db.prepare(
    `SELECT * FROM items WHERE chat_id = ? AND status = 'open' ORDER BY when_iso`,
  ),
  insertItem: db.prepare(
    `INSERT INTO items (type, title, who, chat_id, chat_name, when_iso, all_day, when_text, location, notes, confidence, source_msg_id, source_quote, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  updateItem: db.prepare(
    `UPDATE items SET type = ?, title = ?, who = ?, when_iso = ?, all_day = ?, when_text = ?, location = ?, notes = ?, confidence = ?, source_msg_id = ?, source_quote = ?, updated_at = datetime('now') WHERE id = ?`,
  ),
  setStatus: db.prepare(
    `UPDATE items SET status = ?, updated_at = datetime('now') WHERE id = ?`,
  ),
  getItem: db.prepare(`SELECT * FROM items WHERE id = ?`),
  allItems: db.prepare(
    `SELECT * FROM items ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, when_iso IS NULL, when_iso, id DESC`,
  ),
  openItems: db.prepare(
    `SELECT * FROM items WHERE status = 'open' ORDER BY when_iso IS NULL, when_iso`,
  ),
  addHistory: db.prepare(`INSERT INTO history (item_id, action, detail) VALUES (?, ?, ?)`),
  historyFor: db.prepare(`SELECT * FROM history WHERE item_id = ? ORDER BY id`),
  incomingSince: db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND from_me = 0 AND ts > ?`),
  setMeta: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  getMeta: db.prepare(`SELECT value FROM meta WHERE key = ?`),
  editItem: db.prepare(
    `UPDATE items SET title = COALESCE(?, title), when_iso = COALESCE(?, when_iso), notes = COALESCE(?, notes), type = COALESCE(?, type), updated_at = datetime('now') WHERE id = ?`,
  ),
  getPhone: db.prepare(`SELECT phone, updated_at FROM contacts WHERE chat_id = ?`),
  setPhone: db.prepare(`INSERT OR REPLACE INTO contacts (chat_id, phone) VALUES (?, ?)`),
  chatByPhone: db.prepare(`SELECT chat_id FROM contacts WHERE phone = ? ORDER BY updated_at DESC LIMIT 1`),
  chatSummaries: db.prepare(
    `SELECT m.chat_id AS id, m.chat_name AS name, m.ts AS timestamp, m.body AS last_body, m.from_me AS last_from_me
       FROM messages m JOIN (SELECT chat_id, MAX(ts) AS mts FROM messages WHERE chat_id != 'status@broadcast' GROUP BY chat_id) x
         ON m.chat_id = x.chat_id AND m.ts = x.mts ORDER BY m.ts DESC`,
  ),
  lastMessagePerChat: db.prepare(
    `SELECT m.* FROM messages m JOIN (SELECT chat_id, MAX(ts) AS mts FROM messages GROUP BY chat_id) x
       ON m.chat_id = x.chat_id AND m.ts = x.mts`,
  ),
  newestInChat: db.prepare(`SELECT body, from_me, ts, deleted_at FROM messages WHERE chat_id = ? ORDER BY ts DESC LIMIT 1`),
  noReplyItemForMsg: db.prepare(`SELECT id, status FROM items WHERE kind = 'noreply' AND source_msg_id = ?`),
  openNoReplyForChat: db.prepare(`SELECT id FROM items WHERE kind = 'noreply' AND chat_id = ? AND status = 'open'`),
  todayCount: db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ts >= ?`),
  lastMessage: db.prepare(`SELECT chat_name, from_me, ts FROM messages ORDER BY ts DESC LIMIT 1`),
  stats: db.prepare(
    `SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM messages WHERE processed = 0) AS pending, (SELECT COUNT(*) FROM items WHERE status = 'open') AS open_items`,
  ),
};

export function saveMessage(m, processed = 0) {
  const r = stmts.insertMsg.run(m.id, m.chatId, m.chatName, m.fromMe ? 1 : 0, m.sender, m.body, m.ts, processed, m.mediaType ?? null);
  if (r.changes === 0 && m.mediaType) stmts.setMediaType.run(m.mediaType, m.id); // older rows saved before media support
  if (m.fromMe && m.ack > 0) stmts.setAck.run(m.ack, m.id, m.ack);
  if (m.quote) stmts.setQuote.run(m.quote.stanza, m.quote.body, m.id); // new rows, and older ones saved before replies were kept
  if (m.quote?.status) stmts.setQuoteStatus.run(m.quote.status, m.quote.thumb ?? null, m.id);
  if (r.changes === 0 && m.body.startsWith("[איש קשר]")) stmts.fixContactBody.run(m.body, m.id);
  // a call line is written while the call is still going on; WhatsApp fills in the result (answered, 3:12) when it ends
  if (r.changes === 0 && m.isCall) stmts.setCallBody.run(m.body, m.id, m.body);
  return r.changes > 0;
}
export const setAck = (id, ack) => (ack > 0 ? stmts.setAck.run(ack, id, ack).changes : 0);
export const markDeleted = (id) => stmts.markDeleted.run(id).changes;
export const markDeletedEarlier = (id) => stmts.markDeletedEarlier.run(id).changes;
export const markEdited = (id, newBody, prevBody) => stmts.markEdited.run(prevBody, newBody, id).changes;
export const getMessage = (id) => stmts.getMessage.get(id);
// "Delete for me" from the dashboard: the user wants it gone, so unlike deletions by others nothing is kept
export const forgetMessage = (id) => { stmts.deleteMedia.run(id); return stmts.forgetMessage.run(id).changes; };
export const getMedia = (id) => stmts.getMedia.get(id);
export const saveMedia = (r) => stmts.saveMedia.run(r.msg_id, r.status, r.mimetype ?? null, r.filename ?? null, r.path ?? null, r.size ?? null, r.error ?? null);
export const deleteMedia = (id) => stmts.deleteMedia.run(id);
export const setMediaThumb = (id, path) => stmts.setMediaThumb.run(path, id);
export const autoMediaToFetch = (types, sinceTs) => stmts.autoMediaToFetch.all(JSON.stringify(types), sinceTs).map((r) => r.id);
export const oldAutoMedia = (types, days) => stmts.oldAutoMedia.all(JSON.stringify(types), `-${days} days`);
export const staleFailedMedia = (chatId, sinceTs) => stmts.staleFailedMedia.all(chatId, sinceTs).map((r) => r.msg_id);
// One person's reaction to a message; an empty emoji means they took it back.
export const setReaction = (msgId, sender, emoji, ts) =>
  emoji ? stmts.setReaction.run(msgId, sender, emoji, ts ?? null) : stmts.clearReaction.run(msgId, sender);
// All reactions of a message as WhatsApp shows them now: [{ sender, emoji, ts }]
export const replaceReactions = (msgId, list) => {
  stmts.clearReactions.run(msgId);
  for (const r of list) if (r.emoji && r.sender) stmts.setReaction.run(msgId, r.sender, r.emoji, r.ts ?? null);
};
export const recentMessages = (chatId, limit = 60) => stmts.recentMessages.all(chatId, limit).reverse();
export const unprocessedChats = () => stmts.unprocessedChats.all();
export const unprocessedInChat = (chatId) => stmts.unprocessedInChat.all(chatId);
export const contextBefore = (chatId, ts, limit = 30) => stmts.contextBefore.all(chatId, ts, limit).reverse();
export const markProcessed = (ids) => {
  const tx = db.transaction ? null : null; // node:sqlite has no transaction helper yet
  db.exec("BEGIN");
  try {
    for (const id of ids) stmts.markProcessed.run(id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
};
export const openItemsForChat = (chatId) => stmts.openItemsForChat.all(chatId);
export function insertItem(it) {
  const r = stmts.insertItem.run(
    it.type, it.title, it.who ?? null, it.chat_id ?? null, it.chat_name ?? null, it.when_iso ?? null,
    it.all_day ? 1 : 0, it.when_text ?? null, it.location ?? null, it.notes ?? null, it.confidence ?? null,
    it.source_msg_id ?? null, it.source_quote ?? null, it.kind ?? "",
  );
  const id = Number(r.lastInsertRowid);
  stmts.addHistory.run(id, "created", it.source_quote ?? null);
  return id;
}
export function updateItem(id, it) {
  stmts.updateItem.run(
    it.type, it.title, it.who ?? null, it.when_iso ?? null, it.all_day ? 1 : 0, it.when_text ?? null,
    it.location ?? null, it.notes ?? null, it.confidence ?? null, it.source_msg_id ?? null, it.source_quote ?? null, id,
  );
  stmts.addHistory.run(id, "updated", it.source_quote ?? null);
}
export function setStatus(id, status, detail = null) {
  stmts.setStatus.run(status, id);
  stmts.addHistory.run(id, status, detail);
}
export function editItem(id, fields) {
  stmts.editItem.run(fields.title ?? null, fields.when_iso ?? null, fields.notes ?? null, fields.type ?? null, id);
  if (fields.when_iso) db.prepare("UPDATE items SET all_day = ? WHERE id = ?").run(fields.when_iso.length === 10 ? 1 : 0, id);
  stmts.addHistory.run(id, "edited", JSON.stringify(fields));
}
export const getItem = (id) => stmts.getItem.get(id);

// A meeting/call whose time was only proposed, or that Me accepted late and the other side has not
// answered since. It stays visible but is kept apart from the agenda and out of the calendar.
export const TENTATIVE_RE = /מוצע, לא אושר|ממתין לאישור|Proposed, not confirmed|Waiting for confirmation/i;
export const isTentative = (it) => it.type !== "follow_up" && (it.confidence === "low" || TENTATIVE_RE.test(it.notes || ""));
/** Me marked a tentative item as agreed: drop the low confidence and the "not confirmed" note. */
export function confirmItem(id) {
  const it = getItem(id);
  if (!it) return false;
  const notes = (it.notes || "").split("\n").map((l) => l.replace(/^\s*(מוצע, לא אושר|ממתין לאישור[^.:\-–]*|Proposed, not confirmed|Waiting for confirmation[^.:\-–]*)\s*[.:\-–]*\s*/i, "")).join("\n").trim();
  db.prepare("UPDATE items SET confidence = 'high', notes = ?, updated_at = datetime('now') WHERE id = ?").run(notes || null, id);
  stmts.addHistory.run(id, "confirmed", "from dashboard");
  return true;
}
export const allItems = () => stmts.allItems.all();
export const openItems = () => stmts.openItems.all();
export const historyFor = (id) => stmts.historyFor.all(id);
export const setMeta = (k, v) => stmts.setMeta.run(k, String(v));
export const getMeta = (k) => stmts.getMeta.get(k)?.value ?? null;
// "Seen in the tracker": opening a chat here clears its new-message circle without telling WhatsApp (no blue ticks).
export const markSeenHere = (chatId, ts) => { if (ts > Number(getMeta("seen:" + chatId) || 0)) setMeta("seen:" + chatId, ts); };
/** WhatsApp's unread count, minus the messages already looked at in the tracker. */
export function unreadHere(chatId, waUnread) {
  if (!waUnread) return 0;
  const seen = Number(getMeta("seen:" + chatId) || 0);
  if (!seen) return waUnread;
  return Math.min(waUnread, stmts.incomingSince.get(chatId, seen).n);
}
export const stats = () => stmts.stats.get();
export const messagesSince = (ts) => stmts.todayCount.get(ts).n;
export const lastMessage = () => stmts.lastMessage.get();
export function wipeAll() {
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM history; DELETE FROM items; DELETE FROM messages; DELETE FROM meta WHERE key LIKE 'noreply:%' OR key = 'last_backfill_ts';");
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
export const lastMessagePerChat = () => stmts.lastMessagePerChat.all();
export const chatSummaries = () => stmts.chatSummaries.all();
/** The newest message saved for one chat (for the chat list's preview line), or undefined. */
export const newestInChat = (chatId) => stmts.newestInChat.get(chatId);
// Status updates are stored under one id; sender holds the poster's WhatsApp id.
const statusRows = db.prepare(
  `SELECT m.*, md.status AS media_status, md.mimetype AS media_mime, md.filename AS media_filename, md.size AS media_size, md.error AS media_error, (md.thumb IS NOT NULL) AS media_thumb
     FROM messages m LEFT JOIN media md ON md.msg_id = m.id WHERE m.chat_id = 'status@broadcast' AND m.from_me = 0 ORDER BY m.ts`,
);
export const allStatuses = () => statusRows.all();
/** Delete every stored status whose id is not in liveIds (gone from WhatsApp). Returns the removed rows with their media info. */
export function forgetStatusesExcept(liveIds) {
  const live = new Set(liveIds);
  const gone = db.prepare(
    `SELECT m.id, md.path AS media_path, md.thumb AS media_thumb FROM messages m LEFT JOIN media md ON md.msg_id = m.id WHERE m.chat_id = 'status@broadcast'`,
  ).all().filter((r) => !live.has(r.id));
  if (!gone.length) return [];
  db.exec("BEGIN");
  try {
    for (const r of gone) { stmts.deleteMedia.run(r.id); stmts.forgetMessage.run(r.id); }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return gone;
}
export const getPhone = (chatId) => stmts.getPhone.get(chatId);
export const setPhone = (chatId, phone) => stmts.setPhone.run(chatId, phone ?? null);
export const chatByPhone = (digits) => stmts.chatByPhone.get(digits)?.chat_id || null;
/** Israeli numbers as +972 5X-XXX-XXXX / +972 X-XXX-XXXX; anything else as +digits. */
export function fmtPhone(digits) {
  if (!digits) return "";
  if (digits.startsWith("972")) {
    const local = digits.slice(3);
    if (local.length === 9) return `+972 ${local.slice(0, 2)}-${local.slice(2, 5)}-${local.slice(5)}`;
    if (local.length === 8) return `+972 ${local.slice(0, 1)}-${local.slice(1, 4)}-${local.slice(4)}`;
  }
  if (digits.startsWith("1") && digits.length === 11) return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  return "+" + digits;
}
export const noReplyItemForMsg = (msgId) => stmts.noReplyItemForMsg.get(msgId);
export function closeNoReply(chatId, detail = "they replied") {
  let n = 0;
  for (const row of stmts.openNoReplyForChat.all(chatId)) { setStatus(row.id, "done", detail); n++; }
  return n;
}
