import { GoogleGenAI } from "@google/genai";
import fs from "node:fs";
import { z } from "zod";
import { config } from "./config.js";
import * as store from "./db.js";
import { tr } from "./i18n.js";

let ai = null;
const client = () => (ai ??= new GoogleGenAI({ apiKey: config.geminiKey }));

// Validates what Gemini returns before it touches the database.
const ItemSchema = z.object({
  action: z.enum(["create", "update", "cancel", "done"]),
  existing_id: z.number().nullable(),
  type: z.enum(["meeting", "call", "follow_up"]),
  title: z.string().min(1),
  who: z.string().nullable(),
  when_iso: z.string().nullable(),
  all_day: z.boolean(),
  when_text: z.string().nullable(),
  location: z.string().nullable(),
  notes: z.string().nullable(),
  confidence: z.enum(["high", "medium", "low"]),
  time_zone: z.enum(["mine", "theirs"]).nullable().optional(),
  source_msg_id: z.string(),
  source_quote: z.string(),
});
const OutputSchema = z.object({ items: z.array(ItemSchema) });

// Same shape, written as JSON Schema for Gemini's structured output.
const nullable = (type, description) => ({ type: [type, "null"], description });
const RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["create", "update", "cancel", "done"] },
          existing_id: nullable("integer", "id of an existing open item this refers to; null for create"),
          type: { type: "string", enum: ["meeting", "call", "follow_up"] },
          title: { type: "string", description: "short, specific, e.g. 'Dentist appointment' or 'Send Dana the contract'" },
          who: nullable("string", "the other person/company involved"),
          when_iso: nullable("string", "local date-time as YYYY-MM-DDTHH:MM, or YYYY-MM-DD if only the day is known, or null if no date at all"),
          all_day: { type: "boolean", description: "true when only a day is known, no time" },
          when_text: nullable("string", "how the timing was phrased in the chat"),
          location: nullable("string"),
          notes: nullable("string", "anything useful: what to bring, agenda, what was promised"),
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          time_zone: nullable("string", "'theirs' when when_iso is the other person's local time (see the time zone rule), 'mine' when it is Me's; null when there is no time"),
          source_msg_id: { type: "string", description: "id of the message that established this" },
          source_quote: { type: "string", description: "the exact message text this came from, trimmed" },
        },
        required: ["action", "existing_id", "type", "title", "who", "when_iso", "all_day", "when_text", "location", "notes", "confidence", "time_zone", "source_msg_id", "source_quote"],
      },
    },
  },
  required: ["items"],
};

const SYSTEM = `You read WhatsApp conversations for one person ("Me") and keep their appointment tracker up to date.

Extract only things that are real commitments involving Me:
- meeting: an in-person or video appointment/meeting with a set or approximate time (doctor, client, coffee, school, viewing, delivery window, etc.)
- call: a phone/video call that was agreed or requested ("call me tomorrow", "let's talk at 4", "I'll ring you after lunch")
- follow_up: something Me promised to do or needs to chase, or something the other side promised Me that should be checked on ("I'll send you the quote", "let me know by Friday", "remind me to pay", "waiting on your confirmation")

Rules:
- Use the existing open items list to avoid duplicates. If new messages reschedule, confirm, cancel or complete an existing item, return action update/cancel/done with its existing_id instead of creating a new one. A mere "ok"/"great" confirming an item that already exists needs no output.
- Resolve relative dates ("tomorrow", "next Tuesday", "in two weeks") using the timestamp of the message that said it and the given timezone. If ambiguous, pick the most likely and set confidence to medium or low.
- Ignore small talk, jokes, past events already over, forwarded marketing, and vague "we should catch up sometime" unless a concrete time or promise is attached.
- A single message can produce several items. Both sides' messages count: something the other person will do for Me is a follow_up to check on.
- Attachments: some messages are images or files. Small previews of images are attached to this request, labelled IMG1, IMG2... matching the [IMG1] tags in the message list. Look at them: a screenshot of a bank transfer / payment confirmation, a signed form, a receipt, or the document someone asked for usually means the related follow-up is DONE (Me sent the proof, or they sent what Me was waiting for). Use action "done" with the existing_id in that case. A photo unrelated to any open item is just ignored.
- A file (PDF etc.) or image from Me sent shortly after someone gave bank details or asked Me to send something is very likely the thing they asked for - treat the follow-up as done unless the text says otherwise.
- A time that one side only PROPOSED ("are you free today at 13:00?", "let's talk this evening") and the other side never confirmed is tentative: set confidence to "low" and start the notes with "${tr("מוצע, לא אושר", "Proposed, not confirmed")}". If the proposal was answered with a different time, use the agreed time.
- A LATE yes is also tentative. When Me accepts a proposed time only after a long silence (roughly 12 hours or more after the proposal, or with an apology for answering late), or after that time has already passed in Me's timezone, the other side may no longer be available: unless the other side has replied since and confirmed, set confidence to "low" and the notes MUST begin with the words "${tr("ממתין לאישור", "Waiting for confirmation")}" followed by who needs to confirm (e.g. "${tr("ממתין לאישור של דנה - ענית באיחור", "Waiting for confirmation from Dana - you answered late")}"). Never write "confirmed" in the notes for such an item.
- An existing item whose notes start with "${tr("מוצע, לא אושר", "Proposed, not confirmed")}" or "${tr("ממתין לאישור", "Waiting for confirmation")}" (or whose confidence is "low") is still unconfirmed. When the new messages confirm it (the other side says yes/great/see you then, or both sides clearly agree), return action "update" with its existing_id, confidence "high" and notes WITHOUT that opening phrase. This is the one case where a short "ok" does need output.
- Time zones: the prompt may say the other person is in a different time zone than Me (from their phone number). A time THEY propose or write is then normally in their own local time unless the chat says otherwise ("your time", "Israel time", "שעון ישראל"). Do NOT convert it yourself: write when_iso exactly as they said it (their wall-clock time), set time_zone to "theirs", and put the original wording with their zone in when_text, e.g. "Thursday 12:30 their time (New York)". The program converts it. A time Me proposes is Me's: time_zone "mine". When Me simply agrees to their time ("12:30 works"), it is still "theirs". An existing item's when_iso is already in Me's timezone; if its when_text shows it was their time taken without conversion (the existing when_iso hour equals the hour they said), return an "update" with their wall-clock time and time_zone "theirs". A hint that a time is in their zone: Me accepts it at a moment when that hour has already passed in Me's timezone. Without a time zone line in the prompt, time_zone is "mine".
- Titles are short and specific. Notes hold the detail. Do not invent details not in the messages.
- Return an empty items list when there is nothing actionable.
- Write title, notes, when_text and location in ${tr("Hebrew", "English")} (keep people's and business names as they appear in the chat).
- Respond with JSON only, matching the provided schema.`;

function fmtTs(ts, tz) {
  return new Date(ts * 1000).toLocaleString("en-US", {
    timeZone: tz, weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function renderMessages(msgs, tz, tags = new Map()) {
  return msgs
    .map((m) => `[${m.id}] ${fmtTs(m.ts, tz)} | ${m.from_me ? "Me" : m.sender || "Them"}: ${m.body.replace(/\s+/g, " ").trim()}${tags.has(m.id) ? ` [${tags.get(m.id)}]` : ""}`)
    .join("\n");
}

// Small previews of images in this batch (the thumbnails WhatsApp ships with the message, or the
// downloaded file if the user fetched it). Nothing is downloaded for this; cap keeps the request small.
const MAX_IMAGES = 4;
function imageParts(msgs) {
  const parts = [];
  const tags = new Map();
  for (const m of msgs) {
    if (parts.length >= MAX_IMAGES || m.media_type !== "image") continue;
    const row = store.getMedia(m.id);
    if (!row || !row.path || !fs.existsSync(row.path)) continue;
    try {
      const buf = fs.readFileSync(row.path);
      if (buf.length > 600 * 1024) continue;
      const tag = `IMG${parts.length + 1}`;
      tags.set(m.id, tag);
      parts.push({ text: `${tag}:` }, { inlineData: { mimeType: row.mimetype || "image/jpeg", data: buf.toString("base64") } });
    } catch {}
  }
  return { parts, tags };
}

// Free-tier keys allow only a few requests per minute, so space calls out.
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const slot = Math.max(nextSlot, now);   // reserve the next free slot before waiting, so parallel callers queue up
  nextSlot = slot + config.geminiMinIntervalMs;
  if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
}

function retryHintMs(e) {
  const m = String(e?.message || e).match(/retry in ([\d.]+)s/i);
  return m ? Math.min(Number(m[1]) * 1000 + 500, 90_000) : null;
}

function isTransient(e) {
  const msg = String(e?.message || e);
  const status = e?.status ?? e?.code ?? msg.match(/"code":\s*(\d{3})/)?.[1];
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|UND_ERR|high demand|UNAVAILABLE/i.test(msg)
    || [429, 500, 502, 503, 504].includes(Number(status));
}

// Retries network blips, rate limits and server errors; gives up on anything else (bad key, bad request).
async function withRetry(fn, attempts = 4) {
  const delays = [2000, 5000, 12000];
  for (let i = 0; ; i++) {
    try {
      await throttle();
      return await fn();
    } catch (e) {
      const cause = e?.cause ? ` [${e.cause.code || e.cause.name || ""} ${String(e.cause.message || "").slice(0, 60)}]` : "";
      const msg = String(e?.message || e) + cause;
      if (!isTransient(e) || i >= attempts - 1) throw e;
      const wait = retryHintMs(e) ?? delays[Math.min(i, delays.length - 1)];
      console.warn(`[extract] ${msg.slice(0, 80)} - retrying in ${wait / 1000}s (${i + 1}/${attempts - 1})`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

const CALL_TIMEOUT_MS = 90_000;
const withDeadline = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("fetch failed [timeout after 90s]"), { code: "ETIMEDOUT" })), ms))]);

async function generate({ system, prompt, schema, extraParts = [] }) {
  const contents = extraParts.length ? [{ role: "user", parts: [{ text: prompt }, ...extraParts] }] : prompt;
  const call = (model) =>
    withDeadline(
      client().models.generateContent({
        model,
        contents,
        config: { systemInstruction: system, responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0.2, httpOptions: { timeout: CALL_TIMEOUT_MS } },
      }),
      CALL_TIMEOUT_MS + 5000,
    );
  try {
    return await withRetry(() => call(config.geminiModel));
  } catch (e) {
    if (!isTransient(e) || !config.geminiFallbackModel || config.geminiFallbackModel === config.geminiModel) throw e;
    console.warn(`[extract] ${config.geminiModel} unavailable, using ${config.geminiFallbackModel} for this request`);
    return await withRetry(() => call(config.geminiFallbackModel), 2);
  }
}

const JUDGE_SYSTEM = `You help one person ("Me") who runs a small business decide whether an unanswered WhatsApp conversation needs a follow-up.
You are shown the recent messages of one chat. Me sent the last message and the other side has not replied since.

Say needs_follow_up = true when the silence leaves something hanging that matters to Me:
- Me asked a question, requested a decision, confirmation, payment, document, or details, and got no answer
- Me sent a quote, offer, appointment proposal, or invitation that the other side never confirmed or declined
- Me is waiting on the other side to do something they said they would do
- Me promised to check, get back to them, send something, or call ("I'll check", "בבדיקה", "אחזור אליך") and the chat shows no sign that Me did - then Me owes them the follow-up

Say needs_follow_up = false when:
- the conversation reached a natural end (thanks, confirmations, goodbyes, "see you then", "sent", "done")
- Me's last message was purely informational, a reminder that needs no reply, a greeting, or a broadcast/marketing message
- the other side already answered the substance earlier and Me just added a closing remark
- the chat is with an automated bot/system, a delivery notice, or a one-way notification number

Be practical: reminders that are not really needed are annoying. When unsure, lean towards false unless money, an appointment, or a customer decision is at stake.
title: a short reminder Me can act on, in ${tr("Hebrew", "English")}, e.g. ${tr(`"לחזור לדנה בקשר להצעת המחיר" or "לבדוק עם דנה לגבי השכרת הכיתה"`, `"Get back to Dana about the price quote" or "Check with Dana about renting the classroom"`)}. reason: one sentence in ${tr("Hebrew", "English")}. Respond with JSON only.`;

const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    needs_follow_up: { type: "boolean" },
    reason: { type: "string" },
    title: { type: "string" },
    urgency: { type: "string", enum: ["high", "medium", "low"] },
  },
  required: ["needs_follow_up", "reason", "title", "urgency"],
};

/** Decide from context whether an unanswered chat needs a follow-up. */
export async function judgeFollowUp({ chatName, msgs, existingItems = [] }) {
  const tz = config.timezone;
  const existingText = existingItems?.length
    ? existingItems.map((i) => `- ${i.title}${i.when_iso ? ` (${i.when_iso})` : ""}`).join("\n")
    : "(none)";
  const prompt = `Chat: ${chatName}
Timezone: ${tz}
Current time: ${fmtTs(Math.floor(Date.now() / 1000), tz)}

Reminders that ALREADY exist for this chat (do not create another one for the same thing - answer needs_follow_up=false and say which one covers it):
${existingText}

Recent messages (oldest first; the last one is from Me and has had no reply):
${renderMessages(msgs, tz)}`;
  const response = await generate({ system: JUDGE_SYSTEM, prompt, schema: JUDGE_SCHEMA });
  if (!response.text) return null;
  try {
    const v = JSON.parse(response.text);
    if (typeof v.needs_follow_up !== "boolean") return null;
    return v;
  } catch {
    return null;
  }
}

// Main time zone for an international dialing prefix (longest prefix wins). For countries with
// several zones this is the most populated one; the prompt says it is a guess.
const PREFIX_TZ = [
  ["1", "America/New_York"], ["44", "Europe/London"], ["353", "Europe/Dublin"], ["33", "Europe/Paris"], ["32", "Europe/Brussels"],
  ["31", "Europe/Amsterdam"], ["49", "Europe/Berlin"], ["41", "Europe/Zurich"], ["43", "Europe/Vienna"], ["39", "Europe/Rome"],
  ["34", "Europe/Madrid"], ["351", "Europe/Lisbon"], ["36", "Europe/Budapest"], ["48", "Europe/Warsaw"], ["420", "Europe/Prague"],
  ["40", "Europe/Bucharest"], ["380", "Europe/Kyiv"], ["7", "Europe/Moscow"], ["30", "Europe/Athens"], ["90", "Europe/Istanbul"],
  ["972", "Asia/Jerusalem"], ["971", "Asia/Dubai"], ["91", "Asia/Kolkata"], ["86", "Asia/Shanghai"], ["81", "Asia/Tokyo"],
  ["61", "Australia/Sydney"], ["64", "Pacific/Auckland"], ["27", "Africa/Johannesburg"], ["52", "America/Mexico_City"],
  ["54", "America/Argentina/Buenos_Aires"], ["55", "America/Sao_Paulo"], ["56", "America/Santiago"], ["57", "America/Bogota"],
];
const offsetMin = (tz, at) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(at).map((x) => [x.type, x.value]));
  return Math.round((Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(at / 60000) * 60000) / 60000);
};

/** [phone, prefix, zone] for a one-to-one chat whose number points to a known country; else null. */
function zoneFor(chatId) {
  if (!chatId || chatId.endsWith("@g.us")) return null;
  const phone = store.getPhone(chatId)?.phone || (/^\d+@c\.us$/.test(chatId) ? chatId.split("@")[0] : null);
  if (!phone) return null;
  const hit = PREFIX_TZ.filter(([p]) => phone.startsWith(p)).sort((a, b) => b[0].length - a[0].length)[0];
  return hit ? [phone, ...hit] : null;
}

/** "YYYY-MM-DDTHH:MM" as a wall-clock time in fromTz -> the same moment as a wall-clock time in toTz. */
export function convertWall(iso, fromTz, toTz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || "");
  if (!m) return iso;
  const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
  let at = guess - offsetMin(fromTz, guess) * 60000;
  at = guess - offsetMin(fromTz, at) * 60000; // second pass settles a DST change between guess and result
  const local = new Date(at + offsetMin(toTz, at) * 60000).toISOString();
  return local.slice(0, 16);
}

/** One line for the prompt when a one-to-one chat's phone number points to another time zone than Me's. */
export function zoneHint(chatId, tz = config.timezone, at = Date.now()) {
  const z = zoneFor(chatId);
  if (!z) return null;
  const [phone, ...hit] = z;
  const diff = offsetMin(hit[1], at) - offsetMin(tz, at);
  if (diff === 0) return null;
  const h = Math.abs(diff) / 60;
  const city = hit[1].split("/").pop().replace(/_/g, " ");
  return `The other person's phone number is +${phone}, so they are probably in time zone ${hit[1]} (${city})${hit[0] === "1" ? " - a guess: North America has several zones, the chat may say otherwise" : ""}. `
    + `Their local time is currently ${h} hour${h === 1 ? "" : "s"} ${diff < 0 ? "behind" : "ahead of"} Me (${fmtTs(Math.floor(at / 1000), hit[1])} for them).`;
}

export async function extractItems({ chatName, chatId, contextMsgs, newMsgs, existingItems }) {
  const tz = config.timezone;
  const zone = zoneHint(chatId, tz);
  const { parts, tags } = imageParts(newMsgs);
  const now = fmtTs(Math.floor(Date.now() / 1000), tz);
  const existing = existingItems.length
    ? JSON.stringify(existingItems.map((i) => ({ id: i.id, type: i.type, title: i.title, who: i.who, when_iso: i.when_iso, when_text: i.when_text, notes: i.notes, confidence: i.confidence })))
    : "(none)";

  const prompt = `Chat: ${chatName}
Timezone: ${tz}
Current time: ${now}${zone ? `\nTIME ZONE OF THE OTHER PERSON: ${zone}` : ""}

Existing OPEN items already tracked for this chat:
${existing}

Earlier messages (already processed, for context only - do not extract from these):
${contextMsgs.length ? renderMessages(contextMsgs, tz) : "(none)"}

NEW messages to process:
${renderMessages(newMsgs, tz, tags)}`;

  const response = await generate({ system: SYSTEM, prompt, schema: RESPONSE_JSON_SCHEMA, extraParts: parts });

  const text = response.text;
  if (!text) {
    const reason = response.candidates?.[0]?.finishReason || response.promptFeedback?.blockReason || "empty response";
    console.warn(`[extract] no output for chat "${chatName}" (${reason}); skipping`);
    return [];
  }
  let parsed;
  try {
    parsed = OutputSchema.parse(JSON.parse(text));
  } catch (e) {
    console.warn(`[extract] unusable output for chat "${chatName}": ${e.message.split("\n")[0]}; skipping`);
    return [];
  }
  // Times said in the other person's zone are converted to Me's here, not by the model.
  const theirs = zone ? zoneFor(chatId)?.[2] : null;
  for (const it of parsed.items) {
    if (theirs && it.time_zone === "theirs" && !it.all_day && /T\d{2}:\d{2}/.test(it.when_iso || "")) it.when_iso = convertWall(it.when_iso, theirs, tz);
  }
  return parsed.items;
}
