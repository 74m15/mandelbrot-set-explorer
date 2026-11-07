// Mandelbrot compute worker (float64). Returns raw smooth-iteration values
// (and optional distance estimates in pixel units) so coloring can change
// instantly on the main thread without recomputation.

const BAIL = 65536; // large bailout radius^2 for smooth coloring
let maxIter, wantDE, card, per, eps, scale, cx, cy, W, H;
let DE = 0, N = 0;

function smooth(n, m) {
  const v = n + 1 - Math.log2(0.5 * Math.log(m));
  return v > 0 ? v : 0;
}

function compute(cr, ci) {
  if (card) {
    const xq = cr - 0.25, y2 = ci * ci, q = xq * xq + y2;
    if (q * (q + xq) <= 0.25 * y2) { N = -1; DE = 0; return -1; }
    const xb = cr + 1;
    if (xb * xb + y2 <= 0.0625) { N = -1; DE = 0; return -1; }
  }
  let zr = 0, zi = 0, zr2 = 0, zi2 = 0;
  if (!wantDE && !per) {
    for (let n = 1; n <= maxIter; n++) {
      zi = 2 * zr * zi + ci;
      zr = zr2 - zi2 + cr;
      zr2 = zr * zr; zi2 = zi * zi;
      if (zr2 + zi2 > BAIL) { N = n; return smooth(n, zr2 + zi2); }
    }
    N = -1; DE = 0; return -1;
  }
  let dr = 0, di = 0, pr = 0, pi = 0, pc = 0, plen = 8;
  for (let n = 1; n <= maxIter; n++) {
    if (wantDE) {
      const t = 2 * (zr * dr - zi * di) + 1;
      di = 2 * (zr * di + zi * dr);
      dr = t;
    }
    zi = 2 * zr * zi + ci;
    zr = zr2 - zi2 + cr;
    zr2 = zr * zr; zi2 = zi * zi;
    const m = zr2 + zi2;
    if (m > BAIL) {
      N = n;
      if (wantDE) {
        const lz = 0.5 * Math.log(m);
        const dm = Math.sqrt(dr * dr + di * di);
        DE = dm > 0 && isFinite(dm) ? (Math.sqrt(m) * lz / dm) / scale : 0;
      }
      return smooth(n, m);
    }
    if (per) {
      if (Math.abs(zr - pr) < eps && Math.abs(zi - pi) < eps) { N = -1; DE = 0; return -1; }
      if (++pc === plen) { pc = 0; plen <<= 1; pr = zr; pi = zi; }
    }
  }
  N = -1; DE = 0; return -1;
}

const re = x => cx + (x + 0.5 - W / 2) * scale;
const im = y => cy - (y + 0.5 - H / 2) * scale;

function tile(j) {
  const { x0, y0, w, h } = j;
  const mu = new Float32Array(w * h);
  const de = wantDE ? new Float32Array(w * h) : null;
  let k = 0;
  for (let y = 0; y < h; y++) {
    const ci = im(y0 + y);
    for (let x = 0; x < w; x++, k++) {
      mu[k] = compute(re(x0 + x), ci);
      if (de) de[k] = DE;
    }
  }
  return { mu, de };
}

// Mariani–Silver rectangle subdivision on a tile.
function mariani(j) {
  const { x0: ox, y0: oy, w, h } = j;
  const mu = new Float32Array(w * h);
  const de = wantDE ? new Float32Array(w * h) : null;
  const dw = new Int32Array(w * h);
  const done = new Uint8Array(w * h);
  let computed = 0;

  const px = (lx, ly) => {
    const k = ly * w + lx;
    if (!done[k]) {
      mu[k] = compute(re(ox + lx), im(oy + ly));
      if (de) de[k] = DE;
      dw[k] = N; done[k] = 1; computed++;
    }
    return dw[k];
  };

  function rect(x0, y0, x1, y1) {
    const first = px(x0, y0);
    let same = true;
    for (let x = x0; x <= x1; x++) {
      if (px(x, y0) !== first) same = false;
      if (px(x, y1) !== first) same = false;
    }
    for (let y = y0 + 1; y < y1; y++) {
      if (px(x0, y) !== first) same = false;
      if (px(x1, y) !== first) same = false;
    }
    if (x1 - x0 < 2 || y1 - y0 < 2) return;
    if (same) {
      const span = x1 - x0;
      for (let y = y0 + 1; y < y1; y++) {
        const kL = y * w + x0, kR = y * w + x1;
        for (let x = x0 + 1; x < x1; x++) {
          const k = y * w + x;
          if (first < 0) { mu[k] = -1; if (de) de[k] = 0; }
          else {
            const t = (x - x0) / span;
            mu[k] = mu[kL] + (mu[kR] - mu[kL]) * t;
            if (de) de[k] = de[kL] + (de[kR] - de[kL]) * t;
          }
          dw[k] = first; done[k] = 1;
        }
      }
      return;
    }
    if ((x1 - x0) * (y1 - y0) <= 36) {
      for (let y = y0 + 1; y < y1; y++) for (let x = x0 + 1; x < x1; x++) px(x, y);
      return;
    }
    const mx = (x0 + x1) >> 1, my = (y0 + y1) >> 1;
    rect(x0, y0, mx, my); rect(mx, y0, x1, my);
    rect(x0, my, mx, y1); rect(mx, my, x1, y1);
  }
  rect(0, 0, w - 1, h - 1);
  return { mu, de, computed };
}

// One band of a progressive refinement level.
function prog(j) {
  const { y0, y1, s, skip } = j;
  const rows = Math.ceil((y1 - y0) / s), cols = Math.ceil(W / s);
  const mu = new Float32Array(rows * cols);
  const de = wantDE ? new Float32Array(rows * cols) : null;
  let k = 0;
  for (let y = y0; y < y1; y += s) {
    const ci = im(y);
    const sr = skip && (y % (2 * s) === 0);
    const step = sr ? 2 * s : s;
    for (let x = sr ? s : 0; x < W; x += step, k++) {
      mu[k] = compute(re(x), ci);
      if (de) de[k] = DE;
    }
  }
  return { mu, de, computed: k };
}

self.onmessage = e => {
  const j = e.data;
  ({ maxIter, cardioid: card, periodicity: per, scale, cx, cy, W, H } = j);
  wantDE = j.de;
  eps = scale * 1e-4;
  let r;
  if (j.type === 'tile') r = tile(j);
  else if (j.type === 'ms') r = mariani(j);
  else r = prog(j);
  const transfer = [r.mu.buffer];
  if (r.de) transfer.push(r.de.buffer);
  self.postMessage({ ...j, mu: r.mu, de: r.de, computed: r.computed ?? r.mu.length }, transfer);
};
