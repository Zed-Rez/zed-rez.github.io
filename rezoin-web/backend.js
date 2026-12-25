// backend.js -- a module worker (Pyodide no longer runs in classic workers): the model (b12, distilled from v7, as ONNX, on ONNX Runtime Web: WebGPU, else the CPU) and the type search
// (search.py, on Pyodide). Nothing leaves the browser; the model and the catalogue are downloaded once and kept.
//   in   {id, op: "identify", faces: [Uint8Array 512*512*3]} | {id, op: "search", body}
//   out  {id, ok, result | error} | {meta} | {progress: text} | {fatal: text}
import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.bundle.min.mjs";
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";
const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
const CACHE = "rezoin-web-b12-1";
const mb = (n) => Math.round(n / 1e6);
let py = null, session = null, ep = "", DATA = "", modelBytes = null;
const note = (text) => postMessage({ progress: text });

// a file from the data host, kept in the browser's cache after the first visit
async function get(name, label) {
  const url = DATA + name;
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(url); if (hit) return new Uint8Array(await hit.arrayBuffer()); } catch (e) { /* no cache storage */ }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`could not download ${name} (${r.status})`);
  const total = +r.headers.get("Content-Length") || 0, reader = r.body.getReader(), parts = [];
  let got = 0, last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (label && got - last > 4e6) { last = got; note(total ? `${label}: ${mb(got)} of ${mb(total)} MB (first visit only)` : `${label}: ${mb(got)} MB`); }
  }
  const buf = new Uint8Array(got);
  let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  if (cache) cache.put(url, new Response(buf, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(got) } })).catch(() => {});
  return buf;
}

async function startSearch() {
  const [p, npz, cat, rows, code] = await Promise.all([
    loadPyodide({ indexURL: PYODIDE }).then(async (p) => { await p.loadPackage("numpy"); return p; }),
    get("types.npz"), get("cat.pkl.gz"), get("rows.bin"), fetch("search.py?v=3", { cache: "no-cache" }).then((r) => r.text()),
  ]);
  p.runPython(code);
  const start = p.globals.get("start");
  const meta = start(p.toPy(npz), p.toPy(cat), p.toPy(rows));
  py = { identify: p.globals.get("identify"), search: p.globals.get("search"), toPy: (x) => p.toPy(x) };
  postMessage({ meta: JSON.parse(meta) });
}

async function makeSession(provider) {
  const s = await ort.InferenceSession.create(modelBytes, { executionProviders: [provider], graphOptimizationLevel: "all" });
  session = s; ep = provider;
}
async function startModel() {
  ort.env.wasm.wasmPaths = ORT;
  try { caches.delete("rezoin-web-v6-1").catch(() => {}); } catch (e) { /* no cache storage */ }   // the model before this one
  modelBytes = await get("b12.onnx", "Downloading the model");
  note("Starting the model…");
  if (navigator.gpu) { try { await makeSession("webgpu"); } catch (e) { session = null; } }
  if (!session) await makeSession("wasm");
  note("");
}

async function forward(face) {
  const run = async () => (await session.run({ face: new ort.Tensor("uint8", face, [1, 512, 512, 3]) })).probs.data;
  try { return await run(); }
  catch (e) {
    if (ep !== "webgpu") throw e;
    await makeSession("wasm");      // the graphics card refused: the CPU is slower but always works
    return run();
  }
}

let ready = null;
function init(base) {
  DATA = base;
  // the search first (small), so the page has its option lists while the model downloads
  const s = startSearch(), m = startModel();
  ready = Promise.all([s, m]);
  ready.catch((e) => postMessage({ fatal: String(e && e.message || e) }));
}

let chain = Promise.resolve();
self.onmessage = (ev) => {
  const m = ev.data;
  if (m.op === "init") return init(m.base);
  chain = chain.then(async () => {
    try {
      await ready;
      let result;
      if (m.op === "identify") {
        const rows = [];
        for (let i = 0; i < m.faces.length; i++) {
          if (ep === "wasm") note(`Reading the coin on the CPU (no WebGPU here, so this takes a while): side ${i + 1} of ${m.faces.length}`);
          rows.push(py.toPy(await forward(m.faces[i])));
        }
        note("");
        result = JSON.parse(py.identify(py.toPy(rows)));
      } else if (m.op === "search") {
        const r = JSON.parse(py.search(JSON.stringify(m.body)));
        if (r === null) throw Object.assign(new Error("coin expired"), { code: 410 });
        result = r;
      } else throw new Error("unknown request");
      postMessage({ id: m.id, ok: true, result });
    } catch (e) { postMessage({ id: m.id, ok: false, error: String(e && e.message || e), code: e && e.code || 500 }); }
  });
};
