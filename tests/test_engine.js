// Checks repair, cutting, turning, joints, packing and the exported files on known solids.
// `node tests/test_engine.js`
import { readFileSync } from 'node:fs';
import { start } from '../web/start.js';
import { readModel, readSTL, unzip, zip } from '../web/files.js';

let fails = 0, count = 0;
const ok = (name, cond, msg = '') => { count++; if (!cond) { fails++; console.error(`FAIL ${name}: ${msg}`); } };
const near = (a, b, rel) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(b));
const box = (x, y, z, w, d, h, flip) => { const v = [[0,0,0],[w,0,0],[w,d,0],[0,d,0],[0,0,h],[w,0,h],[w,d,h],[0,d,h]], f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]]; return f.flatMap(t => (flip ? [...t].reverse() : t).flatMap(i => [v[i][0] + x, v[i][1] + y, v[i][2] + z])); };
const sphere = (r, n) => { const o = [], P = (i, j) => { const t = Math.PI * i / n, p = 2 * Math.PI * (j % n) / n; return i === 0 ? [0, 0, r] : i === n ? [0, 0, -r] : [r * Math.sin(t) * Math.cos(p), r * Math.sin(t) * Math.sin(p), r * Math.cos(t)]; }; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1); if (i < n - 1) o.push(...a, ...b, ...c); if (i) o.push(...a, ...c, ...d); } return o; };
const volume = ({ verts: v, tris: t }) => { let s = 0; for (let i = 0; i < t.length; i += 3) { const [a, b, c] = [t[i] * 3, t[i + 1] * 3, t[i + 2] * 3]; s += v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c]) + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]); } return s / 6; };
const soupVolume = p => volume({ verts: p, tris: Uint32Array.from({ length: p.length / 3 }, (_, i) => i) });
const e = await start(), plain = { bw: 256, bd: 256, bh: 256, overhang: 45, goal: 'balanced', max: 12, hide: 0, joint: 'none', pinD: 6, pinL: 16, play: 0.15 };
const open = (pos, settings = {}, more = {}) => e.handle({ do: 'open', positions: Float32Array.from(pos), settings: { ...plain, ...settings }, ...more });

// every part stays closed, on the bed, inside the plate, and clear of its neighbours
function check(name, r) {
  const [bw, bd, bh] = r.bed;
  for (const p of r.pieces) { const E = new Map(); for (let i = 0; i < p.tris.length; i += 3) for (let k = 0; k < 3; k++) { const a = p.tris[i + k], b = p.tris[i + (k + 1) % 3]; E.set(a + ',' + b, (E.get(a + ',' + b) || 0) + 1); } let open = 0; for (const [k, n] of E) { const [a, b] = k.split(','); if (E.get(b + ',' + a) !== n) open++; } ok(name + ' closed ' + p.label, open === 0, open + ' open edges'); }
  ok(name + ' every part placed once', r.plates.flatMap(p => p.pieces.map(q => q.piece)).sort((a, b) => a - b).join() === r.pieces.map((_, i) => i).join());
  if (r.joints.length && r.pins.length) ok(name + ' every pin placed', r.plates.reduce((s, p) => s + p.pins.length, 0) === r.joints.length, r.joints.length);
  r.plates.forEach((pl, n) => {
    const boxes = [...pl.pieces.map(q => [r.pieces[q.piece].verts, q.m, r.pieces[q.piece].fits]), ...pl.pins.map(q => [r.pins[q.kind].mesh.verts, q.m, true])].map(([v, m, fits]) => {
      const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) { const x = m[k] * v[i] + m[4 + k] * v[i + 1] + m[8 + k] * v[i + 2] + m[12 + k]; lo[k] = Math.min(lo[k], x); hi[k] = Math.max(hi[k], x); }
      ok(name + ' on the bed', Math.abs(lo[2]) < 0.01, lo[2]);
      const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]); ok(name + ' turned, not mirrored', Math.abs(det - 1) < 1e-6, det);
      if (fits) ok(name + ' inside plate ' + n, lo[0] > 3.9 && lo[1] > 3.9 && hi[0] < bw - 3.9 && hi[1] < bd - 3.9 && hi[2] <= bh + 0.1, [lo, hi].join(' | '));
      return [lo, hi];
    });
    for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) { const [p, q] = [boxes[a], boxes[b]]; ok(name + ' no overlap', p[1][0] <= q[0][0] + 0.01 || q[1][0] <= p[0][0] + 0.01 || p[1][1] <= q[0][1] + 0.01 || q[1][1] <= p[0][1] + 0.01, `plate ${n}: ${a} ${b}`); }
  });
}

{ // analysis: a T-shape needs support standing up and none upside down
  const T = [...box(-10, -10, 0, 20, 20, 50), ...box(-50, -10, 50 - 1e-3, 100, 20, 10)];
  const r = await open(T); check('T', r);
  ok('T joined', r.info.bodies === 1 && near(r.info.volume, 40000, 0.001), r.info.volume);
  ok('T turned so it needs none', r.pieces[0].sup < 1 && r.pieces[0].down[2] > -0.5, `${r.pieces[0].sup} ${r.pieces[0].down}`);
  const up = await e.handle({ do: 'turn', id: r.pieces[0].id, down: [0, 0, -1] });
  ok('T upright support', near(up.pieces[0].sup, 80 * 20 * 50, 0.06), up.pieces[0].sup);
  const back = await e.handle({ do: 'undo' }); ok('undo a turn', back.pieces[0].sup < 1 && back.canRedo);
}
{ // repairs: flipped shell, cavity, missing face, mixed winding, a hopeless soup
  ok('flipped', near((await open(box(0, 0, 0, 20, 30, 40, true))).info.volume, 24000, 1e-4));
  ok('cavity kept', near((await open([...box(0, 0, 0, 40, 40, 40), ...box(10, 10, 10, 20, 20, 20, true)])).info.volume, 56000, 1e-4));
  const holed = await open(box(0, 0, 0, 20, 30, 40).slice(18)); ok('hole closed', holed.info.fix === 'mended' && near(holed.info.volume, 24000, 1e-4), `${holed.info.fix} ${holed.info.volume}`); check('hole', holed);
  const mixed = box(0, 0, 0, 20, 30, 40); [mixed[0], mixed[1], mixed[2], mixed[3], mixed[4], mixed[5]] = [mixed[3], mixed[4], mixed[5], mixed[0], mixed[1], mixed[2]];
  ok('mixed winding', near((await open(mixed)).info.volume, 24000, 1e-4));
  const bad = [...box(0, 0, 0, 40, 40, 40), 0, 0, 0, 40, 0, 0, 20, 20, 60]; const soup = await open(bad); ok('stray triangle', near(soup.info.volume, 64000, 0.06), `${soup.info.fix} ${soup.info.volume}`); check('soup', soup);
  const twin = [...box(0, 0, 0, 20, 20, 20), ...box(20, 20, 0, 20, 20, 20)]; check('shared edge', await open(twin));
}
{ // manual cuts, join, undo and redo
  let r = await open(box(0, 0, 0, 100, 60, 40), { joint: 'pins' }); const V = r.info.volume;
  r = await e.handle({ do: 'cut', n: [1, 0, 0], d: 0 }); check('cut', r);
  ok('two halves', r.pieces.length === 2 && r.pieces.every(p => near(p.volume, V / 2, 1e-4)));
  ok('two pins', r.joints.length === 2 && r.missed === 0, r.joints.length);
  ok('holes on both sides', r.pieces.every(p => p.holes === 2 && near(V / 2 - volume(p), 2 * Math.PI * 3.15 ** 2 * 8.4, 0.02)), r.pieces.map(p => V / 2 - volume(p)).join());
  r = await e.handle({ do: 'cut', ids: [r.pieces[0].id], n: [0, 0, 1], d: 20 }); check('second cut', r); ok('three', r.pieces.length === 3);
  let missed = false; try { await e.handle({ do: 'cut', n: [0, 0, 1], d: 500 }); } catch (x) { missed = true; } ok('a miss is reported', missed);
  r = await e.handle({ do: 'join', id: r.pieces[0].id }); ok('join', r.pieces.length === 2);
  r = await e.handle({ do: 'undo' }); ok('undo', r.pieces.length === 3); r = await e.handle({ do: 'redo' }); ok('redo', r.pieces.length === 2);
  r = await e.handle({ do: 'reset' }); ok('reset', r.pieces.length === 1 && near(r.pieces[0].volume, V, 1e-4));
}
{ // automatic: a sphere is halved, a long bar is cut to fit, one cut can free several parts
  await open(sphere(40, 48)); let r = await e.handle({ do: 'auto' }); check('sphere', r);
  ok('sphere halved', r.pieces.length === 2 && r.pieces.every(p => p.sup < 300 && near(p.volume, r.info.volume / 2, 0.1)), r.pieces.map(p => (p.sup | 0) + ' ' + (p.volume | 0)).join());
  await open(box(0, 0, 0, 700, 30, 30), { goal: 'fit' }); r = await e.handle({ do: 'auto' }); check('bar', r);
  ok('bar fits', r.pieces.every(p => p.fits) && r.pieces.length === 3, r.pieces.length);
  r = await e.handle({ do: 'sample', name: 'table', settings: { ...plain, bw: 180, bd: 180, bh: 180, joint: 'pins' } }); const V = r.info.volume; r = await e.handle({ do: 'auto' }); check('table', r);
  ok('table fits', r.pieces.every(p => p.fits), r.pieces.map(p => p.dims.map(Math.round)).join(' | ')); ok('nothing lost', near(r.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-3));
  r = await e.handle({ do: 'sample', name: 'robot', settings: plain }); const before = r.whole.sup; r = await e.handle({ do: 'auto' }); check('robot', r);
  ok('robot support drops', before > 20000 && r.pieces.reduce((s, p) => s + p.sup, 0) < before * 0.1, before);
  r = await e.handle({ do: 'settings', settings: { max: 12, joint: 'filament' } }); ok('filament holes, no printed pins', r.joints.length > 0 && r.pins.length === 0 && r.joints.every(j => j.dia === 1.75)); check('filament', r);
}
{ // hidden cuts: one limb at a time, along the creases
  let r = await e.handle({ do: 'sample', name: 'robot', settings: { ...plain, joint: 'pins' } }); const V = r.info.volume, before = r.whole.sup;
  r = await e.handle({ do: 'cut', n: [1, 0, 0], d: 45, at: [45, 0, 142] }); check('limb', r);
  ok('only the arm comes off', r.pieces.length === 2 && Math.min(...r.pieces.map(p => p.volume)) < V * 0.08 && near(r.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-4), r.pieces.map(p => p.volume | 0).join());
  ok('the arm has a pin', r.joints.length >= 1 && r.missed === 0, r.joints.length);
  await e.handle({ do: 'reset' });
  const { plane } = await e.handle({ do: 'snap', n: [1, 0, 0], d: 47, at: [47, 0, 142] }); ok('snap finds the shoulder', plane.hidden > 0.9 && Math.abs(plane.d - 40) < 1.5, JSON.stringify(plane));
  const { seams } = await e.handle({ do: 'seams' }); ok('natural seams', seams.length >= 5 && seams.every(q => q.hidden > 0.6 && q.segs.length), seams.length);
  const id = (await e.handle({ do: 'settings' })).pieces[0].id, arm = (await e.handle({ do: 'seamat', id, p: [70, -10, 132], face: [0, -1, 0] })).seam;
  ok('a seam goes the short way round the arm', arm && near(arm.len, 2 * Math.PI * 10, 0.06) && Math.abs(arm.n[0]) > 0.97, arm && arm.len + ' ' + arm.n);
  const neck = (await e.handle({ do: 'seamat', id, p: [0, -13, 151.5], face: [0, -1, 0] })).seam; ok('a seam at the neck', neck && neck.hidden > 0.7 && Math.abs(neck.n[2]) > 0.95, neck && neck.hidden + ' ' + neck.n);
  const moved = (await e.handle({ do: 'slide', id, n: arm.n, d: arm.d + 5, at: arm.at })).seam; ok('slide', moved && near(moved.len, arm.len, 0.03));
  r = await e.handle({ do: 'cutseams', list: [arm, neck] }); check('seams', r); ok('both seams cut', r.pieces.length === 3 && r.seamed.cut === 2 && near(r.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-4), r.pieces.length);
  r = await e.handle({ do: 'undo' }); ok('one undo', r.pieces.length === 1);
  r = await e.handle({ do: 'cutseams', list: seams }); check('all seams', r); ok('all natural seams cut', r.seamed.cut >= seams.length - 1 && near(r.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-3), r.seamed.cut + ' of ' + seams.length); await e.handle({ do: 'undo' });
  r = await e.handle({ do: 'auto', settings: { hide: 60 } }); check('hidden', r);
  ok('robot comes apart at its joints', r.hidden > 0.9 && r.pieces.length >= 4 && r.pieces.reduce((s, p) => s + p.sup, 0) < before * 0.35, `${r.hidden} ${r.pieces.length}`); ok('hidden cuts lose nothing', near(r.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-4));
  for (const name of ['robot', 'table']) {   // auto seams: picks without cutting, and cutting them gives what auto cut gives
    await e.handle({ do: 'sample', name, settings: { ...plain, joint: 'pins', hide: 60 } });
    const a = await e.handle({ do: 'autoseams' }), still = await e.handle({ do: 'settings' }); ok(name + ' auto seams cut nothing yet', a.seams.length > 0 && still.pieces.length === 1 && !still.canUndo, a.seams.length);
    const c = await e.handle({ do: 'cutseams', list: a.seams }); check(name + ' auto seams', c); await e.handle({ do: 'undo' }); const d = await e.handle({ do: 'auto' }), v = q => q.pieces.map(p => Math.round(p.volume / 50)).sort((x, y) => x - y).join();
    ok(name + ' auto seams match auto cut', v(c) === v(d) && c.seamed.cut === a.seams.length, v(c) + ' vs ' + v(d));
  }
  { // more seams, one at a time
    let q = await e.handle({ do: 'sample', name: 'robot', settings: { ...plain, joint: 'pins', hide: 60 } }); const V = q.info.volume, { seams } = await e.handle({ do: 'autoseams' }), list = [...seams];
    for (let i = 0; i < 4; i++) { const { seam } = await e.handle({ do: 'moreseam', list }); ok('one more seam ' + i, !!seam); if (seam) list.push(seam); }
    q = await e.handle({ do: 'cutseams', list }); check('more seams', q); ok('more seams cut', q.seamed.cut === list.length && q.pieces.length >= list.length + 1 && near(q.pieces.reduce((s, p) => s + p.volume, 0), V, 1e-3), `${q.seamed.cut} of ${list.length}, ${q.pieces.length}`);
  }
  r = await e.handle({ do: 'sample', name: 'table' }); r = await e.handle({ do: 'auto' }); check('hidden table', r); ok('legs part from the top', r.hidden > 0.95 && r.pieces.every(p => p.fits), r.hidden);
  await e.handle({ do: 'sample', name: 'robot', settings: plain }); await e.handle({ do: 'auto' });
}
{ // the exported files hold the same parts
  let r = await e.handle({ do: 'settings', settings: { joint: 'pins' } }); const want = r.pieces.reduce((s, p) => s + volume(p), 0) + r.pins.reduce((s, p) => s + p.n * volume(p.mesh), 0);
  let sum = 0; for (let i = 0; i < r.plates.length; i++) { const { file } = await e.handle({ do: 'export', kind: 'plate', plate: i, base: 'x' }); ok('3mf name', file.name === `x_plate0${i + 1}.3mf`); sum += soupVolume(await readModel(file.name, file.data.buffer)); }
  ok('3mf volume', near(sum, want, 1e-3), `${sum} ${want}`);
  const one = (await e.handle({ do: 'export', kind: 'platestl', plate: 0, base: 'x' })).file, zipd = (await e.handle({ do: 'export', kind: 'parts', base: 'x' })).file, all = (await e.handle({ do: 'export', kind: 'plates', base: 'x' })).file;
  ok('stl reads back', readSTL(one.data.buffer).length > 0); ok('zips', zipd.name === 'x_parts.zip' && zipd.data[0] === 0x50 && all.data[0] === 0x50);
  // a 3MF with nested components, transforms and inches
  const xml = '<model unit="inch"><resources><object id="1"><mesh><vertices>' + [[0,0,0],[1,0,0],[0,1,0],[0,0,1]].map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}" />`).join('') + '</vertices><triangles>' + [[0,2,1],[0,1,3],[0,3,2],[1,2,3]].map(t => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('') + '</triangles></mesh></object><object id="2"><components><component objectid="1" transform="2 0 0 0 1 0 0 0 1 5 0 0"/></components></object></resources><build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 3"/></build></model>';
  const pos = await readModel('a.3mf', (await zip({ '3D/3dmodel.model': new TextEncoder().encode(xml) }, true)).buffer);
  ok('3mf components', near(soupVolume(pos), 25.4 ** 3 / 3, 1e-4) && near(Math.max(...pos.filter((_, i) => i % 3 === 0)), 7 * 25.4, 1e-5), soupVolume(pos));
  ok('ascii stl', readSTL(new TextEncoder().encode('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1e0 0\nendloop\nendfacet\nendsolid').buffer).length === 9);
}
{ // one version number everywhere
  const v = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version, web = f => readFileSync(new URL('../web/' + f, import.meta.url), 'utf8');
  for (const f of ['index.html', 'app.js', 'worker.js', 'start.js', 'engine.js']) { const found = [...web(f).matchAll(/\?v=([\d.]+)/g)].map(m => m[1]); ok('version in ' + f, found.length && found.every(x => x === v), found.join()); }
  ok('APP_VERSION', web('app.js').includes(`APP_VERSION = '${v}'`));
}
console.log(fails ? `${fails} of ${count} checks failed` : `all ${count} checks passed`);
process.exit(fails ? 1 : 0);
