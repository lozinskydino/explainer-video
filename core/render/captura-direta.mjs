/**
 * Captura direta: o navegador entrega o H.264 já comprimido pela placa de vídeo e o FFmpeg só embala (sem foto JPEG por quadro).
 * Medido na Vila: 8 min 49 s de vídeo em 36 s, contra 176 s da captura por foto. Qualquer dúvida vira exceção, e o
 * render-video.mjs refaz tudo pela captura por foto.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const sha1 = (b) => crypto.createHash("sha1").update(b).digest("hex");
const comLimite = (promessa, ms, oque) => {
  let t;
  return Promise.race([promessa, new Promise((_, no) => (t = setTimeout(() => no(new Error(`${oque} parou de responder`)), ms)))])
    .finally(() => clearTimeout(t));
};

/** Impressão digital de tudo o que a página carregou. null = algo não pôde ser lido, então não dá para reaproveitar. */
export async function impressaoDaCena(urls) {
  try {
    const partes = await Promise.all([...urls].filter((u) => /^https?:/.test(u)).sort().map(async (u) => {
      const r = await fetch(u);
      return `${new URL(u).pathname}${new URL(u).search} ${r.status} ${sha1(Buffer.from(await r.arrayBuffer()))}`;
    }));
    return sha1(partes.join("\n") + sha1(fs.readFileSync(new URL(import.meta.url))));
  } catch {
    return null;
  }
}

/** Quantos quadros e segundos de vídeo o arquivo tem de verdade. */
export function medirVideo(arq) {
  const s = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=nb_frames,duration", "-of", "json", arq]).toString()).streams[0];
  return { quadros: Number(s.nb_frames), duracao: Number(s.duration) };
}

// Roda dentro da página. A conversão de cor é feita aqui (BT.601, faixa completa) para o arquivo sair no mesmo padrão da captura
// por foto: as montagens dos canais (overlay_cuda com setparams smpte170m) dependem disso.
function prepararPagina({ W, H, fps }) {
  const canvas = document.getElementById("explainer-canvas");
  if (!canvas || canvas.width !== W || canvas.height !== H) throw new Error("a cena não usa a tela única do palco neste tamanho");
  if (typeof VideoEncoder === "undefined") throw new Error("navegador sem VideoEncoder");
  const gl = new OffscreenCanvas(W / 4, H * 1.5).getContext("webgl2", { antialias: false });
  if (!gl) throw new Error("sem WebGL2");
  const pr = gl.createProgram();
  for (const [tipo, fonte] of [[gl.VERTEX_SHADER, `#version 300 es
void main(){ gl_Position = vec4(gl_VertexID==1?3.:-1., gl_VertexID==2?3.:-1., 0, 1); }`], [gl.FRAGMENT_SHADER, `#version 300 es
precision highp float; uniform sampler2D t; out vec4 o; const int H=${H};
vec3 p(int x,int y){ vec4 c=texelFetch(t, ivec2(x,y), 0); return mix(vec3(6,8,13)/255., c.rgb, c.a); }  // fundo do palco (#06080D)
float Y(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
vec2 uv(int x,int y){ vec3 c=(p(x,y)+p(x+1,y)+p(x,y+1)+p(x+1,y+1))/4.; float l=Y(c); return vec2((c.b-l)/1.772,(c.r-l)/1.402)+128./255.; }
void main(){ ivec2 q=ivec2(gl_FragCoord.xy); int x=q.x*4;
  if(q.y<H) o=vec4(Y(p(x,q.y)),Y(p(x+1,q.y)),Y(p(x+2,q.y)),Y(p(x+3,q.y)));
  else { int y=(q.y-H)*2; o=vec4(uv(x,y),uv(x+2,y)); } }`]]) {
    const s = gl.createShader(tipo);
    gl.shaderSource(s, fonte); gl.compileShader(s); gl.attachShader(pr, s);
  }
  gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error("conversor de cor não compilou");
  gl.useProgram(pr); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.viewport(0, 0, W / 4, H * 1.5);
  const nv12 = new Uint8Array(W * H * 1.5);
  const converter = (img) => {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, W / 4, H * 1.5, gl.RGBA, gl.UNSIGNED_BYTE, nv12);
    if (gl.isContextLost() || gl.getError()) throw new Error("a placa de vídeo falhou na conversão de cor");
  };
  const quadro = (timestamp) => {
    converter(canvas);
    return new VideoFrame(nv12, { format: "NV12", codedWidth: W, codedHeight: H, timestamp, duration: Math.round(1e6 / fps),
      colorSpace: { matrix: "bt470bg", primaries: "bt709", transfer: "bt709", fullRange: true } });
  };
  // Nada visível pode existir fora do canvas principal: não entraria no vídeo.
  const conferirCamadas = () => {
    const simples = (e) => { const c = getComputedStyle(e); return c.filter === "none" && c.opacity === "1" && c.transform === "none" && c.mixBlendMode === "normal"; };
    for (const e of document.body.querySelectorAll("*")) {
      if (/^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(e.tagName)) continue;
      if (e === canvas || e.contains(canvas)) { if (!simples(e)) throw new Error("há efeito de página sobre a tela do vídeo"); continue; }
      const c = getComputedStyle(e);
      const vazio = /^(DIV|SPAN)$/.test(e.tagName) && ![...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) &&
        c.backgroundImage === "none" && c.backgroundColor === "rgba(0, 0, 0, 0)" && c.boxShadow === "none" && c.borderStyle === "none";
      if (!vazio && c.display !== "none") throw new Error(`há conteúdo fora da tela do vídeo (${e.tagName.toLowerCase()})`);
    }
  };
  // Média de cada bloco de 40x40 do que vai para o codificador (luz e cor).
  const blocos = (img) => {
    converter(img);
    const c = W / 40, m = new Float64Array(c * ((H * 1.5) / 20 + 1)), n = new Float64Array(m.length);
    for (let y = 0; y < H * 1.5; y += 2) for (let x = 0; x < W; x += 2) {
      const cor = y >= H, k = cor ? (c * H) / 40 + ((y - H) / 20 | 0) * c + (x / 40 | 0) : (y / 40 | 0) * c + (x / 40 | 0);
      m[k] += nv12[y * W + x]; n[k]++;
    }
    return m.map((v, k) => (n[k] ? v / n[k] : 0));
  };
  // O codificador do navegador não percebe troca de cena e deixa manchas da anterior. Pedimos um quadro completo no corte seco e
  // no primeiro quadro calmo depois de uma fusão. Mede a luz média de blocos de 120x120: textura em movimento não conta.
  const col = Math.ceil(W / 120), lin = Math.ceil(H / 120);
  let luz = null, mudancaAntes = 0, acabouDeTrocar = false;
  const trocouDeCena = () => {
    const m = new Float64Array(col * lin), n = new Float64Array(col * lin);
    for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) { const k = (y / 120 | 0) * col + (x / 120 | 0); m[k] += nv12[y * W + x]; n[k]++; }
    let mudanca = 0;
    for (let k = 0; k < m.length; k++) { m[k] /= n[k]; if (luz) mudanca += Math.abs(m[k] - luz[k]) / m.length; }
    const trocou = (mudanca > 8 && mudanca > 4 * mudancaAntes) || (!acabouDeTrocar && mudancaAntes > 2 && mudanca < mudancaAntes / 3);
    luz = m; mudancaAntes = mudanca; acabouDeTrocar = trocou;
    return trocou;
  };
  let enc = null, erro = null, partes = [];
  window.__direta = {
    async abrir(cfg) {
      if (!(await VideoEncoder.isConfigSupported(cfg)).supported) throw new Error("H.264 pela placa de vídeo indisponível");
      partes = []; erro = null; luz = null; mudancaAntes = 0; acabouDeTrocar = false;
      enc = new VideoEncoder({ output: (c) => { const u = new Uint8Array(c.byteLength); c.copyTo(u); partes.push(u); }, error: (e) => (erro = e) });
      enc.configure(cfg);
    },
    // Compara a tela do vídeo com a foto da página inteira: se diferirem, algo está ficando de fora.
    async igualFoto(b64) {
      conferirCamadas();
      const foto = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
      const a = blocos(canvas), b = blocos(foto);
      if (a.some((v, k) => Math.abs(v - b[k]) > 6)) throw new Error("a tela do vídeo não bate com a página");
    },
    async lote({ de, ate, inicioTrecho, startTime, ultimo }) {
      conferirCamadas();
      for (let f = de; f < ate; f++) {
        window.seekTo(startTime + f / fps);
        const n = f - inicioTrecho, v = quadro(Math.round((n * 1e6) / fps));
        const trocou = trocouDeCena();
        enc.encode(v, { keyFrame: trocou || n % (fps * 2) === 0 });
        v.close();
        while (enc.encodeQueueSize > 4 && !erro) await new Promise((k) => { enc.addEventListener("dequeue", k, { once: true }); setTimeout(k, 200); });
        if (erro) throw erro;
      }
      if (ultimo) { await enc.flush(); enc.close(); if (erro) throw erro; }
      const blob = new Blob(partes.splice(0));
      return new Promise((ok, no) => {
        const l = new FileReader();
        l.onload = () => ok(l.result.slice(l.result.indexOf(",") + 1)); l.onerror = () => no(l.error);
        l.readAsDataURL(blob);
      });
    },
  };
}

const preparadas = new WeakMap();

/** Renderiza os quadros [from, to) em `out`. `avancou(n)` recebe quantos quadros acabaram de sair. */
export async function renderDireto(p, { from, to, out, W, H, fps, startTime, avancou }) {
  if (!preparadas.has(p)) {
    await p.evaluate(prepararPagina, { W, H, fps });
    preparadas.set(p, await p.context().newCDPSession(p));
  }
  const cdp = preparadas.get(p);
  for (const f of new Set([from, Math.floor((from + to) / 2), to - 1])) {
    await p.evaluate((s) => window.seekTo(s), startTime + f / fps);
    const { data } = await comLimite(cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 85, optimizeForSpeed: true }), 30000, "a conferência");
    await p.evaluate((b) => window.__direta.igualFoto(b), data);
  }
  await p.evaluate((c) => window.__direta.abrir(c), {   // mesmo teto de 6 Mbps e quadro-chave a cada 2 s do "render leve"
    codec: "avc1.64002a", width: W, height: H, framerate: fps, bitrate: 6e6, bitrateMode: "variable",
    latencyMode: "quality", hardwareAcceleration: "prefer-hardware", avc: { format: "annexb" },
  });
  // setts: sem isto o H.264 cru sai com a duração errada (352 s em vez de 529 s no teste)
  const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "h264", "-framerate", String(fps), "-i", "-", "-c", "copy",
    "-bsf:v", `setts=ts=N/(${fps}*TB):duration=1/(${fps}*TB)`, "-video_track_timescale", String(fps * 512), out], { stdio: ["pipe", "ignore", "pipe"] });
  let log = "";
  ff.stderr.on("data", (d) => (log = (log + d).slice(-500)));
  ff.stdin.on("error", () => {});
  const fim = new Promise((ok, no) => {
    ff.on("error", no);
    ff.on("close", (c) => (c === 0 ? ok() : no(new Error(`FFmpeg saiu com ${c}: ${log}`))));
  });
  fim.catch(() => {});
  try {
    for (let f = from; f < to; f += fps) {
      const ate = Math.min(to, f + fps);
      const b64 = await comLimite(p.evaluate((o) => window.__direta.lote(o), { de: f, ate, inicioTrecho: from, startTime, ultimo: ate === to }), 120000, "a captura direta");
      if (b64 && !ff.stdin.write(Buffer.from(b64, "base64"))) await Promise.race([fim, new Promise((k) => ff.stdin.once("drain", k))]);
      avancou(ate - f);
    }
    ff.stdin.end();
    await fim;
  } catch (e) {
    ff.kill("SIGKILL");
    throw e;
  }
  const m = medirVideo(out);
  if (m.quadros !== to - from || Math.abs(m.duracao - (to - from) / fps) > 0.05) throw new Error(`trecho saiu com ${m.quadros} quadros e ${m.duracao} s`);
}

export const nomeDoTrecho = (dir, s) => path.join(dir, `direto-${String(s.i).padStart(4, "0")}-${s.from}-${s.to}.mp4`);
