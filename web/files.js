// Reading STL, OBJ and 3MF, and writing STL, 3MF and ZIP. No dependencies; runs in a page, a worker and Node.
const enc = new TextEncoder(), dec = new TextDecoder();

/* ---------- reading: every reader returns a flat Float32Array, 9 numbers per triangle ---------- */
export async function readModel(name, buf) {
  const ext = name.toLowerCase().split('.').pop();
  let pos;
  if (ext === 'stl') pos = readSTL(buf);
  else if (ext === 'obj') pos = readOBJ(dec.decode(buf));
  else if (ext === '3mf') pos = await read3MF(buf);
  else throw new Error('Use an .stl, .obj or .3mf file.');
  if (!pos.length) throw new Error('There is no 3D shape in that file.');
  return pos;
}
export function readSTL(buf) {
  const dv = new DataView(buf), n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0;
  if (n && buf.byteLength >= 84 + n * 50) {
    const out = new Float32Array(n * 9);
    for (let i = 0, o = 84; i < n; i++, o += 50) for (let k = 0; k < 9; k++) out[i * 9 + k] = dv.getFloat32(o + 12 + k * 4, true);
    return out;
  }
  const out = [], re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g, s = dec.decode(buf);
  for (let m; (m = re.exec(s));) out.push(+m[1], +m[2], +m[3]);
  return new Float32Array(out.slice(0, out.length - out.length % 9));
}
export function readOBJ(s) {
  const v = [], out = [];
  for (const line of s.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'v') v.push([+t[1], +t[2], +t[3]]);
    else if (t[0] === 'f') {
      const f = t.slice(1).map(q => { const i = parseInt(q); return v[i < 0 ? v.length + i : i - 1]; });
      for (let i = 2; i < f.length; i++) if (f[0] && f[i - 1] && f[i]) out.push(...f[0], ...f[i - 1], ...f[i]);
    }
  }
  return new Float32Array(out);
}
const attr = (s, k) => { const m = s.match(new RegExp('(?:^|\\s)(?:\\w+:)?' + k + '\\s*=\\s*"([^"]*)"')); return m ? m[1] : null; };
const matOf = s => { const a = s ? s.trim().split(/\s+/).map(Number) : []; return a.length === 12 && a.every(Number.isFinite) ? a : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; };
const applyT = (m, x, y, z) => [m[0] * x + m[3] * y + m[6] * z + m[9], m[1] * x + m[4] * y + m[7] * z + m[10], m[2] * x + m[5] * y + m[8] * z + m[11]];
export async function read3MF(buf) {
  const zip = await unzip(buf), models = {};
  const load = path => {
    path = path.replace(/^\//, '');
    if (models[path]) return models[path];
    const s = dec.decode(zip[path] || new Uint8Array()), objs = {};
    for (const m of s.matchAll(/<(?:\w+:)?object\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?object>/g)) {
      const verts = [], tris = [], comps = [];
      for (const q of m[2].matchAll(/<(?:\w+:)?vertex\b([^>]*)>/g)) verts.push(+attr(q[1], 'x'), +attr(q[1], 'y'), +attr(q[1], 'z'));
      for (const q of m[2].matchAll(/<(?:\w+:)?triangle\b([^>]*)>/g)) tris.push(+attr(q[1], 'v1'), +attr(q[1], 'v2'), +attr(q[1], 'v3'));
      for (const q of m[2].matchAll(/<(?:\w+:)?component\b([^>]*)>/g)) comps.push({ id: attr(q[1], 'objectid'), path: attr(q[1], 'path') || path, t: matOf(attr(q[1], 'transform')) });
      objs[attr(m[1], 'id')] = { verts, tris, comps, type: attr(m[1], 'type') };
    }
    return models[path] = { objs, s };
  };
  const root = Object.keys(zip).find(k => /^3D\/3dmodel\.model$/i.test(k)) || Object.keys(zip).find(k => /\.model$/i.test(k));
  if (!root) throw new Error('That 3MF file has no model in it.');
  const out = [], top = load(root);
  const unit = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 }[(top.s.match(/<(?:\w+:)?model\b[^>]*\bunit="(\w+)"/) || [])[1]] || 1;
  const emit = (path, id, chain, depth) => {
    const o = load(path).objs[id];
    if (!o || depth > 8 || (o.type && !/^(model|solidsupport)$/.test(o.type))) return;
    for (const i of o.tris) { let p = [o.verts[i * 3], o.verts[i * 3 + 1], o.verts[i * 3 + 2]]; for (const t of chain) p = applyT(t, ...p); out.push(p[0] * unit, p[1] * unit, p[2] * unit); }
    for (const c of o.comps) emit(c.path, c.id, [c.t, ...chain], depth + 1);
  };
  const items = [...top.s.matchAll(/<(?:\w+:)?item\b([^>]*)>/g)];
  for (const m of items) emit(attr(m[1], 'path') || root, attr(m[1], 'objectid'), [matOf(attr(m[1], 'transform'))], 0);
  return Float32Array.from(out);
}

/* ---------- writing: a part is { name, verts, tris } in mm ---------- */
export function writeSTL(parts) {
  const n = parts.reduce((s, p) => s + p.tris.length / 3, 0), buf = new ArrayBuffer(84 + n * 50), dv = new DataView(buf);
  dv.setUint32(80, n, true);
  let o = 84;
  for (const { verts: v, tris: t } of parts) for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2], wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, L = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / L, true); dv.setFloat32(o + 4, ny / L, true); dv.setFloat32(o + 8, nz / L, true); o += 12;
    for (const q of [a, b, c]) for (let k = 0; k < 3; k++, o += 4) dv.setFloat32(o, v[q + k], true);
    o += 2;
  }
  return new Uint8Array(buf);
}
export async function write3MF(parts) {
  const f = x => String(Math.round(x * 1e4) / 1e4), objs = [];
  parts.forEach(({ name, verts: v, tris: t }, i) => {
    const s = [`<object id="${i + 1}" name="${name}" type="model"><mesh><vertices>`];
    for (let k = 0; k < v.length; k += 3) s.push(`<vertex x="${f(v[k])}" y="${f(v[k + 1])}" z="${f(v[k + 2])}"/>`);
    s.push('</vertices><triangles>');
    for (let k = 0; k < t.length; k += 3) s.push(`<triangle v1="${t[k]}" v2="${t[k + 1]}" v3="${t[k + 2]}"/>`);
    s.push('</triangles></mesh></object>');
    objs.push(s.join(''));
  });
  const model = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${objs.join('')}</resources><build>${parts.map((_, i) => `<item objectid="${i + 1}"/>`).join('')}</build></model>`;
  return zip({
    '[Content_Types].xml': enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': enc.encode(model)
  }, true);
}

/* ---------- ZIP ---------- */
const CRC = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
const crc32 = b => { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
export async function zip(files, compress = false) {
  const out = [], dir = []; let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const nm = enc.encode(name), body = compress ? await pipe(data, new CompressionStream('deflate-raw')) : data;
    const h = new Uint8Array(30 + nm.length), d = new DataView(h.buffer);
    d.setUint32(0, 0x04034b50, true); d.setUint16(4, 20, true); d.setUint16(8, compress ? 8 : 0, true); d.setUint16(12, 0x21, true);
    d.setUint32(14, crc32(data), true); d.setUint32(18, body.length, true); d.setUint32(22, data.length, true); d.setUint16(26, nm.length, true); h.set(nm, 30);
    const c = new Uint8Array(46 + nm.length), e = new DataView(c.buffer);
    e.setUint32(0, 0x02014b50, true); e.setUint16(4, 20, true); c.set(h.subarray(4, 30), 6); e.setUint32(42, at, true); c.set(nm, 46);
    out.push(h, body); dir.push(c); at += h.length + body.length;
  }
  const size = dir.reduce((s, c) => s + c.length, 0), end = new Uint8Array(22), d = new DataView(end.buffer);
  d.setUint32(0, 0x06054b50, true); d.setUint16(8, dir.length, true); d.setUint16(10, dir.length, true); d.setUint32(12, size, true); d.setUint32(16, at, true);
  const all = new Uint8Array(at + size + 22); let o = 0;
  for (const b of [...out, ...dir, end]) { all.set(b, o); o += b.length; }
  return all;
}
export async function unzip(buf) {
  const b = new Uint8Array(buf), d = new DataView(buf), files = {};
  let e = b.length - 22;
  while (e >= 0 && d.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('That 3MF file is damaged.');
  let p = d.getUint32(e + 16, true);
  for (let i = d.getUint16(e + 10, true); i > 0; i--) {
    const method = d.getUint16(p + 10, true), len = d.getUint32(p + 20, true), n = d.getUint16(p + 28, true), at = d.getUint32(p + 42, true);
    const name = dec.decode(b.subarray(p + 46, p + 46 + n));
    if (/\.model$/i.test(name)) {
      const s = at + 30 + d.getUint16(at + 26, true) + d.getUint16(at + 28, true), raw = b.slice(s, s + len);
      files[name] = method ? await pipe(raw, new DecompressionStream('deflate-raw')) : raw;
    }
    p += 46 + n + d.getUint16(p + 30, true) + d.getUint16(p + 32, true);
  }
  return files;
}
