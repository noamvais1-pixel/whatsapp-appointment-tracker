/**
 * Self-update: once a day (and on demand) look at the project's GitHub repository. If a newer
 * version was published, pull it, reinstall dependencies (which re-applies the WhatsApp library
 * patches) and restart the tracker cleanly. Nothing happens when the local copy has uncommitted
 * changes - those are never overwritten.
 */
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { ROOT, config } from "./config.js";
import { state } from "./whatsapp.js";
import { busy } from "./processor.js";

// Started from the Desktop app, PATH has no /opt/homebrew/bin, so npm (which sits next to node) is not found
const PATH = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(":");
const run = (cmd, args, timeout = 120000) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: ROOT, timeout, env: { ...process.env, PATH, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split("\n").pop())) : resolve(stdout.trim()),
    ),
  );

export const updState = {
  enabled: config.autoUpdate,
  lastCheckAt: null,
  lastResult: null,      // "up-to-date" | "updated" | "local-changes" | "error" | "postponed"
  lastError: null,
  current: null,         // short commit id running now
  available: null,       // short commit id waiting on GitHub, if any
  updatedAt: null,
};

let running = false;
let bootCommit = null; // the version this process is running; an update that was pulled but never restarted differs

/** Check GitHub; apply the update when there is one and it is safe to restart. */
export async function checkForUpdates({ apply = true } = {}) {
  if (!updState.enabled || running) return updState;
  running = true;
  try {
    updState.lastCheckAt = Date.now();
    updState.current = await run("git", ["rev-parse", "--short", "HEAD"]);
    bootCommit ??= updState.current;
    await run("git", ["fetch", "--quiet", "origin", "main"], 90000);
    const remote = await run("git", ["rev-parse", "--short", "origin/main"]);
    const behind = Number(await run("git", ["rev-list", "--count", "HEAD..origin/main"]));
    updState.available = behind > 0 ? remote : null;
    const pulledEarlier = behind === 0 && updState.current !== bootCommit;
    if (behind === 0 && !pulledEarlier) { updState.lastResult = "up-to-date"; updState.lastError = null; return updState; }

    const dirty = await run("git", ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty) {
      updState.lastResult = "local-changes";
      updState.lastError = "יש שינויים מקומיים שלא נשמרו ב-GitHub, לכן העדכון לא הופעל";
      console.warn("[update] new version available but local changes present - not updating");
      return updState;
    }
    if (!apply) { updState.lastResult = "available"; return updState; }
    if (state.backfill || busy) {
      updState.lastResult = "postponed";
      console.log("[update] new version available; will apply once the app is idle");
      setTimeout(() => checkForUpdates(), 10 * 60_000);
      return updState;
    }

    console.log(`[update] updating ${updState.current} -> ${remote}`);
    if (!pulledEarlier) await run("git", ["pull", "--ff-only", "--quiet", "origin", "main"], 120000);
    await run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], 600000);
    updState.lastResult = "updated";
    updState.updatedAt = Date.now();
    updState.lastError = null;
    console.log("[update] installed; restarting in 5 seconds");
    // A detached helper relaunches the tracker after this process has quit cleanly.
    // It waits (up to 60 s) for this copy to finish closing Chrome and release its lock, or the new copy would refuse to start.
    spawn("/bin/bash", ["-c", `sleep 6; for i in $(seq 1 60); do kill -0 ${process.pid} 2>/dev/null || break; sleep 1; done; /bin/bash "${ROOT}/launch.sh" --no-open`], { detached: true, stdio: "ignore", cwd: ROOT }).unref();
    setTimeout(async () => { try { (await import("./index.js")).shutdown(); } catch { process.exit(0); } }, 5000);
    return updState;
  } catch (e) {
    updState.lastResult = "error";
    updState.lastError = String(e.message).slice(0, 160);
    console.warn("[update] check failed:", updState.lastError);
    return updState;
  } finally {
    running = false;
  }
}

export function startUpdater() {
  if (!updState.enabled) return;
  run("git", ["rev-parse", "--short", "HEAD"]).then((c) => (bootCommit ??= c), () => {});
  setTimeout(() => checkForUpdates(), 3 * 60_000);                  // shortly after start
  setInterval(() => checkForUpdates(), config.autoUpdateHours * 3600_000);
}
