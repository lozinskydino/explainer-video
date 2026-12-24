#!/usr/bin/env node
/** Captura direta: sai com quadros e duração certos, reaproveita, percebe mudança na cena e cai no plano B. Uso: node core/tests/captura-direta.test.mjs */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { medirVideo } from "../render/captura-direta.mjs";

const render = fileURLToPath(new URL("../render/render-video.mjs", import.meta.url));
const pasta = fs.mkdtempSync(path.join(os.tmpdir(), "captura-direta-"));
const cena = (extra = "") => fs.writeFileSync(path.join(pasta, "index.html"), `<!doctype html><body><script type="module">
import { ExplainerStage } from "/core/runtime/stage.js";
const st = new ExplainerStage({ id: "teste", title: "teste", duration: 2 });
st.start((t) => { st.ctx.fillStyle = "#13359D"; st.ctx.fillRect(0, 0, st.W, st.H); st.ctx.fillStyle = "#FFCB49"; st.ctx.fillRect(100 + t * 400, 300, 300, 300); });
${extra}</script></body>`);
const rodar = () => {
  const out = path.join(pasta, "v.mp4"), log = path.join(pasta, "log.txt"), fd = fs.openSync(log, "w");
  execFileSync(process.execPath, [render, path.join(pasta, "index.html"), "--duration", "2", "--out", out],
    { stdio: ["ignore", fd, fd], env: { ...process.env, VILA_RENDER_KEY: pasta, VILA_RENDER_LOCKED: "1", VILA_CAPTURA: "" } });
  fs.closeSync(fd);
  const m = medirVideo(out);
  assert.equal(m.quadros, 60); assert.ok(Math.abs(m.duracao - 2) < 0.05);
  return fs.readFileSync(log, "utf8");
};
try {
  cena(); assert.match(rodar(), /captura direta\): 0 de 1/);
  assert.match(rodar(), /captura direta\): 1 de 1/);
  cena("// mudou"); assert.match(rodar(), /captura direta\): 0 de 1/);
  cena('const d = document.createElement("div"); d.textContent = "fora"; d.style.cssText = "position:absolute;top:0;color:#fff"; document.body.append(d);');
  assert.match(rodar(), /Refazendo pela captura por foto/);
  console.log("captura direta: ok");
} finally { fs.rmSync(pasta, { recursive: true, force: true }); }
