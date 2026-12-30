// The single-copy lock, the exact "this folder's Chrome" match and the reconnect pacing. No Chrome, no WhatsApp.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireLock, releaseLock, matchProfileProcesses, profileChromePids, ReconnectPolicy, pidAlive } from "../src/lifecycle.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tracker-lock-"));

test("first copy takes the lock, a second live copy is refused", () => {
  const f = path.join(tmp(), "tracker.pid");
  assert.deepEqual(acquireLock(f, process.pid), { ok: true });
  assert.equal(fs.readFileSync(f, "utf8"), String(process.pid));
  // another process asking while we (alive) hold it
  const r = acquireLock(f, 999_999);
  assert.equal(r.ok, false);
  assert.equal(r.pid, process.pid);
});

test("a lock left by a copy that is gone is replaced", async () => {
  const f = path.join(tmp(), "tracker.pid");
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => child.on("exit", r));
  assert.equal(pidAlive(child.pid), false);
  fs.writeFileSync(f, String(child.pid));
  assert.deepEqual(acquireLock(f, process.pid), { ok: true });
  assert.equal(fs.readFileSync(f, "utf8"), String(process.pid));
});

test("releasing removes only our own lock", () => {
  const f = path.join(tmp(), "tracker.pid");
  fs.writeFileSync(f, String(process.pid));
  releaseLock(f, 12345);
  assert.ok(fs.existsSync(f), "someone else's lock stays");
  releaseLock(f, process.pid);
  assert.ok(!fs.existsSync(f));
});

test("only Chrome on exactly this folder's profile matches", () => {
  const CH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const p1 = "/Users/x/Desktop/appointment tracker/data/whatsapp-session/session";
  const p2 = "/Users/x/Desktop/appointment tracker - phone 2/data/whatsapp-session/session";
  const ps = [
    `  101 ${CH} --headless=new --user-data-dir=${p1} --remote-debugging-port=0`,
    `  102 ${CH} --headless=new --user-data-dir=${p2} --remote-debugging-port=0`,
    `  103 ${CH}`,                                                   // the user's own Chrome
    `  104 ${CH} --user-data-dir=${p1}-old`,                         // a different folder that starts the same
    `  105 /opt/homebrew/bin/node /Users/x/Desktop/appointment tracker/src/index.js --user-data-dir=${p1}`, // not Chrome
    `  106 ${CH} --user-data-dir=${p1}`,                             // at the end of the command
    `  107 ${CH} --user-data-dir=/Users/x/Desktop/appointment tracker/.claude/worktrees/w/.test-data/run-1/profile`,
  ].join("\n");
  assert.deepEqual(matchProfileProcesses(ps, p1), [101, 106]);
  assert.deepEqual(matchProfileProcesses(ps, p2), [102]);
});

test("a Chrome in a Hebrew-named folder is found even when the tracker has no LANG (started from the Desktop app)", async () => {
  const profile = path.join(tmp(), "כל הדברים ", "session");
  // a stand-in process whose command line looks like the hidden Chrome's
  const fake = spawn("/bin/bash", ["-c", `exec -a "chrome --user-data-dir=${profile}" sleep 30`], { stdio: "ignore" });
  const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LC_CTYPE: process.env.LC_CTYPE };
  for (const k of Object.keys(saved)) delete process.env[k];
  try {
    let pids = [];
    for (let i = 0; i < 20 && !pids.length; i++) { await new Promise((r) => setTimeout(r, 100)); pids = await profileChromePids(profile); }
    assert.deepEqual(pids, [fake.pid]);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    fake.kill("SIGKILL");
  }
});

test("reconnect waits 5 s, doubling up to 5 min, and gives up after 10 in a row", () => {
  const p = new ReconnectPolicy();
  const delays = [];
  for (let i = 0; i < 10; i++) { delays.push(p.delay() / 1000); p.failed(); }
  assert.deepEqual(delays, [5, 10, 20, 40, 80, 160, 300, 300, 300, 300]);
  assert.equal(p.gaveUp, true);
  p.succeeded();
  assert.equal(p.gaveUp, false);
  assert.equal(p.delay(), 5000);
});
