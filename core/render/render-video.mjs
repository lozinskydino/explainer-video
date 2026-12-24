#!/usr/bin/env node
/**
 * explainer-video · core/render/render-video.mjs
 * Deterministic frame-by-frame headless renderer -> H.264 MP4, Animated WebP preview, and WebP poster.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { startStaticServer, REPO_ROOT, isDirectCliRun, resolvePythonBin } from "./server.mjs";
import { launchHeadlessBrowser, resolveTargetUrl } from "./browser.mjs";
import { impressaoDaCena, medirVideo, nomeDoTrecho, renderDireto } from "./captura-direta.mjs";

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
    const contexts = [], pedidos = new Set();   // pedidos: tudo o que a cena carregou (impressão digital da captura direta)
    // Cada trabalhador do render paralelo tem a sua própria aba (contexto isolado) com a cena carregada.
    const extraBrowsers = [];
    const openPage = async (own = false) => {
      // own=true: um Chrome inteiro só para este trabalhador (abas do mesmo Chrome dividem um único processo de GPU e não escalam)
      const b = own ? await launchHeadlessBrowser() : browser;
      if (own) extraBrowsers.push(b);
      const ctx = await b.newContext({ viewport: { width: baseW, height: baseH }, deviceScaleFactor: scale });
      contexts.push(ctx);
      const p = await ctx.newPage();
      p.on("request", (q) => pedidos.add(q.url()));
      await p.goto(fullUrl, { waitUntil: "networkidle", timeout: 30000 });
      await p.waitForFunction(() => window.READY === true && typeof window.seekTo === "function", null, { timeout: 15000 });
      return p;
    };
    const page = await openPage();
    const context = { close: async () => {
      for (const c of contexts) await c.close().catch(() => {});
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
        const fase = `Renderizando ${Math.round(pct * 100)}% (${Math.round(feitos / fps)} de ${Math.round(totalFrames / fps)} s de vídeo)` +
          (reaproveitados ? ` · ${reaproveitados} trecho(s) reaproveitado(s)` : "") + (falta !== null ? ` · faltam ~${fmtMin(falta)}` : "");
        if (statusPath) {
          try { fs.writeFileSync(statusPath + ".tmp", JSON.stringify({ render_phase: fase, render_progress: pct })); fs.renameSync(statusPath + ".tmp", statusPath); } catch { /* a Vila lê de novo em 2 s */ }
        }
        return fase;
      };
      const relogio = setInterval(() => { const f = informar(); if (!statusPath) console.error(f); }, statusPath ? 2000 : 15000);

      // Captura direta pelo protocolo do Chrome em JPEG 85 (medido: ~7% mais rápida que page.screenshot em JPEG 92;
      // o vídeo é recomprimido pelo encoder de qualquer jeito). Se o protocolo falhar, volta ao screenshot normal.
      const JPEG_Q = 85;
      const cdps = new Map();
      const capture = async (p) => {
        let s = cdps.get(p);
        if (s === undefined) { s = await p.context().newCDPSession(p).catch(() => null); cdps.set(p, s); }
        if (s) {
          try {
            const { data } = await s.send("Page.captureScreenshot", { format: "jpeg", quality: JPEG_Q, optimizeForSpeed: true });
            return Buffer.from(data, "base64");
          } catch { cdps.set(p, null); }
        }
        return p.screenshot({ type: "jpeg", quality: JPEG_Q });
      };
      const hash = (buf) => crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16);

      // Trechos de 20 s. Cada trecho renderizado fica guardado junto com a "impressão digital" de 1 a cada 3 quadros
      // (a página é determinística: medido 120/120 quadros iguais, inclusive pulando). No render seguinte, um trecho cujos
      // quadros-amostra saem iguais é reaproveitado sem renderizar de novo; só o que mudou é refeito.
      // shortcut: uma mudança que dure menos de 3 quadros (0,1 s) entre duas amostras passa despercebida; baixe PASSO se isso importar.
      const SEG = fps * 20, PASSO = 3;
      const amostra = (f, from, to) => (f - from) % PASSO === 0 || f === to - 1;
      const htmlDir = path.dirname(resolved.absHtml);
      const chave = crypto.createHash("sha1").update(JSON.stringify([resolved.absHtml, resolved.extraQuery, viewW, viewH, fps, startTime, JPEG_Q, encodeArgs("x")])).digest("hex").slice(0, 10);
      const cacheDir = vila ? path.join(htmlDir, `.render-cache-${chave}`) : fs.mkdtempSync(path.join(path.dirname(absOut), ".partes-"));
      if (vila) {
        fs.mkdirSync(cacheDir, { recursive: true });
        // trechos de outro formato (tamanho/fps/encoder) e pedaços de renders antigos interrompidos não servem mais
        for (const d of fs.readdirSync(htmlDir)) if (d.startsWith(".render-cache-") && !d.startsWith(".render-cache-direto-") && path.join(htmlDir, d) !== cacheDir) fs.rmSync(path.join(htmlDir, d), { recursive: true, force: true });
        for (const dir of new Set([path.dirname(absOut), path.join(htmlDir, "_tmp")])) {
          try {
            for (const d of fs.readdirSync(dir)) {
              const pd = path.join(dir, d);
              if (d.startsWith(".partes-") && Date.now() - fs.statSync(pd).mtimeMs > 10 * 60 * 1000) fs.rmSync(pd, { recursive: true, force: true });
            }
          } catch { /* pasta não existe */ }
        }
      }

      const renderRange = (p, from, to, out, hs = []) => new Promise((resolve, reject) => {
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
              const buf = await capture(p);
              if (amostra(f, from, to)) hs.push(hash(buf));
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

      // Um trecho: reaproveita o guardado se as amostras saírem iguais; senão renderiza e guarda (manifesto só depois do vídeo).
      let reaproveitados = 0;
      const fazerTrecho = async (p, sg) => {
        const base = path.join(cacheDir, `seg-${String(sg.i).padStart(4, "0")}`), man = base + ".json";
        sg.out = base + ".mp4";
        let ant = null;
        try { ant = JSON.parse(fs.readFileSync(man, "utf8")); } catch { /* sem trecho guardado */ }
        if (ant && ant.from === sg.from && ant.to === sg.to && fs.existsSync(sg.out)) {
          let k = 0, contados = 0, igual = true;
          for (let f = sg.from; f < sg.to && igual; f++) {
            if (!amostra(f, sg.from, sg.to)) continue;
            await p.evaluate((sec) => window.seekTo(sec), startTime + f / fps);
            igual = hash(await capture(p)) === ant.h[k++];
            if (igual) { feitos += PASSO; contados += PASSO; }
          }
          feitos -= contados;
          if (igual && k === ant.h.length) { feitos += sg.to - sg.from; reaproveitados++; return; }
        }
        try { fs.unlinkSync(man); } catch { /* não havia */ }
        const hs = [], tmp = base + ".novo.mp4";
        await renderRange(p, sg.from, sg.to, tmp, hs);
        fs.renameSync(tmp, sg.out);
        fs.writeFileSync(man, JSON.stringify({ from: sg.from, to: sg.to, h: hs }));
      };

      // Render em paralelo: 4 Chromes (cada um com a sua aba e o seu ffmpeg) vão pegando os trechos em ordem, e no fim os
      // trechos são juntados sem recodificar. 4 de cada vez: a Vila roda até 2 renders juntos e uma GeForce aceita 8 sessões
      // NVENC, 2 x 4 = 8. Medido: 60 s de vídeo em 91 s -> 35 s.
      const juntar = (arquivos, dir) => {
        const list = path.join(dir, `lista-${process.pid}.txt`);
        fs.writeFileSync(list, arquivos.map((a) => `file '${a.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
        execFileSync("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", tmpSilent],
          { stdio: "ignore" });
        fs.unlinkSync(list);
      };
      const segs = [];
      for (let i = 0, f = 0; f < totalFrames; i++, f += SEG) segs.push({ i, from: f, to: Math.min(totalFrames, f + SEG) });
      const workers = Math.min(4, segs.length);

      // Captura direta (só na Vila; VILA_CAPTURA=foto desliga). Trechos prontos valem enquanto nenhum arquivo da cena mudar, então
      // mudar só o som ou retomar um render interrompido não refaz imagem. Conferir quadro a quadro custaria o mesmo que refazer.
      const limparDiretos = (menos) => {
        for (const d of fs.readdirSync(htmlDir)) if (d.startsWith(".render-cache-direto-") && path.join(htmlDir, d) !== menos) fs.rmSync(path.join(htmlDir, d), { recursive: true, force: true });
      };
      const capturaDireta = async () => {
        const marca = await impressaoDaCena(pedidos), carregados = new Set(pedidos);
        const id = crypto.createHash("sha1").update(JSON.stringify([marca || crypto.randomUUID(), resolved.extraQuery, viewW, viewH, fps, startTime, browser.version()])).digest("hex").slice(0, 10);
        const dir = path.join(htmlDir, `.render-cache-direto-${id}`);
        fs.mkdirSync(dir, { recursive: true });
        limparDiretos(dir);
        const fila = segs.filter((sg) => !fs.existsSync(nomeDoTrecho(dir, sg)));
        reaproveitados = segs.length - fila.length;
        feitos = segs.filter((sg) => !fila.includes(sg)).reduce((n, sg) => n + sg.to - sg.from, 0);
        let prox = 0, erro = null;
        const trabalhar = async (abrir) => {
          try {
            const p = await abrir;
            while (prox < fila.length && !erro) {
              const sg = fila[prox++], pronto = nomeDoTrecho(dir, sg), tmp = pronto.replace(/\.mp4$/, ".novo.mp4");
              await renderDireto(p, { from: sg.from, to: sg.to, out: tmp, W: viewW, H: viewH, fps, startTime, avancou: (n) => (feitos += n) });
              fs.renameSync(tmp, pronto);
            }
          } catch (e) { erro = erro || e; }
        };
        await Promise.all(Array.from({ length: Math.min(4, fila.length) }, (_, k) => trabalhar(k ? openPage(true) : page)));
        if (erro) throw erro;
        juntar(segs.map((sg) => nomeDoTrecho(dir, sg)), dir);
        const m = medirVideo(tmpSilent);
        if (m.quadros !== totalFrames || Math.abs(m.duracao - totalFrames / fps) > 0.05) throw new Error(`o vídeo saiu com ${m.quadros} quadros e ${m.duracao} s`);
        // A cena buscou arquivo novo no meio do render: a impressão digital não o cobre, então nada fica guardado.
        if (!marca || [...pedidos].some((u) => !carregados.has(u))) fs.rmSync(dir, { recursive: true, force: true });
        else for (const d of fs.readdirSync(dir)) if (!segs.some((sg) => nomeDoTrecho(dir, sg) === path.join(dir, d))) fs.rmSync(path.join(dir, d), { force: true });
        fs.rmSync(cacheDir, { recursive: true, force: true });   // os trechos da captura por foto não servem mais
        console.error(`Render (captura direta): ${reaproveitados} de ${segs.length} trechos de 20 s reaproveitados do render anterior; ${fila.length} renderizados.`);
      };
      let direto = false, primeira = page;
      if (vila && process.env.VILA_CAPTURA !== "foto" && viewW % 4 === 0 && viewH % 2 === 0) {
        try {
          await capturaDireta();
          direto = true;
        } catch (e) {
          console.error(`Captura direta não serviu (${e.message.split("\n")[0]}). Refazendo pela captura por foto.`);
          feitos = 0; reaproveitados = 0;
          for (const b of extraBrowsers.splice(0)) await b.close().catch(() => {});
          limparDiretos();
          primeira = await openPage(true);
        }
      }
      try {
        if (!direto) {
          const pages = [primeira, ...(await Promise.all(Array.from({ length: workers - 1 }, () => openPage(true))))];
          let prox = 0, erro = null;
          await Promise.all(pages.map(async (p) => {
            while (prox < segs.length && !erro) {
              try { await fazerTrecho(p, segs[prox++]); } catch (e) { erro = erro || e; }
            }
          }));
          if (erro) throw erro;
          juntar(segs.map((sg) => sg.out), cacheDir);
          if (vila) {   // trechos além do fim (o vídeo ficou mais curto) não servem mais
            for (const d of fs.readdirSync(cacheDir)) {
              const m = d.match(/^seg-(\d+)\./);
              if (m && Number(m[1]) >= segs.length) fs.rmSync(path.join(cacheDir, d), { force: true });
            }
          }
          console.error(`Render: ${reaproveitados} de ${segs.length} trechos de 20 s reaproveitados do render anterior; ${segs.length - reaproveitados} renderizados.`);
        }
      } finally {
        if (!vila) fs.rmSync(cacheDir, { recursive: true, force: true });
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
