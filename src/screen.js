// Pictures of the Mac's screen (or one window), for sharing in a WhatsApp call.
// The hidden browser cannot capture the screen itself (headless Chrome has no screen source), so the
// tracker takes the pictures here and hands them to the call. This works because the tracker runs under
// the "מעקב פגישות" app, which has Screen Recording permission (System Settings > Privacy & Security).
//
// Main route: tools/screen-helper.swift (ScreenCaptureKit), built once with the Mac's Swift compiler into
// data/screen-helper. It can share one window, shows previews for the picker, gives sharp pictures, and
// leaves the tracker's own window out of whole-screen shares (otherwise the other side sees the call,
// and themselves, inside the shared screen).
// Fallback for the whole screen when the helper cannot be built: ffmpeg, then the Mac's screencapture tool.
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "tools", "screen-helper.swift");
const BIN = join(ROOT, "data", "screen-helper");
const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));
// sharp enough to read text; the pictures go straight into the call
const MAX_WIDTH = 1920, FPS = 15, QUALITY = 0.82;

// ---- the helper ----
let building = null;
/** Path of the built helper, building it first if needed (about 20 seconds, once). null when it cannot be built. */
export function helper() {
  const fresh = () => existsSync(BIN) && existsSync(SRC) && statSync(BIN).mtimeMs >= statSync(SRC).mtimeMs;
  if (fresh()) return Promise.resolve(BIN);
  building ??= new Promise((ok) => {
    if (!existsSync(SRC) || !existsSync("/usr/bin/swiftc")) return ok(null);
    mkdirSync(dirname(BIN), { recursive: true });
    console.log("[screen] building the screen helper (once)…");
    execFile("/usr/bin/swiftc", ["-O", "-swift-version", "5", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`,
      "-o", BIN, SRC, "-framework", "ScreenCaptureKit", "-framework", "CoreImage", "-framework", "AppKit"],
      { timeout: 300_000 }, (err, _o, stderr) => {
        if (err) console.warn("[screen] could not build the screen helper:", String(stderr || err.message).trim().slice(0, 300));
        else console.log("[screen] screen helper ready");
        building = null;
        ok(err ? null : BIN);
      });
  });
  return building;
}

/** What can be shared: [{kind:"display"|"window", id, n, count, app, title, w, h, thumb(base64 JPEG)}]. */
export async function listSources() {
  const bin = await helper();
  if (!bin) return [{ kind: "display", id: 0, n: 1, count: 1, fallback: true }];
  return new Promise((ok, no) => {
    execFile(bin, ["list"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, out, stderr) => {
      if (err) return no(new Error(/TCC|-3801|declined|permission/i.test(String(stderr)) ? "no-permission" : String(stderr || err.message).slice(0, 200)));
      try { ok(JSON.parse(out)); } catch (e) { no(e); }
    });
  });
}

// ---- capturing ----
let job = null; // { onFrame, frames, startedAt, how, source, stopped, stopFns, first }

/**
 * Start sending pictures (JPEG buffers) of `source` ({kind:"display"|"window", id}; default: the main screen)
 * to onFrame. Resolves once the first picture arrived. Sharing something else stops the previous capture.
 */
export async function startScreen(onFrame, source = null, onEnd = null) {
  const src = source && source.kind ? { kind: source.kind === "window" ? "window" : "display", id: Number(source.id) || 0 } : { kind: "display", id: 0 };
  if (job && job.source.kind === src.kind && job.source.id === src.id) { job.onFrame = onFrame; job.onEnd = onEnd; return job.first; }
  stopScreen();
  const bin = await helper();
  const j = (job = { onFrame, onEnd, frames: 0, startedAt: Date.now(), how: "", source: src, stopped: false, stopFns: [] });
  let gotFirst, failFirst;
  j.first = new Promise((ok, no) => { gotFirst = ok; failFirst = no; });
  j.first.catch(() => {});
  const deliver = (buf) => {
    if (j.stopped) return;
    j.frames++;
    if (j.frames === 1) { console.log(`[screen] sharing ${src.kind === "window" ? "a window" : "the screen"} (${j.how})`); gotFirst(); }
    try { j.onFrame(buf); } catch {}
  };
  const giveUp = (why) => { if (!j.frames) { failFirst(new Error(why)); if (job === j) stopScreen(); } };

  const useScreencapture = () => {
    if (j.stopped) return;
    j.how = "screencapture";
    const file = join(tmpdir(), `tracker-screen-${process.pid}.jpg`);
    const loop = () => {
      if (j.stopped) return;
      const t = Date.now();
      execFile("/usr/sbin/screencapture", ["-x", "-C", "-t", "jpg", file], { timeout: 5000 }, (err) => {
        if (j.stopped) return;
        if (err || !existsSync(file)) { if (!j.frames) giveUp("no-permission"); else setTimeout(loop, 500); return; }
        try { deliver(readFileSync(file)); } catch {}
        setTimeout(loop, Math.max(0, 200 - (Date.now() - t)));
      });
    };
    j.stopFns.push(() => rmSync(file, { force: true }));
    loop();
  };
  const useFfmpeg = () => {
    if (j.stopped) return;
    if (!FFMPEG) return useScreencapture();
    j.how = "ffmpeg";
    screenDevice().then((dev) => {
      if (j.stopped) return;
      if (dev == null) return useScreencapture();
      const ff = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-capture_cursor", "1",
        "-framerate", "10", "-i", `${dev}:none`, "-vf", `scale='min(${MAX_WIDTH},iw)':-2`, "-f", "mjpeg", "-q:v", "3", "pipe:1"],
        { stdio: ["ignore", "pipe", "pipe"] });
      j.stopFns.push(() => ff.kill("SIGKILL"));
      ff.on("error", () => { if (!j.stopped && !j.frames) { ff.removeAllListeners("exit"); useScreencapture(); } });
      let buf = Buffer.alloc(0);
      ff.stdout.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) { // each picture starts with FFD8 and ends with FFD9
          const s = buf.indexOf(Buffer.from([0xff, 0xd8]));
          if (s < 0) { buf = Buffer.alloc(0); break; }
          const e = buf.indexOf(Buffer.from([0xff, 0xd9]), s + 2);
          if (e < 0) { buf = buf.subarray(s); break; }
          deliver(Buffer.from(buf.subarray(s, e + 2)));
          buf = buf.subarray(e + 2);
        }
      });
      let errText = "";
      ff.stderr.on("data", (d) => { errText = (errText + d).slice(-300); });
      ff.on("exit", () => { if (!j.stopped) { console.warn("[screen] ffmpeg stopped:", errText.trim().slice(0, 200)); useScreencapture(); } });
      setTimeout(() => { if (!j.stopped && !j.frames && j.how === "ffmpeg") { ff.removeAllListeners("exit"); ff.kill("SIGKILL"); useScreencapture(); } }, 4000);
    });
  };

  if (bin) {
    j.how = "ScreenCaptureKit";
    let id = src.id;
    if (src.kind === "display" && !id) id = 0; // 0 = the main screen (the helper picks the first)
    const h = spawn(bin, ["stream", src.kind, String(id), String(MAX_WIDTH), String(FPS), String(QUALITY)], { stdio: ["ignore", "pipe", "pipe"] });
    j.stopFns.push(() => h.kill("SIGKILL"));
    let buf = Buffer.alloc(0), errText = "";
    h.stdout.on("data", (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (buf.length < 4 + n) break;
        deliver(Buffer.from(buf.subarray(4, 4 + n)));
        buf = buf.subarray(4 + n);
      }
    });
    h.stderr.on("data", (d) => { errText = (errText + d).slice(-400); });
    h.on("error", () => {});
    h.on("exit", () => {
      if (j.stopped) return;
      const why = errText.trim();
      console.warn("[screen] screen helper stopped:", why.slice(0, 200));
      if (/TCC|-3801|declined/i.test(why)) return giveUp("no-permission");
      if (src.kind === "display" && !j.frames) return useFfmpeg(); // whole screen: try the older ways
      if (src.kind === "window") giveUp(/not found/.test(why) ? "window-gone" : "capture-failed");
      if (j.frames && job === j) { stopScreen(); try { j.onEnd?.(src.kind === "window" ? "window-gone" : "capture-failed"); } catch {} } // the shared window closed
    });
  } else if (src.kind === "window") {
    giveUp("no-helper");
  } else useFfmpeg();

  return Promise.race([j.first, new Promise((_, no) => setTimeout(() => no(new Error("no-picture")), 15000))]);
}

export function stopScreen() {
  if (!job) return;
  const j = job;
  job = null;
  j.stopped = true;
  for (const f of j.stopFns) try { f(); } catch {}
  if (j.frames) console.log(`[screen] stopped sharing after ${Math.round((Date.now() - j.startedAt) / 1000)}s`);
}

export const screenRunning = () => (job ? { since: job.startedAt, frames: job.frames, source: job.source } : null);

// ffmpeg's number for the main screen ("[3] Capture screen 0"); null when there is none
function screenDevice() {
  return new Promise((ok) => {
    execFile(FFMPEG, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { timeout: 8000 }, (_e, _o, err) => {
      const m = String(err || "").match(/\[(\d+)\] Capture screen 0/);
      ok(m ? m[1] : null);
    });
  });
}
