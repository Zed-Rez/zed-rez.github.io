/* Euclid's Elements as a graph. No dependencies. */
(function () {
  'use strict';
  var ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII'];
  var COLORS = ['#8a8375', '#E77500', '#2a78b8', '#3a9a5c', '#b4489a', '#c9a227', '#1f9e9e', '#d2553c', '#6d5fc7',
    '#8a9a2a', '#3f5d8c', '#a8623a', '#4f8f77', '#9c3d55'];
  var DARK = document.documentElement.getAttribute('data-theme') === 'dark', INK = DARK ? '#e9e4da' : '#1a1a1a',
    RGB = DARK ? '233,228,218' : '26,26,26';
  var KINDS = [['prop', 'propositions'], ['def', 'definitions'], ['post', 'postulates'], ['cn', 'common notions']];
  var $ = function (id) { return document.getElementById(id); };
  var G, nodes, links, byId = {}, texts = {};
  var state = { books: {}, kinds: { prop: true, def: true, post: true, cn: true }, objs: {}, inProof: false,
    fam: {}, showFlawed: false, sel: -1, scope: 'everything' };
  var view = { x: 20, y: 20, k: 1 }, canvas = $('graph'), ctx = canvas.getContext('2d'), dpr = 1;
  var vis = [], outL = [], inL = [], up_ = {}, down_ = {}, alpha = 0, raf = 0, userMoved = false, act = [];

  fetch('data/graph.json').then(function (r) { return r.json(); }).then(init).catch(function (e) {
    $('status').textContent = 'Could not load the graph data (' + e.message + ').';
  });

  function init(g) {
    G = g; nodes = g.nodes; links = g.links;
    nodes.forEach(function (n, i) { n.i = i; byId[n.id] = n; byId[n.name.toLowerCase()] = n; outL[i] = []; inL[i] = []; });
    links.forEach(function (l, i) { outL[l[0]].push(i); inL[l[1]].push(i); });
    for (var b = 0; b <= 13; b++) state.books[b] = true;
    G.families.forEach(function (f, i) { state.fam[i] = true; });
    buildFilters(); resize(); layout(true);
    window.addEventListener('resize', function () { resize(); draw(); });
    window.addEventListener('hashchange', fromHash); fromHash();
  }

  /* ---------- filters ---------- */
  function chip(parent, label, pressed, onclick, cls, color) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'chip' + (cls ? ' ' + cls : ''); b.setAttribute('aria-pressed', pressed);
    b.innerHTML = (color ? '<span class="dot" style="background:' + color + '"></span>' : '') + label;
    b.addEventListener('click', function () { var v = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', v); onclick(v); });
    parent.appendChild(b); return b;
  }
  function buildFilters() {
    var bookChips = [];
    for (var b = 0; b <= 13; b++) (function (b) {
      bookChips[b] = chip($('books'), b ? ROMAN[b] : 'common', true, function (v) { state.books[b] = v; refresh(true); }, '', COLORS[b]);
    })(b);
    document.querySelectorAll('[data-books]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var v = btn.getAttribute('data-books') === 'all';
        for (var b = 0; b <= 13; b++) { state.books[b] = v; bookChips[b].setAttribute('aria-pressed', v); }
        refresh(true);
      });
    });
    KINDS.forEach(function (k) { chip($('kinds'), k[1], true, function (v) { state.kinds[k[0]] = v; refresh(true); }); });
    var groups = {}, objChips = [];
    G.objects.forEach(function (o) { (groups[o.group] = groups[o.group] || []).push(o); });
    Object.keys(groups).forEach(function (g) {
      var h = document.createElement('h3'); h.textContent = g; $('objects').appendChild(h);
      var d = document.createElement('div'); d.className = 'chips'; $('objects').appendChild(d);
      groups[g].forEach(function (o) {
        objChips.push(chip(d, o.label + ' <small>' + o.count + '</small>', false, function (v) {
          if (v) state.objs[o.id] = true; else delete state.objs[o.id]; refresh(true);
        }, 'obj'));
      });
    });
    $('clearObjects').addEventListener('click', function () {
      state.objs = {}; objChips.forEach(function (c) { c.setAttribute('aria-pressed', false); }); refresh(true);
    });
    $('inProof').addEventListener('change', function (e) { state.inProof = e.target.checked; refresh(true); });
    G.families.forEach(function (f, i) { chip($('sources'), f, true, function (v) { state.fam[i] = v; refresh(false); }); });
    $('showFlawed').addEventListener('change', function (e) { state.showFlawed = e.target.checked; refresh(false); });
    $('toggleFilters').addEventListener('click', function () { var on = document.querySelector('main').classList.toggle('filtering'); $('toggleFilters').setAttribute('aria-pressed', on); resize(); if (!userMoved) fit(); draw(); });
    $('search').addEventListener('change', function (e) { find(e.target.value); });
    document.querySelectorAll('[data-scope]').forEach(function (b) {
      b.addEventListener('click', function () { setScope(b.getAttribute('data-scope')); });
    });
  }
  function nodeOn(n) {
    if (!state.books[n.b] || !state.kinds[n.k]) return false;
    for (var o in state.objs) if (n.o.indexOf(o) < 0 && !(state.inProof && n.op.indexOf(o) >= 0)) return false;
    return true;
  }
  function linkOk(l) {
    if (l[4] === 1 && !state.showFlawed) return false;
    var m = 0; for (var i in state.fam) if (state.fam[i]) m |= 1 << i;
    return (l[2] & m) !== 0;
  }
  function linkOn(l) { return vis[l[0]] && vis[l[1]] && linkOk(l); }
  function setScope(v) {
    state.scope = v;
    document.querySelectorAll('[data-scope]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-scope') === v); });
    refresh(true);
  }
  /* everything the selected item rests on (up_) and everything that follows from it (down_) */
  function reach(start, lists, end, deep) {
    var seen = {}, q = [start];
    while (q.length) {
      var i = q.pop();
      lists[i].forEach(function (li) {
        var l = links[li], j = l[end];
        if (!linkOk(l) || seen[j] || j === start) return;
        seen[j] = 1; if (deep) q.push(j);
      });
    }
    return seen;
  }
  function refresh(relayout) {
    layout(relayout);
    if (state.sel >= 0) showPanel(nodes[state.sel]);
  }

  /* ---------- layout: a force-directed map, as in Obsidian's graph view ---------- */
  var seeded = false;
  function layout(restart) {
    var s = state.sel, scoped = s >= 0 && state.scope !== 'everything';
    up_ = {}; down_ = {};
    if (s >= 0) { var deep = state.scope !== 'direct'; up_ = reach(s, inL, 0, deep); down_ = reach(s, outL, 1, deep); }
    if (!seeded) {
      nodes.forEach(function (n) {
        var a = (n.b / 14) * 6.2832 + ((n.i * 53) % 97) * 0.0046, r = 120 + ((n.i * 37) % 260);
        n.x = Math.cos(a) * r; n.y = Math.sin(a) * r; n.vx = n.vy = 0;
        n.r = 3 + Math.sqrt(outL[n.i].length) * 0.9;
      });
      seeded = true;
    }
    act = [];
    nodes.forEach(function (n) {
      vis[n.i] = n.i === s || (nodeOn(n) && (!scoped || up_[n.i] || down_[n.i]));
      if (vis[n.i]) act.push(n);
    });
    var nl = 0; links.forEach(function (l) { if (linkOn(l)) nl++; });
    $('status').textContent = s >= 0 ? Object.keys(up_).length + ' before · ' + Object.keys(down_).length + ' after' : act.length + ' items';
    if (restart !== false) { alpha = 1; userMoved = false; if (!raf) raf = requestAnimationFrame(tick); } else draw();
  }
  function tick() {
    var n = act.length, i, j, a, b, dx, dy, d2, f, k = alpha, rep = n > 250 ? 900 : 1600;
    for (i = 0; i < n; i++) {
      a = act[i];
      for (j = i + 1; j < n; j++) {
        b = act[j]; dx = a.x - b.x; dy = a.y - b.y; d2 = dx * dx + dy * dy + 0.01;
        if (d2 > 90000) continue;
        f = rep * k / Math.max(d2, 36); dx *= f; dy *= f; a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
      }
      a.vx -= a.x * 0.012 * k; a.vy -= a.y * 0.012 * k;
    }
    for (i = 0; i < links.length; i++) {
      var l = links[i]; if (!linkOn(l)) continue;
      a = nodes[l[0]]; b = nodes[l[1]]; dx = b.x - a.x; dy = b.y - a.y;
      var d = Math.sqrt(dx * dx + dy * dy) + 0.01, w = 1 / Math.min(outL[l[0]].length, inL[l[1]].length, 12);
      f = (d - 46) / d * 0.22 * k * (0.35 + w); dx *= f; dy *= f; a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
    }
    for (i = 0; i < n; i++) {
      a = act[i]; a.vx *= 0.62; a.vy *= 0.62;
      var sp = Math.sqrt(a.vx * a.vx + a.vy * a.vy); if (sp > 25) { a.vx *= 25 / sp; a.vy *= 25 / sp; }
      a.x += a.vx; a.y += a.vy;
    }
    alpha *= 0.985;
    if (!userMoved) fit();
    draw();
    raf = alpha > 0.02 ? requestAnimationFrame(tick) : 0;
  }
  function fit() {
    var w = canvas.clientWidth, h = canvas.clientHeight, x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    act.forEach(function (n) { if (n.x < x0) x0 = n.x; if (n.x > x1) x1 = n.x; if (n.y < y0) y0 = n.y; if (n.y > y1) y1 = n.y; });
    if (!act.length) return;
    var W = Math.max(x1 - x0, 60) + 60, H = Math.max(y1 - y0, 60) + 60;
    view.k = Math.min(w / W, h / H, 2.2);
    view.x = w / 2 - (x0 + x1) / 2 * view.k; view.y = h / 2 - (y0 + y1) / 2 * view.k;
  }
  function resize() {
    dpr = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * dpr; canvas.height = canvas.clientHeight * dpr;
  }

  /* ---------- drawing ---------- */
  function draw() {
    var w = canvas.clientWidth, h = canvas.clientHeight, s = state.sel;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    ctx.translate(view.x, view.y); ctx.scale(view.k, view.k);
    ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
    var hot = [], i, l, lw = 1 / view.k, sparse = act.length < 140;
    ctx.lineWidth = 0.7 * lw; ctx.strokeStyle = s >= 0 && !sparse ? 'rgba(' + RGB + ',0.06)' : 'rgba(' + RGB + ',0.16)';
    ctx.beginPath();
    for (i = 0; i < links.length; i++) {
      l = links[i]; if (!linkOn(l)) continue;
      if (s >= 0 && (l[0] === s || l[1] === s || sparse)) { hot.push(l); continue; }
      ctx.moveTo(nodes[l[0]].x, nodes[l[0]].y); ctx.lineTo(nodes[l[1]].x, nodes[l[1]].y);
    }
    ctx.stroke();
    hot.forEach(function (l) {
      var direct = l[0] === s || l[1] === s;
      ctx.lineWidth = (direct ? 1.5 : 0.8) * lw; ctx.setLineDash(l[4] === 1 ? [4 * lw, 3 * lw] : []);
      ctx.strokeStyle = l[4] === 1 ? '#b33' : (l[1] === s || up_[l[1]]) ? (direct ? '#E77500' : 'rgba(231,117,0,0.45)') : (direct ? INK : 'rgba(' + RGB + ',0.3)');
      edge(nodes[l[0]], nodes[l[1]], true);
    });
    ctx.setLineDash([]);
    act.forEach(function (n) {
      var rel = n.i === s || up_[n.i] || down_[n.i], dim = s >= 0 && !rel;
      ctx.globalAlpha = dim ? 0.25 : 1; ctx.fillStyle = COLORS[n.b];
      shape(n, n.r + (n.i === s ? 3 : 0)); ctx.fill();
      if (n.i === s) { ctx.strokeStyle = INK; ctx.lineWidth = 1.5 * lw; shape(n, n.r + 5); ctx.stroke(); }
      else if (up_[n.i]) { ctx.strokeStyle = '#E77500'; ctx.lineWidth = 1.2 * lw; shape(n, n.r + 1.5); ctx.stroke(); }
      if (n.i === s || (rel && (sparse || view.k > 0.9)) || view.k > 1.15) {
        ctx.fillStyle = INK;
        ctx.font = (n.i === s ? '600 ' : '') + Math.max(9, 11 / view.k) + 'px "EB Garamond", Georgia, serif';
        ctx.fillText(n.name, n.x, n.y + n.r + 7 / view.k + 3);
      }
      ctx.globalAlpha = 1;
    });
  }
  function shape(n, r) {
    ctx.beginPath();
    if (n.k === 'prop') ctx.arc(n.x, n.y, r, 0, 6.2832);
    else if (n.k === 'def') ctx.rect(n.x - r * 0.85, n.y - r * 0.85, r * 1.7, r * 1.7);
    else { ctx.moveTo(n.x, n.y - r * 1.15); ctx.lineTo(n.x + r * 1.15, n.y); ctx.lineTo(n.x, n.y + r * 1.15); ctx.lineTo(n.x - r * 1.15, n.y); ctx.closePath(); }
  }
  function edge(a, b, arrow) {
    var ang = Math.atan2(b.y - a.y, b.x - a.x), ex = b.x - Math.cos(ang) * (b.r + 2), ey = b.y - Math.sin(ang) * (b.r + 2), u = 6 / Math.max(view.k, 0.6);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(ex, ey); ctx.stroke();
    if (arrow) {
      ctx.beginPath(); ctx.moveTo(ex, ey);
      ctx.lineTo(ex - Math.cos(ang - 0.4) * u, ey - Math.sin(ang - 0.4) * u);
      ctx.lineTo(ex - Math.cos(ang + 0.4) * u, ey - Math.sin(ang + 0.4) * u);
      ctx.closePath(); ctx.fillStyle = ctx.strokeStyle; ctx.fill();
    }
  }

  /* ---------- interaction ---------- */
  function hit(px, py) {
    var x = (px - view.x) / view.k, y = (py - view.y) / view.k, best = -1, bd = Math.pow(12 / view.k + 6, 2);
    nodes.forEach(function (n) {
      if (!vis[n.i]) return;
      var d = (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y);
      if (d < bd) { bd = d; best = n.i; }
    });
    return best;
  }
  var ptrs = {}, moved = false, pinch = 0;
  canvas.addEventListener('pointerdown', function (e) { try { canvas.setPointerCapture(e.pointerId); } catch (x) {} ptrs[e.pointerId] = [e.offsetX, e.offsetY]; moved = false; pinch = 0; });
  canvas.addEventListener('pointermove', function (e) {
    var p = ptrs[e.pointerId], ids = Object.keys(ptrs);
    if (p && ids.length === 2) {
      ptrs[e.pointerId] = [e.offsetX, e.offsetY];
      var a = ptrs[ids[0]], b = ptrs[ids[1]], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) zoom((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch);
      pinch = d; moved = true; return;
    }
    if (p) {
      var dx = e.offsetX - p[0], dy = e.offsetY - p[1];
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      view.x += dx; view.y += dy; userMoved = true; ptrs[e.pointerId] = [e.offsetX, e.offsetY]; draw(); return;
    }
    var h = hit(e.offsetX, e.offsetY), tip = $('tip');
    if (h >= 0) {
      tip.hidden = false; tip.textContent = nodes[h].name + ': ' + nodes[h].t.slice(0, 150) + (nodes[h].t.length > 150 ? '…' : '');
      tip.style.left = Math.min(e.offsetX + 12, canvas.clientWidth - 260) + 'px'; tip.style.top = (e.offsetY + 14) + 'px';
      canvas.style.cursor = 'pointer';
    } else { tip.hidden = true; canvas.style.cursor = 'grab'; }
  });
  function up(e) {
    var was = ptrs[e.pointerId]; delete ptrs[e.pointerId];
    if (was && !moved) { var h = hit(e.offsetX, e.offsetY); select(h); }
  }
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', function (e) { delete ptrs[e.pointerId]; });
  canvas.addEventListener('wheel', function (e) { e.preventDefault(); zoom(e.offsetX, e.offsetY, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  function zoom(px, py, f) {
    var k = Math.max(0.25, Math.min(5, view.k * f)); f = k / view.k;
    view.x = px - (px - view.x) * f; view.y = py - (py - view.y) * f; view.k = k; userMoved = true; draw();
  }
  function select(i) {
    state.sel = i; $('search').value = i < 0 ? '' : nodes[i].name;
    if (i < 0) { $('panel').innerHTML = ''; document.querySelector('main').classList.remove('reading'); resize(); history.replaceState(null, '', location.pathname); layout(state.scope !== 'everything'); return; }
    history.replaceState(null, '', '#' + encodeURIComponent(nodes[i].name));
    document.querySelector('main').classList.add('reading'); showPanel(nodes[i]); resize(); layout(state.scope !== 'everything');
  }
  function fromHash() {
    var h = decodeURIComponent(location.hash.slice(1)).toLowerCase(); if (h && byId[h]) { reveal(byId[h]); }
  }
  function reveal(n) { select(n.i); }
  function find(q) {
    q = q.trim().toLowerCase(); if (!q) return;
    var n = byId[q] || byId[q.replace(/^def\.? ?/, 'def ')] || byId[q.replace(/\s+/g, ' ')];
    if (!n) n = nodes.filter(function (m) { return vis[m.i] && m.t.toLowerCase().indexOf(q) >= 0; })[0];
    if (n) reveal(n); else $('status').textContent = 'Nothing found for "' + q + '".';
  }

  /* ---------- reading panel ---------- */
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function refBtn(id) { var n = byId[id]; return n ? '<button class="ref" data-go="' + n.i + '">' + esc(n.name) + '</button>' : esc(id); }
  var SRC = { cited: 'Fitzpatrick', inferred: 'inferred (earlier site data)', unsourced: 'unsourced (earlier site data)', candidate: 'model review' };
  function showPanel(n) {
    var p = $('panel');
    var head = '<h2>' + esc(n.name) + '</h2><div class="meta">' +
      (n.k === 'prop' ? 'Proposition' : n.k === 'def' ? 'Definition' : n.k === 'post' ? 'Postulate' : 'Common notion') +
      (n.b ? ', Book ' + ROMAN[n.b] : '') + (n.o.length ? ' · mentions ' + n.o.map(objLabel).join(', ') : '') + '</div>';
    p.innerHTML = head + '<blockquote>' + esc(n.t) + '</blockquote><p class="hint">Loading text…</p>';
    load(n.b, function (book) {
      if (state.sel !== n.i) return;
      var t = book[n.id] || {}, html = head + '<blockquote>' + esc(n.t) + '</blockquote>';
      if (t.gr) html += '<blockquote class="gr" lang="grc">' + esc(t.gr) + '</blockquote>';
      html += linkList('Uses', inL[n.i], 0) + linkList('Used by', outL[n.i], 1);
      if (t.steps) {
        html += '<h3>Proof, step by step</h3><ol class="steps">';
        var part = 'proof';
        t.steps.forEach(function (s) {
          if (s[3] !== part) { part = s[3]; html += '</ol><div class="part">' + (part.indexOf('lemma') === 0 ? 'Lemma' : 'Corollary') + '</div><ol class="steps" start="' + (t.steps.indexOf(s) + 1) + '">'; }
          html += '<li>' + esc(s[0]) + (s[1] ? '<span class="g gr" lang="grc">' + esc(s[1]) + '</span>' : '');
          if (s[2].length) html += '<span class="cite"> ⟵ ' + s[2].map(function (u) {
            return refBtn(u[0]) + ' (' + (SRC[u[1]] || u[1]) + (u[2] ? ', printed as ' + esc(nameOf(u[2])) : '') + ')';
          }).join(', ') + '</span>';
          html += '</li>';
        });
        html += '</ol>';
      }
      if (t.formal && t.formal.length) {
        html += '<h3>Modern formal re-proofs (not Euclid\'s own route)</h3><ul class="links">';
        t.formal.forEach(function (f) { html += '<li>' + esc(f[0]) + ': ' + (f[2].length ? f[2].map(refBtn).join(', ') : 'nothing cited') + '</li>'; });
        html += '</ul>';
      }
      p.innerHTML = html;
      p.querySelectorAll('[data-go]').forEach(function (b) { b.addEventListener('click', function () { reveal(nodes[+b.getAttribute('data-go')]); p.scrollTop = 0; }); });
    });
  }
  function nameOf(id) { return byId[id] ? byId[id].name : id; }
  function objLabel(id) { for (var i = 0; i < G.objects.length; i++) if (G.objects[i].id === id) return G.objects[i].label; return id; }
  function linkList(title, idx, end) {
    if (!idx.length) return '<h3>' + title + '</h3><p class="hint">Nothing recorded.</p>';
    var rows = idx.map(function (i) { return links[i]; }).sort(function (a, b) { return a[end] - b[end]; });
    return '<h3>' + title + ' (' + rows.length + ')</h3><ul class="links">' + rows.map(function (l) {
      return '<li' + (l[4] === 1 ? ' class="flawed"' : '') + '>' + refBtn(nodes[l[end]].id) +
        '<span class="src">' + esc(l[3]) + (l[4] === 1 ? ' — judged flawed: ' + esc(l[5] || '') : l[4] === 0 ? ' — checked against the proof' : '') + '</span></li>';
    }).join('') + '</ul>';
  }
  function load(b, cb) {
    if (texts[b]) return cb(texts[b]);
    fetch('data/book' + b + '.json').then(function (r) { return r.json(); }).then(function (d) { texts[b] = d; cb(d); })
      .catch(function () { cb({}); });
  }
})();
