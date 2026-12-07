#!/usr/bin/env node
// MINTED slab render worker. Turns a slab's card into the token's media: a 1500 px JPG still (`image`) and a
// 1080 px, 24 fps, 8 s MP4 loop (`animation_url`), or for a cancelled card a single NO CARD still.
//
// It drives the site's own render page (render/spin.html on SITE_URL) in headless Chrome, captures every frame,
// and encodes with ffmpeg. No npm packages: Node 22+ (global fetch and WebSocket), Google Chrome and ffmpeg.
//
//   node slab-worker.mjs                 work through the queue until it is empty (the GitHub Action does this)
//   node slab-worker.mjs --once          one job, then stop
//   node slab-worker.mjs --card 00120007 the queued job for this cert only
//   node slab-worker.mjs --local --payload job.json --out dir
//                                        render one descriptor to a folder; talks to no server at all
//
// Options: --site <url> (default $SITE_URL or https://mnted.xyz), --work <dir> (frames; default a temp folder),
//          --keep (keep the frames), --gl swiftshader|gpu (default: gpu on macOS, swiftshader elsewhere),
//          --only still|video (local mode: one of the two), --frames <n> (local mode: a short test loop),
//          --budget <minutes> (queue mode: the time the worker may run; it starts no job it does not expect to finish
//          inside it, judging by the slowest job so far, or 30 minutes on a CPU renderer and 5 on a GPU before the
//          first. Default 150, for the workflow's 180 minute limit. What is left is picked up by the next wake-up).
// Environment: RENDER_API_URL (the render-jobs function, e.g. https://<ref>.supabase.co/functions/v1/render-jobs),
//              RENDER_WORKER_SECRET, SITE_URL, CHROME, FFMPEG, CHROME_NO_SANDBOX=1 (only if Chrome cannot start
//              with its sandbox: the page loads NFT art from other hosts, so keep the sandbox where you can).
//
// The worker holds no database key. render-jobs hands it one job at a time (public fields only: collection,
// token id, ink, cert, run and number, the art snapshot's public URL) with a claim token, signed upload URLs for
// the two exact files of that claim, and takes "still-done", "done" or "fail" under the same claim. For a card the
// still is uploaded and reported ("still-done") as soon as it is rendered, so the token shows the slab's own front
// within minutes; the video follows, then "done". If publishing the still early fails, the job goes on and the
// still is uploaded with the video as before. Progress goes to stderr; stdout is one JSON line per job.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2), opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) continue;
  const k = a.slice(2), next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) opt[k] = true; else { opt[k] = next; i++; }
}
const SITE = String(opt.site || process.env.SITE_URL || "https://mnted.xyz").replace(/\/+$/, "");
const API = String(process.env.RENDER_API_URL || "").replace(/\/+$/, "");
const SECRET = process.env.RENDER_WORKER_SECRET || "";
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const GL = opt.gl || (process.platform === "darwin" ? "gpu" : "swiftshader");
const log = (...a) => console.error(`[slab-worker ${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

// The video's first frame is the still, framed the same (straight on, the slab the same share of the height), so a
// marketplace that swaps the image for the video shows no jump. Overridable for tests: SLAB_VIDEO_FILL, SLAB_VIDEO_TILT.
const VIDEO = { size: 1080, dpr: 2, fill: +(process.env.SLAB_VIDEO_FILL || 0.88), tilt: +(process.env.SLAB_VIDEO_TILT || 0) };   // captured at 2160 px, downscaled with lanczos
const STILL = { size: 1500, dpr: 2, fill: 0.88, tilt: 0 };   // captured at 3000 px. 0.88: the turn grows the slab about 9% (perspective), so the video peaks at 96% of the height
const JPG_Q = 3;                                     // ffmpeg mjpeg qscale: about quality 88

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const c = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const f = c.find((p) => existsSync(p));
  if (!f) throw new Error("Google Chrome not found: set CHROME");
  return f;
}

// ---------------------------------------------------------------- renderer version: what the site serves today
// A hash of the render page and the files that draw the slab. A site deploy that changes the look shows up as a
// new version; the owner chooses when to re-render (render_requeue).
const RENDER_FILES = ["render/spin.html", "render/spin.js", "slab.js", "slab3d.js", "slab.css", "assets/slab.webp"];
async function rendererVersion() {
  const h = createHash("sha256");
  for (const f of RENDER_FILES) {
    const r = await fetch(`${SITE}/${f}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`${SITE}/${f} answered ${r.status}`);
    h.update(f).update("\0").update(Buffer.from(await r.arrayBuffer())).update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------- Chrome over the DevTools protocol
async function openChrome(work) {
  const prof = join(work, `chrome-${process.pid}-${Date.now()}`), port = 9400 + (process.pid % 400);
  const flags = ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio",
    `--user-data-dir=${prof}`, `--remote-debugging-port=${port}`, "--hide-scrollbars", "--force-color-profile=srgb", "--window-size=1200,1200"];
  if (GL === "swiftshader") flags.push("--use-angle=swiftshader", "--use-gl=angle", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist");
  else flags.push(process.platform === "darwin" ? "--use-angle=metal" : "--use-angle=default", "--enable-gpu", "--ignore-gpu-blocklist");
  if (process.env.CHROME_NO_SANDBOX === "1") flags.push("--no-sandbox");
  const proc = spawn(chromePath(), [...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  proc.stderr.on("data", () => {});
  let wsUrl;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    await sleep(250);
    try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const p = l.find((t) => t.type === "page"); if (p) wsUrl = p.webSocketDebuggerUrl; } catch {}
  }
  if (!wsUrl) { proc.kill("SIGKILL"); throw new Error("Chrome did not start"); }
  const sock = new WebSocket(wsUrl);
  await new Promise((res, rej) => { sock.addEventListener("open", res, { once: true }); sock.addEventListener("error", () => rej(new Error("DevTools socket failed")), { once: true }); });
  let id = 0; const pend = new Map();
  sock.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } });
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); sock.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page: ${JSON.stringify(r.exceptionDetails).slice(0, 400)}`);
    return r.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  return {
    send, evaluate,
    async close() { try { sock.close(); } catch {} proc.kill("SIGTERM"); await sleep(400); try { proc.kill("SIGKILL"); } catch {} rmSync(prof, { recursive: true, force: true }); },
  };
}

/** Loads the render page with this payload and waits for it. Returns the page's info. */
async function loadPage(ch, payload, { size, dpr }) {
  await ch.send("Emulation.setDeviceMetricsOverride", { width: size, height: size, deviceScaleFactor: dpr, mobile: false });
  await ch.send("Page.navigate", { url: `${SITE}/render/spin.html?r=${Date.now()}#${encodeURIComponent(JSON.stringify(payload))}` });
  const t0 = Date.now();
  for (;;) {
    await sleep(200);
    let s = null; try { s = await ch.evaluate("window.spin && window.spin.ready ? { error: window.spin.error || null, info: window.spin.info || null, frames: window.spin.frames, mode: window.spin.mode } : null"); } catch {}
    if (s) { if (s.error) throw new Error(`render page: ${s.error}`); return { ...s, loadMs: Date.now() - t0 }; }
    if (Date.now() - t0 > 240_000) throw new Error("render page did not get ready in 240 s");   // the page itself waits up to 180 s for the faces (SwiftShader on a runner)
  }
}

async function capture(ch, size, file) {
  const shot = await ch.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: size, height: size, scale: 1 }, captureBeyondViewport: false });
  writeFileSync(file, Buffer.from(shot.data, "base64"));
}

function ffmpeg(args) {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${(r.stderr || "").slice(-400)}`);
}

// ---------------------------------------------------------------- one render
/**
 * desc: { kind: "card" | "nocard", label, collection_key, collection, token_id, name, art, ink, cert, run, number }
 * Writes still.jpg (and loop.mp4 for a card) into outDir. Returns sizes and timings.
 * onStill(jpgPath), if given, is awaited once the still is written and before the video starts; whatever it throws
 * is logged and ignored (publishing the still early is a bonus, never a reason to fail the render).
 */
export async function renderOne(desc, outDir, { work, keep = false, only = null, frames = null, onStill = null } = {}) {
  mkdirSync(outDir, { recursive: true });
  const dir = mkdtempSync(join(work, "job-"));
  const base = { collection_key: desc.collection_key ?? null, collection: desc.collection ?? null, token_id: String(desc.token_id ?? ""), name: desc.name ?? null,
    art: desc.art ?? null, ink: desc.ink, cert: desc.cert ?? "", run: desc.run ?? null, number: desc.number ?? null, label: desc.label ?? null };
  const out = { files: {}, ms: {} };
  const ch = await openChrome(dir);
  try {
    // the still: straight-on front (or the NO CARD panel), supersampled, downscaled
    if (only !== "video") {
      const t = Date.now(), mode = desc.kind === "nocard" ? "nocard" : "still";
      const page = await loadPage(ch, { ...base, mode, size: STILL.size, fill: STILL.fill, tilt: STILL.tilt }, STILL);
      await ch.evaluate("window.spin.show(0).then(() => 1)");
      const png = join(dir, "still.png"); await capture(ch, STILL.size, png);
      const jpg = join(outDir, "still.jpg");
      ffmpeg(["-i", png, "-vf", `scale=${STILL.size}:${STILL.size}:flags=lanczos`, "-q:v", String(JPG_Q), "-pix_fmt", "yuvj444p", jpg]);
      out.files.image = jpg; out.ms.still = Date.now() - t; out.page = page.info; out.loadMs = page.loadMs;
      log(`still ${mode}: ${statSync(jpg).size} bytes, ${out.ms.still} ms (renderer ${page.info?.renderer ?? "n/a"})`);
      if (onStill) { try { await onStill(jpg); } catch (e) { log(`publishing the still early failed (the job goes on): ${e.message}`); } }
    }
    if (desc.kind !== "nocard" && only !== "still") {
      const t = Date.now();
      const page = await loadPage(ch, { ...base, mode: "video", size: VIDEO.size, fill: VIDEO.fill, tilt: VIDEO.tilt }, VIDEO);
      const n = frames ? Math.min(+frames, page.frames) : page.frames;
      let lastDeg = null, reused = 0;
      for (let i = 0; i < n; i++) {
        const file = join(dir, `f${String(i).padStart(4, "0")}.png`);
        const deg = await ch.evaluate(`window.spin.angleAt(${i})`);
        // the hold on the front is one picture: drawn once, then copied (the slab is still and nothing else moves)
        if (deg === lastDeg && i > 0) { copyFileSync(join(dir, `f${String(i - 1).padStart(4, "0")}.png`), file); reused++; continue; }
        await ch.evaluate(`window.spin.show(${i}).then(() => 1)`);
        await capture(ch, VIDEO.size, file);
        lastDeg = deg;
        if (i % 48 === 47) log(`frame ${i + 1}/${n}`);
      }
      out.reused = reused;
      const capMs = Date.now() - t;
      const mp4 = join(outDir, "loop.mp4");
      ffmpeg(["-framerate", "24", "-i", join(dir, "f%04d.png"), "-vf", `scale=${VIDEO.size}:${VIDEO.size}:flags=lanczos,format=yuv420p`,
        "-c:v", "libx264", "-profile:v", "high", "-preset", "slow", "-crf", "20", "-movflags", "+faststart", "-an", mp4]);
      out.files.video = mp4; out.ms.capture = capMs; out.ms.video = Date.now() - t; out.frames = n;
      log(`video: ${n} frames, ${statSync(mp4).size} bytes, capture ${capMs} ms (${Math.round(capMs / n)} ms/frame), total ${out.ms.video} ms`);
    }
  } finally {
    await ch.close();
    if (keep) out.frames_dir = dir; else rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** The content name of a render: changes whenever anything that is drawn changes, so every URL is immutable. */
export function hash12(job, version) {
  return sha256([job.art_sha256 || job.art || "", job.collection || "", job.token_id ?? "", job.ink, job.cert || "", job.run ?? "", job.number ?? "", job.label || "", version, job.generation ?? 0].join("|")).slice(0, 12);
}

// ---------------------------------------------------------------- the queue (render-jobs)
async function api(body) {
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json", "x-render-secret": SECRET }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok) throw new Error(`render-jobs ${body.action}: ${r.status} ${j?.error ?? ""}`.trim());
  return j;
}
/** Uploads one file to a signed URL, unless render-jobs says it is already stored (an earlier try of this job). */
export async function put(target, file, type) {
  if (target.stored === true) return;
  const r = await fetch(target.signed_url, { method: "PUT", headers: { "content-type": type, "cache-control": "max-age=31536000", "x-upsert": "false" }, body: readFileSync(file), signal: AbortSignal.timeout(120_000) });
  if (r.ok) return;
  // The same content name is already there (an earlier try uploaded it; files are never overwritten): fine.
  // Supabase answers that with 409, or with 400 and a "Duplicate" / "already exists" body.
  const text = await r.text().catch(() => "");
  if (r.status === 409 || (r.status === 400 && /duplicate|already exists/i.test(text))) return;
  throw new Error(`upload ${type}: ${r.status}`);
}

async function runQueue(work) {
  if (!API || !SECRET) throw new Error("RENDER_API_URL and RENDER_WORKER_SECRET must be set (or use --local)");
  const version = await rendererVersion();
  log(`site ${SITE}, renderer ${version}, gl ${GL}`);
  let done = 0, slowest = (GL === "gpu" ? 5 : 30) * 60_000;
  const started = Date.now(), budgetMs = Math.max(1, +(opt.budget || 150)) * 60_000;
  for (;;) {
    // Start a job only if it should end inside the budget: a job killed by the workflow's time limit would sit
    // claimed for 30 minutes and use up one of its three tries.
    if (Date.now() - started + slowest * 1.25 > budgetMs) { log(`time budget: not starting another job after ${done}; the rest waits for the next run`); break; }
    if (opt.card && !/^[0-9]{8}$/.test(String(opt.card))) throw new Error("--card takes an 8 digit cert");
    const claim = await api({ action: "claim", ...(opt.card ? { cert: String(opt.card) } : {}) });
    const job = claim?.job;
    if (!job) { log(done ? `queue empty after ${done} job(s)` : "nothing queued"); break; }
    const h = hash12(job, version), outDir = join(work, `out-${job.id}`), t = Date.now();
    log(`job ${job.id}: slab ${job.slab_id} cert ${job.cert || "-"} kind ${job.kind} -> ${h}`);
    try {
      // Upload URLs are asked for once per job (both files' URLs at once) and kept: the still may go up early.
      let urls = null, stillUp = false, stillAt = null;
      const getUrls = async () => (urls ??= await api({ action: "upload-urls", job_id: job.id, claim: job.claim, hash12: h }));
      // A card's still goes public as soon as it is rendered; the video takes far longer. (A NO CARD job is only a
      // still: it is done straight after.)
      const onStill = job.kind === "card" ? async (jpg) => {
        const u = await getUrls();
        await put(u.image, jpg, "image/jpeg");
        stillUp = true;
        const s = await api({ action: "still-done", job_id: job.id, claim: job.claim, hash12: h });
        stillAt = Math.round((Date.now() - t) / 1000);
        log(`job ${job.id}: still published after ${stillAt} s (refreshed ${s?.refreshed ?? null}); now the video`);
      } : null;
      const r = await renderOne(job, outDir, { work, keep: !!opt.keep, onStill });
      await getUrls();
      if (!stillUp) await put(urls.image, r.files.image, "image/jpeg");
      if (r.files.video) await put(urls.video, r.files.video, "video/mp4");
      const fin = await api({ action: "done", job_id: job.id, claim: job.claim, hash12: h, renderer_version: version, seconds: Math.round((Date.now() - t) / 1000) });
      console.log(JSON.stringify({ job: job.id, slab_id: job.slab_id, kind: job.kind, hash12: h, ok: true, refreshed: fin?.refreshed ?? null, still_seconds: stillAt, seconds: Math.round((Date.now() - t) / 1000) }));
    } catch (e) {
      log(`job ${job.id} failed: ${e.message}`);
      try { await api({ action: "fail", job_id: job.id, claim: job.claim, error: String(e.message).slice(0, 300) }); } catch (e2) { log(`could not report the failure: ${e2.message}`); }
      console.log(JSON.stringify({ job: job.id, slab_id: job.slab_id, ok: false, error: String(e.message).slice(0, 300) }));
    } finally { rmSync(outDir, { recursive: true, force: true }); }
    slowest = Math.max(slowest, Date.now() - t);
    done++;
    if (opt.once || opt.card) break;
  }
}

// ---------------------------------------------------------------- main
const isMain = resolve(process.argv[1] || "") === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const work = opt.work ? resolve(String(opt.work)) : mkdtempSync(join(tmpdir(), "slab-worker-"));
  mkdirSync(work, { recursive: true });
  try {
    if (opt.local) {
      if (!opt.payload || !opt.out) throw new Error("--local needs --payload <file.json> and --out <dir>");
      const desc = JSON.parse(readFileSync(String(opt.payload), "utf8"));
      const version = await rendererVersion();
      const t = Date.now();
      const r = await renderOne(desc, resolve(String(opt.out)), { work, keep: !!opt.keep, only: opt.only || null, frames: opt.frames || null });
      const sizes = Object.fromEntries(Object.entries(r.files).map(([k, f]) => [k, statSync(f).size]));
      console.log(JSON.stringify({ local: true, renderer: version, hash12: hash12(desc, version), files: r.files, bytes: sizes, ms: { ...r.ms, total: Date.now() - t }, frames: r.frames ?? null, page: r.page ?? null, frames_dir: r.frames_dir ?? null }));
    } else {
      await runQueue(work);
    }
  } catch (e) {
    log(`error: ${e.message}`);
    process.exitCode = 1;
  } finally {
    if (!opt.work && !opt.keep) rmSync(work, { recursive: true, force: true });
  }
}
