// WebGL renderer: single-precision and emulated double (double-single) modes.
// Renders in horizontal strips across frames so heavy views never freeze the GPU.
import { buildLUT, LUT_SIZE, MAPPING_K, DE_K } from './palettes.js';

const VS = `attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }`;

const COMMON = `
precision highp float;
uniform vec2 uRes;
uniform float uScale;
uniform int uMaxIter;
uniform int uColoring; // 0 smooth, 1 banded, 2 distance
uniform int uMapping;  // 0 linear, 1 sqrt, 2 log
uniform float uK, uDensity, uOffset, uDEK;
uniform int uCardioid;
uniform vec3 uInterior;
uniform sampler2D uLut;
uniform vec2 uOrigin; // pixel offset for tiled export

vec3 lut(float t){ t = fract(t); return texture2D(uLut, vec2((t*${LUT_SIZE}.0 + 0.5)/${LUT_SIZE}.0, 0.5)).rgb; }

vec3 shade(float n, float m2, float dz){
  if (uColoring == 2) {
    float d = sqrt(m2) * 0.5 * log(m2) / max(dz, 1e-30) / uScale;
    float t = -log2(d + 1e-6) * 0.12 * uDensity + uOffset;
    return lut(t) * clamp(sqrt(d * 0.5), 0., 1.);
  }
  float v = n + 1. - log2(0.5 * log(m2));
  v = max(v, 0.);
  if (uColoring == 1) v = floor(v);
  float t = uMapping == 0 ? v*uK : uMapping == 1 ? sqrt(v)*uK : log(1.+v)*uK;
  return lut(t * uDensity + uOffset);
}

bool inside(vec2 c){
  if (uCardioid == 0) return false;
  float xq = c.x - 0.25, y2 = c.y*c.y, q = xq*xq + y2;
  if (q*(q+xq) <= 0.25*y2) return true;
  float xb = c.x + 1.;
  return xb*xb + y2 <= 0.0625;
}
`;

const FS_SINGLE = COMMON + `
uniform vec2 uCenter;
void main(){
  vec2 px = gl_FragCoord.xy + uOrigin - uRes*0.5;
  vec2 c = uCenter + px * uScale;
  if (inside(c)) { gl_FragColor = vec4(uInterior,1.); return; }
  vec2 z = vec2(0.), dz = vec2(0.);
  float m2 = 0.; float n = 0.; bool esc = false;
  for (int i = 0; i < 200000; i++) {
    if (i >= uMaxIter) break;
    if (uColoring == 2) dz = 2.*vec2(z.x*dz.x - z.y*dz.y, z.x*dz.y + z.y*dz.x) + vec2(1.,0.);
    z = vec2(z.x*z.x - z.y*z.y, 2.*z.x*z.y) + c;
    m2 = dot(z,z);
    if (m2 > 65536.) { n = float(i+1); esc = true; break; }
  }
  gl_FragColor = esc ? vec4(shade(n, m2, length(dz)),1.) : vec4(uInterior,1.);
}`;

const FS_DS = COMMON + `
uniform vec4 uCenterDS; // re.hi, re.lo, im.hi, im.lo
uniform float uOne;

vec2 ds_add(vec2 a, vec2 b){
  float t1 = a.x + b.x;
  float e = t1*uOne - a.x;
  float t2 = ((b.x - e) + (a.x - (t1 - e))) + a.y + b.y;
  float r = t1 + t2;
  return vec2(r, t2 - (r*uOne - t1));
}
vec2 ds_sub(vec2 a, vec2 b){ return ds_add(a, -b); }
vec2 split(float a){
  float t = a * 4097.;
  float hi = t*uOne - (t - a);
  return vec2(hi, a - hi);
}
vec2 two_prod(float a, float b){
  float p = a*b;
  vec2 A = split(a), B = split(b);
  float err = ((A.x*B.x - p) + A.x*B.y + A.y*B.x) + A.y*B.y;
  return vec2(p, err);
}
vec2 ds_mul(vec2 a, vec2 b){
  vec2 p = two_prod(a.x, b.x);
  p.y += a.x*b.y + a.y*b.x;
  float r = p.x + p.y;
  return vec2(r, p.y - (r*uOne - p.x));
}

void main(){
  vec2 px = (gl_FragCoord.xy + uOrigin - uRes*0.5) * uScale;
  vec2 cr = ds_add(uCenterDS.xy, vec2(px.x, 0.));
  vec2 ci = ds_add(uCenterDS.zw, vec2(px.y, 0.));
  if (inside(vec2(cr.x, ci.x))) { gl_FragColor = vec4(uInterior,1.); return; }
  vec2 zr = vec2(0.), zi = vec2(0.);
  vec2 dz = vec2(0.);
  float m2 = 0.; float n = 0.; bool esc = false;
  for (int i = 0; i < 200000; i++) {
    if (i >= uMaxIter) break;
    if (uColoring == 2) { vec2 z = vec2(zr.x, zi.x); dz = 2.*vec2(z.x*dz.x - z.y*dz.y, z.x*dz.y + z.y*dz.x) + vec2(1.,0.); }
    vec2 zr2 = ds_mul(zr, zr), zi2 = ds_mul(zi, zi);
    vec2 zri = ds_mul(zr, zi);
    zi = ds_add(ds_add(zri, zri), ci);
    zr = ds_add(ds_sub(zr2, zi2), cr);
    m2 = zr.x*zr.x + zi.x*zi.x;
    if (m2 > 65536.) { n = float(i+1); esc = true; break; }
  }
  gl_FragColor = esc ? vec4(shade(n, m2, length(dz)),1.) : vec4(uInterior,1.);
}`;

function splitF64(v) { const hi = Math.fround(v); return [hi, Math.fround(v - hi)]; }

export class GlRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, antialias: false, alpha: true, premultipliedAlpha: true });
    this.gl = gl;
    this.ok = !!gl;
    if (!gl) return;
    const hp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
    this.ok = hp && hp.precision > 0;
    if (!this.ok) return;
    this.progs = {};
    try {
      this.progs.gl = this._prog(FS_SINGLE);
      this.progs['gl-ds'] = this._prog(FS_DS);
    } catch (e) { console.warn(e); this.ok = false; return; }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.gen = 0;
    this.onProgress = () => {};
    this.onDone = () => {};
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.ok = false; });
  }

  _prog(fs) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }

  resize(W, H) { this.canvas.width = W; this.canvas.height = H; }
  cancel() { this.gen++; }
  clear() {
    const gl = this.gl; if (!this.ok) return;
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  render(p, c) {
    const gl = this.gl;
    if (!this.ok) return;
    this.cancel();
    const gen = this.gen;
    const { width: W, height: H } = this.canvas;
    const pr = this.progs[p.algorithm];
    gl.useProgram(pr.p);
    gl.viewport(0, 0, W, H);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildLUT(c.palette));
    const u = pr.u;
    gl.uniform1i(u.uLut, 0);
    gl.uniform2f(u.uRes, W, H);
    gl.uniform2f(u.uOrigin, 0, 0);
    gl.uniform1f(u.uScale, p.scale);
    gl.uniform1i(u.uMaxIter, p.maxIter);
    gl.uniform1i(u.uColoring, c.coloring === 'banded' ? 1 : c.coloring === 'de' ? 2 : 0);
    gl.uniform1i(u.uMapping, c.mapping === 'linear' ? 0 : c.mapping === 'sqrt' ? 1 : 2);
    gl.uniform1f(u.uK, MAPPING_K[c.mapping]);
    gl.uniform1f(u.uDensity, c.density);
    gl.uniform1f(u.uOffset, c.offset);
    if (u.uDEK) gl.uniform1f(u.uDEK, DE_K);
    gl.uniform1i(u.uCardioid, p.cardioid ? 1 : 0);
    const ic = parseInt(c.interior.slice(1), 16);
    gl.uniform3f(u.uInterior, (ic >> 16 & 255) / 255, (ic >> 8 & 255) / 255, (ic & 255) / 255);
    // Note: GL y axis points up, matching the imaginary axis.
    if (p.algorithm === 'gl') gl.uniform2f(u.uCenter, p.cx, p.cy);
    else {
      const [rh, rl] = splitF64(p.cx), [ih, il] = splitF64(p.cy);
      gl.uniform4f(u.uCenterDS, rh, rl, ih, il);
      gl.uniform1f(u.uOne, 1.0);
    }

    // Strip rendering with adaptive strip height targeting ~12ms per frame.
    const t0 = performance.now();
    gl.enable(gl.SCISSOR_TEST);
    let y = 0, strip = Math.max(8, Math.min(H, Math.round(H / 8)));
    const step = () => {
      if (gen !== this.gen) return;
      gl.useProgram(pr.p);
      const ts = performance.now();
      const h = Math.min(strip, H - y);
      // render from the top of the screen downwards
      gl.scissor(0, H - y - h, W, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.finish();
      const dt = performance.now() - ts;
      y += h;
      this.onProgress(y / H);
      if (y >= H) { gl.disable(gl.SCISSOR_TEST); this.onDone({ ms: performance.now() - t0, ratio: 1 }); return; }
      strip = Math.max(4, Math.min(H, Math.round(h * Math.min(4, Math.max(0.25, 14 / Math.max(dt, 0.5))))));
      requestAnimationFrame(step);
    };
    step();
  }
}
