/**
 * PenGPT Browser Inference Worker Source (Apache-2.0)
 * Adapted from https://github.com/greydanus/pengpt (Sam Greydanus)
 * Runs a 6 MB autoregressive handwriting transformer completely client-side
 * using WebAssembly SIMD + plain JavaScript with zero external ML libraries.
 */

export function getPenGptWorkerSource(): string {
  return `
const DIRECTIONS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const DOWN = 8, UP = 9, N_BASE = 10, EPS = 1.1920929e-7, FORMAT = 2;
const TYPES = { '|i1': Int8Array, '|u1': Uint8Array, '<i2': Int16Array, '<i4': Int32Array, '<i8': BigInt64Array, '<f4': Float32Array, '<f8': Float64Array };

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function npy(b) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const start = b[6] === 1 ? 10 : 12;
  const n = b[6] === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const head = new TextDecoder().decode(b.subarray(start, start + n));
  const descr = head.match(/'descr': '([^']+)'/)[1];
  const shape = head.match(/'shape': \\(([^)]*)\\)/)[1].split(',').map(s => s.trim()).filter(Boolean).map(Number);
  const raw = b.slice(start + n).buffer;
  if (descr[1] === 'U') {
    const k = +descr.slice(2), u = new Uint32Array(raw), data = [];
    for (let i = 0; i < u.length; i += k) {
      data.push(String.fromCodePoint(...Array.from(u.subarray(i, i + k)).filter(c => c)));
    }
    return { data, shape };
  }
  const data = new TYPES[descr](raw);
  return { data: descr === '<i8' ? Int32Array.from(data, Number) : data, shape };
}

async function fetched(url, report = () => {}) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url.split('/').pop() + ' failed to load (' + r.status + ')');
  const total = +r.headers.get('content-length') || 5800624;
  const chunks = [];
  const reader = r.body.getReader();
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    report(got, total);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

function directory(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let end = b.length - 22;
  while (v.getUint32(end, true) !== 0x06054b50) end--;
  return { count: v.getUint16(end + 10, true), size: v.getUint32(end + 12, true), at: v.getUint32(end + 16, true) };
}

function listing(b, count) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [];
  for (let p = 0; count--;) {
    const lens = [28, 30, 32].map(o => v.getUint16(p + o, true));
    out.push({
      name: new TextDecoder().decode(b.subarray(p + 46, p + 46 + lens[0])).replace(/\\.npy$/, ''),
      method: v.getUint16(p + 10, true),
      size: v.getUint32(p + 20, true),
      at: v.getUint32(p + 42, true)
    });
    p += 46 + lens[0] + lens[1] + lens[2];
  }
  return out;
}

async function unpack(b, entries) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = {};
  for (const e of entries) {
    const at = e.at;
    const from = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
    const body = b.subarray(from, from + e.size);
    out[e.name.split('/').pop()] = npy(e.method ? await inflate(body) : body);
  }
  return out;
}

async function npz(buffer) {
  const b = new Uint8Array(buffer), d = directory(b);
  return unpack(b, listing(b.subarray(d.at), d.count));
}

async function kept(key, make) {
  let store = null;
  try {
    store = typeof caches !== 'undefined' ? await caches.open('pengpt-v1') : null;
    const hit = store ? await store.match(key) : null;
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch {
    store = null;
  }
  const bytes = await make();
  if (store) {
    try {
      await store.put(key, new Response(bytes));
    } catch {
      // Ignore cache write failures
    }
  }
  return bytes;
}

const backend = {
  matvec(W, x, out = new Float32Array(W.r)) {
    const { q, s, r, c } = W, c4 = c & ~3;
    for (let i = 0, o = 0; i < r; i++, o += c) {
      let a = 0, b = 0, d = 0, e = 0, j = 0;
      for (; j < c4; j += 4) {
        a += q[o + j] * x[j];
        b += q[o + j + 1] * x[j + 1];
        d += q[o + j + 2] * x[j + 2];
        e += q[o + j + 3] * x[j + 3];
      }
      for (; j < c; j++) a += q[o + j] * x[j];
      out[i] = (a + b + d + e) * s[i];
    }
    return out;
  }
};

const MATVEC = 'AGFzbQEAAAABCgFgBn9/f39/fwADAgEABQMBAAEHEwIGbWVtb3J5AgAGbWF0dmVjAAAKoQIBngIDBH8DewF9IAVBeHEhCAJAA0AgBiAETw0B/QwAAAAAAAAAAAAAAAAAAAAAIQr9DAAAAAAAAAAAAAAAAAAAAAAhC0EAIQcCQANAIAcgCE8NASAAIAdq/QEDACEMIAIgB0ECdGohCSAKIAz9pwH9+gEgCf0ABAD95gH95AEhCiALIAz9qAH9+gEgCf0ABBD95gH95AEhCyAHQQhqIQcMAAsLIAogC/3kASEKIAr9HwAgCv0fAZIgCv0fAiAK/R8DkpIhDQJAA0AgByAFTw0BIA0gACAHaiwAALIgAiAHQQJ0aioCAJSSIQ0gB0EBaiEHDAALCyADIAZBAnRqIA0gASAGQQJ0aioCAJQ4AgAgACAFaiEAIAZBAWohBgwACwsL';
const X = 0, OUT = 1 << 15;
let simd = null;

async function accelerate(pen) {
  simd = simd || (await WebAssembly.instantiate(Uint8Array.from(atob(MATVEC), c => c.charCodeAt(0)))).instance.exports;
  const mats = Object.values(pen.w).filter(W => W.q);
  const need = mats.reduce((n, W) => n + W.q.length + 4 * W.r + 8, 0);
  let p = simd.memory.buffer.byteLength;
  simd.memory.grow(Math.ceil(need / 65536));
  const bytes = new Int8Array(simd.memory.buffer), floats = new Float32Array(simd.memory.buffer);
  for (const W of mats) {
    bytes.set(W.q, W.p = p);
    floats.set(W.s, (W.sp = (p + W.q.length + 3) & ~3) >> 2);
    p = W.sp + 4 * W.r;
    delete W.q;
  }
  const js = backend.js = backend.js || backend.matvec;
  backend.matvec = (W, x) => {
    if (W.p === undefined) return js(W, x);
    const f = new Float32Array(simd.memory.buffer);
    f.set(x, X);
    simd.matvec(W.p, W.sp, X, OUT, W.r, W.c);
    return f.slice(OUT >> 2, (OUT >> 2) + W.r);
  };
  return pen;
}

const matvec = (W, x) => backend.matvec(W, x);

function row(W, i) {
  const q = W.q ? W.q.subarray(i * W.c, (i + 1) * W.c) : new Int8Array(simd.memory.buffer, W.p + i * W.c, W.c);
  const out = new Float32Array(W.c);
  for (let j = 0; j < W.c; j++) out[j] = q[j] * W.s[i];
  return out;
}

function rms(x, from = 0, n = x.length - from) {
  let ss = 0;
  for (let i = from; i < from + n; i++) ss += x[i] * x[i];
  const k = 1 / Math.sqrt(ss / n + EPS), out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = x[from + i] * k;
  return out;
}

function headnorm(x, weight, H) {
  const hd = weight.length;
  for (let h = 0; h < H; h++) {
    let ss = 0;
    for (let d = 0; d < hd; d++) ss += x[h * hd + d] ** 2;
    const k = 1 / Math.sqrt(ss / hd + EPS);
    for (let d = 0; d < hd; d++) x[h * hd + d] *= k * weight[d];
  }
  return x;
}

function rotate(x, cos, sin, H) {
  const half = cos.length;
  for (let h = 0; h < H; h++) {
    for (let d = 0, o = 2 * h * half; d < half; d++) {
      const a = x[o + d], b = x[o + d + half];
      x[o + d] = a * cos[d] + b * sin[d];
      x[o + d + half] = b * cos[d] - a * sin[d];
    }
  }
}

function attend(q, K, V, n, H) {
  const C = q.length, hd = C / H, out = new Float32Array(C), p = new Float32Array(n), scale = hd ** -0.5;
  for (let h = 0; h < H; h++) {
    const o = h * hd;
    let top = -Infinity, total = 0;
    for (let j = 0; j < n; j++) {
      let a = 0;
      for (let d = 0, at = j * C + o; d < hd; d++) a += K[at + d] * q[o + d];
      p[j] = a * scale;
      top = Math.max(top, p[j]);
    }
    for (let j = 0; j < n; j++) total += p[j] = Math.exp(p[j] - top);
    for (let j = 0; j < n; j++) {
      const w = p[j] / total;
      for (let d = 0, at = j * C + o; d < hd; d++) out[o + d] += w * V[at + d];
    }
  }
  return out;
}

function add(x, y) {
  for (let i = 0; i < x.length; i++) x[i] += y[i];
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const tick = () => new Promise(done => {
  const c = new MessageChannel();
  c.port1.onmessage = () => done(c.port1.close());
  c.port2.postMessage(0);
});

function corners(s, tol) {
  const keep = new Set([0, s.length - 1]), todo = [[0, s.length - 1]];
  while (todo.length) {
    const [i, j] = todo.pop(), dx = s[j][0] - s[i][0], dy = s[j][1] - s[i][1], L2 = dx * dx + dy * dy;
    let far = tol, at = -1;
    for (let k = i + 1; k < j; k++) {
      const px = s[k][0] - s[i][0], py = s[k][1] - s[i][1];
      const t = L2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / L2)) : 0;
      const ex = px - t * dx, ey = py - t * dy, d = Math.sqrt(ex * ex + ey * ey);
      if (d > far) [far, at] = [d, k];
    }
    if (at >= 0) todo.push([i, at], [at, j]) && keep.add(at);
  }
  return [...keep].sort((a, b) => a - b).map(k => s[k]);
}

function chaikin(c, closed = false, times = 4) {
  for (let n = 0; n < times && c.length > 2; n++) {
    const cut = [], edges = closed ? c.length : c.length - 1;
    for (let i = 0; i < edges; i++) {
      const a = c[i], b = c[(i + 1) % c.length];
      cut.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    if (!closed) [cut[0], cut[cut.length - 1]] = [c[0], c[c.length - 1]];
    c = cut;
  }
  return closed ? [...c, c[0]] : c;
}

function lengths(c) {
  const L = [0];
  for (let i = 1; i < c.length; i++) {
    const dx = c[i][0] - c[i - 1][0], dy = c[i][1] - c[i - 1][1];
    L.push(L[i - 1] + Math.sqrt(dx * dx + dy * dy));
  }
  return L;
}

function resample(c, n) {
  const L = lengths(c), out = [];
  for (let k = 0, i = 0; k <= n; k++) {
    const t = L[L.length - 1] * k / n;
    while (i < c.length - 2 && L[i + 1] < t) i++;
    const span = L[i + 1] - L[i], f = span > 0 ? Math.min(1, (t - L[i]) / span) : 0;
    out.push([c[i][0] + f * (c[i + 1][0] - c[i][0]), c[i][1] + f * (c[i + 1][1] - c[i][1])]);
  }
  return out;
}

function curve(s, grid) {
  const u = s.filter((q, i) => !i || q[0] !== s[i - 1][0] || q[1] !== s[i - 1][1]);
  if (!grid || u.length < 3) return s;
  const c = corners(u, grid / 2), m = c.length, by = (a, b) => [b[0] - a[0], b[1] - a[1]];
  const sharp = (a, b) => a[0] * b[0] + a[1] * b[1] <= -0.5 * Math.sqrt((a[0] * a[0] + a[1] * a[1]) * (b[0] * b[0] + b[1] * b[1]));
  const cuts = [0];
  for (let k = 1; k < m - 1; k++) if (sharp(by(c[k - 1], c[k]), by(c[k], c[k + 1]))) cuts.push(k);
  cuts.push(m - 1);
  const gap = by(c[0], c[m - 1]);
  const loop = m > 4 && cuts.length === 2 && Math.sqrt(gap[0] * gap[0] + gap[1] * gap[1]) < grid && !sharp(by(c[m - 2], c[0]), by(c[0], c[1]));
  const pieces = loop ? [chaikin(c.slice(0, -1), true)] : cuts.slice(1).map((k, i) => chaikin(c.slice(cuts[i], k + 1)));
  const ends = [];
  for (const q of pieces) ends.push((ends[ends.length - 1] || 0) + lengths(q)[q.length - 1]);
  const total = ends[ends.length - 1];
  if (!total) return s;
  const n = ends.map((e, i) => Math.max(1, Math.floor(e / total * (s.length - 1) + 0.5) - (i ? Math.floor(ends[i - 1] / total * (s.length - 1) + 0.5) : 0)));
  while (n.reduce((a, b) => a + b) > s.length - 1) n[n.indexOf(Math.max(...n))]--;
  return pieces.flatMap((q, i) => resample(q, n[i]).slice(i ? 1 : 0));
}

function spans(p) {
  const out = [];
  for (let i = 0, a = -1, n = p.length / 3; i <= n; i++) {
    const down = i < n && p[3 * i + 2] === 1;
    if (down && a < 0) a = i;
    if (!down && a >= 0) {
      out.push([a, i]);
      a = -1;
    }
  }
  return out;
}

class Pen {
  static async load(url, report) {
    const bytes = await kept(url, () => fetched(url, report));
    const pen = new this(await npz(bytes.buffer));
    return accelerate(pen).catch(() => pen);
  }

  constructor(z) {
    Object.assign(this, { pen_rotary: false, label_drop: 0, hint: 0, format: 1, vector: 0 }, JSON.parse(z.meta.data[0]));
    if (this.format > FORMAT) throw new Error('Unsupported PenGPT model format ' + this.format);
    const w = this.w = {};
    for (const [k, a] of Object.entries(z)) {
      if (['meta', 'merges', 'writers'].includes(k) || k.endsWith('.scale')) continue;
      w[k] = a.shape.length === 2 ? { q: a.data, s: z[k + '.scale'].data, r: a.shape[0], c: a.shape[1] } : a.data;
    }
    this.writers = z.writers.data;
    const m = z.merges.data, n = N_BASE + m.length / 3;
    Object.assign(this, { PAD: n, END: n + 1, WORD: n + 2, BOS: n + 3 });
    this.paths = Array.from({ length: n + 4 }, (_, i) => i < 8 ? [DIRECTIONS[i]] : []);
    for (let i = 0; i < m.length; i += 3) this.paths[m[i + 2]] = this.paths[m[i]].concat(this.paths[m[i + 1]]);
    this.paths = this.paths.map(path => {
      let x = 0, y = 0;
      return path.map(([dx, dy]) => [x += dx, y += dy]);
    });
    this.deltas = this.paths.map(p => p.length ? p[p.length - 1] : [0, 0]);
    this.C = w['tok_emb.weight'].c;
    const hd = this.hd = this.C / this.n_head, half = hd / 2, nq = hd >> 2, mq = (half - nq) >> 1;
    this.freq = Float32Array.from({ length: this.bands }, (_, k) => Math.PI / 2 ** (k + 1));
    this.inv = Float32Array.from({ length: half }, (_, d) => 10000 ** -(2 * d / hd));
    this.seq_freq = Float32Array.from({ length: nq }, (_, k) => 10000 ** -(k / nq));
    this.pen_freq = Float32Array.from({ length: mq }, (_, k) => 2 * Math.PI / (4 * 128 ** (k / Math.max(mq - 1, 1))));
    this.layers = Array.from({ length: this.n_layer }, (_, i) => Object.fromEntries(
      ['attn.q', 'attn.kv', 'attn.proj', 'attn.q_norm', 'attn.k_norm', 'cross_attn.q', 'cross_attn.kv', 'cross_attn.proj',
        'cross_attn.q_norm', 'cross_attn.k_norm', 'fc', 'fc_out'].map(k => [k, w['blocks.' + i + '.' + k + '.weight']])
    ));
  }

  style(writer) {
    const idx = this.writers.indexOf(writer);
    return row(this.w['writer_emb.weight'], idx >= 0 ? idx : 1);
  }

  rotary(t, px, py) {
    const half = this.hd / 2, cos = new Float32Array(half), sin = new Float32Array(half);
    for (let d = 0; d < half; d++) {
      const nq = this.seq_freq.length, mq = this.pen_freq.length;
      const a = !this.pen_rotary ? t * this.inv[d] : d < nq ? t * this.seq_freq[d] : d < nq + mq ? px * this.pen_freq[d - nq] : py * this.pen_freq[d - nq - mq];
      cos[d] = Math.cos(a);
      sin[d] = Math.sin(a);
    }
    return [cos, sin];
  }

  context(text, v, hints) {
    const w = this.w, C = this.C, H = this.n_head, rows = [rms(v)];
    const ids = [...new TextEncoder().encode(text)].map(b => b + 1).slice(0, this.max_text_length - 4 * !!this.hint);
    if (this.text_end) ids.push(257);
    const at = ids.map((_, i) => i).concat(hints.map(h => h[0]));
    ids.push(...hints.map(h => h[1]));
    ids.forEach((id, k) => {
      const e = row(w['ctx_emb.weight'], id);
      add(e, row(w['ctx_pos_emb.weight'], at[k]));
      rows.push(rms(e));
    });
    return this.layers.map(L => {
      const K = new Float32Array(rows.length * C), V = new Float32Array(rows.length * C);
      rows.forEach((c, j) => {
        const kv = matvec(L['cross_attn.kv'], c);
        K.set(headnorm(kv.subarray(0, C), L['cross_attn.k_norm'], H), j * C);
        V.set(kv.subarray(C), j * C);
      });
      return { K, V, n: rows.length };
    });
  }

  *raw(text, writer = '', prefix = [], temperature = 0, topK = null, rng = Math.random) {
    const w = this.w, C = this.C, H = this.n_head;
    const v = this.style(writer);
    const seq = [this.BOS, ...prefix.flatMap(word => [...word, this.WORD, this.WORD])], given = seq.length;
    const n = Math.min(this.max_seq_length, this.block_size);
    const cross = this.context(text, v, []);
    const K = this.layers.map(() => new Float32Array(n * C)), V = this.layers.map(() => new Float32Array(n * C));
    const feats = new Float32Array(4 * this.bands);
    let px = 0, py = 0;
    for (let t = 0; t < n - 1; t++) {
      px += this.deltas[seq[t]][0];
      py += this.deltas[seq[t]][1];
      const e = row(w['tok_emb.weight'], seq[t]);
      if (this.bands) {
        for (let k = 0, B = this.bands; k < B; k++) {
          feats[k] = Math.sin(px * this.freq[k]);
          feats[B + k] = Math.cos(px * this.freq[k]);
          feats[2 * B + k] = Math.sin(py * this.freq[k]);
          feats[3 * B + k] = Math.cos(py * this.freq[k]);
        }
        add(e, matvec(w['pen_pos_proj.weight'], feats));
      }
      const x0 = rms(e), [cos, sin] = this.rotary(t, px, py), x = x0.slice();
      this.layers.forEach((L, i) => {
        const a0 = w['resid_scale'][i], b0 = w['x0_scale'][i];
        for (let d = 0; d < C; d++) x[d] = a0 * x[d] + b0 * x0[d];
        const a = rms(x), kv = matvec(L['attn.kv'], a);
        const q = headnorm(matvec(L['attn.q'], a), L['attn.q_norm'], H), k = headnorm(kv.subarray(0, C), L['attn.k_norm'], H);
        rotate(q, cos, sin, H);
        rotate(k, cos, sin, H);
        K[i].set(k, t * C);
        V[i].set(kv.subarray(C), t * C);
        add(x, matvec(L['attn.proj'], attend(q, K[i], V[i], t + 1, H)));
        const cq = headnorm(matvec(L['cross_attn.q'], rms(x)), L['cross_attn.q_norm'], H), told = cross[i];
        add(x, matvec(L['cross_attn.proj'], attend(cq, told.K, told.V, told.n, H)));
        const h = matvec(L['fc'], rms(x));
        for (let d = 0; d < h.length; d++) h[d] = Math.max(h[d], 0) ** 2;
        add(x, matvec(L['fc_out'], h));
      });
      if (t < given - 1) continue;
      const l = matvec(w['head.weight'], rms(x));
      let top = -Infinity, total = 0;
      for (let i = 0; i < l.length; i++) top = Math.max(top, l[i] = 15 * Math.tanh(l[i] / 15));
      for (let i = 0; i < l.length; i++) total += Math.exp(l[i] - top);
      const mixed = l.map(u => u - top - Math.log(total));
      let next = 0;
      if (temperature > 0) {
        const floor = topK ? Float32Array.from(mixed).sort()[mixed.length - topK] : -Infinity;
        let mTop = -Infinity, mTotal = 0;
        for (let i = 0; i < mixed.length; i++) mTop = Math.max(mTop, mixed[i] = mixed[i] < floor ? -Infinity : mixed[i] / temperature);
        for (let i = 0; i < mixed.length; i++) mTotal += mixed[i] = Math.exp(mixed[i] - mTop);
        for (let u = rng() * mTotal; next < mixed.length - 1 && (u -= mixed[next]) >= 0;) next++;
      } else {
        for (let i = 1; i < mixed.length; i++) if (mixed[i] > mixed[next]) next = i;
      }
      seq.push(next);
      yield next;
      if (next === this.END) return;
    }
  }

  tokens(...args) {
    const out = [...this.raw(...args)], done = out[out.length - 1] === this.END, words = [[]];
    for (const t of done ? out.slice(0, -1) : out) t === this.WORD ? words.push([]) : words[words.length - 1].push(t);
    return words.filter(u => u.length).slice(0, done ? undefined : -1);
  }

  decode(tokens) {
    const p = [];
    let x = 0, y = 0, down = false;
    for (const t of tokens) {
      if (t === DOWN) {
        down = true;
        p.push(x, y, 1);
      } else if (t === UP) {
        if (down) p.push(x, y, 0);
        down = false;
      } else if (this.paths[t].length) {
        if (down) for (const [dx, dy] of this.paths[t]) p.push(x + dx, y + dy, 1);
        x += this.deltas[t][0];
        y += this.deltas[t][1];
      }
    }
    const out = Float64Array.from(p, (u, i) => i % 3 === 2 ? u : u * this.grid), raw = out.slice();
    for (const [a, b] of spans(raw)) {
      for (let i = a + 1; b - a >= 3 && i < b - 1; i++) {
        out[3 * i] = (raw[3 * i - 3] + raw[3 * i] + raw[3 * i + 3]) / 3;
        out[3 * i + 1] = (raw[3 * i - 2] + raw[3 * i + 1] + raw[3 * i + 4]) / 3;
      }
      curve(Array.from({ length: b - a }, (_, i) => [out[3 * (a + i)], out[3 * (a + i) + 1]]), this.grid).forEach(([cx, cy], i) => {
        out[3 * (a + i)] = cx;
        out[3 * (a + i) + 1] = cy;
      });
    }
    return Float32Array.from(out);
  }

  async *write(text, writer = '', temperature = 0, topK = null, seed = 0, nAtATime = 2) {
    const rng = mulberry(seed);
    const lines = text.split(/\\r?\\n/);
    for (let lIdx = 0; lIdx < lines.length; lIdx++) {
      const lineText = lines[lIdx].trim();
      if (!lineText) {
        yield { newline: true };
        continue;
      }
      const texts = lineText.split(/\\s+/).filter(Boolean);
      const bytes = s => new TextEncoder().encode(s).length;
      let prior = [], priorTokens = [];
      for (let i = 0; i < texts.length; i += nAtATime) {
        const chunk = texts.slice(i, i + nAtATime);
        if (bytes([...prior, ...chunk].join(' ')) > this.max_text_length) [prior, priorTokens] = [[], []];
        let tokens = this.tokens([...prior, ...chunk].join(' '), writer, priorTokens, temperature, topK, rng);
        for (const word of chunk.slice(tokens.length)) tokens.push(this.tokens(word, writer, [], temperature, topK, rng)[0] || []);
        tokens = tokens.slice(0, chunk.length);
        for (const t of tokens) yield { points: this.decode(t) };
        await tick();
        ;[prior, priorTokens] = tokens.every(t => t.length) ? [chunk.slice(-1), tokens.slice(-1)] : [[], []];
      }
      if (lIdx < lines.length - 1) yield { newline: true };
    }
  }
}

let heldPen = null;
let job = 0;
let paused = false;
let wake = () => {};

self.onmessage = async ({ data: m }) => {
  try {
    if ('pause' in m) {
      paused = m.pause;
      if (!paused) wake();
      return;
    }
    const id = ++job;
    if (!heldPen) {
      heldPen = await Pen.load(m.file, (got, total) => postMessage({ progress: true, got, total }));
    }
    if (m.text === undefined) {
      return postMessage({ id: m.id, ready: true, writers: heldPen.writers.slice(1), fast: !!simd });
    }
    const t0 = performance.now();
    for await (const item of heldPen.write(m.text, m.writer, m.temperature, m.topK, m.seed)) {
      if (paused) await new Promise(go => (wake = go));
      if (id !== job) return;
      if (item.newline) {
        postMessage({ id: m.id, newline: true });
      } else {
        postMessage({ id: m.id, points: item.points }, [item.points.buffer]);
      }
    }
    postMessage({ id: m.id, done: true, ms: performance.now() - t0 });
  } catch (e) {
    postMessage({ id: m.id, error: e.message || String(e) });
  }
};
`;
}

export function createPenGptWorker(): Worker {
  const source = getPenGptWorkerSource();
  const blob = new Blob([source], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url, { type: 'module' });
  return worker;
}
