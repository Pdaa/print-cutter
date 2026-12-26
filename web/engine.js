// The geometry behind Print Cutter: repair, analysis, cutting, turning, joints and packing.
// Works on solids from the Manifold library (vendor/manifold.js). Units are mm, Z is up.
import { readModel, writeSTL, write3MF, zip } from './files.js?v=1.5.0';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const unit = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
// two directions square to w, so that (u, v, w) is a right-handed frame
export function frame(w) { const u = unit(cross(Math.abs(w[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], w)); return [u, cross(w, u)]; }
const DOWN = [0, 0, -1];

export const DEFAULTS = {
  bw: 256, bd: 256, bh: 256, overhang: 45, goal: 'balanced', max: 12, hide: 60,
  joint: 'pins', pinD: 6, pinL: 16, play: 0.15
};
const MARGIN = 4, GAP = 5;   // free edge around the bed, and the space between parts
const PER_PIECE = { fit: Infinity, balanced: 0.05, least: 0.012 };   // what one more piece must save, as a share of the model's volume

export function makeEngine(M, Reducer) {
  const bar = () => Math.max(PER_PIECE[S.goal] * (1 - 0.0125 * S.hide), Math.min(S.goal === 'least' ? 0.006 : 0.012, PER_PIECE[S.goal]));   // a joint nobody sees may save less
  const { Manifold, CrossSection, Mesh } = M;
  let S = { ...DEFAULTS }, root = null, state = null, past = [], future = [], made = [], nextId = 1, info = null, total = 1, cancelled = false, field = null, cache = new Map(), result = null;

  /* ---------- meshes ---------- */
  const meshOf = man => { const m = man.getMesh(), n = m.numProp; let v = m.vertProperties;
    if (n !== 3) { const w = new Float32Array(v.length / n * 3); for (let i = 0, j = 0; i < v.length; i += n) { w[j++] = v[i]; w[j++] = v[i + 1]; w[j++] = v[i + 2]; } v = w; }
    return { verts: v, tris: m.triVerts }; };
  const solidOf = (verts, tris) => {
    const mesh = new Mesh({ numProp: 3, vertProperties: Float32Array.from(verts), triVerts: Uint32Array.from(tris) });
    const m = new Manifold(mesh), st = m.status();
    if ((st.value ?? st) !== 0 && st !== 'NoError') { m.delete(); throw new Error('not a solid'); }
    if (m.isEmpty()) { m.delete(); throw new Error('empty'); }
    return m;
  };
  function weld(pos) {
    let lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
    for (let i = 0; i < pos.length; i++) { const k = i % 3, x = pos[i]; if (!Number.isFinite(x)) throw new Error('The file has broken coordinates.'); if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; }
    const q = 1 / (Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 2e-6 || 1), map = new Map(), verts = [], tris = [], ids = [0, 0, 0];
    for (let i = 0; i < pos.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const x = pos[i + k * 3], y = pos[i + k * 3 + 1], z = pos[i + k * 3 + 2];
        const key = Math.round((x - lo[0]) * q) + ',' + Math.round((y - lo[1]) * q) + ',' + Math.round((z - lo[2]) * q);
        let id = map.get(key);
        if (id === undefined) { id = verts.length / 3; map.set(key, id); verts.push(x, y, z); }
        ids[k] = id;
      }
      if (ids[0] !== ids[1] && ids[1] !== ids[2] && ids[2] !== ids[0]) tris.push(...ids);
    }
    return { verts, tris };
  }
  // makes neighbouring triangles agree on inside and outside, drops doubles and closes open rims
  function mend({ verts, tris }) {
    const seen = new Set(), T = [];
    for (let i = 0; i < tris.length; i += 3) { const t = [tris[i], tris[i + 1], tris[i + 2]], k = [...t].sort((a, b) => a - b).join(); if (!seen.has(k)) { seen.add(k); T.push(t); } }
    const edges = new Map(), ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
    T.forEach((t, i) => { for (let e = 0; e < 3; e++) { const k = ek(t[e], t[(e + 1) % 3]); (edges.get(k) || edges.set(k, []).get(k)).push(i); } });
    const has = (t, a, b) => (t[0] === a && t[1] === b) || (t[1] === a && t[2] === b) || (t[2] === a && t[0] === b);
    const done = new Uint8Array(T.length);
    for (let s = 0; s < T.length; s++) if (!done[s]) {
      done[s] = 1; const q = [s];
      while (q.length) { const i = q.pop(), t = T[i]; for (let e = 0; e < 3; e++) { const a = t[e], b = t[(e + 1) % 3], n = edges.get(ek(a, b)); if (n.length !== 2) continue; const j = n[0] === i ? n[1] : n[0]; if (done[j]) continue; if (has(T[j], a, b)) T[j].reverse(); done[j] = 1; q.push(j); } }
    }
    const next = new Map(), out = T.flat(), V = Array.from(verts);
    for (const t of T) for (let e = 0; e < 3; e++) { const a = t[e], b = t[(e + 1) % 3]; if (edges.get(ek(a, b)).length === 1) (next.get(b) || next.set(b, []).get(b)).push(a); }
    let holes = 0;
    for (const start of [...next.keys()]) while (next.get(start)?.length) {
      const loop = [start]; let at = next.get(start).pop();
      while (at !== start && loop.length < 1e5) { loop.push(at); const n = next.get(at); if (!n || !n.length) break; at = n.pop(); }
      if (at !== start || loop.length < 3) continue;
      holes++;
      if (loop.length === 3) { out.push(...loop); continue; }
      const c = V.length / 3, m = [0, 0, 0];
      for (const i of loop) for (let k = 0; k < 3; k++) m[k] += V[i * 3 + k] / loop.length;
      V.push(...m);
      loop.forEach((a, i) => out.push(a, loop[(i + 1) % loop.length], c));
    }
    return { verts: V, tris: out, holes };
  }
  // last resort: rebuilds the shape from a distance field, which closes anything but loses the finest detail
  function rebuildSolid({ verts: V, tris: T }) {
    const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
    for (let i = 0; i < V.length; i++) { const k = i % 3; lo[k] = Math.min(lo[k], V[i]); hi[k] = Math.max(hi[k], V[i]); }
    const h = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 150, o = lo.map(x => x - 3 * h), N = [0, 1, 2].map(k => Math.ceil((hi[k] - lo[k]) / h) + 7);
    const D = new Float32Array(N[0] * N[1] * N[2]).fill(3 * h), votes = new Uint8Array(D.length), id = (i, j, k) => i + N[0] * (j + N[1] * k);
    for (let t = 0; t < T.length; t += 3) {   // distance to the surface, close to it
      const p = [0, 1, 2].map(q => [V[T[t + q] * 3], V[T[t + q] * 3 + 1], V[T[t + q] * 3 + 2]]);
      const a = [0, 1, 2].map(k => Math.max(0, Math.floor((Math.min(p[0][k], p[1][k], p[2][k]) - o[k]) / h) - 1)), b = [0, 1, 2].map(k => Math.min(N[k] - 1, Math.ceil((Math.max(p[0][k], p[1][k], p[2][k]) - o[k]) / h) + 1));
      for (let k = a[2]; k <= b[2]; k++) for (let j = a[1]; j <= b[1]; j++) for (let i = a[0]; i <= b[0]; i++) { const d = distTri([o[0] + i * h, o[1] + j * h, o[2] + k * h], ...p), q = id(i, j, k); if (d < D[q]) D[q] = d; }
    }
    for (let ax = 0; ax < 3; ax++) {   // inside or outside, by a vote of rays along X, Y and Z
      const u = (ax + 1) % 3, v = (ax + 2) % 3, R = new Float32Array(V.length);
      for (let i = 0; i < V.length; i += 3) { R[i] = V[i + u] - o[u]; R[i + 1] = V[i + v] - o[v]; R[i + 2] = V[i + ax] - o[ax]; }
      const col = columns(R, T, h, N[u], N[v], -0.4999 * h);
      for (let b = 0; b < N[v]; b++) for (let a = 0; a < N[u]; a++) { const zs = col.at(a, b).map(c => c.z); for (let i = 0; i + 1 < zs.length; i += 2) for (let k = Math.ceil(zs[i] / h); k <= zs[i + 1] / h; k++) { const q = [0, 0, 0]; q[u] = a; q[v] = b; q[ax] = k; votes[id(...q)]++; } }
    }
    const f = (i, j, k) => { const q = id(i, j, k); return votes[q] > 1 ? D[q] : -D[q]; };
    const sdf = p => { const g = [0, 1, 2].map(k => Math.min(N[k] - 1.001, Math.max(0, (p[k] - o[k]) / h))), i = g.map(Math.floor), r = g.map((x, k) => x - i[k]); let s = 0;
      for (let c = 0; c < 8; c++) { const x = c & 1, y = c >> 1 & 1, z = c >> 2; s += (x ? r[0] : 1 - r[0]) * (y ? r[1] : 1 - r[1]) * (z ? r[2] : 1 - r[2]) * f(i[0] + x, i[1] + y, i[2] + z); } return s; };
    return Manifold.levelSet(sdf, { min: o, max: o.map((x, k) => x + (N[k] - 1) * h) }, h);
  }
  function toSolid(pos) {
    let raw = weld(pos), m, fix = 'none';
    try { m = solidOf(raw.verts, raw.tris); }
    catch (e) {
      try { const r = mend(raw); m = solidOf(r.verts, r.tris); fix = 'mended'; if (Math.abs(m.volume()) < 1e-6) { m.delete(); throw new Error('flat'); } }
      catch (e2) { m = rebuildSolid(raw); fix = 'rebuilt'; if (m.isEmpty()) throw new Error('That model has no volume, so it cannot be printed.'); }
    }
    // shells: join the ones that overlap, and keep inner ones as cavities
    const parts = m.decompose(), pos_ = [], neg = [];
    for (const p of parts) if (p.volume() >= 0) pos_.push(p); else { const { verts, tris } = meshOf(p); for (let i = 0; i < tris.length; i += 3) { const t = tris[i]; tris[i] = tris[i + 1]; tris[i + 1] = t; } neg.push(solidOf(verts, tris)); p.delete(); }
    let body = pos_.length ? Manifold.union(pos_) : null;
    const loose = [];
    for (const n of neg) { const inside = body && (() => { const x = body.intersect(n), v = x.volume(); x.delete(); return v > 0.9 * n.volume(); })(); if (inside) body = body.subtract(n); else loose.push(n); }
    if (loose.length) { body = Manifold.union(body ? [body, ...loose] : loose); if (fix === 'none') fix = 'mended'; }
    return { solid: body, fix, shells: parts.length };
  }

  /* ---------- the shape seen along one direction ---------- */
  // surface crossings above each cell of a grid; at(i, j) lists them from low to high
  function columns(R, T, c, nx, ny, shift = 0) {
    const head = new Int32Array(nx * ny).fill(-1), z = [], tri = [], link = [];
    for (let t = 0; t < T.length; t += 3) {
      const a = T[t] * 3, b = T[t + 1] * 3, d = T[t + 2] * 3, ax = R[a], ay = R[a + 1], bx = R[b], by = R[b + 1], dx = R[d], dy = R[d + 1];
      const det = (bx - ax) * (dy - ay) - (dx - ax) * (by - ay);
      if (Math.abs(det) < 1e-12) continue;
      const off = shift + c / 2;
      const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, dx) - off) / c)), i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, dx) - off) / c));
      const j0 = Math.max(0, Math.ceil((Math.min(ay, by, dy) - off) / c)), j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, dy) - off) / c));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const px = off + i * c - ax, py = off + j * c - ay, u = (px * (dy - ay) - (dx - ax) * py) / det, v = ((bx - ax) * py - px * (by - ay)) / det;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const k = i + nx * j; z.push(R[a + 2] + u * (R[b + 2] - R[a + 2]) + v * (R[d + 2] - R[a + 2])); tri.push(det > 0 ? t : ~t); link.push(head[k]); head[k] = z.length - 1;
      }
    }
    return { at(i, j) { const o = []; for (let e = head[i + nx * j]; e >= 0; e = link[e]) o.push({ z: z[e], t: tri[e] }); return o.length > 1 ? o.sort((p, q) => p.z - q.z) : o; } };
  }
  // triangles with their normals and areas, a point cloud for the outline, and the flat faces
  function shape(man) {
    const { verts: V, tris: T } = meshOf(man), n = T.length / 3, N = new Float32Array(n * 3), A = new Float32Array(n), flats = new Map();
    let surface = 0;
    const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
    for (let i = 0; i < V.length; i++) { const k = i % 3; if (V[i] < lo[k]) lo[k] = V[i]; if (V[i] > hi[k]) hi[k] = V[i]; }
    const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    for (let i = 0; i < n; i++) {
      const a = T[i * 3] * 3, b = T[i * 3 + 1] * 3, c = T[i * 3 + 2] * 3;
      const w = cross([V[b] - V[a], V[b + 1] - V[a + 1], V[b + 2] - V[a + 2]], [V[c] - V[a], V[c + 1] - V[a + 1], V[c + 2] - V[a + 2]]), L = Math.hypot(...w);
      if (L < 1e-12) continue;
      const m = mul(w, 1 / L); N.set(m, i * 3); A[i] = L / 2; surface += L / 2;
      const d = dot(m, [V[a], V[a + 1], V[a + 2]]), k = m.map(x => Math.round(x * 25)).join() + ',' + Math.round(d / (diag * 0.004)), f = flats.get(k);
      if (f) { f.area += L / 2; if (L / 2 > f.big) { f.big = L / 2; f.n = m; f.d = d; } } else flats.set(k, { area: L / 2, big: L / 2, n: m, d });
    }
    const h = man.hull(), O = meshOf(h).verts; h.delete();
    return { V, T, N, A, O, n, lo, hi, diag, surface, volume: man.volume(), flats: [...flats.values()].filter(f => f.area > surface * 0.004).sort((a, b) => b.area - a.area).slice(0, 24) };
  }
  function simple(man) {   // a light copy for planning
    const b = man.boundingBox(), d = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]), same = q => Math.abs(q.volume() / man.volume() - 1) < 0.02;
    let m = man;
    if (man.numTri() > 20000) {   // heavy models: a fast first pass
      const { verts, tris } = meshOf(man), idx = Reducer.simplify(Uint32Array.from(tris), Float32Array.from(verts), 3, 45000, 0.004, [])[0], map = new Map(), v = [];
      const t = Array.from(idx, i => { let k = map.get(i); if (k === undefined) { k = v.length / 3; map.set(i, k); v.push(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]); } return k; });
      try { const q = solidOf(v, t); if (same(q)) m = q; else q.delete(); } catch (e) {}
    }
    for (let tol = d * 2e-4; m.numTri() > 4000 && tol < d * 0.006; tol *= 2) { const s = m.simplify(tol); if (s.isEmpty() || !same(s)) { s.delete(); break; } if (m !== man) m.delete(); m = s; }
    return m;
  }

  /* ---------- how well does a shape print with this side down? ---------- */
  function hull2(P) {   // convex outline of a flat x, y list
    const p = []; for (let i = 0; i < P.length; i += 2) p.push([P[i], P[i + 1]]);
    p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]), half = q => { const h = []; for (const x of q) { while (h.length > 1 && turn(h[h.length - 2], h[h.length - 1], x) <= 0) h.pop(); h.push(x); } h.pop(); return h; };
    return p.length < 3 ? p : [...half(p), ...half(p.reverse())];
  }
  function footprint(sh, u, v) {   // turn around the vertical so the outline takes the smallest box that fits the bed
    const P = new Float32Array(sh.O.length / 3 * 2);
    for (let i = 0, j = 0; i < sh.O.length; i += 3) { const p = [sh.O[i], sh.O[i + 1], sh.O[i + 2]]; P[j++] = dot(p, u); P[j++] = dot(p, v); }
    const H = hull2(P), W = S.bw - 2 * MARGIN, D = S.bd - 2 * MARGIN, tries = [0, Math.PI / 12, Math.PI / 6, Math.PI / 4, Math.PI / 3, Math.PI * 5 / 12];
    for (let i = 0; i < H.length; i++) { const a = H[i], b = H[(i + 1) % H.length]; if (Math.hypot(b[0] - a[0], b[1] - a[1]) > sh.diag * 0.03) tries.push(-Math.atan2(b[1] - a[1], b[0] - a[0])); }
    let best = null;
    for (const t of tries) for (const q of [0, Math.PI / 2]) {
      const c = Math.cos(t + q), s = Math.sin(t + q); let x0 = 1e30, x1 = -1e30, y0 = 1e30, y1 = -1e30;
      for (const [x, y] of H) { const X = c * x - s * y, Y = s * x + c * y; if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y; }
      const w = x1 - x0, d = y1 - y0, fits = w <= W + 0.01 && d <= D + 0.01, score = w * d + (fits ? 0 : 1e9) + (w < d ? 1e-3 : 0);
      if (!best || score < best.score - 1e-6) best = { score, fits, w, d, ang: t + q, x0, y0 };
    }
    return best;
  }
  const lim = () => -Math.sin(Math.min(89.5, S.overhang + 0.5) * Math.PI / 180);
  function quick(sh, down) {   // fast estimate: every overhang held up from the bed
    const w = mul(down, -1), { V, T, N, A } = sh; let z0 = 1e30, z1 = -1e30, sup = 0, touch = 0, contact = 0; const L = lim();
    const Z = new Float32Array(V.length / 3);
    for (let i = 0, j = 0; i < V.length; i += 3, j++) { const z = V[i] * w[0] + V[i + 1] * w[1] + V[i + 2] * w[2]; Z[j] = z; if (z < z0) z0 = z; if (z > z1) z1 = z; }
    for (let i = 0; i < sh.n; i++) { const n = N[i * 3] * w[0] + N[i * 3 + 1] * w[1] + N[i * 3 + 2] * w[2]; if (n > L) continue; const a = Z[T[i * 3]] - z0, b = Z[T[i * 3 + 1]] - z0, c = Z[T[i * 3 + 2]] - z0; if (Math.max(a, b, c) < 0.3) { contact += A[i]; continue; } sup += -n * A[i] * (a + b + c) / 3; touch += A[i]; }
    return { down, w, height: z1 - z0, z0, sup, touch, contact };
  }
  function exact(sh, q, cells = 40) {   // supports measured column by column, standing on the bed or on the part itself
    if (q.sup < 1) { q.exact = true; return q; }
    const [u, v] = frame(q.w), { V, T, N } = sh, R = new Float32Array(V.length), L = lim(); let x0 = 1e30, y0 = 1e30, x1 = -1e30, y1 = -1e30;
    for (let i = 0; i < V.length; i += 3) { const p = [V[i], V[i + 1], V[i + 2]], x = dot(p, u), y = dot(p, v); R[i] = x; R[i + 1] = y; R[i + 2] = dot(p, q.w) - q.z0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    for (let i = 0; i < R.length; i += 3) { R[i] -= x0; R[i + 1] -= y0; }
    const c = Math.max(0.5, Math.max(x1 - x0, y1 - y0) / cells), nx = Math.ceil((x1 - x0) / c), ny = Math.ceil((y1 - y0) / c), col = columns(R, T, c, nx, ny);
    let sup = 0, touch = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let floor = 0; for (const e of col.at(i, j)) { if (e.t >= 0) floor = e.z; else { const t = ~e.t; if (e.z - floor > 0.3 && dot([N[t], N[t + 1], N[t + 2]], q.w) < L) { sup += e.z - floor; touch++; } } } }
    q.sup = sup * c * c; q.touch = touch * c * c; q.exact = true;
    return q;
  }
  function cost(sh, q) {
    const need = Math.max(30, 0.12 * Math.abs(sh.volume) ** (2 / 3)), firm = Math.min(1, q.contact / need), slim = Math.min(1, Math.max(0, q.height / Math.sqrt(q.contact + 1) - 6) / 12);
    return q.sup + 1.5 * q.touch + sh.volume * (0.2 * (1 - firm) + 0.08 * slim * firm + 0.01 * q.height / sh.diag);
  }
  const FAN = Array.from({ length: 60 }, (_, i) => { const z = 1 - (2 * i + 1) / 60, r = Math.sqrt(1 - z * z), a = i * 2.399963; return [r * Math.cos(a), r * Math.sin(a), z]; });
  const AXES = [[0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];
  // the best side to put down. hints are directions to try first; deep looks at many more
  function turnBest(sh, hints = [], deep = false) {
    const dirs = [];
    const push = d => { if (!dirs.some(e => dot(e, d) > 0.9995)) dirs.push(d); };
    hints.forEach(push); sh.flats.slice(0, deep ? 24 : 6).forEach(f => push(f.n)); AXES.forEach(push); if (deep) FAN.forEach(push);
    const small = sh.diag <= Math.min(S.bw, S.bd) - 2 * MARGIN && sh.diag <= S.bh, huge = 50 * total;
    const look = (d, ex) => { const q = quick(sh, d); if (ex) exact(sh, q, deep ? 110 : 40); q.cost = cost(sh, q); q.fits = true;
      if (!small) { const [u, v] = frame(q.w); q.fits = q.height <= S.bh + 0.01 && footprint(sh, u, v).fits; if (!q.fits) q.cost += huge; } return q; };
    const rank = dirs.map(d => look(d, false)).sort((a, b) => a.cost - b.cost), top = rank.slice(0, deep ? 14 : 3);
    let best = top.map(q => look(q.down, true)).sort((a, b) => a.cost - b.cost)[0];
    if (deep && best.sup > 1) for (const step of [0.2, 0.07]) {   // small tilts around the best one
      const [u, v] = frame(best.down), c = best.down;
      for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, q = look(unit(add(c, add(mul(u, step * Math.cos(a)), mul(v, step * Math.sin(a))))), true); if (q.cost < best.cost * 0.97) best = q; }
    }
    return best;
  }
  function boxes(sh) {   // at least how many bed-sized pieces does this need?
    const d = [0, 1, 2].map(k => sh.hi[k] - sh.lo[k]), W = S.bw - 2 * MARGIN, D = S.bd - 2 * MARGIN, H = S.bh; let n = 1e9;
    for (const [a, b, c] of [[0, 1, 2], [1, 0, 2], [0, 2, 1], [2, 0, 1], [1, 2, 0], [2, 1, 0]]) n = Math.min(n, Math.ceil(d[a] / W - 1e-6) * Math.ceil(d[b] / D - 1e-6) * Math.ceil(d[c] / H - 1e-6));
    return Math.max(2, n);
  }

  /* ---------- pieces and cuts ---------- */
  // a node is one piece. Its children hold the plane that made them, so any cut can be joined back
  function node(man, parent = null, cut = null, side = 0) { const n = { id: nextId++, man, parent, cut, side, lo: null, sh: null }; made.push(n); return n; }
  const light = n => { n.lo ||= simple(n.man); n.sh ||= shape(n.lo); return n; };
  function parts(man, dust) { const all = man.decompose(), keep = []; for (const p of all) if (p.volume() > dust) keep.push(p); else p.delete(); man.delete(); return keep; }
  // Cuts along a plane. With a spot { at, side } only the limb that touches the plane there comes off,
  // and everything else the plane passes through stays whole. side 0 takes off the smaller of the two.
  function sever(man, w, d, spot, dust) {
    const [a, b] = man.splitByPlane(w, d), all = [...parts(a, dust).map(m => ({ m, side: 1 })), ...parts(b, dust).map(m => ({ m, side: -1 }))];
    if (!all.some(p => p.side > 0) || !all.some(p => p.side < 0)) { all.forEach(p => p.m.delete()); return null; }
    if (!spot || all.length === 2) return all;
    let limb = null;
    const near = [1, -1].map(side => { let best = null; for (const p of all) if (p.side === side) { const { verts: v } = meshOf(p.m); let g = 1e30; for (let i = 0; i < v.length; i += 3) if (Math.abs(v[i] * w[0] + v[i + 1] * w[1] + v[i + 2] * w[2] - d) < 0.02) g = Math.min(g, Math.hypot(v[i] - spot.at[0], v[i + 1] - spot.at[1], v[i + 2] - spot.at[2])); if (!best || g < best.g) best = { p, g, v: p.m.volume() }; } return best; });
    limb = spot.side ? near[spot.side > 0 ? 0 : 1].p : (near[0].v < near[1].v ? near[0] : near[1]).p;
    const gap = Math.min(near[0].g, near[1].g), rest = parts(man.subtract(limb.m), dust); all.forEach(p => { if (p !== limb) p.m.delete(); });
    if (!rest.length) { limb.m.delete(); return null; }
    limb.gap = gap; return [limb, ...rest.map(m => ({ m, side: -limb.side }))];
  }
  function split(n, w, d, spot) {
    const all = sever(n.man, w, d, spot, Math.max(0.5, n.man.volume() * 1e-5)); if (!all) return null;
    const cut = { n: w, d };
    return all.map(p => node(p.m, n, cut, p.side));
  }
  function commit(next) { past.push(state); if (past.length > 100) past.shift(); future = []; state = next; }
  const pick = ids => state.leaves.filter(n => !ids || !ids.length || ids.includes(n.id));
  function cut({ ids, n, d, at }) {
    const w = unit(n), out = []; let hit = 0;
    const chosen = new Set(pick(ids));
    for (const l of state.leaves) { const c = chosen.has(l) && split(l, w, d, at ? { at, side: 0 } : null); if (c) { out.push(...c); hit++; } else out.push(l); }
    if (!hit) throw new Error('That cut misses the model.');
    commit({ leaves: out, over: state.over });
  }
  const under = (n, p) => { for (let q = n; q; q = q.parent) if (q === p) return true; return false; };
  function join(id) {
    const n = state.leaves.find(l => l.id === id); if (!n || !n.parent) throw new Error('This piece has no cut to undo.');
    const at = state.leaves.findIndex(l => under(l, n.parent)), rest = state.leaves.filter(l => !under(l, n.parent));
    rest.splice(at, 0, n.parent); commit({ leaves: rest, over: state.over });
  }

  /* ---------- where would a seam go unnoticed? ---------- */
  // Along creases and edges, where two surfaces meet, and in sheltered spots such as a neck or an armpit.
  function edgesOf(sh) {
    const E = new Map(), out = [], { V, T, N } = sh, pt = i => [V[i * 3], V[i * 3 + 1], V[i * 3 + 2]], nv = V.length / 3;
    for (let i = 0; i < T.length; i += 3) for (let e = 0; e < 3; e++) {
      const a = T[i + e], b = T[i + (e + 1) % 3], back = E.get(b * nv + a);
      if (back === undefined) { E.set(a * nv + b, i); continue; }
      const n = [N[i], N[i + 1], N[i + 2]], m = [N[back], N[back + 1], N[back + 2]], turn = Math.acos(Math.max(-1, Math.min(1, dot(n, m)))) * 180 / Math.PI;
      if (turn < 28) continue;
      const p = pt(a), q = pt(b), c = add(mul(add(pt(T[back]), add(pt(T[back + 1]), pt(T[back + 2]))), 1 / 3), mul(p, -1)), inner = dot(n, c) > 0, L = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
      if (L > 1e-6) out.push({ p, q, L, dir: mul(add(q, mul(p, -1)), 1 / L), h: Math.min(1, (turn - 18) / 40) * (inner ? 1 : 0.65), inner });
    }
    return out;
  }
  function survey(n) {
    const sh = light(n).sh, s = sh.diag / 70, r = Math.max(0.8, sh.diag * 0.007), grid = new Map(), E = edgesOf(sh);
    const cell = (p, k = [0, 0, 0]) => (Math.floor((p[0] - sh.lo[0]) / s) + k[0] + 4) + 256 * ((Math.floor((p[1] - sh.lo[1]) / s) + k[1] + 4) + 256 * (Math.floor((p[2] - sh.lo[2]) / s) + k[2] + 4));
    const put = o => { const k = cell(o.at); (grid.get(k) || grid.set(k, []).get(k)).push(o); };
    for (const e of E) for (let i = 0, k = Math.ceil(e.L / (r * 1.2)); i < k; i++) put({ at: add(e.p, mul(e.dir, e.L * (i + 0.5) / k)), dir: e.dir, h: e.h });
    const step = Math.max(s * s, sh.surface / 3500), far = sh.diag * 0.3; let carry = 0, seed = 1;
    const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    for (let i = 0; i < sh.n; i++) for (carry += sh.A[i] / step; carry >= 1 || (carry > 0 && rnd() < carry); carry--) {   // how much of the open air does this spot see?
      let u = rnd(), v = rnd(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
      const a = sh.T[i * 3] * 3, b = sh.T[i * 3 + 1] * 3, c = sh.T[i * 3 + 2] * 3, m = [sh.N[i * 3], sh.N[i * 3 + 1], sh.N[i * 3 + 2]];
      const at = [0, 1, 2].map(k => sh.V[a + k] + u * (sh.V[b + k] - sh.V[a + k]) + v * (sh.V[c + k] - sh.V[a + k])), from = add(at, mul(m, sh.diag * 5e-4)); let shut = 0, all = 0;
      for (let k = 0; k < FAN.length; k += 3) { const f = dot(FAN[k], m); if (f < 0.12) continue; all += f; if (n.lo.rayCast(from, add(from, mul(FAN[k], far))).length) shut += f; }
      put({ at, h: Math.min(1, Math.max(all ? shut / all * 1.7 : 0, m[2] < -0.8 ? 0.5 : 0)) });
    }
    const hidden = (p, dir) => {   // 0 in plain sight, 1 out of sight
      let edge = 0, w = 0, h = 0;
      for (let x = -1; x < 2; x++) for (let y = -1; y < 2; y++) for (let z = -1; z < 2; z++) for (const o of grid.get(cell(p, [x, y, z])) || []) {
        const g = Math.hypot(o.at[0] - p[0], o.at[1] - p[1], o.at[2] - p[2]);
        if (o.dir) { if (g < r * 1.3 && o.h > edge && Math.abs(dot(o.dir, dir)) > 0.75) edge = o.h; } else { const q = 1 / (g + s * 0.2) ** 2; w += q; h += q * o.h; }
      }
      return Math.max(edge, w ? h / w : 0);
    };
    // planes that follow the creases: grow each crease along its neighbours for as long as it stays flat
    const C = E.filter(e => e.h > 0.3).sort((a, b) => b.inner - a.inner || b.L - a.L), planes = [], tol = Math.max(0.2, sh.diag * 0.004), used = new Set(), ends = new Map(), vk = p => p.map(x => Math.round(x * 1e3)).join();
    for (const e of C) for (const p of [e.p, e.q]) { const k = vk(p); (ends.get(k) || ends.set(k, []).get(k)).push(e); }
    for (const e of C) e.next = [...new Set([...ends.get(vk(e.p)), ...ends.get(vk(e.q))])].filter(o => o !== e && o.inner === e.inner);
    for (const e of C) {
      if (used.has(e) || planes.length > 60) continue;
      const seen = new Set([e]), ring = [e]; for (let i = 0; i < ring.length && ring.length < 40; i++) for (const o of ring[i].next) if (!seen.has(o)) { seen.add(o); ring.push(o); }
      let best = null;
      for (let i = 1; i < ring.length; i += ring.length > 20 ? 2 : 1) for (const p of [ring[i].p, ring[i].q]) {
        const c = cross(e.dir, add(p, mul(e.p, -1))); if (Math.hypot(...c) < tol) continue;
        const w = unit(c), d = dot(w, e.p), off = o => Math.max(Math.abs(dot(w, o.p) - d), Math.abs(dot(w, o.q) - d)), loop = new Set([e]), q = [e]; let got = 0, mean = 0, sum = 0;
        while (q.length) { const o = q.pop(), f = off(o); got += o.L * o.h * (o.inner ? 2 : 1) * (1 - f / tol / 2); mean += (dot(w, o.p) + dot(w, o.q)) / 2 * o.L; sum += o.L; for (const n of o.next) if (!loop.has(n) && off(n) < tol) { loop.add(n); q.push(n); } }
        if (!best || got > best.got) best = { w, d: mean / sum, got, loop };
      }
      if (!best || best.got < sh.diag * 0.04) continue;
      best.loop.forEach(o => used.add(o));
      if (!planes.some(f => Math.abs(dot(f.w, best.w)) > 0.999 && Math.abs(dot(f.w, best.w) * best.d - f.d) < tol / 2)) planes.push({ w: best.w, d: best.d, got: best.got });
    }
    planes.sort((a, b) => b.got - a.got); planes.length = Math.min(planes.length, 36);
    return { hidden, planes, ref: 4 * Math.cbrt(sh.volume) };
  }
  const map = () => field ||= survey(root);
  // the outline of the fresh face a cut left on a piece: its length, how much of it shows, its area and one spot on it
  function seam(sh, w, d, segs) {
    const cap = new Set(), { V, T, N, A } = sh, nv = V.length / 3, F = map(); let area = 0, len = 0, vis = 0, at = null;
    for (let i = 0; i < sh.n; i++) if (Math.abs(N[i * 3] * w[0] + N[i * 3 + 1] * w[1] + N[i * 3 + 2] * w[2]) > 0.999 && [0, 1, 2].every(k => { const a = T[i * 3 + k] * 3; return Math.abs(V[a] * w[0] + V[a + 1] * w[1] + V[a + 2] * w[2] - d) < 0.01; })) { area += A[i]; for (let k = 0; k < 3; k++) cap.add(T[i * 3 + k] * nv + T[i * 3 + (k + 1) % 3]); }
    for (const e of cap) { const b = e % nv, a = (e - b) / nv; if (cap.has(b * nv + a)) continue; const p = [V[a * 3], V[a * 3 + 1], V[a * 3 + 2]], q = [V[b * 3], V[b * 3 + 1], V[b * 3 + 2]], v = add(q, mul(p, -1)), L = Math.hypot(...v); if (L < 1e-6) continue;
      const k = Math.min(12, Math.ceil(L / (sh.diag * 0.03 + 1))); for (let i = 0; i < k; i++) vis += L / k * (1 - F.hidden(add(p, mul(v, (i + 0.5) / k)), mul(v, 1 / L))); len += L; at ||= p; segs?.push(...p, ...q); }
    return { area, len, vis, at };
  }
  const shows = vis => S.hide / 100 * 0.128 * total * vis / map().ref;

  /* ---------- automatic cutting ---------- */
  function measure(sh, hints) {
    const q = turnBest(sh, hints); let c = q.fits ? q.cost : q.cost - 50 * total;
    return { q, cost: c + (q.fits ? 0 : (boxes(sh) - 1) * 50 * total), fits: q.fits };
  }
  // what would the pieces cost after this cut? Tries the plane all the way through, and each limb it could take off alone
  function tryCut(man, sh, w, d, most) {
    const dust = Math.max(0.5, sh.volume * 1e-5), all = sever(man, w, d, null, dust), out = []; if (!all) return out;
    const deep = p => Math.abs(w[0]) * (p.hi[0] - p.lo[0]) + Math.abs(w[1]) * (p.hi[1] - p.lo[1]) + Math.abs(w[2]) * (p.hi[2] - p.lo[2]);
    for (const p of all) { p.sh = shape(p.m); p.seam = seam(p.sh, w, d); }
    const value = p => p.cost ??= measure(p.sh, [mul(w, p.side)].map(x => mul(x, -1))).cost;
    const judge = (list, sm, spot) => {
      const fixed = shows(sm.vis) + 0.8 * sm.area; if (fixed > most) return;
      if (list.some(p => deep(p.sh) < 3)) return;
      const least = Math.min(...list.map(p => p.sh.volume)), tiny = list.filter(p => p.sh.volume < total * 0.002).length;
      let c = fixed + tiny * 0.05 * total + 0.08 * total * Math.max(0, 1 - least / (0.12 * sh.volume)) * (list.length > 2 ? 0.5 : sm.vis < 0.5 * sm.len ? 0.15 : 1) + 0.01 * total * (1 - 2 * least / sh.volume);
      for (const p of list) c += value(p);
      out.push({ cost: c, n: list.length, w, d, spot, least, vis: sm.vis, len: sm.len });
    };
    const up = all.filter(p => p.side > 0); judge(all, up.reduce((t, p) => ({ vis: t.vis + p.seam.vis, len: t.len + p.seam.len, area: t.area + p.seam.area }), { vis: 0, len: 0, area: 0 }), null);
    if (all.length > 2) for (const p of all) {
      if (!p.seam.at || p.sh.volume < total * 0.004 || p.sh.volume > sh.volume * 0.6 || deep(p.sh) < 3 || shows(p.seam.vis) > most) continue;
      const rest = parts(man.subtract(p.m), dust).map(m => ({ m, side: -p.side, sh: shape(m) }));
      if (rest.length) judge([p, ...rest], p.seam, { at: p.seam.at, side: p.side });
      rest.forEach(q => q.m.delete());
    }
    all.forEach(p => p.m.delete());
    return out;
  }
  function principal(sh) {   // the shape's own long, middle and short directions
    const m = [0, 0, 0], C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; let W = 0;
    const mid = i => { const a = sh.T[i * 3] * 3, b = sh.T[i * 3 + 1] * 3, c = sh.T[i * 3 + 2] * 3; return [0, 1, 2].map(k => (sh.V[a + k] + sh.V[b + k] + sh.V[c + k]) / 3); };
    for (let i = 0; i < sh.n; i++) { const p = mid(i); for (let k = 0; k < 3; k++) m[k] += p[k] * sh.A[i]; W += sh.A[i]; }
    for (let k = 0; k < 3; k++) m[k] /= W;
    for (let i = 0; i < sh.n; i++) { const p = mid(i); for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a][b] += (p[a] - m[a]) * (p[b] - m[b]) * sh.A[i]; }
    let v = [1, 0.3, 0.2]; const by = (q, r) => { for (let i = 0; i < 40; i++) { q = [dot(C[0], q), dot(C[1], q), dot(C[2], q)]; if (r) q = add(q, mul(r, -dot(q, r))); q = unit(q); } return q; };
    const a = by(v), b = by(cross(a, [0.3, 0.8, 0.5]), a); return [a, b, cross(a, b)];
  }
  const tick = () => new Promise(r => setTimeout(r));
  async function bestCut(n, onStep, force = false) {   // force: a cut is wanted, so find the best even split, worth it or not
    const sh = light(n).sh, base = measure(sh, []), list = [], snug = Math.max(0.2, sh.diag * 0.0008), AX = [[0, 0, 1], [1, 0, 0], [0, 1, 0]];
    const range = w => { let a = 1e30, b = -1e30; for (let i = 0; i < sh.V.length; i += 3) { const d = sh.V[i] * w[0] + sh.V[i + 1] * w[1] + sh.V[i + 2] * w[2]; if (d < a) a = d; if (d > b) b = d; } return [a, b]; };
    const sweep = (w, k) => { const [a, b] = range(w); for (let i = 1; i < k; i++) list.push({ w, d: a + (b - a) * i / k, step: (b - a) / k }); };
    for (const w of AX) sweep(w, 16);
    for (const w of principal(sh)) if (!AX.some(a => Math.abs(dot(a, w)) > 0.985)) sweep(w, 10);
    for (const w of [[1, 0, 1], [1, 0, -1], [0, 1, 1], [0, 1, -1], [1, 1, 0], [1, -1, 0]]) sweep(unit(w), 7);
    for (const f of sh.flats) if (f.area > sh.surface * 0.01) { const [a, b] = range(f.n); if (f.d - a > sh.diag * 0.01 && b - f.d > sh.diag * 0.01) list.push({ w: f.n, d: f.d - snug, step: 0 }, { w: f.n, d: f.d + snug, step: 0 }); }
    if (!base.fits) for (const w of AX) { const [a, b] = range(w), L = b - a; for (const s of [S.bw, S.bd].map(x => x - 2 * MARGIN).concat(S.bh)) if (L > s) list.push({ w, d: a + s - 0.5, step: 0 }, { w, d: b - s + 0.5, step: 0 }); }
    for (const f of map().planes) if (f.got > root.sh.diag * 0.15) { const [a, b] = range(f.w); if (f.d - a > sh.diag * 0.01 && b - f.d > sh.diag * 0.01) list.push({ w: f.w, d: f.d - snug, step: 0 }, { w: f.w, d: f.d + snug, step: 0 }); }
    const found = [], score = r => { r.gain = base.cost - r.cost; r.score = r.gain - (r.n - 1) * Math.min(0.05, bar()) * total - (force ? 0.6 * sh.volume * (1 - 2 * r.least / sh.volume) : 0); return r; };
    let best = null;
    const see = c => { for (const r of tryCut(n.lo, sh, c.w, c.d, base.fits && !force ? Math.max(0.05 * total, base.cost - (best ? Math.min(0, best.gain) : 0)) : Infinity)) { score(r); r.step = c.step; found.push(r); if (!best || r.score > best.score) best = r; } };
    for (let i = 0; i < list.length; i++) { see(list[i]); if (i % 12 === 11) { onStep(i / list.length * 0.85); await tick(); if (cancelled) return { base, best }; } }
    // slide and tilt the most promising ones a little: a neck is rarely quite level
    for (const c0 of found.filter(r => r.step).sort((a, b) => b.score - a.score).slice(0, 3)) { let c = c0; for (const s of [0.5, 0.25]) {
      const [u, v] = frame(c.w), sm = c.spot ? c.spot.at : mul(add(sh.lo, sh.hi), 0.5), tries = [-s, s].map(q => ({ w: c.w, d: c.d + q * c0.step }));
      if (S.hide) for (const x of [u, v]) for (const q of [-s, s]) { const w = unit(add(c.w, mul(x, q * 0.35))), e = add(sm, mul(c.w, c.d - dot(sm, c.w))); tries.push({ w, d: dot(w, e) }); }
      for (const t of tries) { const k = found.length; see({ ...t, step: c0.step }); for (const r of found.slice(k)) if (r.score > c.score) c = r; }
    } await tick(); if (cancelled) return { base, best }; }
    if (best) best.plan = [best];
    // two arms only pay off when both come off, so try the well-hidden cuts together as well
    if (!force && (S.goal !== 'fit' || !base.fits)) {
      const good = []; for (const r of found.filter(r => r.vis < 0.55 * r.len).sort((a, b) => b.score - a.score)) { if (good.length >= 9) break; if (!good.some(g => Math.abs(dot(g.w, r.w)) > 0.97 && Math.abs(dot(g.w, r.w) * r.d - g.d) < sh.diag * 0.03 && (!g.spot || !r.spot || Math.hypot(...add(g.spot.at, mul(r.spot.at, -1))) < sh.diag * 0.08))) good.push(r); }
      const together = plan => {   // each next cut goes to the biggest piece left
        let list = [{ m: n.lo, sh, keep: true }], c = 0;
        for (const q of plan) { list.sort((a, b) => b.m.volume() - a.m.volume()); const big = list.shift(), got = sever(big.m, q.w, q.d, q.spot, Math.max(0.5, sh.volume * 1e-5)); if (!got) { list.push(big); list.forEach(p => p.keep || p.m.delete()); return null; } if (!big.keep) big.m.delete(); list.push(...got.map(p => ({ ...p, w: q.w }))); c += shows(q.vis); }
        const count = list.length; let bad = false; for (const p of list) { p.sh = shape(p.m); if (p.sh.volume < total * 0.002) bad = true; c += measure(p.sh, [mul(p.w, -p.side)]).cost; p.m.delete(); }
        return bad ? null : score({ cost: c, n: count, plan, vis: 0, len: 0 });
      };
      let pair = null; const tried = (p) => { const r = together(p); if (r && (!pair || r.score > pair.score)) pair = r; };
      for (let i = 0; i < good.length; i++) { for (let j = i + 1; j < good.length; j++) tried([good[i], good[j]]); onStep(0.85 + 0.15 * i / good.length); await tick(); if (cancelled) return { base, best }; }
      if (pair) for (let grown = true; grown && pair.plan.length < 6;) { const was = pair; for (const g of good) if (!was.plan.includes(g)) tried([...was.plan, g]); grown = pair !== was; await tick(); }
      if (pair && pair.score > best.score + 0.01 * total) best = pair;
    }
    return { base, best };
  }
  // with note, nothing is cut for good: note(piece, cut) hears of each cut before it is tried on
  async function auto({ ids }, progress, note) {
    cancelled = false;
    let leaves = [...state.leaves]; const todo = new Set(pick(ids)), start = leaves.length; let cuts = 0, capped = false;
    while (todo.size && !cancelled) {
      let n = null, worst = -1;
      for (const l of todo) { const m = l.m ||= measure(light(l).sh, l.cut ? [mul(l.cut.n, -l.side)] : []); if (m.fits && (S.goal === 'fit' || m.cost < bar() * total)) { todo.delete(l); continue; } if (m.cost > worst) { worst = m.cost; n = l; } }
      if (!n) break;
      if (leaves.length >= S.max) { capped = [...todo].some(l => !l.m.fits); break; }
      const r = await bestCut(n, f => progress(`cut ${cuts + 1}: trying planes ${Math.round(f * 100)}%`));
      if (cancelled) break;
      todo.delete(n);
      if (!r.best || (r.base.fits && r.best.gain < (r.best.n - 1) * bar() * total) || leaves.length + r.best.n - 1 > S.max + (r.base.fits ? 0 : 2)) continue;
      let big = n; for (const c of r.best.plan || [r.best]) {
        note?.(big, c); const kids = split(big, c.w, c.d, c.spot); if (!kids) continue;
        leaves.splice(leaves.indexOf(big), 1, ...kids); todo.delete(big); kids.forEach(k => todo.add(k)); cuts++;
        big = leaves.filter(l => under(l, n)).reduce((a, b) => b.man.volume() > a.man.volume() ? b : a);
      }
    }
    if (cuts && !note) commit({ leaves, over: state.over });
    return { cuts, made: leaves.length - start, capped, stopped: cancelled };
  }

  // moves a plane set by hand to the best hidden place close by
  function snap({ ids, n, d, at }) {
    const man = pick(ids).map(l => light(l).lo), w0 = unit(n), sh = root.sh, reach = sh.diag * 0.07, list = [], [u, v] = frame(w0), mid = at || mul(add(sh.lo, sh.hi), 0.5), c = add(mid, mul(w0, d - dot(mid, w0))), snug = Math.max(0.2, sh.diag * 0.0008);
    for (const f of [...map().planes, ...sh.flats.map(f => ({ w: f.n, d: f.d }))]) { const s = dot(f.w, w0) < 0 ? -1 : 1, w = mul(f.w, s), e = f.d * s; if (dot(w, w0) > (at ? 0.65 : 0.85) && Math.abs(dot(w, c) - e) < reach) list.push([w, e - snug], [w, e + snug]); }
    for (let i = -8; i <= 8; i++) for (const [a, b] of [[0, 0], [0.12, 0], [-0.12, 0], [0, 0.12], [0, -0.12]]) { const w = unit(add(w0, add(mul(u, a), mul(v, b)))); list.push([w, dot(w, c) + reach * i / 8]); }
    let best = null;
    for (const [w, e] of list) { let len = 0, vis = 0, spot = null, area = 0; for (const m of man) { const all = sever(m, w, e, at ? { at: add(at, mul(w, e - dot(at, w))), side: 0 } : null, 0.5); if (!all) continue; const one = at ? [all[0]] : all.filter(p => p.side > 0); for (const p of one) { const q = seam(shape(p.m), w, e); len += q.len; vis += q.vis; area += q.area; spot ||= q.at; } all.forEach(p => p.m.delete()); }
      const score = vis + 0.12 * len + area / sh.diag + 0.6 * Math.abs(dot(w, c) - e) + 0.03 * sh.diag * (1 - dot(w, w0)); if (len && (!best || score < best.score)) best = { score, n: w, d: e, at: at ? spot : null, hidden: 1 - vis / len }; }
    if (!best) throw new Error('There is nothing to cut there.');
    return { plane: best };
  }

  /* ---------- picking seams on the model ---------- */
  // one seam: the plane, a spot on it, and the line it draws on the surface
  function trace(limb, w, d) {
    const segs = [], sh = shape(limb.m), q = seam(sh, w, d, segs);
    if (!q.at || q.len < 1) return null;
    return { n: w, d, at: q.at, segs: Float32Array.from(segs), hidden: 1 - q.vis / q.len, len: q.len, vis: q.vis, volume: sh.volume, full: sh.volume / (q.area * thick(sh, w) || 1) };
  }
  const thick = (sh, w) => { let a = 1e30, b = -1e30; for (let i = 0; i < sh.O.length; i += 3) { const d = sh.O[i] * w[0] + sh.O[i + 1] * w[1] + sh.O[i + 2] * w[2]; if (d < a) a = d; if (d > b) b = d; } return b - a; };
  const nick = s => s.volume < 0.004 * s.len ** 3 && s.full < 0.5;   // shaves off a corner rather than parting two bodies
  const dustOf = sh => Math.max(0.5, sh.volume * 1e-5);
  // the seams the shape itself suggests, along its creases
  async function natural(progress) {
    const out = [], size = root.sh.diag, snug = Math.max(0.2, size * 0.0008);
    for (const l of state.leaves) {
      const sh = light(l).sh, own = [], planes = map().planes; let i = 0;
      for (const f of planes) {
        if (i++ % 8 === 7) { progress(`looking for seams ${Math.round(i / planes.length * 100)}%`); await tick(); }
        for (const d of [f.d - snug, f.d + snug]) {
          const all = sever(l.lo, f.w, d, null, dustOf(sh)); if (!all) continue;
          for (const p of all) { const v = p.m.volume(); if (v > sh.volume * 0.501 || v < total * 2e-4) continue; const s = trace(p, f.w, d); if (s && s.hidden > 0.75 && !nick(s)) own.push({ ...s, id: l.id }); }
          all.forEach(p => p.m.delete());
        }
      }
      own.sort((a, b) => a.vis + 0.2 * a.len - b.vis - 0.2 * b.len);
      const near = (a, b) => { let g = 1e30; for (let k = 0; k < b.segs.length; k += 3) g = Math.min(g, Math.hypot(b.segs[k] - a[0], b.segs[k + 1] - a[1], b.segs[k + 2] - a[2])); return g; };
      const kept = []; for (const s of own) if (!kept.some(k => Math.abs(dot(k.n, s.n)) > 0.9 && near(s.at, k) < size * 0.035)) kept.push(s);
      out.push(...kept);
    }
    return { seams: out };
  }
  // the most natural seam through a spot the pointer is on: a nearby crease, or else the shortest way round
  function seamAt({ id, p, face }) {
    const l = state.leaves.find(q => q.id === id); if (!l) return { seam: null };
    const sh = light(l).sh, { V, T } = sh, size = root.sh.diag, snug = Math.max(0.2, size * 0.0008), F = map(), S0 = new Float32Array(V.length / 3);
    const ring = (w, d) => {   // follows the plane around the surface, starting nearest the spot
      for (let i = 0, j = 0; i < V.length; i += 3, j++) { const s = V[i] * w[0] + V[i + 1] * w[1] + V[i + 2] * w[2] - d; S0[j] = s || 1e-9; }
      const next = new Map(), nv = S0.length; let start = null, g = 1e30;
      const mix = (a, b) => { const t = S0[a] / (S0[a] - S0[b]); return [0, 1, 2].map(k => V[a * 3 + k] + t * (V[b * 3 + k] - V[a * 3 + k])); }, key = (a, b) => a < b ? a * nv + b : b * nv + a;
      for (let i = 0; i < T.length; i += 3) { let from = null, to = null; for (let e = 0; e < 3; e++) { const a = T[i + e], b = T[i + (e + 1) % 3]; if (S0[a] > 0 && S0[b] < 0) from = [a, b]; else if (S0[a] < 0 && S0[b] > 0) to = [a, b]; } if (!from) continue;
        const a = mix(...from), b = mix(...to), k = key(...from), m = [0, 1, 2].map(x => (a[x] + b[x]) / 2 - p[x]), ab = add(b, mul(a, -1)), L = dot(ab, ab), t = L ? Math.max(0, Math.min(1, dot(add(p, mul(a, -1)), ab) / L)) : 0, h = Math.hypot(...add(add(a, mul(ab, t)), mul(p, -1)));
        next.set(k, { to: key(...to), a, b }); if (h < g) { g = h; start = k; } }
      if (start === null) return null;
      let len = 0, vis = 0, k = start, n = 0; do { const s = next.get(k); if (!s) return null; const v = add(s.b, mul(s.a, -1)), L = Math.hypot(...v); if (L > 1e-6) { len += L; vis += L * (1 - F.hidden(mul(add(s.a, s.b), 0.5), mul(v, 1 / L))); } k = s.to; } while (k !== start && n++ < 5000);
      return { w, d, g, len, vis, score: vis + 0.6 * len + 4 * g };
    };
    const tries = []; const go = (w, d) => { const r = ring(w, d); if (r && r.len > 1 && r.g < size * 0.05) tries.push(r); return r; };
    for (const f of F.planes) if (Math.abs(dot(f.w, p) - f.d) < size * 0.03) { go(f.w, f.d - snug); go(f.w, f.d + snug); }
    for (const w of [...FAN.slice(0, 30), ...AXES.slice(1, 3), AXES[4]]) if (Math.abs(dot(w, face)) < 0.6) go(w, dot(w, p));
    tries.sort((a, b) => a.score - b.score);
    for (const t0 of tries.slice(0, 3)) { let t = t0; if (t.g < 1e-3 * size) for (const s of [0.2, 0.1, 0.05]) { const [u, v] = frame(t.w); for (const [a, b] of [[s, 0], [-s, 0], [0, s], [0, -s]]) { const w = unit(add(t.w, add(mul(u, a), mul(v, b)))); if (Math.abs(dot(w, face)) > 0.6) continue; const r = go(w, dot(w, p)); if (r && r.score < t.score) t = r; } } }
    tries.sort((a, b) => a.score - b.score);
    let seen = 0, spare = null; for (const t of tries) { if (seen++ > 14) break; const s = one(l, t.w, t.d, p); if (s && !nick(s)) return { seam: s }; spare ||= s; }
    return { seam: spare };
  }
  // the cuts Auto cut would make, handed over as seams. A cut through several limbs becomes one seam for each
  async function autoSeams(msg, progress) {
    const seams = [];
    const auto_ = await auto(msg, progress, (n, c) => {
      const all = sever(light(n).lo, c.w, c.d, c.spot, dustOf(n.sh)); if (!all) return;
      const home = state.leaves.find(l => under(n, l)), limbs = c.spot ? [all[0]] : [...all].sort((a, b) => a.m.volume() - b.m.volume()).slice(0, -1);
      for (const p of limbs) { const s = trace(p, c.w, c.d); if (s) seams.push({ ...s, side: p.side, id: home.id }); }
      all.forEach(p => p.m.delete());
    });
    return { seams, auto: auto_ };
  }
  function one(l, w, d, p, side = 0) {   // the seam a plane makes on the limb at p
    const all = sever(l.lo, w, d, { at: p, side }, dustOf(light(l).sh)); if (!all) return null;
    const s = trace(all[0], w, d); all.forEach(q => q.m.delete()); return s && { ...s, side, id: l.id };
  }
  function slide({ id, n, d, at, side }) { const l = state.leaves.find(q => q.id === id); light(l); const w = unit(n); return { seam: one(l, w, d, add(at, mul(w, d - dot(at, w))), side) }; }
  function apply(list) {   // every picked seam in one go; each finds the piece it now lies on
    let leaves = [...state.leaves], done = 0;
    for (const { id, n, d, at, side = 0 } of list) {
      const w = unit(n), home = state.leaves.find(l => l.id === id); let best = null;
      for (const l of leaves) { if (!home || !under(l, home)) continue; const all = sever(light(l).lo, w, d, null, dustOf(l.sh)); if (!all) continue;
        let g = 1e30; for (const p of all) { const { verts: v } = meshOf(p.m); for (let i = 0; i < v.length; i += 3) if (Math.abs(v[i] * w[0] + v[i + 1] * w[1] + v[i + 2] * w[2] - d) < 0.02) g = Math.min(g, Math.hypot(v[i] - at[0], v[i + 1] - at[1], v[i + 2] - at[2])); p.m.delete(); }
        if (!best || g < best.g) best = { l, g }; }
      if (!best || best.g > root.sh.diag * 0.02) continue;
      const kids = split(best.l, w, d, { at, side }); if (!kids) continue;
      leaves.splice(leaves.indexOf(best.l), 1, ...kids); done++;
    }
    return { leaves, done };
  }
  function cutSeams({ list }) {
    const { leaves, done } = apply(list);
    if (!done) throw new Error('Those seams no longer cross the model.');
    commit({ leaves, over: state.over });
    return { cut: done, asked: list.length };
  }
  // one more seam on top of the ones in the list: the best way to split the biggest part that is left
  let trial = null;
  async function moreSeam({ list }, progress) {
    cancelled = false;
    const key = q => q.map(s => [s.id, s.d, ...s.at].join()).join('|'), k = key(list);
    if (!trial || trial.key !== k || trial.state !== state) trial = { leaves: apply(list).leaves, state, skip: new Set() };
    trial.key = k;
    for (const n of [...trial.leaves].sort((a, b) => b.man.volume() - a.man.volume())) {
      if (trial.skip.has(n)) continue;
      const { best } = await bestCut(n, f => progress(`seam ${list.length + 1}: trying planes ${Math.round(f * 100)}%`), true); if (cancelled) return { seam: null, stopped: true };
      const all = best && sever(n.lo, best.w, best.d, best.spot, dustOf(n.sh)); if (!all) { trial.skip.add(n); continue; }
      const limb = best.spot ? all[0] : [...all].sort((a, b) => a.m.volume() - b.m.volume()).at(-2), t = trace(limb, best.w, best.d), home = state.leaves.find(l => under(n, l)), side = limb.side; all.forEach(p => p.m.delete());
      if (!t) { trial.skip.add(n); continue; }
      const kids = split(n, t.n, t.d, { at: t.at, side }); if (!kids) { trial.skip.add(n); continue; }
      trial.leaves.splice(trial.leaves.indexOf(n), 1, ...kids); const seam = { ...t, side, id: home.id }; trial.key = key([...list, seam]);
      return { seam };
    }
    return { seam: null };
  }

  /* ---------- joints ---------- */
  function joints(leaves) {
    const out = [], miss = { n: 0 }; if (S.joint === 'none') return { list: out, miss: 0 };
    const wire = S.joint === 'filament', D = wire ? 1.75 : S.pinD, L = wire ? 16 : S.pinL, play = wire ? Math.max(0.1, S.play) : S.play, wall = wire ? 0.8 : 1.2;
    const chain = n => { const c = []; for (let q = n; q; q = q.parent) c.push(q); return c; };
    const holes = new Map(leaves.map(l => [l, []]));
    for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
      const a = leaves[i], b = leaves[j], ca = chain(a), cb = chain(b), top = ca.find(q => cb.includes(q)); if (!top) continue;
      const ka = ca[ca.indexOf(top) - 1], kb = cb[cb.indexOf(top) - 1]; if (ka.side === kb.side || ka.cut !== kb.cut) continue;
      const { n: w, d } = ka.cut, P = ka.side > 0 ? a : b, Q = ka.side > 0 ? b : a;   // P lies on the side the plane points to
      light(P); light(Q);
      if ([0, 1, 2].some(k => P.sh.lo[k] > Q.sh.hi[k] + 0.1 || Q.sh.lo[k] > P.sh.hi[k] + 0.1)) continue;
      const [u, v] = frame(w), m = [u[0], v[0], w[0], 0, u[1], v[1], w[1], 0, u[2], v[2], w[2], 0, 0, 0, 0, 1];
      const face = (n, z) => { const t = n.man.transform(m), s = t.slice(z); t.delete(); return s; };
      const s1 = face(P, d + 0.03), s2 = face(Q, d - 0.03), touch = s1.intersect(s2); s1.delete(); s2.delete();
      const isles = touch.isEmpty() ? [] : touch.decompose(); touch.delete();
      for (const isle of isles) {
        const area = isle.area(); if (area < 3) { isle.delete(); continue; }
        let put = [];
        for (const k of wire ? [1] : [1, 0.7, 0.5]) {
          const dia = D * k, r = dia / 2 + play, half = L / 2 * (wire ? 1 : Math.max(k, 0.6)); if (dia < 1.5) break;
          const inset = isle.offset(-(r + wall)), polys = inset.isEmpty() ? [] : inset.toPolygons(), bb = polys.length && inset.bounds(), A = polys.length ? inset.area() : 0; inset.delete();
          if (A <= 0) continue;
          const g = Math.max(0.4, Math.sqrt(A / 70)), pts = [], c = [0, 0], inside = (x, y) => { let q = false; for (const p of polys) for (let e = 0, f = p.length - 1; e < p.length; f = e++) if ((p[e][1] > y) !== (p[f][1] > y) && x < (p[f][0] - p[e][0]) * (y - p[e][1]) / (p[f][1] - p[e][1]) + p[e][0]) q = !q; return q; };
          const nx = Math.ceil((bb.max[0] - bb.min[0]) / g), ny = Math.ceil((bb.max[1] - bb.min[1]) / g);
          for (let y = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) { const p = [(bb.min[0] + bb.max[0]) / 2 + (x - nx / 2) * g, (bb.min[1] + bb.max[1]) / 2 + (y - ny / 2) * g]; if (inside(...p)) { pts.push(p); c[0] += p[0]; c[1] += p[1]; } }
          if (!pts.length) { const q = polys[0]; pts.push([q.reduce((s, p) => s + p[0], 0) / q.length, q.reduce((s, p) => s + p[1], 0) / q.length]); c[0] = pts[0][0]; c[1] = pts[0][1]; if (!inside(...pts[0])) continue; }
          c[0] /= pts.length; c[1] /= pts.length;
          const want = area < (dia * 2.4) ** 2 ? 1 : area < 5000 ? 2 : area < 14000 ? 3 : 4;
          const solid = (n, s, p, dep) => { const q = []; for (const z of [0.3, 0.6, 1]) for (let e = 0; e < 8; e++) { const t = e * Math.PI / 4, R = r + wall * 0.8; q.push(add(add(mul(u, p[0] + R * Math.cos(t)), mul(v, p[1] + R * Math.sin(t))), mul(w, d + s * (dep * z + (z === 1 ? wall : 0))))); } return n.lo.windingNumber(q).every(x => x > 0); };
          const clear = (p, dep) => { const mid = add(add(mul(u, p[0]), mul(v, p[1])), mul(w, d)), me = [-1, -0.5, 0, 0.5, 1].map(t => add(mid, mul(w, t * dep))); return [P, Q].every(n => holes.get(n).every(h => h.cut === ka.cut || me.every(x => [-1, -0.5, 0, 0.5, 1].every(t => { const y = add(h.at, mul(h.w, t * h.dep)); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) > r + h.r + 1.5; })))); };
          let tries = 0; const gap = q => Math.min(...put.map(o => Math.hypot(o.p[0] - q[0], o.p[1] - q[1])));
          let pool = [...pts];
          while (put.length < want && pool.length && tries++ < 80) {
            let bi = 0, bs = -1; pool.forEach((q, e) => { const s = want === 1 ? 1e9 - Math.hypot(q[0] - c[0], q[1] - c[1]) : put.length ? gap(q) : Math.hypot(q[0] - c[0], q[1] - c[1]); if (s > bs) { bs = s; bi = e; } });
            const p = pool.splice(bi, 1)[0]; if (put.length && bs < 2 * r + 2) break;
            const dep = [1, 0.75, 0.5].map(q => half * q).find(q => q >= 2.5 && solid(P, 1, p, q + 0.4) && solid(Q, -1, p, q + 0.4) && clear(p, q + 0.4));
            if (dep) put.push({ p, dep, r, dia });
          }
          if (put.length) break;
        }
        isle.delete();
        if (!put.length) miss.n++;
        for (const o of put) { const at = add(add(mul(u, o.p[0]), mul(v, o.p[1])), mul(w, d)), h = { at, w, dep: o.dep + 0.4, r: o.r, cut: ka.cut }; holes.get(P).push(h); holes.get(Q).push(h); out.push({ at, w, len: Math.floor(o.dep * 20) / 10, dia: o.dia, a: P.id, b: Q.id }); }
      }
    }
    return { list: out, miss: miss.n, holes };
  }
  function pinMesh(dia, len) {   // eight-sided, so it prints lying on a flat; the ends are chamfered
    const r = dia / 2, c = Math.min(0.8, r * 0.35), pts = [], f = Math.cos(Math.PI / 8);
    for (const [x, R] of [[0, r - c], [c, r], [len - c, r], [len, r - c]]) for (let k = 0; k < 8; k++) { const a = (k + 0.5) * Math.PI / 4; pts.push([x, R * Math.cos(a), R * Math.sin(a) + r * f]); }
    const h = Manifold.hull(pts), m = meshOf(h), out = { verts: Float32Array.from(m.verts), tris: Uint32Array.from(m.tris) }; h.delete(); return out;
  }

  /* ---------- turning and packing ---------- */
  function place(n) {   // the piece's best turn, remembered until something that matters changes
    const over = state.over[n.id], key = [n.id, S.bw, S.bd, S.bh, S.overhang, over ? over.join() : ''].join('|');
    if (cache.has(key)) return cache.get(key);
    const sh = light(n).sh, down = over || null, hints = []; for (let q = n; q && q.cut; q = q.parent) hints.push(mul(q.cut.n, -q.side));
    let q;
    if (down) { q = exact(sh, quick(sh, down), 110); } else q = turnBest(sh, hints, true);
    const [u, v] = frame(q.w), f = footprint(sh, u, v), c = Math.cos(f.ang), s = Math.sin(f.ang), U = add(mul(u, c), mul(v, -s)), Vv = add(mul(u, s), mul(v, c));
    const { verts } = meshOf(n.man), lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
    for (let i = 0; i < verts.length; i += 3) { const p = [verts[i], verts[i + 1], verts[i + 2]], z = [dot(p, U), dot(p, Vv), dot(p, q.w)]; for (let k = 0; k < 3; k++) { if (z[k] < lo[k]) lo[k] = z[k]; if (z[k] > hi[k]) hi[k] = z[k]; } }
    const dims = [0, 1, 2].map(k => hi[k] - lo[k]);
    const r = { down: q.down, U, V: Vv, W: q.w, lo, dims, sup: q.sup, contact: q.contact, fits: dims[2] <= S.bh + 0.05 && dims[0] <= S.bw - 2 * MARGIN + 0.05 && dims[1] <= S.bd - 2 * MARGIN + 0.05, manual: !!over };
    cache.set(key, r); return r;
  }
  function pack(items) {   // free-rectangle packing, biggest first, a new plate when nothing fits
    const W = S.bw - 2 * MARGIN + GAP, D = S.bd - 2 * MARGIN + GAP, plates = [];
    const drop = (pl, x, y, w, d) => { const next = []; for (const f of pl.free) { if (x >= f.x + f.w - 1e-6 || x + w <= f.x + 1e-6 || y >= f.y + f.d - 1e-6 || y + d <= f.y + 1e-6) { next.push(f); continue; }
      if (x > f.x) next.push({ x: f.x, y: f.y, w: x - f.x, d: f.d }); if (x + w < f.x + f.w) next.push({ x: x + w, y: f.y, w: f.x + f.w - x - w, d: f.d }); if (y > f.y) next.push({ x: f.x, y: f.y, w: f.w, d: y - f.y }); if (y + d < f.y + f.d) next.push({ x: f.x, y: y + d, w: f.w, d: f.y + f.d - y - d }); }
      pl.free = next.filter((a, i) => !next.some((b, j) => i !== j && a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.d <= b.y + b.d && (j < i || a.w * a.d < b.w * b.d))); };
    for (const it of [...items].sort((a, b) => (a.pin ? 1 : 0) - (b.pin ? 1 : 0) || b.w * b.d - a.w * a.d)) {
      if (!it.fits) { plates.push({ free: [], items: [{ ...it, x: S.bw / 2 - it.w / 2, y: S.bd / 2 - it.d / 2, turned: false }] }); continue; }
      let spot = null;
      const find = pl => { for (const f of pl.free) for (const t of [false, true]) { const w = (t ? it.d : it.w) + GAP, d = (t ? it.w : it.d) + GAP; if (w <= f.w + 0.06 && d <= f.d + 0.06) { const s = (f.y + d) * 1e4 + f.x + w; if (!spot || (spot.pl === pl && s < spot.s)) spot = { pl, x: f.x, y: f.y, w, d, t, s }; } } };
      for (const pl of plates) { if (!spot) find(pl); }
      if (!spot) { const pl = { free: [{ x: 0, y: 0, w: W, d: D }], items: [] }; plates.push(pl); find(pl); }
      drop(spot.pl, spot.x, spot.y, spot.w, spot.d); spot.pl.items.push({ ...it, x: spot.x + MARGIN, y: spot.y + MARGIN, turned: spot.t });
    }
    for (const pl of plates) { if (!pl.free.length && pl.items.length === 1 && !pl.items[0].fits) continue;   // centre what is on the plate
      let x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0; for (const i of pl.items) { const w = i.turned ? i.d : i.w, d = i.turned ? i.w : i.d; x0 = Math.min(x0, i.x); y0 = Math.min(y0, i.y); x1 = Math.max(x1, i.x + w); y1 = Math.max(y1, i.y + d); }
      const dx = (S.bw - x0 - x1) / 2, dy = (S.bd - y0 - y1) / 2; for (const i of pl.items) { i.x += dx; i.y += dy; } }
    return plates.map(p => p.items);
  }
  const matrix = (p, it) => {   // model space to bed space, column-major
    const X = it.turned ? mul(p.V, -1) : p.U, Y = it.turned ? p.U : p.V, tx = it.turned ? it.x + p.lo[1] + p.dims[1] : it.x - p.lo[0], ty = it.turned ? it.y - p.lo[0] : it.y - p.lo[1];
    return [X[0], Y[0], p.W[0], 0, X[1], Y[1], p.W[1], 0, X[2], Y[2], p.W[2], 0, tx, ty, -p.lo[2], 1];
  };

  /* ---------- everything the page needs to draw ---------- */
  function finish() {
    const leaves = state.leaves, J = joints(leaves), items = [], size = Math.max(...info.dims);
    const pieces = leaves.map((n, i) => {
      const p = place(n), hs = J.holes ? J.holes.get(n) : []; let man = n.man;
      if (hs.length) {
        const cyl = hs.map(h => { const s = n.side && h.w, up = J.list && dirInto(n, h); const [u, v] = frame(up), o = add(h.at, mul(up, -0.2)), c = Manifold.cylinder(h.dep + 0.2, h.r, h.r, 32), t = c.transform([...u, 0, ...v, 0, ...up, 0, ...o, 1]); c.delete(); return t; });
        man = Manifold.difference([n.man, ...cyl]); cyl.forEach(c => c.delete());
      }
      const { verts, tris } = meshOf(man), apart = [0, 0, 0]; if (man !== n.man) man.delete();
      const line = []; for (let q = n; q.cut; q = q.parent) line.unshift(q);
      line.forEach((q, k) => { for (let a = 0; a < 3; a++) apart[a] += q.cut.n[a] * q.side * size * 0.16 * 0.78 ** k; });
      items.push({ piece: i, w: p.dims[0], d: p.dims[1], fits: p.fits });
      return { id: n.id, label: 'P' + (i + 1), verts, tris, apart, dims: p.dims, sup: p.sup, contact: p.contact, fits: p.fits, manual: p.manual, volume: n.man.volume(), canJoin: !!n.parent, down: p.down, holes: hs.length, place: p };
    });
    // pins lie in small groups between the parts
    const kinds = new Map(); if (S.joint === 'pins') for (const j of J.list) { const k = j.dia.toFixed(2) + 'x' + j.len; (kinds.get(k) || kinds.set(k, { dia: j.dia, len: j.len, n: 0 }).get(k)).n++; }
    const pins = [...kinds.values()];
    pins.forEach((k, i) => { k.mesh = pinMesh(k.dia, k.len); for (let left = k.n; left > 0; left -= 6) { const n = Math.min(6, left); items.push({ pin: true, kind: i, n, w: k.len, d: n * k.dia + (n - 1) * 3, fits: true }); } });
    const plates = pack(items).map(list => {
      const pl = { pieces: [], pins: [] };
      for (const it of list) if (!it.pin) pl.pieces.push({ piece: it.piece, m: matrix(pieces[it.piece].place, it) });
        else { const k = pins[it.kind]; for (let q = 0; q < it.n; q++) { const off = k.dia / 2 + q * (k.dia + 3); pl.pins.push({ kind: it.kind, m: it.turned ? [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, it.x + off, it.y, 0, 1] : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, it.x, it.y + off, 0, 1] }); } }
      return pl;
    });
    plates.forEach((pl, i) => pl.pieces.forEach(p => { pieces[p.piece].plate = i; }));
    for (const p of pieces) delete p.place;
    const w = place(root), cuts = new Map(); let len = 0, vis = 0;
    for (const l of leaves) for (let q = l; q.cut; q = q.parent) { const k = cuts.get(q.cut) || cuts.set(q.cut, new Set()).get(q.cut); k.add(q); }
    for (const [c, set] of cuts) for (const side of [1, -1]) { const own = [...set].filter(q => q.side === side); if (own.length && (side > 0 || ![...set].some(q => q.side > 0))) for (const q of own) { const m = seam(light(q).sh, c.n, c.d); len += m.len; vis += m.vis; } }
    result = { hidden: len ? 1 - vis / len : null, seams: len, info, pieces, plates, pins, joints: J.list, missed: J.miss, whole: { sup: w.sup, fits: w.fits }, canUndo: past.length > 0, canRedo: future.length > 0, bed: [S.bw, S.bd, S.bh] };
    return result;
  }
  function dirInto(n, h) { for (let q = n; q && q.cut; q = q.parent) if (q.cut === h.cut) return mul(h.w, q.side); return h.w; }

  /* ---------- loading ---------- */
  function clear() { field = null; trial = null; for (const n of made) { if (n.lo && n.lo !== n.man) n.lo.delete(); n.man.delete(); } made = []; past = []; future = []; cache = new Map(); state = null; root = null; }
  let source = null;   // the solid as it came, before up axis and size
  function loadSolid(solid, meta) { if (source) source.solid.delete(); source = { solid, ...meta }; }
  function setup({ up = 'z', height = 0 }) {
    clear();
    const turned = up === 'y' ? source.solid.rotate([90, 0, 0]) : up === 'x' ? source.solid.rotate([0, -90, 0]) : source.solid.translate([0, 0, 0]);
    let b = turned.boundingBox(); const own = b.max[2] - b.min[2], k = height > 0 ? height / own : 1;
    const m = turned.scale(k); turned.delete(); b = m.boundingBox();
    const man = m.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]); m.delete();
    const all = man.decompose(); total = man.volume();
    root = node(man); light(root);
    info = { dims: [0, 1, 2].map(i => b.max[i] - b.min[i]), own, volume: total, surface: man.surfaceArea(), tris: man.numTri(), fix: source.fix, shells: source.shells, bodies: all.length };
    if (all.length > 1) { const kids = []; for (const p of all) if (p.volume() > total * 1e-6) kids.push(node(p, null)); else p.delete(); state = { leaves: kids, over: {} }; }
    else { all[0].delete(); state = { leaves: [root], over: {} }; }
  }

  /* ---------- samples ---------- */
  const SAMPLES = {
    robot() {
      const box = (x, y, z, w, d, h, r) => { const s = Manifold.sphere(r, 24), b = []; for (const i of [-1, 1]) for (const j of [-1, 1]) for (const k of [-1, 1]) b.push(s.translate([x + i * (w / 2 - r), y + j * (d / 2 - r), z + k * (h / 2 - r)])); const out = Manifold.hull(b); b.forEach(q => q.delete()); s.delete(); return out; };
      const rod = (a, b, r) => { const s = Manifold.sphere(r, 24), p = s.translate(a), q = s.translate(b), o = Manifold.hull([p, q]); s.delete(); p.delete(); q.delete(); return o; };
      const list = [box(0, 0, 105, 80, 54, 86, 10), box(0, -2, 186, 92, 62, 62, 14), rod([0, 0, 145], [0, 0, 160], 13), rod([0, 0, 212], [0, 0, 236], 3.5), Manifold.sphere(9, 32).translate([0, 0, 240])];
      for (const s of [-1, 1]) list.push(rod([s * 22, 0, 70], [s * 22, 0, 22], 12), box(s * 22, -8, 12, 38, 58, 24, 7), rod([s * 36, 0, 132], [s * 100, 0, 132], 10), Manifold.sphere(19, 40).translate([s * 112, 0, 132]), Manifold.cylinder(8, 11, 11, 40).rotate([90, 0, 0]).translate([s * 21, -29, 192]), Manifold.cylinder(10, 12, 12, 40).rotate([0, 90, 0]).translate([s * 50 - 5, 0, 186]));
      const body = Manifold.union(list), flat = Manifold.cube([400, 400, 40], true).translate([0, 0, -20]), dial = Manifold.cylinder(6, 14, 14, 48).rotate([90, 0, 0]).translate([0, -24, 112]);
      return body.subtract(flat).subtract(dial);
    },
    table() {
      const leg = (x, y) => Manifold.cylinder(150, 7, 11, 40).translate([x, y, 0]), l = [];
      for (const x of [-105, 105]) for (const y of [-60, 60]) l.push(leg(x, y));
      return Manifold.union([...l, Manifold.cube([260, 170, 16], true).translate([0, 0, 156]), Manifold.cube([210, 8, 24], true).translate([0, 60, 138]), Manifold.cube([210, 8, 24], true).translate([0, -60, 138])]);
    }
  };

  /* ---------- the one door in: every request from the page ---------- */
  async function handle(msg, progress = () => {}) {
    if (msg.settings) { S = { ...S, ...msg.settings }; result = null; }
    let extra = {};
    switch (msg.do) {
      case 'open': { progress('reading the file'); await tick(); const pos = msg.positions || await readModel(msg.name, msg.buffer); progress('checking the mesh'); await tick(); const t = toSolid(pos); loadSolid(t.solid, t); setup(msg); break; }
      case 'sample': loadSolid(SAMPLES[msg.name](), { fix: 'none', shells: 1 }); setup(msg); break;
      case 'setup': setup(msg); break;
      case 'settings': break;
      case 'cut': cut(msg); break;
      case 'auto': extra.auto = await auto(msg, progress); break;
      case 'join': join(msg.id); break;
      case 'turn': { const over = { ...state.over }; if (msg.down) over[msg.id] = unit(msg.down); else delete over[msg.id]; commit({ leaves: state.leaves, over }); break; }
      case 'undo': if (past.length) { future.push(state); state = past.pop(); } break;
      case 'redo': if (future.length) { past.push(state); state = future.pop(); } break;
      case 'reset': { const kids = made.filter(n => !n.parent && n !== root); commit({ leaves: kids.length ? kids : [root], over: {} }); break; }
      case 'seams': return natural(progress);
      case 'autoseams': return autoSeams(msg, progress);
      case 'moreseam': return moreSeam(msg, progress);
      case 'seamat': return seamAt(msg);
      case 'slide': return slide(msg);
      case 'cutseams': extra.seamed = cutSeams(msg); break;
      case 'snap': return snap(msg);
      case 'export': return { file: await exportFile(msg) };
      default: throw new Error('unknown request ' + msg.do);
    }
    progress('turning and packing the parts'); await tick();
    return { ...finish(), ...extra };
  }
  function bake(mesh, m) { const v = mesh.verts, o = new Float32Array(v.length); for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) o[i + k] = m[k] * v[i] + m[4 + k] * v[i + 1] + m[8 + k] * v[i + 2] + m[12 + k]; return { verts: o, tris: mesh.tris }; }
  // the page takes over the mesh arrays, so exports are built from a fresh pass
  const plateParts = (r, i) => [...r.plates[i].pieces.map(p => ({ name: r.pieces[p.piece].label, ...bake(r.pieces[p.piece], p.m) })), ...r.plates[i].pins.map((p, k) => ({ name: 'pin' + (k + 1), ...bake(r.pins[p.kind].mesh, p.m) }))];
  async function exportFile({ kind, plate = 0, base = 'model' }) {
    const r = result || finish(), pad = i => String(i + 1).padStart(2, '0');
    if (kind === 'plate') return { name: `${base}_plate${pad(plate)}.3mf`, data: await write3MF(plateParts(r, plate)) };
    const files = {};
    if (kind === 'plates') { if (r.plates.length === 1) return { name: `${base}_plate01.3mf`, data: await write3MF(plateParts(r, 0)) }; for (let i = 0; i < r.plates.length; i++) files[`${base}_plate${pad(i)}.3mf`] = await write3MF(plateParts(r, i)); return { name: `${base}_plates.zip`, data: await zip(files) }; }
    if (kind === 'platestl') return { name: `${base}_plate${pad(plate)}.stl`, data: writeSTL(plateParts(r, plate)) };
    r.plates.forEach(pl => pl.pieces.forEach(p => { const k = r.pieces[p.piece], m = [...p.m]; m[12] = m[13] = 0; files[`${base}_${k.label}.stl`] = writeSTL([bake(k, m)]); }));
    r.pins.forEach(p => { files[`${base}_pin_${p.dia}x${p.len}mm_print${p.n}.stl`] = writeSTL([p.mesh]); });
    return { name: `${base}_parts.zip`, data: await zip(files, true) };
  }
  return { handle, cancel() { cancelled = true; }, _: { toSolid, shape, meshOf, turnBest, get state() { return state; }, get root() { return root; }, map, seam } };
}
function distTri(p, a, b, c) {   // distance from a point to a triangle (Ericson, Real-Time Collision Detection)
  const s = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]], ab = s(b, a), ac = s(c, a), ap = s(p, a), d1 = dot(ab, ap), d2 = dot(ac, ap), far = q => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  if (d1 <= 0 && d2 <= 0) return far(a);
  const bp = s(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp); if (d3 >= 0 && d4 <= d3) return far(b);
  const vc = d1 * d4 - d3 * d2; if (vc <= 0 && d1 >= 0 && d3 <= 0) return far(add(a, mul(ab, d1 / (d1 - d3))));
  const cp = s(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp); if (d6 >= 0 && d5 <= d6) return far(c);
  const vb = d5 * d2 - d1 * d6; if (vb <= 0 && d2 >= 0 && d6 <= 0) return far(add(a, mul(ac, d2 / (d2 - d6))));
  const va = d3 * d6 - d5 * d4; if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return far(add(b, mul(s(c, b), (d4 - d3) / (d4 - d3 + d5 - d6))));
  const q = 1 / (va + vb + vc); return far(add(a, add(mul(ab, vb * q), mul(ac, vc * q))));
}
