// Pictures of the Mac's screen, for sharing the screen in a WhatsApp call.
// The hidden browser cannot capture the screen itself (headless Chrome has no screen source), so the
// tracker takes the pictures here and hands them to the call. This works because the tracker runs under
// the "מעקב פגישות" app, which has Screen Recording permission (System Settings > Privacy & Security).
// First choice is ffmpeg (smooth, ~10 pictures a second); when it is missing or gives nothing, the Mac's
// own screencapture tool is used in a loop (a few pictures a second).
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));

let job = null; // { stop(), onFrame, frames, startedAt, how }

/** Start sending screen pictures (JPEG buffers) to onFrame. Resolves once the first picture arrived. */
export function startScreen(onFrame) {
  if (job) { job.onFrame = onFrame; return job.first; }
  const j = (job = { onFrame, frames: 0, startedAt: Date.now(), how: "", stopped: false, stopFns: [] });
  let gotFirst, failFirst;
  j.first = new Promise((ok, no) => { gotFirst = ok; failFirst = no; });
  const deliver = (buf) => {
    if (j.stopped) return;
    j.frames++;
    if (j.frames === 1) { console.log(`[screen] sharing the screen (${j.how})`); gotFirst(); }
    try { j.onFrame(buf); } catch {}
  };
  const useScreencapture = () => {
    if (j.stopped) return;
    j.how = "screencapture";
    const file = join(tmpdir(), `tracker-screen-${process.pid}.jpg`);
    const loop = () => {
      if (j.stopped) return;
      const t = Date.now();
      execFile("/usr/sbin/screencapture", ["-x", "-C", "-t", "jpg", file], { timeout: 5000 }, (err) => {
        if (j.stopped) return;
        if (err || !existsSync(file)) {
          if (!j.frames) { failFirst(new Error("screen capture failed")); stopScreen(); }
          else setTimeout(loop, 500);
          return;
        }
        try { deliver(readFileSync(file)); } catch {}
        setTimeout(loop, Math.max(0, 200 - (Date.now() - t)));
      });
    };
    j.stopFns.push(() => rmSync(file, { force: true }));
    loop();
  };
  if (FFMPEG) {
    j.how = "ffmpeg";
    screenDevice().then((dev) => {
      if (j.stopped) return;
      if (dev == null) return useScreencapture();
      const ff = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-capture_cursor", "1",
        "-framerate", "10", "-i", `${dev}:none`, "-vf", "scale='min(1600,iw)':-2", "-f", "mjpeg", "-q:v", "5", "pipe:1"],
        { stdio: ["ignore", "pipe", "pipe"] });
      j.stopFns.push(() => ff.kill("SIGKILL"));
      ff.on("error", () => { if (!j.stopped && !j.frames) { ff.removeAllListeners("exit"); useScreencapture(); } });
      let buf = Buffer.alloc(0);
      ff.stdout.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        // split the stream into JPEG pictures: each starts with FFD8 and ends with FFD9
        for (;;) {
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
      ff.on("exit", () => {
        if (j.stopped) return;
        console.warn("[screen] ffmpeg stopped:", errText.trim().slice(0, 200));
        useScreencapture(); // ffmpeg could not capture (or died): carry on with screencapture
      });
      // ffmpeg running but giving nothing (no permission, or no screen source on this macOS): switch over
      setTimeout(() => { if (!j.stopped && !j.frames && j.how === "ffmpeg") { ff.removeAllListeners("exit"); ff.kill("SIGKILL"); useScreencapture(); } }, 4000);
    });
  } else useScreencapture();
  return Promise.race([j.first, new Promise((_, no) => setTimeout(() => no(new Error("no screen picture")), 12000))]);
}

export function stopScreen() {
  if (!job) return;
  const j = job;
  job = null;
  j.stopped = true;
  for (const f of j.stopFns) try { f(); } catch {}
  if (j.frames) console.log(`[screen] stopped sharing the screen after ${Math.round((Date.now() - j.startedAt) / 1000)}s`);
}

export const screenRunning = () => (job ? { since: job.startedAt, frames: job.frames } : null);

// ffmpeg's number for the main screen ("[3] Capture screen 0"); null when there is none
function screenDevice() {
  return new Promise((ok) => {
    execFile(FFMPEG, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { timeout: 8000 }, (_e, _o, err) => {
      const m = String(err || "").match(/\[(\d+)\] Capture screen 0/);
      ok(m ? m[1] : null);
    });
  });
}
