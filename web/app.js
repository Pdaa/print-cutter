// The page: controls, the 3D view and the files. The geometry itself is in engine.js, run by worker.js.
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js?v=1.5.0';

const APP_VERSION = '1.5.0';   // also in package.json and every ?v= (checked by tests/test_engine.js)
const $ = id => document.getElementById(id);
$('ver').textContent = 'v' + APP_VERSION;

/* ---------- settings + URL ---------- */
const GOALS = { fit: 'fit only', balanced: 'balanced', least: 'least support' };
const GOALHINT = { fit: 'Cuts only what is too big for a 256 mm print plate.', balanced: 'Also cuts where it saves a good deal of support.', least: 'Cuts wherever it saves support, for more and smaller parts.' };
const JOINTS = { pins: 'printed pins', filament: 'filament', none: 'none' };
const JOINTHINT = { pins: 'Holes on both sides of each cut, and loose pins to print with the parts.', filament: 'Small holes for 16 mm bits of 1.75 mm filament.', none: 'Flat faces, just for glue.' };
const DEMOS = ['robot', 'table', 'face'];
const DEFAULTS = { demo: 'robot', up: 'z', overhang: 45, goal: 'balanced', max: 12, hide: 60, joint: 'pins', pinD: 6, pinL: 16, play: 0.15 };
const ENGINE = ['overhang', 'goal', 'max', 'hide', 'joint', 'pinD', 'pinL', 'play'];
const P = { ...DEFAULTS };
{
  const q = new URLSearchParams(location.hash.slice(1)), lists = { demo: DEMOS, up: ['x', 'y', 'z'], goal: Object.keys(GOALS), joint: Object.keys(JOINTS) };
  for (const k of Object.keys(DEFAULTS)) if (q.has(k)) {
    if (lists[k]) { if (lists[k].includes(q.get(k))) P[k] = q.get(k); }
    else { const n = Number(q.get(k)), s = document.querySelector(`input[data-k=${k}]`); if (Number.isFinite(n)) P[k] = Math.min(+s.max, Math.max(+s.min, n)); }
  }
}
const settings = () => Object.fromEntries(ENGINE.map(k => [k, P[k]]));

/* ---------- the engine, in a worker (or on this thread where workers are blocked) ---------- */
let send, cancel, jobs = 0, nextJob = 1;
const waiting = new Map();
const engineReady = new Promise((done, failed) => {
  const here = async () => {
    try {
      const { start } = await import('./start.js?v=1.5.0'), e = await start(); let queue = Promise.resolve();
      send = (msg, progress) => { const run = queue.then(() => e.handle(msg, progress)); queue = run.catch(() => {}); return run; };
      cancel = () => e.cancel(); done();
    } catch (e) { failed(e); }
  };
  try {
    const w = new Worker(new URL('./worker.js?v=1.5.0', import.meta.url), { type: 'module' }); let up = false;
    w.onerror = () => { if (!up) { up = true; here(); } };
    w.onmessage = ({ data }) => {
      if (data.ready) { up = true; done(); return; }
      if (data.failed) { up = true; here(); return; }
      const j = waiting.get(data.id); if (!j) return;
      if (data.progress) { j.progress(data.progress); return; }
      waiting.delete(data.id); data.error ? j.no(new Error(data.error)) : j.yes(data.value);
    };
    send = (msg, progress) => new Promise((yes, no) => { const id = nextJob++; waiting.set(id, { yes, no, progress }); w.postMessage({ id, msg }); });
    cancel = () => w.postMessage({ cancel: true });
  } catch (e) { here(); }
});
let R = null;   // the latest result
let seaming = false, offered = [], chosen = [], pool = null, halt = false;   // the seam tool, further down
async function ask(msg, then) {
  jobs++; lock();
  try {
    await engineReady;
    const r = await send({ ...msg, settings: settings() }, t => { $('busyt').textContent = t; });
    if (r.file) return r.file; if (r.plane) { message = ''; warn(); return r.plane; }
    R = r; const alive = new Set(R.pieces.map(p => p.id)); for (const id of [...picked]) if (!alive.has(id)) picked.delete(id);
    message = ''; then?.(r); show();
    return r;
  } catch (e) { message = String(e && e.message || e); warn(); }
  finally { jobs--; lock(); }
}
function lock() {
  const b = jobs > 0;
  $('busy').classList.toggle('hide', !b); if (!b) $('stop').classList.add('hide');
  for (const id of ['auto', 'cut', 'snap', 'pickseams', 'autoseams', 'count', 'cutseams', 'allseams', 'noseams', 'join', 'lay', 'autoturn', 'autoone', 'dlplates', 'dlparts']) $(id).disabled = b || !R;
  $('undo').disabled = b || !R?.canUndo; $('redo').disabled = b || !R?.canRedo; if (!b) { $('cutseams').disabled = $('noseams').disabled = !chosen.length; $('allseams').disabled = !offered.length; } $('reset').disabled = b || !R || (R.pieces.length < 2 && !R.canUndo);
}
$('stop').onclick = () => { halt = true; cancel(); };

/* ---------- 3D scene ---------- */
const canvas = $('c3d'), V3 = THREE.Vector3;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene(); scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(35, 1, 1, 20000); camera.up.set(0, 0, 1);
const controls = new OrbitControls(camera, canvas); controls.enableDamping = false;
scene.add(new THREE.HemisphereLight(0xffffff, 0x001a08, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(250, -300, 400); scene.add(sun);
const rim = new THREE.DirectionalLight(0xb0ffc4, 1.2); rim.position.set(-300, 300, 200); scene.add(rim);
const beds = new THREE.Group(), body = new THREE.Group(), pinsG = new THREE.Group(), hot = new THREE.Group(); scene.add(beds, body, pinsG, hot);
const skin = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.42, metalness: 0.08, flatShading: true });
const GREENS = [0x39ff6a, 0x1b8f3c, 0x8dffab, 0x25c452, 0x5ccf80, 0x127a30].map(skin), LIT = new THREE.MeshStandardMaterial({ color: 0xeaffef, roughness: 0.35, emissive: 0x0b4a1c, flatShading: true }), PIN = skin(0xd8ffe2);
const DIM = skin(0x0f6b2a), HOT = new THREE.MeshBasicMaterial({ color: 0xf4fff7, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
const edgeM = new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.5 }), gridM = new THREE.LineBasicMaterial({ color: 0x0a3a16 }), rimM = new THREE.LineBasicMaterial({ color: 0x1a7a34 });
const planeM = new THREE.MeshBasicMaterial({ color: 0xeaffef, transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false });
const blade = new THREE.Group(), sheet = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), planeM); blade.add(sheet, new THREE.LineSegments(new THREE.EdgesGeometry(sheet.geometry), new THREE.LineBasicMaterial({ color: 0xeaffef }))); blade.visible = false; scene.add(blade);
let dirty = true; const draw = () => { dirty = true; };
controls.addEventListener('change', draw);
const empty = g => { for (const c of [...g.children]) { g.remove(c); c.traverse(o => o.geometry?.dispose()); } };
const geo = (verts, tris) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(verts, 3)); g.setIndex(new THREE.BufferAttribute(tris, 1)); return g; };
function bedLines(x, y, w, d, h) {
  const a = [], b = [x, y, 0, x + w, y, 0, x + w, y, 0, x + w, y + d, 0, x + w, y + d, 0, x, y + d, 0, x, y + d, 0, x, y, 0];
  for (let i = 20; i < w; i += 20) a.push(x + i, y, 0, x + i, y + d, 0);
  for (let i = 20; i < d; i += 20) a.push(x, y + i, 0, x + w, y + i, 0);
  if (h) for (const [p, q] of [[x, y], [x + w, y], [x + w, y + d], [x, y + d]]) a.push(p, q, 0, p, q, h);
  if (h) a.push(x, y, h, x + w, y, h, x + w, y, h, x + w, y + d, h, x + w, y + d, h, x, y + d, h, x, y + d, h, x, y, h);
  for (const [p, m] of [[a, gridM], [b, rimM]]) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); const l = new THREE.LineSegments(g, m); l.position.z = -0.2; beds.add(l); }
}

/* ---------- drawing the result ---------- */
const VIEWS = { whole: 'Assembled', apart: 'Exploded', plates: 'Print plates' };
let view = 'whole', tags = [], drawn = null; const picked = new Set();
const slot = i => { const n = R.plates.length, c = Math.ceil(Math.sqrt(n)); return [(i % c) * (R.bed[0] + 40), -Math.floor(i / c) * (R.bed[1] + 40)]; };
function build() {   // new meshes, only when the result changed
  empty(body); drawn = R;
  R.pieces.forEach((p, i) => {
    const g = geo(p.verts, p.tris), m = new THREE.Mesh(g, GREENS[i % GREENS.length]);
    if (p.tris.length < 90000) m.add(new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), edgeM));
    m.matrixAutoUpdate = false; m.userData = { i, id: p.id }; g.computeBoundingBox(); body.add(m);
  });
}
function arrange() {
  if (!R) return;
  empty(beds); empty(pinsG); empty(hot);
  const k = view === 'apart' ? $('spread').value / 100 : 0, off = p => new V3(...p.apart).multiplyScalar(k), overs = $('over').getAttribute('aria-pressed') === 'true';
  for (const m of body.children) m.matrix.makeTranslation(...off(R.pieces[m.userData.i]));
  if (view === 'plates') R.plates.forEach((pl, n) => {
    const [x, y] = slot(n), T = new THREE.Matrix4().makeTranslation(x, y, 0); bedLines(x, y, R.bed[0], R.bed[1], 0);
    for (const q of pl.pieces) body.children[q.piece].matrix.fromArray(q.m).premultiply(T);
    for (const q of pl.pins) { const g = R.pins[q.kind], m = new THREE.Mesh(geo(g.mesh.verts, g.mesh.tris), PIN); m.matrixAutoUpdate = false; m.matrix.fromArray(q.m).premultiply(T); pinsG.add(m); }
  }); else {
    if (view === 'whole') bedLines(-R.bed[0] / 2, -R.bed[1] / 2, R.bed[0], R.bed[1], R.bed[2]);
    if (view === 'apart' && k > 0.05 && R.pins.length) for (const j of R.joints) {
      const g = R.pins.find(q => Math.abs(q.dia - j.dia) < 0.01 && q.len === j.len), a = R.pieces.find(p => p.id === j.a), b = R.pieces.find(p => p.id === j.b); if (!g || !a || !b) continue;
      const w = new V3(...j.w), u = new V3(...(Math.abs(w.z) < 0.9 ? [0, 0, 1] : [1, 0, 0])).cross(w).normalize(), v = w.clone().cross(u), m = new THREE.Mesh(geo(g.mesh.verts, g.mesh.tris), PIN);
      const at = new V3(...j.at).addScaledVector(w, -j.len / 2).addScaledVector(v, -j.dia / 2 * Math.cos(Math.PI / 8)).add(off(a).add(off(b)).multiplyScalar(0.5));
      m.matrixAutoUpdate = false; m.matrix.makeBasis(w, u, v).setPosition(at); pinsG.add(m);
    }
  }
  body.updateMatrixWorld(true);
  if (overs) {   // the faces that need support, as printed
    const lim = -Math.sin((P.overhang + 0.5) * Math.PI / 180);
    R.plates.forEach(pl => pl.pieces.forEach(q => {
      const { verts: v, tris: t } = R.pieces[q.piece], m = q.m, out = [], Z = a => m[2] * v[a] + m[6] * v[a + 1] + m[10] * v[a + 2] + m[14];
      for (let i = 0; i < t.length; i += 3) {
        const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3, ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2], wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        if (nx * m[2] + ny * m[6] + nz * m[10] < lim * Math.hypot(nx, ny, nz) && Math.max(Z(a), Z(b), Z(c)) > 0.3) out.push(v[a], v[a + 1], v[a + 2], v[b], v[b + 1], v[b + 2], v[c], v[c + 1], v[c + 2]);
      }
      if (!out.length) return;
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
      const h = new THREE.Mesh(g, HOT); h.matrixAutoUpdate = false; h.matrix.copy(body.children[q.piece].matrix); hot.add(h);
    }));
  }
  paint(); tagAll(); aim(); draw();
}
function paint() {
  const overs = seaming || $('over').getAttribute('aria-pressed') === 'true';
  for (const m of body.children) m.material = picked.has(m.userData.id) ? LIT : overs ? DIM : GREENS[m.userData.i % GREENS.length];
}
function tagAll() {   // part numbers, kept over the parts by the draw loop
  $('labels').textContent = ''; tags = [];
  const put = (text, at, on) => { const s = document.createElement('span'); s.textContent = text; if (on) s.className = 'on'; $('labels').append(s); tags.push({ s, at }); };
  if (R.pieces.length > 1 && R.pieces.length < 80 && !seaming) for (const m of body.children) put(R.pieces[m.userData.i].label, m.geometry.boundingBox.getCenter(new V3()).applyMatrix4(m.matrix), picked.has(m.userData.id));
  if (seaming) chosen.forEach((q, i) => put('S' + (i + 1), new V3(...q.at), q === active));
  if (view === 'plates' && R.plates.length > 1) R.plates.forEach((_, n) => { const [x, y] = slot(n); put('plate ' + (n + 1), new V3(x + R.bed[0] / 2, y - 12, 0)); });
}
function fitView() {
  if (!R) return;
  const box = new THREE.Box3();
  if (view === 'plates') { for (let i = 0; i < R.plates.length; i++) { const [x, y] = slot(i); box.expandByPoint(new V3(x, y, 0)); box.expandByPoint(new V3(x + R.bed[0], y + R.bed[1], 20)); } }
  else for (const m of body.children) box.union(m.geometry.boundingBox.clone().applyMatrix4(m.matrix));
  const c = box.getCenter(new V3()), r = box.getSize(new V3()).length() / 2, t = Math.tan(camera.fov * Math.PI / 360), dist = r / Math.min(t, t * camera.aspect) * (view === 'plates' ? 0.95 : 1.02) + 10;
  const dir = view === 'plates' ? new V3(0.12, -0.75, 0.9) : new V3(0.55, -0.75, 0.38);
  controls.target.copy(c); camera.position.copy(c).addScaledVector(dir.normalize(), dist);
  camera.near = dist / 200; camera.far = dist * 20; camera.updateProjectionMatrix(); controls.update(); draw();
}
new ResizeObserver(() => { const r = $('stage').getBoundingClientRect(); if (!r.width) return; renderer.setSize(r.width, r.height, false); camera.aspect = r.width / r.height; camera.updateProjectionMatrix(); draw(); }).observe($('stage'));
(function loop() {
  requestAnimationFrame(loop);
  if (!dirty) return; dirty = false;
  renderer.render(scene, camera);
  const w = canvas.clientWidth, h = canvas.clientHeight, p = new V3();
  for (const { s, at } of tags) { p.copy(at).project(camera); s.style.transform = `translate(${(p.x + 1) / 2 * w}px,${(1 - p.y) / 2 * h}px) translate(-50%,-50%)`; s.style.display = p.z < 1 ? '' : 'none'; }
})();

/* ---------- numbers ---------- */
let message = '';
const cm3 = v => v < 50 ? '0' : v < 9950 ? (v / 1000).toFixed(1) : Math.round(v / 1000).toLocaleString('en-US'), many = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function warn() {
  const w = message ? [message] : [];
  if (R) {
    const big = R.pieces.filter(p => !p.fits);
    if (big.length) w.push(`${big.length === 1 && R.pieces.length === 1 ? 'The model is' : big.map(p => p.label).join(', ') + (big.length > 1 ? ' are' : ' is')} too big for a 256 mm plate. Cut again, allow more parts, or turn it another way.`);
    if (R.auto?.capped && big.length) w.push('Auto cut stopped at the most parts allowed.');
    if (R.auto && !R.auto.cuts && !R.auto.stopped && !big.length) w.push(P.goal === 'fit' ? 'It already fits the plate, so nothing was cut.' : P.hide ? 'No cut saves enough support to be worth it. Try hiding the cuts less, or least support.' : 'No cut saves enough support to be worth it.');
    if (R.missed) w.push(`${many(R.missed, 'joint')} too small for a pin. Glue ${R.missed === 1 ? 'it' : 'them'}, or try a thinner pin.`);
    if (R.info.fix === 'mended') w.push('The mesh had gaps or flipped faces. They were mended.');
    if (R.info.fix === 'rebuilt') w.push('The mesh was too broken to mend, so it was rebuilt. The finest details are softened.');
    if (Math.max(...R.info.dims) < 8) w.push('The model is tiny. If it was made in inches or metres, set its height.');
  }
  $('warns').textContent = ''; for (const s of w) { const d = document.createElement('div'); d.className = 'warn'; d.textContent = s; $('warns').append(d); }
}
function stats() {
  const now = R.pieces.reduce((s, p) => s + p.sup, 0), i = R.info, pins = R.pins.reduce((s, p) => s + p.n, 0);
  $('mesh').textContent = `${i.dims.map(d => d.toFixed(0)).join(' × ')} mm · ${(i.volume / 1000).toFixed(0)} cm³ · ${i.tris.toLocaleString('en-US')} triangles · ${i.fix === 'none' ? 'closed mesh' : i.fix}`;
  $('stats').innerHTML = `support in one piece <b>${cm3(R.whole.sup)} cm³</b>` + (R.pieces.length > 1 || R.pieces[0].manual ? ` · now <b>${cm3(now)} cm³</b>` : '') + `<br><b>${many(R.pieces.length, 'part')}</b> on <b>${many(R.plates.length, 'plate')}</b>` + (pins ? ` · <b>${many(pins, 'pin')}</b>` : R.joints.length ? ` · <b>${R.joints.length}</b> bits of filament` : '') + (R.hidden === null ? '' : ` · cuts <b>${Math.round(R.hidden * 100)}%</b> hidden`);
  $('legend').textContent = view === 'plates' ? 'as printed' : many(R.pieces.length, 'part');
  const tb = $('parts'); tb.textContent = '';
  for (const p of R.pieces) {
    const tr = document.createElement('tr'); tr.className = picked.has(p.id) ? 'on' : ''; tr.dataset.id = p.id;
    const td = [null, p.dims.map(d => d.toFixed(0)).join(' × ') + (p.fits ? '' : ' (too big)'), p.sup < 50 ? 'none' : cm3(p.sup) + ' cm³', p.plate + 1].map(t => { const c = document.createElement('td'); if (t !== null) c.textContent = t; tr.append(c); return c; });
    const b = document.createElement('button'); b.textContent = p.label; b.setAttribute('aria-pressed', picked.has(p.id)); td[0].append(b); tb.append(tr);
  }
}
function selection() {
  const list = R.pieces.filter(p => picked.has(p.id)), one = list.length === 1 ? list[0] : null;
  $('selbar').classList.toggle('hide', !list.length); $('selname').textContent = list.map(p => p.label).join(', ') + ' selected';
  $('join').classList.toggle('hide', !one?.canJoin); $('lay').classList.toggle('hide', !one); $('autoturn').classList.toggle('hide', !one?.manual);
  $('autoone').textContent = one ? 'Auto cut this part' : 'Auto cut these parts';
  $('cuthint').textContent = R.pieces.length < 2 ? 'Set the plane with the sliders or draw a line over the model, then cut.' : list.length ? `Cuts ${list.map(p => p.label).join(', ')} only.` : 'Cuts every part it passes through. Click a part to cut only that one.';
  if (!one && laying) setLay(false);
  $('dlplates').textContent = R.plates.length > 1 ? 'Download 3MF plates' : 'Download 3MF';
}
function show() {
  const fresh = drawn !== R; if (fresh) build();
  sync(); arrange(); stats(); selection(); warn(); if (fresh && seaming) loadSeams();
  try { history.replaceState(null, '', '#' + new URLSearchParams(P)); } catch (e) {}
}
function choose(id, more) {
  const only = picked.has(id) && picked.size === 1;
  if (!more) picked.clear();
  if (id !== null) { if (more && picked.has(id)) picked.delete(id); else if (!only || more) picked.add(id); }
  paint(); tagAll(); stats(); selection(); aim(); draw();
}
$('parts').onclick = e => { const tr = e.target.closest('tr'); if (tr) choose(+tr.dataset.id, e.shiftKey); };

/* ---------- the manual cut plane ---------- */
const AXIS = { z: [0, 0, 1], x: [1, 0, 0], y: [0, 1, 0] };
let plane = { n0: new V3(0, 0, 1), axis: 'z', at: null };   // at: the spot on the limb to take off, or null to cut right through
function normal() {
  const n = plane.n0.clone(), u = new V3(...(Math.abs(n.z) < 0.9 ? [0, 0, 1] : [1, 0, 0])).cross(n).normalize(), v = n.clone().cross(u);
  return n.applyAxisAngle(u, $('tilt').value * Math.PI / 180).applyAxisAngle(v, $('swing').value * Math.PI / 180).normalize();
}
function reach(n) {   // how far the chosen parts stretch along n
  let a = 1e30, b = -1e30; const box = new THREE.Box3();
  for (const m of body.children) { if (picked.size && !picked.has(m.userData.id)) continue; box.union(m.geometry.boundingBox); const v = R.pieces[m.userData.i].verts; for (let i = 0; i < v.length; i += 3) { const d = v[i] * n.x + v[i + 1] * n.y + v[i + 2] * n.z; if (d < a) a = d; if (d > b) b = d; } }
  return { a, b, box };
}
function aim() {
  $('tilto').textContent = $('tilt').value + '°'; $('swingo').textContent = $('swing').value + '°';
  for (const b of $('axis').querySelectorAll('[data-v]')) b.setAttribute('aria-pressed', blade.visible && b.dataset.v === plane.axis);
  if (!R) return;
  const n = normal(), { a, b, box } = reach(n), d = a + (b - a) * $('pos').value / 100, c = box.getCenter(new V3()), s = box.getSize(new V3()).length() * 1.05;
  plane.n = n; plane.d = d; plane.a = a; plane.b = b;
  $('poso').textContent = (d - a).toFixed(1) + ' mm';
  blade.position.copy(c).addScaledVector(n, d - c.dot(n)); blade.quaternion.setFromUnitVectors(new V3(0, 0, 1), n); blade.scale.set(s, s, 1); draw();
}
function showPlane(on = true) { if (on) setSeaming(false); if (on && view !== 'whole') setView('whole'); blade.visible = on; aim(); }
$('axis').onclick = e => { const b = e.target.closest('[data-v]'); if (!b || !R) return; plane.n0.set(...AXIS[b.dataset.v]); plane.axis = b.dataset.v; plane.at = null; $('tilt').value = $('swing').value = 0; $('pos').value = 50; showPlane(); };
for (const id of ['pos', 'tilt', 'swing']) $(id).addEventListener('input', () => R && showPlane());
$('hideplane').onclick = () => showPlane(false);
$('cut').onclick = () => { if (!blade.visible) { showPlane(); return; } ask({ do: 'cut', ids: [...picked], n: plane.n.toArray(), d: plane.d, at: spot() }, () => { blade.visible = false; picked.clear(); setView('apart', false); }).then(fitIfNew); };
const spot = () => plane.at && $('limb').checked ? plane.at.clone().addScaledVector(plane.n, plane.d - plane.at.dot(plane.n)).toArray() : null;
function setPlane(n, d) { plane.n0.copy(n); plane.axis = null; $('tilt').value = $('swing').value = 0; const { a, b } = reach(n); if (d <= a || d >= b) return false; $('pos').value = (d - a) / (b - a) * 100; showPlane(); return true; }
$('snap').onclick = async () => { if (!blade.visible) showPlane(); $('busyt').textContent = 'looking for a hidden spot'; const p = await ask({ do: 'snap', ids: [...picked], n: plane.n.toArray(), d: plane.d, at: spot() }); if (!p?.n) return; if (p.at) plane.at = new V3(...p.at); setPlane(new V3(...p.n), p.d); $('cuthint').textContent = `This cut is ${Math.round(p.hidden * 100)}% hidden.`; };
let refit = false; const fitIfNew = () => { if (refit) { refit = false; fitView(); } };

/* ---------- picking seams on the model ---------- */
// dim lines are the seams the shape suggests; the one under the pointer lights up, and a click keeps it
let active = null, hover = null, asking = false, wanted = null, turnNo = 0;
const lines = new THREE.Group(), LINE = { offer: [0x39ff6a, 0.0016], hover: [0xf4fff7, 0.0042], chosen: [0xf4fff7, 0.0032] }; scene.add(lines);
const rod = new THREE.CylinderGeometry(1, 1, 1, 6, 1).rotateX(Math.PI / 2);
function lineOf(q, kind) {
  const [color, k] = LINE[kind], n = q.segs.length / 6, r = Math.hypot(...R.info.dims) * k, M = new THREE.Matrix4(), a = new V3(), b = new V3(), g = new THREE.Group();
  for (const [depthTest, opacity] of [[true, 1], [false, kind === 'offer' ? 0.12 : 0.3]]) {
    const m = new THREE.InstancedMesh(rod, new THREE.MeshBasicMaterial({ color, transparent: opacity < 1, opacity, depthTest }), n); m.frustumCulled = false; m.renderOrder = depthTest ? 1 : 2;
    for (let i = 0; i < n; i++) { a.fromArray(q.segs, i * 6); b.fromArray(q.segs, i * 6 + 3); const v = b.clone().sub(a), L = v.length(); M.compose(a.clone().add(b).multiplyScalar(0.5), new THREE.Quaternion().setFromUnitVectors(new V3(0, 0, 1), L ? v.divideScalar(L) : new V3(0, 0, 1)), new V3(r, r, L + r)); m.setMatrixAt(i, M); }
    g.add(m);
  }
  return g;
}
function drawSeams() {
  for (const g of [...lines.children]) { lines.remove(g); g.children.forEach(m => { m.material.dispose(); m.dispose(); }); }
  if (seaming && R) { for (const q of offered) if (!chosen.includes(q) && q !== hover) lines.add(lineOf(q, 'offer')); for (const q of chosen) lines.add(lineOf(q, q === hover ? 'hover' : 'chosen')); if (hover && !chosen.includes(hover)) lines.add(lineOf(hover, 'hover')); }
  draw();
}
function chips() {
  $('chosen').textContent = ''; chosen.forEach((q, i) => { const b = document.createElement('button'); b.textContent = `S${i + 1} · ${Math.round(q.hidden * 100)}%`; b.title = 'Share of this seam that is hidden'; b.setAttribute('aria-pressed', q === active); b.onclick = () => { active = q; seamPanel(); tagAll(); draw(); }; $('chosen').append(b); });
}
function seamPanel() {
  $('pickseams').setAttribute('aria-pressed', seaming); $('pickseams').textContent = seaming ? 'Done selecting' : 'Select seams'; $('seambox').classList.toggle('hide', !seaming);
  $('seamhint').textContent = !seaming ? 'Pick right on the model where it should come apart, or let Auto seams pick for you with the Auto cut settings.' : hover ? `${chosen.includes(hover) ? 'Click to take this seam away.' : 'Click to keep this seam.'} ${Math.round(hover.hidden * 100)}% hidden.` : 'Thin lines are natural seams. Point anywhere to see a seam, click to keep it. Drag to turn the view.';
  chips(); if (!jobs) { const k = pool ? chosen.filter(q => pool.includes(q)).length : 0; $('count').value = k; $('counto').textContent = k; }
  $('sliderow').classList.toggle('hide', !active); if (active) { $('slide').value = active.moved || 0; $('slideo').textContent = (active.moved || 0).toFixed(1) + ' mm'; }
  $('cutseams').textContent = chosen.length ? `Cut ${many(chosen.length, 'seam')}` : 'Cut seams'; if (!jobs) { $('cutseams').disabled = $('noseams').disabled = !chosen.length; $('allseams').disabled = !offered.length; }
}
function setSeaming(on, load = true) {
  if (on === seaming || (on && !R)) return;
  seaming = on; hover = active = null; chosen = []; offered = []; pool = null; turnNo++;
  if (on) { blade.visible = false; setDraw(false); setLay(false); picked.clear(); if (view !== 'whole') setView('whole'); if (load) loadSeams(); }
  $('stage').classList.toggle('aim', on); paint(); if (R) tagAll(); selection(); aim(); seamPanel(); drawSeams();
}
async function loadSeams() {
  offered = []; chosen = []; pool = null; hover = active = null; const no = ++turnNo; seamPanel(); drawSeams();
  jobs++; lock(); $('busyt').textContent = 'looking for seams';
  try { const r = await send({ do: 'seams' }, t => { $('busyt').textContent = t; }); if (no === turnNo && seaming) offered = r.seams; } catch (e) { message = e.message; warn(); }
  jobs--; lock(); seamPanel(); drawSeams();
}
function nearSeam(p, id) {   // a line already on the model, close to the pointer
  let best = null; const reachPx = camera.position.distanceTo(p) * Math.tan(camera.fov * Math.PI / 360) * 2 / canvas.clientHeight * 13, a = new V3(), b = new V3(), c = new V3(), l = new THREE.Line3();
  for (const q of new Set([...chosen, ...offered])) { if (q.id !== id) continue; for (let i = 0; i < q.segs.length; i += 6) { l.set(a.fromArray(q.segs, i), b.fromArray(q.segs, i + 3)); const g = l.closestPointToPoint(p, true, c).distanceTo(p); if (g < reachPx && (!best || g < best.g)) best = { q, g }; } }
  return best?.q || null;
}
function setHover(q) { if (q === hover) return; hover = q; seamPanel(); drawSeams(); }
function pointAt(e) { const h = rayAt(e).intersectObjects(body.children, false)[0]; return h && { p: h.point.clone(), id: h.object.userData.id, face: h.face.normal.toArray() }; }
async function seamUnder(t) {   // only the latest place matters while the pointer moves
  if (asking) { wanted = t; return; } asking = true; const no = turnNo;
  try { const { seam } = await send({ do: 'seamat', id: t.id, p: t.p.toArray(), face: t.face }, () => {}); if (no === turnNo && seaming && !wanted) { setHover(seam); if (t.keep) keep(seam); } } catch (e) {}
  asking = false; if (wanted) { const w = wanted; wanted = null; seamUnder(w); }
}
function keep(q) {
  if (!q) return;
  if (chosen.includes(q)) { chosen.splice(chosen.indexOf(q), 1); if (pool?.includes(q)) { pool.splice(pool.indexOf(q), 1); trimmed(q); } q.own = false; if (active === q) active = chosen.at(-1) || null; } else { q.own = true; chosen.push(q); active = q; }
  seamPanel(); tagAll(); drawSeams();
}
const trimmed = q => { if (!offered.includes(q) && q.hidden > 0.6) offered.push(q); };   // keep a good one in sight after it is taken away
function hoverSeam(e) { const t = pointAt(e); if (!t) { wanted = null; setHover(null); return; } const q = nearSeam(t.p, t.id); if (q) { wanted = null; setHover(q); } else seamUnder(t); }
function clickSeam(e) { const t = pointAt(e); if (!t || jobs) return; const q = nearSeam(t.p, t.id); if (q) { setHover(q); keep(q); } else seamUnder({ ...t, keep: true }); }
$('pickseams').onclick = () => setSeaming(!seaming);
// Auto seams keeps a ranked pool: first what Auto cut would cut, then the other natural seams, then ever more splits.
// The slider takes that many from the top; seams you clicked yourself always stay.
const picks = k => { const own = chosen.filter(q => q.own); chosen = [...pool.slice(0, k), ...own.filter(q => !pool.slice(0, k).includes(q))]; if (!chosen.includes(active)) active = chosen.at(-1) || null; };
const redraw = () => { seamPanel(); tagAll(); drawSeams(); };
const same = (a, b) => { if (Math.abs(a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]) < 0.9) return false; const lim = Math.hypot(...R.info.dims) * 0.03; for (let i = 0; i < b.segs.length; i += 3) if (Math.hypot(b.segs[i] - a.at[0], b.segs[i + 1] - a.at[1], b.segs[i + 2] - a.at[2]) < lim) return true; return false; };
async function seamJob(work) {
  const no = turnNo; halt = false; message = ''; jobs++; lock(); $('busyt').textContent = 'looking for seams'; $('stop').classList.remove('hide');
  try { await work(() => no === turnNo && seaming); } catch (e) { message = String(e && e.message || e); }
  jobs--; lock(); warn(); redraw();
}
const say = t => { $('busyt').textContent = t.replace(/^cut/, 'seam'); };
async function makePool(live, ids) {   // returns how many of them are worth cutting
  if (!offered.length) { const r = await send({ do: 'seams' }, say); if (!live()) return 0; offered = r.seams; }
  const r = await send({ do: 'autoseams', ids, settings: settings() }, say); if (!live() || r.auto.stopped) return 0;
  const rest = offered.filter(q => (!ids.length || ids.includes(q.id)) && !r.seams.some(s => same(q, s))).sort((a, b) => b.volume * b.hidden - a.volume * a.hidden);
  pool = [...r.seams, ...rest]; pool.ids = ids;
  if (r.auto.capped) message = 'Stopped at the most parts allowed. Raise Max parts, or use the slider for more seams.';
  return r.seams.length;
}
$('autoseams').onclick = () => {   // picks what Auto cut would cut, but leaves the cutting to you
  if (!R || jobs) return; const ids = seaming ? pool?.ids || [] : [...picked];
  if (!seaming) setSeaming(true, false); pool = null; chosen = []; active = null; redraw();
  seamJob(async live => { const k = await makePool(live, ids); if (!live() || !pool) return; picks(k); if (!k) message = P.goal === 'fit' ? 'It already fits the plate, so it needs no seams. Use the slider to add some.' : 'No seam saves enough support to be worth it. Use the slider to add some anyway.'; });
};
$('count').addEventListener('input', () => { const k = +$('count').value; $('counto').textContent = k; if (pool && !jobs) { picks(Math.min(k, pool.length)); tagAll(); drawSeams(); chips(); } });
$('count').addEventListener('change', () => {
  const k = +$('count').value; if (jobs || !R) return; if (pool && k <= pool.length) { redraw(); return; }
  seamJob(async live => {
    if (!pool) await makePool(live, []); if (!live() || !pool) return;
    while (pool.length < k && !halt) {
      picks(pool.length); redraw(); const { seam, stopped } = await send({ do: 'moreseam', list: pool.map(({ id, n, d, at, side }) => ({ id, n, d, at, side })) }, say);
      if (!live() || stopped) return; if (!seam) { message = 'There is no room for more seams.'; break; } pool.push(seam);
    }
    picks(Math.min(k, pool.length));
  });
});
$('allseams').onclick = () => { for (const q of offered) if (!chosen.includes(q)) { q.own = true; chosen.push(q); } active = chosen.at(-1) || null; seamPanel(); tagAll(); drawSeams(); };
$('noseams').onclick = () => { for (const q of chosen) q.own = false; chosen = []; active = null; seamPanel(); tagAll(); drawSeams(); };
$('cutseams').onclick = () => { const list = chosen.map(({ id, n, d, at, side }) => ({ id, n, d, at, side })); if (!list.length) return; const p = ask({ do: 'cutseams', list }, () => { setSeaming(false); picked.clear(); setView('apart', false); }); p.then(r => { fitIfNew(); if (r?.seamed && r.seamed.cut < r.seamed.asked) { message = `${r.seamed.cut} of ${r.seamed.asked} seams were cut. The others no longer crossed a part.`; warn(); } }); };
let sliding = false;
$('slide').addEventListener('input', async () => {   // moves the last seam along the limb
  const q = active; if (!q) return; q.moved = +$('slide').value; $('slideo').textContent = q.moved.toFixed(1) + ' mm'; if (sliding) return; sliding = true;
  let at; do { at = q.moved; q.d0 ??= q.d; q.at0 ??= q.at; const r = await send({ do: 'slide', side: q.side, id: q.id, n: q.n, d: q.d0 + at, at: q.at0 }, () => {}).catch(() => null); if (r?.seam) { const { d, at: a, segs, hidden } = r.seam; Object.assign(q, { d, at: a, segs, hidden }); } } while (at !== q.moved);
  sliding = false; seamPanel(); tagAll(); drawSeams();
});

/* ---------- pointer: pick a part, move the plane, draw a cut, lay on a face ---------- */
let drawing = false, laying = false, down = null;
const ray = new THREE.Raycaster(), rayAt = e => { const r = canvas.getBoundingClientRect(); ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera); return ray; };
const setDraw = on => { drawing = on; $('draw').setAttribute('aria-pressed', on); $('stage').classList.toggle('aim', on || laying); controls.enabled = !on; };
const setLay = on => { laying = on; $('lay').setAttribute('aria-pressed', on); $('stage').classList.toggle('aim', on || drawing); if (on) message = 'Click the face that should lie on the bed.'; else if (message.startsWith('Click the face')) message = ''; warn(); };
$('draw').onclick = () => { if (!R) return; setSeaming(false); if (!drawing && view !== 'whole') setView('whole'); setLay(false); setDraw(!drawing); };
$('lay').onclick = () => setLay(!laying);
const line = $('drawn').querySelector('line');
canvas.addEventListener('pointerdown', e => {
  if (e.button || !R) return;
  down = { x: e.clientX, y: e.clientY, moved: false };
  if (drawing) { const r = canvas.getBoundingClientRect(); for (const [k, v] of [['x1', e.clientX - r.left], ['y1', e.clientY - r.top], ['x2', e.clientX - r.left], ['y2', e.clientY - r.top]]) line.setAttribute(k, v); line.setAttribute('visibility', 'visible'); down.ray = rayAt(e).ray.direction.clone(); canvas.setPointerCapture(e.pointerId); return; }
  if (blade.visible && !laying) {   // grab the plane where no part is in front of it
    const at = rayAt(e).intersectObject(sheet)[0], part = ray.intersectObjects(body.children, false)[0];
    if (at && !part) { const c = at.point, q = c.clone().add(plane.n).project(camera), o = c.clone().project(camera), r = canvas.getBoundingClientRect(); down.grab = { x: (q.x - o.x) * r.width / 2, y: (o.y - q.y) * r.height / 2, d: plane.d }; controls.enabled = false; canvas.setPointerCapture(e.pointerId); }
  }
}, true);
canvas.addEventListener('pointerleave', () => { if (seaming) { wanted = null; setHover(null); } });
canvas.addEventListener('pointermove', e => {
  if (seaming && !down && !jobs && e.pointerType !== 'touch') hoverSeam(e);
  if (!down) return;
  if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) down.moved = true;
  if (drawing) { const r = canvas.getBoundingClientRect(); line.setAttribute('x2', e.clientX - r.left); line.setAttribute('y2', e.clientY - r.top); }
  else if (down.grab) { const g = down.grab, L = g.x * g.x + g.y * g.y; if (L > 1e-3) { const d = g.d + ((e.clientX - down.x) * g.x + (e.clientY - down.y) * g.y) / L; $('pos').value = Math.min(100, Math.max(0, (d - plane.a) / (plane.b - plane.a) * 100)); aim(); } }
});
addEventListener('pointercancel', () => { down = null; line.setAttribute('visibility', 'hidden'); controls.enabled = !drawing; });
addEventListener('pointerup', e => {
  const d = down; down = null; if (!d || !R) return;
  if (d.grab) { controls.enabled = true; if (d.moved) return; }
  if (drawing) {
    line.setAttribute('visibility', 'hidden'); if (!d.moved) return;
    const n = d.ray.cross(rayAt(e).ray.direction).normalize(); setDraw(false);
    if ([n.x, n.y, n.z].sort((a, b) => Math.abs(b) - Math.abs(a))[0] < 0) n.negate();
    const c = canvas.getBoundingClientRect(), mid = (a, b, o, l) => ((a + b) / 2 - o) / l * 2 - 1;   // what lies under the middle of the line
    ray.setFromCamera(new THREE.Vector2(mid(d.x, e.clientX, c.left, c.width), -mid(d.y, e.clientY, c.top, c.height)), camera);
    const hit = ray.intersectObjects(body.children.filter(m => !picked.size || picked.has(m.userData.id)), false)[0]; plane.at = hit ? hit.point.clone() : null;
    const ok = setPlane(n, camera.position.dot(n)); message = ok ? '' : 'That line misses the model.'; warn(); return;
  }
  if (d.moved || jobs) return;
  if (seaming) { clickSeam(e); return; }
  const hit = rayAt(e).intersectObjects(body.children, false)[0];
  if (laying) { if (hit && picked.has(hit.object.userData.id)) { const id = hit.object.userData.id, n = hit.face.normal.toArray(); setLay(false); ask({ do: 'turn', id, down: n }, () => setView('plates', false)).then(fitIfNew); } return; }
  if (hit) choose(hit.object.userData.id, e.shiftKey); else if (picked.size) choose(null);
});

/* ---------- controls ---------- */
function seg(id, list, now, pick) { for (const [v, label] of Object.entries(list)) { const b = document.createElement('button'); b.textContent = label; b.dataset.v = v; b.onclick = () => pick(v); $(id).append(b); } segs.push(() => { for (const b of $(id).children) b.setAttribute('aria-pressed', b.dataset.v === now()); }); }
const segs = []; let fileName = null, fileBuf = null, height = 0, timer = 0;
const later = () => { sync(); clearTimeout(timer); timer = setTimeout(() => R && ask({ do: 'settings' }), 250); };
seg('demos', Object.fromEntries(DEMOS.map(d => [d, d])), () => fileName ? '' : P.demo, d => { P.demo = d; P.up = 'z'; sample(); });
seg('up', { z: 'Z', y: 'Y', x: 'X' }, () => P.up, v => { P.up = v; height = 0; ask({ do: 'setup', up: v, height: 0 }, fresh).then(fitView); });
seg('goal', GOALS, () => P.goal, v => { P.goal = v; show_(); });
seg('joint', JOINTS, () => P.joint, v => { P.joint = v; later(); });
seg('view', VIEWS, () => view, v => { setView(v); });
const show_ = () => { sync(); try { history.replaceState(null, '', '#' + new URLSearchParams(P)); } catch (e) {} };
function setView(v, fit = true) { if (v === view) return; view = v; if (v !== 'whole') setSeaming(false); if (v !== 'whole') { blade.visible = false; setDraw(false); } if (fit) { sync(); arrange(); stats(); fitView(); } else refit = true; }
const fmt = (k, v, u) => u === 'mm2' ? v.toFixed(2) + ' mm' : u === 'mm' ? v + ' mm' : u === '°' || u === '%' ? v + u : v;
const sliders = [...document.querySelectorAll('input[data-k]')];
for (const s of sliders) s.addEventListener('input', () => { P[s.dataset.k] = +s.value; s.dataset.k === 'max' || s.dataset.k === 'hide' ? show_() : later(); });
function sync() {
  for (const s of sliders) { s.value = P[s.dataset.k]; s.nextElementSibling.textContent = fmt(s.dataset.k, P[s.dataset.k], s.dataset.u); }
  segs.forEach(f => f());
  for (const r of document.querySelectorAll('[data-show]')) r.classList.toggle('hide', !r.dataset.show.split(' ').includes(P.joint));
  $('goalhint').textContent = GOALHINT[P.goal]; $('jointhint').textContent = JOINTHINT[P.joint];
  $('spreadrow').classList.toggle('hide', view !== 'apart'); $('spreado').textContent = $('spread').value + '%';
}
$('spread').addEventListener('input', () => { sync(); arrange(); });
$('over').onclick = () => { $('over').setAttribute('aria-pressed', $('over').getAttribute('aria-pressed') !== 'true'); arrange(); };
$('height').addEventListener('change', () => { const h = +$('height').value; if (!(h >= 1 && h <= 5000)) { if (R) $('height').value = +R.info.dims[2].toFixed(1); return; } height = h; ask({ do: 'setup', up: P.up, height }, fresh).then(fitView); });
function autoCut(ids) { const p = ask({ do: 'auto', ids }, r => { if (r.auto.cuts) { picked.clear(); setView('apart', false); } }); $('stop').classList.remove('hide'); p.then(fitIfNew); }
$('auto').onclick = () => autoCut(null);
$('autoone').onclick = () => autoCut([...picked]);
$('join').onclick = () => ask({ do: 'join', id: [...picked][0] });
$('autoturn').onclick = () => ask({ do: 'turn', id: [...picked][0], down: null });
for (const k of ['undo', 'redo', 'reset']) $(k).onclick = () => ask({ do: k });
addEventListener('keydown', e => {
  if (e.key === 'Escape') { setSeaming(false); setDraw(false); setLay(false); blade.visible = false; aim(); }
  if (e.target.matches('input[type=number]')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); $('redo').click(); }
});

/* ---------- files ---------- */
function fresh(r) { setSeaming(false); picked.clear(); view = 'whole'; blade.visible = false; setDraw(false); setLay(false); $('height').value = +r.info.dims[2].toFixed(1); }
function sample() {
  fileName = null; height = 0; $('fname').textContent = 'or drop a file here';
  if (P.demo !== 'face') return ask({ do: 'sample', name: P.demo, up: P.up }, fresh).then(fitView);
  const { p, t } = HEAD_MESH, pos = new Float32Array(t.length * 3); for (let i = 0; i < t.length; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = p[t[i] * 3 + k] / 10;
  return ask({ do: 'open', positions: pos, up: P.up, height: 400 }, fresh).then(fitView);
}
async function openFile(f) {
  if (!f) return;
  const ext = f.name.toLowerCase().split('.').pop();
  if (!['stl', 'obj', '3mf'].includes(ext)) { message = 'Use an .stl, .obj or .3mf file.'; warn(); return; }
  const up = ext === 'obj' ? 'y' : 'z', r = await ask({ do: 'open', name: f.name, buffer: await f.arrayBuffer(), up }, r => { fileName = f.name; P.up = up; $('fname').textContent = f.name; fresh(r); });
  if (r) fitView();
}
$('file').onchange = e => { openFile(e.target.files[0]); e.target.value = ''; };
const drop = $('drop');
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); openFile(e.dataTransfer.files[0]); });
async function save({ name, data }) {
  const blob = new Blob([data], { type: 'application/octet-stream' });
  if (window.claude && typeof window.claude.use === 'function') {   // inside Claude, files go through its downloads capability
    try { const dl = await window.claude.use('downloads'); if (dl) { await dl.save({ filename: name, data: blob }); return; } }
    catch (e) { if (e?.code !== 'declined') { message = `Claude cannot save a .${name.split('.').pop()} file here. Use the GitHub Pages version.`; warn(); } return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); window.countDownload?.();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const base = () => (fileName || P.demo).replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '-') || 'model';
for (const [id, kind] of [['dlplates', 'plates'], ['dlparts', 'parts']]) $(id).onclick = async () => { const f = await ask({ do: 'export', kind, base: base() }); if (f?.data) save(f); };
$('link').onclick = async () => { try { await navigator.clipboard.writeText(location.href); $('link').textContent = 'Copied (settings only)'; } catch (e) { $('link').textContent = 'Copy from the address bar'; } setTimeout(() => { $('link').textContent = 'Copy link'; }, 1600); };

sync(); lock(); seamPanel(); $('selbar').classList.add('hide');
engineReady.catch(() => { message = 'The 3D engine could not start in this browser. Try a current Chrome, Edge, Firefox or Safari.'; warn(); });
sample();
window.__cut = { get R() { return R; }, get P() { return P; }, get jobs() { return jobs; }, plane, camera, body, get seams() { return { pool, offered, chosen, hover, asking }; } };
