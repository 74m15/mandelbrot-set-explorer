import { createIcons, icons } from 'https://cdn.jsdelivr.net/npm/lucide@latest/+esm';
import { PALETTES, buildLUT, LUT_SIZE } from './palettes.js';
import { CpuRenderer } from './cpu.js';
import { GlRenderer } from './gl.js';

const $ = id => document.getElementById(id);
const refreshIcons = () => createIcons({ icons });

/* ------------------------------------------------------------------ state */
const HOME = { cx: -0.75, cy: 0, r: 1.25 }; // shows -2-1.25i .. 0.5+1.25i
const DEFAULTS = {
  algorithm: 'naive', iter: 500, autoIter: true, cardioid: true, periodicity: true, res: '1x',
  palette: 'ultra', coloring: 'smooth', mapping: 'sqrt', density: 0, offset: 0, interior: '#000000', animate: false,
};
const PREFS_KEY = 'mandelbrot-explorer-prefs';
let S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')); } catch {}
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(S)); } catch {} };

let view = { ...HOME };
const history = [];
let hIndex = -1;
const HISTORY_MAX = 100;

const ALGO_DESC = {
  naive: 'Computes every pixel once with the escape-time iteration, split into tiles across all CPU cores. Full float64 precision.',
  progressive: 'Draws a coarse 16×16 block image first, then refines 8 → 4 → 2 → 1. Each pass reuses every previously computed sample and only computes the new ¾ of points.',
  mariani: 'Mariani–Silver subdivision: traces the border of each rectangle; if it has a uniform dwell, the inside is filled without iterating. Very fast on large interior or flat regions.',
  gl: 'Runs on the GPU with 32-bit floats. Extremely fast, but pixelates beyond roughly 10⁵× zoom.',
  'gl-ds': 'GPU with emulated double precision (double-single arithmetic). Slower than single precision but sharp down to roughly 10¹²× zoom.',
};

const PRESETS = [
  { name: 'Full set', cx: -0.75, cy: 0, zoom: 1 },
  { name: 'Seahorse Valley', cx: -0.7453, cy: 0.1127, zoom: 150 },
  { name: 'Elephant Valley', cx: 0.2850, cy: 0.0100, zoom: 60 },
  { name: 'Triple Spiral', cx: -0.0880, cy: 0.6540, zoom: 80 },
  { name: 'Mini Mandelbrot', cx: -1.768778833, cy: -0.001738996, zoom: 4000 },
  { name: 'Dendrite at i', cx: 0, cy: 1, zoom: 60 },
  { name: 'Deep Spiral', cx: -0.743643887037151, cy: 0.131825904205330, zoom: 300000 },
];

/* ------------------------------------------------------------------ elements */
const stage = $('stage');
const ghost = $('ghost'), gctx = ghost.getContext('2d');
const cpuCanvas = $('cpu'), glCanvas = $('gl');
const snap = document.createElement('canvas'), sctx = snap.getContext('2d');
let snapView = null;

const cpu = new CpuRenderer(cpuCanvas);
const glr = new GlRenderer(glCanvas);
if (!glr.ok) {
  for (const v of ['gl', 'gl-ds']) { const o = document.querySelector(`#algorithm option[value="${v}"]`); o.disabled = true; o.textContent += ' (unavailable)'; }
  if (S.algorithm.startsWith('gl')) S.algorithm = 'naive';
}
$('threadInfo').textContent = `${cpu.threads} CPU threads · WebGL ${glr.ok ? 'ready' : 'unavailable'}`;

const isGL = () => S.algorithm.startsWith('gl');
const active = () => (isGL() ? glr : cpu);
const activeCanvas = () => (isGL() ? glCanvas : cpuCanvas);

/* ------------------------------------------------------------------ geometry */
let cw = 1, ch = 1, W = 1, H = 1;
const resFactor = () => (S.res === 'half' ? 0.5 : S.res === 'native' ? Math.min(window.devicePixelRatio || 1, 3) : 1);
const cssScale = () => (2 * view.r) / Math.min(cw, ch);
const pxScale = () => (2 * view.r) / Math.min(W, H);
const zoomOf = r => HOME.r / r;
const toC = (x, y) => ({ re: view.cx + (x - cw / 2) * cssScale(), im: view.cy - (y - ch / 2) * cssScale() });

function measure() {
  cw = Math.max(1, stage.clientWidth); ch = Math.max(1, stage.clientHeight);
  let f = resFactor();
  const MAXPX = 16e6;
  if (cw * ch * f * f > MAXPX) f = Math.sqrt(MAXPX / (cw * ch));
  W = Math.max(1, Math.round(cw * f)); H = Math.max(1, Math.round(ch * f));
}

function applySize() {
  ghost.width = W; ghost.height = H;
  cpu.resize(W, H);
  if (glr.ok) glr.resize(W, H);
}

/* ------------------------------------------------------------------ render pipeline */
let changing = false, rendering = false, renderTimer = 0, drawnView = null;
let doneWaiters = [];

function snapshot() {
  if (!drawnView) return;
  snap.width = drawnView.W; snap.height = drawnView.H;
  sctx.clearRect(0, 0, snap.width, snap.height);
  sctx.drawImage(ghost, 0, 0, snap.width, snap.height);
  sctx.drawImage(activeCanvas(), 0, 0, snap.width, snap.height);
  snapView = drawnView;
}

function drawGhost() {
  gctx.clearRect(0, 0, W, H);
  if (!snapView) return;
  const s = pxScale(), sv = snapView, k = sv.scale / s;
  const dx = W / 2 + (sv.cx - (sv.W / 2) * sv.scale - view.cx) / s;
  const dy = H / 2 - (sv.cy + (sv.H / 2) * sv.scale - view.cy) / s;
  gctx.imageSmoothingEnabled = k < 4;
  gctx.drawImage(snap, dx, dy, sv.W * k, sv.H * k);
}

function beginChange() {
  if (!changing) {
    snapshot();
    changing = true;
    cpu.cancel(); if (glr.ok) glr.cancel();
    cpu.clear(); if (glr.ok) glr.clear();
    setRendering(false, true);
  }
}

function invalidate(delay = 0) {
  beginChange();
  drawGhost();
  updateHud();
  clearTimeout(renderTimer);
  renderTimer = setTimeout(startRender, delay);
}

function effectiveIter() {
  if (!S.autoIter) return S.iter;
  const z = zoomOf(view.r);
  return Math.min(100000, Math.round(S.iter * Math.max(1, 1 + 0.22 * Math.log2(Math.max(1, z)))));
}

function colorParams() {
  return { palette: S.palette, coloring: S.coloring, mapping: S.mapping, density: Math.pow(10, S.density), offset: S.offset, interior: S.interior };
}
function renderParams() {
  return { algorithm: S.algorithm, maxIter: effectiveIter(), cardioid: S.cardioid, periodicity: S.periodicity && !isGL(), de: S.coloring === 'de', scale: pxScale(), cx: view.cx, cy: view.cy };
}

function startRender() {
  clearTimeout(renderTimer);
  if (pointers.size) return; // wait until the gesture ends
  changing = false;
  commitHistory();
  const p = renderParams();
  drawnView = { cx: view.cx, cy: view.cy, scale: p.scale, W, H };
  setRendering(true);
  if (isGL()) glr.render(p, colorParams());
  else { cpu.setColor(colorParams()); cpu.render(p); }
  updateHud();
}

function setRendering(on, silent) {
  rendering = on;
  const bar = $('progress');
  if (on) { bar.style.opacity = 1; bar.style.width = '0%'; }
  else if (!silent) { bar.style.width = '100%'; setTimeout(() => { if (!rendering) bar.style.opacity = 0; }, 250); }
  else bar.style.opacity = 0;
}

const onProgress = f => { $('progress').style.width = (f * 100).toFixed(1) + '%'; };
const onDone = ({ ms, ratio }) => {
  setRendering(false);
  lastStats = { ms, ratio };
  updateHud();
  const w = doneWaiters; doneWaiters = []; w.forEach(f => f());
};
cpu.onProgress = glr.onProgress = onProgress;
cpu.onDone = glr.onDone = onDone;
let lastStats = null;

const waitRender = () => (rendering || changing ? new Promise(r => doneWaiters.push(r)) : Promise.resolve());

// Color changes: CPU recolors stored data instantly; GPU re-renders in place.
function applyColor() {
  if (isGL()) {
    if (!changing) { setRendering(true); glr.render(renderParams(), colorParams()); }
  } else {
    cpu.setColor(colorParams());
    if (S.coloring === 'de' && !cpu.hasDE) invalidate(0); else if (!changing) cpu.recolor();
  }
  savePrefs();
}

/* ------------------------------------------------------------------ history */
function sameView(a, b) {
  return a && b && Math.abs(a.r - b.r) <= a.r * 1e-9 && Math.abs(a.cx - b.cx) <= a.r * 1e-9 && Math.abs(a.cy - b.cy) <= a.r * 1e-9;
}
function commitHistory() {
  if (sameView(history[hIndex], view)) return;
  history.splice(hIndex + 1);
  history.push({ ...view });
  if (history.length > HISTORY_MAX) history.shift();
  hIndex = history.length - 1;
  renderHistory();
}
function goHistory(i) {
  if (i < 0 || i >= history.length || i === hIndex || pointers.size) return;
  hIndex = i;
  view = { ...history[i] };
  renderHistory();
  invalidate(0);
}
const undo = () => goHistory(hIndex - 1);
const redo = () => goHistory(hIndex + 1);

function renderHistory() {
  const canU = hIndex > 0, canR = hIndex < history.length - 1;
  $('btnUndo').disabled = $('pUndo').disabled = !canU;
  $('btnRedo').disabled = $('pRedo').disabled = !canR;
  $('histCount').textContent = history.length ? `${hIndex + 1} / ${history.length}` : '';
  const list = $('histList');
  list.innerHTML = '';
  const from = Math.max(0, history.length - 30);
  for (let i = history.length - 1; i >= from; i--) {
    const h = history[i];
    const b = document.createElement('button');
    b.className = 'hist-item' + (i === hIndex ? ' on' : '') + (i > hIndex ? ' future' : '');
    b.innerHTML = `<span class="n">${i + 1}</span><span class="flex-1 truncate">${fmtNum(h.cx, 6)}, ${fmtNum(h.cy, 6)}i</span><span>${fmtZoom(zoomOf(h.r))}</span>`;
    b.onclick = () => goHistory(i);
    list.appendChild(b);
  }
  list.style.display = history.length > 1 ? '' : 'none';
}
$('pClearHist').onclick = () => {
  history.length = 0; history.push({ ...view }); hIndex = 0; renderHistory(); toast('history', 'View history cleared');
};

/* ------------------------------------------------------------------ navigation */
function panBy(dx, dy, delay = 150) {
  const k = cssScale();
  view.cx -= dx * k; view.cy += dy * k;
  invalidate(delay);
}
function zoomAt(x, y, f, delay = 150) {
  const r = Math.min(4, Math.max(1e-300, view.r / f));
  f = view.r / r;
  const p = toC(x, y);
  view.r = r;
  view.cx = p.re - (p.re - view.cx) / f;
  view.cy = p.im - (p.im - view.cy) / f;
  invalidate(delay);
}
const zoomCenter = f => zoomAt(cw / 2, ch / 2, f, 60);
function setView(v) { view = { ...v }; invalidate(0); }
const reset = () => setView(HOME);

const pointers = new Map();
let lastTap = { t: 0, x: 0, y: 0 }, downInfo = null;
const local = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

stage.addEventListener('pointerdown', e => {
  if (e.target.closest('.ui')) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  stage.setPointerCapture(e.pointerId);
  const p = local(e);
  pointers.set(e.pointerId, p);
  stage.classList.add('dragging');
  if (pointers.size === 1) {
    downInfo = { ...p, t: performance.now(), moved: false };
    if (e.pointerType !== 'mouse' && downInfo.t - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
      zoomAt(p.x, p.y, 2, 0); lastTap.t = 0; downInfo.moved = true;
    }
  } else downInfo && (downInfo.moved = true);
});

stage.addEventListener('pointermove', e => {
  const p = local(e);
  if (!pointers.has(e.pointerId)) { if (e.pointerType === 'mouse') showCursor(p); return; }
  const prev = pointers.get(e.pointerId);
  if (pointers.size === 1) {
    if (downInfo && Math.hypot(p.x - downInfo.x, p.y - downInfo.y) > 4) downInfo.moved = true;
    pointers.set(e.pointerId, p);
    panBy(p.x - prev.x, p.y - prev.y);
  } else if (pointers.size >= 2) {
    const ids = [...pointers.keys()].slice(0, 2);
    const a0 = pointers.get(ids[0]), b0 = pointers.get(ids[1]);
    pointers.set(e.pointerId, p);
    const a1 = pointers.get(ids[0]), b1 = pointers.get(ids[1]);
    const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 }, m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
    const d0 = Math.hypot(a0.x - b0.x, a0.y - b0.y), d1 = Math.hypot(a1.x - b1.x, a1.y - b1.y);
    const k = cssScale();
    view.cx -= (m1.x - m0.x) * k; view.cy += (m1.y - m0.y) * k;
    if (d0 > 0 && d1 > 0) zoomAt(m1.x, m1.y, d1 / d0); else invalidate(150);
  }
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (!pointers.size) {
    stage.classList.remove('dragging');
    if (downInfo && !downInfo.moved && e.pointerType !== 'mouse') { const p = local(e); lastTap = { t: performance.now(), x: p.x, y: p.y }; }
    if (changing) { clearTimeout(renderTimer); renderTimer = setTimeout(startRender, 60); }
  }
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('pointerleave', () => $('hudCursor').classList.add('hidden'));

stage.addEventListener('wheel', e => {
  if (e.target.closest('.ui')) return;
  e.preventDefault();
  const p = local(e);
  const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * ch : e.deltaY;
  zoomAt(p.x, p.y, Math.exp(-Math.max(-300, Math.min(300, dy)) * 0.0022), 180);
}, { passive: false });

stage.addEventListener('dblclick', e => {
  if (e.target.closest('.ui')) return;
  const p = local(e);
  zoomAt(p.x, p.y, e.shiftKey ? 0.5 : 2, 0);
});

// Mouse back / forward side buttons step through view history.
window.addEventListener('mouseup', e => {
  if (e.button === 3) { e.preventDefault(); undo(); }
  else if (e.button === 4) { e.preventDefault(); redo(); }
});

window.addEventListener('keydown', e => {
  const t = e.target;
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && key === 'y' && !typing) { e.preventDefault(); redo(); return; }
  if (typing || mod || e.altKey) return;
  const step = Math.min(cw, ch) * 0.12;
  switch (e.key) {
    case 'ArrowLeft': panBy(step, 0, 200); break;
    case 'ArrowRight': panBy(-step, 0, 200); break;
    case 'ArrowUp': panBy(0, step, 200); break;
    case 'ArrowDown': panBy(0, -step, 200); break;
    case '+': case '=': zoomCenter(1.5); break;
    case '-': case '_': zoomCenter(1 / 1.5); break;
    case 'r': case 'R': reset(); break;
    case 'Backspace': undo(); break;
    default: return;
  }
  e.preventDefault();
});

/* ------------------------------------------------------------------ HUD */
function fmtNum(v, d) { return (v >= 0 ? '+' : '') + v.toFixed(Math.min(17, Math.max(4, d))); }
function fmtZoom(z) { return z < 1e5 ? (z < 10 ? z.toFixed(2) : Math.round(z).toLocaleString()) + '×' : z.toExponential(2).replace('e+', 'e') + '×'; }
const digits = () => Math.ceil(-Math.log10(cssScale())) + 1;

function updateHud() {
  const d = digits();
  $('hudRe').textContent = fmtNum(view.cx, d);
  $('hudIm').textContent = fmtNum(view.cy, d) + 'i';
  $('hudZoom').textContent = fmtZoom(zoomOf(view.r));
  $('hudIter').textContent = effectiveIter().toLocaleString();
  $('hudTime').textContent = rendering || changing ? 'rendering…' : lastStats
    ? `${Math.round(lastStats.ms)} ms` + (S.algorithm === 'mariani' ? ` · ${Math.round(lastStats.ratio * 100)}% iterated` : '')
    : '';
  if (document.activeElement !== $('inRe')) $('inRe').value = view.cx.toPrecision(Math.min(17, d + 2));
  if (document.activeElement !== $('inIm')) $('inIm').value = view.cy.toPrecision(Math.min(17, d + 2));
  if (document.activeElement !== $('inZoom')) $('inZoom').value = zoomOf(view.r).toPrecision(6);
  // Precision warnings
  const s = pxScale(), mag = Math.max(Math.abs(view.cx), Math.abs(view.cy), 1e-3);
  let warn = '';
  if (S.algorithm === 'gl' && s < mag * 2.4e-7) warn = 'GPU single precision limit — try emulated double';
  else if (S.algorithm === 'gl-ds' && s < mag * 2e-13) warn = 'Emulated double limit — switch to a CPU algorithm';
  else if (!isGL() && s < mag * 4e-16) warn = 'Float64 precision limit reached';
  $('hudWarn').classList.toggle('hidden', !warn);
  $('hudWarn').querySelector('span').textContent = warn;
}
function showCursor(p) {
  const c = toC(p.x, p.y), d = digits();
  const el = $('hudCursor');
  el.classList.remove('hidden');
  el.textContent = `cursor ${fmtNum(c.re, d)} ${fmtNum(c.im, d)}i`;
}

let toastTimer = 0;
function toast(icon, msg, ms = 2400) {
  const el = $('toast');
  el.innerHTML = `<i data-lucide="${icon}"></i><span></span>`;
  el.querySelector('span').textContent = msg;
  refreshIcons();
  el.style.opacity = 1;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.style.opacity = 0), ms);
}

/* ------------------------------------------------------------------ controls */
const small = window.matchMedia('(max-width: 767px), (max-height: 459px)');
function togglePanel(force) {
  if (small.matches) {
    const open = force ?? !document.body.classList.contains('panel-open');
    document.body.classList.toggle('panel-open', open);
  } else {
    const closed = force === undefined ? !document.body.classList.contains('panel-closed') : !force;
    document.body.classList.toggle('panel-closed', closed);
  }
  $('btnPanel').classList.toggle('active', small.matches ? document.body.classList.contains('panel-open') : !document.body.classList.contains('panel-closed'));
}
$('btnPanel').onclick = () => togglePanel();
$('btnClosePanel').onclick = () => togglePanel(false);
$('backdrop').onclick = () => togglePanel(false);
small.addEventListener('change', () => { document.body.classList.remove('panel-open'); togglePanel(small.matches ? false : !document.body.classList.contains('panel-closed')); });

function syncControls() {
  $('algorithm').value = S.algorithm;
  $('algoDesc').textContent = ALGO_DESC[S.algorithm];
  $('iterNum').value = S.iter;
  $('iterRange').value = Math.log10(S.iter);
  $('autoIter').checked = S.autoIter;
  $('cardioid').checked = S.cardioid;
  $('periodicity').checked = S.periodicity;
  $('periodRow').classList.toggle('disabled', isGL());
  document.querySelectorAll('.seg').forEach(seg => {
    seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.value === S[seg.dataset.key]));
  });
  document.querySelectorAll('[data-key="mapping"] button').forEach(b => (b.disabled = S.coloring === 'de'));
  $('density').value = S.density;
  $('densityVal').textContent = Math.pow(10, S.density).toFixed(2) + '×';
  $('offset').value = S.offset;
  $('offsetVal').textContent = Math.round(S.offset * 100) + '%';
  $('interior').value = S.interior;
  $('animate').checked = S.animate;
  document.querySelectorAll('.pal').forEach(p => p.classList.toggle('on', p.dataset.id === S.palette));
}

function buildPalettes() {
  const box = $('palettes');
  for (const p of PALETTES) {
    const el = document.createElement('button');
    el.className = 'pal'; el.dataset.id = p.id; el.title = p.name;
    const c = document.createElement('canvas'); c.width = 128; c.height = 1;
    const lut = buildLUT(p.id), x = c.getContext('2d'), img = x.createImageData(128, 1);
    for (let i = 0; i < 128; i++) { const j = Math.floor((i / 128) * LUT_SIZE) * 4; img.data.set(lut.subarray(j, j + 4), i * 4); }
    x.putImageData(img, 0, 0);
    const s = document.createElement('span'); s.textContent = p.name;
    el.append(c, s);
    el.onclick = () => { S.palette = p.id; syncControls(); applyColor(); };
    box.appendChild(el);
  }
}

function setAlgorithm(a) {
  if (a === S.algorithm) return;
  beginChange();       // snapshot from the old renderer
  S.algorithm = a;
  cpuCanvas.classList.toggle('hidden', isGL());
  glCanvas.classList.toggle('hidden', !isGL());
  lastStats = null;
  syncControls(); savePrefs();
  invalidate(0);
}

$('algorithm').onchange = e => setAlgorithm(e.target.value);
function setIter(v, fromRange) {
  v = Math.round(Math.min(100000, Math.max(10, v || 10)));
  S.iter = v;
  if (!fromRange) $('iterRange').value = Math.log10(v);
  $('iterNum').value = v;
  savePrefs(); invalidate(fromRange ? 200 : 0);
}
$('iterRange').oninput = e => setIter(Math.pow(10, +e.target.value), true);
$('iterNum').onchange = e => setIter(+e.target.value);
$('autoIter').onchange = e => { S.autoIter = e.target.checked; savePrefs(); invalidate(0); };
$('cardioid').onchange = e => { S.cardioid = e.target.checked; savePrefs(); invalidate(0); };
$('periodicity').onchange = e => { S.periodicity = e.target.checked; savePrefs(); invalidate(0); };

document.querySelectorAll('.seg').forEach(seg => {
  seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    const key = seg.dataset.key, v = b.dataset.value;
    if (S[key] === v) return;
    S[key] = v;
    syncControls();
    if (key === 'res') { savePrefs(); onResize(); }
    else applyColor();
  });
});
$('density').oninput = e => { S.density = +e.target.value; syncControls(); applyColor(); };
$('offset').oninput = e => { S.offset = +e.target.value; syncControls(); applyColor(); };
$('interior').oninput = e => { S.interior = e.target.value; applyColor(); };
$('animate').onchange = e => { S.animate = e.target.checked; savePrefs(); };

// Location
const presetSel = $('preset');
PRESETS.forEach((p, i) => { const o = document.createElement('option'); o.value = i; o.textContent = p.name; presetSel.appendChild(o); });
presetSel.onchange = () => {
  const p = PRESETS[+presetSel.value]; if (!p) return;
  setView({ cx: p.cx, cy: p.cy, r: HOME.r / p.zoom });
  presetSel.value = '';
  if (small.matches) togglePanel(false);
};
function applyInputs() {
  const re = parseFloat($('inRe').value), im = parseFloat($('inIm').value), z = parseFloat($('inZoom').value);
  if (![re, im, z].every(Number.isFinite) || z <= 0) { toast('circle-alert', 'Enter valid numbers'); updateHud(); return; }
  setView({ cx: re, cy: im, r: HOME.r / z });
}
['inRe', 'inIm', 'inZoom'].forEach(id => {
  $(id).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); applyInputs(); e.target.blur(); } });
  $(id).addEventListener('change', applyInputs);
});

$('btnZoomIn').onclick = $('pZoomIn').onclick = () => zoomCenter(2);
$('btnZoomOut').onclick = $('pZoomOut').onclick = () => zoomCenter(0.5);
$('btnReset').onclick = $('pReset').onclick = reset;
$('btnUndo').onclick = $('pUndo').onclick = undo;
$('btnRedo').onclick = $('pRedo').onclick = redo;

/* ------------------------------------------------------------------ saving */
function fileName() {
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  return `mandelbrot_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
}
async function imageBlob() {
  if (rendering || changing) toast('loader', 'Finishing render…', 60000);
  await waitRender();
  return new Promise((res, rej) => activeCanvas().toBlob(b => (b ? res(b) : rej(new Error('Could not encode image'))), 'image/png'));
}

let saving = false;
async function saveToPictures() {
  if (saving) return;
  if (!window.puter) { toast('circle-alert', 'Cloud storage is unavailable'); return; }
  try {
    if (!puter.auth.isSignedIn()) {
      await puter.auth.signIn();
      updateAuth();
      if (!puter.auth.isSignedIn()) return;
    }
    saving = true; setSaveBusy(true);
    const blob = await imageBlob();
    const name = fileName();
    try {
      const user = await puter.auth.getUser();
      await puter.fs.write(`/${user.username}/Pictures/${name}`, blob, { createMissingParents: true });
      toast('circle-check', `Saved to Pictures/${name}`, 3500);
    } catch (err) {
      console.warn('Saving to Pictures failed, asking for a location', err);
      toast('folder-open', 'Couldn’t save to Pictures — choose where to save', 3000);
      await saveWithPicker(blob, name);
    }
  } catch (err) {
    console.warn(err);
    toast('circle-alert', 'Could not save: ' + errMsg(err), 4000);
  } finally { saving = false; setSaveBusy(false); }
}

const errMsg = err => err?.message || err?.error?.message || (typeof err === 'string' ? err : 'unknown error');

// Fallback: let the user pick the location in their Puter file system.
async function saveWithPicker(blob, name) {
  let item = null, picked = false;
  if (puter.ui?.showSaveFilePicker) {
    try {
      item = await puter.ui.showSaveFilePicker(blob, name);
      picked = true;
    } catch (e) { console.warn('Save picker failed', e); }
  }
  if (!picked && puter.ui?.showDirectoryPicker) {
    const dir = await puter.ui.showDirectoryPicker();
    const folder = Array.isArray(dir) ? dir[0] : dir;
    if (!folder?.path) { toast('circle-x', 'Save cancelled'); return; }
    item = await puter.fs.write(`${folder.path}/${name}`, blob, { dedupeName: true });
    picked = true;
  }
  if (!picked) throw new Error('No folder picker available');
  if (!item) { toast('circle-x', 'Save cancelled'); return; }
  const where = item.path || item.name || name;
  toast('circle-check', `Saved to ${where}`, 3500);
}
function setSaveBusy(b) {
  $('btnSave').disabled = b;
  $('btnSave').querySelector('span').textContent = b ? 'Saving…' : 'Save to Pictures';
}
$('btnSave').onclick = $('btnQuickSave').onclick = saveToPictures;

$('btnDownload').onclick = async () => {
  try {
    const blob = await imageBlob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = fileName();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('download', 'Download started');
  } catch (e) { toast('circle-alert', 'Download failed'); }
};

async function updateAuth() {
  const signed = window.puter && puter.auth.isSignedIn();
  $('btnSignIn').classList.toggle('hidden', !!signed);
  if (!signed) { $('authText').textContent = 'Sign in to save to your Pictures folder'; return; }
  try { const u = await puter.auth.getUser(); $('authText').textContent = `Saving as ${u.username}`; }
  catch { $('authText').textContent = 'Signed in'; }
}
$('btnSignIn').onclick = async () => { try { await puter.auth.signIn(); } catch {} updateAuth(); };

/* ------------------------------------------------------------------ resize & animation */
let resizeRaf = 0;
function onResize() {
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    const oldW = W, oldH = H, oldCw = cw, oldCh = ch;
    measure();
    if (W === oldW && H === oldH && cw === oldCw && ch === oldCh && drawnView) return;
    if (!changing) snapshot();
    changing = true;
    cpu.cancel(); if (glr.ok) glr.cancel();
    applySize();
    invalidate(120);
  });
}
new ResizeObserver(onResize).observe(stage);

let lastT = performance.now();
function tick(t) {
  const dt = Math.min(0.1, (t - lastT) / 1000); lastT = t;
  if (S.animate && !changing && !(isGL() && rendering)) {
    S.offset = (S.offset + dt * 0.06) % 1;
    $('offset').value = S.offset;
    $('offsetVal').textContent = Math.round(S.offset * 100) + '%';
    if (isGL()) { setRendering(true); glr.render(renderParams(), colorParams()); }
    else { cpu.setColor(colorParams()); cpu.recolor(); }
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ init */
buildPalettes();
cpuCanvas.classList.toggle('hidden', isGL());
glCanvas.classList.toggle('hidden', !isGL());
syncControls();
refreshIcons();
if (small.matches) document.body.classList.remove('panel-open');
togglePanel(small.matches ? false : true);
measure(); applySize();
invalidate(0);
renderHistory();
requestAnimationFrame(tick);
if (window.puter) updateAuth(); else $('authText').textContent = 'Cloud storage unavailable';

// exposed for debugging
window.__mandel = { get view() { return { ...view }; }, get history() { return history.map(h => ({ ...h })); }, get index() { return hIndex; } };
