// src/whatsapp.js with a fake WhatsApp client: never two clients at once, the old one is closed before a
// new one starts, reconnects stop after repeated failures, and quitting closes the client.
// whatsapp-web.js is replaced, so puppeteer is never loaded and no Chrome can start.
// Run with: npm test   (needs --experimental-test-module-mocks, which the script passes)
import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

// Never the live data/ folder: a fresh temporary one for the database and the (fake) login.
process.env.TRACKER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-test-"));
process.env.NOTIFY = "false";
process.env.CALENDAR_SYNC = "false"; // never the Mac Calendar
process.env.AUTO_UPDATE = "false";
// (the fake client never emits "ready": that would run the real linked-phone setup - calls, calendar, backfill)
process.on("exit", () => fs.rmSync(process.env.TRACKER_DATA_DIR, { recursive: true, force: true }));

const events = [];
let made = 0;
class FakeClient extends EventEmitter {
  constructor() { super(); this.n = ++made; this.alive = true; events.push(`create ${this.n}`); }
  async initialize() { events.push(`init ${this.n}`); }
  async destroy() { this.alive = false; events.push(`destroy ${this.n}`); }
  async logout() { events.push(`logout ${this.n}`); }
}
class FakeLocalAuth { constructor(o) { this.o = o; } }

mock.module("whatsapp-web.js", { defaultExport: { Client: FakeClient, LocalAuth: FakeLocalAuth } });
mock.module("node:dns", { defaultExport: { lookup: (_h, cb) => cb(null, "1.2.3.4") } });

let wa;
before(async () => { wa = await import("../src/whatsapp.js"); });

const live = () => made - events.filter((e) => e.startsWith("destroy")).length;

test("starting twice does not make a second client", () => {
  const a = wa.startClient();
  const b = wa.startClient();
  assert.equal(a, b);
  assert.equal(made, 1);
});

test("reconnect closes the old client before the new one is created", async () => {
  events.length = 0;
  await wa.hardReconnect("test");
  assert.deepEqual(events.slice(0, 2), ["destroy 1", "create 2"]);
  assert.equal(live(), 1, "exactly one client alive");
  assert.equal(wa.getClient().n, 2);
});

test("after 10 failed reconnects in a row it stops retrying", async () => {
  wa.reconnectPolicy.reset();
  for (let i = 0; i < 10; i++) await wa.hardReconnect("still failing");
  assert.equal(wa.reconnectPolicy.gaveUp, true);
  const before = made;
  await wa.hardReconnect("one more");
  assert.equal(made, before, "no new client once it gave up");
  assert.equal(live(), 1);
});

test("quitting closes the client and no new one can start", async () => {
  await wa.closeForShutdown();
  assert.equal(wa.getClient(), null);
  assert.equal(live(), 0);
  assert.equal(wa.startClient(), null);
  wa.reconnectPolicy.reset();
  await wa.hardReconnect("after quit");
  assert.equal(live(), 0);
});
