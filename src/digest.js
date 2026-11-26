import { config } from "./config.js";
import * as store from "./db.js";
import { tr } from "./i18n.js";

const DAY = 86400000;

export function localDateKey(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: config.timezone }); // YYYY-MM-DD
}

export function fmtWhen(it) {
  if (!it.when_iso) return it.when_text || tr("בלי תאריך", "No date");
  const [date, time] = it.when_iso.split("T");
  const d = new Date(date + "T12:00:00");
  const day = d.toLocaleDateString(tr("he-IL", "en-GB"), { weekday: "short", day: "numeric", month: "short" });
  return time && !it.all_day ? `${day} ${time}` : day;
}

export function buildDigest(now = new Date()) {
  const today = localDateKey(now);
  const weekEnd = localDateKey(new Date(now.getTime() + 7 * DAY));
  const all = store.openItems();
  const items = all.filter((it) => !store.isTentative(it));
  const waiting = all.filter((it) => store.isTentative(it) && (!it.when_iso || it.when_iso.slice(0, 10) >= today));
  const key = (it) => (it.when_iso || "").slice(0, 10);
  const icon = { meeting: "📅", call: "📞", follow_up: "✅" };
  const line = (it) => `${icon[it.type]} ${fmtWhen(it)} - ${it.title}${it.who ? ` (${it.who})` : ""}`;

  const overdue = items.filter((it) => key(it) && key(it) < today);
  const todays = items.filter((it) => key(it) === today);
  const week = items.filter((it) => key(it) > today && key(it) <= weekEnd);
  const undated = items.filter((it) => !key(it) && it.type === "follow_up");

  const dateText = now.toLocaleDateString(tr("he-IL", "en-GB"), { weekday: "long", day: "numeric", month: "long", timeZone: config.timezone });
  const parts = [tr(`*סדר היום ל${dateText}*`, `*Agenda for ${dateText}*`)];
  parts.push(todays.length ? `\n*${tr("היום", "Today")}*\n${todays.map(line).join("\n")}` : tr("\n*היום*\nאין כלום מתוכנן.", "\n*Today*\nNothing planned."));
  if (overdue.length) parts.push(`\n*${tr("באיחור / לא סומן כבוצע", "Overdue / not marked done")}*\n${overdue.map(line).join("\n")}`);
  if (week.length) parts.push(`\n*${tr("7 הימים הקרובים", "Next 7 days")}*\n${week.map(line).join("\n")}`);
  if (waiting.length) parts.push(`\n*${tr("ממתין לאישור (לא בסדר היום)", "Waiting for confirmation (not in the agenda)")}*\n${waiting.map((it) => `⏳ ${line(it).slice(line(it).indexOf(" ") + 1)}`).join("\n")}`);
  if (undated.length) parts.push(`\n*${tr("מעקבים בלי תאריך", "Follow-ups with no date")}*\n${undated.map(line).join("\n")}`);
  return parts.join("\n");
}

if (process.argv[1] && process.argv[1].endsWith("digest.js")) {
  console.log(buildDigest().replace(/\*/g, ""));
}
