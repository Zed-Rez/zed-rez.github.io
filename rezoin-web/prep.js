// prep.js -- photo -> the 512 x 512 faces the model reads, in the browser (the server takes nothing else).
// A port of coin-visualizer/app/src/autocrop.rs and preprocess.rs: find the coin(s) on a plain background (two coins =
// a combined obverse + reverse photo), else the infer_v6 framing (aspect split / whole frame); square centre crop; then
// Pillow's resize((512, 512), BILINEAR, reducing_gap=2.0), bit-exact (Image.reduce pre-shrink + fixed-point bilinear);
// sent as JPEG q92, the form the training faces were cached in (~80 KB vs ~400 KB as PNG: the server is on a home Wi-Fi).
// Images are decoded without EXIF rotation or colour management, as Pillow's Image.open(...).convert("RGB") does.
"use strict";
(function (root) {
  const S512 = 512;
  const PHOTO_EXT = ["jpg", "jpeg", "jfif", "png", "tif", "tiff", "webp", "bmp"];

  // ---- decode -------------------------------------------------------------------------------------------------------
  // {w, h, px: Uint8Array RGB}
  function rgbFromRGBA(w, h, a) {
    const px = new Uint8Array(w * h * 3);
    for (let i = 0, j = 0; i < w * h; i++, j += 4) { px[i * 3] = a[j]; px[i * 3 + 1] = a[j + 1]; px[i * 3 + 2] = a[j + 2]; }
    return { w, h, px };
  }

  const MAX_PIXELS = 60e6;

  async function decodeBrowser(blob) {
    const opts = { imageOrientation: "none", colorSpaceConversion: "none", premultiplyAlpha: "none" };
    let bm;
    try { bm = await createImageBitmap(blob, opts); }
    catch (e) { bm = await createImageBitmap(blob); }   // older browsers without the options
    if (bm.width * bm.height > MAX_PIXELS) { bm.close(); throw new Error("photo too large"); }
    const c = document.createElement("canvas"); c.width = bm.width; c.height = bm.height;
    const g = c.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });
    g.drawImage(bm, 0, 0); bm.close();
    return rgbFromRGBA(c.width, c.height, g.getImageData(0, 0, c.width, c.height, { colorSpace: "srgb" }).data);
  }

  let tiffLib = null;
  function loadScript(src, integrity) {
    return new Promise((ok, bad) => {
      const s = document.createElement("script"); s.src = src; s.integrity = integrity; s.crossOrigin = "anonymous";
      s.onload = ok; s.onerror = () => bad(new Error("could not load the TIFF reader")); document.head.appendChild(s);
    });
  }
  function tiff() {
    // UTIF.js reads TIFF (no browser but Safari does); pako inflates Deflate-compressed TIFFs. Loaded only when needed.
    tiffLib = tiffLib || loadScript("https://cdn.jsdelivr.net/npm/pako@2.1.0/dist/pako_inflate.min.js",
      "sha384-taEjHL+GUvC8IhXeCaTNUxz3O8ItsajGFLDFj4v/VJvM24HU36qP/6sRpuAGGfeT")
      .then(() => loadScript("https://cdn.jsdelivr.net/npm/utif@3.1.0/UTIF.js",
        "sha384-RyBmXHdfZ/Uon+ud+/AqSyWpUWnKYt2tkRG/P4gWoRUGDU+qIAV3tGBPNlYTBZEF"));
    return tiffLib;
  }
  async function decodeTiff(blob) {
    await tiff();
    const buf = await blob.arrayBuffer(), U = root.UTIF;
    const ifds = U.decode(buf);
    // the first full-resolution image (some TIFFs lead with a thumbnail)
    let best = ifds[0];
    for (const d of ifds) if ((d.t256 ? d.t256[0] : 0) * (d.t257 ? d.t257[0] : 0) > (best.t256 ? best.t256[0] : 0) * (best.t257 ? best.t257[0] : 0)) best = d;
    if (best.t256[0] * best.t257[0] > MAX_PIXELS) throw new Error("photo too large");
    U.decodeImage(buf, best);
    return rgbFromRGBA(best.width, best.height, U.toRGBA8(best));
  }

  function isTiff(head) {
    return (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0) || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0 && head[3] === 0x2a);
  }

  async function decode(file) {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (isTiff(head)) {
      try { return await decodeBrowser(file); } catch (e) { return decodeTiff(file); }   // Safari reads TIFF itself
    }
    return decodeBrowser(file);
  }

  function isPhoto(file) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    return PHOTO_EXT.includes(ext) || /^image\//.test(file.type || "");
  }

  // ---- Pillow: Image.resize(size, BILINEAR, reducing_gap) ------------------------------------------------------------
  const PRECISION_BITS = 32 - 8 - 2;
  const f32 = Math.fround;

  function crop(im, x0, y0, x1, y1) {
    // PIL Image.crop: integer box, areas outside the image are black
    const w = Math.max(x1 - x0, 0), h = Math.max(y1 - y0, 0), px = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      const sy = y0 + y;
      if (sy < 0 || sy >= im.h) continue;
      for (let x = 0; x < w; x++) {
        const sx = x0 + x;
        if (sx < 0 || sx >= im.w) continue;
        const s = (sy * im.w + sx) * 3, d = (y * w + x) * 3;
        px[d] = im.px[s]; px[d + 1] = im.px[s + 1]; px[d + 2] = im.px[s + 2];
      }
    }
    return { w, h, px };
  }

  // libImaging Reduce.c (UINT8 path), block sums with the float-derived fixed-point multiplier
  function pilReduce(im, xs, ys, rb) {
    const [bx, by] = rb, bw = rb[2] - rb[0], bh = rb[3] - rb[1];
    const ow = Math.floor((bw + xs - 1) / xs), oh = Math.floor((bh + ys - 1) / ys), out = new Uint8Array(ow * oh * 3);
    const div = (n) => Math.trunc(f32(4294967296 / f32(256 * n))) >>> 0;
    for (let y = 0; y < oh; y++) {
      const yf = by + y * ys, yt = Math.min(yf + ys, by + bh);
      for (let x = 0; x < ow; x++) {
        const xf = bx + x * xs, xt = Math.min(xf + xs, bx + bw), n = (xt - xf) * (yt - yf), m = div(n), amend = n >>> 1;
        for (let c = 0; c < 3; c++) {
          let ss = amend;
          for (let yy = yf; yy < yt; yy++) { let i = (yy * im.w + xf) * 3 + c; for (let xx = xf; xx < xt; xx++, i += 3) ss += im.px[i]; }
          out[(y * ow + x) * 3 + c] = Math.imul(ss, m) >>> 24;
        }
      }
    }
    return { w: ow, h: oh, px: out };
  }

  // precompute_coeffs + normalize_coeffs_8bpc for the bilinear filter (support 1.0)
  function coeffs(inSize, in0, in1, outSize) {
    const scale = f32(in1 - in0) / outSize, filterscale = Math.max(scale, 1), support = filterscale;
    const ksize = Math.ceil(support) * 2 + 1, bounds = new Int32Array(outSize * 2), kk = new Int32Array(outSize * ksize);
    const inv = 1 / filterscale, k = new Float64Array(ksize);
    for (let xx = 0; xx < outSize; xx++) {
      const center = in0 + (xx + 0.5) * scale;
      let ww = 0;
      const xmin = Math.max(Math.trunc(center - support + 0.5), 0);
      const xmax = Math.min(Math.trunc(center + support + 0.5), inSize) - xmin;
      for (let x = 0; x < xmax; x++) {
        const t = Math.abs((x + xmin - center + 0.5) * inv), w = t < 1 ? 1 - t : 0;
        k[x] = w; ww += w;
      }
      for (let x = 0; x < xmax; x++) {
        if (ww !== 0) k[x] /= ww;
        const v = k[x] * (1 << PRECISION_BITS);
        kk[xx * ksize + x] = k[x] < 0 ? Math.trunc(-0.5 + v) : Math.trunc(0.5 + v);
      }
      bounds[xx * 2] = xmin; bounds[xx * 2 + 1] = xmax;
    }
    return { ksize, bounds, kk };
  }

  const clip8 = (v) => { v = v >> PRECISION_BITS; return v < 0 ? 0 : v > 255 ? 255 : v; };

  // ImagingResampleInner with the bilinear filter, 3-band 8-bit path: horizontal pass, then vertical pass
  function resampleBilinear(im, ow, oh, b) {
    const needH = ow !== im.w || b[0] !== 0 || b[2] !== ow, needV = oh !== im.h || b[1] !== 0 || b[3] !== oh;
    const half = 1 << (PRECISION_BITS - 1);
    const cv = coeffs(im.h, b[1], b[3], oh);
    let cur = im;
    if (needH) {
      const ch = coeffs(im.w, b[0], b[2], ow), t = new Uint8Array(ow * im.h * 3);
      for (let y = 0; y < im.h; y++) {
        const line = y * im.w * 3;
        for (let xx = 0; xx < ow; xx++) {
          const xmin = ch.bounds[xx * 2], xmax = ch.bounds[xx * 2 + 1], ko = xx * ch.ksize;
          let s0 = half, s1 = half, s2 = half;
          for (let x = 0; x < xmax; x++) {
            const p = line + (x + xmin) * 3, kv = ch.kk[ko + x];
            s0 += im.px[p] * kv; s1 += im.px[p + 1] * kv; s2 += im.px[p + 2] * kv;
          }
          const o = (y * ow + xx) * 3;
          t[o] = clip8(s0); t[o + 1] = clip8(s1); t[o + 2] = clip8(s2);
        }
      }
      cur = { w: ow, h: im.h, px: t };
    }
    if (!needV) return cur;
    const out = new Uint8Array(cur.w * oh * 3);
    for (let yy = 0; yy < oh; yy++) {
      const ymin = cv.bounds[yy * 2], ymax = cv.bounds[yy * 2 + 1], ko = yy * cv.ksize;
      for (let xx = 0; xx < cur.w; xx++) {
        let s0 = half, s1 = half, s2 = half;
        for (let y = 0; y < ymax; y++) {
          const p = ((y + ymin) * cur.w + xx) * 3, kv = cv.kk[ko + y];
          s0 += cur.px[p] * kv; s1 += cur.px[p + 1] * kv; s2 += cur.px[p + 2] * kv;
        }
        const o = (yy * cur.w + xx) * 3;
        out[o] = clip8(s0); out[o + 1] = clip8(s1); out[o + 2] = clip8(s2);
      }
    }
    return { w: cur.w, h: oh, px: out };
  }

  function pilResizeBilinear(im, ow, oh, reducingGap) {
    if (im.w === ow && im.h === oh) return im;
    let box = [0, 0, im.w, im.h], src = im;
    let fx = Math.max(Math.trunc(im.w / ow / reducingGap), 0), fy = Math.max(Math.trunc(im.h / oh / reducingGap), 0);
    fx = fx || 1; fy = fy || 1;
    if (fx > 1 || fy > 1) {
      const supX = 0.5 * im.w / ow, supY = 0.5 * im.h / oh;
      const rb = [Math.max(Math.trunc(-supX), 0), Math.max(Math.trunc(-supY), 0), Math.min(Math.ceil(im.w + supX), im.w), Math.min(Math.ceil(im.h + supY), im.h)];
      src = pilReduce(im, fx, fy, rb);
      box = [(box[0] - rb[0]) / fx, (box[1] - rb[1]) / fy, (box[2] - rb[0]) / fx, (box[3] - rb[1]) / fy];
    }
    return resampleBilinear(src, ow, oh, box.map(f32));   // the C side takes the box as float
  }

  // square centre crop of a box, resized to 512 x 512 (infer_v6.faces / prep_cache512.crop); Python int() truncates
  function crop512(im, b) {
    const [x0, y0, x1, y1] = b, s = Math.min(x1 - x0, y1 - y0), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const c = crop(im, Math.trunc(cx - s / 2), Math.trunc(cy - s / 2), Math.trunc(cx + s / 2), Math.trunc(cy + s / 2));
    return pilResizeBilinear(c, S512, S512, 2.0);
  }

  // infer_v6.faces "auto": combined photos split at aspect >= 1.6 (left/right) or <= 1/1.6 (top/bottom)
  function faceBoxes(w, h, split) {
    const r = w / h;
    if (split && r >= 1.6) return [[0, 0, w / 2, h], [w / 2, 0, w, h]];
    if (split && r <= 1 / 1.6) return [[0, 0, w, h / 2], [0, h / 2, w, h]];
    return [[0, 0, w, h]];
  }

  // ---- autocrop -------------------------------------------------------------------------------------------------------
  // masks are Uint8Array 0/1, w x h; one step of scipy binary_dilation / erosion with the cross (border value 0)
  function step(m, w, h, dilate) {
    const o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, c = m[i], l = x > 0 ? m[i - 1] : 0, r = x + 1 < w ? m[i + 1] : 0, u = y > 0 ? m[i - w] : 0, d = y + 1 < h ? m[i + w] : 0;
      o[i] = dilate ? (c | l | r | u | d) : (c & l & r & u & d);
    }
    return o;
  }
  function iterate(m, w, h, dilate, n) { for (let i = 0; i < n; i++) m = step(m, w, h, dilate); return m; }
  const closing = (m, w, h, n) => iterate(iterate(m, w, h, true, n), w, h, false, n);
  const opening = (m, w, h, n) => iterate(iterate(m, w, h, false, n), w, h, true, n);

  // binary_fill_holes: background = what is 4-connected to the border
  function fillHoles(m, w, h) {
    const out = new Uint8Array(w * h), st = [];
    for (let x = 0; x < w; x++) st.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y++) st.push(y * w, y * w + w - 1);
    while (st.length) {
      const i = st.pop();
      if (out[i] || m[i]) continue;
      out[i] = 1;
      const x = i % w, y = (i / w) | 0;
      if (x > 0) st.push(i - 1);
      if (x + 1 < w) st.push(i + 1);
      if (y > 0) st.push(i - w);
      if (y + 1 < h) st.push(i + w);
    }
    for (let i = 0; i < w * h; i++) out[i] = out[i] ? 0 : 1;
    return out;
  }

  // ndimage.label (4-connectivity) + find_objects: per blob [y0, x0, y1, x1, area]
  function blobs(m, w, h) {
    const seen = new Uint8Array(w * h), out = [];
    for (let s = 0; s < w * h; s++) {
      if (!m[s] || seen[s]) continue;
      let y0 = h, x0 = w, y1 = 0, x1 = 0, a = 0;
      const st = [s]; seen[s] = 1;
      while (st.length) {
        const i = st.pop(), x = i % w, y = (i / w) | 0;
        if (y < y0) y0 = y; if (x < x0) x0 = x; if (y + 1 > y1) y1 = y + 1; if (x + 1 > x1) x1 = x + 1; a++;
        const push = (j) => { if (m[j] && !seen[j]) { seen[j] = 1; st.push(j); } };
        if (x > 0) push(i - 1);
        if (x + 1 < w) push(i + 1);
        if (y > 0) push(i - w);
        if (y + 1 < h) push(i + w);
      }
      out.push([y0, x0, y1, x1, a]);
    }
    return out;
  }

  // foreground mask at max side 400 and the scale factor; null if the background is not plain
  function foreground(im) {
    const f = Math.max(im.w, im.h) / 400;
    const gw = Math.max(Math.round(im.w / f), 1), gh = Math.max(Math.round(im.h / f), 1);
    const g = pilResizeBilinear(im, gw, gh, Infinity);
    const border = [];
    const px = (x, y) => { const i = (y * gw + x) * 3; return [g.px[i], g.px[i + 1], g.px[i + 2]]; };
    for (let x = 0; x < gw; x++) border.push(px(x, 0), px(x, gh - 1));
    for (let y = 0; y < gh; y++) border.push(px(0, y), px(gw - 1, y));
    // most common quantised border colour; its median is the background (scale bars sit on the edge)
    const key = (p) => Math.trunc(p[0] / 24) * 10000 + Math.trunc(p[1] / 24) * 100 + Math.trunc(p[2] / 24);
    const cnt = new Map();
    for (const p of border) { const k = key(p); cnt.set(k, (cnt.get(k) || 0) + 1); }
    let top = null, tc = -1;
    for (const [k, c] of cnt) if (c > tc || (c === tc && k < top)) { top = k; tc = c; }
    const bg = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const v = border.filter((p) => key(p) === top).map((p) => p[c]).sort((a, b) => a - b), n = v.length;
      bg[c] = n % 2 ? v[n >> 1] : f32((v[n / 2 - 1] + v[n / 2]) / 2);
    }
    const dist = (r, gg, b) => f32(f32(Math.abs(r - bg[0]) + Math.abs(gg - bg[1])) + Math.abs(b - bg[2]));
    const plain = border.filter((p) => dist(p[0], p[1], p[2]) < 40).length / border.length;
    if (plain < 0.3) return null;
    const m = new Uint8Array(gw * gh);
    for (let i = 0; i < gw * gh; i++) m[i] = dist(g.px[i * 3], g.px[i * 3 + 1], g.px[i * 3 + 2]) > 60 ? 1 : 0;
    return { m: fillHoles(closing(m, gw, gh, 3), gw, gh), w: gw, h: gh, f };
  }

  // coin-like blobs, largest box first: min side >= 40, aspect 0.75..1.33, off the edge, disc-like fill
  function coinLike(m, w, h) {
    const c = [];
    for (const [y0, x0, y1, x1, a] of blobs(m, w, h)) {
      const hh = y1 - y0, ww = x1 - x0, r = ww / hh;
      if (Math.min(hh, ww) < 40 || r < 0.75 || r > 1.33) continue;
      if (y0 <= 1 || x0 <= 1 || y1 >= h - 1 || x1 >= w - 1) continue;
      const fill = a / (hh * ww);
      if (fill < 0.62 || fill > 0.92) continue;
      c.push([hh * ww, [y0, x0, y1, x1]]);
    }
    c.sort((a, b) => b[0] - a[0]);   // stable, as Rust's sort_by
    return c.map((x) => x[1]);
  }

  function toBox(s, pad, f, w, h) {
    const [y0, x0, y1, x1] = s, m = pad + 0.04 * Math.max(y1 - y0, x1 - x0);
    return [Math.max((x0 - m) * f, 0), Math.max((y0 - m) * f, 0), Math.min((x1 + m) * f, w), Math.min((y1 + m) * f, h)];
  }
  const area = (s) => (s[2] - s[0]) * (s[3] - s[1]);

  // exactly two coin-like blobs of similar size, ordered left -> right (or top -> bottom)
  function two(fg, w, h, pad) {
    const c = coinLike(fg.m, fg.w, fg.h).slice(0, 3);
    if (c.length < 2 || (c.length === 3 && area(c[2]) > 0.5 * area(c[1])) || area(c[1]) < 0.5 * area(c[0])) return null;
    const cx = (s) => (s[1] + s[3]) / 2, cy = (s) => (s[0] + s[2]) / 2;
    const t = [c[0], c[1]];
    if (Math.abs(cx(t[0]) - cx(t[1])) >= Math.abs(cy(t[0]) - cy(t[1]))) t.sort((a, b) => cx(a) - cx(b));
    else t.sort((a, b) => cy(a) - cy(b));
    return t.map((s) => toBox(s, pad, fg.f, w, h));
  }

  // one clearly dominant coin-like blob
  function one(fg, w, h, pad) {
    const c = coinLike(fg.m, fg.w, fg.h);
    if (!c.length) return null;
    if (c.length === 1 || area(c[1]) < 0.5 * area(c[0])) return toBox(c[0], pad, fg.f, w, h);
    return null;
  }

  // face boxes: two coins (a combined obv + rev photo), one coin, or the infer_v6 framing; kind = pair|coin|split|frame
  function findFaces(im, auto) {
    const fallback = () => { const b = faceBoxes(im.w, im.h, true); return { boxes: b, kind: b.length === 2 ? "split" : "frame" }; };
    if (!auto) return fallback();
    const fg0 = foreground(im);
    if (!fg0) return fallback();
    const masks = [0, 4, 8].map((it) => [it, { ...fg0, m: it ? opening(fg0.m, fg0.w, fg0.h, it) : fg0.m }]);
    for (const [it, fg] of masks) { const b = two(fg, im.w, im.h, it); if (b) return { boxes: b, kind: "pair" }; }
    for (const [it, fg] of masks) { const b = one(fg, im.w, im.h, it); if (b) return { boxes: [b], kind: "coin" }; }
    return fallback();
  }

  // ---- v7 face normalisation ------------------------------------------------------------------------------------------
  // A port of coin-visualizer/app/src/coin_norm.rs (itself roman-coin-vit train/coin_norm.py): b12 was trained on faces
  // with the coin centred at 0.92 of the frame, a flat neutral background and a mild hue-keeping exposure stretch. Only
  // the model sees this face; the page shows the plain crop.
  const FILL = 0.92, NBG = [124, 116, 104];
  const cheb = (p, i, r, g, b) => Math.max(Math.abs(p[i * 3] - r), Math.abs(p[i * 3 + 1] - g), Math.abs(p[i * 3 + 2] - b));
  const distTo = (p, i, bg) => (bg.map ? cheb(p, i, bg.map[i * 3], bg.map[i * 3 + 1], bg.map[i * 3 + 2]) : cheb(p, i, bg.c[0], bg.c[1], bg.c[2]));

  // scipy.ndimage binary morphology: cross structure, border 0
  function morph(m, w, h, dilate, n) {
    for (; n > 0; n--) {
      const o = new Uint8Array(w * h);
      for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
        const l = x > 0 ? m[i - 1] : 0, r = x + 1 < w ? m[i + 1] : 0, u = y > 0 ? m[i - w] : 0, d = y + 1 < h ? m[i + w] : 0;
        o[i] = dilate ? m[i] | l | r | u | d : m[i] & l & r & u & d;
      }
      m = o;
    }
    return m;
  }
  const closeM = (m, w, h, n) => morph(morph(m, w, h, true, n), w, h, false, n);
  const openM = (m, w, h, n) => morph(morph(m, w, h, false, n), w, h, true, n);
  function fillHoles(m, w, h) {
    const out = new Uint8Array(w * h), st = [];
    for (let x = 0; x < w; x++) st.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y++) st.push(y * w, y * w + w - 1);
    while (st.length) {
      const i = st.pop();
      if (out[i] || m[i]) continue;
      out[i] = 1;
      const x = i % w, y = (i - x) / w;
      if (x > 0) st.push(i - 1);
      if (x + 1 < w) st.push(i + 1);
      if (y > 0) st.push(i - w);
      if (y + 1 < h) st.push(i + w);
    }
    return out.map((v) => 1 - v);
  }
  function labelM(m, w, h) {
    const lab = new Int32Array(w * h), objs = [];
    for (let s = 0; s < w * h; s++) {
      if (!m[s] || lab[s]) continue;
      const id = objs.length + 1, o = { y0: h, x0: w, y1: 0, x1: 0, a: 0 }, st = [s];
      lab[s] = id;
      const push = (j) => { if (m[j] && !lab[j]) { lab[j] = id; st.push(j); } };
      while (st.length) {
        const i = st.pop(), x = i % w, y = (i - x) / w;
        o.y0 = Math.min(o.y0, y); o.x0 = Math.min(o.x0, x); o.y1 = Math.max(o.y1, y + 1); o.x1 = Math.max(o.x1, x + 1); o.a++;
        if (x > 0) push(i - 1);
        if (x + 1 < w) push(i + 1);
        if (y > 0) push(i - w);
        if (y + 1 < h) push(i + w);
      }
      objs.push(o);
    }
    return { lab, objs };
  }

  // Otsu threshold over a 128-bin histogram
  function otsuN(x) {
    if (!x.length) return 0;
    let lo = Infinity, hi = -Infinity;
    for (const v of x) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!(hi > lo)) { hi = lo + 0.5; lo -= 0.5; }
    const n = 128, hist = new Float64Array(n), bw = (hi - lo) / n, w0 = [], m = [];
    for (const v of x) hist[Math.min(Math.trunc((v - lo) / bw), n - 1)]++;
    const c = (i) => lo + bw * (i + 0.5);
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) { a += hist[i]; b += hist[i] * c(i); w0.push(a); m.push(b); }
    let best = -Infinity, at = 0;
    for (let i = 0; i < n; i++) {
      const w1 = a - w0[i], v = w0[i] * w1 * (m[i] / Math.max(w0[i], 1) - (b - m[i]) / Math.max(w1, 1)) ** 2;
      if (v > best) { best = v; at = i; }
    }
    return c(at);
  }
  // of an already sorted array, linear interpolation
  function pct(v, q) { const p = q / 100 * (v.length - 1), i = Math.floor(p), f = p - i; return i + 1 < v.length ? v[i] * (1 - f) + v[i + 1] * f : v[i]; }
  // per-channel median of the pixels ix of p
  function median3(p, ix) {
    return [0, 1, 2].map((c) => { const v = Float32Array.from(ix, (i) => p[i * 3 + c]).sort(); return v.length ? pct(v, 50) : 0; });
  }

  // flat background candidates: the two commonest colours of the border, the commonest of the picture; plain = border share
  function bgCandidates(p, w, h) {
    const bd = [], all = Array.from({ length: w * h }, (_, i) => i), out = [];
    const rowOf = (y) => { for (let x = 0; x < w; x++) bd.push(y * w + x); }, colOf = (x) => { for (let y = 0; y < h; y++) bd.push(y * w + x); };
    rowOf(0); rowOf(h - 1); colOf(0); colOf(w - 1);
    if (h > 2) { rowOf(1); rowOf(h - 2); }
    if (w > 2) { colOf(1); colOf(w - 2); }
    const key = (i) => Math.trunc(p[i * 3] / 20) * 10000 + Math.trunc(p[i * 3 + 1] / 20) * 100 + Math.trunc(p[i * 3 + 2] / 20);
    for (const [ix, top] of [[bd, 2], [all, 1]]) {
      const cnt = new Map();
      for (const i of ix) { const k = key(i); cnt.set(k, (cnt.get(k) || 0) + 1); }
      for (const [k] of [...cnt].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, top)) {
        const c = median3(p, ix.filter((i) => key(i) === k));
        if (out.some((o) => Math.max(...o.c.map((v, j) => Math.abs(v - c[j]))) < 20)) continue;
        out.push({ c, plain: bd.filter((i) => cheb(p, i, c[0], c[1], c[2]) < 28).length / bd.length });
      }
    }
    return [out[0], ...out.slice(1).sort((a, b) => b.plain - a.plain)];
  }

  function solve6(A, b) {
    for (let c = 0; c < 6; c++) {
      let p = c;
      for (let r = c + 1; r < 6; r++) if (Math.abs(A[r][c]) >= Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      const d = Math.abs(A[c][c]) < 1e-12 ? 1e-12 : A[c][c];
      for (let r = c + 1; r < 6; r++) { const f = A[r][c] / d; for (let k = c; k < 6; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
    }
    const x = new Array(6).fill(0);
    for (let c = 5; c >= 0; c--) { let s = b[c]; for (let k = c + 1; k < 6; k++) s -= A[c][k] * x[k]; x[c] = s / (Math.abs(A[c][c]) < 1e-12 ? 1e-12 : A[c][c]); }
    return x;
  }
  // the background as a quadratic surface per channel, fitted twice to the pixels sel (outliers dropped the second time)
  function fitSurface(p, w, h, sel) {
    const basis = (i) => { const x = i % w, y = (i - x) / w, u = x / (Math.max(w, 2) - 1) * 2 - 1, v = y / (Math.max(h, 2) - 1) * 2 - 1; return [1, u, v, u * u, v * v, u * v]; };
    if (sel.length > 4000) { const step = sel.length / 4000, all = sel; sel = Array.from({ length: 4000 }, (_, k) => all[Math.trunc(k * step)]); }
    const X = sel.map(basis), coef = [0, 0, 0], r = new Float32Array(sel.length);
    let keep = sel.map(() => true);
    const at = (x, c) => { let s = 0; for (let j = 0; j < 6; j++) s += x[j] * coef[c][j]; return s; };
    for (let it = 0; it < 2; it++) {
      for (let c = 0; c < 3; c++) {
        const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), b = new Array(6).fill(0);
        X.forEach((x, k) => { if (keep[k]) for (let i = 0; i < 6; i++) { b[i] += x[i] * p[sel[k] * 3 + c]; for (let j = 0; j < 6; j++) A[i][j] += x[i] * x[j]; } });
        coef[c] = solve6(A, b);
      }
      X.forEach((x, k) => { r[k] = Math.max(...[0, 1, 2].map((c) => Math.abs(at(x, c) - p[sel[k] * 3 + c]))); });
      const lim = Math.max(3 * (r.length ? pct(Float32Array.from(r).sort(), 50) : 0), 12);
      keep = Array.from(r, (v) => v < lim);
    }
    const map = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) { const x = basis(i); for (let c = 0; c < 3; c++) map[i * 3 + c] = at(x, c); }
    return { map, plain: r.length ? r.filter((v) => v < 28).length / r.length : 0 };
  }

  function blobsN(p, w, h, bg, amin) {
    const d = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) d[i] = distTo(p, i, bg);
    const t = Math.max(Math.min(otsuN(d), 90), 16);
    const fg = openM(fillHoles(closeM(Uint8Array.from(d, (v) => (v > t ? 1 : 0)), w, h, 2), w, h), w, h, 2);
    return labelM(fg, w, h).objs.filter((o) => o.a >= amin * h * w).map((o) => {
      const hh = o.y1 - o.y0, ww = o.x1 - o.x0, cy = (o.y0 + o.y1) / 2, cx = (o.x0 + o.x1) / 2;
      return { a: o.a, cy, cx, hh, ww, r: (hh + ww) / 4, aspect: ww / hh, fill: o.a / (hh * ww), cut: (o.y0 === 0) + (o.x0 === 0) + (o.y1 >= h) + (o.x1 >= w),
        dc: Math.hypot((cy - h / 2) / h, (cx - w / 2) / w) };
    }).sort((a, b) => b.a - a.a);
  }
  // the coin among the blobs: [blob | null, how]
  function pickN(bl, h, w, rmin) {
    const rnd = bl.filter((b) => b.aspect >= 0.8 && b.aspect <= 1.25 && b.fill >= 0.66 && b.fill <= 0.92 && b.r >= rmin * Math.min(h, w) && b.cut <= 1);
    if (rnd.length) {
      if (rnd.length <= 3 && rnd.slice(1).some((b) => b.a >= 0.6 * rnd[0].a)) return [null, "two_coins"];
      if (rnd.length > 3 && rnd[3].a >= 0.6 * rnd[0].a) return [null, "many_coins"];
      return [rnd[0], "disc"];
    }
    const big = bl.find((b) => b.a >= 0.04 * h * w && b.dc < 0.25 && b.cut <= 1 && b.aspect >= 0.4 && b.aspect <= 2.5);
    return big ? [big, "blob"] : [null, "none"];
  }
  // share of near-background pixels [on the ring around the coin, inside it]
  function ringShare(p, w, h, b, bg) {
    let nr = 0, tr = 0, ni = 0, ti = 0;
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
      const dd = Math.hypot(y - b.cy, x - b.cx) / Math.max(b.r, 1);
      if (dd > 1.06 && dd < 1.3) { tr++; nr += distTo(p, i, bg) < 28; } else if (dd < 0.9) { ti++; ni += distTo(p, i, bg) < 28; }
    }
    return [tr ? nr / tr : 0, ti ? ni / ti : 1, tr > 0 && ti > 0];
  }

  function blurMask(m, S, sigma) {
    const r = Math.ceil(sigma * 3), k = [];
    for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
    const ks = k.reduce((a, b) => a + b), lim = (v) => Math.min(Math.max(v, 0), S - 1), t = new Float32Array(S * S), o = new Float32Array(S * S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = 0; for (let j = 0; j < k.length; j++) s += k[j] * m[y * S + lim(x + j - r)]; t[y * S + x] = s / ks; }
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = 0; for (let j = 0; j < k.length; j++) s += k[j] * t[lim(y + j - r) * S + x]; o[y * S + x] = s / ks; }
    return o;
  }

  // one face box of a photo -> the 512 px face the model reads (RGB bytes)
  function normalise(im, box) {
    const S = S512, NN = S * S, fb = crop(im, ...box.map(Math.trunc));
    if (Math.min(fb.w, fb.h) < 8) return Uint8Array.from({ length: NN * 3 }, (_, i) => NBG[i % 3]);
    const k = 320 / Math.max(fb.w, fb.h), gw = Math.max(Math.round(fb.w * k), 1), gh = Math.max(Math.round(fb.h * k), 1);
    const g = pilResizeBilinear(fb, gw, gh, Infinity).px, cands = bgCandidates(g, gw, gh);
    if (cands[0].plain < 0.55) {      // not one colour: also a smooth gradient / vignette
      const ring = [];
      for (let i = 0; i < gw * gh; i++) { const x = i % gw, y = (i - x) / gw; if (x < 2 || y < 2 || x + 2 >= gw || y + 2 >= gh) ring.push(i); }
      cands.push(fitSurface(g, gw, gh, ring));
    }
    // every candidate is tried: a round coin beats a framed object beats nothing, then the colour that surrounds the coin
    let best = null;
    for (const bg of cands) {
      if (bg.plain < 0.35) continue;
      let [b, how] = pickN(blobsN(g, gw, gh, bg, 0.01), gh, gw, 0.15);
      if (bg.plain < 0.55 && how !== "disc") { b = null; how = "busy_bg"; }
      const rank = how === "disc" ? 2 : b ? 1 : 0;
      let score = bg.plain;
      if (b) { const [ring, inside] = ringShare(g, gw, gh, b, bg); score = ring - inside; }
      if (!best || rank > best.rank || (rank === best.rank && score > best.score)) best = { rank, score, bg, b, how };
    }
    const plain = best ? best.bg.plain : Math.max(...cands.map((c) => c.plain));
    best = best || { bg: cands[0], b: null, how: "busy_bg" };
    let { bg, b, how } = best;
    if (!b && how === "none" && bg.c && plain >= 0.85) {      // a small coin alone on a large plain sheet
      const bl = blobsN(g, gw, gh, bg, 0.0008), [bb, hw] = pickN(bl, gh, gw, 0.03);
      if (hw === "disc" && bb.cut === 0) { b = bb; how = hw; }
      else {
        const o = bl.find((x) => x.cut === 0 && x.aspect >= 0.5 && x.aspect <= 2 && x.dc < 0.3 && x.fill >= 0.5);
        if (o && (bl.length === 1 || (o === bl[0] && o.a >= 4 * bl[1].a)) && o.a >= 0.002 * gh * gw) { b = o; how = "blob"; }
      }
    }
    // other flat candidates that surround the coin but are absent inside it are background too
    const extra = [];
    if (b) for (const c of cands) { if (!c.c || c === bg) continue; const [ring, inside, ok] = ringShare(g, gw, gh, b, c); if (ok && ring > 0.25 && inside < 0.05) extra.push(c.c); }
    const cx = b ? b.cx / k : fb.w / 2, cy = b ? b.cy / k : fb.h / 2;
    const r = b ? (how === "blob" ? Math.hypot(b.hh, b.ww) / 2 : b.r) / k : Math.min(fb.w, fb.h) / 2 * 0.97;
    // canvas: the coin centred, its diameter FILL of the side, padded with the background colour
    const side = 2 * r / FILL, bgc = bg.c || median3(bg.map, Array.from({ length: gw * gh }, (_, i) => i));
    const fc = plain >= 0.55 ? bgc.map((v) => Math.min(Math.max(Math.trunc(v), 0), 255)) : NBG, cs = Math.max(Math.ceil(side), 1);
    const canvas = { w: cs, h: cs, px: new Uint8Array(cs * cs * 3) }, ox = Math.round(side / 2 - cx), oy = Math.round(side / 2 - cy);
    for (let i = 0; i < cs * cs * 3; i += 3) { canvas.px[i] = fc[0]; canvas.px[i + 1] = fc[1]; canvas.px[i + 2] = fc[2]; }
    const xa = Math.max(0, -ox), xb = Math.min(fb.w, cs - ox);
    if (xb > xa) for (let y = Math.max(0, -oy); y < Math.min(fb.h, cs - oy); y++) canvas.px.set(fb.px.subarray((y * fb.w + xa) * 3, (y * fb.w + xb) * 3), ((y + oy) * cs + xa + ox) * 3);
    const out = Float32Array.from(pilResizeBilinear(canvas, S, S, 2.0).px);
    // the coin's mask at 512 px
    const rr = FILL * S / 2, dist = new Float64Array(NN);
    for (let i = 0; i < NN; i++) { const x = i % S, y = (i - x) / S; dist[i] = Math.hypot(y - S / 2 + 0.5, x - S / 2 + 0.5); }
    let mask;
    if (b) {
      let b2 = bg;
      if (bg.map) { const sel = []; for (let i = 0; i < NN; i++) if (dist[i] > rr * 1.08) sel.push(i); b2 = fitSurface(out, S, S, sel); }
      const d = new Float32Array(NN), inner = [];
      for (let i = 0; i < NN; i++) {
        d[i] = distTo(out, i, b2);
        for (const c of [fc, ...extra]) d[i] = Math.min(d[i], cheb(out, i, c[0], c[1], c[2]));
        if (dist[i] < rr * 1.08) inner.push(d[i]);
      }
      const t2 = Math.max(Math.min(otsuN(inner), 90), 18);
      let fg = openM(fillHoles(closeM(Uint8Array.from(d, (v) => (v > t2 ? 1 : 0)), S, S, 3), S, S), S, S, 2);
      for (let i = 0; i < NN; i++) if (dist[i] >= rr * 1.06) fg[i] = 0;
      const { lab, objs } = labelM(fg, S, S);
      if (objs.length) { let big = 0; objs.forEach((o, j) => { if (o.a > objs[big].a) big = j; }); fg = fillHoles(Uint8Array.from(lab, (l) => (l === big + 1 ? 1 : 0)), S, S); }
      const core = how === "disc" ? rr * 0.8 : 0;      // never cut into the coin's middle
      for (let i = 0; i < NN; i++) if (dist[i] < core) fg[i] = 1;
      mask = morph(fg, S, S, true, 2);
    } else {
      const corners = [];
      for (let i = 0; i < NN; i++) if (dist[i] > rr * 1.09) corners.push(i);
      const m = median3(out, corners), flat = corners.filter((i) => cheb(out, i, m[0], m[1], m[2]) < 30).length / corners.length;
      mask = Uint8Array.from(dist, (v) => (flat > 0.6 && v >= rr * 1.09 ? 0 : 1));
    }
    const soft = blurMask(mask, S, 1.2), lum = [];
    for (let i = 0; i < NN; i++) if (mask[i] && dist[i] < rr * 1.06) lum.push(out[i * 3] * 0.299 + out[i * 3 + 1] * 0.587 + out[i * 3 + 2] * 0.114);
    let gain = 1, off = 0;
    if (lum.length >= 500) {
      const y = Float32Array.from(lum).sort(), lo = pct(y, 1), hi = pct(y, 99);
      gain = Math.min(Math.max(215 / Math.max(hi - lo, 1), 0.85), 1.35); off = 127.5 - (lo + hi) / 2 * gain;
    }
    const px = new Uint8Array(NN * 3);
    for (let i = 0; i < NN; i++) for (let c = 0; c < 3; c++) {
      const v = Math.min(Math.max(out[i * 3 + c] * gain + off, 0), 255);
      px[i * 3 + c] = Math.min(Math.max(v * soft[i] + NBG[c] * (1 - soft[i]) + 0.5, 0), 255);
    }
    return px;
  }

  // ---- out ----------------------------------------------------------------------------------------------------------
  function toJPEG(face) {
    const c = document.createElement("canvas"); c.width = face.w; c.height = face.h;
    const g = c.getContext("2d"), d = g.createImageData(face.w, face.h);
    for (let i = 0; i < face.w * face.h; i++) { d.data[i * 4] = face.px[i * 3]; d.data[i * 4 + 1] = face.px[i * 3 + 1]; d.data[i * 4 + 2] = face.px[i * 3 + 2]; d.data[i * 4 + 3] = 255; }
    g.putImageData(d, 0, 0);
    return new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error("could not encode a face"))), "image/jpeg", 0.92));
  }

  // one photo -> its faces: 512 px JPEG blobs to show, and the normalised faces (RGB, 512 * 512 * 3) for the model
  async function photoFaces(file, auto) {
    const im = await decode(file);
    if (im.w < 64 || im.h < 64) throw new Error("photo too small");
    const { boxes, kind } = findFaces(im, auto);
    const faces = [], px = [];
    // one coin: normalise finds it in the whole photo itself, as in training
    const whole = kind === "coin" || kind === "frame";
    for (const b of boxes) { faces.push(await toJPEG(crop512(im, b))); px.push(normalise(im, whole ? [0, 0, im.w, im.h] : b)); }
    return { faces, px, kind };
  }

  root.CoinPrep = { PHOTO_EXT, isPhoto, decode, photoFaces, findFaces, crop512, normalise, pilResizeBilinear, faceBoxes };
})(typeof window !== "undefined" ? window : globalThis);
