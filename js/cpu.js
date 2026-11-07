// Multi-threaded CPU renderer: naive tiles, progressive refinement and
// Mariani–Silver subdivision. Keeps raw iteration data so recoloring is instant.
import { buildLUT, LUT_SIZE, MAPPING_K } from './palettes.js';

const TILE = 128;
const LEVELS = [16, 8, 4, 2, 1];

export class CpuRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.threads = Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4));
    this.workers = [];
    for (let i = 0; i < this.threads; i++) this.workers.push(this._spawn());
    this.queue = [];
    this.gen = 0;
    this.W = 0; this.H = 0;
    this.doneRects = [];
    this.color = null;
    this.onProgress = () => {};
    this.onDone = () => {};
    this.running = false;
  }

  _spawn() {
    const w = new Worker(new URL('./worker.js', import.meta.url));
    const slot = { w, busy: false };
    w.onmessage = e => { slot.busy = false; this._result(e.data); this._dispatch(); };
    return slot;
  }

  resize(W, H) {
    if (W === this.W && H === this.H) return;
    this.W = W; this.H = H;
    this.canvas.width = W; this.canvas.height = H;
    this.mu = new Float32Array(W * H);
    this.de = new Float32Array(W * H);
    this.img = this.ctx.createImageData(W, H);
    this.out = new Uint32Array(this.img.data.buffer);
    this.doneRects = [];
  }

  clear() { this.ctx.clearRect(0, 0, this.W, this.H); this.doneRects = []; }

  cancel() {
    this.gen++;
    this.queue = [];
    this.running = false;
    // Kill workers still chewing on stale jobs so new work starts immediately.
    this.workers = this.workers.map(s => { if (s.busy) { s.w.terminate(); return this._spawn(); } return s; });
  }

  render(p) {
    this.cancel();
    const gen = this.gen;
    this.p = p;
    this.hasDE = p.de;
    this.doneRects = [];
    this.running = true;
    this.t0 = performance.now();
    this.computed = 0;
    const { W, H } = this;
    const base = { gen, maxIter: p.maxIter, cardioid: p.cardioid, periodicity: p.periodicity, de: p.de, scale: p.scale, cx: p.cx, cy: p.cy, W, H };
    this.base = base;

    if (p.algorithm === 'progressive') {
      this.level = 0;
      this._queueLevel();
    } else {
      const tiles = [];
      for (let y = 0; y < H; y += TILE) for (let x = 0; x < W; x += TILE) {
        const w = Math.min(TILE, W - x), h = Math.min(TILE, H - y);
        const d = Math.hypot(x + w / 2 - W / 2, y + h / 2 - H / 2);
        tiles.push({ ...base, type: p.algorithm === 'mariani' ? 'ms' : 'tile', x0: x, y0: y, w, h, d });
      }
      tiles.sort((a, b) => a.d - b.d);
      this.total = tiles.length;
      this.finished = 0;
      this.queue = tiles;
    }
    this._dispatch();
  }

  _queueLevel() {
    const s = LEVELS[this.level];
    const { W, H } = this;
    const bands = this.threads * 3;
    const bh = Math.max(s, Math.ceil(H / bands / s) * s);
    const jobs = [];
    for (let y = 0; y < H; y += bh) {
      jobs.push({ ...this.base, type: 'prog', y0: y, y1: Math.min(H, y + bh), s, skip: this.level > 0, level: this.level });
    }
    this.levelJobs = jobs.length;
    this.levelDone = 0;
    if (this.level === 0) { this.total = jobs.length * LEVELS.length; this.finished = 0; }
    this.queue.push(...jobs);
  }

  _dispatch() {
    for (const s of this.workers) {
      if (!this.queue.length) break;
      if (s.busy) continue;
      const job = this.queue.shift();
      s.busy = true;
      s.w.postMessage(job);
    }
  }

  _result(r) {
    if (r.gen !== this.gen) return;
    const { W, H, mu, de } = this;
    this.computed += r.computed;
    if (r.type === 'prog') {
      const { y0, y1, s, skip } = r;
      let k = 0;
      for (let y = y0; y < y1; y += s) {
        const sr = skip && (y % (2 * s) === 0);
        const step = sr ? 2 * s : s;
        const ye = Math.min(y + s, H);
        for (let x = sr ? s : 0; x < W; x += step, k++) {
          const v = r.mu[k], d = r.de ? r.de[k] : 0;
          const xe = Math.min(x + s, W);
          for (let yy = y; yy < ye; yy++) {
            let o = yy * W + x;
            for (let xx = x; xx < xe; xx++, o++) { mu[o] = v; de[o] = d; }
          }
        }
      }
      if (r.level === 0) this.doneRects.push([0, y0, W, y1 - y0]);
      this._colorRect(0, y0, W, y1 - y0);
      this.finished++;
      if (++this.levelDone === this.levelJobs) {
        if (this.level < LEVELS.length - 1) { this.level++; this._queueLevel(); }
      }
    } else {
      const { x0, y0, w, h } = r;
      for (let y = 0; y < h; y++) {
        mu.set(r.mu.subarray(y * w, y * w + w), (y0 + y) * W + x0);
        if (r.de) de.set(r.de.subarray(y * w, y * w + w), (y0 + y) * W + x0);
      }
      this.doneRects.push([x0, y0, w, h]);
      this._colorRect(x0, y0, w, h);
      this.finished++;
    }
    this.onProgress(this.finished / this.total);
    if (this.finished === this.total) {
      this.running = false;
      this.onDone({ ms: performance.now() - this.t0, ratio: this.computed / (W * H) });
    }
  }

  setColor(c) {
    const lut = buildLUT(c.palette);
    const l32 = new Uint32Array(LUT_SIZE);
    for (let i = 0; i < LUT_SIZE; i++) l32[i] = (255 << 24) | (lut[i * 4 + 2] << 16) | (lut[i * 4 + 1] << 8) | lut[i * 4];
    const ic = parseInt(c.interior.slice(1), 16);
    this.color = { ...c, l32, int32: (255 << 24) | ((ic & 255) << 16) | (ic & 0xff00) | ((ic >> 16) & 255), K: MAPPING_K[c.mapping] };
  }

  recolor() {
    for (const [x, y, w, h] of this.doneRects) this._colorRect(x, y, w, h);
  }

  _colorRect(x0, y0, w, h) {
    const c = this.color; if (!c) return;
    const { W, mu, de, out } = this;
    const { l32, int32, K, density, offset } = c;
    const mode = c.coloring === 'banded' ? 1 : c.coloring === 'de' ? 2 : 0;
    const map = c.mapping === 'linear' ? 0 : c.mapping === 'sqrt' ? 1 : 2;
    const N = LUT_SIZE;
    for (let y = y0; y < y0 + h; y++) {
      let k = y * W + x0;
      for (let x = 0; x < w; x++, k++) {
        const m = mu[k];
        if (m < 0) { out[k] = int32; continue; }
        if (mode === 2) {
          const d = de[k];
          let t = -Math.log2(d + 1e-6) * 0.12 * density + offset;
          t -= Math.floor(t);
          const col = l32[(t * N) | 0];
          let sh = Math.sqrt(d * 0.5); if (sh > 1) sh = 1;
          out[k] = (255 << 24) | (((col >> 16 & 255) * sh) << 16) | (((col >> 8 & 255) * sh) << 8) | ((col & 255) * sh);
          continue;
        }
        const v = mode === 1 ? Math.floor(m) : m;
        let t = (map === 0 ? v * K : map === 1 ? Math.sqrt(v) * K : Math.log(1 + v) * K) * density + offset;
        t -= Math.floor(t);
        out[k] = l32[(t * N) | 0];
      }
    }
    this.ctx.putImageData(this.img, 0, 0, x0, y0, w, h);
  }
}
