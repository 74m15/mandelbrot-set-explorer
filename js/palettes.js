// Cyclic color palettes. Each palette is a list of [position, hex] stops; the
// last stop should match the first so color cycling has no seams.

function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = n => { const k = (n + h * 12) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  const to = v => Math.round(v * 255).toString(16).padStart(2, '0');
  return '#' + to(f(0)) + to(f(8)) + to(f(4));
}

const rainbowStops = [];
for (let i = 0; i <= 12; i++) rainbowStops.push([i / 12, hsl(i / 12, 0.85, 0.55)]);

export const PALETTES = [
  { id: 'ultra', name: 'Classic', stops: [[0, '#000764'], [0.16, '#206bcb'], [0.42, '#edffff'], [0.6425, '#ffaa00'], [0.8575, '#000200'], [1, '#000764']] },
  { id: 'fire', name: 'Fire', stops: [[0, '#050000'], [0.2, '#5c0a00'], [0.42, '#e03a00'], [0.62, '#ffb000'], [0.78, '#fff6c0'], [1, '#050000']] },
  { id: 'ocean', name: 'Ocean', stops: [[0, '#001018'], [0.25, '#00436b'], [0.5, '#12a3c4'], [0.68, '#c7f6ff'], [0.85, '#0a3a55'], [1, '#001018']] },
  { id: 'twilight', name: 'Twilight', stops: [[0, '#10002b'], [0.25, '#5a189a'], [0.5, '#c77dff'], [0.65, '#ffd6ff'], [0.82, '#3c096c'], [1, '#10002b']] },
  { id: 'aurora', name: 'Aurora', stops: [[0, '#001a14'], [0.25, '#00ff9c'], [0.5, '#00b3ff'], [0.75, '#4b0082'], [1, '#001a14']] },
  { id: 'sunset', name: 'Sunset', stops: [[0, '#1a0b2e'], [0.3, '#ff4e50'], [0.55, '#fc913a'], [0.72, '#f9d62e'], [1, '#1a0b2e']] },
  { id: 'forest', name: 'Forest', stops: [[0, '#07140b'], [0.3, '#2d6a4f'], [0.55, '#95d5b2'], [0.7, '#f1faee'], [0.85, '#6b4226'], [1, '#07140b']] },
  { id: 'gray', name: 'Mono', stops: [[0, '#000000'], [0.5, '#ffffff'], [1, '#000000']] },
  { id: 'rainbow', name: 'Rainbow', stops: rainbowStops },
];

export const LUT_SIZE = 1024;

function parseHex(h) {
  const v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

const cache = new Map();

// Builds a LUT_SIZE x RGBA lookup table for a palette.
export function buildLUT(id) {
  if (cache.has(id)) return cache.get(id);
  const p = PALETTES.find(p => p.id === id) || PALETTES[0];
  const stops = p.stops.map(([pos, hex]) => [pos, parseHex(hex)]);
  const lut = new Uint8Array(LUT_SIZE * 4);
  for (let i = 0; i < LUT_SIZE; i++) {
    const t = i / LUT_SIZE;
    let j = 0;
    while (j < stops.length - 2 && t > stops[j + 1][0]) j++;
    const [p0, c0] = stops[j], [p1, c1] = stops[j + 1];
    const f = p1 > p0 ? Math.min(1, Math.max(0, (t - p0) / (p1 - p0))) : 0;
    // smoothstep blend for softer transitions
    const s = f * f * (3 - 2 * f);
    lut[i * 4] = Math.round(c0[0] + (c1[0] - c0[0]) * s);
    lut[i * 4 + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * s);
    lut[i * 4 + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * s);
    lut[i * 4 + 3] = 255;
  }
  cache.set(id, lut);
  return lut;
}

// Mapping constants so that density = 1x gives a pleasant default look.
export const MAPPING_K = { linear: 1 / 40, sqrt: 0.25, log: 0.4 };
export const DE_K = 0.3;
