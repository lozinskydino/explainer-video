#!/usr/bin/env node
/**
 * explainer-video · core/render/render-video.mjs
 * Deterministic frame-by-frame headless renderer -> H.264 MP4, Animated WebP preview, and WebP poster.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { startStaticServer, REPO_ROOT, isDirectCliRun, resolvePythonBin } from "./server.mjs";
import { launchHeadlessBrowser, resolveTargetUrl } from "./browser.mjs";

export async function renderExplainer({
  target,
  aspect = "16:9",
  fps = 30,
  duration = null,
  startTime = 0,
  scale = 1,
  outMp4 = null,
  outWebp = null,
  webpFps = 15,
  webpWidth = 640,
  webpDuration = 5.0,
  webpTrailer = false,
  outPoster = null,
  posterTime = null,
  posterWidth = 960,
  audioPath = null,
  browserInstance = null,
} = {}) {
  const resolved = resolveTargetUrl(target, "", REPO_ROOT);
  const srv = await startStaticServer({ rootDir: REPO_ROOT, extraMount: resolved.extraMount });
  const ownBrowser = !browserInstance;
  const browser = browserInstance || (await launchHeadlessBrowser());

  const normAspect = aspect.replace("x", ":") === "9:16" ? "9:16" : "16:9";
  const baseW = normAspect === "9:16" ? 1080 : 1920;
  const baseH = normAspect === "9:16" ? 1920 : 1080;
  const viewW = Math.round(baseW * scale);
  const viewH = Math.round(baseH * scale);

  try {
    const extraQ = resolved.extraQuery ? `&${resolved.extraQuery}` : "";
    const fullUrl = `${srv.baseUrl}${resolved.urlPath}?aspect=${encodeURIComponent(normAspect)}&capture=1${extraQ}`;
    const contexts = [];
    // Cada trabalhador do render paralelo tem a sua própria aba (contexto isolado) com a cena carregada.
    const extraBrowsers = [];
    const openPage = async (own = false) => {
      // own=true: um Chrome inteiro só para este trabalhador (abas do mesmo Chrome dividem um único processo de GPU e não escalam)
      const b = own ? await launchHeadlessBrowser() : browser;
      if (own) extraBrowsers.push(b);
      const ctx = await b.newContext({ viewport: { width: baseW, height: baseH }, deviceScaleFactor: scale });
      contexts.push(ctx);
      const p = await ctx.newPage();
      await p.goto(fullUrl, { waitUntil: "networkidle", timeout: 30000 });
      await p.waitForFunction(() => window.READY === true && typeof window.seekTo === "function", null, { timeout: 15000 });
      return p;
    };
    const page = await openPage();
    const context = { close: async () => {
      for (const c of contexts) await c.close();
      for (const b of extraBrowsers) await b.close();
    } };

    const pageMeta = await page.evaluate(() => ({
      duration: window.DUR || (window.EXPLAINER_META && window.EXPLAINER_META.duration) || 12,
      id: (window.EXPLAINER_META && window.EXPLAINER_META.id) || "explainer",
      title: (window.EXPLAINER_META && window.EXPLAINER_META.title) || "",
    }));

    const totalDur = duration !== null ? Number(duration) : Number(pageMeta.duration) - startTime;

    // 1. Capture Poster if requested
    if (outPoster) {
      fs.mkdirSync(path.dirname(path.resolve(outPoster)), { recursive: true });
      const pTime = posterTime !== null ? Number(posterTime) : Math.min(pageMeta.duration * 0.42, 4.2);
      await page.evaluate((t) => window.seekTo(t), pTime);
      const pngBuf = await page.screenshot({ type: "png" });
      const tmpPng = path.join(os.tmpdir(), `poster-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
      fs.writeFileSync(tmpPng, pngBuf);
      convertPngToWebp(tmpPng, path.resolve(outPoster), posterWidth);
      fs.unlinkSync(tmpPng);
    }

    // 2. Capture Animated WebP preview if requested
    if (outWebp) {
      fs.mkdirSync(path.dirname(path.resolve(outWebp)), { recursive: true });
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "explainer-webp-"));
      if (webpTrailer && pageMeta.duration >= 14) {
        // Multi-Act Highlight Trailer: sample 3 distinct shots (16%, 50%, 82% of film) so cards show full multi-shot variety!
        const d = pageMeta.duration;
        const shotDur = webpDuration / 3;
        const anchors = [Math.max(0.8, d * 0.14), d * 0.46, Math.min(d - shotDur - 0.3, d * 0.78)];
        const framesPerShot = Math.max(6, Math.round(shotDur * webpFps));
        let frameIdx = 0;
        for (const anchor of anchors) {
          for (let s = 0; s < framesPerShot; s++) {
            const t = clampTime(anchor + s / webpFps, 0, d - 0.05);
            await page.evaluate((sec) => window.seekTo(sec), t);
            const jpg = await page.screenshot({ type: "jpeg", quality: 88 });
            fs.writeFileSync(path.join(tmpDir, `f_${String(frameIdx++).padStart(4, "0")}.jpg`), jpg);
          }
        }
      } else {
        const clipDur = Math.min(webpDuration, pageMeta.duration - startTime);
        const frameCount = Math.max(8, Math.round(clipDur * webpFps));
        for (let i = 0; i < frameCount; i++) {
          const t = startTime + i / webpFps;
          await page.evaluate((sec) => window.seekTo(sec), t);
          const jpg = await page.screenshot({ type: "jpeg", quality: 88 });
          fs.writeFileSync(path.join(tmpDir, `f_${String(i).padStart(4, "0")}.jpg`), jpg);
        }
      }
      assembleAnimatedWebp(tmpDir, path.resolve(outWebp), webpFps, webpWidth);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Render Full H.264 MP4 Video if requested
    if (outMp4) {
      const absOut = path.resolve(outMp4);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      const totalFrames = Math.max(1, Math.round(totalDur * fps));

      const tmpSilent = audioPath ? `${absOut}.silent.mp4` : absOut;
      const vila = process.env.VILA_RENDER_KEY || process.env.VILA_RENDER_STATUS ||
        /[\\/]saida[\\/][^\\/]+[\\/]video-\d+[\\/]explainer(?:[\\/]|$)/i.test(process.cwd());
      const encodeArgs = (out) => [
        "-y", "-f", "image2pipe", "-vcodec", "mjpeg", "-framerate", String(fps), "-i", "-",
        ...(viewW % 2 !== 0 || viewH % 2 !== 0 ? ["-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2"] : []),
        ...(vila
          // "RENDER LEVE" da Vila: teto de 6 Mbps e quadro-chave a cada 2 s (antes cq 18 sem teto dava ~15 Mbps e quadro-chave a cada 8 s)
          ? ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-maxrate", "6M", "-bufsize", "12M", "-g", String(fps * 2)]
          : ["-c:v", "libx264", "-preset", "fast", "-crf", "18"]),
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", out,
      ];

      // Progresso real (quadros prontos / total) para a Vila mostrar "Renderização 42% · ~5 min" no cartão do vídeo.
      // A Vila passa em VILA_RENDER_STATUS o arquivo que ela lê; fora da Vila, só imprime de vez em quando.
      let feitos = 0;
      const inicio = Date.now(), statusPath = process.env.VILA_RENDER_STATUS;
      const fmtMin = (s) => (s >= 60 ? Math.round(s / 60) + " min" : Math.max(1, Math.round(s)) + " s");
      const informar = () => {
        const pct = feitos / totalFrames, gasto = (Date.now() - inicio) / 1000;
        const falta = pct > 0.01 ? gasto / pct - gasto : null;
        const fase = `Renderizando ${Math.round(pct * 100)}% (${Math.round(feitos / fps)} de ${Math.round(totalFrames / fps)} s de vídeo)` + (falta !== null ? ` · faltam ~${fmtMin(falta)}` : "");
        if (statusPath) {
          try { fs.writeFileSync(statusPath + ".tmp", JSON.stringify({ render_phase: fase, render_progress: pct })); fs.renameSync(statusPath + ".tmp", statusPath); } catch { /* a Vila lê de novo em 2 s */ }
        }
        return fase;
      };
      const relogio = setInterval(() => { const f = informar(); if (!statusPath) console.error(f); }, statusPath ? 2000 : 15000);

      const renderRange = (p, from, to, out) => new Promise((resolve, reject) => {
        const ff = spawn("ffmpeg", encodeArgs(out), { stdio: ["pipe", "ignore", "pipe"] });
        let errLog = "";
        ff.stderr.on("data", (d) => (errLog = (errLog + d.toString()).slice(-4000)));
        ff.on("error", reject);
        ff.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`FFmpeg exited with code ${code}: ${errLog.slice(-500)}`));
        });
        (async () => {
          try {
            for (let f = from; f < to; f++) {
              await p.evaluate((sec) => window.seekTo(sec), startTime + f / fps);
              const buf = await p.screenshot({ type: "jpeg", quality: 92 });
              if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
              feitos++;
            }
            ff.stdin.end();
          } catch (e) {
            ff.kill("SIGKILL");
            reject(e);
          }
        })();
      });

      // Render em paralelo: o vídeo é dividido em pedaços seguidos, cada um no seu Chrome e no seu ffmpeg, e no fim os pedaços
      // são juntados sem recodificar. SEMPRE 4 pedaços (pedaços de no mínimo 10 s; vídeos curtos usam menos): a Vila roda até
      // 2 renders juntos e uma GeForce aceita 8 sessões NVENC, 2 x 4 = 8. Medido: 60 s de vídeo em 91 s -> 35 s.
      // Não aceita mais EXPLAINER_WORKERS: um render do Editor saiu com 2 pedaços e levou o dobro do tempo.
      const workers = Math.max(1, Math.min(4, Math.floor(totalFrames / (fps * 10)) || 1));
      try {
      if (workers === 1) {
        await renderRange(page, 0, totalFrames, tmpSilent);
      } else {
        const partDir = fs.mkdtempSync(path.join(path.dirname(absOut), ".partes-"));
        try {
          const per = Math.ceil(totalFrames / workers);
          const parts = [];
          for (let i = 0; i < workers; i++) {
            const from = i * per, to = Math.min(totalFrames, from + per);
            if (from < to) parts.push({ from, to, out: path.join(partDir, `parte-${String(i).padStart(2, "0")}.mp4`) });
          }
          const pages = [page, ...(await Promise.all(parts.slice(1).map(() => openPage(true))))];
          await Promise.all(parts.map((pt, i) => renderRange(pages[i], pt.from, pt.to, pt.out)));
          const list = path.join(partDir, "lista.txt");
          fs.writeFileSync(list, parts.map((pt) => `file '${pt.out.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
          execFileSync("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", tmpSilent],
            { stdio: "ignore" });
        } finally {
          fs.rmSync(partDir, { recursive: true, force: true });
        }
      }
      } finally {
        clearInterval(relogio);
        if (feitos >= totalFrames) informar();
      }

      if (audioPath && fs.existsSync(audioPath)) {
        execFileSync("ffmpeg", [
          "-y",
          "-i",
          tmpSilent,
          "-i",
          path.resolve(audioPath),
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-shortest",
          "-movflags",
          "+faststart",
          absOut,
        ], { stdio: "ignore" });
        fs.unlinkSync(tmpSilent);
      }
    }

    await context.close();
    return { meta: pageMeta, aspect: normAspect, outMp4, outWebp, outPoster };
  } finally {
    if (ownBrowser) await browser.close();
    await srv.close();
  }
}

function clampTime(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function convertPngToWebp(inPng, outWebp, targetWidth) {
  const py = `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
tw = int(sys.argv[3])
if tw > 0 and im.width != tw:
    th = round(im.height * (tw / im.width))
    im = im.resize((tw, th), Image.Resampling.LANCZOS)
im.save(sys.argv[2], format="WEBP", quality=88, method=4)
`;
  execFileSync(resolvePythonBin({ imaging: true }), ["-c", py, inPng, outWebp, String(targetWidth)]);
}

function assembleAnimatedWebp(framesDir, outWebp, fps, targetWidth) {
  const py = `
import glob, os, sys
from PIL import Image
files = sorted(glob.glob(os.path.join(sys.argv[1], "f_*.jpg")))
tw = int(sys.argv[4])
frames = []
for f in files:
    im = Image.open(f).convert("RGB")
    if tw > 0 and im.width != tw:
        th = round(im.height * (tw / im.width))
        im = im.resize((tw, th), Image.Resampling.LANCZOS)
    frames.append(im)
dur_ms = max(20, round(1000.0 / float(sys.argv[3])))
frames[0].save(
    sys.argv[2],
    format="WEBP",
    save_all=True,
    append_images=frames[1:],
    duration=dur_ms,
    loop=0,
    quality=78,
    method=3,
)
`;
  execFileSync(resolvePythonBin({ imaging: true }), ["-c", py, framesDir, outWebp, String(fps), String(targetWidth)]);
}

// CLI entrypoint
if (isDirectCliRun(import.meta.url)) {
  const args = process.argv.slice(2);
  if (process.env.VILA_RENDER_LOCKED !== "1") {
    const project = process.cwd().match(/^(.*)[\\/]saida[\\/][^\\/]+[\\/]video-\d+[\\/]explainer(?:[\\/]|$)/i);
    const wrapper = process.env.VILA_RENDER_WRAPPER ||
      (project && path.join(project[1], "kit", "render_status.py"));
    if (wrapper && (process.env.VILA_RENDER_WRAPPER || fs.existsSync(wrapper))) {
      try {
        execFileSync(resolvePythonBin(), [wrapper, process.execPath, process.argv[1], ...args],
          { stdio: "inherit", windowsHide: true });
        process.exit(0);
      } catch (err) {
        if (!err.status) console.error(err.message);
        process.exit(err.status || 1);
      }
    }
  }
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: node core/render/render-video.mjs <style-or-html> [options]
Options:
  --aspect <16:9|9:16>    Canvas aspect ratio (default: 16:9)
  --fps <number>          Video frame rate (default: 30)
  --duration <sec>        Override render duration in seconds
  --scale <number>        Viewport scale factor (default: 1)
  --out <path.mp4>        Output MP4 file path
  --webp <path.webp>      Output looping animated WebP preview path
  --webp-width <px>       Animated WebP width (default: 640)
  --webp-dur <sec>        Animated WebP duration (default: 5.0)
  --poster <path.webp>    Output static WebP poster path
  --poster-time <sec>     Timestamp for poster frame
  --audio <path.wav>      Optional audio track to mux into MP4`);
    process.exit(0);
  }

  const getOpt = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };

  const target = args[0];
  const outMp4 = getOpt("--out");
  const outWebp = getOpt("--webp");
  const outPoster = getOpt("--poster");

  renderExplainer({
    target,
    aspect: getOpt("--aspect", "16:9"),
    fps: Number(getOpt("--fps", "30")),
    duration: getOpt("--duration") ? Number(getOpt("--duration")) : null,
    scale: Number(getOpt("--scale", "1")),
    outMp4,
    outWebp,
    webpWidth: Number(getOpt("--webp-width", "640")),
    webpDuration: Number(getOpt("--webp-dur", "5.0")),
    outPoster,
    posterTime: getOpt("--poster-time") ? Number(getOpt("--poster-time")) : null,
    audioPath: getOpt("--audio"),
  })
    .then((res) => {
      console.log(JSON.stringify({ ok: true, id: res.meta.id, aspect: res.aspect, outMp4, outWebp, outPoster }));
    })
    .catch((err) => {
      console.error("Render failed:", err.message);
      process.exit(1);
    });
}
