// Keeps this copy of the tracker from fighting with another copy over the same WhatsApp login, and
// makes sure the hidden Chrome it starts never outlives it.
//
// - One copy per project folder: a lock file (data/tracker.pid) holds the PID of the running copy.
//   A second copy sees a live PID there and exits before it starts Chrome.
// - Each folder's hidden Chrome is found by its exact profile folder (--user-data-dir=<data>/whatsapp-session/session),
//   so the user's own Chrome, the other phone's Chrome and test Chromes are never touched.
// - Reconnects wait longer after each failure (5 s doubling to 5 min) and stop after too many in a row.
//
// Nothing here imports config.js, so the tests can use it with temporary folders.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; } // EPERM: it exists but belongs to someone else
}

/**
 * Take the lock for this folder. Returns { ok: true } or { ok: false, pid } when another live copy holds it.
 * A lock left behind by a copy that is no longer running is replaced.
 */
export function acquireLock(lockFile, pid = process.pid) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx"); // fails if the file exists: two copies starting together can't both win
      fs.writeSync(fd, String(pid));
      fs.closeSync(fd);
      return { ok: true };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const other = Number(String(safeRead(lockFile)).trim());
    if (other === pid) return { ok: true };
    if (pidAlive(other)) return { ok: false, pid: other };
    try { fs.unlinkSync(lockFile); } catch {} // stale: that copy is gone
  }
  return { ok: false, pid: null };
}

/** Remove the lock, but only if it is ours. */
export function releaseLock(lockFile, pid = process.pid) {
  if (Number(String(safeRead(lockFile)).trim()) === pid) {
    try { fs.unlinkSync(lockFile); } catch {}
  }
}

function safeRead(f) { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } }

/** The --user-data-dir that whatsapp-web.js's LocalAuth gives Chrome for this auth folder. */
export const profileDirFor = (authDir) => path.join(authDir, "session");

/**
 * Pick the Chrome processes that use exactly this profile folder out of `ps -axo pid=,command=` output.
 * Exact means the folder name is followed by a space or the end of the command, so
 * ".../appointment tracker/data/..." never matches ".../appointment tracker - phone 2/data/...".
 */
export function matchProfileProcesses(psOutput, profileDir) {
  const flag = `--user-data-dir=${profileDir}`;
  const pids = [];
  for (const line of String(psOutput).split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2];
    if (!/Google Chrome|Chromium|chrome/i.test(cmd)) continue;
    const i = cmd.indexOf(flag);
    if (i < 0) continue;
    const after = cmd[i + flag.length];
    if (after === undefined || after === " ") pids.push(Number(m[1]));
  }
  return pids;
}

// Started from the Desktop app the tracker has no LANG, and ps then prints every non-English letter of a path
// as an escape code ("M-WM-^[..."). The project sits in a Hebrew-named folder, so its Chrome was never found,
// never closed, and each reconnect opened a second Chrome on the same profile and hung (2026-12-30).
const psList = () => new Promise((resolve) =>
  execFile("ps", ["-axo", "pid=,command="], { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "en_US.UTF-8" } },
    (err, out) => resolve(err ? "" : out)));

export async function profileChromePids(profileDir) {
  return matchProfileProcesses(await psList(), profileDir).filter((p) => p !== process.pid);
}

/**
 * Close every Chrome that uses this profile folder: ask politely, give it `graceMs` to finish writing
 * (a hard kill while it saves can lose the WhatsApp login), then force it. Then clear Chrome's lock files.
 */
export async function closeProfileChrome(profileDir, { graceMs = 30_000, log = console } = {}) {
  let pids = await profileChromePids(profileDir);
  if (pids.length) {
    log.warn?.(`[chrome] closing ${pids.length} hidden Chrome process(es) left on this folder's WhatsApp profile`);
    for (const p of pids) { try { process.kill(p, "SIGTERM"); } catch {} }
    const until = Date.now() + graceMs;
    while (Date.now() < until && (pids = (await profileChromePids(profileDir))).length) await sleep(500);
    if (pids.length) {
      log.warn?.(`[chrome] hidden Chrome did not quit within ${Math.round(graceMs / 1000)} s - forcing it`);
      for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch {} }
      await sleep(1000);
    }
  }
  clearChromeLocks(profileDir);
  return pids.length === 0;
}

/** Chrome's own "profile in use" markers. Only safe to remove once no Chrome uses the folder. */
export function clearChromeLocks(profileDir) {
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { fs.rmSync(path.join(profileDir, f), { force: true }); } catch {}
  }
}

/**
 * When to retry after failures in a row: 5 s, 10 s, 20 s ... up to 5 min. After `maxFailures`
 * reconnects in a row that never got back to "ready", stop retrying (gaveUp) until a manual restart.
 */
export class ReconnectPolicy {
  constructor({ baseMs = 5000, maxMs = 5 * 60_000, maxFailures = 10 } = {}) {
    Object.assign(this, { baseMs, maxMs, maxFailures });
    this.failures = 0;
    this.gaveUp = false;
  }
  /** How long to wait before the next reconnect. */
  delay() { return Math.min(this.baseMs * 2 ** this.failures, this.maxMs); }
  /** A reconnect started and did not (yet) reach "ready". Returns true if we should stop retrying now. */
  failed() {
    this.failures++;
    if (this.failures >= this.maxFailures) this.gaveUp = true;
    return this.gaveUp;
  }
  succeeded() { this.failures = 0; this.gaveUp = false; }
  reset() { this.succeeded(); }
}
