// Westhill Drive: a driving game on Westhill's real roads, buildings and terrain.
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.min.js';

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
let seed = 1234567;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const store = {
  get(k, d) { try { const v = localStorage.getItem('whd-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('whd-' + k, JSON.stringify(v)); } catch {} },
};
const tick = () => new Promise(r => requestAnimationFrame(() => r()));

// ---------------------------------------------------------------- loading UI
function progress(f, txt) { $('load').firstElementChild.style.width = (f * 100).toFixed(0) + '%'; if (txt) $('loadtxt').textContent = txt; }

async function loadWorld() {
  const res = await fetch('world.json');
  if (!res.ok) throw new Error('map download failed (' + res.status + ')');
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    chunks.push(value); got += value.length;
    const f = total && total > got ? got / total : 1 - 1 / (1 + got / 6e5);
    progress(Math.min(0.6, f * 0.6), `Downloading Westhill… ${(got / 1e6).toFixed(1)} MB`);
  }
  const buf = new Uint8Array(got); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
  return JSON.parse(new TextDecoder().decode(buf));
}

// ---------------------------------------------------------------- world data
let W, HM, HX0, HZ0, HS, HNX, HNZ, TX0, TX1, TZ0, TZ1;
const B = { x0: 1e9, x1: -1e9, z0: 1e9, z1: -1e9 }; // map bounds (from roads)
function H(x, z) {
  let fx = clamp((x - HX0) / HS, 0, HNX - 1.0001), fz = clamp((z - HZ0) / HS, 0, HNZ - 1.0001);
  const ix = fx | 0, iz = fz | 0, u = fx - ix, v = fz - iz, i = iz * HNX + ix;
  const a = HM[i], b = HM[i + 1], c = HM[i + HNX], d = HM[i + HNX + 1];
  return u + v <= 1 ? a + (b - a) * u + (c - a) * v : d + (c - d) * (1 - u) + (b - d) * (1 - v);
}

const DRIVE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'service', 'track', 'unknown']);
const AICLS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street']);
const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);
const AISPEED = { motorway: 28, trunk: 24, primary: 21, secondary: 18, tertiary: 15, unclassified: 12, residential: 11, living_street: 7 };

// spatial grids
const CELL = 20;
class Grid {
  constructor() { this.m = new Map(); }
  key(i, j) { return i * 100003 + j; }
  add(o, x0, z0, x1, z1) {
    for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++)
      for (let j = Math.floor(z0 / CELL); j <= Math.floor(z1 / CELL); j++) {
        const k = this.key(i, j); let a = this.m.get(k); if (!a) this.m.set(k, a = []); a.push(o);
      }
  }
  near(x, z, r = 1) {
    const out = new Set(), ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) { const a = this.m.get(this.key(i, j)); if (a) for (const o of a) out.add(o); }
    return out;
  }
}
const roadGrid = new Grid(), bldGrid = new Grid(), treeGrid = new Grid();
const segs = []; // {x1,z1,x2,z2,hw,cls,name}

function segDist(px, pz, s) {
  const dx = s.x2 - s.x1, dz = s.z2 - s.z1, l2 = dx * dx + dz * dz || 1e-6;
  const t = clamp(((px - s.x1) * dx + (pz - s.z1) * dz) / l2, 0, 1);
  const qx = s.x1 + dx * t, qz = s.z1 + dz * t;
  return [Math.hypot(px - qx, pz - qz), qx, qz, t];
}
function nearestRoad(x, z, drivable = true, r = 1) {
  let best = null, bd = 1e9;
  for (const s of roadGrid.near(x, z, r)) {
    if (drivable && !DRIVE.has(s.cls)) continue;
    const [d] = segDist(x, z, s); const e = d - s.hw;
    if (e < bd) { bd = e; best = s; }
  }
  return best ? { s: best, edge: bd } : null;
}
function inPoly(x, z, p) {
  let ins = false;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const xi = p[i], zi = p[i + 1], xj = p[j], zj = p[j + 1];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) ins = !ins;
  }
  return ins;
}

// ---------------------------------------------------------------- renderer + scene
const canvas = $('gl');
const isTouch = matchMedia('(pointer: coarse)').matches;
const quality = { high: store.get('quality', isTouch ? 'balanced' : 'high') === 'high' };
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, quality.high ? 1.75 : 1.25));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
const scene = new THREE.Scene();
const FOG = new THREE.Color('#c3d1da');
scene.fog = new THREE.FogExp2(FOG, 0.000075);
const camera = new THREE.PerspectiveCamera(62, 1, 1, 50000);
function resize() { const w = innerWidth, h = innerHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); if (postReady) sizePost(); }
var postReady = false;
addEventListener('resize', resize); resize();

const hemi = new THREE.HemisphereLight('#d6e4f7', '#5a5c3c', 0.95); scene.add(hemi);
const sun = new THREE.DirectionalLight('#fff0d6', 3.1);
sun.castShadow = true; sun.shadow.mapSize.set(quality.high ? 4096 : 2048, quality.high ? 4096 : 2048);
Object.assign(sun.shadow.camera, { left: -140, right: 140, top: 140, bottom: -140, near: 10, far: 1200 });
sun.shadow.bias = -0.0003; sun.shadow.normalBias = 0.6;
scene.add(sun, sun.target);
const SUNDIR = new THREE.Vector3(-0.55, 0.5, 0.67).normalize(); // low, from the south-west: Scottish afternoon

function canvasTex(c, repeat) {
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = renderer.capabilities.getMaxAnisotropy();
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
  return t;
}
function mk(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
function noiseFill(g, w, h, n, a) { for (let i = 0; i < n; i++) { g.fillStyle = rnd() < .5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a * 1.4})`; g.fillRect(rnd() * w, rnd() * h, 1 + rnd() * 2, 1 + rnd() * 2); } }

// sky dome with soft clouds
function buildSky() {
  const c = mk(1024, 512), g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 0, 256);
  gr.addColorStop(0, '#3b74b4'); gr.addColorStop(0.55, '#7ea8d0'); gr.addColorStop(1, '#c3d1da');
  g.fillStyle = gr; g.fillRect(0, 0, 1024, 256); g.fillStyle = '#c3d1da'; g.fillRect(0, 256, 1024, 256);
  for (let i = 0; i < 300; i++) {
    const x = rnd() * 1024, y = 60 + rnd() * 185, r = 18 + rnd() * 60 * (y / 250);
    const cg = g.createRadialGradient(x, y, 0, x, y, r);
    const a = 0.10 + rnd() * 0.2;
    cg.addColorStop(0, `rgba(255,255,255,${a})`); cg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = cg; g.save(); g.translate(x, y); g.scale(2.3, 0.5); g.translate(-x, -y);
    g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); g.restore();
  }
  const m = new THREE.Mesh(new THREE.SphereGeometry(40000, 48, 24), new THREE.MeshBasicMaterial({ map: canvasTex(c), side: THREE.BackSide, fog: false, depthWrite: false }));
  m.renderOrder = -1; scene.add(m); return m;
}
const sky = buildSky();

// ---------------------------------------------------------------- building prep (shared by ground texture, meshes, collisions)
const BK = { HOUSE: 0, FLATS: 1, SHED: 2, IND: 3, RETAIL: 4, OFFICE: 5, SCHOOL: 6, CHURCH: 7, HOTEL: 8, SPORT: 9 };
const binfo = [];
const driveGrid = new Grid();
const SHOPS = { 'Tesco': 'super', 'Aldi': 'super', 'Costco': 'warehouse', 'Westhill Shopping Centre': 'mall', 'Ashdale Shopping Centre': 'mall',
  'Screwfix': 'shed', 'Wickes': 'shed', 'Toolstation': 'shed', 'GPH Builders Merchants': 'shed', 'The Paint Shed': 'shed' };
const streetKey = s => s.name || 'road' + s.rid;
function hashStr(k) { let h = 2166136261; for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function obb(p) {
  const n = p.length / 2; let best = null;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, dx = p[j * 2] - p[i * 2], dz = p[j * 2 + 1] - p[i * 2 + 1], L = Math.hypot(dx, dz); if (L < .5) continue;
    const ux = dx / L, uz = dz / L; let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
    for (let k = 0; k < n; k++) { const a = p[k * 2] * ux + p[k * 2 + 1] * uz, b = -p[k * 2] * uz + p[k * 2 + 1] * ux; a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b); }
    const area = (a1 - a0) * (b1 - b0); if (!best || area < best.area) best = { area, ux, uz, a0, a1, b0, b1 };
  }
  if (!best) return null;
  const { ux, uz, a0, a1, b0, b1 } = best, pt = (a, b) => [a * ux - b * uz, a * uz + b * ux];
  return { area: best.area, c: [pt(a0, b0), pt(a1, b0), pt(a1, b1), pt(a0, b1)] };
}
function ringArea(p) { let A = 0; const n = p.length / 2; for (let i = 0; i < n; i++) { const j = (i + 1) % n; A += p[i * 2] * p[j * 2 + 1] - p[j * 2] * p[i * 2 + 1]; } return A / 2; }
function orient(p) { if (ringArea(p) > 0) { const q = []; for (let i = p.length / 2 - 1; i >= 0; i--) q.push(p[i * 2], p[i * 2 + 1]); return q; } return p; }
function prepBuildings() {
  for (const b of W.bld) {
    const h = b[0], kind = b[1], si = b[2], roof = b[3];
    let p = orient(b.slice(4)); const m2 = Math.abs(ringArea(p));
    const o = obb(p);
    // near-rectangular homes and small sheds become clean rectangles so they can take a proper gable roof
    const rectish = o && p.length / 2 <= 7 && m2 / o.area > .86;
    if (rectish && (kind <= 2 || kind === BK.CHURCH || (kind === BK.IND && m2 < 3000))) p = orient(o.c.flat());
    const n = p.length / 2;
    let ymin = 1e9, ymax = -1e9, cx = 0, cz = 0, x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let i = 0; i < n; i++) { const x = p[i * 2], z = p[i * 2 + 1], y = H(x, z); ymin = Math.min(ymin, y); ymax = Math.max(ymax, y); cx += x / n; cz += z / n; x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    // which wall faces the street
    const road = nearestRoad(cx, cz, true, 3); let face = -1, fq = null;
    if (road) {
      const [, qx, qz] = segDist(cx, cz, road.s); fq = [qx, qz]; let bs = -2;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, dx = p[j * 2] - p[i * 2], dz = p[j * 2 + 1] - p[i * 2 + 1], L = Math.hypot(dx, dz); if (L < 2.3) continue;
        const nx = -dz / L, nz = dx / L, mx = (p[i * 2] + p[j * 2]) / 2, mz = (p[i * 2 + 1] + p[j * 2 + 1]) / 2;
        const vx = qx - mx, vz = qz - mz, vl = Math.hypot(vx, vz) || 1, s = (nx * vx + nz * vz) / vl + Math.min(L, 20) * .012;
        if (s > bs) { bs = s; face = i; }
      }
    }
    const name = si >= 0 ? W.signs[si] : null, shop = SHOPS[name] || null;
    if (shop) { // shops face their car park, not the nearest road
      let dx = 0, dz = 0;
      for (const pk of W.infra.parking) {
        const m = pk.length / 2; let px = 0, pz = 0; for (let k = 0; k < m; k++) { px += pk[k * 2] / m; pz += pk[k * 2 + 1] / m; }
        const d = Math.hypot(px - cx, pz - cz); if (d > 220 || d < 1) continue; const w = Math.abs(ringArea(pk)) / (d * d);
        dx += (px - cx) / d * w; dz += (pz - cz) / d * w;
      }
      if (Math.hypot(dx, dz) > 0) { let bs = -1e9; for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, ex = p[j * 2] - p[i * 2], ez = p[j * 2 + 1] - p[i * 2 + 1], L = Math.hypot(ex, ez); if (L < 10) continue;
        const sc = (-ez * dx + ex * dz) / (L * Math.hypot(dx, dz)) * Math.min(L, 60); if (sc > bs) { bs = sc; face = i; } } }
    }
    // skip a building drawn over a proper road (map mistakes that leave a house in the middle of the carriageway)
    if (!shop && m2 < 900 && (() => { for (const sg of roadGrid.near(cx, cz, 1)) { if (!DRIVE.has(sg.cls) || sg.cls === 'service' || sg.cls === 'track') continue;
      const n = Math.max(2, Math.ceil(Math.hypot(sg.x2 - sg.x1, sg.z2 - sg.z1) / 2)); for (let k = 0; k <= n; k++) { const qx = sg.x1 + (sg.x2 - sg.x1) * k / n, qz = sg.z1 + (sg.z2 - sg.z1) * k / n; if (qx < x0 - 8 || qx > x1 + 8 || qz < z0 - 8 || qz > z1 + 8) continue;
        if (inPoly(qx, qz, p)) return true;
        for (let i = 0, m = p.length / 2; i < m; i++) { const j = (i + 1) % m; if (segDist(qx, qz, { x1: p[i * 2], z1: p[i * 2 + 1], x2: p[j * 2], z2: p[j * 2 + 1] })[0] < sg.hw - .8) return true; } } } return false; })()) { prepBuildings.skipped = (prepBuildings.skipped || 0) + 1; continue; }
    const info = { h, kind: shop ? BK.RETAIL : kind, si, roof, p, n, m2, rect: rectish, ymin, ymax, cx, cz, x0, x1, z0, z1, face, fq, r: rnd(), shop, name,
      street: road ? streetKey(road.s) : 'none' };
    // driveway from the front of homes and garages to the street
    if ((kind === BK.HOUSE || kind === BK.SHED) && face >= 0 && fq) {
      const i = face, j = (i + 1) % n, t = kind === BK.SHED ? .5 : (info.r < .5 ? .22 : .78);
      const mx = p[i * 2] + (p[j * 2] - p[i * 2]) * t, mz = p[i * 2 + 1] + (p[j * 2 + 1] - p[i * 2 + 1]) * t;
      const L = Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]) || 1, nx = -(p[j * 2 + 1] - p[i * 2 + 1]) / L, nz = (p[j * 2] - p[i * 2]) / L;
      const rr = nearestRoad(mx + nx * 2, mz + nz * 2, true, 2);
      if (rr && Math.hypot(fq[0] - mx, fq[1] - mz) < 28) { const [, qx, qz] = segDist(mx, mz, rr.s); info.drive = [mx, mz, qx, qz, nx, nz]; driveGrid.add(info.drive, Math.min(mx, qx) - 2, Math.min(mz, qz) - 2, Math.max(mx, qx) + 2, Math.max(mz, qz) + 2); }
    }
    binfo.push(info); bldGrid.add(info, x0, z0, x1, z1);
  }
}

// ---------------------------------------------------------------- ground texture (also the map)
let GC, SX, SZ;
const AREACOL = {
  wood: '#3f5c31', heath: '#6c6152', farm: '#93a05a', resi: '#76934d', grass: '#7d9c51', park: '#6e9a49',
  moss: '#6f6a4a', school: '#7fa056', industrial: '#8c8e8a', yard: '#958a74', rough: '#678a47',
  fairway: '#7cb24f', green: '#92c65d', sand: '#d9c99c', pitch: '#5ea54b', play: '#b39d79', water: '#3f6f8e',
};
const AREAPRI = { farm: 0, yard: 1, resi: 2, rough: 3, park: 4, moss: 4, grass: 5, school: 5, industrial: 6, pitch: 7, play: 7, fairway: 8, green: 9, sand: 9, water: 10 };
const toC = (x, z) => [(x - TX0) * SX, (z - TZ0) * SZ];
function pathFlat(g, a, start, close) {
  g.beginPath();
  for (let i = start; i < a.length; i += 2) { const [px, pz] = toC(a[i], a[i + 1]); i === start ? g.moveTo(px, pz) : g.lineTo(px, pz); }
  if (close) g.closePath();
}
function buildGroundCanvas() {
  GC = mk(4096, 3072); const g = GC.getContext('2d');
  SX = GC.width / (TX1 - TX0); SZ = GC.height / (TZ1 - TZ0);
  const FIELDS = ['#7f9a4e', '#8aa457', '#94a85a', '#a7a462', '#b8ab66', '#7a9449', '#8c7a5a', '#6f8c45'];
  const step = 190, nx = Math.ceil((TX1 - TX0) / step) + 1, nz = Math.ceil((TZ1 - TZ0) / step) + 1;
  const P = []; for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) P.push([TX0 + i * step + (rnd() - .5) * 90, TZ0 + j * step + (rnd() - .5) * 90]);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const q = [P[j * (nx + 1) + i], P[j * (nx + 1) + i + 1], P[(j + 1) * (nx + 1) + i + 1], P[(j + 1) * (nx + 1) + i]];
    g.fillStyle = FIELDS[(rnd() * FIELDS.length) | 0]; g.beginPath();
    q.forEach(([x, z], k) => { const [px, pz] = toC(x, z); k ? g.lineTo(px, pz) : g.moveTo(px, pz); }); g.closePath(); g.fill();
    g.strokeStyle = 'rgba(70,72,52,.55)'; g.lineWidth = 1.2; g.stroke();
  }
  const areas = W.areas.slice().sort((a, b) => (AREAPRI[a[0]] ?? -1) - (AREAPRI[b[0]] ?? -1));
  for (const a of W.areas) if (a[0] === 'wood' || a[0] === 'heath') { g.fillStyle = AREACOL[a[0]]; pathFlat(g, a, 1, true); g.fill(); }
  // gardens around homes
  g.strokeStyle = '#78964e'; g.lineJoin = 'round'; g.lineWidth = 16 * SX;
  const ring = (b) => { g.beginPath(); for (let i = 0; i < b.n; i++) { const [px, pz] = toC(b.p[i * 2], b.p[i * 2 + 1]); i ? g.lineTo(px, pz) : g.moveTo(px, pz); } g.closePath(); };
  for (const b of binfo) if (b.kind === BK.HOUSE || b.kind === BK.FLATS) { ring(b); g.stroke(); }
  for (const a of areas) { if (a[0] === 'wood' || a[0] === 'heath') continue; g.fillStyle = AREACOL[a[0]] || '#7d9c51'; pathFlat(g, a, 1, true); g.fill(); }
  // mowing stripes on fairways, greens and pitches
  for (const a of W.areas) if (a[0] === 'fairway' || a[0] === 'green' || a[0] === 'pitch') {
    const f = polyFrame(a, 1), sw = a[0] === 'green' ? 3 : a[0] === 'pitch' ? 5.5 : 9, D = Math.max(f.L, f.W) / 2 + 6;
    g.save(); pathFlat(g, a, 1, true); g.clip(); g.fillStyle = 'rgba(255,255,255,.075)';
    for (let u = -D; u < D; u += sw * 2) { g.beginPath(); [[u, -D], [u + sw, -D], [u + sw, D], [u, D]].forEach(([uu, vv], k) => { const [px, pz] = toC(...fP(f, uu, vv)); k ? g.lineTo(px, pz) : g.moveTo(px, pz); }); g.fill(); }
    g.restore();
  }
  g.fillStyle = AREACOL.water; for (const w of W.water) { pathFlat(g, w, 0, true); g.fill(); }
  g.strokeStyle = AREACOL.water; g.lineWidth = 2.2 * SX + .8; for (const s of W.streams) { pathFlat(g, s, 0, false); g.stroke(); }
  // car parks
  g.fillStyle = '#56595b'; for (const p of W.infra.parking) { pathFlat(g, p, 0, true); g.fill(); }
  // driveways from front doors to the street
  g.strokeStyle = '#8e8b85'; g.lineCap = 'butt'; g.lineWidth = 3.2 * SX;
  for (const b of binfo) if (b.drive) { const [mx, mz, qx, qz] = b.drive; g.beginPath(); g.moveTo(...toC(mx, mz)); g.lineTo(...toC(qx, qz)); g.stroke(); }
  g.lineCap = 'round';
  const order = ['path', 'footway', 'cycleway', 'track', 'service', 'unknown', 'living_street', 'unclassified', 'residential', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway'];
  for (const cl of order) {
    const ci = W.cls.indexOf(cl); if (ci < 0) continue;
    g.strokeStyle = cl === 'track' ? '#8f8168' : /foot|path|cycle/.test(cl) ? '#b3ab9c' : MAJOR.has(cl) ? '#3a3e42' : '#4b4f53';
    g.lineWidth = Math.max(1.1, W.width[cl] * SX);
    for (const r of W.roads) if (r[0] === ci) { pathFlat(g, r, 2, false); g.stroke(); }
  }
  // buildings with a soft contact shadow (cheap ambient occlusion)
  g.save(); g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = 7; g.fillStyle = '#5b5a58';
  for (const b of binfo) { ring(b); g.fill(); }
  g.restore();
  const id = g.getImageData(0, 0, GC.width, GC.height), d = id.data;
  for (let i = 0; i < d.length; i += 4) { const n = (Math.random() - .5) * 14; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  g.putImageData(id, 0, 0);
}

// ---------------------------------------------------------------- terrain meshes
function detailTex() {
  const c = mk(256, 256), g = c.getContext('2d'); const id = g.createImageData(256, 256);
  for (let i = 0; i < id.data.length; i += 4) { const v = 170 + Math.random() * 85; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; id.data[i + 3] = 255; }
  g.putImageData(id, 0, 0);
  for (let k = 0; k < 900; k++) { g.fillStyle = `rgba(${rnd() < .5 ? '255,255,255' : '40,50,30'},.12)`; g.fillRect(rnd() * 256, rnd() * 256, 1 + rnd() * 3, 1 + rnd() * 3); }
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; return t;
}
function gridMesh(nx, nz, x0, z0, step, hAt, u0, u1, v0, v1, skip) {
  const pos = new Float32Array(nx * nz * 3), uv = new Float32Array(nx * nz * 2);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, x = x0 + i * step, z = z0 + j * step;
    pos[k * 3] = x; pos[k * 3 + 1] = hAt(i, j, x, z); pos[k * 3 + 2] = z;
    uv[k * 2] = (x - u0) / (u1 - u0); uv[k * 2 + 1] = (z - v0) / (v1 - v0);
  }
  const idx = [];
  for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
    if (skip && skip(x0 + i * step, z0 + j * step)) continue;
    const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1; idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(idx); geo.computeVertexNormals(); return geo;
}
let OUTER;
function buildTerrain() {
  const geo = gridMesh(HNX, HNZ, HX0, HZ0, HS, (i, j) => HM[j * HNX + i], TX0, TX1, TZ0, TZ1);
  const map = canvasTex(GC); map.flipY = false;
  const det = detailTex();
  const mat = new THREE.MeshLambertMaterial({ map });
  mat.onBeforeCompile = sh => {
    sh.uniforms.detail = { value: det };
    sh.fragmentShader = 'uniform sampler2D detail;\n' + sh.fragmentShader.replace('#include <map_fragment>',
      '#include <map_fragment>\n diffuseColor.rgb *= texture2D(detail, vMapUv * 900.0).r * 0.55 + 0.62;\n diffuseColor.rgb *= texture2D(detail, vMapUv * 97.0).g * 0.3 + 0.82;' +
      '\n { float gr = smoothstep(0.0, 0.08, diffuseColor.g - diffuseColor.r); float m1 = texture2D(detail, vMapUv * 1.7).r, m2 = texture2D(detail, vMapUv * 0.43).g;' +
      '\n   vec3 tint = mix(vec3(0.86, 0.95, 0.8), vec3(1.1, 1.04, 0.84), smoothstep(0.72, 0.95, m1 * 0.6 + m2 * 0.4)); diffuseColor.rgb *= mix(vec3(1.0), tint, gr); }');
  };
  snowify(mat);
  const m = new THREE.Mesh(geo, mat); m.receiveShadow = true; scene.add(m);
  // the wider Aberdeenshire landscape out to the horizon
  const o = W.outer, ox1 = o.x0 + o.step * (o.nx - 1), oz1 = o.z0 + o.step * (o.nz - 1);
  const bin = atob(o.data), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const oh = new Int16Array(u8.buffer);
  const inside = (x, z, pad) => x > TX0 + pad && x < TX1 - pad && z > TZ0 + pad && z < TZ1 - pad;
  const og = gridMesh(o.nx, o.nz, o.x0, o.z0, o.step, (i, j, x, z) => inside(x, z, -1) ? H(x, z) - 3 : oh[j * o.nx + i] / 10,
    o.x0, ox1, o.z0, oz1, (x, z) => inside(x, z, 0) && inside(x + o.step, z + o.step, 0));
  const om = new THREE.Mesh(og, snowify(new THREE.MeshLambertMaterial({ color: '#ffffff' }), .8));
  scene.add(om); OUTER = om;
  const img = new Image(); img.onload = () => { const t = new THREE.Texture(img); t.colorSpace = THREE.SRGBColorSpace; t.flipY = false; t.anisotropy = 8; t.needsUpdate = true; om.material.map = t; om.material.needsUpdate = true; };
  img.src = 'outer.jpg';
}

// ---------------------------------------------------------------- geometry builder
class GB {
  constructor() { this.p = []; this.c = []; this.u = []; this.t = []; }
  tri(a, b, c, col, ua, ub, uc, tile = 0) {
    this.p.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) { this.c.push(col.r, col.g, col.b); this.t.push(tile); }
    if (ua) this.u.push(...ua, ...ub, ...uc); else this.u.push(0, 0, 0, 0, 0, 0);
  }
  quad(a, b, c, d, col, u0, v0, u1, v1, tile) { // a b bottom (left→right), c d top (right→left)
    this.tri(a, b, c, col, [u0, v0], [u1, v0], [u1, v1], tile); this.tri(a, c, d, col, [u0, v0], [u1, v1], [u0, v1], tile);
  }
  geo(geo, m, col, tile = 1, useUV = false) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone(); g.applyMatrix4(m);
    const p = g.attributes.position.array, uv = g.attributes.uv?.array, U = (tile === -1 || useUV) && uv;
    for (let i = 0, k = 0; i < p.length; i += 3, k += 2) { this.p.push(p[i], p[i + 1], p[i + 2]); this.c.push(col.r, col.g, col.b); this.u.push(U ? uv[k] : 0.5, U ? uv[k + 1] : 0.5); this.t.push(Math.max(0, tile)); }
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.u, 2));
    g.setAttribute('tile', new THREE.Float32BufferAttribute(this.t, 1));
    g.computeVertexNormals(); g.computeBoundingSphere(); return g;
  }
}
const M4 = new THREE.Matrix4();
const mat4 = (x, y, z, ry = 0, sx = 1, sy = 1, sz = 1, rx = 0, rz = 0) => new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')), new THREE.Vector3(sx, sy, sz));
// a material that picks one tile of an N×N texture atlas per face, repeating it with fract()
const UNI = { uSnow: { value: 0 }, uGlow: { value: 0 } };
function snowify(m, amt = 1) { // dusts upward-facing surfaces white when it snows
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev && prev.call(m, sh, r); sh.uniforms.uSnow = UNI.uSnow;
    sh.fragmentShader = 'uniform float uSnow;\n' + sh.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
      { vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz); float up = dot(normal, upV);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.95, 0.98), uSnow * ${amt.toFixed(2)} * smoothstep(0.45, 0.8, up)); }`);
  };
  const k = m.customProgramCacheKey.bind(m), base = prev ? null : 'plain';
  m.customProgramCacheKey = () => (base || k.call(m)) + 'snow' + amt; return m;
}
// atlas material: tile attribute picks an N×N cell; tile >= 100 marks a lit window that glows at night (glow atlas)
function atlasMat(tex, N, extra = {}, glow = null, rough = null) {
  const m = rough ? new THREE.MeshStandardMaterial({ vertexColors: true, map: tex, roughness: 1, metalness: 0, ...extra }) : new THREE.MeshLambertMaterial({ vertexColors: true, map: tex, ...extra });
  m.onBeforeCompile = sh => {
    sh.uniforms.uGlow = UNI.uGlow; if (glow) sh.uniforms.glowMap = { value: glow }; if (rough) sh.uniforms.roughAtlas = { value: rough };
    if (rough) sh.fragmentShader = 'uniform sampler2D roughAtlas;\n' + sh.fragmentShader
      .replace('#include <roughnessmap_fragment>', 'vec4 rmS = textureGrad(roughAtlas, auv, gdx, gdy); float roughnessFactor = max(rmS.g, 0.04);')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = rmS.r;');
    sh.vertexShader = 'attribute float tile;\nvarying float vTile;\n' + sh.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nvTile = tile;');
    sh.fragmentShader = 'varying float vTile;\nuniform float uGlow;\n' + (glow ? 'uniform sampler2D glowMap;\n' : '') + sh.fragmentShader.replace('#include <map_fragment>', `
      float ti0 = floor(vTile + 0.5), lit = step(99.5, ti0), ti = mod(ti0, 100.0); vec2 cell = vec2(mod(ti, ${N}.0), floor(ti / ${N}.0));
      vec2 auv = (cell + 0.015 + fract(vMapUv) * 0.97) / ${N}.0;
      vec2 gdx = dFdx(vMapUv) * 0.97 / ${N}.0, gdy = dFdy(vMapUv) * 0.97 / ${N}.0;
      vec4 sampledDiffuseColor = textureGrad(map, auv, gdx, gdy);
      diffuseColor *= sampledDiffuseColor;`).replace('#include <emissivemap_fragment>', glow ? `totalEmissiveRadiance += textureGrad(glowMap, auv, gdx, gdy).rgb * uGlow * lit;` : '');
  };
  m.customProgramCacheKey = () => 'atlas' + N + (glow ? 'g' : '') + (rough ? 'r' : '');
  return m;
}
function roadTex(kind) { // worn asphalt: aggregate, tyre polish, cracks, patch repairs, tired paint
  const W2 = 256, H2 = 1024, c = mk(W2, H2), g = c.getContext('2d');
  const base = { major: [58, 60, 62], minor: [66, 68, 70], track: [133, 120, 97], foot: [92, 92, 90], park: [70, 72, 74] }[kind];
  g.fillStyle = `rgb(${base})`; g.fillRect(0, 0, W2, H2);
  const id = g.getImageData(0, 0, W2, H2), d = id.data;
  for (let i = 0; i < d.length; i += 4) { const n = (Math.random() - .5) * 26 + (Math.random() < .04 ? 30 : 0); d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  g.putImageData(id, 0, 0);
  for (let i = 0; i < 60; i++) { g.fillStyle = `rgba(0,0,0,${.03 + Math.random() * .05})`; g.beginPath(); g.ellipse(Math.random() * W2, Math.random() * H2, 20 + Math.random() * 60, 30 + Math.random() * 120, 0, 0, 7); g.fill(); }
  if (kind === 'major' || kind === 'minor' || kind === 'park') {
    for (const x of [.22, .78, .3, .7]) { const gr = g.createLinearGradient((x - .06) * W2, 0, (x + .06) * W2, 0); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(.5, 'rgba(10,10,12,.16)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = gr; g.fillRect(0, 0, W2, H2); }
    for (let i = 0; i < 3; i++) { const x = Math.random() * (W2 - 80), y = Math.random() * (H2 - 160); g.fillStyle = `rgba(${Math.random() < .5 ? '25,25,27,.35' : '120,120,118,.18'})`; g.fillRect(x, y, 40 + Math.random() * 90, 60 + Math.random() * 160); g.strokeStyle = 'rgba(15,15,15,.45)'; g.lineWidth = 2; g.strokeRect(x, y, 40 + Math.random() * 90, 60 + Math.random() * 160); }
    g.strokeStyle = 'rgba(12,12,12,.55)'; g.lineWidth = 1.4;
    for (let i = 0; i < 9; i++) { let x = Math.random() * W2, y = Math.random() * H2; g.beginPath(); g.moveTo(x, y); for (let k = 0; k < 12; k++) { x += (Math.random() - .5) * 26; y += Math.random() * 22; g.lineTo(x, y); } g.stroke(); }
    for (let i = 0; i < 6; i++) { g.fillStyle = 'rgba(20,18,16,.25)'; g.beginPath(); g.ellipse(W2 * (.45 + Math.random() * .1), Math.random() * H2, 8 + Math.random() * 14, 14 + Math.random() * 30, 0, 0, 7); g.fill(); }
  }
  const paint = (x, y, w, h) => { g.fillStyle = 'rgba(238,236,228,.92)'; g.fillRect(x, y, w, h); g.globalCompositeOperation = 'destination-out'; for (let i = 0; i < w * h / 6; i++) { g.fillStyle = `rgba(0,0,0,${Math.random() * .7})`; g.fillRect(x + Math.random() * w, y + Math.random() * h, 2, 2); } g.globalCompositeOperation = 'source-over'; };
  if (kind === 'track') { g.fillStyle = 'rgba(80,100,55,.6)'; g.fillRect(108, 0, 40, H2); g.fillStyle = 'rgba(0,0,0,.14)'; g.fillRect(36, 0, 44, H2); g.fillRect(176, 0, 44, H2); }
  if (kind === 'major') { paint(10, 0, 6, H2); paint(240, 0, 6, H2); paint(124, 0, 8, 400); }
  if (kind === 'minor') { g.fillStyle = 'rgba(0,0,0,.18)'; g.fillRect(0, 0, 8, H2); g.fillRect(248, 0, 8, H2); }
  if (kind === 'foot') { g.fillStyle = 'rgba(180,180,175,.45)'; g.fillRect(0, 0, 10, H2); g.fillRect(246, 0, 10, H2); }
  return canvasTex(c, true);
}
function resample(a, start, every = 4) {
  const pts = [];
  for (let i = start; i < a.length - 2; i += 2) {
    const x1 = a[i], z1 = a[i + 1], x2 = a[i + 2], z2 = a[i + 3], L = Math.hypot(x2 - x1, z2 - z1), n = Math.max(1, Math.ceil(L / every));
    for (let k = 0; k < n; k++) pts.push([x1 + (x2 - x1) * k / n, z1 + (z2 - z1) * k / n]);
  }
  pts.push([a[a.length - 2], a[a.length - 1]]); return pts;
}
function frames(pts) { // tangent + left normal at each point
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let tx = b[0] - a[0], tz = b[1] - a[1]; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l; return [tx, tz, tz, -tx];
  });
}
const roadY = (x, z, cx, cz, yoff) => Math.max(H(x, z), H(cx, cz) - .3) + yoff;
function ribbon(gb, a, start, w, yoff, vScale) {
  const pts = resample(a, start); if (pts.length < 2) return;
  const F = frames(pts), hw = w / 2, L = [], R = [], V = []; let dist = 0;
  for (let i = 0; i < pts.length; i++) {
    const [, , nx, nz] = F[i], [x, z] = pts[i];
    if (i) dist += Math.hypot(x - pts[i - 1][0], z - pts[i - 1][1]);
    const lx = x + nx * hw, lz = z + nz * hw, rx = x - nx * hw, rz = z - nz * hw;
    L.push([lx, roadY(lx, lz, x, z, yoff), lz]); R.push([rx, roadY(rx, rz, x, z, yoff), rz]); V.push(dist / vScale);
  }
  const col = { r: 1, g: 1, b: 1 };
  for (let i = 0; i < pts.length - 1; i++) {
    gb.tri(L[i], R[i], L[i + 1], col, [1, V[i]], [0, V[i]], [1, V[i + 1]]);
    gb.tri(R[i], R[i + 1], L[i + 1], col, [0, V[i]], [0, V[i + 1]], [1, V[i + 1]]);
  }
}
let lampPts = []; const roadMats = [];
const YOFF = { major: .16, minor: .13, track: .1, foot: .07 };
const walkRuns = [], frontRuns = []; // pedestrian paths and the back edge of the pavement (for garden boundaries)
function pavements(gb, r, rid, w, yoff, verge) {
  const pts = resample(r, 2, 3); if (pts.length < 2) return;
  const F = frames(pts), hw = w / 2, kw = .16, vw = verge ? 1.4 : 0, pw = 1.8, one = new THREE.Color('#ffffff'), kface = new THREE.Color('#8f8c86');
  for (const side of [1, -1]) {
    let dist = 0, run = null, frun = null;
    const end = () => { if (run && run.length > 2) walkRuns.push(run); if (frun && frun.length > 1) frontRuns.push(frun); run = frun = null; };
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], fa = F[i], fb = F[i + 1], segL = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const tot = kw + vw + pw, mid = hw + tot / 2;
      const mx = (a[0] + b[0]) / 2 + (fa[2] + fb[2]) / 2 * side * mid, mz = (a[1] + b[1]) / 2 + (fa[3] + fb[3]) / 2 * side * mid;
      dist += segL;
      let blocked = false;
      for (const s of roadGrid.near(mx, mz, 1)) { if (s.rid === rid || !DRIVE.has(s.cls)) continue; if (segDist(mx, mz, s)[0] < s.hw + tot * .5) { blocked = true; break; } }
      if (!blocked) for (const bb of bldGrid.near(mx, mz, 0)) if (inPoly(mx, mz, bb.p)) { blocked = true; break; }
      if (blocked) { end(); continue; }
      const pa = (f, p, o) => [p[0] + f[2] * side * o, p[1] + f[3] * side * o];
      const ya = roadY(...pa(fa, a, hw), a[0], a[1], yoff), yb = roadY(...pa(fb, b, hw), b[0], b[1], yoff);
      const v0 = (dist - segL) / 2, v1 = dist / 2;
      // a strip between offsets o0..o1 of one tile, top at road level + lift (or the ground, if that is higher)
      const strip = (o0, o1, tile, lift, uw) => {
        const A = pa(fa, a, o0), Bp = pa(fb, b, o0), C = pa(fb, b, o1), D = pa(fa, a, o1);
        const y = (p, base) => Math.max(base + lift, H(p[0], p[1]) + .06);
        const P = [[A[0], y(A, ya), A[1]], [Bp[0], y(Bp, yb), Bp[1]], [C[0], y(C, yb), C[1]], [D[0], y(D, ya), D[1]]];
        const u0 = 0, u1 = uw;
        const up = (a, b, c, ua, ub, uc) => { const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]); if (ny >= 0) gb.tri(a, b, c, one, ua, ub, uc, tile); else gb.tri(a, c, b, one, ua, uc, ub, tile); };
        up(P[0], P[3], P[1], [u0, v0], [u1, v0], [u0, v1]); up(P[1], P[3], P[2], [u0, v1], [u1, v0], [u1, v1]);
        return P;
      };
      const K = strip(hw, hw + kw, 0, .13, .2);
      if (verge) strip(hw + kw, hw + kw + vw, 2, .1, vw / 2);
      const P = strip(hw + kw + vw, hw + tot, 1, .12, pw / 2);
      // kerb face
      const A0 = [K[0][0], ya - .03, K[0][2]], B0 = [K[1][0], yb - .03, K[1][2]];
      if (side > 0) { gb.tri(A0, B0, K[0], kface, [0, 0], [0, 0], [0, 0], 0); gb.tri(B0, K[1], K[0], kface, [0, 0], [0, 0], [0, 0], 0); }
      else { gb.tri(A0, K[0], B0, kface, [0, 0], [0, 0], [0, 0], 0); gb.tri(B0, K[0], K[1], kface, [0, 0], [0, 0], [0, 0], 0); }
      const wm = pa(fa, a, hw + kw + vw + pw * .5), wb = pa(fb, b, hw + kw + vw + pw * .5);
      if (!run) run = [[wm[0], (P[0][1] + P[3][1]) / 2, wm[1]]];
      run.push([wb[0], (P[1][1] + P[2][1]) / 2, wb[1]]);
      const fo = hw + tot + .25, f0 = pa(fa, a, fo), f1 = pa(fb, b, fo);
      if (!frun) frun = [f0]; frun.push(f1);
    }
    end();
  }
}
function paveAtlas() { // tile 0 kerb stone, tile 1 tarmac footway, tile 2 grass verge
  const c = mk(768, 256), g = c.getContext('2d');
  g.fillStyle = '#b4b1aa'; g.fillRect(0, 0, 256, 256); noiseFill(g, 256, 256, 1500, .07);
  g.fillStyle = 'rgba(0,0,0,.25)'; for (let y = 0; y < 256; y += 64) g.fillRect(0, y, 256, 2);
  g.fillStyle = '#6b6a67'; g.fillRect(256, 0, 256, 256);
  for (let i = 0; i < 9000; i++) { const v = 60 + rnd() * 70 | 0; g.fillStyle = `rgba(${v},${v},${v - 4},.5)`; g.fillRect(256 + rnd() * 256, rnd() * 256, 1 + rnd() * 2, 1 + rnd() * 2); }
  for (let i = 0; i < 5; i++) { g.fillStyle = 'rgba(20,20,20,.18)'; g.fillRect(256 + rnd() * 220, rnd() * 240, 20 + rnd() * 40, 6 + rnd() * 30); }
  g.fillStyle = '#5f7f3c'; g.fillRect(512, 0, 256, 256);
  for (let i = 0; i < 7000; i++) { g.fillStyle = rnd() < .5 ? 'rgba(120,160,70,.5)' : 'rgba(40,60,25,.45)'; g.fillRect(512 + rnd() * 256, rnd() * 256, 1, 2 + rnd() * 3); }
  return canvasTex(c, true);
}
function atlasMat1D(tex, N, extra) { // N tiles in a row
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, map: tex, roughness: .92, envMapIntensity: .7, ...extra });
  m.onBeforeCompile = sh => {
    sh.vertexShader = 'attribute float tile;\nvarying float vTile;\n' + sh.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nvTile = tile;');
    sh.fragmentShader = 'varying float vTile;\n' + sh.fragmentShader.replace('#include <map_fragment>', `
      vec2 auv = vec2((floor(vTile + 0.5) + 0.02 + fract(vMapUv.x) * 0.96) / ${N}.0, fract(vMapUv.y));
      vec4 sampledDiffuseColor = textureGrad(map, auv, dFdx(vMapUv) * vec2(0.96 / ${N}.0, 1.0), dFdy(vMapUv) * vec2(0.96 / ${N}.0, 1.0));
      diffuseColor *= sampledDiffuseColor;`);
  };
  m.customProgramCacheKey = () => 'atlas1d' + N;
  return m;
}
function triangulateDraped(gb, poly, yoff, col, uvScale, tile = 0) {
  const n = poly.length / 2, v2 = []; for (let i = 0; i < n; i++) v2.push(new THREE.Vector2(poly[i * 2], poly[i * 2 + 1]));
  let tris; try { tris = THREE.ShapeUtils.triangulateShape(v2, []); } catch { return; }
  const out = [];
  const split = (a, b, c, depth) => {
    const ab = Math.hypot(a[0] - b[0], a[1] - b[1]), bc = Math.hypot(b[0] - c[0], b[1] - c[1]), ca = Math.hypot(c[0] - a[0], c[1] - a[1]), mx = Math.max(ab, bc, ca);
    if (mx < 7 || depth > 9) { out.push([a, b, c]); return; }
    if (mx === ab) { const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; split(a, m, c, depth + 1); split(m, b, c, depth + 1); }
    else if (mx === bc) { const m = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2]; split(a, b, m, depth + 1); split(a, m, c, depth + 1); }
    else { const m = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2]; split(a, b, m, depth + 1); split(m, b, c, depth + 1); }
  };
  for (const [i, j, k] of tris) split([v2[i].x, v2[i].y], [v2[j].x, v2[j].y], [v2[k].x, v2[k].y], 0);
  for (const t of out) {
    const P = t.map(([x, z]) => [x, H(x, z) + yoff, z]), U = t.map(([x, z]) => [x / uvScale, z / uvScale]);
    const ny = (P[1][2] - P[0][2]) * (P[2][0] - P[0][0]) - (P[1][0] - P[0][0]) * (P[2][2] - P[0][2]);
    if (ny >= 0) gb.tri(P[0], P[1], P[2], col, U[0], U[1], U[2], tile); else gb.tri(P[0], P[2], P[1], col, U[0], U[2], U[1], tile);
  }
}
function stripe(gb, x1, z1, x2, z2, w, yoff, col) { // thin flat quad on the ground
  const dx = x2 - x1, dz = z2 - z1, L = Math.hypot(dx, dz) || 1, nx = -dz / L * w / 2, nz = dx / L * w / 2;
  const P = [[x1 + nx, z1 + nz], [x2 + nx, z2 + nz], [x2 - nx, z2 - nz], [x1 - nx, z1 - nz]].map(([x, z]) => [x, H(x, z) + yoff, z]);
  gb.tri(P[0], P[2], P[1], col); gb.tri(P[0], P[3], P[2], col);
}
function genBays() { // big car parks with no mapped bays get rows of them
  const have = new Grid(); for (const sp of W.infra.spaces) have.add(sp, sp[0], sp[1], sp[0], sp[1]);
  for (const pk of W.infra.parking) {
    const m2 = Math.abs(ringArea(pk)); if (m2 < 900) continue;
    let cx = 0, cz = 0; const n = pk.length / 2; for (let i = 0; i < n; i++) { cx += pk[i * 2] / n; cz += pk[i * 2 + 1] / n; }
    let mapped = 0; for (const sp of have.near(cx, cz, 2)) if (inPoly(sp[0], sp[1], pk)) mapped++; if (mapped > 3) continue;
    const o = obb(pk); if (!o) continue;
    const [c0, c1, , c3] = o.c, L1 = Math.hypot(c1[0] - c0[0], c1[1] - c0[1]), L2 = Math.hypot(c3[0] - c0[0], c3[1] - c0[1]);
    let ux = (c1[0] - c0[0]) / L1, uz = (c1[1] - c0[1]) / L1, vx = (c3[0] - c0[0]) / L2, vz = (c3[1] - c0[1]) / L2, LU = L1, LV = L2;
    if (L2 > L1) { [ux, uz, vx, vz, LU, LV] = [vx, vz, ux, uz, L2, L1]; }
    const ok = (x, z) => { if (!inPoly(x, z, pk)) return false; for (const b of bldGrid.near(x, z, 0)) if (inPoly(x, z, b.p)) return false; for (const sg of roadGrid.near(x, z, 0)) if (DRIVE.has(sg.cls) && segDist(x, z, sg)[0] < sg.hw + .2) return false; return true; };
    for (let v = 1.5; v + 5 < LV; v += 16.5) for (const off of [0, 5]) for (let u = 1.5; u + 2.5 < LU; u += 2.5) {
      const P = [[u, v + off], [u + 2.5, v + off], [u + 2.5, v + off + 5], [u, v + off + 5]].map(([a, b]) => [c0[0] + ux * a + vx * b, c0[1] + uz * a + vz * b]);
      if (P.every(([x, z]) => ok(x, z))) W.infra.spaces.push(P.flat());
    }
  }
}
function indexRoads() {
  W.roads.forEach((r, rid) => {
    const cl = W.cls[r[0]], w = W.width[cl], name = W.names[r[1]];
    for (let i = 2; i < r.length - 2; i += 2) {
      const s = { x1: r[i], z1: r[i + 1], x2: r[i + 2], z2: r[i + 3], hw: w / 2, cls: cl, name, rid };
      segs.push(s); roadGrid.add(s, Math.min(s.x1, s.x2) - s.hw, Math.min(s.z1, s.z2) - s.hw, Math.max(s.x1, s.x2) + s.hw, Math.max(s.z1, s.z2) + s.hw);
      if (DRIVE.has(cl)) { B.x0 = Math.min(B.x0, s.x1); B.x1 = Math.max(B.x1, s.x1); B.z0 = Math.min(B.z0, s.z1); B.z1 = Math.max(B.z1, s.z1); }
    }
  });
}
function buildRoads() {
  const kinds = { major: new GB(), minor: new GB(), track: new GB(), foot: new GB() }, pave = new GB();
  const lamps = [];
  W.roads.forEach((r, rid) => {
    const cl = W.cls[r[0]], w = W.width[cl];
    const kind = MAJOR.has(cl) ? 'major' : cl === 'track' ? 'track' : /foot|path|cycle/.test(cl) ? 'foot' : 'minor';
    ribbon(kinds[kind], r, 2, w, YOFF[kind], kind === 'major' ? 9 : 8);
    const town = (cl === 'residential' || cl === 'living_street' || (MAJOR.has(cl) && cl !== 'trunk')) && (() => { const m = Math.floor(r.length / 4) * 2; return bldGrid.near(r[m], r[m + 1], 2).size > 0; })();
    if (kind === 'foot' && (() => { const m = Math.floor(r.length / 4) * 2; return bldGrid.near(r[m], r[m + 1], 3).size > 0; })()) {
      const pts = resample(r, 2, 3); if (pts.length > 2) walkRuns.push(pts.map(([x, z]) => [x, H(x, z) + .07, z]));
    }
    if (town) pavements(pave, r, rid, w, YOFF[kind], cl === 'residential' ? hashStr(W.names[r[1]] || 'x' + rid) % 5 < 2 : MAJOR.has(cl) && hashStr('v' + rid) % 3 === 0);
    if (cl === 'residential' || MAJOR.has(cl) && cl !== 'trunk') {
      let acc = rnd() * 30; const off = town ? w / 2 + .45 : w / 2 + .9;
      for (let i = 2; i < r.length - 2; i += 2) {
        const dx = r[i + 2] - r[i], dz = r[i + 3] - r[i + 1], Ls = Math.hypot(dx, dz);
        while (acc < Ls) {
          const t = acc / Ls, x = r[i] + dx * t, z = r[i + 1] + dz * t, ux = dx / Ls, uz = dz / Ls;
          const side = (lamps.length % 2) ? 1 : -1, ox = uz * side * off, oz = -ux * side * off;
          lamps.push([x + ox, z + oz, Math.atan2(-ox, -oz), ox / off, oz / off]); acc += 36;
        }
        acc -= Ls;
      }
    }
  });
  const off = { major: -4, minor: -3, track: -2, foot: -1 };
  for (const k in kinds) {
    const m = new THREE.Mesh(kinds[k].build(), new THREE.MeshStandardMaterial({ map: roadTex(k), roughness: .92, metalness: 0, envMapIntensity: .7, polygonOffset: true, polygonOffsetFactor: off[k], polygonOffsetUnits: off[k] * 2 }));
    roadMats.push(m.material);
    m.receiveShadow = true; scene.add(m);
  }
  const pm = new THREE.Mesh(pave.build(), (m => (roadMats.push(m), m))(snowify(atlasMat1D(paveAtlas(), 3, { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }), .7)));
  pm.receiveShadow = true; scene.add(pm);
  // car parks with their marked bays
  const park = new GB(), lines = new GB(), white = new THREE.Color('#f2f1ec'), one = new THREE.Color('#ffffff');
  for (const p of W.infra.parking) triangulateDraped(park, p, .11, one, 8);
  for (const s of W.infra.spaces) { const n = s.length / 2; for (let i = 0; i < n; i++) { const j = (i + 1) % n; stripe(lines, s[i * 2], s[i * 2 + 1], s[j * 2], s[j * 2 + 1], .12, .15, white); } }
  // zebra crossings
  for (const [c, x, z] of W.infra.pts) if (c === 'crossing') {
    const r = nearestRoad(x, z, true, 1); if (!r || r.edge > 1) continue;
    const s = r.s, [, qx, qz] = segDist(x, z, s), dx = s.x2 - s.x1, dz = s.z2 - s.z1, L = Math.hypot(dx, dz) || 1, ux = dx / L, uz = dz / L;
    for (let o = -s.hw + .4; o < s.hw - .3; o += 1.0) { const cx = qx - uz * o, cz = qz + ux * o; stripe(lines, cx - ux * 1.3, cz - uz * 1.3, cx + ux * 1.3, cz + uz * 1.3, .5, .2, white); }
  }
  const pk = new THREE.Mesh(park.build(), new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: .92, envMapIntensity: .7, map: roadTex('park'), polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
  pk.receiveShadow = true; scene.add(pk); roadMats.push(pk.material);
  const lm2 = new THREE.Mesh(lines.build(), new THREE.MeshLambertMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 }));
  lm2.receiveShadow = true; scene.add(lm2);
  // street lamps (drop any that landed on another road, e.g. at a junction mouth)
  lamps.splice(0, lamps.length, ...lamps.filter(([x, z]) => { const r = nearestRoad(x, z, true); return !r || r.edge > .6; }));
  const gb = new GB(), grey = new THREE.Color('#6d7378'), head = new THREE.Color('#d9d6c8');
  gb.geo(new THREE.CylinderGeometry(.07, .1, 6.2, 6), mat4(0, 3.1, 0), grey);
  gb.geo(new THREE.BoxGeometry(.08, .08, 1.3), mat4(0, 6.1, .6), grey);
  gb.geo(new THREE.BoxGeometry(.3, .12, .55), mat4(0, 6.05, 1.25), head);
  const lg = gb.build(), lm = new THREE.InstancedMesh(lg, new THREE.MeshLambertMaterial({ vertexColors: true }), lamps.length);
  lamps.forEach(([x, z, ry], i) => { lm.setMatrixAt(i, mat4(x, H(x, z) + .05, z, ry)); });
  lm.castShadow = true; scene.add(lm);
  for (const [x, z] of lamps) treeGrid.add({ x, z, r: .25 }, x, z, x, z);
  lampPts = lamps;
}

// ---------------------------------------------------------------- building textures
// walls atlas (6×6). Plain materials, doors and separate windows; a matching glow atlas lights windows at night.
// 0 harl, 1 roughcast, 2 buff brick, 3 red brick, 4 granite, 5 timber boards, 6 smooth render, 7 garage door, 8 front door,
// 9 shop front, 10 office ribbon, 11 metal cladding, 12 roller door, 13 curtain glass, 14 school windows, 15 church window,
// 16 flats windows, 17 full-height glazing, 18-21 windows white (casement, georgian, picture, tall), 22-25 same with dark frames,
// 26 glazed porch, 27 blank glass panel
const T = { HARL: 0, ROUGH: 1, BUFF: 2, RED: 3, GRAN: 4, TIMBER: 5, RENDER: 6, GARAGE: 7, DOOR: 8, SHOP: 9, OFFICE: 10, METAL: 11, ROLLER: 12, CURTAIN: 13, SCHOOL: 14, CHURCH: 15, FLATS: 16, GLAZE: 17, WIN: 18, PORCHG: 26 };
function wallAtlas() {
  const N = 6, S = 256, GS = 64, c = mk(S * N, S * N), g = c.getContext('2d'), gc = mk(GS * N, GS * N), gg = gc.getContext('2d');
  const RS = 64, rcv = mk(RS * N, RS * N), rg = rcv.getContext('2d'); rg.fillStyle = '#00e000'; rg.fillRect(0, 0, RS * N, RS * N); let curK = 0;
  gg.fillStyle = '#000'; gg.fillRect(0, 0, GS * N, GS * N);
  let glowFns = [];
  const tile = (k, fn, glow) => {
    const x = (k % N) * S, y = (N - 1 - Math.floor(k / N)) * S; curK = k; g.save(); g.translate(x, y); g.beginPath(); g.rect(0, 0, S, S); g.clip(); fn(g); g.restore();
    if (glow) { gg.save(); gg.translate((k % N) * GS, (N - 1 - Math.floor(k / N)) * GS); gg.scale(GS / S, GS / S); gg.beginPath(); gg.rect(0, 0, S, S); gg.clip(); glow(gg); gg.restore(); }
  };
  const speck = (g, n, a, sz = 1.5) => { for (let i = 0; i < n; i++) { g.fillStyle = rnd() < .5 ? `rgba(0,0,0,${rnd() * a})` : `rgba(255,255,255,${rnd() * a})`; g.fillRect(rnd() * S, rnd() * S, sz, sz); } };
  const bricks = (g, base, hue, mort) => {
    g.fillStyle = mort; g.fillRect(0, 0, S, S);
    for (let y = 0; y < S; y += 8) for (let x = ((y / 8) % 2) * -8; x < S; x += 16) {
      const l = rnd() * 10 - 5; g.fillStyle = `hsl(${hue + rnd() * 6 - 3},${base[1]}%,${base[2] + l}%)`; g.fillRect(x + 1, y + 1, 15, 6);
    }
    speck(g, 1500, .08);
  };
  const glass = (g, x, y, w, h) => {
    if (g !== gg) { const f = RS / S; rg.fillStyle = '#a01400'; rg.fillRect((curK % N) * RS + x * f, (N - 1 - Math.floor(curK / N)) * RS + y * f, w * f, h * f); }
    const gr = g.createLinearGradient(x, y, x + w * .6, y + h); gr.addColorStop(0, '#7f97a8'); gr.addColorStop(.45, '#3a4b58'); gr.addColorStop(1, '#526878');
    g.fillStyle = gr; g.fillRect(x, y, w, h);
    g.fillStyle = 'rgba(255,255,255,.13)'; g.beginPath(); g.moveTo(x, y); g.lineTo(x + w * .45, y); g.lineTo(x, y + h * .7); g.fill();
  };
  const warm = (g, x, y, w, h, curtains = true) => {
    const tone = ['#ffd9a0', '#ffe7c0', '#fff1d6', '#ffcf8a'][(rnd() * 4) | 0];
    g.fillStyle = tone; g.fillRect(x, y, w, h);
    if (curtains) { g.fillStyle = 'rgba(0,0,0,.45)'; g.fillRect(x, y, w * .18, h); g.fillRect(x + w * .82, y, w * .18, h); }
  };
  // a window filling the tile: frame colour, glass panes split by bars
  const WINS = [
    { panes: (x, y, w, h) => [[x, y, w * .5 - 4, h * .3], [x + w * .5 + 4, y, w * .5 - 4, h * .3], [x, y + h * .3 + 8, w * .5 - 4, h * .7 - 8], [x + w * .5 + 4, y + h * .3 + 8, w * .5 - 4, h * .7 - 8]] },
    { panes: (x, y, w, h) => { const o = []; for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) o.push([x + i * w / 3 + 3, y + j * h / 4 + 3, w / 3 - 6, h / 4 - 6]); return o; } },
    { panes: (x, y, w, h) => [[x, y, w * .3 - 4, h * .28], [x + w * .3 + 4, y, w * .7 - 4, h * .28], [x, y + h * .28 + 8, w, h * .72 - 8]] },
    { panes: (x, y, w, h) => [[x, y, w, h * .5 - 4], [x, y + h * .5 + 4, w, h * .5 - 4]] },
  ];
  const winTile = (k, style, frame) => tile(k, g => {
    g.fillStyle = frame; g.fillRect(0, 0, S, S);
    g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(0, 0, S, 10); g.fillRect(0, 0, 8, S);
    for (const [x, y, w, h] of WINS[style].panes(20, 20, S - 40, S - 40)) glass(g, x, y, w, h);
    g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(0, S - 12, S, 12);
  }, g => { for (const [x, y, w, h] of WINS[style].panes(20, 20, S - 40, S - 40)) warm(g, x, y, w, h, style !== 3); });
  tile(0, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); speck(g, 3000, .07); });
  tile(1, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let i = 0; i < 9000; i++) { g.fillStyle = `rgba(${rnd() < .5 ? '0,0,0' : '120,90,60'},${rnd() * .16})`; g.beginPath(); g.arc(rnd() * S, rnd() * S, .8 + rnd() * 1.6, 0, 7); g.fill(); } });
  tile(2, g => bricks(g, [0, 36, 72], 38, '#e9e3d6'));
  tile(3, g => bricks(g, [0, 30, 42], 10, '#c9c1b5'));
  tile(4, g => { g.fillStyle = '#d9d8d4'; g.fillRect(0, 0, S, S); for (let r = 0; r < 8; r++) for (let k = 0; k < 4; k++) { const x = k * 70 - (r % 2) * 35; g.fillStyle = `hsl(30,4%,${66 + rnd() * 16}%)`; g.fillRect(x + 2, r * 32 + 2, 66, 28); } speck(g, 4000, .1); });
  tile(5, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let y = 0; y < S; y += 21) { g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(0, y, S, 3); g.fillStyle = 'rgba(0,0,0,.06)'; g.fillRect(0, y + 3, S, 6); } speck(g, 800, .05); });
  tile(6, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); speck(g, 900, .04); });
  tile(7, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); g.strokeStyle = 'rgba(0,0,0,.18)'; g.lineWidth = 4; for (let y = 30; y < S; y += 28) { g.beginPath(); g.moveTo(10, y); g.lineTo(S - 10, y); g.stroke(); } g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(0, 0, S, 8); g.fillRect(0, 0, 8, S); g.fillRect(S - 8, 0, 8, S); });
  tile(8, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); g.fillStyle = 'rgba(0,0,0,.14)'; for (const [x, y, w, h] of [[40, 120, 70, 110], [146, 120, 70, 110]]) g.fillRect(x, y, w, h); glass(g, 60, 26, 136, 70); g.fillStyle = '#c9b25a'; g.fillRect(200, 130, 12, 6); g.fillStyle = 'rgba(0,0,0,.4)'; g.fillRect(0, 0, S, 8); g.fillRect(0, 0, 8, S); g.fillRect(S - 8, 0, 8, S); },
    g => warm(g, 60, 26, 136, 70, false));
  tile(9, g => { g.fillStyle = '#3a4650'; g.fillRect(0, 0, S, S); glass(g, 8, 56, 240, 200); g.fillStyle = '#d0d4d6'; g.fillRect(0, 0, S, 46); g.fillRect(124, 56, 8, 200); g.fillRect(0, 56, 8, 200); },
    g => { g.fillStyle = '#fff4dd'; g.fillRect(8, 56, 116, 200); g.fillRect(132, 56, 116, 200); });
  tile(10, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); speck(g, 900, .05); glass(g, 0, 84, S, 104); g.fillStyle = '#c9cdd0'; for (let x = 0; x < S; x += 64) g.fillRect(x, 84, 5, 104); },
    g => { for (let x = 0; x < S; x += 64) if (rnd() < .6) { g.fillStyle = '#e8f0ff'; g.fillRect(x + 5, 84, 59, 104); } });
  tile(11, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let x = 0; x < S; x += 16) { g.fillStyle = 'rgba(0,0,0,.10)'; g.fillRect(x, 0, 5, S); g.fillStyle = 'rgba(255,255,255,.6)'; g.fillRect(x + 6, 0, 2, S); } });
  tile(12, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let y = 0; y < S; y += 10) { g.fillStyle = 'rgba(0,0,0,.14)'; g.fillRect(0, y, S, 3); } g.strokeStyle = '#555'; g.lineWidth = 8; g.strokeRect(0, 0, S, S); });
  tile(13, g => { glass(g, 0, 0, S, S); g.fillStyle = '#c8cdd1'; g.fillRect(0, 0, S, 6); g.fillRect(0, 0, 6, S); g.fillRect(126, 0, 4, S); },
    g => { g.fillStyle = rnd() < .5 ? '#e6eeff' : '#000'; g.fillRect(6, 6, 120, S); g.fillStyle = '#e6eeff'; g.fillRect(130, 6, 126, S); });
  tile(14, g => { bricks(g, [0, 35, 52], 16, '#d4cabb'); g.fillStyle = '#eee'; g.fillRect(26, 60, 204, 128); glass(g, 32, 66, 192, 116); g.fillStyle = '#eee'; g.fillRect(124, 66, 8, 116); },
    g => { g.fillStyle = '#f3f6ff'; g.fillRect(32, 66, 192, 116); });
  tile(15, g => { g.fillStyle = '#d9d8d4'; g.fillRect(0, 0, S, S); speck(g, 3000, .1); g.fillStyle = '#c8c8c4'; g.beginPath(); g.moveTo(88, 230); g.lineTo(88, 90); g.quadraticCurveTo(128, 20, 168, 90); g.lineTo(168, 230); g.fill(); g.fillStyle = '#3b4a5a'; g.beginPath(); g.moveTo(96, 224); g.lineTo(96, 94); g.quadraticCurveTo(128, 36, 160, 94); g.lineTo(160, 224); g.fill(); },
    g => { g.fillStyle = '#ffcf8a'; g.beginPath(); g.moveTo(96, 224); g.lineTo(96, 94); g.quadraticCurveTo(128, 36, 160, 94); g.lineTo(160, 224); g.fill(); });
  tile(16, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); speck(g, 2000, .06); for (const x of [40, 146]) { g.fillStyle = '#f4f4f2'; g.fillRect(x - 5, 71, 80, 110); glass(g, x, 76, 70, 100); g.fillStyle = '#f4f4f2'; g.fillRect(x, 106, 70, 5); } },
    g => { if (rnd() < .7) warm(g, 40, 76, 70, 100); if (rnd() < .5) warm(g, 146, 76, 70, 100); });
  tile(17, g => { glass(g, 0, 0, S, S); g.fillStyle = '#d7dadc'; g.fillRect(0, 0, S, 10); g.fillRect(0, 0, 10, S); g.fillRect(0, 150, S, 7); },
    g => { g.fillStyle = '#fff8ea'; g.fillRect(10, 10, S, S); });
  for (let st = 0; st < 4; st++) { winTile(18 + st, st, '#f4f4f1'); winTile(22 + st, st, '#3a3e43'); }
  tile(26, g => { g.fillStyle = '#f4f4f1'; g.fillRect(0, 0, S, S); glass(g, 14, 14, 108, S - 60); glass(g, 134, 14, 108, S - 60); g.fillStyle = 'rgba(0,0,0,.15)'; g.fillRect(0, S - 46, S, 46); },
    g => warm(g, 14, 14, 228, S - 60, false));
  tile(27, g => glass(g, 0, 0, S, S));
  const t = canvasTex(c); t.generateMipmaps = true;
  const gt = canvasTex(gc), rt = new THREE.CanvasTexture(rcv); return { t, glow: gt, rough: rt };
}
// roof atlas (2×2): 0 concrete tiles, 1 slate, 2 flat membrane, 3 profiled metal
function roofAtlas() {
  const S = 256, c = mk(S * 2, S * 2), g = c.getContext('2d');
  const tile = (k, fn) => { const x = (k % 2) * S, y = (1 - Math.floor(k / 2)) * S; g.save(); g.translate(x, y); g.beginPath(); g.rect(0, 0, S, S); g.clip(); fn(g); g.restore(); };
  tile(0, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let y = 0; y < S; y += 32) { g.fillStyle = 'rgba(0,0,0,.28)'; g.fillRect(0, y, S, 5); for (let x = (y / 32 % 2) * 16; x < S; x += 32) { g.fillStyle = `rgba(0,0,0,${.03 + rnd() * .09})`; g.fillRect(x, y + 5, 30, 27); g.fillStyle = 'rgba(0,0,0,.18)'; g.fillRect(x, y, 2, 32); } } });
  tile(1, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let y = 0; y < S; y += 21) for (let x = (y / 21 % 2) * 20 - 20; x < S; x += 40) { g.fillStyle = `rgba(0,0,0,${.05 + rnd() * .12})`; g.fillRect(x, y, 38, 19); } });
  tile(2, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); noiseFill(g, S, S, 6000, .08); g.strokeStyle = 'rgba(0,0,0,.08)'; for (let x = 0; x < S; x += 64) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, S); g.stroke(); } });
  tile(3, g => { g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); for (let x = 0; x < S; x += 21) { g.fillStyle = 'rgba(0,0,0,.14)'; g.fillRect(x, 0, 6, S); g.fillStyle = 'rgba(255,255,255,.5)'; g.fillRect(x + 7, 0, 2, S); } });
  return canvasTex(c);
}
function signAtlas() {
  const c = mk(2048, 2048), g = c.getContext('2d'), rows = 18, ch = 2048 / rows;
  W.signs.forEach((name, k) => {
    if (k >= 4 * rows) return;
    const x = (k % 4) * 512, y = (rows - 1 - Math.floor(k / 4)) * ch;
    g.fillStyle = '#1d2830'; g.fillRect(x, y, 512, ch);
    g.strokeStyle = '#c9ced2'; g.lineWidth = 4; g.strokeRect(x + 6, y + 6, 500, ch - 12);
    g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    let fs = 64; g.font = `600 ${fs}px "Barlow Condensed", Barlow, sans-serif`;
    while (g.measureText(name).width > 470 && fs > 22) { fs -= 2; g.font = `600 ${fs}px "Barlow Condensed", Barlow, sans-serif`; }
    g.fillText(name, x + 256, y + ch / 2 + 2);
  });
  const t = canvasTex(c); return { t, rows };
}

// big individual letters straight onto a wall (supermarkets, sheds): white glyphs, coloured per vertex
function letterAtlas(names) {
  const rows = names.length, c = mk(1024, 128 * rows), g = c.getContext('2d');
  names.forEach((name, k) => {
    let fs = 100; g.font = `700 ${fs}px Barlow, sans-serif`; while (g.measureText(name).width > 990 && fs > 30) { fs -= 4; g.font = `700 ${fs}px Barlow, sans-serif`; }
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(name, 512, k * 128 + 66);
  });
  const t = canvasTex(c); return { t, rows, w: n => { g.font = '700 100px Barlow, sans-serif'; return Math.min(990, g.measureText(n).width) / 1024; } };
}

// ---------------------------------------------------------------- buildings
const RETAILW = ['#e3ddd2', '#d6cdbf', '#ece8e0', '#cfc3b0'];
const OFFICEW = ['#e4e6e7', '#c4ccd2', '#ece8de', '#b8c3cb'];
const INDW = ['#a9b2b8', '#c3c8cb', '#8495a3', '#cfcabd', '#a3a69f', '#8a9a8d', '#6f7f8c'];
const TILEROOF = ['#585d64', '#4d5157', '#62605c', '#6b574d', '#7a5545', '#4a4e53', '#3f4347'];
const DOORS = ['#2d4a7a', '#7d1f2a', '#1f5640', '#f1f1ee', '#3a3a3a', '#6b4a32', '#33536b', '#5a6b4a', '#8a8f94'];
// house finishes: [tile, colours]
const FIN = {
  harl: [T.HARL, ['#f2efe6', '#ece4d2', '#e6e0d3', '#f3f1ec', '#ddd6c6', '#efe7d8']],
  rough: [T.ROUGH, ['#ddd8cc', '#d2cabb', '#e6e0d1', '#c9c4ba']],
  buff: [T.BUFF, ['#ffffff', '#f4efe8', '#fff7ee']],
  red: [T.RED, ['#ffffff', '#f2ebe6']],
  granite: [T.GRAN, ['#ffffff', '#efeeeb']],
  render: [T.RENDER, ['#f4f2ed', '#e9e7e2', '#dfe3e3', '#ece6da']],
  timber: [T.TIMBER, ['#6b4a32', '#5a4636', '#4f5a52', '#8a6a4a', '#6d7b80']],
};
const BOUNDS = ['hedge', 'wall', 'fence', 'none'];
// every street gets one builder's style; houses on it vary only a little
const estates = new Map();
function estate(key) {
  let e = estates.get(key); if (e) return e;
  let s = hashStr(key) % 2147483646 + 1; const r = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  for (let k = 0; k < 4; k++) r();
  const pick = (a, w) => { let x = r() * w.reduce((p, q) => p + q, 0); for (let i = 0; i < a.length; i++) { x -= w[i]; if (x <= 0) return a[i]; } return a[a.length - 1]; };
  const main = pick(['harl', 'rough', 'buff', 'red', 'granite', 'render'], [40, 26, 5, 1, 9, 19]);
  const two = main !== 'granite' && r() < .22 ? pick(['buff', 'red', 'granite'], [2, 1, 6]) : null;
  const upper = !two && main !== 'granite' && r() < .2 ? 'timber' : null;
  e = {
    main, two: two === main ? null : two, upper, mc: FIN[main][1][(r() * FIN[main][1].length) | 0],
    uc: upper ? FIN.timber[1][(r() * 5) | 0] : null,
    win: (r() * 4) | 0, dark: r() < (main === 'render' || upper ? .55 : .2),
    roofCol: TILEROOF[(r() * TILEROOF.length) | 0], slate: main === 'granite' && r() < .7, hip: r() < .25,
    porch: pick([0, 1, 2], [45, 35, 20]), bound: pick(BOUNDS, [30, 12, 14, 44]), garage: r() < .3,
    storeys: r() < .48 ? 2 : r() < .58 ? 1.5 : 1, bin: ['#2f5a3a', '#3d4246', '#2c4f7a'][(r() * 3) | 0],
  };
  estates.set(key, e); return e;
}
function wallPiece(gb, ax, az, bx, bz, y0, y1, yv, col, tile, bay, fh, offs = 0) {
  const L = Math.hypot(bx - ax, bz - az); if (L < .05) return;
  const nb = bay ? Math.max(1, Math.round(L / bay)) : 1;
  const nx = -(bz - az) / L * offs, nz = (bx - ax) / L * offs;
  ax += nx; bx += nx; az += nz; bz += nz;
  gb.quad([ax, y0, az], [bx, y0, bz], [bx, y1, bz], [ax, y1, az], col, 0, (y0 - yv) / fh, bay ? nb : 1, (y1 - yv) / fh, tile);
}
function roofTri(gb, a, b, c, col, uvs, tile = 0) {
  const ux = b[0] - a[0], uz = b[2] - a[2], vx = c[0] - a[0], vz = c[2] - a[2];
  const ny = uz * vx - ux * vz;
  const U = uvs || [[a[0] / 3, a[2] / 3], [b[0] / 3, b[2] / 3], [c[0] / 3, c[2] / 3]];
  if (ny >= 0) gb.tri(a, b, c, col, U[0], U[1], U[2], tile); else gb.tri(a, c, b, col, U[0], U[2], U[1], tile);
}
const bins = [], parked = [], trolleyBays = [], parkSlots = [], parkLOD = { low: null, types: [], t: 0 }, PARKHI = isTouch ? 30 : 70;
function buildBuildings() {
  const walls = new GB(), roofs = new GB(), signs = new GB(), letters = new GB();
  const col = new THREE.Color(), rc = new THREE.Color(), tmp = new THREE.Color(), lc = new THREE.Color(), WHITE = new THREE.Color('#ffffff'), SILL = new THREE.Color('#c9c6c0');
  const sa = signAtlas(), shopNames = Object.keys(SHOPS), la = letterAtlas(shopNames);
  // a window or door: a flat quad just proud of the wall, tile stretched once over it
  const opening = (ax, az, ux, uz, at, w, y0, y1, tile, c, out = .04) => wallPiece(walls, ax + ux * (at - w / 2), az + uz * (at - w / 2), ax + ux * (at + w / 2), az + uz * (at + w / 2), y0, y1, y0, c, tile, 0, y1 - y0, out);
  const lit = (t, p) => rnd() < p ? t + 100 : t;
  for (const b of binfo) if (b.kind === BK.HOUSE) b.est = estate(b.street);
  for (const b of binfo) {
    const { kind, p, n, ymin, ymax, cx, cz, r } = b; let h = b.h;
    seed = (Math.abs(Math.round(cx * 7 + cz * 13)) % 2147483646) + 1;
    let wallH, fh, rise = 0, roofType, tileW, bay, roofTile = 0, storeys = 1, E = null;
    const gabled = b.rect && n === 4;
    const yg = ymax, yb = ymin - .5;
    if (kind === BK.HOUSE) {
      E = b.est = estate(b.street);
      storeys = h ? (h >= 6.2 ? 2 : h >= 4.6 ? 1.5 : 1) : E.storeys;
      if (storeys === 1.5 && !gabled) storeys = 1;
      fh = 2.65; wallH = Math.floor(storeys) * fh + .25; bay = 2.65;
      roofType = b.roof === 1 ? 'flat' : storeys === 1.5 ? 'gable' : b.roof === 3 || E.hip ? 'hip' : gabled ? 'gable' : 'hip';
      [tileW] = FIN[E.main]; col.set(E.mc).offsetHSL(0, 0, (r - .5) * .04);
      rc.set(E.slate ? '#3f454b' : E.roofCol); roofTile = E.slate ? 1 : 0;
    } else if (kind === BK.FLATS) {
      const st = h ? clamp(Math.round(h / 3), 2, 5) : 3; wallH = st * 2.8 + .2; fh = 2.8; bay = 3.3; tileW = T.FLATS;
      roofType = gabled && b.m2 < 900 ? 'gable' : b.m2 < 700 ? 'hip' : 'flat'; col.set(FIN.harl[1][(rnd() * 6) | 0]); rc.set(TILEROOF[(rnd() * 3) | 0]);
    } else if (kind === BK.SHED) {
      wallH = h ? clamp(h, 2.2, 3.2) : 2.6; fh = wallH; bay = 2.6; tileW = T.HARL; roofType = gabled && b.m2 > 12 && r < .5 ? 'gable' : 'flat';
      const ne = nearestHouseEstate(b); if (ne) { tileW = FIN[ne.main][0]; col.set(ne.mc); } else col.set(FIN.harl[1][(rnd() * 6) | 0]);
      rc.set(roofType === 'flat' ? '#5d6164' : TILEROOF[(rnd() * TILEROOF.length) | 0]); roofTile = roofType === 'flat' ? 2 : 0;
    } else {
      const def = { [BK.IND]: 8, [BK.RETAIL]: 6.5, [BK.OFFICE]: 10.5, [BK.SCHOOL]: 7.5, [BK.CHURCH]: 8, [BK.HOTEL]: 12, [BK.SPORT]: 8.5 }[kind] || 7;
      wallH = h ? Math.max(3.2, h) : def;
      if (b.shop === 'warehouse') wallH = Math.max(wallH, 10.5); if (b.shop === 'super') wallH = Math.max(wallH, 9.5); if (b.shop === 'shed') wallH = Math.max(wallH, 8);
      fh = kind === BK.IND ? 4 : kind === BK.OFFICE ? 3.5 : kind === BK.HOTEL ? 3 : kind === BK.CHURCH ? wallH : 3.8; bay = kind === BK.HOTEL ? 3.4 : 4;
      tileW = { [BK.IND]: T.METAL, [BK.RETAIL]: T.BUFF, [BK.OFFICE]: r < .3 ? T.CURTAIN : T.OFFICE, [BK.SCHOOL]: T.SCHOOL, [BK.CHURCH]: T.CHURCH, [BK.HOTEL]: T.FLATS, [BK.SPORT]: T.METAL }[kind];
      if (b.shop === 'warehouse' || b.shop === 'shed' || b.shop === 'super') tileW = T.METAL;
      roofType = kind === BK.CHURCH && gabled ? 'gable' : kind === BK.IND && gabled ? 'shed' : 'flat';
      col.set(kind === BK.IND || kind === BK.SPORT ? INDW[(rnd() * INDW.length) | 0] : kind === BK.RETAIL ? RETAILW[(rnd() * RETAILW.length) | 0] : kind === BK.OFFICE ? (tileW === T.CURTAIN ? '#ffffff' : OFFICEW[(rnd() * OFFICEW.length) | 0]) : kind === BK.SCHOOL ? '#ffffff' : kind === BK.CHURCH ? '#ffffff' : '#ece8de');
      if (b.shop === 'warehouse') col.set('#c9ced3'); else if (b.shop === 'super') col.set('#dfe2e3'); else if (b.shop === 'shed') col.set('#56616b');
      rc.set(roofType === 'shed' ? (r < .5 ? '#7d8a92' : '#64746a') : kind === BK.CHURCH ? '#3f454b' : '#8a8d8f'); roofTile = roofType === 'shed' ? 3 : kind === BK.CHURCH ? 1 : 2;
    }
    const yt = yg + wallH, flatTop = roofType === 'flat' && kind !== BK.SHED && b.m2 > 120;
    const plinth = new THREE.Color().copy(kind === BK.HOUSE ? tmp.set('#d8d5cf') : col).multiplyScalar(.8);
    const big = (kind === BK.RETAIL || kind === BK.SPORT) && b.m2 > 1200;
    let longest = -1, lmax = 0; for (let i = 0; i < n; i++) { const j = (i + 1) % n, L = Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]); if (L > lmax && i !== b.face) { lmax = L; longest = i; } }
    const doorAt = r < .5 ? .25 : .75;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, ax = p[i * 2], az = p[i * 2 + 1], bx = p[j * 2], bz = p[j * 2 + 1], L = Math.hypot(bx - ax, bz - az);
      if (L < .05) continue;
      const ux = (bx - ax) / L, uz = (bz - az) / L, ox = -uz, oz = ux;
      wallPiece(walls, ax, az, bx, bz, yb, yg + .05, yg, plinth, T.RENDER, 0, 3);
      const facade = i === b.face, mainFace = facade;
      if (kind === BK.HOUSE) {
        // finish: one material, brick ground floor with harl above, or timber-clad upper floor
        const split = (E.two || E.upper) && storeys >= 2 ? yg + fh + .1 : null;
        if (split) {
          if (E.two) { wallPiece(walls, ax, az, bx, bz, yg, split, yg, WHITE, FIN[E.two][0], bay, fh); wallPiece(walls, ax, az, bx, bz, split, yt, split, col, tileW, bay, fh); }
          else { wallPiece(walls, ax, az, bx, bz, yg, split, yg, col, tileW, bay, fh); wallPiece(walls, ax, az, bx, bz, split, yt, split, tmp.set(E.uc), T.TIMBER, bay, fh); }
          walls.geo(new THREE.BoxGeometry(L, .08, .12), mat4((ax + bx) / 2 + ox * .06, split, (az + bz) / 2 + oz * .06, Math.atan2(-uz, ux)), tmp.set('#e8e6e1'), 0);
        } else wallPiece(walls, ax, az, bx, bz, yg, yt, yg, col, tileW, bay, fh);
        // windows on every floor, avoiding the front door and garage
        const wt = T.WIN + E.win + (E.dark ? 4 : 0), fl = Math.floor(storeys);
        let wW = E.win === 2 ? 1.7 : E.win === 3 ? .85 : 1.15, wH = E.win === 3 ? 1.45 : 1.25;
        const nW = L < 3.2 ? (mainFace || r < .5 ? 1 : 0) : Math.max(1, Math.floor(L / 3.1));
        const garage = mainFace && E.garage && L >= 7 && storeys >= 2;
        for (let f = 0; f < fl; f++) for (let k = 0; k < nW; k++) {
          const at = L * (k + .5) / nW, w = Math.min(wW, L / nW - .7); if (w < .5) continue;
          if (mainFace && f === 0) { if (Math.abs(at - L * doorAt) < 1.3) continue; if (garage && Math.abs(at - L * (1 - doorAt)) < 1.8) continue; }
          const y0 = yg + f * fh + .9, sm = L < 3.2 && !mainFace ? .7 : 1;
          opening(ax, az, ux, uz, at, w * sm, y0, y0 + wH * sm, lit(wt, .3), WHITE);
          opening(ax, az, ux, uz, at, w * sm + .14, y0 - .1, y0 - .01, T.RENDER, SILL, .1);
        }
        if (mainFace && L >= 3) {
          const at = L * doorAt, dc = tmp.set(DOORS[(rnd() * DOORS.length) | 0]);
          const dX = ax + ux * at, dZ = az + uz * at, ry = Math.atan2(-uz, ux) + Math.PI / 2; // local z = outward
          b.door = [dX + ox * .5, dZ + oz * .5];
          if (E.porch === 0) { // door with a small pitched hood on brackets
            opening(ax, az, ux, uz, at, .95, yg, yg + 2.05, lit(T.DOOR, .5), dc);
            const ry2 = Math.atan2(ox, oz);
            for (const sgn of [-1, 1]) walls.geo(new THREE.BoxGeometry(.78, .07, .75), mat4(dX + ux * sgn * .33 + ox * .37, yg + 2.42, dZ + uz * sgn * .33 + oz * .37, ry2, 1, 1, 1, 0, -sgn * .42), rc, 0);
            for (const sgn of [-1, 1]) walls.geo(new THREE.BoxGeometry(.06, .3, .55), mat4(dX + ux * sgn * .6 + ox * .3, yg + 2.15, dZ + uz * sgn * .6 + oz * .3, ry2), tmp.set('#f0efeb'), 0);
          } else { // enclosed or glazed porch with a lean-to roof
            const pw = 2.2, pd = 1.4, ph = 2.45, ry2 = Math.atan2(ox, oz), pcx = dX + ox * pd / 2, pcz = dZ + oz * pd / 2;
            const glazed = E.porch === 2;
            walls.geo(new THREE.BoxGeometry(pw, ph, pd), mat4(pcx, yg + ph / 2, pcz, ry2), glazed ? tmp.set('#f2f2ef') : col, glazed ? T.RENDER : tileW, true);
            const fx0 = pcx + ox * (pd / 2), fz0 = pcz + oz * (pd / 2);
            if (glazed) wallPiece(walls, fx0 - ux * pw / 2, fz0 - uz * pw / 2, fx0 + ux * pw / 2, fz0 + uz * pw / 2, yg + .1, yg + ph - .1, yg + .1, WHITE, lit(T.PORCHG, .5), 0, ph - .2, .03);
            else opening(fx0 - ux * pw / 2, fz0 - uz * pw / 2, ux, uz, pw / 2, .95, yg, yg + 2.05, lit(T.DOOR, .4), dc, .03);
            walls.geo(new THREE.BoxGeometry(pw + .3, .1, pd + .35), mat4(pcx + ox * .1, yg + ph + .2, pcz + oz * .1, ry2, 1, 1, 1, .32), rc, 0);
          }
          if (garage) opening(ax, az, ux, uz, L * (1 - doorAt), 2.4, yg, yg + 2.1, T.GARAGE, tmp.set(E.dark ? '#4a4e53' : '#f1f1ee'));
        }
        continue;
      }
      let t = tileW; if (kind === BK.FLATS && L < 2.2) t = T.HARL;
      const isShop = !!b.shop;
      const showFront = facade || (big && i === longest && L > 25);
      if (b.shop === 'super' || b.shop === 'shed') {
        // supermarkets and DIY sheds: clad box, full-height glazed entrance bay, deep canopy along the front
        wallPiece(walls, ax, az, bx, bz, yg, yt, yg, col, T.METAL, 4, fh);
        if (facade && L > 12) {
          const sup = b.shop === 'super', gw = sup ? Math.min(L * .5, 40) : Math.min(L * .25, 10), at = sup ? L * .5 : L * .3;
          opening(ax, az, ux, uz, at, gw, yg, yg + Math.min(sup ? 5.2 : 4.5, wallH - 3), lit(T.GLAZE, 1), WHITE, .06);
          const cw = sup ? Math.min(L * .8, 70) : gw + 4, ry2 = Math.atan2(ox, oz), mX = ax + ux * at, mZ = az + uz * at;
          walls.geo(new THREE.BoxGeometry(cw, .4, 3.6), mat4(mX + ox * 1.8, yg + (sup ? 3.6 : 4.8), mZ + oz * 1.8, ry2), tmp.set(sup ? '#e5e7e8' : '#4b5258'), 0);
          for (let q = -cw / 2 + 1; q <= cw / 2 - 1; q += sup ? 7 : cw - 2.01) walls.geo(new THREE.BoxGeometry(.22, sup ? 3.6 : 4.8, .22), mat4(mX + ux * q + ox * 3.3, yg + (sup ? 1.8 : 2.4), mZ + uz * q + oz * 3.3, ry2), tmp.set('#9aa1a6'), 0);
          if (!sup && L > 30) opening(ax, az, ux, uz, L * .72, 5, yg, yg + 5, T.ROLLER, tmp.set('#d0d3d6'), .05);
        }
      } else if (b.shop === 'warehouse') {
        // warehouse club: tall clad box, darker base band, one glazed corner entrance
        wallPiece(walls, ax, az, bx, bz, yg, yg + 3.2, yg, tmp.set('#7e8890'), T.METAL, 4, 3.2);
        wallPiece(walls, ax, az, bx, bz, yg + 3.2, yt, yg + 3.2, col, T.METAL, 4, 4);
        walls.geo(new THREE.BoxGeometry(L, .5, .2), mat4((ax + bx) / 2 + ox * .1, yt - .25, (az + bz) / 2 + oz * .1, Math.atan2(-uz, ux)), tmp.set('#5f6a73'), 0);
        if (facade && L > 20) {
          const at = Math.min(L - 9, 14), ry2 = Math.atan2(ox, oz), mX = ax + ux * at, mZ = az + uz * at;
          opening(ax, az, ux, uz, at, 14, yg, yg + 4.2, lit(T.GLAZE, 1), WHITE, .06);
          walls.geo(new THREE.BoxGeometry(18, .6, 5), mat4(mX + ox * 2.5, yg + 4.8, mZ + oz * 2.5, ry2), tmp.set('#d4d8db'), 0);
          for (const q of [-8, 8]) walls.geo(new THREE.BoxGeometry(.35, 4.8, .35), mat4(mX + ux * q + ox * 4.7, yg + 2.4, mZ + uz * q + oz * 4.7, ry2), tmp.set('#8c959b'), 0);
        }
      } else if ((showFront || (big && L > 12)) && (kind === BK.RETAIL || kind === BK.SPORT) && L > 6) {
        wallPiece(walls, ax, az, bx, bz, yg, yg + 4, yg, WHITE, lit(T.SHOP, .9), 4.2, 4);
        wallPiece(walls, ax, az, bx, bz, yg + 4, yt, yg + 4, col, isShop || kind === BK.SPORT ? T.METAL : T.BUFF, bay, fh);
      } else wallPiece(walls, ax, az, bx, bz, yg, yt, yg, col, t === T.OFFICE || t === T.CURTAIN || t === T.SCHOOL || t === T.FLATS || t === T.CHURCH ? lit(t, .6) : t, bay, fh);
      if (!showFront) continue;
      const mid = .5, dx = ax + (bx - ax) * mid, dz = az + (bz - az) * mid;
      if (kind === BK.FLATS && L >= 3) {
        opening(ax, az, ux, uz, L * mid, 1.6, yg, yg + 2.2, lit(T.PORCHG, .8), WHITE, .05);
        walls.geo(new THREE.BoxGeometry(2.4, .14, 1.2), mat4(dx + ox * .6, yg + 2.5, dz + oz * .6, Math.atan2(ox, oz)), rc, 0);
      } else if (kind === BK.SHED && L > 2.3 && L < 7.5) opening(ax, az, ux, uz, L / 2, Math.min(L - .4, 2.5), yg, yg + Math.min(2.15, wallH - .2), T.GARAGE, WHITE, .05);
      else if (kind === BK.IND && L > 8) opening(ax, az, ux, uz, L / 2, 4.5, yg, yg + Math.min(4.6, wallH - .8), T.ROLLER, tmp.set('#c9cdd0'), .05);
      if ((kind === BK.RETAIL || kind === BK.SPORT || kind === BK.HOTEL || kind === BK.SCHOOL) && L > 8 && b.shop !== 'super' && b.shop !== 'warehouse') {
        const cw = Math.min(10, L * .35), ry = Math.atan2(ox, oz);
        walls.geo(new THREE.BoxGeometry(cw, .35, 2.6), mat4(dx + ox * 1.3, yg + 3.4, dz + oz * 1.3, ry), tmp.set('#3a4148'), 0);
        for (const s of [-1, 1]) walls.geo(new THREE.BoxGeometry(.18, 3.4, .18), mat4(dx + ux * s * (cw / 2 - .3) + ox * 2.4, yg + 1.7, dz + uz * s * (cw / 2 - .3) + oz * 2.4, ry), tmp.set('#3a4148'), 0);
      }
      // name: big letters on the wall for the big sheds, a sign board for everyone else
      if (b.shop && b.shop !== 'mall') {
        const k = shopNames.indexOf(b.name), wFrac = la.w(b.name), gh = b.shop === 'warehouse' ? 2.8 : b.shop === 'super' ? 1.9 : 1.5;
        let lh = gh * 128 / 72; if (lh * 8 * wFrac > L * .7) lh = L * .7 / (8 * wFrac);
        const at = b.shop === 'warehouse' ? Math.min(L - 9, 14) + (L > 40 ? 6 : 0) : b.shop === 'shed' ? L * .62 : L / 2, sy = yt - lh - .35, X = ax + ux * at + ox * .1, Z = az + uz * at + oz * .1;
        const hu = lh * 4, v0 = 1 - (k + 1) / la.rows, v1 = 1 - k / la.rows;
        lc.set(b.shop === 'warehouse' ? '#2d3a48' : b.shop === 'shed' ? '#f4f4f2' : '#33414d');
        letters.quad([X - ux * hu, sy, Z - uz * hu], [X + ux * hu, sy, Z + uz * hu], [X + ux * hu, sy + lh, Z + uz * hu], [X - ux * hu, sy + lh, Z - uz * hu], lc, 0, v0, 1, v1, 0);
      } else if (b.si >= 0 && b.si < 72) {
        const nm = W.signs[b.si], sw = Math.min(L * .8, 1.4 + nm.length * .5), sh = sw / 4.5;
        const sy = kind === BK.RETAIL || kind === BK.SPORT ? Math.min(yt - sh - .3, yg + 4.3) : yt - sh - .6;
        const k = b.si, u0 = (k % 4) / 4, u1 = u0 + .25, v0 = Math.floor(k / 4) / sa.rows, v1 = v0 + 1 / sa.rows;
        const a1 = [dx - ux * sw / 2 + ox * .12, sy, dz - uz * sw / 2 + oz * .12], b1 = [dx + ux * sw / 2 + ox * .12, sy, dz + uz * sw / 2 + oz * .12];
        signs.quad(a1, b1, [b1[0], sy + sh, b1[2]], [a1[0], sy + sh, a1[2]], { r: 1, g: 1, b: 1 }, u0, v0, u1, v1, 0);
      }
    }
    // roofs
    const ry = flatTop ? yt - .5 : yt;
    if (flatTop) for (let i = 0; i < n; i++) { // parapet cap
      const j = (i + 1) % n; walls.geo(new THREE.BoxGeometry(.3, .25, Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]) + .3), mat4((p[i * 2] + p[j * 2]) / 2, yt + .1, (p[i * 2 + 1] + p[j * 2 + 1]) / 2, Math.atan2(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1])), tmp.copy(col).multiplyScalar(.85), 0);
    }
    if ((roofType === 'gable' || roofType === 'shed') && n === 4) {
      let e0 = Math.hypot(p[2] - p[0], p[3] - p[1]), e1 = Math.hypot(p[4] - p[2], p[5] - p[3]);
      const k = e0 >= e1 ? 0 : 1, C = [0, 1, 2, 3].map(i => [p[((i + k) % 4) * 2], p[((i + k) % 4) * 2 + 1]]);
      const len = Math.max(e0, e1), half = Math.min(e0, e1) / 2, ax = (C[1][0] - C[0][0]) / len, az = (C[1][1] - C[0][1]) / len;
      const dorm = storeys === 1.5;
      rise = roofType === 'shed' ? Math.min(1.6, half * .2) : Math.min(kind === BK.CHURCH ? 7 : dorm ? 4.2 : 3.4, half * (kind === BK.CHURCH ? 1.2 : dorm ? .95 : .72));
      const R0 = [(C[3][0] + C[0][0]) / 2, ry + rise, (C[3][1] + C[0][1]) / 2], R1 = [(C[1][0] + C[2][0]) / 2, ry + rise, (C[1][1] + C[2][1]) / 2];
      const gt = kind === BK.HOUSE ? (E.upper && storeys >= 2 ? T.TIMBER : tileW) : kind >= 3 ? tileW : T.HARL;
      const gc = kind === BK.HOUSE && E.upper && storeys >= 2 ? tmp.set(E.uc).clone() : col;
      for (const [a, c2, R] of [[C[1], C[2], R1], [C[3], C[0], R0]]) {
        const P = [[a[0], ry, a[1]], [c2[0], ry, c2[1]], R];
        walls.tri(P[0], P[1], P[2], gc, [0, 0], [half * 2 / 2.65, 0], [half / 2.65, rise / 2.65], gt === T.CHURCH ? T.GRAN : gt);
        if (kind === BK.HOUSE && rise > 2.2 && half > 3) { // a small window up in the gable
          const mx = (a[0] + c2[0]) / 2, mz = (a[1] + c2[1]) / 2, gx = (c2[0] - a[0]) / (2 * half), gz = (c2[1] - a[1]) / (2 * half);
          wallPiece(walls, mx - gx * .45, mz - gz * .45, mx + gx * .45, mz + gz * .45, ry + .5, ry + 1.4, ry + .5, WHITE, lit(T.WIN + 3 + (E.dark ? 4 : 0), .2), 0, .9, .04);
        }
      }
      const o = .35, slope = Math.hypot(half, rise), drop = o * rise / half;
      const nX = (C[3][0] - C[0][0]) / (2 * half), nZ = (C[3][1] - C[0][1]) / (2 * half);
      const Ed = (c2, across, along) => [c2[0] + nX * across * o + ax * along * o, ry - drop, c2[1] + nZ * across * o + az * along * o];
      const e00 = Ed(C[0], -1, -1), e01 = Ed(C[1], -1, 1), e02 = Ed(C[2], 1, 1), e03 = Ed(C[3], 1, -1);
      const r0 = [R0[0] - ax * o, R0[1], R0[2] - az * o], r1 = [R1[0] + ax * o, R1[1], R1[2] + az * o];
      const lu = (len + 2 * o) / 2.4, sv = (slope + o) / 2.4;
      roofTri(roofs, e00, e01, r1, rc, [[0, 0], [lu, 0], [lu, sv]], roofTile); roofTri(roofs, e00, r1, r0, rc, [[0, 0], [lu, sv], [0, sv]], roofTile);
      roofTri(roofs, e02, e03, r0, rc, [[lu, 0], [0, 0], [0, sv]], roofTile); roofTri(roofs, e02, r0, r1, rc, [[lu, 0], [0, sv], [lu, sv]], roofTile);
      if (kind === BK.HOUSE && gabled) { // white (or dark) fascia boards along the eaves
        const fc = tmp.set(E.dark ? '#3a3e43' : '#f2f2ef');
        for (const [p1, p2] of [[e00, e01], [e03, e02]]) roofs.quad([p1[0], p1[1] - .2, p1[2]], [p2[0], p2[1] - .2, p2[2]], [p2[0], p2[1] + .02, p2[2]], [p1[0], p1[1] + .02, p1[2]], fc, .5, .5, .5, .5, 2);
      }
      if (dorm && len > 5) { // dormers on both slopes: these are the upstairs bedrooms
        const nd = len > 10 ? 2 : 1, dep = half - .5;
        for (const sgn of [-1, 1]) for (let q = 0; q < nd; q++) {
          const al = (q + 1) / (nd + 1) - .5, mX = (R0[0] + R1[0]) / 2 + ax * al * len, mZ = (R0[2] + R1[2]) / 2 + az * al * len;
          const oX = nX * sgn, oZ = nZ * sgn, ryD = Math.atan2(oX, oZ), cX = mX + oX * dep / 2, cZ = mZ + oZ * dep / 2;
          walls.geo(new THREE.BoxGeometry(1.9, 1.7, dep), mat4(cX, ry + .85, cZ, ryD), col, 0);
          walls.geo(new THREE.BoxGeometry(2.15, .12, dep + .25), mat4(cX + oX * .1, ry + 1.75, cZ + oZ * .1, ryD), rc, 0);
          const fX = mX + oX * dep, fZ = mZ + oZ * dep; // front face: a→b runs so the outward normal points down-slope
          wallPiece(walls, fX - oZ * .6, fZ + oX * .6, fX + oZ * .6, fZ - oX * .6, ry + .45, ry + 1.45, ry + .45, WHITE, lit(T.WIN + E.win + (E.dark ? 4 : 0), .3), 0, 1, .03);
        }
      }
      if (kind === BK.HOUSE && r > .25) {
        const at = r < .6 ? R0 : R1, s = r < .6 ? 1 : -1;
        walls.geo(new THREE.BoxGeometry(.6, 1.6, .9), mat4(at[0] + ax * s * .55, at[1] + .15, at[2] + az * s * .55, Math.atan2(ax, az)), E.two ? tmp.set('#ffffff') : col, E.two ? FIN[E.two][0] : tileW === T.TIMBER ? T.RENDER : tileW);
        walls.geo(new THREE.BoxGeometry(.18, .35, .18), mat4(at[0] + ax * s * .55, at[1] + 1.1, at[2] + az * s * .55), tmp.set('#8a5a44'), 0);
      }
    } else if (roofType === 'hip' || roofType === 'gable') {
      let ridge;
      if (n === 4) {
        const e0 = Math.hypot(p[2] - p[0], p[3] - p[1]), e1 = Math.hypot(p[4] - p[2], p[5] - p[3]);
        const [ux, uz, a, bb] = e0 >= e1 ? [(p[2] - p[0]) / e0, (p[3] - p[1]) / e0, e0 / 2, e1 / 2] : [(p[4] - p[2]) / e1, (p[5] - p[3]) / e1, e1 / 2, e0 / 2];
        const k = Math.max(0, a - bb); rise = Math.min(3.2, bb * .75);
        ridge = [[cx + ux * k, ry + rise, cz + uz * k], [cx - ux * k, ry + rise, cz - uz * k]];
      } else { rise = Math.min(2.8, Math.sqrt(b.m2) * .28); ridge = [[cx, ry + rise, cz]]; }
      const near = (x, z) => ridge.length === 1 ? ridge[0] : (Math.hypot(x - ridge[0][0], z - ridge[0][2]) < Math.hypot(x - ridge[1][0], z - ridge[1][2]) ? ridge[0] : ridge[1]);
      // eaves overhang: push each corner out along its bisector
      const ov = kind === BK.HOUSE || kind === BK.FLATS ? .3 : 0, P2 = [];
      for (let i = 0; i < n; i++) {
        const a = (i + n - 1) % n, c = (i + 1) % n, x = p[i * 2], z = p[i * 2 + 1];
        let e1x = x - p[a * 2], e1z = z - p[a * 2 + 1], e2x = p[c * 2] - x, e2z = p[c * 2 + 1] - z; const l1 = Math.hypot(e1x, e1z) || 1, l2 = Math.hypot(e2x, e2z) || 1;
        const n1x = -e1z / l1, n1z = e1x / l1, n2x = -e2z / l2, n2z = e2x / l2; let bx = n1x + n2x, bz = n1z + n2z; const bl = Math.hypot(bx, bz) || 1; const cs = Math.max(.5, (bx * n1x + bz * n1z) / bl);
        P2.push([x + bx / bl * ov / cs, z + bz / bl * ov / cs]);
      }
      const dr = ov * .7;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, a = [P2[i][0], ry - dr, P2[i][1]], c = [P2[j][0], ry - dr, P2[j][1]];
        const ra = near(a[0], a[2]), rb = near(c[0], c[2]), L = Math.hypot(c[0] - a[0], c[2] - a[2]) / 2.4, sv = Math.hypot(rise, 3) / 2.4;
        roofTri(roofs, a, c, rb, rc, [[0, 0], [L, 0], [L * .7, sv]], roofTile); if (ra !== rb) roofTri(roofs, a, rb, ra, rc, [[0, 0], [L * .7, sv], [L * .3, sv]], roofTile);
      }
      if (kind === BK.HOUSE && r > .4 && ridge.length === 2) walls.geo(new THREE.BoxGeometry(.6, 1.5, .9), mat4(ridge[0][0], ridge[0][1], ridge[0][2]), col, tileW === T.TIMBER ? T.RENDER : tileW);
    } else {
      const v2 = []; for (let i = 0; i < n; i++) v2.push(new THREE.Vector2(p[i * 2], p[i * 2 + 1]));
      let tris; try { tris = THREE.ShapeUtils.triangulateShape(v2, []); } catch { tris = []; }
      for (const [a, b2, c] of tris) roofTri(roofs, [p[a * 2], ry, p[a * 2 + 1]], [p[b2 * 2], ry, p[b2 * 2 + 1]], [p[c * 2], ry, p[c * 2 + 1]], rc, null, roofTile);
      if (flatTop && b.m2 > 400) for (let k = 0; k < Math.min(5, b.m2 / 500); k++) {
        const x = cx + (rnd() - .5) * (b.x1 - b.x0) * .5, z = cz + (rnd() - .5) * (b.z1 - b.z0) * .5;
        if (inPoly(x, z, p)) walls.geo(new THREE.BoxGeometry(2 + rnd() * 2, 1.2, 1.5 + rnd() * 2), mat4(x, ry + .6, z, rnd() * 3), tmp.set('#9ea3a6'), 0);
      }
    }
    b.top = ry + rise; b.eave = ry;
    // wheelie bins by the side of the house, a car on the drive
    if (kind === BK.HOUSE && b.face >= 0) {
      const i = b.face, j = (i + 1) % n, L = Math.hypot(p[j * 2] - p[i * 2], p[j * 2 + 1] - p[i * 2 + 1]) || 1, ux = (p[j * 2] - p[i * 2]) / L, uz = (p[j * 2 + 1] - p[i * 2 + 1]) / L;
      const end = doorAt < .5 ? 1 : 0, ex = p[(end ? j : i) * 2], ez = p[(end ? j : i) * 2 + 1], sgn = end ? 1 : -1;
      if (r > .2) for (let q = 0; q < (r > .6 ? 2 : 1); q++) { const bx = ex + ux * sgn * (.45 + q * .7) - uz * 0.6, bz = ez + uz * sgn * (.45 + q * .7) + ux * 0.6; bins.push([bx, H(bx, bz), bz, Math.atan2(-uz, ux), q ? '#3b5f8a' : E.bin]); }
      if (b.drive && rnd() < .62) {
        const [mx, mz, qx, qz, nx, nz] = b.drive, dl = Math.hypot(qx - mx, qz - mz);
        if (dl > 5.2) { const t = Math.min(3.2, dl - 2.4), x = mx + nx * t, z = mz + nz * t; parked.push([x, z, Math.atan2(nx, nz) + (rnd() < .5 ? Math.PI : 0), 'home']); }
      }
    }
  }
  const wa = wallAtlas();
  const wm = new THREE.Mesh(walls.build(), atlasMat(wa.t, 6, { envMapIntensity: .55 }, wa.glow, wa.rough)); wm.castShadow = wm.receiveShadow = true; scene.add(wm);
  const rm = new THREE.Mesh(roofs.build(), snowify(atlasMat(roofAtlas(), 2, { side: THREE.DoubleSide }), .9)); rm.castShadow = rm.receiveShadow = true; scene.add(rm);
  signMat = new THREE.MeshLambertMaterial({ map: sa.t, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, emissive: '#ffffff', emissiveMap: sa.t, emissiveIntensity: 0 });
  scene.add(new THREE.Mesh(signs.build(), signMat));
  scene.add(new THREE.Mesh(letters.build(), new THREE.MeshLambertMaterial({ vertexColors: true, map: la.t, alphaTest: .5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })));
}
let signMat;
function nearestHouseEstate(b) {
  let best = null, bd = 30; for (const o of bldGrid.near(b.cx, b.cz, 1)) if (o.est && Math.hypot(o.cx - b.cx, o.cz - b.cz) < bd) { bd = Math.hypot(o.cx - b.cx, o.cz - b.cz); best = o.est; }
  return best;
}

// ---------------------------------------------------------------- street furniture, walls and hedges
const wallGrid = new Grid();
function addWallSeg(x1, z1, x2, z2, r) { const s = { x1, z1, x2, z2, r }; wallGrid.add(s, Math.min(x1, x2) - r, Math.min(z1, z2) - r, Math.max(x1, x2) + r, Math.max(z1, z2) + r); }
function linear(gb, pts, w, h, col, top, collide = true) { // a low wall/hedge following the ground
  for (let i = 0; i < pts.length - 1; i++) {
    const [x1, z1] = pts[i], [x2, z2] = pts[i + 1], L = Math.hypot(x2 - x1, z2 - z1); if (L < .2) continue;
    const y1 = H(x1, z1), y2 = H(x2, z2), nx = -(z2 - z1) / L * w / 2, nz = (x2 - x1) / L * w / 2;
    const c = (x, z, y) => [x, y, z];
    const A = c(x1 + nx, z1 + nz, y1 - .3), Bq = c(x2 + nx, z2 + nz, y2 - .3), C = c(x2 + nx, z2 + nz, y2 + h), D = c(x1 + nx, z1 + nz, y1 + h);
    const A2 = c(x1 - nx, z1 - nz, y1 - .3), B2 = c(x2 - nx, z2 - nz, y2 - .3), C2 = c(x2 - nx, z2 - nz, y2 + h), D2 = c(x1 - nx, z1 - nz, y1 + h);
    gb.tri(A, C, Bq, col); gb.tri(A, D, C, col); gb.tri(A2, B2, C2, col); gb.tri(A2, C2, D2, col);
    gb.tri(D, D2, C2, top); gb.tri(D, C2, C, top);
    if (collide) addWallSeg(x1, z1, x2, z2, w / 2 + .05);
  }
}
function buildProps() {
  const gb = new GB(), c = new THREE.Color(), c2 = new THREE.Color();
  const stone = ['#8f8a80', '#9b968b', '#857f74'], hedge = ['#3d5a2c', '#46653a', '#4f6b36'];
  // drystone dykes and hedgerows along the country roads
  for (const r of W.roads) {
    const cl = W.cls[r[0]]; if (!(cl === 'unclassified' || cl === 'tertiary' || cl === 'secondary' || cl === 'track')) continue;
    const pts = resample(r, 2, 6); if (pts.length < 3) continue;
    const F = frames(pts), hw = W.width[cl] / 2, kind = rnd() < .65 ? 'dyke' : 'hedge';
    for (const side of [1, -1]) {
      let run = [];
      const flush = () => { if (run.length > 2) { if (kind === 'dyke') linear(gb, run, .55, 1.05, c.set(stone[(rnd() * 3) | 0]), c2.set('#77736b')); else linear(gb, run, 1.1, 1.5, c.set(hedge[(rnd() * 3) | 0]), c2.set('#4c6a37')); } run = []; };
      for (let i = 1; i < pts.length - 1; i++) {
        const x = pts[i][0] + F[i][2] * side * (hw + 2.2), z = pts[i][1] + F[i][3] * side * (hw + 2.2);
        let ok = bldGrid.near(x, z, 1).size === 0;
        if (ok) for (const s of roadGrid.near(x, z, 1)) if (s.rid !== undefined && s.cls !== cl && segDist(x, z, s)[0] < s.hw + 3) { ok = false; break; }
        if (ok) { const rr = nearestRoad(x, z, false, 1); if (rr && rr.edge < 1.2) ok = false; }
        if (ok && (pts[i][0] < B.x0 - 50 || pts[i][0] > B.x1 + 50)) ok = false;
        if (ok) run.push([x, z]); else flush();
      }
      flush();
    }
  }
  // mapped walls, hedges and fences
  for (const [cls, ...a] of W.infra.lines) {
    const pts = []; for (let i = 0; i < a.length; i += 2) pts.push([a[i], a[i + 1]]);
    if (cls === 'hedge') linear(gb, pts, 1.0, 1.6, c.set(hedge[(rnd() * 3) | 0]), c2.set('#4c6a37'));
    else if (cls === 'wall') linear(gb, pts, .4, 1.2, c.set(stone[0]), c2.set('#77736b'));
    else if (cls === 'fence') linear(gb, pts, .08, 1.3, c.set('#7a5c40'), c2.set('#6a4f37'));
  }
  // points
  const wires = [];
  const poles = W.infra.pts.filter(p => p[0] === 'power_pole');
  for (const [cls, x, z] of W.infra.pts) {
    const y = H(x, z), r = nearestRoad(x, z, true, 1);
    let ry = 0; if (r) { const [, qx, qz] = segDist(x, z, r.s); ry = Math.atan2(qx - x, qz - z); }
    if (cls === 'post_box') {
      gb.geo(new THREE.CylinderGeometry(.26, .28, 1.3, 14), mat4(x, y + .65, z), c.set('#c8102e'));
      gb.geo(new THREE.CylinderGeometry(.3, .3, .12, 14), mat4(x, y + 1.36, z), c.set('#c8102e'));
      gb.geo(new THREE.SphereGeometry(.27, 12, 6, 0, 6.3, 0, 1.6), mat4(x, y + 1.4, z), c.set('#c8102e'));
      gb.geo(new THREE.BoxGeometry(.3, .05, .05), mat4(x + Math.sin(ry) * .26, y + 1.05, z + Math.cos(ry) * .26, ry), c.set('#111'));
      gb.geo(new THREE.CylinderGeometry(.3, .32, .1, 14), mat4(x, y + .05, z), c.set('#1a1a1a'));
    } else if (cls === 'bus_stop') {
      const ux = Math.sin(ry), uz = Math.cos(ry), sx = x - ux * 1.2, sz = z - uz * 1.2, sy = H(sx, sz);
      gb.geo(new THREE.BoxGeometry(3.4, .12, 1.5), mat4(sx, sy + 2.45, sz, ry + Math.PI / 2), c.set('#2b3a46'));
      gb.geo(new THREE.BoxGeometry(3.3, 2.2, .06), mat4(sx - ux * .7, sy + 1.25, sz - uz * .7, ry + Math.PI / 2), c.set('#9fb3c1'));
      for (const s of [-1, 1]) gb.geo(new THREE.BoxGeometry(.08, 2.4, 1.4), mat4(sx + uz * s * 1.65, sy + 1.2, sz - ux * s * 1.65, ry + Math.PI / 2), c.set('#2b3a46'));
      gb.geo(new THREE.CylinderGeometry(.05, .05, 2.8, 6), mat4(x + uz * 2.4, y + 1.4, z - ux * 2.4), c.set('#3b3f44'));
      gb.geo(new THREE.CylinderGeometry(.3, .3, .06, 16), mat4(x + uz * 2.4, y + 2.7, z - ux * 2.4, ry, 1, 1, 1, Math.PI / 2), c.set('#d8202c'));
    } else if (cls === 'traffic_signals') {
      gb.geo(new THREE.CylinderGeometry(.07, .08, 3.2, 8), mat4(x, y + 1.6, z), c.set('#2a2c2e'));
      gb.geo(new THREE.BoxGeometry(.36, 1.0, .3), mat4(x, y + 3.2, z, ry), c.set('#1d1f21'));
      gb.geo(new THREE.SphereGeometry(.1, 8, 6), mat4(x + Math.sin(ry) * .16, y + 3.5, z + Math.cos(ry) * .16), c.set('#ff3b30'));
      gb.geo(new THREE.SphereGeometry(.1, 8, 6), mat4(x + Math.sin(ry) * .16, y + 2.9, z + Math.cos(ry) * .16), c.set('#3ddc84'));
    } else if (cls === 'power_pole') {
      gb.geo(new THREE.CylinderGeometry(.11, .15, 8.5, 7), mat4(x, y + 4.2, z), c.set('#5f4a36'));
      gb.geo(new THREE.BoxGeometry(1.4, .1, .1), mat4(x, y + 8.1, z, ry), c.set('#4a3a2a'));
      treeGrid.add({ x, z, r: .2 }, x, z, x, z);
    } else if (cls === 'power_tower') {
      for (const [a, b2] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) gb.geo(new THREE.BoxGeometry(.25, 26, .25), mat4(x + a * 1.3, y + 13, z + b2 * 1.3, 0, 1, 1, 1, b2 * .06, -a * .06), c.set('#8c9196'));
      gb.geo(new THREE.BoxGeometry(9, .3, .3), mat4(x, y + 22, z, ry), c.set('#8c9196')); gb.geo(new THREE.BoxGeometry(6, .3, .3), mat4(x, y + 25, z, ry), c.set('#8c9196'));
      treeGrid.add({ x, z, r: 1.8 }, x, z, x, z);
    } else if (cls === 'bench') {
      gb.geo(new THREE.BoxGeometry(1.6, .08, .45), mat4(x, y + .45, z, ry), c.set('#7a5a3c'));
      gb.geo(new THREE.BoxGeometry(1.6, .4, .06), mat4(x - Math.sin(ry) * .22, y + .7, z - Math.cos(ry) * .22, ry), c.set('#7a5a3c'));
    }
  }
  // overhead lines between nearby poles
  for (const [cls, ...a] of W.infra.lines) if (cls === 'minor_line' || cls === 'power_line') {
    const ht = cls === 'power_line' ? 22 : 8.1;
    for (let i = 0; i < a.length - 2; i += 2) {
      const x1 = a[i], z1 = a[i + 1], x2 = a[i + 2], z2 = a[i + 3], L = Math.hypot(x2 - x1, z2 - z1); if (L > 400) continue;
      for (const off of [-.6, .6]) {
        const nx = -(z2 - z1) / (L || 1) * off, nz = (x2 - x1) / (L || 1) * off;
        for (let k = 0; k < 8; k++) {
          const t0 = k / 8, t1 = (k + 1) / 8, sag = t => -Math.sin(t * Math.PI) * L * .015;
          const p0 = [x1 + (x2 - x1) * t0 + nx, 0, z1 + (z2 - z1) * t0 + nz], p1 = [x1 + (x2 - x1) * t1 + nx, 0, z1 + (z2 - z1) * t1 + nz];
          p0[1] = lerp(H(x1, z1), H(x2, z2), t0) + ht + sag(t0); p1[1] = lerp(H(x1, z1), H(x2, z2), t1) + ht + sag(t1);
          wires.push(...p0, ...p1);
        }
      }
    }
  }
  // front garden boundaries along the back of the pavement, by estate, with gaps for drives and paths
  const gap = new Grid();
  for (const b of binfo) {
    if (b.drive) { const [x1, z1, x2, z2] = b.drive; gap.add({ x1, z1, x2, z2, r: 1.9 }, Math.min(x1, x2) - 2, Math.min(z1, z2) - 2, Math.max(x1, x2) + 2, Math.max(z1, z2) + 2); }
    if (b.door && b.fq) { const [x1, z1] = b.door, [x2, z2] = b.fq; gap.add({ x1, z1, x2, z2, r: .8 }, Math.min(x1, x2) - 1, Math.min(z1, z2) - 1, Math.max(x1, x2) + 1, Math.max(z1, z2) + 1); }
  }
  const owner = (x, z) => { let best = null, bd = 24; for (const b of bldGrid.near(x, z, 1)) if (b.kind === BK.HOUSE) { const d = Math.hypot(b.cx - x, b.cz - z); if (d < bd) { bd = d; best = b; } } return best; };
  const STONE = { granite: '#a29d94', buff: '#d9c7a0', red: '#9a5a45', harl: '#d8d3c8', rough: '#cfc8b8', render: '#e2e0da' };
  for (const fr of frontRuns) {
    let run = [], style = null, est = null;
    const flush = () => {
      if (run.length > 1 && style) {
        if (style === 'hedge') linear(gb, run, .75, 1.05, c.set(hedge[(rnd() * 3) | 0]), c2.set('#4f6e3a'));
        else if (style === 'wall') { const col = STONE[est.two || est.main] || '#a29d94'; linear(gb, run, .3, .7, c.set(col), c2.set(col).multiplyScalar(.85)); }
        else linear(gb, run, .07, 1.0, c.set(est.dark ? '#5d6266' : '#7b5e43'), c2.set(est.dark ? '#4a4e52' : '#6a4f37'));
      }
      run = []; style = null;
    };
    for (let i = 0; i < fr.length - 1; i++) {
      const [x1, z1] = fr[i], [x2, z2] = fr[i + 1], L = Math.hypot(x2 - x1, z2 - z1), k = Math.max(1, Math.round(L / 1.5));
      for (let q = 0; q < k; q++) {
        const ta = q / k, tb = (q + 1) / k, ax = x1 + (x2 - x1) * ta, az = z1 + (z2 - z1) * ta, bx = x1 + (x2 - x1) * tb, bz = z1 + (z2 - z1) * tb, mx = (ax + bx) / 2, mz = (az + bz) / 2;
        const o = owner(mx, mz); let st = o && o.est.bound !== 'none' ? o.est.bound : null;
        if (st) for (const g of gap.near(mx, mz, 0)) if (segDist(mx, mz, g)[0] < g.r) { st = null; break; }
        if (st) for (const sg of roadGrid.near(mx, mz, 0)) if (segDist(mx, mz, sg)[0] < sg.hw + (DRIVE.has(sg.cls) ? 2.3 : .9)) { st = null; break; }
        if (st) for (const b of bldGrid.near(mx, mz, 0)) if (inPoly(mx, mz, b.p)) { st = null; break; }
        if (st !== style || (o && o.est !== est)) { flush(); style = st; est = o && o.est; }
        if (st) { if (!run.length) run.push([ax, az]); run.push([bx, bz]); }
      }
    }
    flush();
  }
  // wheelie bins
  if (bins.length) {
    const bg = new GB(), w = new THREE.Color('#ffffff');
    bg.geo(new THREE.BoxGeometry(.58, .95, .7), mat4(0, .55, 0), w); bg.geo(new THREE.BoxGeometry(.62, .06, .76), mat4(0, 1.05, .02), w.clone().multiplyScalar(.85));
    bg.geo(new THREE.CylinderGeometry(.1, .1, .64, 8).rotateZ(Math.PI / 2), mat4(0, .1, -.3), c.set('#222'));
    const im = new THREE.InstancedMesh(bg.build(), new THREE.MeshLambertMaterial({ vertexColors: true }), bins.length);
    bins.forEach(([x, y, z, ry, col], i) => { im.setMatrixAt(i, mat4(x, y, z, ry + (rnd() - .5) * .4)); im.setColorAt(i, c.set(col)); });
    im.castShadow = true; scene.add(im);
  }
  // trolley shelters in the supermarket car parks
  const shelters = [];
  for (const b of binfo) if (b.shop === 'super' || b.shop === 'warehouse') {
    let k = 0;
    for (const sp of W.infra.spaces) {
      if (k >= (b.shop === 'warehouse' ? 4 : 2)) break;
      const x = (sp[0] + sp[4]) / 2, z = (sp[1] + sp[5]) / 2, d = Math.hypot(x - b.cx, z - b.cz);
      if (d < 40 || d > 110 || rnd() > .04) continue;
      if (shelters.some(s => Math.hypot(s[0] - x, s[1] - z) < 25)) continue;
      shelters.push([x, z, Math.atan2(sp[2] - sp[0], sp[3] - sp[1]), sp]); k++;
    }
  }
  const usedBay = new Set(shelters.map(s => s[3]));
  for (const [x, z, ry] of shelters) {
    const y = H(x, z), ux = Math.sin(ry), uz = Math.cos(ry);
    gb.geo(new THREE.BoxGeometry(2.6, .08, 6.4), mat4(x, y + 2.3, z, ry + Math.PI / 2), c.set('#c9ccce'));
    for (const a of [-2.9, 2.9]) for (const s2 of [-1.1, 1.1]) gb.geo(new THREE.BoxGeometry(.08, 2.3, .08), mat4(x + ux * a + uz * s2, y + 1.15, z + uz * a - ux * s2), c.set('#7d8287'));
    gb.geo(new THREE.BoxGeometry(6.2, 1.4, .05), mat4(x - uz * 1.15, y + 1.3, z + ux * 1.15, ry), c.set('#a9bcc8'));
    for (let t = -2.4; t <= 2.4; t += .42) gb.geo(new THREE.BoxGeometry(.55, .55, .85), mat4(x + ux * t, y + .75, z + uz * t, ry + Math.PI / 2), c.set('#9aa0a6'));
    treeGrid.add({ x, z, r: 1.4 }, x, z, x, z); treeGrid.add({ x: x + ux * 2.2, z: z + uz * 2.2, r: 1.3 }, x, z, x, z); treeGrid.add({ x: x - ux * 2.2, z: z - uz * 2.2, r: 1.3 }, x, z, x, z);
  }
  // parked cars: on driveways and in most car park bays
  for (const sp of W.infra.spaces) {
    if (usedBay.has(sp) || sp.length < 8 || rnd() > .7) continue;
    const n = sp.length / 2; let x = 0, z = 0; for (let i = 0; i < n; i++) { x += sp[i * 2] / n; z += sp[i * 2 + 1] / n; }
    let lx = 0, lz = 0, lm = 0; for (let i = 0; i < n; i++) { const j = (i + 1) % n, dx = sp[j * 2] - sp[i * 2], dz = sp[j * 2 + 1] - sp[i * 2 + 1], L = Math.hypot(dx, dz); if (L > lm) { lm = L; lx = dx; lz = dz; } }
    if (lm < 3.5 || lm > 8) continue;
    parked.push([x, z, Math.atan2(lx, lz) + (rnd() < .5 ? Math.PI : 0)]);
  }
  // keep parked cars clear of the carriageway (a car on a short drive by a junction could poke into the road)
  parked.splice(0, parked.length, ...parked.filter(([x, z, , cat]) => { const r = nearestRoad(x, z, true); return !r || r.s.cls === 'service' || r.edge > (cat === 'home' ? 2.3 : 1.2); }));
  if (parked.length) {
    const byType = {}; for (const pc of parked) { const t = TYPELIST[(rnd() * TYPELIST.length) | 0]; (byType[t] = byType[t] || []).push(pc); }
    const bodyMat = new THREE.MeshPhysicalMaterial({ color: '#ffffff', metalness: .45, roughness: .32, clearcoat: 1, clearcoatRoughness: .05, envMapIntensity: 1.25 });
    // distant parked cars are simple low-poly shapes; the nearest ones swap to the full glossy models
    const lb = new GB(), dk = new THREE.Color('#1e252c'), wh = new THREE.Color('#ffffff');
    lb.geo(new THREE.BoxGeometry(1.74, .6, 4.15), mat4(0, .62, 0), wh); lb.geo(new THREE.CylinderGeometry(.78, 1.1, .52, 4, 1).rotateY(Math.PI / 4).scale(1, 1, 1.55), mat4(0, 1.17, -.2), dk);
    lb.geo(new THREE.BoxGeometry(1.5, .32, 3.4), mat4(0, .2, 0), dk);
    const low = new THREE.InstancedMesh(lb.build(), new THREE.MeshLambertMaterial({ vertexColors: true }), parked.length); low.castShadow = true; scene.add(low);
    parkLOD.low = low; let li = 0;
    for (const t in byType) {
      const L = byType[t], P = carModel(t), ims = {}, cap = Math.min(L.length, PARKHI);
      for (const [k, mat] of [['body', bodyMat], ['glass', CARMAT.glass], ['trim', CARMAT.trim], ['chrome', CARMAT.chrome]]) {
        const im = new THREE.InstancedMesh(P[k], mat, cap); im.castShadow = k === 'body'; im.count = 0; im.frustumCulled = false; ims[k] = im; scene.add(im);
      }
      parkLOD.types.push(ims);
      L.forEach(([x, z, ry, cat]) => {
        const fx = Math.sin(ry), fz = Math.cos(ry), y = Math.max(H(x + fx * 1.3, z + fz * 1.3), H(x - fx * 1.3, z - fz * 1.3)) + .12, M = mat4(x, y, z, ry);
        const col = new THREE.Color(PARKCOLS[(rnd() * PARKCOLS.length) | 0]);
        low.setMatrixAt(li, M); low.setColorAt(li, col);
        const circ = [];
        for (const o of [-1.15, 1.15]) { const t = { x: x + fx * o, z: z + fz * o, r: .95 }; circ.push(t); treeGrid.add(t, t.x, t.z, t.x, t.z); }
        parkSlots.push({ ims, li: li++, M, col, x, z, cat: cat || lotCat(x, z), r: rnd(), on: true, hi: false, circ });
      });
    }
  }
  const m = new THREE.Mesh(gb.build(), new THREE.MeshLambertMaterial({ vertexColors: true })); m.castShadow = true; m.receiveShadow = true; scene.add(m);
  const wg = new THREE.BufferGeometry(); wg.setAttribute('position', new THREE.Float32BufferAttribute(wires, 3));
  scene.add(new THREE.LineSegments(wg, new THREE.LineBasicMaterial({ color: '#2a2a2a', transparent: true, opacity: .7 })));
  // Brimmond Hill's transmitter masts
  const bh = W.hills.find(h => h.n === 'Brimmond Hill');
  if (bh) {
    const mg = new GB(), y = H(bh.x, bh.z);
    for (const [ox, oz, ht] of [[0, 0, 72], [40, 25, 45]]) {
      for (let s = 0; s < ht; s += 12) mg.geo(new THREE.CylinderGeometry(.8 - s / ht * .5, .9 - s / ht * .5, 12, 3), mat4(bh.x + ox, y + s + 6, bh.z + oz), c.set(Math.floor(s / 12) % 2 ? '#d8d8d4' : '#c63d32'));
      mg.geo(new THREE.BoxGeometry(6, 3.2, 4), mat4(bh.x + ox + 6, y + 1.6, bh.z + oz + 5), c.set('#9aa09d'));
    }
    const mm = new THREE.Mesh(mg.build(), new THREE.MeshLambertMaterial({ vertexColors: true })); mm.castShadow = true; scene.add(mm);
  }
}

// ---------------------------------------------------------------- trees
// smooth, lumpy tree shapes with their own shading: darker underneath, lighter where the sun catches the top
const hash3 = (x, y, z) => { const v = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453; return v - Math.floor(v); };
function vnoise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), xf = x - xi, yf = y - yi, zf = z - zi, s = t => t * t * (3 - 2 * t);
  const u = s(xf), v = s(yf), w = s(zf), h = (a, b, c) => hash3(xi + a, yi + b, zi + c);
  return lerp(lerp(lerp(h(0, 0, 0), h(1, 0, 0), u), lerp(h(0, 1, 0), h(1, 1, 0), u), v), lerp(lerp(h(0, 0, 1), h(1, 0, 1), u), lerp(h(0, 1, 1), h(1, 1, 1), u), v), w);
}
function shadedPart(mb, geo, m, col, o = {}) { // copies a part into an MB with per-vertex shading and optional lumpiness
  const g = geo.index ? geo.toNonIndexed() : geo.clone(); g.applyMatrix4(m);
  const P = g.attributes.position.array, cnt = P.length / 3, c = new THREE.Vector3().setFromMatrixPosition(m);
  let y0 = 1e9, y1 = -1e9; for (let k = 0; k < cnt; k++) { y0 = Math.min(y0, P[k * 3 + 1]); y1 = Math.max(y1, P[k * 3 + 1]); }
  const N = new Float32Array(P.length), base = mb.p.length / 3;
  for (let k = 0; k < cnt; k++) {
    let x = P[k * 3], y = P[k * 3 + 1], z = P[k * 3 + 2], dx = x - c.x, dy = y - c.y, dz = z - c.z, L = Math.hypot(dx, dy, dz) || 1;
    if (o.lump) { const f = 1 + (vnoise(x * o.freq, y * o.freq, z * o.freq) - .5) * o.lump; x = c.x + dx * f; y = c.y + dy * f; z = c.z + dz * f; }
    if (o.radialNormal) { mb.n.push(dx / L, dy / L, dz / L); } else { const gn = g.attributes.normal.array; mb.n.push(gn[k * 3], gn[k * 3 + 1], gn[k * 3 + 2]); }
    mb.p.push(x, y, z);
    const t = (y - y0) / (y1 - y0 || 1), sh = (o.dark ?? .58) + (1 - (o.dark ?? .58)) * t + (hash3(x, y, z) - .5) * (o.jit ?? .14);
    mb.c.push(col.r * sh, col.g * sh, col.b * sh);
    mb.i.push(base + k);
  }
}
function treeGeos(hi) {
  const con = new MB(), brd = new MB(), trunk = new THREE.Color('#5a4433'), C = c => new THREE.Color(c);
  const seg = hi ? 2 : 1, lumps = hi ? 6 : 3;
  shadedPart(con, new THREE.CylinderGeometry(.16, .3, 3, hi ? 8 : 6), mat4(0, 1.5, 0), trunk, { dark: .7 });
  const tiers = hi ? 7 : 3;
  for (let k = 0; k < tiers; k++) {
    const t = k / (tiers - 1), r = lerp(2.6, .7, t), h = lerp(3.2, 2.2, t), y = lerp(3.2, 8.6, t);
    shadedPart(con, new THREE.ConeGeometry(r, h, hi ? 14 : 8, 1), mat4(0, y, 0, k * .7), C(k % 2 ? '#3d5e36' : '#43663a'), { dark: .3, jit: .2, lump: hi ? .35 : 0, freq: 1.6, radialNormal: true });
  }
  shadedPart(brd, new THREE.CylinderGeometry(.18, .34, 3.4, hi ? 8 : 6), mat4(0, 1.7, 0), trunk, { dark: .7 });
  if (hi) for (const [rz, ry] of [[.7, 0], [-.6, 2], [.5, 4]]) shadedPart(brd, new THREE.CylinderGeometry(.06, .12, 2.2, 6), mat4(Math.cos(ry) * .5, 3.4, Math.sin(ry) * .5, ry, 1, 1, 1, 0, rz), trunk, { dark: .7 });
  const blobs = [[0, 4.9, 0, 2.5], [1.3, 5.5, .6, 1.8], [-1.2, 5.3, -.5, 1.7], [.3, 6.4, -.9, 1.5], [-.6, 6.2, 1, 1.5], [1, 4.3, -1.2, 1.4], [-1.1, 4.2, 1.1, 1.4]].slice(0, lumps);
  const leaf = ['#4f6d36', '#5b7a3c', '#567538', '#4a6833', '#5e7d3e', '#52703a', '#58773b'];
  blobs.forEach(([x, y, z, r], k) => shadedPart(brd, new THREE.IcosahedronGeometry(r, seg), mat4(x, y, z, k), C(leaf[k]), { dark: .42, jit: .22, lump: hi ? .5 : .25, freq: hi ? 1.1 : .8, radialNormal: true }));
  return [con.build(), brd.build()];
}
function leafMat() { // leafy speckle from the detail texture, mapped in world space so no UVs are needed
  const m = new THREE.MeshLambertMaterial({ vertexColors: true }), det = TREEDET || (TREEDET = detailTex());
  m.onBeforeCompile = sh => {
    sh.uniforms.leafTex = { value: det };
    sh.vertexShader = 'varying vec3 vLW; varying vec3 vLN;\n' + sh.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
      mat4 lm = modelMatrix; 
      #ifdef USE_INSTANCING
        lm = modelMatrix * instanceMatrix;
      #endif
      vLW = (lm * vec4(transformed, 1.0)).xyz; vLN = normalize(mat3(lm) * objectNormal);`);
    sh.fragmentShader = 'uniform sampler2D leafTex; varying vec3 vLW; varying vec3 vLN;\n' + sh.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
      { vec3 bw = pow(abs(vLN), vec3(4.0)); bw /= (bw.x + bw.y + bw.z);
        float lv = texture2D(leafTex, vLW.zy * 0.45).r * bw.x + texture2D(leafTex, vLW.xz * 0.45).r * bw.y + texture2D(leafTex, vLW.xy * 0.45).r * bw.z;
        float lv2 = texture2D(leafTex, vLW.xz * 0.11 + vLW.y * 0.07).g;
        diffuseColor.rgb *= mix(0.62, 1.15, smoothstep(0.66, 1.0, lv)) * mix(0.9, 1.08, lv2); }`);
  };
  snowify(m, .55); m.customProgramCacheKey = () => 'leafsnow'; return m;
}
let TREEDET = null;
const treeLOD = { list: [], near: new Set(), t: 0 };
function buildTrees() {
  const C = [], Bl = [];
  const ok = (x, z) => {
    const r = nearestRoad(x, z, false); if (r && r.edge < 2.6) return false;
    for (const b of bldGrid.near(x, z, 0)) if (x > b.x0 - 2.5 && x < b.x1 + 2.5 && z > b.z0 - 2.5 && z < b.z1 + 2.5) return false;
    return true;
  };
  const scatter = (poly, start, every, conifer, cap) => {
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let i = start; i < poly.length; i += 2) { x0 = Math.min(x0, poly[i]); x1 = Math.max(x1, poly[i]); z0 = Math.min(z0, poly[i + 1]); z1 = Math.max(z1, poly[i + 1]); }
    const ring = poly.slice(start), area = (x1 - x0) * (z1 - z0), n = Math.min(cap, area / every);
    for (let k = 0; k < n; k++) {
      const x = x0 + rnd() * (x1 - x0), z = z0 + rnd() * (z1 - z0);
      if (!inPoly(x, z, ring) || !ok(x, z)) continue;
      (rnd() < conifer ? C : Bl).push([x, z]);
    }
  };
  for (const a of W.areas) {
    if (a[0] === 'wood') scatter(a, 1, 80, .75, 3000);
    else if (a[0] === 'park' || a[0] === 'moss') scatter(a, 1, 450, .3, 300);
    else if (a[0] === 'rough') scatter(a, 1, 650, .5, 300);
  }
  for (const b of binfo) if (b.kind === BK.HOUSE && rnd() < .4) {
    const a = rnd() * 6.28, d = 8 + rnd() * 6, x = b.cx + Math.cos(a) * d, z = b.cz + Math.sin(a) * d;
    if (ok(x, z)) (rnd() < .15 ? C : Bl).push([x, z]);
  }
  for (const s of segs) if ((s.cls === 'unclassified' || s.cls === 'track') && rnd() < .25) {
    const t = rnd(), side = rnd() < .5 ? 1 : -1, dx = s.x2 - s.x1, dz = s.z2 - s.z1, L = Math.hypot(dx, dz) || 1;
    const x = s.x1 + dx * t + dz / L * side * (s.hw + 4.5), z = s.z1 + dz * t - dx / L * side * (s.hw + 4.5);
    if (ok(x, z)) Bl.push([x, z]);
  }
  const tc = new THREE.Color(), lo = treeGeos(false), hiG = treeGeos(true), mat = leafMat(), HIN = isTouch ? 110 : 260;
  [[C, 0], [Bl, 1]].forEach(([list, k]) => {
    if (!list.length) return;
    const im = new THREE.InstancedMesh(lo[k], mat, list.length), hm = new THREE.InstancedMesh(hiG[k], mat, HIN);
    const kind = { lo: im, hi: hm, items: [], free: [] };
    list.forEach(([x, z], i) => {
      const s = .7 + rnd() * .65, M = mat4(x, H(x, z) - .2, z, rnd() * 6.28, s, s * (.85 + rnd() * .35), s);
      im.setMatrixAt(i, M); im.setColorAt(i, tc.setHSL(.25 + rnd() * .06, .25 + rnd() * .2, .62 + rnd() * .3));
      kind.items.push({ i, x, z, M, col: tc.clone(), slot: -1 });
      treeGrid.add({ x, z, r: .45 * s }, x, z, x, z);
    });
    for (let q = 0; q < HIN; q++) { hm.setMatrixAt(q, HID); hm.setColorAt(q, tc.set('#ffffff')); kind.free.push(q); }
    for (const m of [im, hm]) { m.castShadow = true; m.receiveShadow = true; scene.add(m); }
    hm.frustumCulled = false; kind.grid = new Grid(); kind.items.forEach(t => kind.grid.add(t, t.x, t.z, t.x, t.z));
    treeLOD.list.push(kind);
  });
  return C.length + Bl.length;
}

function updateParkLOD(dt) {
  parkLOD.t -= dt; if (parkLOD.t > 0 || !parkLOD.low) return; parkLOD.t = .5;
  const cx = camera.position.x, cz = camera.position.z, R = isTouch ? 60 : 90, low = parkLOD.low, n = new Map();
  const near = parkSlots.filter(s => s.on && Math.abs(s.x - cx) < R && Math.abs(s.z - cz) < R).map(s => [Math.hypot(s.x - cx, s.z - cz), s]).filter(a => a[0] < R).sort((a, b) => a[0] - b[0]);
  const hiSet = new Set();
  for (const [, s] of near) { const k = n.get(s.ims) || 0; if (k >= s.ims.body.instanceMatrix.count) continue; n.set(s.ims, k + 1); hiSet.add(s); for (const m in s.ims) s.ims[m].setMatrixAt(k, s.M); s.ims.body.setColorAt(k, s.col); }
  for (const ims of parkLOD.types) { const k = n.get(ims) || 0; for (const m in ims) { ims[m].count = k; ims[m].instanceMatrix.needsUpdate = true; } if (ims.body.instanceColor) ims.body.instanceColor.needsUpdate = true; }
  for (const s of parkSlots) { const show = s.on && !hiSet.has(s); low.setMatrixAt(s.li, show ? s.M : HID); }
  low.instanceMatrix.needsUpdate = true;
}
function updateHeadlights() { // the beam on the road ahead of the car or the bike
  if (!headRig.g) return;
  const k = headRig.k, on = k > .05 && !gullOn && !rail.riding && running; headRig.g.visible = on; if (!on) { headL.intensity = 0; return; }
  const b = bike.on, fx = Math.sin(player.h), fz = Math.cos(player.h), L = b ? 9 : 17, W2 = b ? 4.5 : 9;
  const y0 = b ? H(player.x, player.z) : player.y, ya = H(player.x + fx * L * .6, player.z + fz * L * .6);
  headRig.g.position.set(player.x, y0, player.z); headRig.g.rotation.set(0, player.h, 0);
  headL.position.set(0, b ? 1.0 : .8, b ? .6 : 2.0); headL.target.position.set(0, b ? -2 : -1, b ? 18 : 30);
  headL.intensity = k * (b ? 110 : 260); headL.angle = b ? .5 : .6; headL.distance = b ? 45 : 80;
  const pitch = Math.atan2(ya - y0, L * .6);
  headRig.pool.position.set(0, (b ? .25 : .3) + Math.sin(pitch) * L * .5 * 0, (b ? .6 : 2) + L / 2); headRig.pool.rotation.set(-pitch, 0, 0);
  headRig.pool.position.y += Math.tan(pitch) * ((b ? .6 : 2) + L / 2);
  headRig.pool.scale.set(W2, 1, L); headRig.pool.material.opacity = k * (b ? .4 : .6);
}
function updateTreeLOD(dt) { // swap the nearest trees for detailed ones
  treeLOD.t -= dt; if (treeLOD.t > 0 || !treeLOD.list.length) return; treeLOD.t = .6;
  const cx = camera.position.x, cz = camera.position.z, R = isTouch ? 90 : 130;
  for (const k of treeLOD.list) {
    const want = [...k.grid.near(cx, cz, Math.ceil(R / CELL))].filter(t => Math.hypot(t.x - cx, t.z - cz) < R).sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz));
    const keep = new Set(want.slice(0, k.free.length + k.items.filter(t => t.slot >= 0).length));
    for (const t of k.items) if (t.slot >= 0 && !keep.has(t)) { k.hi.setMatrixAt(t.slot, HID); k.free.push(t.slot); t.slot = -1; k.lo.setMatrixAt(t.i, t.M); }
    for (const t of keep) if (t.slot < 0 && k.free.length) { t.slot = k.free.pop(); k.hi.setMatrixAt(t.slot, t.M); k.hi.setColorAt(t.slot, t.col); k.lo.setMatrixAt(t.i, HID); }
    k.hi.instanceMatrix.needsUpdate = true; if (k.hi.instanceColor) k.hi.instanceColor.needsUpdate = true; k.lo.instanceMatrix.needsUpdate = true;
  }
}

// ---------------------------------------------------------------- the Westhill monorail: an elevated loop round town
const RAIL_STOPS = ['Westhill Shopping Centre', 'Westhill Academy', 'Crombie School', 'Westdyke Leisure Centre', 'Westhill Industrial Estate', 'Costco', 'Arnhall Business Park', 'Tesco'];
const RAILNAME = { 'Westhill Shopping Centre': 'Shopping Centre', 'Westhill Academy': 'Academy', 'Crombie School': 'Crombie', 'Westdyke Leisure Centre': 'Westdyke', 'Westhill Industrial Estate': 'Industrial Estate', 'Costco': 'Costco', 'Arnhall Business Park': 'Arnhall', 'Tesco': 'Tesco' };
const rail = { ok: false, px: [], py: [], pz: [], cum: [], len: 0, stations: [], cars: [], s: 0, v: 0, mode: 'run', dwell: 0, next: 0, wait: -1, riding: false, getOff: false, lock: -1, cam: 0, glass: null, zoneT: 0 };
const CARLEN = 11, CARGAP = .6;
function railAt(s) { // position and heading at distance s round the loop
  const L = rail.len; s = ((s % L) + L) % L;
  let lo = 0, hi = rail.cum.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (rail.cum[m] <= s) lo = m; else hi = m; }
  const t = (s - rail.cum[lo]) / (rail.cum[hi] - rail.cum[lo] || 1);
  return [lerp(rail.px[lo], rail.px[hi], t), lerp(rail.py[lo], rail.py[hi], t), lerp(rail.pz[lo], rail.pz[hi], t)];
}
function railFrame(s) { const a = railAt(s - 2), b = railAt(s + 2), dx = b[0] - a[0], dz = b[2] - a[2], L = Math.hypot(dx, dz) || 1; return { p: railAt(s), h: Math.atan2(dx, dz), pitch: Math.atan2(a[1] - b[1], L), tx: dx / L, tz: dz / L }; }
function buildRail() {
  // 1. stations in order round the town, joined by roads (main roads preferred, no road used twice)
  const st = RAIL_STOPS.map(n => W.places.find(p => p.n === n)).filter(Boolean);
  if (st.length < 3) return;
  const cx = st.reduce((a, p) => a + p.x, 0) / st.length, cz = st.reduce((a, p) => a + p.z, 0) / st.length;
  st.sort((a, b) => Math.atan2(a.x - cx, a.z - cz) - Math.atan2(b.x - cx, b.z - cz));
  const used = new Set(), mainK = { trunk: 1, primary: 1, secondary: 1, tertiary: 1.1, unclassified: 1.6, residential: 2.4, living_street: 3, service: 5, track: 8 };
  const cost = (e, ei) => e.len * (mainK[e.cls] || 3) * (used.has(ei) ? 6 : 1);
  let pts = [], stIdx = [];
  for (let k = 0; k < st.length; k++) {
    const a = nearestNode(st[k].x, st[k].z), b = nearestNode(st[(k + 1) % st.length].x, st[(k + 1) % st.length].z);
    const r = route(a, b, cost, used); if (!r) return;
    stIdx.push(pts.length); pts.push(...r);
  }
  // 2. resample, then smooth hard so the track sweeps round corners and roundabouts
  const rs = [], rsSt = []; let carry = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length]; if (stIdx.includes(i)) rsSt.push(rs.length);
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]); let d = carry;
    while (d < L) { rs.push([a[0] + (b[0] - a[0]) * d / L, a[1] + (b[1] - a[1]) * d / L]); d += 4; }
    carry = d - L;
  }
  const n = rs.length; let P = rs.map(p => [...p]);
  for (let it = 0; it < 90; it++) { const Q = P.map(p => [...p]); for (let i = 0; i < n; i++) { const a = P[(i - 1 + n) % n], b = P[(i + 1) % n]; Q[i][0] = P[i][0] * .5 + (a[0] + b[0]) * .25; Q[i][1] = P[i][1] * .5 + (a[1] + b[1]) * .25; } P = Q; }
  // 3. height: well above the ground, and over any roofs it crosses, with gentle slopes
  let Y = P.map(([x, z]) => { const b = bldAt(x, z); return Math.max(H(x, z) + 8.5, b ? roofAt(b, x, z) + 3 : 0); });
  for (let pass = 0; pass < 3; pass++) { for (let i = 1; i < n * 2; i++) { const k = i % n, j = (i - 1) % n; Y[k] = Math.max(Y[k], Y[j] - .2); } for (let i = n * 2 - 2; i >= 0; i--) { const k = i % n, j = (i + 1) % n; Y[k] = Math.max(Y[k], Y[j] - .2); } }
  for (let it = 0; it < 30; it++) { const Z = Y.slice(); for (let i = 0; i < n; i++) Z[i] = Math.max(Y[i], (Y[(i - 1 + n) % n] + Y[i] * 2 + Y[(i + 1) % n]) / 4); Y = Z; }
  rail.px = P.map(p => p[0]).concat(P[0][0]); rail.pz = P.map(p => p[1]).concat(P[0][1]); rail.py = Y.concat(Y[0]);
  rail.cum = [0]; for (let i = 1; i < rail.px.length; i++) rail.cum.push(rail.cum[i - 1] + Math.hypot(rail.px[i] - rail.px[i - 1], rail.pz[i] - rail.pz[i - 1]));
  rail.len = rail.cum[rail.cum.length - 1];
  // 4. the concrete beam and its pillars
  const beam = [], C = c => new THREE.Color(c), mb = new MB();
  const sec = [[-.5, 0], [.5, 0], [.5, -1.1], [.35, -1.35], [-.35, -1.35], [-.5, -1.1]];
  const ring = i => { const k = Math.min(i, rail.px.length - 1), a = Math.max(0, k - 1), b = Math.min(rail.px.length - 1, k + 1), dx = rail.px[b] - rail.px[a], dz = rail.pz[b] - rail.pz[a], L = Math.hypot(dx, dz) || 1, sx = -dz / L, sz = dx / L; return sec.map(([u, v]) => [rail.px[k] + sx * u, rail.py[k] + v, rail.pz[k] + sz * u]); };
  let prev = ring(0);
  for (let i = 1; i < rail.px.length; i++) { const cur = ring(i); for (let q = 0; q < sec.length; q++) { const q2 = (q + 1) % sec.length; beam.push(...prev[q], ...prev[q2], ...cur[q2], ...prev[q], ...cur[q2], ...cur[q]); } prev = cur; }
  const free = (x, z) => !bldAt(x, z) && !(nearestRoad(x, z, true, 1)?.edge < 1.2);
  for (let s = 0; s < rail.len; s += 26) {
    const f = railFrame(s), [x, y, z] = f.p, sx = -f.tz, sz = f.tx;
    let ox = null;
    for (const o of [0, 5.5, -5.5, 8, -8]) if (free(x + sx * o, z + sz * o)) { ox = o; break; }
    if (ox === null) continue;
    const bx = x + sx * ox, bz = z + sz * ox, gy = H(bx, bz), top = y - 1.35;
    if (top - gy < 2) continue;
    mb.add(new THREE.CylinderGeometry(.55, .7, top - gy + .3, 10), mat4(bx, (top + gy) / 2, bz), C('#bdb9b1'));
    if (ox) mb.add(new THREE.BoxGeometry(Math.abs(ox) + 1.2, .9, 1.1), mat4(x + sx * ox / 2, top - .2, z + sz * ox / 2, Math.atan2(sx, sz) + Math.PI / 2), C('#bdb9b1'));
    else mb.add(new THREE.BoxGeometry(1.6, .5, 1.6), mat4(bx, top - .1, bz, f.h), C('#bdb9b1'));
    addWallSeg(bx, bz, bx, bz, .8);
  }
  // 5. stations: platform, canopy, a stair tower down to the road, and a stop to wait at
  const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.Float32BufferAttribute(beam, 3)); sg.computeVertexNormals();
  const bm = new THREE.Mesh(sg, new THREE.MeshStandardMaterial({ color: '#d2cec6', roughness: .85 })); bm.castShadow = bm.receiveShadow = true; scene.add(bm);
  const ringGeo = new THREE.RingGeometry(6.2, 7.4, 40).rotateX(-Math.PI / 2), ringMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#b26bff').multiplyScalar(1.4), transparent: true, opacity: .85, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
  rsSt.forEach((ri, k) => {
    const s0 = rail.cum[Math.min(ri, rail.cum.length - 1)], f = railFrame(s0), [x, y, z] = f.p, sx = -f.tz, sz = f.tx, name = RAILNAME[st[k].n] || st[k].n;
    let side = 1; if (bldAt(x + sx * 4, z + sz * 4) || bldAt(x + sx * 4 + f.tx * 15, z + sz * 4 + f.tz * 15)) side = -1;
    const px = x + sx * side * 3, pz = z + sz * side * 3, ry = f.h;
    mb.add(new THREE.BoxGeometry(3, .35, 38), mat4(px, y - .45, pz, ry), C('#9c9890'));
    mb.add(new THREE.BoxGeometry(3.4, .12, 36), mat4(x + sx * side * 3.3, y + 3.4, z + sz * side * 3.3, ry), C('#3a3f46'));
    mb.add(new THREE.BoxGeometry(.06, 1.1, 38), mat4(px + sx * side * 1.5, y + .2, pz + sz * side * 1.5, ry), C('#9fb6c8'));
    for (const o of [-16, -8, 0, 8, 16]) mb.add(new THREE.CylinderGeometry(.08, .08, 3.6, 8), mat4(px + sx * side * 1.3 + f.tx * o, y + 1.6, pz + sz * side * 1.3 + f.tz * o), C('#3a3f46'));
    mb.add(new THREE.BoxGeometry(2.6, .05, 36), mat4(px - sx * side * .2, y - .26, pz - sz * side * .2, ry), C('#e8b21a')); // yellow line
    // stair tower at the quieter end, down to the ground near the road
    let tower = null;
    for (const e of [20, -20, 24, -24]) { const tx = px + f.tx * e + sx * side * 1.5, tz = pz + f.tz * e + sz * side * 1.5; if (free(tx, tz)) { tower = [tx, tz]; break; } }
    let gx = px, gz = pz;
    if (tower) {
      const [tx, tz] = tower, gy = H(tx, tz), h2 = y - gy;
      mb.add(new THREE.BoxGeometry(3.4, h2 + 3.6, 3.4), mat4(tx, gy + (h2 + 3.6) / 2, tz, ry), C('#5b6670'));
      mb.add(new THREE.BoxGeometry(3.5, h2 + 3.2, 2.2), mat4(tx, gy + (h2 + 3.2) / 2 - .2, tz, ry), C('#86a6bd'));
      for (const [a, b] of [[-1.7, -1.7], [1.7, -1.7], [1.7, 1.7], [-1.7, 1.7]]) addWallSeg(tx + a, tz + b, tx + a, tz + b, 1.2);
      gx = tx; gz = tz;
    }
    const rr = nearestRoad(gx, gz, true, 4); let zx = gx, zz = gz, zh = ry;
    if (rr) { const [, qx, qz] = segDist(gx, gz, rr.s); zx = qx; zz = qz; zh = Math.atan2(rr.s.x2 - rr.s.x1, rr.s.z2 - rr.s.z1); }
    const zone = new THREE.Mesh(ringGeo, ringMat); zone.position.set(zx, H(zx, zz) + .35, zz); zone.renderOrder = 2; scene.add(zone);
    const lab = labelSprite(`Monorail · ${name}`); lab.position.set(px, y + 6.5, pz); scene.add(lab); labels.push(lab);
    rail.stations.push({ name, s: s0, x: zx, z: zz, h: zh, zone });
  });
  rail.stations.sort((a, b) => a.s - b.s);
  const sm = new THREE.Mesh(mb.build(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .7 })); sm.castShadow = sm.receiveShadow = true; scene.add(sm);
  // 6. the train: three sleek cars with a purple stripe
  rail.glass = CARMAT.glass.clone(); rail.glass.emissive = new THREE.Color('#ffe2b0'); rail.glass.emissiveIntensity = 0;
  const white = paint('#f2f2ef'), stripe = new THREE.MeshStandardMaterial({ color: '#6a2c91', roughness: .4, metalness: .2 }), dark = new THREE.MeshStandardMaterial({ color: '#2a2d31', roughness: .7 });
  for (let k = 0; k < 3; k++) {
    const nose = k === 0 ? 1 : 0, tail = k === 2 ? 1 : 0, zs = [], rb = [], rg = [], hl = CARLEN / 2;
    for (let q = 0; q <= 30; q++) {
      const zz = -hl + CARLEN * q / 30, fN = nose ? Math.max(0, (zz - (hl - 3.2)) / 3.2) : 0, fT = tail ? Math.max(0, (-hl + 3.2 - zz) / 3.2) : 0, f = Math.max(fN, fT), e = 1 - Math.sqrt(1 - f * f) * .0 - f * f;
      const hw = 1.45 * (1 - .35 * f * f), top = 2.5 - 1.5 * f * f, bot = -1.15 + .5 * f * f;
      zs.push(zz); rb.push(section(hw, hw - .18, bot, top, .25, .55, .05));
      rg.push(section(hw + .015, hw - .17, .95 - .2 * f, Math.max(1.0 - .2 * f, top - .32 - .2 * f), .02, .4));
    }
    const body = new MB(), gl = new MB(); for (const g of loft(rb, zs)) body.add(g); for (const g of loft(rg, zs.map(z => z * .985))) gl.add(g);
    const grp = new THREE.Group(), bmesh = new THREE.Mesh(body.build(), white), gmesh = new THREE.Mesh(gl.build(), rail.glass); bmesh.castShadow = true;
    grp.add(bmesh, gmesh);
    for (const s2 of [-1, 1]) { const sb = new THREE.Mesh(new THREE.BoxGeometry(.04, .32, CARLEN - (nose || tail ? 3.4 : .6)), stripe); sb.position.set(s2 * 1.44, .5, (tail - nose) * 1.4); grp.add(sb);
      for (const dz of [-2.6, 2.6]) { const d = new THREE.Mesh(new THREE.BoxGeometry(.05, 1.9, 1.3), dark); d.position.set(s2 * 1.43, .55, dz + (tail - nose) * .6); grp.add(d); } }
    const skirt = new THREE.Mesh(new THREE.BoxGeometry(2.4, .5, CARLEN - 1), dark); skirt.position.y = -.9; grp.add(skirt);
    if (nose) for (const s2 of [-.75, .75]) { const l = new THREE.Mesh(new THREE.SphereGeometry(.14, 10, 8), CARMAT.lamp); l.position.set(s2, .1, hl - .25); grp.add(l); }
    scene.add(grp); rail.cars.push(grp);
  }
  rail.s = rail.stations[0].s + CARLEN * 1.5; rail.next = 1 % rail.stations.length; rail.mode = 'dwell'; rail.dwell = 6; rail.ok = true;
}
function stopS(st) { return st.s + CARLEN * 1.5 + CARGAP; } // where the train front halts so the middle car sits at the platform
function updateRail(dt) {
  if (!rail.ok) return;
  const S = rail.stations, L = rail.len, ahead = s => ((s - rail.s) % L + L) % L;
  // which stop are we heading for? Express to a waiting passenger, otherwise every stop
  if (rail.mode === 'dwell') {
    rail.dwell -= dt;
    const here = S[(rail.next - 1 + S.length) % S.length];
    if (rail.wait >= 0 && S[rail.wait] === here && !rail.riding) boardTrain(here);
    if (rail.riding && rail.getOff && rail.dwell < 5) { alightTrain(here); }
    if (rail.dwell <= 0) rail.mode = 'run';
  } else {
    let target = rail.next;
    if (rail.wait >= 0 && !rail.riding) target = rail.wait;
    const d = ahead(stopS(S[target])), vmax = rail.wait >= 0 && !rail.riding ? 42 : 21;
    const want = Math.min(vmax, Math.sqrt(2 * 1.1 * Math.max(0, d - .3)) + .3);
    rail.v += clamp(want - rail.v, -2.5 * dt, 1.4 * dt);
    const step = Math.min(rail.v * dt, d);
    rail.s = (rail.s + step) % L;
    if (d - step < .05 && rail.v < 1.2) {
      rail.v = 0; rail.mode = 'dwell'; rail.dwell = 9; rail.next = (target + 1) % S.length;
      if (rail.riding) { chime(); toast(S[target].name, rail.getOff ? 'Mind the gap as you get off' : `Next stop: ${S[rail.next].name}`); }
    }
  }
  rail.cars.forEach((c, k) => { const f = railFrame(rail.s - CARLEN / 2 - k * (CARLEN + CARGAP)); c.position.set(f.p[0], f.p[1] + .05, f.p[2]); c.rotation.set(f.pitch, f.h, 0, 'YXZ'); });
  // waiting at a stop, riding along
  const canUse = state.screen === 'drive' && state.mode === 'free' && !gullOn;
  for (const s of S) s.zone.visible = canUse && !rail.riding;
  if (!canUse) { if (rail.wait >= 0 && !rail.riding) rail.wait = -1; return; }
  if (!rail.hinted && (rail.hintT = (rail.hintT || 0) + dt) > 5) { rail.hinted = true; toast('New: the Westhill Monorail', 'Stop in a purple ring at any station to catch the train'); }
  const kh = rail.riding ? '<b>F</b> get off at next stop · <b>C</b> change view · <b>M</b> map · <b>T</b> time · <b>Y</b> weather · <b>X</b> Christmas · <b>Esc</b> menu' : KEYS_CAR; if (rail.kh !== kh) { rail.kh = kh; $('keys').innerHTML = kh; }
  if (!rail.riding) {
    let near = S.findIndex(s => Math.hypot(s.x - player.x, s.z - player.z) < 8);
    if (rail.lock >= 0) { if (Math.hypot(S[rail.lock].x - player.x, S[rail.lock].z - player.z) > 14) rail.lock = -1; else if (near === rail.lock) near = -1; }
    if (near >= 0 && (player.speed || 0) < 4) { if (rail.wait !== near) { rail.wait = near; toast('Monorail on its way', `${S[near].name} station`); } }
    else if (rail.wait >= 0 && (near < 0 || (player.speed || 0) > 6)) { rail.wait = -1; }
  } else {
    const f = railFrame(rail.s - CARLEN * 1.5); player.x = f.p[0]; player.z = f.p[2]; player.h = f.h; player.speed = rail.v; player.vx = player.vz = 0;
  }
  updateRailHUD();
}
function boardTrain(st) {
  rail.riding = true; rail.getOff = false; rail.wait = -1; player.group.visible = false; rail.from = st;
  toast('All aboard!', `Next stop: ${rail.stations[rail.next].name} · press F to get off`); chime();
}
function alightTrain(st) {
  rail.riding = false; rail.getOff = false; player.group.visible = true; rail.lock = rail.stations.indexOf(st);
  player.x = st.x; player.z = st.z; player.h = st.h; player.vx = player.vz = player.speed = 0; player.steer = 0;
  updateCamera(.016, true); toast(`Welcome to ${st.name}`, 'Your car was waiting at the station');
  rail.mode = 'dwell'; rail.dwell = Math.min(rail.dwell, 3);
}
function updateRailHUD() {
  const el = $('railhud'), S = rail.stations;
  if (rail.riding) {
    el.style.display = 'block'; $('rlabel').textContent = rail.getOff ? 'Getting off at' : 'Next stop';
    $('rnext').textContent = rail.mode === 'dwell' && !rail.getOff ? S[(rail.next - 1 + S.length) % S.length].name + ' (doors open)' : S[rail.next].name;
    $('roff').style.display = rail.getOff ? 'none' : 'inline-block'; $('rinfo').textContent = `${Math.round(rail.v * 2.237)} mph · C to change view`;
  } else if (rail.wait >= 0) {
    const d = ((stopS(S[rail.wait]) - rail.s) % rail.len + rail.len) % rail.len, t = rail.mode === 'dwell' && S[(rail.next - 1 + S.length) % S.length] === S[rail.wait] ? 0 : d / 30 + 2;
    el.style.display = 'block'; $('rlabel').textContent = 'Monorail to ' + S[rail.wait].name; $('rnext').textContent = t < 3 ? 'Arriving now' : `Arriving in ${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    $('roff').style.display = 'none'; $('rinfo').textContent = 'Stay in the purple ring';
  } else el.style.display = 'none';
}
function railCamera(dt, snap) {
  const k = rail.cam % 3, f = railFrame(rail.s - (k === 1 ? CARLEN * 1.5 : 0)), [x, y, z] = f.p, fx = Math.sin(f.h), fz = Math.cos(f.h), sx = -fz, sz = fx;
  let want, look;
  if (k === 0) { want = new THREE.Vector3(x - fx * 30, y + 9, z - fz * 30); look = new THREE.Vector3(x + fx * 10, y + 1, z + fz * 10); }
  else if (k === 1) { want = new THREE.Vector3(x + sx * .6, y + 1.6, z + sz * .6); look = new THREE.Vector3(x + sx * 30 + fx * 18, y - 4, z + sz * 30 + fz * 18); }
  else { want = new THREE.Vector3(x + fx * (CARLEN / 2 - 1.6), y + 1.9, z + fz * (CARLEN / 2 - 1.6)); look = new THREE.Vector3(x + fx * 40, y - 2, z + fz * 40); }
  const kk = snap || k ? 1 : 1 - Math.exp(-dt * 4); camPos.lerp(want, kk); camLook.lerp(look, snap || k ? 1 : 1 - Math.exp(-dt * 6));
  camera.position.copy(camPos); camera.lookAt(camLook); camera.fov = lerp(camera.fov, 62, dt * 3); camera.updateProjectionMatrix();
}

// ---------------------------------------------------------------- Christmas mode: lights on the houses, garden decorations, the big tree, Santa
const _now = new Date(), XMAS_SEASON = _now.getMonth() === 11 || (_now.getMonth() === 0 && _now.getDate() <= 6);
const XM = { on: store.get('xmas', XMAS_SEASON ? 'on' : 'off') === 'on', built: false, group: null, u: null, glow: null, circ: [], santa: null, bright: 1, jT: 0, pieT: 0, dropT: 8, tree: null };
function xmasLightsMat() {
  const u = THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { uTime: { value: 0 }, uBright: { value: 1 } }]);
  const m = new THREE.ShaderMaterial({
    uniforms: u, fog: true, side: THREE.DoubleSide,
    vertexShader: `attribute vec3 aUV; varying vec3 vUV;
      #include <fog_pars_vertex>
      void main() { vUV = aUV; vec4 mvPosition = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mvPosition;
      #include <fog_vertex>
      }`,
    fragmentShader: `uniform float uTime, uBright; varying vec3 vUV;
      #include <fog_pars_fragment>
      float h(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
      void main() {
        float sp = .42, cell = floor(vUV.x / sp), f = fract(vUV.x / sp) - .5;
        vec2 d = vec2(f * sp / .13, vUV.y - .5) * 2.; float r = length(d);
        float wire = step(abs(vUV.y - .62), .06);
        if (r > 1. && wire < .5) discard;
        float sch = vUV.z, k = mod(cell, 4.); vec3 col;
        if (sch < .5) col = k < 1. ? vec3(1., .12, .1) : k < 2. ? vec3(.1, 1., .2) : k < 3. ? vec3(.15, .35, 1.) : vec3(1., .7, .1);
        else if (sch < 1.5) col = vec3(1., .72, .38);
        else if (sch < 2.5) col = mod(cell, 2.) < 1. ? vec3(.55, .8, 1.) : vec3(1.);
        else col = mod(cell, 2.) < 1. ? vec3(1., .1, .1) : vec3(.15, 1., .25);
        float tw = 1.;
        if (sch < .5) tw = .55 + .45 * sin(uTime * 2.2 + h(cell + vUV.z * 7.) * 6.28);
        else if (sch > 2.5) tw = step(.5, fract((cell - uTime * 3.) / 6.)) * .85 + .15;
        else if (sch > 1.5) tw = .7 + .3 * sin(uTime * 4. - cell * .7);
        vec3 c = r > 1. ? vec3(.05) : col * uBright * tw * (.6 + (1. - r) * 2.2);
        gl_FragColor = vec4(c, 1.);
        #include <fog_fragment>
      }`,
  });
  return m;
}
function buildXmas() {
  XM.built = true; const grp = XM.group = new THREE.Group(); scene.add(grp);
  const C = c => new THREE.Color(c), rs = { v: 2512 }, rr = () => ((rs.v = (rs.v * 16807) % 2147483647) - 1) / 2147483646;
  // 1. fairy lights along the eaves of most houses, warm white along the shops
  const pos = [], uv = [];
  for (const b of binfo) {
    const house = b.kind === BK.HOUSE, shop = b.kind === BK.RETAIL;
    if ((!house && !shop) || b.eave == null) continue;
    const pick = rr(); if (house && pick > .78) continue;
    const sch = shop ? 1 : pick < .3 ? 0 : pick < .5 ? 1 : pick < .66 ? 2 : 3, p = b.p, n = b.n, y = b.eave - (house ? .1 : .25), off = house ? .34 : .08;
    let u = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, ax = p[i * 2], az = p[i * 2 + 1], bx = p[j * 2], bz = p[j * 2 + 1], L = Math.hypot(bx - ax, bz - az); if (L < 1.2) continue;
      let nx = -(bz - az) / L, nz = (bx - ax) / L; if (nx * ((ax + bx) / 2 - b.cx) + nz * ((az + bz) / 2 - b.cz) < 0) { nx = -nx; nz = -nz; }
      const x1 = ax + nx * off, z1 = az + nz * off, x2 = bx + nx * off, z2 = bz + nz * off, hh = .16;
      pos.push(x1, y - hh, z1, x2, y - hh, z2, x2, y + hh, z2, x1, y - hh, z1, x2, y + hh, z2, x1, y + hh, z1);
      uv.push(u, 0, sch, u + L, 0, sch, u + L, 1, sch, u, 0, sch, u + L, 1, sch, u, 1, sch); u += L;
    }
  }
  const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); lg.setAttribute('aUV', new THREE.Float32BufferAttribute(uv, 3));
  const lmat = xmasLightsMat(); XM.u = lmat.uniforms; const lm = new THREE.Mesh(lg, lmat); grp.add(lm);
  // shared glowing material for bulbs, stars, reindeer outlines and Rudolph's nose
  XM.glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, fog: true });
  const solid = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .6 });
  // 2. front-garden decorations: inflatable snowmen, lit fir trees and glowing reindeer
  const snow = new MB(), firs = new MB(), glow = new GB(), BULB = ['#ff2a1a', '#2aff4a', '#3a6aff', '#ffc21a', '#ff5ad0'];
  const addFir = (mb, gl, x, y, z, s, bulbs) => {
    mb.add(new THREE.CylinderGeometry(.08 * s, .1 * s, .5 * s, 6), mat4(x, y + .25 * s, z), C('#5a3b22'));
    for (let k = 0; k < 3; k++) mb.add(new THREE.ConeGeometry((.75 - k * .2) * s, (.9 - k * .1) * s, 9), mat4(x, y + (.75 + k * .45) * s, z, k), C('#1f5a2e'));
    for (let k = 0; k < bulbs; k++) { const t = k / bulbs, a = t * 23 + rr(), hy = (.35 + t * 1.45) * s, rad = (.72 - t * .62) * s;
      gl.geo(new THREE.IcosahedronGeometry(.05 * s, 0), mat4(x + Math.sin(a) * rad, y + hy, z + Math.cos(a) * rad), C(BULB[k % BULB.length])); }
    gl.geo(new THREE.OctahedronGeometry(.16 * s, 0), mat4(x, y + 2.1 * s, z, 0, 1, 1, .4), C('#ffd24a'));
  };
  const addSnowman = (x, y, z, ry) => {
    snow.add(new THREE.SphereGeometry(.62, 14, 10), mat4(x, y + .58, z), C('#f4f6f8'));
    snow.add(new THREE.SphereGeometry(.42, 14, 10), mat4(x, y + 1.38, z), C('#f4f6f8'));
    const fx = Math.sin(ry), fz = Math.cos(ry);
    snow.add(new THREE.ConeGeometry(.06, .3, 8).rotateX(Math.PI / 2), mat4(x + fx * .48, y + 1.38, z + fz * .48, ry), C('#f07a1a'));
    snow.add(new THREE.CylinderGeometry(.26, .26, .38, 14), mat4(x, y + 1.95, z), C('#18191c')); snow.add(new THREE.CylinderGeometry(.4, .4, .04, 14), mat4(x, y + 1.76, z), C('#18191c'));
    snow.add(new THREE.TorusGeometry(.36, .08, 6, 14).rotateX(Math.PI / 2), mat4(x, y + 1.06, z), C('#c8102e'));
    for (const s of [-1, 1]) snow.add(new THREE.SphereGeometry(.05, 6, 5), mat4(x + fx * .38 - fz * s * .13, y + 1.5, z + fz * .38 + fx * s * .13), C('#111'));
  };
  const addDeer = (x, y, z, ry, s) => { // a white wireframe light sculpture
    const W1 = C('#eaf4ff'), M = (gx, gy, gz, l, ax = 0, az = 0) => glow.geo(new THREE.BoxGeometry(.035, l, .035), new THREE.Matrix4().makeRotationY(ry).multiply(mat4(gx * s, gy * s, gz * s, 0, 1, 1, 1, ax, az)).premultiply(new THREE.Matrix4().makeTranslation(x, y, z)), W1);
    M(0, .95, 0, 1.1, Math.PI / 2); M(0, 1.05, 0, 1.0, Math.PI / 2);
    for (const [a, b] of [[-.12, -.45], [.12, -.45], [-.12, .45], [.12, .45]]) M(a, .45, b, .9);
    M(0, 1.35, .62, .6, .5); M(0, 1.7, .78, .3, Math.PI / 2); M(-.12, 1.95, .7, .4, 0, .5); M(.12, 1.95, .7, .4, 0, -.5);
  };
  let nDec = 0;
  for (const b of binfo) {
    if (b.kind !== BK.HOUSE || !b.drive || b.face < 0 || nDec > (isTouch ? 500 : 1100)) continue;
    const pk = rr(); if (pk > .42) continue;
    const p = b.p, i = b.face, j = (i + 1) % b.n, t = b.r < .5 ? .72 : .28;
    const ex = p[i * 2] + (p[j * 2] - p[i * 2]) * t, ez = p[i * 2 + 1] + (p[j * 2 + 1] - p[i * 2 + 1]) * t, nx = b.drive[4], nz = b.drive[5];
    const x = ex + nx * 2.6, z = ez + nz * 2.6; if (bldAt(x, z)) continue; const nr = nearestRoad(x, z, true, 1); if (nr && nr.edge < 1.6) continue;
    const y = H(x, z), ry = Math.atan2(nx, nz); nDec++;
    if (pk < .16) { addSnowman(x, y, z, ry); XM.circ.push({ x, z, r: .6 }); }
    else if (pk < .32) { addFir(firs, glow, x, y, z, 1, 14); XM.circ.push({ x, z, r: .5 }); }
    else addDeer(x, y, z, ry + Math.PI / 2 * (rr() < .5 ? 1 : -1), 1);
  }
  // 3. snowflakes on every second lamp post
  const fc = document.createElement('canvas'); fc.width = fc.height = 128; const g = fc.getContext('2d');
  g.translate(64, 64); g.strokeStyle = '#fff'; g.lineWidth = 7; g.lineCap = 'round'; g.shadowColor = '#bfe0ff'; g.shadowBlur = 8;
  for (let k = 0; k < 6; k++) { g.rotate(Math.PI / 3); g.beginPath(); g.moveTo(0, 0); g.lineTo(0, -52); g.moveTo(0, -30); g.lineTo(-14, -44); g.moveTo(0, -30); g.lineTo(14, -44); g.stroke(); }
  const fl = (lampPts || []).filter((_, i) => i % 2 === 0);
  const flake = new THREE.InstancedMesh(new THREE.PlaneGeometry(1.1, 1.1), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(fc), transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, color: new THREE.Color(2, 2.4, 3), fog: true }), fl.length);
  fl.forEach(([x, z, ry], i) => flake.setMatrixAt(i, mat4(x + Math.sin(ry) * .35, H(x, z) + 4.6, z + Math.cos(ry) * .35, ry + Math.PI / 2)));
  grp.add(flake); XM.flake = flake;
  // 4. the big tree at the shopping centre
  const sc = W.places.find(q => q.n === 'Westhill Shopping Centre');
  if (sc) {
    let spot = null;
    for (let r = 25; r < 180 && !spot; r += 5) for (let a = 0; a < 6.28 && !spot; a += .35) {
      const x = sc.x + Math.sin(a) * r, z = sc.z + Math.cos(a) * r, nr = nearestRoad(x, z, true, 2);
      let ok = !bldAt(x, z) && (!nr || nr.edge > 4);
      for (let k = 0; k < 8 && ok; k++) for (const d of [5, 10, 15]) if (bldAt(x + Math.sin(k * .785) * d, z + Math.cos(k * .785) * d)) ok = false;
      if (ok && rail.ok) for (let i = 0; i < rail.px.length; i += 2) if (Math.hypot(rail.px[i] - x, rail.pz[i] - z) < 14) { ok = false; break; }
      if (ok && parkSlots.some(q => Math.hypot(q.x - x, q.z - z) < 8)) ok = false;
      if (ok) spot = [x, z];
    }
    if (spot) { const [x, z] = spot, y = H(x, z); addFir(firs, glow, x, y, z, 6.5, 420); XM.circ.push({ x, z, r: 3.6 }); XM.tree = { x, z };
      const tl = labelSprite('Christmas tree'); tl.position.set(x, y + 17, z); grp.add(tl); }
  }
  for (const m of [new THREE.Mesh(snow.build(), solid), new THREE.Mesh(firs.build(), solid)]) { m.castShadow = true; m.receiveShadow = true; grp.add(m); }
  grp.add(new THREE.Mesh(glow.build(), XM.glow));
  for (const t of XM.circ) treeGrid.add(t, t.x, t.z, t.x, t.z);
  // 5. Santa, his sleigh and nine reindeer
  const santa = new THREE.Group(), sm = new MB();
  sm.add(new THREE.BoxGeometry(1.5, .7, 2.4), mat4(0, .55, -.2), C('#b3121f')); sm.add(new THREE.CylinderGeometry(.75, .75, 1.5, 14, 1, false, 0, Math.PI).rotateZ(Math.PI / 2), mat4(0, .75, 1.0, 0, 1, 1.1, .8), C('#b3121f'));
  sm.add(new THREE.BoxGeometry(1.56, .12, 2.5), mat4(0, .95, -.2), C('#e8b21a'));
  for (const s of [-.6, .6]) { sm.add(new THREE.BoxGeometry(.08, .08, 3.2), mat4(s, -.02, .1), C('#e8b21a')); sm.add(new THREE.TorusGeometry(.35, .05, 6, 12, Math.PI).rotateY(Math.PI / 2), mat4(s, .33, 1.7, 0), C('#e8b21a')); }
  sm.add(new THREE.CapsuleGeometry(.42, .5, 4, 12), mat4(0, 1.45, -.4), C('#c8102e')); sm.add(new THREE.SphereGeometry(.26, 12, 10), mat4(0, 2.12, -.35), C('#f0c6a8'));
  sm.add(new THREE.SphereGeometry(.27, 12, 10), mat4(0, 1.95, -.22, 0, 1, 1.1, .8), C('#f8f8f6')); sm.add(new THREE.ConeGeometry(.27, .5, 12), mat4(0, 2.48, -.4, 0, 1, 1, 1, -.4), C('#c8102e'));
  sm.add(new THREE.SphereGeometry(.09, 8, 6), mat4(0, 2.62, -.62), C('#fff')); sm.add(new THREE.TorusGeometry(.26, .06, 6, 14).rotateX(Math.PI / 2), mat4(0, 2.27, -.38), C('#fff'));
  sm.add(new THREE.SphereGeometry(.6, 12, 10), mat4(0, 1.45, -1.1, 0, 1, 1.1, 1), C('#6b4a2b'));
  for (const [px, pz, c] of [[-.4, -1.3, '#2a7a3a'], [.35, -1.45, '#c8102e'], [.1, -.95, '#e8b21a']]) sm.add(new THREE.BoxGeometry(.4, .4, .4), mat4(px, 2.05, pz, px * 2), C(c));
  const sled = new THREE.Mesh(sm.build(), solid); sled.castShadow = true; santa.add(sled);
  const deer = [];
  for (let k = 0; k < 9; k++) {
    const row = k === 8 ? 4 : k >> 1, side = k === 8 ? 0 : (k & 1 ? .7 : -.7), dg = new THREE.Group(), dm = new MB();
    dm.add(new THREE.CapsuleGeometry(.28, .8, 4, 10).rotateX(Math.PI / 2), mat4(0, 1.05, 0), C('#7a5232'));
    dm.add(new THREE.CapsuleGeometry(.12, .4, 4, 8), mat4(0, 1.4, .55, 0, 1, 1, 1, .6), C('#7a5232')); dm.add(new THREE.SphereGeometry(.17, 10, 8), mat4(0, 1.62, .75, 0, 1, .9, 1.3), C('#7a5232'));
    dm.add(new THREE.SphereGeometry(.12, 8, 6), mat4(0, 1.05, -.6), C('#efe7da'));
    for (const s of [-1, 1]) { dm.add(new THREE.CylinderGeometry(.025, .03, .5, 5), mat4(s * .12, 1.95, .66, 0, 1, 1, 1, -.2, s * -.5), C('#d9c7a0')); dm.add(new THREE.CylinderGeometry(.02, .025, .25, 5), mat4(s * .25, 2.05, .78, 0, 1, 1, 1, .6, s * -.2), C('#d9c7a0')); }
    dg.add(new THREE.Mesh(dm.build(), solid));
    const legs = [];
    for (const [lx, lz] of [[-.15, .35], [.15, .35], [-.15, -.35], [.15, -.35]]) { const l = new THREE.Mesh(new THREE.CylinderGeometry(.05, .04, .7, 5).translate(0, -.35, 0), solid); l.geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Array(l.geometry.attributes.position.count * 3).fill(.35), 3)); l.position.set(lx, .95, lz); dg.add(l); legs.push(l); }
    if (k === 8) { const nose = new THREE.Mesh(new THREE.SphereGeometry(.09, 10, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(9, .4, .3), toneMapped: false })); nose.position.set(0, 1.62, .97); dg.add(nose); }
    dg.position.set(side, 0, 4.2 + row * 2.2); santa.add(dg); deer.push({ g: dg, legs, ph: k * .7 });
  }
  const rein = new THREE.Mesh(new THREE.BoxGeometry(.03, .03, 12), new THREE.MeshBasicMaterial({ color: '#3a2a1a' })); rein.position.set(0, 1.2, 6.8); santa.add(rein);
  santa.scale.setScalar(1.6); scene.add(santa);
  const sl = labelSprite('Santa'); sl.position.set(0, 5, 3); santa.add(sl);
  XM.santa = { g: santa, deer, a: 0, x: 0, y: 0, z: 0, h: 0 };
}
function santaPath(a) {
  const cx = 250, cz = -60, x = cx + Math.sin(a) * 900, z = cz + Math.sin(a * 2) * 420;
  return [x, z];
}
function setXmas(on, say) {
  XM.on = on; store.set('xmas', on ? 'on' : 'off');
  if (on && !XM.built) { buildXmas(); XM.u.uBright.value = XM.bright; }
  if (XM.group) XM.group.visible = on; if (XM.santa) XM.santa.g.visible = on;
  for (const t of XM.circ) t.off = !on;
  for (const b of document.querySelectorAll('#season .q')) b.setAttribute('aria-pressed', (b.dataset.v === 'xmas') === on);
  if (say) { if (on && ENV.wx !== 'snow') { ENV.wx = 'snow'; applyEnv(); } toast(on ? 'Merry Christmas, Westhill!' : 'Christmas packed away', on ? 'Lights on, and Santa is out over town' : ''); }
}
function updateXmas(dt, t) {
  if (!XM.on || !XM.built) return;
  XM.u.uTime.value = t; XM.glow.color.setScalar(XM.bright * .8);
  const S = XM.santa; S.a += dt * 24 / 1100;
  const [x, z] = santaPath(S.a), [x2, z2] = santaPath(S.a + .002), h = Math.atan2(x2 - x, z2 - z);
  let ground = H(x, z); const b = bldAt(x, z); if (b) ground = Math.max(ground, (b.top || b.ymax) + 0);
  S.y = lerp(S.y || ground + 60, Math.max(ground + 48, H(x2, z2) + 48), Math.min(1, dt * .8)) + Math.sin(t * .7) * .05;
  const dh = Math.atan2(Math.sin(h - S.h), Math.cos(h - S.h)); S.h = h; S.x = x; S.z = z;
  S.g.position.set(x, S.y + Math.sin(t * 1.3) * 1.2, z); S.g.rotation.set(-.04, h, clamp(-dh * 60, -.35, .35), 'YXZ');
  for (const d of S.deer) { const ph = t * 7 + d.ph; d.g.position.y = Math.sin(ph) * .18; d.legs.forEach((l, i) => { l.rotation.x = Math.sin(ph + (i < 2 ? 0 : 2.4) + (i & 1) * .4) * .8; }); }
  // sleigh bells when Santa is near
  const cx = camera.position.x, cy = camera.position.y, cz = camera.position.z, dist = Math.hypot(x - cx, S.y - cy, z - cz);
  XM.jT -= dt; if (dist < 220 && XM.jT <= 0 && state.screen === 'drive') { XM.jT = .22 + Math.random() * .1; const v = .14 * (1 - dist / 220); noiseBurst(6500 + Math.random() * 1500, 'bandpass', v, .09); noiseBurst(8200, 'bandpass', v * .6, .06, .05); }
  // seagull mode: Santa drops mince pies, and fly up beside him for a treat
  if (gullOn) {
    XM.dropT -= dt; XM.pieT -= dt;
    if (XM.dropT <= 0) { XM.dropT = 14; const fx = x + (Math.random() - .5) * 6, fz = z + (Math.random() - .5) * 6; dropFood(fx, fz, floorAt(fx, fz), 6); }
    if (XM.pieT <= 0 && Math.hypot(gull.x - x, gull.y - S.y, gull.z - z) < 14) { XM.pieT = 25; eat(6, 4, 'Santa tossed you a mince pie!'); }
  }
}

// ---------------------------------------------------------------- e-bike hire: ride a pedal-assist hire bike between docking stations
const BIKE_STOPS = ['Westhill Shopping Centre', 'Costco', 'Tesco', 'Westhill Academy', 'Arnhall Business Park', 'Westdyke Leisure Centre', 'Westhill Swimming Pool', 'Denman Park', 'Westhill Library', 'Peter Nicol Sports Club', 'Elrick School', 'Westhill Primary School', 'Westhill Industrial Estate', 'Kingshill Business Park', 'Westhill Golf Club'];
const BIKENAME = { 'Westhill Shopping Centre': 'Shopping Centre', 'Westhill Academy': 'Academy', 'Arnhall Business Park': 'Arnhall', 'Westdyke Leisure Centre': 'Westdyke', 'Westhill Swimming Pool': 'Swimming Pool', 'Westhill Library': 'Library', 'Peter Nicol Sports Club': 'Sports Club', 'Westhill Primary School': 'Primary School', 'Westhill Industrial Estate': 'Industrial Estate', 'Kingshill Business Park': 'Kingshill', 'Westhill Golf Club': 'Golf Club' };
const BIKECOL = '#17a398', ASSIST_MAX = 6.93; // UK e-bikes stop helping at 15.5 mph
const bike = { on: false, built: false, stations: [], battery: 100, tripT: 0, tripD: 0, from: -1, rides: 0, score: 0, best: store.get('bikeBest', 0), cam: store.get('bikecam', 0), steer: 0, lean: 0, ph: 0, vf: 0, assist: false, bellWas: false, lowToast: false, group: null, rider: null, wheels: [], legs: [], rig: null, steerG: null, rigScene: null, rigCam: null, lamps: null, lcd: null, lcdT: 0, lcdKey: '', rigLights: null };
function tube(mb, a, b, r, col, seg = 6) { // a cylinder from point a to point b
  const d = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]), L = d.length() || 1e-3;
  const m = new THREE.Matrix4().compose(new THREE.Vector3((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2), new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()), new THREE.Vector3(1, 1, 1));
  mb.add(new THREE.CylinderGeometry(r, r, L, seg), m, new THREE.Color(col)); return mb;
}
function bikeFrameGeo(withWheels = true) { // a step-through hire bike, front along +z
  const mb = new MB(), W1 = '#e9ecee', DK = '#23262a', R = [0, .34, -.56], F = [0, .34, .56], BB = [0, .3, -.06], S = [0, .86, -.26], HB = [0, .6, .45], HT = [0, .98, .4];
  tube(mb, BB, [0, .38, .2], .034, W1); tube(mb, [0, .38, .2], HB, .034, W1); tube(mb, BB, S, .03, W1); tube(mb, S, R, .016, W1); tube(mb, BB, R, .018, W1);
  tube(mb, HB, F, .02, W1); tube(mb, HB, HT, .03, W1); tube(mb, HT, [0, 1.05, .36], .022, DK); tube(mb, [-.3, 1.06, .34], [.3, 1.06, .34], .014, DK);
  for (const s of [-1, 1]) tube(mb, [s * .24, 1.06, .34], [s * .31, 1.06, .34], .022, '#111');
  mb.add(new THREE.BoxGeometry(.16, .05, .26), mat4(0, .93, -.29), new THREE.Color('#1b1d20')); tube(mb, [0, .86, -.26], [0, .92, -.28], .016, DK);
  mb.add(new THREE.BoxGeometry(.1, .1, .36), mat4(0, .42, .12, 0, 1, 1, 1, -.52), new THREE.Color(BIKECOL));
  mb.add(new THREE.BoxGeometry(.36, .22, .28), mat4(0, .9, .66), new THREE.Color('#2b2f33'));
  mb.add(new THREE.BoxGeometry(.3, .03, .42), mat4(0, .78, -.62), new THREE.Color(DK));
  for (const z of [-.56, .56]) mb.add(new THREE.TorusGeometry(.37, .03, 4, 14, Math.PI * .75).rotateY(Math.PI / 2).rotateX(z > 0 ? -.3 : -.9), mat4(0, .34, z), new THREE.Color(BIKECOL));
  mb.add(new THREE.CylinderGeometry(.1, .1, .03, 12).rotateZ(Math.PI / 2), mat4(.05, .3, -.06), new THREE.Color('#3a3d41'));
  mb.add(new THREE.SphereGeometry(.05, 8, 6), mat4(0, .95, .52, 0, 1, .8, .6), new THREE.Color('#f2f0dc'));
  if (withWheels) for (const z of [-.56, .56]) { mb.add(new THREE.TorusGeometry(.33, .035, 6, 20).rotateY(Math.PI / 2), mat4(0, .34, z), new THREE.Color('#141517')); mb.add(new THREE.TorusGeometry(.29, .012, 4, 20).rotateY(Math.PI / 2), mat4(0, .34, z), new THREE.Color('#9aa0a6')); mb.add(new THREE.CylinderGeometry(.05, .05, .1, 8).rotateZ(Math.PI / 2), mat4(0, .34, z), new THREE.Color('#9aa0a6')); }
  return mb.build();
}
function wheelGeoB() { const mb = new MB(); mb.add(new THREE.TorusGeometry(.33, .035, 6, 20).rotateY(Math.PI / 2), M4, new THREE.Color('#141517')); mb.add(new THREE.TorusGeometry(.29, .012, 4, 20).rotateY(Math.PI / 2), M4, new THREE.Color('#9aa0a6')); for (let k = 0; k < 8; k++) mb.add(new THREE.BoxGeometry(.006, .58, .01), mat4(0, 0, 0, 0, 1, 1, 1, k * Math.PI / 8), new THREE.Color('#b8bcc0')); mb.add(new THREE.CylinderGeometry(.05, .05, .1, 8).rotateZ(Math.PI / 2), M4, new THREE.Color('#9aa0a6')); return mb.build(); }
function buildBike() {
  bike.built = true;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .5, metalness: .1 });
  // the player's bike and rider, seen in the chase view
  const g = bike.group = new THREE.Group(), body = new THREE.Mesh(bikeFrameGeo(false), mat); body.castShadow = true; g.add(body);
  const wg = wheelGeoB(); for (const z of [-.56, .56]) { const w = new THREE.Mesh(wg, mat); w.position.set(0, .34, z); w.castShadow = true; g.add(w); bike.wheels.push(w); }
  const rider = new MB(), SK = '#e7b896', TOP = '#2b3a4a', TR = '#24262b';
  rider.add(new THREE.CapsuleGeometry(.17, .42, 4, 10), mat4(0, 1.32, -.12, 0, 1, 1, .8, .35), new THREE.Color(TOP)); rider.add(new THREE.SphereGeometry(.12, 12, 10), mat4(0, 1.72, .03), new THREE.Color(SK));
  rider.add(new THREE.SphereGeometry(.135, 12, 8, 0, Math.PI * 2, 0, Math.PI * .55), mat4(0, 1.76, .02), new THREE.Color(BIKECOL));
  for (const s of [-1, 1]) { tube(rider, [s * .2, 1.5, -.02], [s * .26, 1.12, .3], .045, TOP); tube(rider, [s * .26, 1.12, .3], [s * .27, 1.06, .34], .04, '#151515'); }
  const rm = new THREE.Mesh(rider.build(), mat); rm.castShadow = true; g.add(rm);
  for (const s of [-1, 1]) { const leg = new THREE.Group(), lm = new MB(); tube(lm, [0, 0, 0], [0, -.42, .12], .065, TR); tube(lm, [0, -.42, .12], [0, -.78, .02], .055, TR); lm.add(new THREE.BoxGeometry(.09, .07, .22), mat4(0, -.8, .07), new THREE.Color('#111'));
    const m = new THREE.Mesh(lm.build(), mat); m.castShadow = true; leg.add(m); leg.position.set(s * .1, 1.02, -.22); g.add(leg); bike.legs.push(leg); }
  const fl = new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }), rl = new THREE.MeshBasicMaterial({ color: '#ff2010', toneMapped: false });
  const fm = new THREE.Mesh(new THREE.SphereGeometry(.055, 10, 8), fl); fm.position.set(0, .95, .55); fm.scale.set(1, .8, .5);
  const rm2 = new THREE.Mesh(new THREE.BoxGeometry(.09, .05, .03), rl); rm2.position.set(0, .8, -.84); g.add(fm, rm2); bike.lamps = [fl, rl];
  bike.rider = rm; g.visible = false; scene.add(g);
  // docking stations
  const dockMB = new MB(), totem = new MB(), parked = [], ringGeo = new THREE.RingGeometry(1.5, 1.95, 36).rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(BIKECOL).multiplyScalar(1.6), transparent: true, opacity: .85, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
  for (const n of BIKE_STOPS) {
    const pl = W.places.find(p => p.n === n); if (!pl) continue;
    const rr = nearestRoad(pl.x, pl.z, true, 10); if (!rr) continue;
    const s = rr.s, [, qx, qz] = segDist(pl.x, pl.z, s), L = Math.hypot(s.x2 - s.x1, s.z2 - s.z1) || 1, ux = (s.x2 - s.x1) / L, uz = (s.z2 - s.z1) / L;
    let side = Math.sign(-uz * (pl.x - qx) + ux * (pl.z - qz)) || 1, spot = null;
    for (const sd of [side, -side]) for (const along of [0, 8, -8, 16, -16, 24, -24]) {
      if (spot) break; const off = s.hw + 2.2, x = qx + ux * along - uz * sd * off, z = qz + uz * along + ux * sd * off;
      let ok = !parkSlots.some(q => Math.abs(q.x - x) < 7 && Math.abs(q.z - z) < 7 && Math.hypot(q.x - x, q.z - z) < 6.5); for (const k of [-3.5, 0, 3.5]) { const xx = x + ux * k, zz = z + uz * k, r2 = nearestRoad(xx, zz, true, 1); if (bldAt(xx, zz) || bldAt(xx - uz * sd * 3.6, zz + ux * sd * 3.6) || (r2 && r2.edge < .9)) ok = false; }
      if (ok) spot = { x, z, sd };
    }
    if (!spot) continue;
    const { x, z, sd } = spot, ry = Math.atan2(ux, uz), nx = -uz * sd, nz = ux * sd, y = H(x, z);
    // a row of docks, three to five bikes parked nose-in, and a kiosk with a map screen at the end
    const nb = 3 + ((n.length * 7) % 3), docks = 6;
    for (let k = 0; k < docks; k++) {
      const a = (k - (docks - 1) / 2) * 1.05, dx = x + ux * a + nx * 2.7, dz = z + uz * a + nz * 2.7, dy = H(dx, dz), face = Math.atan2(-nx, -nz);
      dockMB.add(new THREE.BoxGeometry(.12, .75, .16), mat4(dx, dy + .37, dz, face), new THREE.Color('#3a3f45')); dockMB.add(new THREE.BoxGeometry(.13, .08, .05), mat4(dx - nx * .09, dy + .62, dz - nz * .09, face), new THREE.Color(BIKECOL));
      if (k < nb) parked.push(mat4(dx - nx * .75, dy, dz - nz * .75, face + Math.PI));
      treeGrid.add({ x: dx, z: dz, r: .2 }, dx, dz, dx, dz);
    }
    dockMB.add(new THREE.BoxGeometry(docks * 1.05 + .4, .06, .36), mat4(x + nx * 2.7, y + .03, z + nz * 2.7, ry), new THREE.Color('#2e3338'));
    const kx = x + ux * (docks / 2 * 1.05 + .9) + nx * 2.7, kz = z + uz * (docks / 2 * 1.05 + .9) + nz * 2.7, ky = H(kx, kz), kf = Math.atan2(-nx, -nz);
    totem.add(new THREE.BoxGeometry(.6, 2.2, .3), mat4(kx, ky + 1.1, kz, kf), new THREE.Color(BIKECOL)); totem.add(new THREE.BoxGeometry(.46, .6, .02), mat4(kx - nx * .16, ky + 1.45, kz - nz * .16, kf), new THREE.Color('#0d1418'));
    totem.add(new THREE.BoxGeometry(.62, .18, .32), mat4(kx, ky + 2.25, kz, kf), new THREE.Color('#f4f6f7'));
    treeGrid.add({ x: kx, z: kz, r: .4 }, kx, kz, kx, kz);
    const zone = new THREE.Mesh(ringGeo, ringMat); zone.position.set(x, y + .3, z); zone.renderOrder = 2; zone.visible = false; scene.add(zone);
    const name = BIKENAME[n] || n, lab = labelSprite(`Bike hire · ${name}`); lab.position.set(kx, ky + 4, kz); lab.visible = false; scene.add(lab);
    bike.stations.push({ name, x, z, h: ry, zone, lab });
  }
  for (const m of [new THREE.Mesh(dockMB.build(), mat), new THREE.Mesh(totem.build(), mat)]) { m.castShadow = m.receiveShadow = true; scene.add(m); }
  if (parked.length) { const im = new THREE.InstancedMesh(bikeFrameGeo(true), mat, parked.length); parked.forEach((M, i) => im.setMatrixAt(i, M)); im.castShadow = true; scene.add(im); }
  buildRig();
}
function buildRig() { // the first-person handlebars, gloves and display, drawn on top of the scene
  const rs = bike.rigScene = new THREE.Scene(), cam = bike.rigCam = new THREE.PerspectiveCamera(72, 1, .02, 20);
  const hemi2 = new THREE.HemisphereLight('#ffffff', '#555555', 1), dir2 = new THREE.DirectionalLight('#ffffff', 1.5); dir2.position.set(.4, 1, .6); rs.add(hemi2, dir2); bike.rigLights = [hemi2, dir2];
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .55, metalness: .15 }), rig = bike.rig = new THREE.Group(), st = bike.steerG = new THREE.Group();
  const DK = '#202327', W1 = '#e4e7ea', GL = '#1a1b1d', SK = '#d9a27f', SL = '#22252a';
  const fixed = new MB(); // fork, head tube and mudguard (these don't move with the bars)
  tube(fixed, [0, -.78, -.86], [0, -1.7, -1.18], .05, W1, 10);
  const BK2 = '#2a2e33'; fixed.add(new THREE.BoxGeometry(.38, .01, .3), mat4(0, -.98, -1.0), new THREE.Color('#1a1d20'));
  for (const yy of [-.74, -.86]) { tube(fixed, [-.19, yy, -.85], [.19, yy, -.85], .006, BK2); tube(fixed, [-.19, yy, -1.15], [.19, yy, -1.15], .006, BK2); tube(fixed, [-.19, yy, -.85], [-.19, yy, -1.15], .006, BK2); tube(fixed, [.19, yy, -.85], [.19, yy, -1.15], .006, BK2); }
  for (let k = 0; k <= 6; k++) { const xx = -.19 + k * .0633; tube(fixed, [xx, -.74, -.85], [xx, -.98, -.85], .004, BK2); tube(fixed, [xx, -.74, -1.15], [xx, -.98, -1.15], .004, BK2); }
  for (let k = 0; k <= 4; k++) { const zz = -.85 - k * .075; tube(fixed, [-.19, -.74, zz], [-.19, -.98, zz], .004, BK2); tube(fixed, [.19, -.74, zz], [.19, -.98, zz], .004, BK2); }
  tube(fixed, [0, -.8, -.86], [0, -.82, -.82], .03, W1);
  rig.add(new THREE.Mesh(fixed.build(), mat));
  const bars = new MB();
  tube(bars, [0, -.56, -.64], [0, -.8, -.84], .03, DK, 10); // stem
  tube(bars, [-.34, -.52, -.6], [.34, -.52, -.6], .016, DK, 10);
  for (const s of [-1, 1]) { tube(bars, [s * .24, -.52, -.6], [s * .36, -.52, -.6], .024, '#111', 10); tube(bars, [s * .2, -.5, -.63], [s * .3, -.53, -.68], .008, '#8b9095'); bars.add(new THREE.BoxGeometry(.04, .04, .05), mat4(s * .2, -.51, -.61), new THREE.Color('#2d3034')); }
  bars.add(new THREE.CylinderGeometry(.03, .03, .025, 16), mat4(-.15, -.5, -.6), new THREE.Color('#c9a24a')); bars.add(new THREE.SphereGeometry(.03, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat4(-.15, -.488, -.6), new THREE.Color('#d8b25a'));
  bars.add(new THREE.BoxGeometry(.15, .045, .1), mat4(0, -.5, -.62, 0, 1, 1, 1, .35), new THREE.Color('#1b1d20'));
  // gloved hands and forearms
  for (const s of [-1, 1]) {
    bars.add(new THREE.SphereGeometry(.055, 12, 10), mat4(s * .3, -.5, -.6, 0, 1.3, .8, 1.25), new THREE.Color(GL));
    for (let f = 0; f < 4; f++) bars.add(new THREE.CapsuleGeometry(.016, .04, 3, 6), mat4(s * (.265 + f * .023), -.535, -.575, 0, 1, 1, 1, 1.2), new THREE.Color(GL));
    tube(bars, [s * .3, -.52, -.58], [s * .36, -.66, -.22], .038, SK, 10); tube(bars, [s * .36, -.66, -.22], [s * .4, -.74, .05], .055, SL, 10);
  }
  st.add(new THREE.Mesh(bars.build(), mat));
  const lc = document.createElement('canvas'); lc.width = 256; lc.height = 128; bike.lcd = lc;
  const lt = new THREE.CanvasTexture(lc); lt.colorSpace = THREE.SRGBColorSpace; bike.lcdTex = lt;
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(.12, .06), new THREE.MeshBasicMaterial({ map: lt, toneMapped: false }));
  screen.position.set(0, -.474, -.615); screen.rotation.x = -1.2; st.add(screen);
  st.position.set(0, -.52, -.62); st.children.forEach(c => c.position.sub(new THREE.Vector3(0, -.52, -.62)));
  rig.add(st); rs.add(rig); rs.add(cam);
}
function drawLCD() {
  const kmh = Math.abs(bike.vf) * 2.237, key = Math.round(kmh) + '|' + Math.round(bike.battery / 10) + bike.assist;
  if (key === bike.lcdKey) return; bike.lcdKey = key;
  const g = bike.lcd.getContext('2d'); g.fillStyle = '#0a0d0f'; g.fillRect(0, 0, 256, 128);
  g.fillStyle = '#eef3f2'; g.font = '700 84px "Barlow Condensed", sans-serif'; g.textAlign = 'right'; g.fillText(String(Math.round(kmh)), 150, 96);
  g.font = '600 22px Barlow, sans-serif'; g.textAlign = 'left'; g.fillText('mph', 158, 96);
  for (let k = 0; k < 5; k++) { g.fillStyle = bike.battery > k * 20 + 2 ? (bike.battery < 20 ? '#ff5a4a' : '#eef3f2') : '#2a3134'; g.fillRect(180 + k * 13, 24, 10, 26); }
  g.fillStyle = bike.assist ? '#3fe0c8' : '#55625f'; g.font = '700 20px Barlow, sans-serif'; g.fillText(bike.battery > 0 ? 'ASSIST' : 'FLAT', 178, 76);
  bike.lcdTex.needsUpdate = true;
}
function bellSound() {
  if (!audio.ctx) return; const ctx = audio.ctx, t = ctx.currentTime;
  for (const [f, v] of [[2093, .16], [5400, .05], [3150, .06]]) { const o = ctx.createOscillator(), gg = ctx.createGain(); o.frequency.value = f; gg.gain.setValueAtTime(v, t); gg.gain.exponentialRampToValueAtTime(.0008, t + 1.1); o.connect(gg); gg.connect(audio.master); o.start(t); o.stop(t + 1.2); }
}
function nearStation(x, z, r) { let best = -1, bd = r; bike.stations.forEach((s, i) => { const d = Math.hypot(s.x - x, s.z - z); if (d < bd) { bd = d; best = i; } }); return best; }
function bikeTarget() {
  const here = bike.from, cand = bike.stations.map((s, i) => [i, Math.hypot(s.x - bike.stations[here].x, s.z - bike.stations[here].z)]).filter(([i, d]) => i !== here && d > 500 && d < 1900);
  const pick = cand.length ? cand[(Math.random() * cand.length) | 0][0] : (here + 1) % bike.stations.length, s = bike.stations[pick];
  setTarget({ x: s.x, z: s.z, n: `${s.name} bike station`, bikeSt: pick });
}
function startBike(fresh) {
  if (!bike.built) buildBike();
  if (!bike.stations.length) { toast('No bike stations found'); return; }
  bike.on = true; player.group.visible = false; bike.group.visible = bike.cam === 1;
  for (const s of bike.stations) { s.zone.visible = true; s.lab.visible = true; }
  if (fresh || bike.from < 0) {
    let i = nearStation(player.x, player.z, 1e9); const s = bike.stations[i];
    Object.assign(player, { x: s.x, z: s.z, h: s.h + (Math.random() < .5 ? Math.PI : 0), vx: 0, vz: 0, steer: 0, speed: 0 });
    Object.assign(bike, { vf: 0, steer: 0, lean: 0, battery: 100, tripT: 0, tripD: 0, from: i, rides: 0, score: 0, lowToast: false });
    bikeTarget(); toast(`Bike unlocked at ${s.name}`, `Ride to ${bike.stations[state.target.bikeSt].name} and dock it`);
  }
}
function stopBike() {
  if (bike.trainer) stopRide();
  bike.on = false; player.group.visible = true; if (bike.group) bike.group.visible = false;
  for (const s of bike.stations) { s.zone.visible = false; s.lab.visible = false; }
  placeOnRoad(player.x, player.z, player.h);
}
function bikeArrive() {
  const t = state.target, d = bike.tripD, tm = bike.tripT, par = Math.max(40, d / 5.2), medal = tm < par * .85 ? 3 : tm < par ? 2 : 1;
  const pts = Math.round(d / 8) * medal; bike.score += pts; bike.rides++; bike.from = t.bikeSt;
  bike.battery = Math.min(100, bike.battery + 35); bike.lowToast = false;
  const nb = bike.score > bike.best; if (nb) { bike.best = bike.score; store.set('bikeBest', bike.best); }
  chime(); toast(`Docked at ${bike.stations[t.bikeSt].name}! +${pts}`, `${['', 'Bronze', 'Silver', 'Gold'][medal]} · ${(d / 1609).toFixed(2)} mi in ${Math.floor(tm / 60)}:${String(Math.floor(tm % 60)).padStart(2, '0')}${nb ? ' · new best' : ''}`);
  bike.tripT = 0; bike.tripD = 0; bikeTarget();
}
function bikePhysics(dt) {
  const ped = held('up'), brk = held('down'), st = (held('left') ? 1 : 0) - (held('right') ? 1 : 0), bell = held('sq');
  if (bell && !bike.bellWas) bellSound(); bike.bellWas = bell;
  const fx = Math.sin(player.h), fz = Math.cos(player.h); let vf = bike.vf;
  const grade = (H(player.x + fx, player.z + fz) - H(player.x - fx, player.z - fz)) / 2;
  let f = 0; bike.assist = false;
  if (ped && vf > -.3) {
    const human = 1.0 * Math.max(0, 1 - vf / 11), assist = bike.battery > 0 ? 2.1 * clamp((ASSIST_MAX - vf) / 1.2, 0, 1) : 0;
    f += human + assist; if (assist > .05) { bike.assist = true; bike.battery = Math.max(0, bike.battery - dt * .1 * assist / 2.1 * (1 + Math.max(0, grade) * 8)); }
  }
  if (brk) { if (vf > .15) f -= 6.5; else f -= vf + .9; } // brakes, then walk it backwards
  f -= 9.8 * clamp(grade, -.25, .25);
  f -= Math.sign(vf) * (.1 + .011 * vf * vf);
  vf += f * dt; if (brk && vf < -1.2) vf = -1.2; if (!ped && !brk && Math.abs(vf) < .08 && Math.abs(grade) < .03) vf = 0;
  const maxSteer = .6 / (1 + Math.abs(vf) / 4.5);
  bike.steer = lerp(bike.steer, st * maxSteer, Math.min(1, dt * 6));
  const yaw = vf / 1.1 * Math.tan(bike.steer);
  player.h += yaw * dt; player.vx = Math.sin(player.h) * vf; player.vz = Math.cos(player.h) * vf;
  const ox = player.x, oz = player.z; player.x += player.vx * dt; player.z += player.vz * dt;
  bikeCollide();
  const moved = Math.hypot(player.x - ox, player.z - oz); bike.tripD += moved; bike.tripT += dt;
  vf = clamp(player.vx * Math.sin(player.h) + player.vz * Math.cos(player.h), -1.5, 20); bike.vf = vf;
  bike.lean = lerp(bike.lean, clamp(-yaw * vf / 9.8, -.38, .38), Math.min(1, dt * 5));
  bike.ph += vf * dt / 1.0 * (ped ? 1 : 0);
  player.speed = Math.abs(vf); player.vf = vf; player.thr = 0; player.brk = 0; player.slip = 0; player.onRoad = true; player.steer = bike.steer;
  player.road = nearestRoad(player.x, player.z, true);
  if (bike.battery < 15 && !bike.lowToast) { bike.lowToast = true; toast('Battery low', 'Dock at any station to top it up'); }
}
function bikeCollide() {
  const R = .42, cx = () => player.x, cz = () => player.z;
  for (let it = 0; it < 2; it++) {
    for (const b of bldGrid.near(cx(), cz(), 1)) {
      const x0 = cx(), z0 = cz(); if (x0 < b.x0 - R || x0 > b.x1 + R || z0 < b.z0 - R || z0 > b.z1 + R) continue;
      const p = b.p, n = p.length / 2; let bd = 1e9, qx = 0, qz = 0;
      for (let i = 0; i < n; i++) { const j = (i + 1) % n, ax = p[i * 2], az = p[i * 2 + 1], dx = p[j * 2] - ax, dz = p[j * 2 + 1] - az, l2 = dx * dx + dz * dz || 1e-6, t = clamp(((x0 - ax) * dx + (z0 - az) * dz) / l2, 0, 1), x = ax + dx * t, z = az + dz * t, d = Math.hypot(x0 - x, z0 - z); if (d < bd) { bd = d; qx = x; qz = z; } }
      const inside = inPoly(x0, z0, p);
      if (inside || bd < R) { let nx = x0 - qx, nz = z0 - qz; const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l; if (inside) { nx = -nx; nz = -nz; } pushOut(nx, nz, inside ? bd + R : R - bd, true); }
    }
    for (const t of treeGrid.near(cx(), cz(), 0)) { if (t.off) continue; const dx = cx() - t.x, dz = cz() - t.z, d = Math.hypot(dx, dz), r = R + t.r; if (d < r && d > 1e-4) pushOut(dx / d, dz / d, r - d, true); }
    for (const s of wallGrid.near(cx(), cz(), 0)) { const [d, qx, qz] = segDist(cx(), cz(), s); if (d < R + s.r && d > 1e-4) pushOut((cx() - qx) / d, (cz() - qz) / d, R + s.r - d, true); }
  }
  for (const c of ai) { if (c.off) continue; const dx = player.x - c.x, dz = player.z - c.z, d = Math.hypot(dx, dz); if (d < 1.9 && d > 1e-4) pushOut(dx / d, dz / d, 1.9 - d, false); }
  const m = 120;
  if (player.x < B.x0 - m) pushOut(1, 0, B.x0 - m - player.x, false); if (player.x > B.x1 + m) pushOut(-1, 0, player.x - B.x1 - m, false);
  if (player.z < B.z0 - m) pushOut(0, 1, B.z0 - m - player.z, false); if (player.z > B.z1 + m) pushOut(0, -1, player.z - B.z1 - m, false);
}
function poseBike(dt) {
  const y = H(player.x, player.z) + .02, g = bike.group;
  g.position.set(player.x, y, player.z); g.rotation.set(0, player.h, bike.lean, 'YXZ');
  for (const w of bike.wheels) w.rotation.x += bike.vf * dt / .34;
  bike.legs.forEach((l, i) => { l.rotation.x = Math.sin(bike.ph * 2.2 + i * Math.PI) * .55 - .25; });
  g.visible = bike.cam === 1;
  if (bike.lcdT -= dt, bike.lcdT <= 0) { bike.lcdT = .15; drawLCD(); }
}
function bikeCamera(dt, snap) {
  const fx = Math.sin(player.h), fz = Math.cos(player.h), y = H(player.x, player.z), sp = Math.abs(bike.vf);
  if (bike.cam === 0) {
    const bob = Math.sin(bike.ph * 4.4) * .012 * Math.min(1, sp / 3), roll = bike.lean * .4;
    const grade = (H(player.x + fx * 4, player.z + fz * 4) - H(player.x - fx * 2, player.z - fz * 2)) / 6;
    camera.position.set(player.x - fx * .05, y + 1.62 + bob, player.z - fz * .05);
    camera.rotation.set(-.09 + Math.atan(grade) * .7, player.h + Math.PI, -roll, 'YXZ');
    camPos.copy(camera.position); camLook.set(player.x + fx * 10, y + 1.2, player.z + fz * 10);
    camera.fov = lerp(camera.fov, 72 + sp * .4, snap ? 1 : dt * 3);
    bike.steerG.rotation.set(0, -bike.steer * .9, 0); bike.rig.rotation.z = 0; const port = camera.aspect < 1, D = port ? 1.25 : .87, ang = port ? .3 : .44; bike.rig.position.set(0, .52 - D * Math.tan(ang) - bob * .3 - (bike.trainer ? .07 : 0), .6 - D);
  } else {
    const want = new THREE.Vector3(player.x - fx * 3.6, y + 2.1, player.z - fz * 3.6), look = new THREE.Vector3(player.x + fx * 3, y + 1.1, player.z + fz * 3);
    const k = snap ? 1 : 1 - Math.exp(-dt * 6); camPos.lerp(want, k); camLook.lerp(look, k);
    camera.position.copy(camPos); camera.lookAt(camLook); camera.fov = lerp(camera.fov, 66, snap ? 1 : dt * 3);
  }
  camera.updateProjectionMatrix();
}
function renderRig() {
  if (!bike.on || bike.cam !== 0 || !bike.rigScene || state.screen !== 'drive') return;
  const c = bike.rigCam; c.fov = camera.fov; c.aspect = camera.aspect; c.updateProjectionMatrix();
  const [h2, d2] = bike.rigLights; h2.color.copy(hemi.color); h2.groundColor.copy(hemi.groundColor); h2.intensity = Math.max(.7, hemi.intensity * 1.1); d2.color.copy(sun.color); d2.intensity = Math.max(.5, sun.intensity * .55);
  bike.rigScene.environment = scene.environment;
  const ac = renderer.autoClear; renderer.autoClear = false; renderer.clearDepth(); renderer.render(bike.rigScene, c); renderer.autoClear = ac;
}
let crossT = 0, crossName = '';
function crossStreet(x, z, name) { // the nearest other named street, for "at ... Street"
  let best = '', bd = 45;
  for (const s of roadGrid.near(x, z, 3)) { if (!s.name || s.name === name || !DRIVE.has(s.cls)) continue; const [d] = segDist(x, z, s); if (d < bd) { bd = d; best = s.name; } }
  return best;
}

// ---------------------------------------------------------------- landmarks: pitches, the golf course, play parks, signs and flags
function polyFrame(a, s0) { // centre, main axis and size of an area polygon
  let cx = 0, cz = 0, n = 0; for (let i = s0; i < a.length; i += 2) { cx += a[i]; cz += a[i + 1]; n++; } cx /= n; cz /= n;
  let xx = 0, xz = 0, zz = 0; for (let i = s0; i < a.length; i += 2) { const dx = a[i] - cx, dz = a[i + 1] - cz; xx += dx * dx; xz += dx * dz; zz += dz * dz; }
  const ang = .5 * Math.atan2(2 * xz, xx - zz), ux = Math.cos(ang), uz = Math.sin(ang), vx = -uz, vz = ux;
  let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9, area = 0;
  for (let i = s0; i < a.length; i += 2) {
    const dx = a[i] - cx, dz = a[i + 1] - cz, u = dx * ux + dz * uz, v = dx * vx + dz * vz;
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    const j = i + 2 < a.length ? i + 2 : s0; area += a[i] * a[j + 1] - a[j] * a[i + 1];
  }
  const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
  return { x: cx + ux * cu + vx * cv, z: cz + uz * cu + vz * cv, ux, uz, vx, vz, L: u1 - u0, W: v1 - v0, area: Math.abs(area) / 2, ring: a.slice(s0) };
}
const fP = (f, u, v) => [f.x + f.ux * u + f.vx * v, f.z + f.uz * u + f.vz * v];
const LANDCOL = { navy: '#1d3557', green: '#1f4d33', slate: '#2d3338', stone: '#8d877c' };
function buildLandmarks() {
  const st = new MB(), C = c => new THREE.Color(c), lines = [], net = [], fence = [], fenceUV = [], txt = [], txtUV = [], flg = [], flgUV = [];
  const M = (x, y, z, ry = 0, sx = 1, sy = 1, sz = 1, rx = 0, rz = 0) => mat4(x, y, z, ry, sx, sy, sz, rx, rz);
  const tri = (arr, a, b, c) => arr.push(...a, ...b, ...c);
  const quad = (arr, a, b, c, d) => { tri(arr, a, b, c); tri(arr, a, c, d); };
  const uvq = (arr, u0, v0, u1, v1) => arr.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
  const free = (x, z) => !bldAt(x, z) && !(nearestRoad(x, z, true, 1)?.edge < .5);
  // white lines painted on the grass, following the ground
  const stripe = (x1, z1, x2, z2, w = .12) => {
    const L = Math.hypot(x2 - x1, z2 - z1) || 1, n = Math.max(1, Math.ceil(L / 3)), nx = -(z2 - z1) / L * w / 2, nz = (x2 - x1) / L * w / 2;
    for (let k = 0; k < n; k++) {
      const a = k / n, b = (k + 1) / n, ax = x1 + (x2 - x1) * a, az = z1 + (z2 - z1) * a, bx = x1 + (x2 - x1) * b, bz = z1 + (z2 - z1) * b;
      const pt = (x, z) => [x, H(x, z) + .05, z];
      quad(lines, pt(ax + nx, az + nz), pt(ax - nx, az - nz), pt(bx - nx, bz - nz), pt(bx + nx, bz + nz));
    }
  };
  const near = (x, z, re, r) => W.places.some(p => re.test(p.n) && Math.hypot(p.x - x, p.z - z) < r);
  // ---- football pitches: lines, goals with nets, and a fence round the school ones
  let pitches = 0;
  const pitchFrames = [];
  for (const a of W.areas) if (a[0] === 'pitch') {
    const f0 = polyFrame(a, 1); if (f0.area / (f0.L * f0.W) < .7) continue;
    if (f0.L > 140 && f0.L < 300 && f0.W > 50) { // two pitches drawn as one area: split it across its length
      for (const sg of [-1, 1]) { const [x, z] = fP(f0, sg * f0.L / 4, 0), L = f0.L / 2 - 4; pitchFrames.push(L >= f0.W ? { ...f0, x, z, L } : { ...f0, x, z, L: f0.W, W: L, ux: f0.vx, uz: f0.vz, vx: -f0.ux, vz: -f0.uz }); }
    } else pitchFrames.push(f0);
  }
  const CP = W.places.find(p => /Cormack/.test(p.n));
  for (const f of pitchFrames) {
    if (f.L < 24 || f.W < 14 || f.L > 140) continue;
    pitches++;
    const hl = f.L / 2 - 1.2, hw = f.W / 2 - 1.2, big = f.L > 70, seg = (u1, v1, u2, v2) => stripe(...fP(f, u1, v1), ...fP(f, u2, v2));
    seg(-hl, -hw, hl, -hw); seg(hl, -hw, hl, hw); seg(hl, hw, -hl, hw); seg(-hl, hw, -hl, -hw); seg(0, -hw, 0, hw);
    const cr = Math.min(9.15, hw * .35); for (let k = 0; k < 28; k++) { const a1 = k / 28 * 6.283, a2 = (k + 1) / 28 * 6.283; seg(Math.cos(a1) * cr, Math.sin(a1) * cr, Math.cos(a2) * cr, Math.sin(a2) * cr); }
    const vy = Math.atan2(f.vx, f.vz);
    for (const sg of [1, -1]) {
      const pd = Math.min(16.5, hl * .32), pw = Math.min(20.15, hw * .62), gd = Math.min(5.5, hl * .11), gw = Math.min(9.15, hw * .3);
      seg(sg * hl, -pw, sg * (hl - pd), -pw); seg(sg * (hl - pd), -pw, sg * (hl - pd), pw); seg(sg * (hl - pd), pw, sg * hl, pw);
      seg(sg * hl, -gw, sg * (hl - gd), -gw); seg(sg * (hl - gd), -gw, sg * (hl - gd), gw); seg(sg * (hl - gd), gw, sg * hl, gw);
      const [sx, sz] = fP(f, sg * (hl - pd * .67), 0); seg(sg * (hl - pd * .67) - .15, 0, sg * (hl - pd * .67) + .15, 0, .3);
      const gW = big ? 3.66 : 2.4, gH = big ? 2.44 : 1.8, bk = big ? 1.8 : 1.1;
      const [cx, cz] = fP(f, sg * hl, 0), gy = H(cx, cz);
      for (const v of [-gW, gW]) { const [px, pz] = fP(f, sg * hl, v); st.add(new THREE.CylinderGeometry(.06, .06, gH, 8), M(px, gy + gH / 2, pz), C('#f4f4f4')); addWallSeg(px, pz, px, pz, .15); }
      st.add(new THREE.CylinderGeometry(.06, .06, gW * 2, 8), M(cx, gy + gH, cz, vy, 1, 1, 1, Math.PI / 2), C('#f4f4f4'));
      const p3 = (u, v, y) => { const [x, z] = fP(f, u, v); return [x, gy + y, z]; }, bu = sg * (hl + bk);
      quad(net, p3(sg * hl, -gW, gH), p3(sg * hl, gW, gH), p3(bu, gW, gH * .55), p3(bu, -gW, gH * .55));
      quad(net, p3(bu, -gW, 0), p3(bu, gW, 0), p3(bu, gW, gH * .55), p3(bu, -gW, gH * .55));
      for (const v of [-gW, gW]) quad(net, p3(sg * hl, v, 0), p3(bu, v, 0), p3(bu, v, gH * .55), p3(sg * hl, v, gH));
    }
    // weld-mesh fence round school and club pitches, with a gate gap on one side
    if (CP && Math.hypot(f.x - CP.x, f.z - CP.z) < 320) { // floodlights round the training pitches
      for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1]]) {
        if (su === 0 && f.L < 90) continue;
        const [x, z] = fP(f, su * (hl + 5), sv * (hw + 5)); if (bldAt(x, z) || nearestRoad(x, z, true, 1)?.edge < 1) continue;
        const y = H(x, z), ht = 16, face = Math.atan2(f.x - x, f.z - z);
        st.add(new THREE.CylinderGeometry(.14, .26, ht, 8), M(x, y + ht / 2, z), C('#9aa3a8'));
        st.add(new THREE.BoxGeometry(2.4, 1.1, .35), M(x + Math.sin(face) * .35, y + ht + .2, z + Math.cos(face) * .35, face, 1, 1, 1, -.35), C('#2e3338'));
        st.add(new THREE.BoxGeometry(2.2, .9, .06), M(x + Math.sin(face) * .56, y + ht + .16, z + Math.cos(face) * .56, face, 1, 1, 1, -.35), C('#fffbe6'));
        addWallSeg(x, z, x, z, .3);
      }
    }
    if (near(f.x, f.z, /School|Academy|FC|Sports|Cormack/, 420)) {
      const eu = f.L / 2 + 3.5, ev = f.W / 2 + 3.5, corners = [[-eu, -ev], [eu, -ev], [eu, ev], [-eu, ev]];
      for (let k = 0; k < 4; k++) {
        const [u1, v1] = corners[k], [u2, v2] = corners[(k + 1) % 4], [x1, z1] = fP(f, u1, v1), [x2, z2] = fP(f, u2, v2), L = Math.hypot(x2 - x1, z2 - z1), n = Math.ceil(L / 2.5);
        for (let q = 0; q < n; q++) {
          if (k === 0 && Math.abs((q + .5) / n - .5) * L < 2.2) continue; // the gate
          const a = q / n, b = (q + 1) / n, ax = x1 + (x2 - x1) * a, az = z1 + (z2 - z1) * a, bx = x1 + (x2 - x1) * b, bz = z1 + (z2 - z1) * b, ay = H(ax, az), by = H(bx, bz);
          if (bldAt((ax + bx) / 2, (az + bz) / 2) || nearestRoad((ax + bx) / 2, (az + bz) / 2, true, 1)?.edge < 1) continue;
          quad(fence, [ax, ay, az], [bx, by, bz], [bx, by + 3, bz], [ax, ay + 3, az]); const l = L / n; fenceUV.push(0, 0, l, 0, l, 3, 0, 0, l, 3, 0, 3);
          st.add(new THREE.CylinderGeometry(.04, .04, 3.05, 6), M(ax, ay + 1.52, az), C('#25402c'));
          addWallSeg(ax, az, bx, bz, .1);
        }
      }
    }
  }
  // ---- the golf course: flags on the greens, golfers and buggies on the fairways
  const golfer = (x, z, ry, jumper, trousers, cap) => {
    const B = M(x, H(x, z), z, ry), add = (g, m, c) => st.add(g, B.clone().multiply(m), C(c)), cp = (r, l) => new THREE.CapsuleGeometry(r, l, 4, 8);
    for (const s of [1, -1]) add(cp(.075, .62), M(s * .12, .45, 0), trousers), add(new THREE.BoxGeometry(.12, .08, .27), M(s * .12, .05, .05), '#f2f2f2');
    add(cp(.16, .3), M(0, 1.1, .06, 0, 1.15, 1, .75, .32), jumper);
    add(new THREE.SphereGeometry(.11, 12, 8), M(0, 1.47, .22), '#e8bfa0');
    add(new THREE.SphereGeometry(.118, 12, 6, 0, 6.283, 0, 1.6), M(0, 1.5, .21), cap); add(new THREE.BoxGeometry(.2, .02, .12), M(0, 1.52, .34), cap);
    for (const s of [1, -1]) add(cp(.05, .42), M(s * .1, 1.1, .25, 0, 1, 1, 1, -.6, s * .15), jumper);
    add(new THREE.CylinderGeometry(.012, .012, 1.05, 5), M(0, .5, .48, 0, 1, 1, 1, -.32), '#c9cdd1'); add(new THREE.BoxGeometry(.1, .05, .06), M(0, .04, .64), '#2a2a2a');
    add(new THREE.CylinderGeometry(.13, .11, .85, 10), M(.65, .45, -.2, 0, 1, 1, 1, 0, -.22), ['#1d3557', '#7a1f2b', '#f2f2f2'][(x * 7 | 0) % 3 & 3] || '#1d3557');
    for (let k = 0; k < 4; k++) add(new THREE.CylinderGeometry(.025, .025, .12, 5), M(.72 + k * .03 - .05, .92, -.2 + (k % 2) * .05), '#d4d4d4');
  };
  const buggy = (x, z, ry) => {
    const B = M(x, H(x, z), z, ry), add = (g, m, c) => st.add(g, B.clone().multiply(m), C(c));
    add(new THREE.BoxGeometry(1.2, .45, 2.3), M(0, .55, 0), '#f1f1ee'); add(new THREE.BoxGeometry(1.1, .55, .5), M(0, .95, -.15), '#2a2d31');
    add(new THREE.BoxGeometry(1.25, .06, 1.7), M(0, 1.95, -.1), '#f1f1ee');
    for (const [px, pz] of [[.55, .6], [-.55, .6], [.55, -.8], [-.55, -.8]]) add(new THREE.CylinderGeometry(.03, .03, 1.2, 6), M(px, 1.35, pz), '#3a3d40');
    for (const [px, pz] of [[.55, .75], [-.55, .75], [.55, -.75], [-.55, -.75]]) add(new THREE.CylinderGeometry(.21, .21, .16, 12), M(px, .21, pz, 0, 1, 1, 1, 0, Math.PI / 2), '#17181a');
    add(new THREE.BoxGeometry(1, .08, .6), M(0, .35, 1.3), '#2a2d31'); add(new THREE.CylinderGeometry(.13, .11, .85, 10), M(0, .95, -1.05, 0, 1, 1, 1, -.3), '#1d3557');
  };
  let flags = 0, golfers = 0, ri = 0;
  for (const a of W.areas) if (a[0] === 'green') {
    const f = polyFrame(a, 1); if (!inPoly(f.x, f.z, f.ring) || f.area > 2500) continue;
    const y = H(f.x, f.z); flags++;
    st.add(new THREE.CylinderGeometry(.018, .018, 2.3, 6), M(f.x, y + 1.15, f.z), C('#f4f4f4'));
    st.add(new THREE.CylinderGeometry(.06, .06, .01, 10), M(f.x, y + .01, f.z), C('#111111'));
    const fl = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, .55, -.12, .02, 0, -.3, 0, 0, 0, 0, 0, -.3, 0, .55, -.12, .02], 3)); fl.computeVertexNormals();
    st.add(fl, M(f.x, y + 2.28, f.z, .5), C(flags % 2 ? '#e8b21a' : '#d32f2f'));
  }
  for (const a of W.areas) if (a[0] === 'fairway') {
    const f = polyFrame(a, 1); if (f.L < 40) continue;
    for (let k = 0; k < 3; k++) {
      const u = (rnd() - .5) * f.L * .7, v = (rnd() - .5) * f.W * .4, [x, z] = fP(f, u, v); if (!inPoly(x, z, f.ring) || !free(x, z)) continue;
      const ry = Math.atan2(f.ux, f.uz) + (rnd() < .5 ? Math.PI : 0), jc = ['#1d3557', '#c8102e', '#2f6b3a', '#f2f2f2', '#6b4a8a'][ri++ % 5];
      if (k < 2) { golfer(x, z, ry + Math.PI / 2, jc, ['#c9b99a', '#2b2d31', '#5a6168'][ri % 3], ['#f2f2f2', '#1d3557'][ri % 2]); golfers++; treeGrid.add({ x, z, r: .6 }, x, z, x, z); }
      else { buggy(x + f.vx * 4, z + f.vz * 4, ry); treeGrid.add({ x: x + f.vx * 4, z: z + f.vz * 4, r: 1.3 }, x, z, x, z); }
    }
  }
  // ---- play parks: swings, a slide and a climbing frame
  const swings = (x, z, ry, c) => {
    const B = M(x, H(x, z), z, ry), add = (g, m, col) => st.add(g, B.clone().multiply(m), C(col)), cy = (r, l) => new THREE.CylinderGeometry(r, r, l, 8);
    for (const sx of [-1.7, 1.7]) for (const s of [1, -1]) add(cy(.05, 2.5), M(sx, 1.15, s * .45, 0, 1, 1, 1, s * .38), c);
    add(cy(.06, 3.5), M(0, 2.32, 0, 0, 1, 1, 1, 0, Math.PI / 2), c);
    for (const sx of [-.65, .65]) { add(new THREE.BoxGeometry(.48, .05, .2), M(sx, .5, 0), '#222222'); for (const o of [-.2, .2]) add(cy(.01, 1.8), M(sx + o, 1.41, 0), '#9aa0a6'); }
  };
  const slide = (x, z, ry, c) => {
    const B = M(x, H(x, z), z, ry), add = (g, m, col) => st.add(g, B.clone().multiply(m), C(col)), cy = (r, l) => new THREE.CylinderGeometry(r, r, l, 8);
    add(new THREE.BoxGeometry(1, .08, 1), M(0, 1.5, 0), '#8a6a3a'); for (const [px, pz] of [[.45, .45], [-.45, .45], [.45, -.45], [-.45, -.45]]) add(cy(.05, 2.4), M(px, 1.2, pz), c);
    for (const s of [-.3, .3]) add(cy(.03, 1.8), M(s, .85, -.85, 0, 1, 1, 1, -.35), c); for (let k = 1; k < 6; k++) add(cy(.02, .6), M(0, k * .27, -.55 - k * .1, 0, 1, 1, 1, 0, Math.PI / 2), '#9aa0a6');
    add(new THREE.BoxGeometry(.6, .05, 3), M(0, .86, 1.75, 0, 1, 1, 1, .47), '#e8b21a'); for (const s of [-.3, .3]) add(new THREE.BoxGeometry(.04, .14, 3), M(s, .93, 1.75, 0, 1, 1, 1, .47), '#e8b21a');
  };
  const frame = (x, z, ry, c) => {
    const B = M(x, H(x, z), z, ry), add = (g, m, col) => st.add(g, B.clone().multiply(m), C(col)), cy = (r, l) => new THREE.CylinderGeometry(r, r, l, 8);
    for (const px of [-1, 1]) for (const pz of [-1, 1]) add(cy(.05, 2), M(px, 1, pz), c);
    for (const y of [1, 2]) for (const s of [-1, 1]) { add(cy(.04, 2), M(s, y, 0, 0, 1, 1, 1, Math.PI / 2), c); add(cy(.04, 2), M(0, y, s, 0, 1, 1, 1, 0, Math.PI / 2), c); }
    add(new THREE.BoxGeometry(2, .06, 2), M(0, 1, 0), '#3a7d44');
  };
  let parks = 0;
  for (const a of W.areas) if (a[0] === 'play') {
    const f = polyFrame(a, 1); if (f.area < 40) continue; parks++;
    const ry = Math.atan2(f.vx, f.vz), cols = ['#c8102e', '#1f5fbf', '#2f8a3a', '#e8a21a'];
    const items = f.L > 16 ? [[-5, swings], [0, slide], [5, frame]] : f.L > 9 ? [[-2.5, swings], [2.5, slide]] : [[0, slide]];
    items.forEach(([u, fn], k) => { const [x, z] = fP(f, u, 0); if (!inPoly(x, z, f.ring) || !free(x, z)) return; fn(x, z, ry + (fn === slide ? Math.PI / 2 : 0), cols[(k + parks) % 4]); treeGrid.add({ x, z, r: 1.5 }, x, z, x, z); });
  }
  // ---- entrance signs (schools, clubs, business parks) and company monoliths, all on one lettering sheet
  const sheet = mk(2048, 2048), sg = sheet.getContext('2d'); let cell = 0;
  const letter = (lines2, bg, fg, accent) => {
    if (cell >= 32) return null;
    const cx = (cell % 4) * 512, cy = Math.floor(cell / 4) * 256; cell++;
    sg.fillStyle = bg; sg.fillRect(cx, cy, 512, 256);
    if (accent) { sg.fillStyle = accent; sg.fillRect(cx, cy + 224, 512, 32); }
    sg.fillStyle = fg; sg.textAlign = 'center'; sg.textBaseline = 'middle';
    const [l1, l2] = lines2; let fs = 92; sg.font = `700 ${fs}px "Barlow Condensed", sans-serif`; while (sg.measureText(l1).width > 470 && fs > 30) { fs -= 4; sg.font = `700 ${fs}px "Barlow Condensed", sans-serif`; }
    sg.fillText(l1, cx + 256, cy + (l2 ? 92 : 112)); if (l2) { sg.font = '600 40px Barlow, sans-serif'; sg.fillText(l2, cx + 256, cy + 172, 470); }
    return [cx / 2048, 1 - (cy + 256) / 2048, (cx + 512) / 2048, 1 - cy / 2048];
  };
  const board = (x, z, ry, w, h, y0, uv, bg, posts) => { // a sign face with lettering, on posts or a plinth
    const B = M(x, H(x, z), z, ry), add = (g, m, c) => st.add(g, B.clone().multiply(m), C(c));
    add(new THREE.BoxGeometry(w + .12, h + .12, .12), M(0, y0 + h / 2, 0), bg);
    if (posts) for (const s of [-1, 1]) add(new THREE.CylinderGeometry(.05, .05, y0 + h, 8), M(s * (w / 2 - .2), (y0 + h) / 2, -.1), '#3a3d40');
    else add(new THREE.BoxGeometry(w + .3, y0, .5), M(0, y0 / 2, 0), LANDCOL.stone);
    const pt = (lx, ly) => { const v = new THREE.Vector3(lx, ly, .065).applyMatrix4(B); return [v.x, v.y, v.z]; };
    quad(txt, pt(-w / 2, y0), pt(w / 2, y0), pt(w / 2, y0 + h), pt(-w / 2, y0 + h)); uvq(txtUV, uv[0], uv[1], uv[2], uv[3]);
    addWallSeg(...fP({ x, z, ux: Math.cos(ry), uz: -Math.sin(ry), vx: 0, vz: 0 }, -w / 2, 0), ...fP({ x, z, ux: Math.cos(ry), uz: -Math.sin(ry), vx: 0, vz: 0 }, w / 2, 0), .2);
  };
  const flagSheet = mk(1024, 512), fg2 = flagSheet.getContext('2d');
  const FLAGS = [['#0065bd', '#ffffff', 'saltire'], ['#1d3557', '#ffffff'], ['#ffffff', '#1f5fbf'], ['#1f4d33', '#f2c230'], ['#c8102e', '#ffffff'], ['#0f6b6b', '#ffffff'], ['#e86a1a', '#1d3557'], ['#4a5560', '#7fc3ff']];
  FLAGS.forEach(([b, f, kind], i) => {
    const x = (i % 4) * 256, y = Math.floor(i / 4) * 256; fg2.fillStyle = b; fg2.fillRect(x, y, 256, 256);
    fg2.fillStyle = f; if (kind === 'saltire') { fg2.save(); fg2.beginPath(); fg2.rect(x, y, 256, 256); fg2.clip(); fg2.strokeStyle = f; fg2.lineWidth = 42; fg2.beginPath(); fg2.moveTo(x, y); fg2.lineTo(x + 256, y + 256); fg2.moveTo(x + 256, y); fg2.lineTo(x, y + 256); fg2.stroke(); fg2.restore(); }
    else { fg2.fillRect(x, y + 150, 256, 46); fg2.beginPath(); fg2.arc(x + 70, y + 80, 38, 0, 7); fg2.fill(); }
  });
  const pole = (x, z, fi, h = 7) => {
    const y = H(x, z); st.add(new THREE.CylinderGeometry(.045, .06, h, 8), M(x, y + h / 2, z), C('#f0f0f0')); st.add(new THREE.SphereGeometry(.08, 8, 6), M(x, y + h + .04, z), C('#d4af37'));
    const u0 = (fi % 4) * .25, v1 = 1 - Math.floor(fi / 4) * .5, v0 = v1 - .5, wx = .92, wz = .38, n = 8, fw = 1.8, fh = 1.1, top = y + h - .15;
    for (let k = 0; k < n; k++) {
      const a = k / n, b = (k + 1) / n, wa = Math.sin(a * 5 + fi) * .12 * a, wb = Math.sin(b * 5 + fi) * .12 * b;
      const P2 = (t, w, yy) => [x + wx * t * fw - wz * w, yy, z + wz * t * fw + wx * w];
      quad(flg, P2(a, wa, top - fh), P2(b, wb, top - fh), P2(b, wb, top), P2(a, wa, top));
      flgUV.push(u0 + a * .25, v0, u0 + b * .25, v0, u0 + b * .25, v1, u0 + a * .25, v0, u0 + b * .25, v1, u0 + a * .25, v1);
    }
    addWallSeg(x, z, x, z, .2);
  };
  const roadside = (x, z, back) => { // a spot just off the nearest road, facing it
    const rr = nearestRoad(x, z, true, 8); if (!rr) return null;
    const [d, qx, qz] = segDist(x, z, rr.s); let nx = x - qx, nz = z - qz;
    if (d < 1) { const L = Math.hypot(rr.s.x2 - rr.s.x1, rr.s.z2 - rr.s.z1) || 1; nx = -(rr.s.z2 - rr.s.z1) / L; nz = (rr.s.x2 - rr.s.x1) / L; } else { nx /= d; nz /= d; }
    for (const o of [back, back + 2, back + 4]) { const sx = qx + nx * (rr.s.hw + o), sz = qz + nz * (rr.s.hw + o); if (free(sx, sz)) return [sx, sz, Math.atan2(-nx, -nz), nx, nz]; }
    return null;
  };
  let signs = 0;
  for (const p of W.places) {
    let style = null;
    if (/Cormack/.test(p.n)) style = ['#c8102e', '#ffffff', '#ffffff', 'Aberdeen FC training ground', 4];
    else if (/School|Academy/.test(p.n)) style = [LANDCOL.navy, '#ffffff', '#f2c230', 'Aberdeenshire Council', 0];
    else if (/Golf/.test(p.n)) style = [LANDCOL.green, '#f2e6c4', '#c9a227', 'Visitors welcome', 3];
    else if (/Business Park|Industrial Estate/.test(p.n)) style = [LANDCOL.slate, '#ffffff', '#7fc3ff', 'Westhill', 1];
    else if (/Leisure|Sports|Swimming|Community Centre|Library|Milne Hall|Playing Fields|FC/.test(p.n)) style = [LANDCOL.navy, '#ffffff', '#7fc3ff', 'Aberdeenshire', -1];
    if (!style) continue;
    const spot = roadside(p.x, p.z, 3); if (!spot) continue;
    const [x, z, ry, nx, nz] = spot, uv = letter([p.n, style[3]], style[0], style[1], style[2]); if (!uv) continue;
    const park = /Business Park|Industrial/.test(p.n), cp = /Cormack/.test(p.n);
    board(x, z, ry, park || cp ? 3.6 : 2.6, park || cp ? 1.5 : 1.25, park ? .9 : 1.1, uv, style[0], !park); signs++;
    if (style[4] >= 0) { const lx = Math.cos(ry), lz = -Math.sin(ry); for (let k = 0; k < (park || cp ? 3 : 1); k++) { const px = x + lx * (2.6 + k * 1.6) + nx * 1.5, pz = z + lz * (2.6 + k * 1.6) + nz * 1.5; if (free(px, pz)) pole(px, pz, park ? 1 + ((k + 1) % 7) : style[4]); } }
  }
  const seen = new Set();
  for (const b of binfo) {
    if (!b.name || b.shop || seen.has(b.name) || !(b.kind === BK.OFFICE || b.kind === BK.IND) || /Exchange|Scottish Water|Mountain Rescue/.test(b.name)) continue;
    const spot = roadside(b.cx, b.cz, 3.5); if (!spot) continue;
    const [x, z, ry, nx, nz] = spot; seen.add(b.name);
    const uv = letter([b.name], LANDCOL.slate, '#ffffff', null); if (!uv) break;
    const B = M(x, H(x, z), z, ry); st.add(new THREE.BoxGeometry(1.7, 2.5, .35), B.clone().multiply(M(0, 1.25, -.12)), C('#3a4148'));
    board(x, z, ry, 1.5, .78, 1.45, uv, LANDCOL.slate, true); signs++;
    const fi = 1 + (hashStr(b.name) % 7), lx = Math.cos(ry), lz = -Math.sin(ry);
    for (const o of [2.4, 3.8]) { const px = x + lx * o + nx * 1.2, pz = z + lz * o + nz * 1.2; if (free(px, pz)) pole(px, pz, fi); }
  }
  // ---- put it all in the scene
  const mesh = new THREE.Mesh(st.build(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .7, side: THREE.DoubleSide })); mesh.castShadow = true; mesh.receiveShadow = true; scene.add(mesh);
  const geo = (pos, uv) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); if (uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.computeVertexNormals(); return g; };
  if (lines.length) { const m = new THREE.Mesh(geo(lines), new THREE.MeshLambertMaterial({ color: '#f4f4ef', side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8 })); m.receiveShadow = true; scene.add(m); }
  if (net.length) scene.add(new THREE.Mesh(geo(net), new THREE.MeshStandardMaterial({ color: '#e6e6e6', transparent: true, opacity: .32, side: THREE.DoubleSide, depthWrite: false })));
  if (fence.length) {
    const fc = mk(64, 64), g = fc.getContext('2d'); g.strokeStyle = '#2f5a3a'; g.lineWidth = 3; for (let k = 0; k <= 64; k += 16) { g.beginPath(); g.moveTo(k, 0); g.lineTo(k, 64); g.stroke(); } for (let k = 0; k <= 64; k += 32) { g.beginPath(); g.moveTo(0, k); g.lineTo(64, k); g.stroke(); }
    const t = new THREE.CanvasTexture(fc); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4;
    scene.add(new THREE.Mesh(geo(fence, fenceUV), new THREE.MeshStandardMaterial({ map: t, transparent: true, alphaTest: .25, side: THREE.DoubleSide, roughness: .6 })));
  }
  if (txt.length) { const t = new THREE.CanvasTexture(sheet); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; scene.add(new THREE.Mesh(geo(txt, txtUV), new THREE.MeshStandardMaterial({ map: t, roughness: .55 }))); }
  if (flg.length) { const t = new THREE.CanvasTexture(flagSheet); t.colorSpace = THREE.SRGBColorSpace; const m = new THREE.Mesh(geo(flg, flgUV), new THREE.MeshStandardMaterial({ map: t, side: THREE.DoubleSide, roughness: .85 })); m.castShadow = true; scene.add(m); }
  return { pitches, flags, golfers, parks, signs };
}

// ---------------------------------------------------------------- labels: landmarks, hills, lochs
const labels = [], farLabels = [];
function labelSprite(text, big) {
  const c = mk(512, 112), g = c.getContext('2d');
  g.font = `600 ${big ? 50 : 46}px "Barlow Condensed", sans-serif`;
  const tw = Math.min(480, g.measureText(text).width + 44);
  g.fillStyle = big ? 'rgba(255,255,255,.92)' : 'rgba(16,24,31,.85)'; g.beginPath(); g.roundRect((512 - tw) / 2, 10, tw, 76, 18); g.fill();
  g.beginPath(); g.moveTo(240, 85); g.lineTo(256, 106); g.lineTo(272, 85); g.fill();
  g.fillStyle = big ? '#17222b' : '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 256, 49, 460);
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: canvasTex(c), transparent: true, depthWrite: false, fog: !big }));
}
function buildLabels() {
  for (const p of W.places) {
    const sp = labelSprite(p.n); sp.scale.set(36, 36 * 112 / 512, 1); sp.position.set(p.x, H(p.x, p.z) + 26, p.z);
    sp.renderOrder = 5; scene.add(sp); labels.push(sp);
  }
  for (const h of [...W.hills.map(h => ({ ...h, n: `${h.n} · ${Math.round(h.h)} m` })), ...W.lakes.filter(l => /Loch/.test(l.n))]) {
    const sp = labelSprite(h.n, true); const y = h.h ?? (W.outer ? 85 : 80);
    sp.position.set(h.x, y + 90, h.z); sp.renderOrder = 6; scene.add(sp); farLabels.push(sp);
  }
}

// ---------------------------------------------------------------- cars
// ---------------------------------------------------------------- cars: smooth lofted bodies, glossy paint, tinted glass, alloys
class MB { // merges geometries keeping their own (smooth) normals
  constructor() { this.p = []; this.n = []; this.c = []; this.i = []; }
  add(geo, m = M4, col = WHITE3) {
    const g = geo.clone(); g.applyMatrix4(m); if (!g.attributes.normal) g.computeVertexNormals();
    const P = g.attributes.position.array, N = g.attributes.normal.array, base = this.p.length / 3, cnt = P.length / 3;
    for (let k = 0; k < P.length; k++) { this.p.push(P[k]); this.n.push(N[k]); }
    for (let k = 0; k < cnt; k++) this.c.push(col.r, col.g, col.b);
    if (g.index) for (const k of g.index.array) this.i.push(base + k); else for (let k = 0; k < cnt; k++) this.i.push(base + k);
    return this;
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3)); g.setIndex(this.i); g.computeBoundingSphere(); return g;
  }
}
const WHITE3 = new THREE.Color('#ffffff');
// loft rings (each an array of [x, y]) placed along z into one smooth surface; closed rings get end caps
function loft(rings, zs, closed = true, caps = true) {
  const M = rings[0].length, pos = [], idx = [];
  rings.forEach((r, s) => { for (const [x, y] of r) pos.push(x, y, zs[s]); });
  for (let s = 0; s < rings.length - 1; s++) for (let k = 0; k < (closed ? M : M - 1); k++) {
    const a = s * M + k, b = s * M + (k + 1) % M, c = a + M, d = b + M; idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  if (!caps || !closed) return [g];
  const out = [g];
  for (const [s, flip] of [[0, true], [rings.length - 1, false]]) {
    const r = rings[s], cp = [], ci = []; let cx = 0, cy = 0; for (const [x, y] of r) { cx += x / M; cy += y / M; }
    cp.push(cx, cy, zs[s]); for (const [x, y] of r) cp.push(x, y, zs[s]);
    for (let k = 0; k < M; k++) { const a = 1 + k, b = 1 + (k + 1) % M; flip ? ci.push(0, a, b) : ci.push(0, b, a); }
    const cg = new THREE.BufferGeometry(); cg.setAttribute('position', new THREE.Float32BufferAttribute(cp, 3)); cg.setIndex(ci); cg.computeVertexNormals(); out.push(cg);
  }
  return out;
}
// a rounded section: half-widths at bottom and top, rounded corners, ring runs top centre → right → bottom → left
function section(hwB, hwT, yB, yT, rB, rT, bulge = 0) {
  const pts = [], n = 4, H2 = Math.max(.001, yT - yB);
  rT = Math.min(rT, H2 / 2, hwT * .9); rB = Math.min(rB, H2 / 2, hwB * .9);
  const right = [];
  for (let k = 0; k <= n; k++) { const a = Math.PI / 2 * (1 - k / n); right.push([hwT - rT + Math.cos(a) * rT, yT - rT + Math.sin(a) * rT]); } // top corner
  for (let k = 1; k < 4; k++) { const t = k / 4, y = yT - rT - (H2 - rT - rB) * t, w = lerp(hwT, hwB, t) + Math.sin(t * Math.PI) * bulge; right.push([w, y]); }
  for (let k = 0; k <= n; k++) { const a = -Math.PI / 2 * (k / n); right.push([hwB - rB + Math.cos(a) * rB, yB + rB + Math.sin(a) * rB]); } // bottom corner
  pts.push([0, yT], ...right, [0, yB]);
  for (let k = right.length - 1; k >= 0; k--) pts.push([-right[k][0], right[k][1]]);
  return pts;
}
const CARTYPES = {
  hatch: { L: 4.15, W: 1.78, bot: .3, bon: .88, belt: 1.0, roof: 1.46, ws: .95, rf: .15, rr: -1.4, re: -1.98, deck: null, wb: 1.3, wr: .32, bulge: .04 },
  saloon: { L: 4.6, W: 1.82, bot: .3, bon: .86, belt: .98, roof: 1.43, ws: 1.05, rf: .25, rr: -.95, re: -1.6, deck: .98, wb: 1.38, wr: .33, bulge: .04 },
  estate: { L: 4.7, W: 1.82, bot: .3, bon: .88, belt: 1.0, roof: 1.46, ws: 1.1, rf: .3, rr: -2.0, re: -2.28, deck: null, wb: 1.4, wr: .33, bulge: .04 },
  suv: { L: 4.55, W: 1.9, bot: .44, bon: 1.08, belt: 1.13, roof: 1.75, ws: 1.15, rf: .5, rr: -1.75, re: -2.22, deck: null, wb: 1.38, wr: .38, bulge: .05 },
};
const carParts = {};
function carModel(type, noWheels = false) {
  const key = type + (noWheels ? '-nw' : '');
  if (carParts[key]) return carParts[key];
  const T2 = CARTYPES[type], L2 = T2.L / 2, hw0 = T2.W / 2;
  const body = new MB(), glass = new MB(), trim = new MB(), chrome = new MB(), lamp = new MB(), tail = new MB();
  const sm = (a, b, t) => { t = clamp((t - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const hwAt = z => { const f = z > 0 ? sm(L2 - .55, L2, z) : sm(-L2 + .45, -L2, z); return hw0 * (1 - .13 * f * f) ; };
  const botAt = z => T2.bot + .1 * Math.pow(Math.max(0, Math.abs(z) - (L2 - .45)) / .45, 2);
  const topAt = z => {
    if (z >= T2.ws) return lerp(T2.belt, T2.bon - .1, sm(T2.ws, L2, z)) - .06 * sm(L2 - .3, L2, z);
    if (T2.deck != null && z <= T2.re) return T2.deck - .14 * sm(-L2 + .3, -L2, z);
    return T2.belt - .1 * sm(-L2 + .25, -L2, z);
  };
  // lower body
  const zs = [], rings = [];
  for (let k = 0; k <= 28; k++) { const z = -L2 + T2.L * k / 28; zs.push(z); const hw = hwAt(z); rings.push(section(hw - .04, hw - .08, botAt(z), topAt(z), .12, .12, T2.bulge)); }
  for (const g of loft(rings, zs)) body.add(g);
  // greenhouse: glass, with a body-coloured roof skin on top
  const roofAt = z => {
    if (z > T2.rf) return lerp(T2.roof, T2.belt, Math.pow(sm(T2.rf, T2.ws, z), 1.15));
    if (z < T2.rr) return lerp(T2.roof, T2.deck != null ? T2.deck : T2.belt, Math.pow(sm(T2.rr, T2.re, z), 1.1));
    return T2.roof + .02 * Math.cos((z - (T2.rf + T2.rr) / 2) / (T2.rf - T2.rr) * Math.PI);
  };
  const gz = [], gr = [], rz = [], rRing = [];
  for (let k = 0; k <= 24; k++) {
    const z = T2.re + (T2.ws - T2.re) * k / 24, hw = hwAt(z), yb = topAt(z) - .03, yt = Math.max(yb + .005, roofAt(z));
    gz.push(z); gr.push(section(hw - .1, hw - .3, yb, yt, .02, .1));
    if (z >= T2.rr - .05 && z <= T2.rf + .05) {
      const s = section(hw - .1, hw - .3, yb, yt + .012, .02, .1), top = s.slice(s.length - 6).concat(s.slice(0, 7)); // over the top only
      rz.push(z); rRing.push(top.map(([x, y]) => [x * 1.005, y + .006]));
    }
  }
  for (const g of loft(gr, gz)) glass.add(g);
  if (rRing.length > 1) for (const g of loft(rRing, rz, false)) body.add(g);
  // pillars between front and rear side windows
  const bz = (T2.rf + T2.rr) / 2 + .1;
  for (const s of [1, -1]) { const hw = hwAt(bz); trim.add(new THREE.BoxGeometry(.03, roofAt(bz) - topAt(bz) - .06, .12), mat4(s * (hw - .2), (roofAt(bz) + topAt(bz)) / 2, bz, 0, 1, 1, 1, 0, s * .18), new THREE.Color('#0c0d0f')); }
  // wheels and arches
  const wr = T2.wr, tread = hw0 - .13;
  const wheels = [[tread, T2.wb], [-tread, T2.wb], [tread, -T2.wb], [-tread, -T2.wb]];
  const tyre = new THREE.CylinderGeometry(wr, wr, .24, 22).rotateZ(Math.PI / 2), rim = new THREE.CylinderGeometry(wr * .64, wr * .64, .245, 22).rotateZ(Math.PI / 2);
  for (const [x, z] of wheels) {
    trim.add(new THREE.CircleGeometry(wr * 1.17, 18, 0, Math.PI).rotateY(Math.sign(x) * Math.PI / 2), mat4(Math.sign(x) * (hwAt(z) - .01), wr, z), new THREE.Color('#050506'));
    if (noWheels) continue;
    trim.add(tyre, mat4(x, wr, z), new THREE.Color('#151517'));
    chrome.add(rim, mat4(x + Math.sign(x) * .005, wr, z), new THREE.Color('#9da3a9'));
    for (let k = 0; k < 5; k++) chrome.add(new THREE.BoxGeometry(.03, wr * 1.15, .07), mat4(x + Math.sign(x) * .118, wr, z, 0, 1, 1, 1, k * Math.PI * 2 / 5), new THREE.Color('#c9cdd1'));
    trim.add(new THREE.CylinderGeometry(wr * .2, wr * .2, .25, 10).rotateZ(Math.PI / 2), mat4(x + Math.sign(x) * .02, wr, z), new THREE.Color('#2a2c2f'));
  }
  // front: lamps, grille, plate, lower valance
  const nose = T2.bon - .2, ft = L2 - .04;
  for (const s of [1, -1]) {
    lamp.add(new THREE.BoxGeometry(.46, .13, .1), mat4(s * (hw0 - .38), nose + .02, ft - .1, s * -.35));
    tail.add(new THREE.BoxGeometry(.4, .16, .08), mat4(s * (hw0 - .3), topAt(-L2 + .1) - .16, -L2 + .1, s * .3));
    body.add(new THREE.BoxGeometry(.07, .09, .2), mat4(s * (hwAt(T2.ws) - .02), topAt(T2.ws) + .06, T2.ws - .25), WHITE3); // mirrors
  }
  trim.add(new THREE.BoxGeometry(.7, .16, .06), mat4(0, nose - .02, ft + .02), new THREE.Color('#0f1012'));
  trim.add(new THREE.BoxGeometry(.52, .11, .02), mat4(0, botAt(L2) + .2, L2 + .015), new THREE.Color('#f4f4f0'));
  trim.add(new THREE.BoxGeometry(.52, .11, .02), mat4(0, topAt(-L2) - .32, -L2 - .015), new THREE.Color('#f2c230'));
  trim.add(new THREE.BoxGeometry(hw0 * 1.7, .14, .1), mat4(0, botAt(L2) + .05, L2 - .05), new THREE.Color('#141517'));
  trim.add(new THREE.BoxGeometry(hw0 * 1.7, .14, .1), mat4(0, botAt(-L2) + .05, -L2 + .05), new THREE.Color('#141517'));
  for (const s of [1, -1]) trim.add(new THREE.BoxGeometry(.04, .08, T2.L * .55), mat4(s * (hw0 - .05), T2.bot + .06, 0), new THREE.Color('#141517')); // sills
  const P = { body: body.build(), glass: glass.build(), trim: trim.build(), chrome: chrome.build(), lamp: lamp.build(), tail: tail.build(), T: T2 };
  carParts[key] = P; return P;
}
const CARMAT = {
  glass: new THREE.MeshPhysicalMaterial({ color: '#18222c', metalness: .3, roughness: .04, envMapIntensity: 1.8 }),
  trim: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .75, metalness: .1 }),
  chrome: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .22, metalness: 1, envMapIntensity: 1.3 }),
  lamp: new THREE.MeshStandardMaterial({ color: '#d9dcde', roughness: .1, metalness: .6, emissive: '#fff1d6', emissiveIntensity: 0 }),
  tail: new THREE.MeshStandardMaterial({ color: '#4a0808', roughness: .2, emissive: '#ff1408', emissiveIntensity: .15 }),
};
const paintCache = new Map();
function paint(col) {
  let m = paintCache.get(col); if (m) return m;
  m = new THREE.MeshPhysicalMaterial({ color: col, metalness: .45, roughness: .32, clearcoat: 1, clearcoatRoughness: .05, envMapIntensity: 1.25 });
  paintCache.set(col, m); return m;
}
function carGroup(type, col, shadows = true, noWheels = false) {
  const P = carModel(type, noWheels), g = new THREE.Group();
  for (const [k, mat] of [['body', paint(col)], ['glass', CARMAT.glass], ['trim', CARMAT.trim], ['chrome', CARMAT.chrome], ['lamp', CARMAT.lamp], ['tail', CARMAT.tail]]) {
    const m = new THREE.Mesh(P[k], mat); m.castShadow = shadows && (k === 'body' || k === 'trim'); g.add(m); g[k] = m;
  }
  return g;
}
const TYPELIST = ['hatch', 'hatch', 'saloon', 'estate', 'suv', 'suv', 'hatch'];

const player = {
  x: 0, z: 0, h: 0, vx: 0, vz: 0, steer: 0, y: 0, pitch: 0, roll: 0, wheelRot: 0,
  group: new THREE.Group(), body: null, wheels: [], tailMat: CARMAT.tail.clone(),
};
function wheelGeo(wr) {
  const t = new MB(), c = new MB();
  t.add(new THREE.CylinderGeometry(wr, wr, .24, 24).rotateZ(Math.PI / 2), M4, new THREE.Color('#151517'));
  t.add(new THREE.CylinderGeometry(wr * .2, wr * .2, .25, 10).rotateZ(Math.PI / 2), M4, new THREE.Color('#2a2c2f'));
  c.add(new THREE.CylinderGeometry(wr * .64, wr * .64, .245, 24).rotateZ(Math.PI / 2), M4, new THREE.Color('#9da3a9'));
  for (let k = 0; k < 5; k++) for (const s of [1, -1]) c.add(new THREE.BoxGeometry(.03, wr * 1.15, .07), mat4(s * .118, 0, 0, 0, 1, 1, 1, k * Math.PI * 2 / 5), new THREE.Color('#c9cdd1'));
  return [t.build(), c.build()];
}
function buildPlayer(color) {
  if (player.body) player.group.remove(player.body);
  const g = carGroup('hatch', color, true, true); // the player's own wheels turn and steer
  g.tail.material = player.tailMat; player.body = g; player.group.add(g);
  if (!player.wheels.length) {
    const [tg, cg] = wheelGeo(.32);
    for (const [x, z] of [[.76, 1.3], [-.76, 1.3], [.76, -1.3], [-.76, -1.3]]) {
      const pivot = new THREE.Group(); pivot.position.set(x, .32, z);
      const w = new THREE.Group(); const a = new THREE.Mesh(tg, CARMAT.trim), b = new THREE.Mesh(cg, CARMAT.chrome); a.castShadow = true; w.add(a, b);
      pivot.add(w); player.group.add(pivot); player.wheels.push({ pivot, w, front: z > 0 });
    }
    scene.add(player.group);
  }
}

// ---------------------------------------------------------------- indoor ride (smart trainer over Bluetooth, Zwift style)
// Talks to a Wattbike (or any FTMS / cycling-power trainer) with Web Bluetooth. Power sets the speed through
// a simple road-bike model; the road's gradient goes back to the trainer so hills feel like hills.
const TR = {
  dev: null, hrDev: null, ctrl: null, ftms: false, power: 0, cad: 0, hr: 0, lastData: 0, lastHR: 0,
  kg: store.get('rideKg', 75), routeId: store.get('rideRoute', 'loop'), diff: store.get('rideDiff', 50), simW: store.get('rideSimW', 180),
  pts: null, cum: null, el: null, len: 0, s: 0, v: 0, lap: 0, lapT: 0, t: 0, d: 0, climb: 0, eSum: 0, best: store.get('rideBestLap', 0),
  sentG: 99, sendT: 0, busy: false, pw: 0, crank: null, pacers: [], hudT: 0, profW: 0, rec: [], recT: 0, startTs: 0, lapTimes: [],
};
const BT = { FTMS: 0x1826, BIKE: 0x2ad2, CTRL: 0x2ad9, CPS: 0x1818, CPM: 0x2a63, CSC: 0x1816, CSM: 0x2a5b, HRS: 0x180d, HRM: 0x2a37 };
function btProblem() {
  if (!navigator.bluetooth) return /iPhone|iPad|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document
    ? 'Safari on iPhone and iPad has no Bluetooth for web pages. Try the free Bluefy browser, or Chrome on Android, Windows or Mac.'
    : 'This browser has no Web Bluetooth. Use Chrome or Edge on Android, Windows or Mac.';
  try { if (document.featurePolicy && !document.featurePolicy.allowsFeature('bluetooth')) return 'Bluetooth is switched off for pages shown inside claude.ai. Open the game on its own page to connect.'; } catch {}
  return '';
}
function rideStatus(msg) { const el = $('rstat'); if (el) el.textContent = msg; }
function rideConnUI() {
  $('rconn').textContent = TR.dev ? `Trainer: ${TR.dev.name || 'connected'}` : 'Connect trainer';
  $('rconn').classList.toggle('on', !!TR.dev);
  $('rhrb').textContent = TR.hrDev ? `Heart rate: ${TR.hrDev.name || 'connected'}` : 'Connect heart rate';
  $('rhrb').classList.toggle('on', !!TR.hrDev);
}
async function connectTrainer() {
  const why = btProblem(); if (why) { rideStatus(why); return; }
  try {
    rideStatus('Choose your Wattbike in the list…');
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [BT.FTMS] }, { services: [BT.CPS] }, { namePrefix: 'Wattbike' }], optionalServices: [BT.FTMS, BT.CPS, BT.CSC, BT.HRS] });
    rideStatus('Connecting…');
    const gatt = await dev.gatt.connect();
    dev.addEventListener('gattserverdisconnected', () => { TR.dev = null; TR.ctrl = null; TR.power = 0; TR.cad = 0; rideConnUI(); rideStatus('Trainer disconnected'); if (bike.trainer) toast('Trainer disconnected', 'Back to keyboard power'); });
    let ok = false;
    try {
      const fs = await gatt.getPrimaryService(BT.FTMS), data = await fs.getCharacteristic(BT.BIKE);
      data.addEventListener('characteristicvaluechanged', e => parseBikeData(e.target.value)); await data.startNotifications(); ok = true; TR.ftms = true;
      try { // take control so we can send hills
        const c = await fs.getCharacteristic(BT.CTRL); c.addEventListener('characteristicvaluechanged', () => {}); await c.startNotifications();
        await c.writeValueWithResponse(new Uint8Array([0x00])); await c.writeValueWithResponse(new Uint8Array([0x07])); TR.ctrl = c; TR.sentG = 99;
      } catch (e) { TR.ctrl = null; }
    } catch (e) { }
    if (!ok) {
      const cs = await gatt.getPrimaryService(BT.CPS), m = await cs.getCharacteristic(BT.CPM);
      m.addEventListener('characteristicvaluechanged', e => parsePower(e.target.value)); await m.startNotifications(); ok = true;
    }
    if (TR.ftms) { // some trainers leave cadence out of the FTMS data and send it on the power or cadence service instead
      try { const cs = await gatt.getPrimaryService(BT.CPS), m = await cs.getCharacteristic(BT.CPM); m.addEventListener('characteristicvaluechanged', e => parsePower(e.target.value, true)); await m.startNotifications(); } catch (e) { }
    }
    try { const ss = await gatt.getPrimaryService(BT.CSC), m = await ss.getCharacteristic(BT.CSM); m.addEventListener('characteristicvaluechanged', e => parseCSC(e.target.value)); await m.startNotifications(); } catch (e) { }
    try { const hs = await gatt.getPrimaryService(BT.HRS), h = await hs.getCharacteristic(BT.HRM); h.addEventListener('characteristicvaluechanged', e => parseHR(e.target.value)); await h.startNotifications(); } catch (e) { }
    TR.dev = dev; rideConnUI();
    rideStatus(TR.ctrl ? 'Connected. Hills will change the resistance.' : 'Connected. Power and cadence only (this trainer won\'t take hill changes).');
  } catch (e) {
    rideStatus(e && e.name === 'NotFoundError' ? 'No trainer picked. Pedal so it wakes up, then try again.' : e && e.name === 'SecurityError' ? 'Bluetooth is blocked here. Open the game on its own page to connect.' : `Couldn't connect: ${e && e.message || e}`);
  }
}
async function connectHR() {
  const why = btProblem(); if (why) { rideStatus(why); return; }
  try {
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [BT.HRS] }] });
    const gatt = await dev.gatt.connect(), hs = await gatt.getPrimaryService(BT.HRS), h = await hs.getCharacteristic(BT.HRM);
    h.addEventListener('characteristicvaluechanged', e => parseHR(e.target.value)); await h.startNotifications();
    dev.addEventListener('gattserverdisconnected', () => { TR.hrDev = null; rideConnUI(); });
    TR.hrDev = dev; rideConnUI(); rideStatus('Heart rate connected');
  } catch (e) { if (!(e && e.name === 'NotFoundError')) rideStatus(`Couldn't connect heart rate: ${e && e.message || e}`); }
}
function parseBikeData(v) { // FTMS Indoor Bike Data
  const f = v.getUint16(0, true); let o = 2;
  if (!(f & 1)) o += 2; if (f & 2) o += 2;
  if (f & 4) { const c = v.getUint16(o, true) / 2; if (c > 0 || !TR.cadAlt) { TR.cad = c; TR.cadFtms = true; } o += 2; } if (f & 8) o += 2;
  if (f & 16) o += 3; if (f & 32) o += 2;
  if (f & 64) { TR.power = Math.max(0, v.getInt16(o, true)); o += 2; } if (f & 128) o += 2;
  if (f & 256) o += 5;
  if (f & 512) { const h = v.getUint8(o); if (h) { TR.hr = h; TR.lastHR = performance.now(); } o += 1; }
  TR.lastData = performance.now();
}
function crankCad(revs, t) { // cadence from cumulative crank revolutions and the last crank event time (1/1024 s)
  const p = TR.crank, now = performance.now();
  if (p) { const dr = (revs - p.r + 65536) % 65536, dt = ((t - p.t + 65536) % 65536) / 1024; if (dr > 0 && dr < 10 && dt > 0) { TR.cad = dr / dt * 60; TR.cadAlt = true; } else if (now - p.at > 2500) TR.cad = 0; }
  if (!p || revs !== p.r) TR.crank = { r: revs, t, at: now };
}
function parsePower(v, cadOnly) { // Cycling Power Measurement
  const f = v.getUint16(0, true); if (!cadOnly) TR.power = Math.max(0, v.getInt16(2, true)); let o = 4;
  if (f & 1) o += 1; if (f & 4) o += 2; if (f & 16) o += 6;
  if (f & 32) crankCad(v.getUint16(o, true), v.getUint16(o + 2, true));
  if (!cadOnly) TR.lastData = performance.now();
}
function parseCSC(v) { // Cycling Speed and Cadence
  const f = v.getUint8(0); let o = 1; if (f & 1) o += 6;
  if (f & 2) crankCad(v.getUint16(o, true), v.getUint16(o + 2, true));
}
function parseHR(v) { const f = v.getUint8(0); TR.hr = f & 1 ? v.getUint16(1, true) : v.getUint8(1); TR.lastHR = performance.now(); }
async function sendGrade(g) { // FTMS Set Indoor Bike Simulation Parameters
  if (!TR.ctrl || TR.busy) return; TR.busy = true;
  const b = new DataView(new ArrayBuffer(7)); b.setUint8(0, 0x11); b.setInt16(1, 0, true); b.setInt16(3, Math.round(g * 100), true); b.setUint8(5, 40); b.setUint8(6, 51);
  try { await TR.ctrl.writeValueWithResponse(b.buffer); TR.sentG = g; } catch (e) { }
  TR.busy = false;
}
// a loop of Westhill on real roads, through the bike stations in order round the town
// rides to pick from: waypoints in riding order (x, z in metres), or null for the original loop through the bike stations
const RIDE_ROUTES = [
  { id: 'loop', n: 'Westhill loop', d: 'Round the whole town', way: null },
  { id: 'centre', n: 'Town centre spin', d: 'Short, mostly flat, past the shops', way: [[528, -209], [644, -10], [807, -192], [781, -528], [619, -361], [335, -426], [360, -193]] },
  { id: 'heights', n: 'Westhill Heights climb', d: 'Up to the top of town, then fly back down', way: [[-291, -219], [-285, -477], [-186, -809], [-270, -1014], [86, -1152], [571, -914], [584, -777], [781, -528], [807, -192], [528, -209]] },
  { id: 'west', n: 'Westdyke and Broadstraik', d: 'The west side, rolling', way: [[-468, -228], [-545, 37], [-845, 108], [-944, 134], [-1341, -381], [-1205, -699], [-948, -621], [-792, -572], [-544, -506]] },
  { id: 'big', n: 'Big countryside loop', d: 'Out east past Borrowstone and round the edges', way: [[528, -209], [1322, 188], [2393, -622], [584, -777], [86, -1152], [-514, -1008], [-1205, -699], [-1341, -381], [-845, 108], [-291, -219]] },
];
const ROUTE_CACHE = {};
const routeOf = id => RIDE_ROUTES.find(r => r.id === id) || RIDE_ROUTES[0];
function buildRideLoop() {
  const id = routeOf(TR.routeId).id; if (ROUTE_CACHE[id]) { Object.assign(TR, ROUTE_CACHE[id]); return true; }
  const RT = routeOf(id); let way = RT.way;
  if (!way) {
    const st = bike.stations; if (st.length < 3) return false;
    let cx = 0, cz = 0; for (const s of st) { cx += s.x; cz += s.z; } cx /= st.length; cz /= st.length;
    way = st.map(s => [s.x, s.z]).filter(([x, z]) => Math.hypot(x - cx, z - cz) > 250).sort((a, b) => Math.atan2(a[1] - cz, a[0] - cx) - Math.atan2(b[1] - cz, b[0] - cx));
  }
  const used = new Set(), out = []; TR.L = [];
  const trunkK = RT.way ? 8 : 2; // new routes keep off the A944 and the bypass
  const cost = (e, ei) => e.len * (e.cls === 'track' ? 12 : e.cls === 'service' ? 12 : e.cls === 'motorway' || e.cls === 'trunk' ? trunkK : 1) * (used.has(ei) ? 4 : 1);
  for (let i = 0; i < way.length; i++) {
    const a = streetNode(...way[i]), b = streetNode(...way[(i + 1) % way.length]); if (a < 0 || b < 0 || a === b) continue;
    const r = routeEdges(a, n => n === b, cost, used); if (r) TR.L.push(...r);
  }
  { // patch any gap between legs so the loop is one connected chain
    const fixed = []; for (let k = 0; k < TR.L.length; k++) { const q = TR.L[k], nx = TR.L[(k + 1) % TR.L.length]; fixed.push(q); const e1 = eEnd(q.ei, q.fwd), s2 = eStart(nx.ei, nx.fwd); if (e1 !== s2) { const pr = routeEdges(e1, n => n === s2, cost); if (pr) fixed.push(...pr); } }
    TR.L = fixed;
  }
  // drop in-and-out spurs (a cul-de-sac ridden there and back)
  const stk = []; for (const q of TR.L) { const t = stk[stk.length - 1]; if (t && t.ei === q.ei && t.fwd !== q.fwd) stk.pop(); else stk.push(q); }
  while (stk.length > 2 && stk[0].ei === stk[stk.length - 1].ei && stk[0].fwd !== stk[stk.length - 1].fwd) { stk.shift(); stk.pop(); }
  TR.L = stk; for (const q of TR.L) for (const pt of edgePts(q.ei, q.fwd)) out.push(pt);
  TR.Lat = new Map(); TR.Lc = []; TR.Lraw = 0;
  TR.L.forEach((q, k) => { const n0 = eStart(q.ei, q.fwd); if (!TR.Lat.has(n0)) TR.Lat.set(n0, []); TR.Lat.get(n0).push(k); TR.Lc.push(TR.Lraw); TR.Lraw += edges[q.ei].len; });
  if (out.length < 10) return false;
  // resample every 2 m, set to the left of the road, then smooth
  const raw = []; for (const p of out) { const l = raw[raw.length - 1]; if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) > .5) raw.push(p); }
  raw.push(raw[0]);
  const rs = []; let carry = 0;
  for (let i = 1; i < raw.length; i++) {
    const [x1, z1] = raw[i - 1], [x2, z2] = raw[i], L = Math.hypot(x2 - x1, z2 - z1);
    for (let s = carry; s < L; s += 2) rs.push([x1 + (x2 - x1) * s / L, z1 + (z2 - z1) * s / L]);
    carry = (carry - L) % 2; if (carry < 0) carry += 2;
  }
  const n = rs.length, sm = (arr, k) => arr.map((_, i) => { let x = 0, z = 0; for (let j = -k; j <= k; j++) { const q = arr[(i + j + n) % n]; x += q[0]; z += q[1]; } return [x / (2 * k + 1), z / (2 * k + 1)]; });
  const c = sm(rs, 3), pts = [];
  for (let i = 0; i < n; i++) {
    const a = c[(i - 2 + n) % n], b = c[(i + 2) % n], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1, tx = dx / L, tz = dz / L;
    const r = nearestRoad(c[i][0], c[i][1], true), off = r ? clamp(r.s.hw - 1.3, .8, 3.2) : 1.5;
    pts.push([c[i][0] + tz * off, c[i][1] - tx * off]);
  }
  const P = sm(pts, 2), cum = new Float64Array(n + 1), el = new Float32Array(n);
  for (let i = 1; i <= n; i++) cum[i] = cum[i - 1] + Math.hypot(P[i % n][0] - P[i - 1][0], P[i % n][1] - P[i - 1][1]);
  const e0 = P.map(([x, z]) => H(x, z));
  for (let i = 0; i < n; i++) { let s = 0; for (let j = -4; j <= 4; j++) s += e0[(i + j + n) % n]; el[i] = s / 9; }
  TR.pts = P; TR.cum = cum; TR.el = el; TR.len = cum[n];
  let up = 0; for (let i = 0; i < n; i++) up += Math.max(0, el[(i + 1) % n] - el[i]); TR.loopClimb = up;
  ROUTE_CACHE[id] = { pts: TR.pts, cum: TR.cum, el: TR.el, len: TR.len, loopClimb: TR.loopClimb, L: TR.L, Lat: TR.Lat, Lc: TR.Lc, Lraw: TR.Lraw };
  return true;
}
const bestKey = () => TR.routeId === 'loop' ? 'rideBestLap' : 'rideBestLap-' + TR.routeId;
function pickRoute(id) {
  if (id !== TR.routeId) TR.started = false; // a new route means a new ride
  TR.routeId = routeOf(id).id; store.set('rideRoute', TR.routeId); TR.best = store.get(bestKey(), 0); routeUI();
}
function routeUI() {
  const ready = nodes.length > 0;
  $('rroutes').innerHTML = RIDE_ROUTES.map(r => { const c = ROUTE_CACHE[r.id]; return `<button class="q${r.id === TR.routeId ? ' on' : ''}" data-r="${r.id}"><b>${r.n}</b><span>${c ? `${(c.len / 1000).toFixed(1)} km · ${Math.round(c.loopClimb)} m up` : r.d}</span></button>`; }).join('');
  if (ready && !routeUI.busy && RIDE_ROUTES.some(r => !ROUTE_CACHE[r.id])) { // work the routes out once the map is loaded, then show their stats
    routeUI.busy = true; setTimeout(() => { const keep = TR.routeId, save = { pts: TR.pts, cum: TR.cum, el: TR.el, len: TR.len, loopClimb: TR.loopClimb, L: TR.L, Lat: TR.Lat, Lc: TR.Lc, Lraw: TR.Lraw };
      if (!bike.built) buildBike(); for (const r of RIDE_ROUTES) if (!ROUTE_CACHE[r.id]) { TR.routeId = r.id; try { buildRideLoop(); } catch (e) {} }
      TR.routeId = keep; Object.assign(TR, save); routeUI.busy = false; routeUI(); }, 30); }
}
function streetNode(x, z) { // nearest junction on a proper street (not a car park or track)
  let best = -1, bd = 1e9;
  for (let r = 2; r < 40 && best < 0; r += 6) for (const n of nodeGrid.near(x, z, r)) { if (!nodes[n].adj.some(ei => !/service|track|path|footway/.test(edges[ei].cls))) continue; const d = Math.hypot(nodes[n].x - x, nodes[n].z - z); if (d < bd) { bd = d; best = n; } }
  return best;
}
function ridePos(s) { // -> [x, z, elev, tx, tz]
  const n = TR.pts.length; s = ((s % TR.len) + TR.len) % TR.len;
  let lo = 0, hi = n; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (TR.cum[m] <= s) lo = m; else hi = m; }
  const a = TR.pts[lo], b = TR.pts[(lo + 1) % n], t = (s - TR.cum[lo]) / ((TR.cum[lo + 1] - TR.cum[lo]) || 1);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, TR.el[lo] + (TR.el[(lo + 1) % n] - TR.el[lo]) * t, b[0] - a[0], b[1] - a[1]];
}
const rideGrade = s => (ridePos(s + 12)[2] - ridePos(s - 12)[2]) / 24;
// riders to chase: they hold a steady power on the same loop
const PACERS = [{ n: 'Nicola', w: 150, kg: 62, c: '#d8457a' }, { n: 'Christopher', w: 245, kg: 78, c: '#f2c230' }, { n: 'Russell', w: 205, kg: 64, c: '#2f7fd6' }];
function bikeSpeed(v, P, kg, g, draft, dt) {
  const m = kg + 9, Fd = Math.min(P / Math.max(v, .6), 420), th = Math.atan(g);
  const F = Fd - m * 9.81 * Math.sin(th) - .004 * m * 9.81 * Math.cos(th) - .5 * 1.2 * .32 * v * v * (draft ? .68 : 1);
  return Math.max(0, v + F / (m + 1.2) * dt);
}
function buildPacers() {
  if (TR.pacers.length) return;
  for (const [i, p] of PACERS.entries()) {
    const g = bike.group.clone(true), ri = bike.group.children.indexOf(bike.rider), rm = g.children[ri];
    const geo = bike.rider.geometry.clone(), ca = geo.getAttribute('color'), top = new THREE.Color('#2b3a4a'), jc = new THREE.Color(p.c);
    if (ca) { for (let k = 0; k < ca.count; k++) if (Math.abs(ca.getX(k) - top.r) < .03 && Math.abs(ca.getY(k) - top.g) < .03 && Math.abs(ca.getZ(k) - top.b) < .03) ca.setXYZ(k, jc.r, jc.g, jc.b); ca.needsUpdate = true; }
    rm.geometry = geo; g.visible = false; scene.add(g);
    const tag = labelSprite(`${p.n} · ${p.w} W`); tag.material.depthTest = false; tag.renderOrder = 10; tag.scale.multiplyScalar(.55); tag.visible = false; scene.add(tag);
    const legs = bike.legs.map(l => g.children[bike.group.children.indexOf(l)]).filter(Boolean);
    TR.pacers.push({ ...p, g, tag, s: 0, v: 0, h: 0, ph: i, legs });
  }
}
// ---- junctions: the rider follows the road network edge by edge; the loop is just the default at each junction
function routeEdges(from, isT, costFn, used, maxCost = 1e9) { // Dijkstra to the nearest node where isT(n); -> [{ei, fwd}]
  const dist = new Map([[from, 0]]), prev = new Map(), heap = [[0, from]]; let hit = -1;
  const push = it => { heap.push(it); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [d, n] = pop(); if (d > dist.get(n)) continue; if (n !== from && isT(n)) { hit = n; break; } if (d > maxCost) break;
    for (const ei of nodes[n].adj) { const e = edges[ei], m = e.a === n ? e.b : e.a, nd = d + costFn(e, ei); if (nd < (dist.has(m) ? dist.get(m) : Infinity)) { dist.set(m, nd); prev.set(m, ei); push([nd, m]); } }
  }
  if (hit < 0) return null;
  const out = []; let n = hit;
  while (n !== from) { const ei = prev.get(n), e = edges[ei], fwd = e.b === n; out.unshift({ ei, fwd }); if (used) used.add(ei); n = fwd ? e.a : e.b; }
  return out;
}
const eStart = (ei, fwd) => fwd ? edges[ei].a : edges[ei].b, eEnd = (ei, fwd) => fwd ? edges[ei].b : edges[ei].a;
function edgePts(ei, fwd) { const p = edges[ei].pts, o = []; for (let i = 0; i < p.length; i += 2) o.push([p[i], p[i + 1]]); if (!fwd) o.reverse(); return o; }
function edgeDir(ei, fwd, atEnd) { // unit direction ~10 m into the edge from its start, or arriving at its end
  const p = edgePts(ei, fwd); if (atEnd) p.reverse(); let i = 1, d = 0; while (i < p.length - 1 && d < 10) { d += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); if (d < 10) i++; }
  let dx = p[i][0] - p[0][0], dz = p[i][1] - p[0][1]; if (atEnd) { dx = -dx; dz = -dz; } const L = Math.hypot(dx, dz) || 1; return [dx / L, dz / L];
}
function appendEdge(ei, fwd, k) {
  const T = TR.trk, e = edges[ei], raw = edgePts(ei, fwd), n = raw.length, off = clamp(e.w / 2 - 1.2, .8, 3.2), pts = [];
  for (let i = 0; i < n; i++) { const a = raw[Math.max(0, i - 1)], b = raw[Math.min(n - 1, i + 1)], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1; pts.push([raw[i][0] + dz / L * off, raw[i][1] - dx / L * off]); }
  if (T.x.length) { // round the corner: cut the last few metres of the old edge and the first few of the new, join them with a curve
    const pr = TR.recs[TR.recs.length - 1], [jx, jz] = raw[0], Rt = Math.min(off + 5, edges[pr.ei].len * .4), Rh = Math.min(off + 5, e.len * .4), minC = Math.max(TR.s + 6, pr.t0 + 1);
    while (T.x.length > 2 && Math.hypot(T.x[T.x.length - 1] - jx, T.z[T.z.length - 1] - jz) < Rt && T.c[T.c.length - 2] > minC) { T.x.pop(); T.z.pop(); T.c.pop(); T.e.pop(); }
    let h = 0; while (h < pts.length - 2 && Math.hypot(pts[h][0] - jx, pts[h][1] - jz) < Rh) h++;
    pts.splice(0, h);
    const n0 = T.x.length, ax = T.x[n0 - 1], az = T.z[n0 - 1], bx = T.x[n0 - 2], bz = T.z[n0 - 2], [cx, cz] = pts[0], [dx2, dz2] = pts[Math.min(1, pts.length - 1)];
    let ux = ax - bx, uz = az - bz, vx = dx2 - cx, vz = dz2 - cz; const lu = Math.hypot(ux, uz) || 1, lv = Math.hypot(vx, vz) || 1; ux /= lu; uz /= lu; vx /= lv; vz /= lv;
    const den = ux * vz - uz * vx; let qx = (ax + cx) / 2, qz = (az + cz) / 2;
    if (Math.abs(den) > .15) { const t = ((cx - ax) * vz - (cz - az) * vx) / den; const t2 = ((cx - ax) * uz - (cz - az) * ux) / den; if (t > 0 && t < 12 && t2 < 0 && t2 > -12) { qx = ax + ux * t; qz = az + uz * t; } }
    const curve = []; for (let i = 1; i < 6; i++) { const t = i / 6, a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, c = t * t; curve.push([a * ax + b * qx + c * cx, a * az + b * qz + c * cz]); }
    pts.unshift(...curve);
    if (TR.recs.length) TR.recs[TR.recs.length - 1].t1 = T.c[T.c.length - 1];
  }
  const t0 = T.c.length ? T.c[T.c.length - 1] : 0;
  let lx, lz; if (T.x.length) { lx = T.x[T.x.length - 1]; lz = T.z[T.z.length - 1]; } else { lx = pts[0][0]; lz = pts[0][1]; T.x.push(lx); T.z.push(lz); T.c.push(0); T.e.push(H(lx, lz)); }
  let carry = 0;
  for (const [x, z] of pts) {
    const L = Math.hypot(x - lx, z - lz); if (L < .3) continue;
    for (let s = 2 - carry; s <= L; s += 2) { const px = lx + (x - lx) * s / L, pz = lz + (z - lz) * s / L; T.c.push(T.c[T.c.length - 1] + Math.hypot(px - T.x[T.x.length - 1], pz - T.z[T.z.length - 1])); T.x.push(px); T.z.push(pz); T.e.push(H(px, pz)); }
    carry = (carry + L) % 2; lx = x; lz = z;
  }
  TR.recs.push({ ei, fwd, k, t0, t1: T.c[T.c.length - 1] });
  clearRideLine(t0);
}
function clearRideLine(t0) { // move parked cars that sit where the ride line cuts a corner or clips a drive
  const T = TR.trk; let i0 = T.c.length - 1; while (i0 > 0 && T.c[i0 - 1] >= t0 - 8) i0--;
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9; for (let i = i0; i < T.x.length; i++) { x0 = Math.min(x0, T.x[i]); x1 = Math.max(x1, T.x[i]); z0 = Math.min(z0, T.z[i]); z1 = Math.max(z1, T.z[i]); }
  let hit = false;
  for (const sl of parkSlots) {
    if (sl.ride || sl.x < x0 - 4 || sl.x > x1 + 4 || sl.z < z0 - 4 || sl.z > z1 + 4) continue;
    for (let i = i0; i < T.x.length; i++) if (Math.abs(T.x[i] - sl.x) < 3.4 && Math.abs(T.z[i] - sl.z) < 3.4 && Math.hypot(T.x[i] - sl.x, T.z[i] - sl.z) < 3.4) { sl.ride = true; hit = true; break; }
  }
  if (hit) updateTown(true);
}
function trackPos(s) { // -> [x, z, elev, tx, tz]
  const T = TR.trk, n = T.c.length; s = clamp(s, 0, T.c[n - 1]);
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T.c[m] <= s) lo = m; else hi = m; }
  const t = (s - T.c[lo]) / ((T.c[hi] - T.c[lo]) || 1);
  return [T.x[lo] + (T.x[hi] - T.x[lo]) * t, T.z[lo] + (T.z[hi] - T.z[lo]) * t, T.e[lo] + (T.e[hi] - T.e[lo]) * t, T.x[hi] - T.x[lo], T.z[hi] - T.z[lo]];
}
const trackGrade = s => { let g = 0; for (const d of [8, 14, 20]) g += (trackPos(s + d)[2] - trackPos(s - d)[2]) / (2 * d); return g / 3; };
const routeCost = (e, ei) => e.len * (e.cls === 'track' || e.cls === 'service' ? 12 : 1);
const TURNNAME = a => Math.abs(a) < 25 ? ['Straight on', '↑'] : a > 0 ? (a < 60 ? ['Bear left', '↖'] : a < 140 ? ['Left', '←'] : ['Sharp left', '↰']) : (a > -60 ? ['Bear right', '↗'] : a > -140 ? ['Right', '→'] : ['Sharp right', '↱']);
function junctionOpts(rec) {
  const m = eEnd(rec.ei, rec.fwd), [ix, iz] = edgeDir(rec.ei, rec.fwd, true), opts = [], want = rec.k >= 0 ? TR.L[(rec.k + 1) % TR.L.length] : null;
  const cands = []; for (const ei of nodes[m].adj) { const e = edges[ei]; if (e.a === m) cands.push([ei, true]); if (e.b === m) cands.push([ei, false]); }
  for (const [ei, fwd] of cands) {
    const e = edges[ei], isWant = want && want.ei === ei && want.fwd === fwd;
    if (!isWant && ei === rec.ei && fwd !== rec.fwd) continue;
    const [ox, oz] = edgeDir(ei, fwd, false), ang = Math.atan2(ox * iz - oz * ix, ox * ix + oz * iz) * 180 / Math.PI;
    if (Math.abs(ang) > 165 && !isWant) continue;
    const minor = !isWant && (e.cls === 'service' || e.cls === 'track' || e.len < 60 && nodes[eEnd(ei, fwd)].adj.length < 2); // car parks, tracks, stubs that just stop
    if (opts.some(o => o.ei === ei && o.fwd === fwd)) continue;
    const nL = TR.L.length, base = rec.k >= 0 ? rec.k + 1 : 0, ks = (TR.Lat.get(m) || []).filter(q => TR.L[q].ei === ei && TR.L[q].fwd === fwd);
    let k = isWant ? base % nL : null; if (k == null && ks.length) k = ks.reduce((b, q) => ((q - base) % nL + nL) % nL < ((b - base) % nL + nL) % nL ? q : b);
    const p = edgePts(ei, fwd), mid = p[Math.min(p.length - 1, Math.max(1, (p.length / 2) | 0))], r = nearestRoad(mid[0], mid[1], true);
    opts.push({ ei, fwd, k: k == null ? -1 : k, ang, minor, name: r && r.s.name || CLSNAME[e.cls] || 'Road' });
  }
  if (opts.some(o => !o.minor)) for (let i = opts.length - 1; i >= 0; i--) if (opts[i].minor) opts.splice(i, 1);
  const stub = o => edges[o.ei].len < 60 && nodes[eEnd(o.ei, o.fwd)].adj.length < 2 && !(want && want.ei === o.ei && want.fwd === o.fwd);
  if (opts.some(o => !stub(o))) for (let i = opts.length - 1; i >= 0; i--) if (stub(opts[i])) opts.splice(i, 1);
  if (!opts.length) { opts.push({ ei: rec.ei, fwd: !rec.fwd, k: -1, ang: 180, name: 'Dead end', uturn: true }); return { m, opts, sel: 0 }; }
  opts.sort((a, b) => b.ang - a.ang);
  let def = -1;
  if (rec.k >= 0) def = opts.findIndex(o => o.k === (rec.k + 1) % TR.L.length);
  if (def < 0) { let bg = 1e9; const base = rec.k >= 0 ? rec.k + 1 : 0; opts.forEach((o, i) => { if (o.k < 0) return; const gap = ((o.k - base) % TR.L.length + TR.L.length) % TR.L.length; if (gap < bg) { bg = gap; def = i; } }); }
  if (def < 0) { const back = routeEdges(m, n => TR.Lat.has(n), routeCost, null, 6000); if (back) { def = opts.findIndex(o => o.ei === back[0].ei && o.fwd === back[0].fwd); if (def >= 0) opts[def].back = true; } }
  if (def < 0) { let b = 1e9; opts.forEach((o, i) => { if (Math.abs(o.ang) < b) { b = Math.abs(o.ang); def = i; } }); }
  return { m, opts, sel: def, def };
}
function renderTurns() {
  const J = TR.next, el = $('rturn');
  if (!J || J.opts.length < 2) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  el.innerHTML = J.opts.map((o, i) => { const [t, ar] = TURNNAME(o.ang); return `<button data-i="${i}" class="${i === J.sel ? 'sel' : ''}"><b>${ar} ${t}</b><span>${o.name.replace(/[&<>"']/g, '')}${o.k >= 0 ? ' · loop' : o.back ? ' · back to loop' : ''}</span></button>`; }).join('');
}
function updateJunction(dt) {
  const rec = TR.recs[TR.recs.length - 1], toEnd = TR.trk.c[TR.trk.c.length - 1] - TR.s;
  if (!TR.next && toEnd < 110) { TR.next = junctionOpts(rec); renderTurns(); }
  const l = held('left'), r = held('right');
  if (TR.next && TR.next.opts.length > 1) { if (l && !TR.kl) { TR.next.sel = Math.max(0, TR.next.sel - 1); renderTurns(); } if (r && !TR.kr) { TR.next.sel = Math.min(TR.next.opts.length - 1, TR.next.sel + 1); renderTurns(); } }
  TR.kl = l; TR.kr = r;
  if (TR.next && toEnd < 22) {
    const J = TR.next, o = J.opts[J.sel]; TR.next = null; renderTurns();
    if (o.k === 0 && rec.k === TR.L.length - 1) lapDone();
    if (o.k < 0 && J.def != null && J.sel !== J.def) TR.lapOk = false;
    if (o.uturn) toast('Dead end', 'Turning round');
    else if (o.k >= 0 && rec.k < 0) toast('Back on the loop');
    appendEdge(o.ei, o.fwd, o.k);
  }
  while (TR.ri < TR.recs.length - 1 && TR.s >= TR.recs[TR.ri + 1].t0) TR.ri++;
  const cr = TR.recs[TR.ri]; TR.onLoop = cr.k >= 0;
  if (TR.onLoop) { const f = clamp((TR.s - cr.t0) / ((cr.t1 - cr.t0) || 1), 0, 1); TR.ls = (TR.Lc[cr.k] + f * edges[cr.ei].len) * TR.len / TR.Lraw; }
}
function lapDone() {
  TR.lap++; const lt = TR.lapT; TR.lapT = 0;
  if (TR.lapOk) { TR.lapTimes.push(Math.round(lt)); const nb = !TR.best || lt < TR.best; if (nb) { TR.best = lt; store.set(bestKey(), lt); } chime(); toast(`Lap ${TR.lap} done`, `${fmtT(lt)}${nb ? ' · best lap' : ''}`); }
  else { chime(); toast(`Lap ${TR.lap}`, 'You took a detour, so no lap time'); }
  TR.lapOk = true;
}
function resetTrack() {
  TR.trk = { x: [], z: [], e: [], c: [] }; TR.recs = []; TR.ri = 0; TR.next = null; TR.lapOk = true; TR.ls = 0; TR.onLoop = true;
  appendEdge(TR.L[0].ei, TR.L[0].fwd, 0); renderTurns();
}
function startRide(fresh) {
  if (!bike.built) buildBike();
  if (!buildRideLoop()) { toast('Couldn\'t plan a loop'); return false; }
  buildPacers();
  bike.on = true; bike.trainer = true; player.group.visible = false; bike.group.visible = bike.cam === 1;
  for (const s of bike.stations) { s.zone.visible = false; s.lab.visible = false; }
  setTarget(null);
  if (fresh || !TR.started) {
    if (TR.rec.length) finishRide(TR.startTs, TR.rec, TR.lapTimes);
    Object.assign(TR, { s: 0, v: 0, lap: 0, lapT: 0, t: 0, d: 0, climb: 0, eSum: 0, started: true, sentG: 99, pw: 0, rec: [], recT: 0, startTs: Date.now(), lapTimes: [] });
    TR.pacers.forEach((p, i) => { p.s = 25 + i * 18; p.v = 0; });
    resetTrack();
    const [x, z, , tx, tz] = trackPos(0); Object.assign(player, { x, z, h: Math.atan2(tx, tz), vx: 0, vz: 0, speed: 0 });
    bike.vf = 0; bike.steer = 0; bike.lean = 0;
    toast(routeOf(TR.routeId).n, `${(TR.len / 1000).toFixed(1)} km · ${Math.round(TR.loopClimb)} m of climbing · ${TR.dev ? 'start pedalling' : isTouch ? 'hold ▲ to pedal' : 'hold W to pedal'}`);
  }
  TR.pacers.forEach(p => { p.g.visible = true; p.tag.visible = true; });
  return true;
}
function stopRide() {
  if (parkSlots.some(s => s.ride)) { for (const s of parkSlots) s.ride = false; updateTown(true); }
  bike.trainer = false; TR.pacers.forEach(p => { p.g.visible = false; p.tag.visible = false; });
  if (TR.ctrl) sendGrade(0);
}
function ridePower(dt) {
  const live = TR.dev && performance.now() - TR.lastData < 3000;
  let P, cad;
  if (live) { P = TR.power; cad = TR.cad; }
  else { const ped = held('up'); P = ped ? TR.simW : 0; cad = ped ? 82 + TR.simW / 40 : 0; }
  TR.pw = lerp(TR.pw, P, Math.min(1, dt * 3)); TR.cadNow = cad; return { P, cad, live };
}
function ridePhysics(dt) {
  const { P, cad } = ridePower(dt), g = trackGrade(TR.s), hx = Math.sin(player.h), hz = Math.cos(player.h);
  const near = TR.pacers.some(p => { const dx = p.g.position.x - player.x, dz = p.g.position.z - player.z, f = dx * hx + dz * hz; return f > 1.2 && f < 6 && Math.abs(dx * hz - dz * hx) < 1.2; });
  let v = bikeSpeed(TR.v, P, TR.kg, g, near, dt);
  if (held('down')) v = Math.max(0, v - 6 * dt);
  const e0 = trackPos(TR.s)[2]; TR.s += v * dt; TR.d += v * dt; TR.v = v; TR.t += dt; TR.lapT += dt; TR.eSum += P * dt;
  const e1 = trackPos(TR.s)[2]; if (e1 > e0) TR.climb += e1 - e0;
  updateJunction(dt);
  if ((TR.recT += dt) >= 1) { TR.recT -= 1; recSample(P, cad); }
  const [x, z, , tx, tz] = trackPos(TR.s), [ax, az] = trackPos(TR.s + 4), want = Math.atan2(ax - x, az - z);
  let dh = want - player.h; while (dh > Math.PI) dh -= 6.283; while (dh < -Math.PI) dh += 6.283;
  const yaw = dh * Math.min(1, dt * 8) / dt; player.h += dh * Math.min(1, dt * 8);
  player.vx = (x - player.x) / dt; player.vz = (z - player.z) / dt; player.x = x; player.z = z;
  bike.vf = v; bike.steer = lerp(bike.steer, clamp(dh * 1.5, -.4, .4), Math.min(1, dt * 6));
  bike.lean = lerp(bike.lean, clamp(-yaw * v / 9.8, -.3, .3), Math.min(1, dt * 5));
  bike.ph += cad / 60 * 6.283 / 2.2 * dt;
  player.speed = v; player.vf = v; player.thr = 0; player.brk = 0; player.slip = 0; player.onRoad = true; player.steer = bike.steer;
  player.road = nearestRoad(player.x, player.z, true);
  for (const p of TR.pacers) {
    const pg = rideGrade(p.s), ahead = TR.onLoop ? ((TR.ls - p.s) % TR.len + TR.len) % TR.len : 99;
    p.v = bikeSpeed(p.v, p.w * (1 + .25 * clamp(pg * 10, -1, 1)), p.kg, pg, ahead > 1.2 && ahead < 6, dt); p.s = (p.s + p.v * dt) % TR.len; p.ph += p.v * dt * 1.4;
  }
  if ((TR.sendT -= dt) <= 0) { TR.sendT = 1; const tg = clamp(g * 100 * TR.diff / 100, -8, 15); if (Math.abs(tg - TR.sentG) > .3) sendGrade(+tg.toFixed(1)); }
}
function poseRiders(dt) {
  for (const p of TR.pacers) {
    const [x, z, , tx, tz] = ridePos(p.s), L = Math.hypot(tx, tz) || 1, off = p.n === 'Nicola' ? 0 : p.n === 'Russell' ? -.9 : -.5;
    const px = x + tz / L * off, pz = z - tx / L * off, h = Math.atan2(tx, tz);
    let dh = h - p.h; while (dh > Math.PI) dh -= 6.283; while (dh < -Math.PI) dh += 6.283; p.h += dh * Math.min(1, dt * 6);
    const y = H(px, pz) + .02; p.g.position.set(px, y, pz); p.g.rotation.set(0, p.h, 0, 'YXZ'); p.g.visible = true;
    p.legs.forEach((l, i) => { l.rotation.x = Math.sin(p.ph * 2.2 + i * Math.PI) * .55 - .25; });
    p.tag.position.set(p.g.position.x, y + 2.5, p.g.position.z);
    p.tag.visible = Math.hypot(px - player.x, pz - player.z) < 160;
  }
}
const fmtT = t => `${Math.floor(t / 3600) ? Math.floor(t / 3600) + ':' : ''}${String(Math.floor(t / 60) % 60).padStart(Math.floor(t / 3600) ? 2 : 1, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
function updateRideHUD(dt) {
  if ((TR.hudT -= dt) > 0) return; TR.hudT = .25;
  const live = TR.dev && performance.now() - TR.lastData < 3000, hr = performance.now() - TR.lastHR < 5000 ? TR.hr : 0;
  $('rW').textContent = Math.round(live ? TR.power : TR.pw);
  $('rC').textContent = Math.round(TR.cadNow || 0);
  $('rH').textContent = hr ? Math.round(hr) : '–';
  $('rS').textContent = (TR.v * 3.6).toFixed(1);
  $('rD').textContent = (TR.d / 1000).toFixed(2);
  $('rT').textContent = fmtT(TR.t);
  const g = trackGrade(TR.s) * 100; $('rG').textContent = (g > 0 ? '+' : '') + g.toFixed(1) + '%'; $('rG').style.color = g > 4 ? '#ff7a5c' : g > 1.5 ? '#ffd23f' : g < -1.5 ? '#7fd0ff' : '';
  $('rL').textContent = TR.next && TR.next.opts.length > 1 ? `Junction ahead · ${isTouch ? 'tap or ◀ ▶' : 'A D or tap'} to pick` : TR.onLoop ? `Lap ${TR.lap + 1} · ${((TR.len - TR.ls) / 1000).toFixed(1)} km to go` : 'Exploring · the highlighted turn leads back to the loop';
  $('rsrc').textContent = live ? (TR.ctrl ? `Trainer · hills ${TR.diff}%` : 'Trainer') : TR.dev ? 'Trainer asleep, pedal to wake' : isTouch ? `No trainer · hold ▲ for ${TR.simW} W` : `Keyboard · ${TR.simW} W (Q/E)`;
  drawProfile();
}
function drawProfile() {
  const cv = $('rprof'), w = cv.clientWidth, h = cv.clientHeight; if (!w || !TR.el) return;
  const dpr = Math.min(2, devicePixelRatio || 1); if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  let lo = 1e9, hi = -1e9; for (const e of TR.el) { lo = Math.min(lo, e); hi = Math.max(hi, e); } const rng = Math.max(20, hi - lo), n = TR.el.length;
  const Y = e => h - 6 - (e - lo) / rng * (h - 16), X = s => s / TR.len * w;
  const pa = new Path2D(); pa.moveTo(0, h);
  for (let i = 0; i < n; i += 3) pa.lineTo(X(TR.cum[i]), Y(TR.el[i])); pa.lineTo(w, h); pa.closePath();
  g.fillStyle = 'rgba(23,163,152,.55)'; g.fill(pa);
  g.save(); g.beginPath(); g.rect(0, 0, TR.onLoop ? X(TR.ls) : 0, h); g.clip(); g.fillStyle = 'rgba(255,210,63,.75)'; g.fill(pa); g.restore();
  const mark = (s, col, r) => { const x = X(s), y = Y(ridePos(s)[2]); g.fillStyle = col; g.strokeStyle = '#111'; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); g.stroke(); };
  for (const p of TR.pacers) mark(p.s, p.c, 4);
  if (TR.onLoop) mark(TR.ls, '#fff', 6); else { g.fillStyle = '#fff'; g.font = '600 12px Barlow'; g.fillText('Off the loop', w - 80, 13); }
  g.fillStyle = 'rgba(255,255,255,.8)'; g.font = '600 11px Barlow'; g.fillText(`${Math.round(hi)} m`, 6, 12);
}
// ---------------------------------------------------------------- ride recording, summary, history and Strava file
// one sample a second: [t s, watts, rpm, bpm, speed*10 m/s, distance m, elevation*10 m, x, z]
let DL = null; const getDL = async () => { if (DL) return DL; try { DL = await window.claude?.use?.('downloads') || null; } catch { DL = null; } return DL; };
setTimeout(getDL, 0);
async function saveFile(name, data, txtName) { // -> message for the viewer
  const dl = await getDL();
  if (dl) {
    try { await dl.save({ filename: txtName || name, data }); return txtName ? 'Saved. Delete ".txt" from the end of the name, then upload it to Strava or Garmin Connect' : 'Saved'; }
    catch (e) { const c = e && e.code; return c === 'declined' ? 'Not saved' : c === 'rate_limited' ? 'One moment, then try again' : c === 'host_unavailable' ? 'This app can\'t save files. Open the game in a browser to save it.' : 'Saving isn\'t available here'; }
  }
  try { const u = URL.createObjectURL(data instanceof Blob ? data : new Blob([data])), a = document.createElement('a'); a.href = u; a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000); return 'Saved to your downloads'; }
  catch { return 'Saving isn\'t available here'; }
}
function recSample(P, cad) {
  const hr = performance.now() - TR.lastHR < 5000 ? TR.hr : 0;
  TR.rec.push([Math.round(TR.t), Math.round(P), Math.round(cad), Math.round(hr), Math.round(TR.v * 10), Math.round(TR.d), Math.round(trackPos(TR.s)[2] * 10), Math.round(player.x), Math.round(player.z)]);
  if (TR.rec.length % 30 === 0) store.set('rideCur', { id: TR.startTs, rec: TR.rec, laps: TR.lapTimes, route: TR.routeId });
}
function bestAvg(rec, w) { if (rec.length < w) return 0; let s = 0, b = 0; for (let i = 0; i < rec.length; i++) { s += rec[i][1]; if (i >= w) s -= rec[i - w][1]; if (i >= w - 1) b = Math.max(b, s / w); } return Math.round(b); }
function rideStats(id, rec, laps) {
  const n = rec.length, nz = k => { const a = rec.filter(s => s[k] > 0); return a.length ? Math.round(a.reduce((p, s) => p + s[k], 0) / a.length) : 0; };
  let climb = 0, kj = 0, maxW = 0, maxHR = 0, maxV = 0;
  for (let i = 0; i < n; i++) { const s = rec[i]; kj += s[1] / 1000; maxW = Math.max(maxW, s[1]); maxHR = Math.max(maxHR, s[3]); maxV = Math.max(maxV, s[4]); if (i && s[6] > rec[i - 1][6]) climb += (s[6] - rec[i - 1][6]) / 10; }
  return { id, dur: n ? rec[n - 1][0] : 0, dist: n ? rec[n - 1][5] : 0, avgW: n ? Math.round(rec.reduce((p, s) => p + s[1], 0) / n) : 0, maxW, avgHR: nz(3), maxHR, avgCad: nz(2), maxV: maxV / 10, climb: Math.round(climb), kcal: Math.round(kj / .24 / 4.184), laps: laps.length, bestLap: laps.length ? Math.min(...laps) : 0, best5: bestAvg(rec, 300), best20: bestAvg(rec, 1200), rec, lapTimes: laps };
}
function finishRide(id, rec, laps, routeId = TR.routeId) { // file it in the history, keep full data for the latest 12
  if (!rec || rec.length < 60) return null;
  const r = rideStats(id, rec, laps || []), all = store.get('rides', []).filter(x => x.id !== id); r.route = routeOf(routeId).n;
  const pb = { best5: Math.max(0, ...all.map(x => x.best5 || 0)), best20: Math.max(0, ...all.map(x => x.best20 || 0)), dist: Math.max(0, ...all.map(x => x.dist || 0)), lap: Math.min(1e9, ...all.filter(x => x.bestLap && (x.route || 'Westhill loop') === r.route).map(x => x.bestLap)) };
  r.pbs = [r.best5 > pb.best5 && r.best5 && 'Best 5 min power', r.best20 > pb.best20 && r.best20 && 'Best 20 min power', r.dist > pb.dist && all.length && 'Longest ride', r.bestLap && r.bestLap < pb.lap && 'Fastest lap'].filter(Boolean);
  all.unshift(r); all.forEach((x, i) => { if (i >= 12) delete x.rec; });
  for (let k = all.length; k > 0; k--) { try { localStorage.setItem('whd-rides', JSON.stringify(all.slice(0, k))); break; } catch { all.forEach((x, i) => { if (i >= k / 2) delete x.rec; }); } }
  store.set('rideCur', null); return r;
}
function endRide() {
  if (!bike.trainer) return;
  const r = finishRide(TR.startTs, TR.rec, TR.lapTimes); TR.started = false; TR.rec = [];
  openMenu(); if (r) showSummary(r); else toast('Ride under a minute', 'Not saved');
}
const fmtDate = id => new Date(id).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function showSummary(r) {
  $('rhist').style.display = 'none'; $('rsum').style.display = 'flex'; $('rsmsg').textContent = '';
  $('rsdate').textContent = fmtDate(r.id) + ' · ' + (r.route || 'Westhill loop');
  const cells = [[(r.dist / 1000).toFixed(2), 'km'], [fmtT(r.dur), 'time'], [r.avgW, 'avg watts'], [r.maxW, 'max watts'], [r.best5 || '–', 'best 5 min W'], [r.best20 || '–', 'best 20 min W'], [r.avgHR || '–', 'avg bpm'], [r.avgCad || '–', 'avg rpm'], [r.climb, 'm climbed'], [r.kcal, 'kcal'], [r.dur ? (r.dist / r.dur * 3.6).toFixed(1) : 0, 'avg km/h'], [r.laps ? `${r.laps} · ${fmtT(r.bestLap)}` : '0', 'laps · best']];
  $('rsgrid').innerHTML = cells.map(([v, l]) => `<div><b>${v}</b><small>${l}</small></div>`).join('');
  $('rspb').textContent = r.pbs && r.pbs.length ? 'New: ' + r.pbs.join(' · ') : '';
  $('rsexp').style.display = $('rsgps').parentElement.style.display = r.rec ? '' : 'none';
  $('rsexp').onclick = async () => { $('rsmsg').textContent = 'Saving…'; const base = 'westhill-ride-' + new Date(r.id - new Date(r.id).getTimezoneOffset() * 6e4).toISOString().slice(0, 16).replace(/[:T]/g, '-'); $('rsmsg').textContent = await saveFile(base + '.tcx', makeTCX(r, $('rsgps').checked), base + '.tcx.txt'); };
  requestAnimationFrame(() => drawRideGraph($('rsgraph'), r));
}
function drawRideGraph(cv, r) {
  const w = cv.clientWidth, h = cv.clientHeight; if (!w || !r.rec || !r.rec.length) { cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); return; }
  const dpr = Math.min(2, devicePixelRatio || 1); cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const rec = r.rec, n = rec.length, X = i => i / (n - 1 || 1) * w;
  let lo = 1e9, hi = -1e9; for (const s of rec) { lo = Math.min(lo, s[6]); hi = Math.max(hi, s[6]); } const er = Math.max(200, hi - lo);
  g.beginPath(); g.moveTo(0, h); rec.forEach((s, i) => g.lineTo(X(i), h - 4 - (s[6] - lo) / er * h * .45)); g.lineTo(w, h); g.closePath(); g.fillStyle = 'rgba(23,163,152,.35)'; g.fill();
  const top = Math.max(300, r.maxW * 1.05), k = Math.max(1, Math.round(n / w / 1.5));
  g.beginPath(); for (let i = 0; i < n; i += k) { let s = 0, c = 0; for (let j = i; j < Math.min(n, i + k * 3); j++) { s += rec[j][1]; c++; } const y = h - s / c / top * (h - 8); i ? g.lineTo(X(i), y) : g.moveTo(X(i), y); }
  g.strokeStyle = '#ffd23f'; g.lineWidth = 1.8; g.stroke();
  const ay = h - r.avgW / top * (h - 8); g.setLineDash([4, 4]); g.strokeStyle = 'rgba(255,255,255,.6)'; g.lineWidth = 1; g.beginPath(); g.moveTo(0, ay); g.lineTo(w, ay); g.stroke(); g.setLineDash([]);
  g.fillStyle = 'rgba(255,255,255,.85)'; g.font = '600 12px Barlow'; g.fillText(`avg ${r.avgW} W`, 6, ay - 4);
}
function makeTCX(r, gps) {
  const [la0, lo0] = W.origin, KXr = Math.cos(la0 * Math.PI / 180) * 111320, KZr = 110574, T = s => new Date(r.id + s * 1000).toISOString();
  const pts = r.rec.map(s => `<Trackpoint><Time>${T(s[0])}</Time>${gps ? `<Position><LatitudeDegrees>${(la0 - s[8] / KZr).toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${(lo0 + s[7] / KXr).toFixed(6)}</LongitudeDegrees></Position>` : ''}<AltitudeMeters>${(s[6] / 10).toFixed(1)}</AltitudeMeters><DistanceMeters>${s[5]}</DistanceMeters>${s[3] ? `<HeartRateBpm><Value>${s[3]}</Value></HeartRateBpm>` : ''}<Cadence>${s[2]}</Cadence><Extensions><ns3:TPX><ns3:Speed>${(s[4] / 10).toFixed(1)}</ns3:Speed><ns3:Watts>${s[1]}</ns3:Watts></ns3:TPX></Extensions></Trackpoint>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
<Activities><Activity Sport="Biking"><Id>${T(0)}</Id><Lap StartTime="${T(0)}"><TotalTimeSeconds>${r.dur}</TotalTimeSeconds><DistanceMeters>${r.dist}</DistanceMeters><MaximumSpeed>${r.maxV.toFixed(1)}</MaximumSpeed><Calories>${r.kcal}</Calories>${r.avgHR ? `<AverageHeartRateBpm><Value>${r.avgHR}</Value></AverageHeartRateBpm><MaximumHeartRateBpm><Value>${r.maxHR}</Value></MaximumHeartRateBpm>` : ''}<Intensity>Active</Intensity><Cadence>${r.avgCad}</Cadence><TriggerMethod>Manual</TriggerMethod><Track>
${pts}
</Track><Extensions><ns3:LX><ns3:AvgWatts>${r.avgW}</ns3:AvgWatts><ns3:MaxWatts>${r.maxW}</ns3:MaxWatts></ns3:LX></Extensions></Lap><Notes>${r.route || 'Westhill loop'}, indoor ride</Notes><Creator xsi:type="Device_t" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Name>Westhill Drive</Name></Creator></Activity></Activities>
</TrainingCenterDatabase>`;
}
function showHistory() {
  const all = store.get('rides', []); $('rsum').style.display = 'none'; $('rhist').style.display = 'flex';
  const mx = k => Math.max(0, ...all.map(x => x[k] || 0)), laps = all.filter(x => x.bestLap).map(x => x.bestLap);
  const tot = all.reduce((p, x) => p + x.dist, 0), tt = all.reduce((p, x) => p + x.dur, 0);
  $('rhpb').innerHTML = [[mx('best5') || '–', 'best 5 min W'], [mx('best20') || '–', 'best 20 min W'], [laps.length ? fmtT(Math.min(...laps)) : '–', 'fastest lap (any route)'], [(mx('dist') / 1000).toFixed(1), 'longest km'], [(tot / 1000).toFixed(1), 'total km'], [fmtT(tt), 'total time']].map(([v, l]) => `<div><b>${v}</b><small>${l}</small></div>`).join('');
  $('rhlist').innerHTML = all.length ? all.map((x, i) => `<button data-i="${i}"><span>${fmtDate(x.id)} · ${x.route || 'Westhill loop'}</span><b>${(x.dist / 1000).toFixed(1)} km · ${fmtT(x.dur)} · ${x.avgW} W · ${x.climb} m</b></button>`).join('') : '<p>No rides yet. Rides over a minute appear here when you end them.</p>';
}
function rideRecUI() {
  $('rend').addEventListener('click', endRide);
  $('rturn').addEventListener('click', e => { const b = e.target.closest('button'); if (b && TR.next) { TR.next.sel = +b.dataset.i; renderTurns(); } });
  $('rhistb').addEventListener('click', showHistory); $('rshist').addEventListener('click', showHistory);
  $('rhlist').addEventListener('click', e => { const b = e.target.closest('button'); if (b) showSummary(store.get('rides', [])[+b.dataset.i]); });
  for (const id of ['rsclose', 'rhclose']) $(id).addEventListener('click', () => { $('rsum').style.display = $('rhist').style.display = 'none'; });
  $('rsagain').addEventListener('click', () => { $('rsum').style.display = 'none'; document.querySelector('[data-mode=ride]').click(); $('start').click(); });
  const cur = store.get('rideCur', null); if (cur && cur.rec) finishRide(cur.id, cur.rec, cur.laps, cur.route || 'loop'); // a ride left running last time
}
function rideSetupUI() {
  $('rkg').value = TR.kg; $('rdiff').value = TR.diff; $('rdiffv').textContent = TR.diff + '%';
  $('rkg').addEventListener('change', () => { TR.kg = clamp(+$('rkg').value || 75, 30, 160); $('rkg').value = TR.kg; store.set('rideKg', TR.kg); });
  $('rdiff').addEventListener('input', () => { TR.diff = +$('rdiff').value; $('rdiffv').textContent = TR.diff + '%'; store.set('rideDiff', TR.diff); TR.sentG = 99; });
  $('rconn').addEventListener('click', connectTrainer); $('rhrb').addEventListener('click', connectHR);
  $('rroutes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) pickRoute(b.dataset.r); });
  pickRoute(TR.routeId);
  rideConnUI(); const why = btProblem(); rideStatus(why || 'Pedal so your Wattbike wakes up, then connect. No trainer? Hold W to ride with keyboard power.');
}

// ---------------------------------------------------------------- road graph (AI + routing)
const nodes = [], nodeMap = new Map(), edges = [];
const nodeGrid = new Grid();
function nodeAt(x, z) {
  const k = Math.round(x * 2) + ',' + Math.round(z * 2); let n = nodeMap.get(k);
  if (n === undefined) { n = nodes.length; nodes.push({ x, z, adj: [] }); nodeMap.set(k, n); nodeGrid.add(n, x, z, x, z); }
  return n;
}
function buildGraph() {
  // Overture roads meet mid-segment, so split every road at vertices shared with another road
  const use = new Map(), key = (x, z) => Math.round(x * 2) + ',' + Math.round(z * 2);
  const list = W.roads.filter(r => DRIVE.has(W.cls[r[0]]));
  for (const r of list) for (let i = 2; i < r.length; i += 2) { const k = key(r[i], r[i + 1]); use.set(k, (use.get(k) || 0) + 1); }
  const addEdge = (pts, cl) => {
    const a = nodeAt(pts[0], pts[1]), b = nodeAt(pts[pts.length - 2], pts[pts.length - 1]);
    const cum = [0]; for (let i = 2; i < pts.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]));
    const e = { pts, cum, len: cum[cum.length - 1], a, b, cls: cl, w: W.width[cl], ai: AICLS.has(cl) };
    if (e.len < .3 || a === b && e.len < 5) return;
    const id = edges.length; edges.push(e); nodes[a].adj.push(id); nodes[b].adj.push(id);
  };
  for (const r of list) {
    const cl = W.cls[r[0]]; let cur = [r[2], r[3]];
    for (let i = 4; i < r.length; i += 2) {
      cur.push(r[i], r[i + 1]);
      if (i === r.length - 2 || use.get(key(r[i], r[i + 1])) > 1) { addEdge(cur, cl); cur = [r[i], r[i + 1]]; }
    }
  }
}
function edgePoint(e, s) {
  s = clamp(s, 0, e.len); let i = 1; while (i < e.cum.length - 1 && e.cum[i] < s) i++;
  const t = (s - e.cum[i - 1]) / ((e.cum[i] - e.cum[i - 1]) || 1);
  const x1 = e.pts[(i - 1) * 2], z1 = e.pts[(i - 1) * 2 + 1], x2 = e.pts[i * 2], z2 = e.pts[i * 2 + 1];
  return [x1 + (x2 - x1) * t, z1 + (z2 - z1) * t, x2 - x1, z2 - z1];
}
function nearestNode(x, z) {
  let best = -1, bd = 1e9;
  for (let r = 1; r < 12 && best < 0; r += 3) for (const n of nodeGrid.near(x, z, r)) { if (!nodes[n].adj.length) continue; const d = Math.hypot(nodes[n].x - x, nodes[n].z - z); if (d < bd) { bd = d; best = n; } }
  return best;
}
function route(from, to, costFn, used) {
  const dist = new Float64Array(nodes.length).fill(Infinity), prev = new Int32Array(nodes.length).fill(-1);
  const heap = [[0, from]]; dist[from] = 0;
  const push = it => { heap.push(it); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [d, n] = pop(); if (n === to) break; if (d > dist[n]) continue;
    for (const ei of nodes[n].adj) {
      const e = edges[ei], m = e.a === n ? e.b : e.a, cost = costFn ? costFn(e, ei) : e.len * (e.cls === 'track' ? 3 : e.cls === 'service' ? 1.6 : 1);
      if (d + cost < dist[m]) { dist[m] = d + cost; prev[m] = ei; push([d + cost, m]); }
    }
  }
  if (prev[to] < 0 && from !== to) return null;
  const out = []; let n = to;
  while (n !== from && prev[n] >= 0) { if (used) used.add(prev[n]); const e = edges[prev[n]]; const fwd = e.b === n; const pts = []; for (let i = 0; i < e.pts.length; i += 2) pts.push([e.pts[i], e.pts[i + 1]]); if (!fwd) pts.reverse(); out.unshift(pts); n = fwd ? e.a : e.b; }
  return out.flat();
}

// AI traffic
const ai = [];
const PARKCOLS = ['#9aa3ab', '#b0b5ba', '#2b2d31', '#1b1c1f', '#eeeeea', '#dfe3e6', '#44546a', '#1f3f7a', '#6b2f2f', '#c8102e', '#5a6168', '#2f4a3a', '#9aa3ab', '#2b2d31', '#eeeeea', '#7d8288'];
const AICOLS = ['#c8102e', '#1f5fbf', '#eeeeea', '#9aa3ab', '#2b2d31', '#f2c230', '#1d6b46', '#6b2f2f', '#dfe3e6', '#44546a', '#b0b5ba', '#7a1f2b'];
function aiPlace(c, far) {
  const cand = [];
  for (let t = 0; t < 60 && !cand.length; t++) {
    const e = edges[(rnd() * edges.length) | 0]; if (!e.ai) continue;
    const d = Math.hypot(nodes[e.a].x - player.x, nodes[e.a].z - player.z);
    if (d < 900 && (!far || d > 260)) cand.push(e);
  }
  if (!cand.length) return false;
  c.e = edges.indexOf(cand[0]); c.dir = rnd() < .5 ? 1 : -1; c.s = rnd() * cand[0].len; c.v = 6; return true;
}
function buildAI(n) {
  for (let i = 0; i < n; i++) {
    const m = carGroup(TYPELIST[i % TYPELIST.length], AICOLS[i % AICOLS.length]); scene.add(m);
    const c = { m, e: 0, dir: 1, s: 0, v: 0, x: 0, z: 0, h: 0 }; aiPlace(c, false); ai.push(c);
  }
}
function updateAI(dt) {
  for (const c of ai) {
    if (c.off) continue;
    let e = edges[c.e];
    const target0 = AISPEED[e.cls] || 11;
    let target = target0;
    const remain = c.dir > 0 ? e.len - c.s : c.s;
    if (remain < 14) target = Math.min(target, 7);
    // keep a gap to the player and other cars ahead
    const fx = Math.sin(c.h), fz = Math.cos(c.h);
    const dpx = player.x - c.x, dpz = player.z - c.z, dp = Math.hypot(dpx, dpz);
    if (!gullOn && !rail.riding && dp < 16 && (dpx * fx + dpz * fz) / (dp || 1) > .6) target = dp < 8 ? 0 : 3;
    for (const o of ai) if (o !== c && !o.off) { const dx = o.x - c.x, dz = o.z - c.z, d = Math.hypot(dx, dz); if (d < 12 && (dx * fx + dz * fz) / (d || 1) > .8) target = Math.min(target, d < 7 ? 0 : 4); }
    c.v += clamp(target - c.v, -9 * dt, 3 * dt);
    c.s += c.v * dt * c.dir;
    if (c.s > e.len || c.s < 0) {
      const node = c.s > e.len ? e.b : e.a;
      let opts = nodes[node].adj.filter(i => i !== c.e && edges[i].ai);
      if (!opts.length) opts = [c.e];
      const ni = opts[(rnd() * opts.length) | 0], ne = edges[ni];
      c.e = ni; c.dir = ne.a === node ? 1 : -1; c.s = c.dir > 0 ? 0 : ne.len; e = ne;
    }
    const [x, z, dx, dz] = edgePoint(e, c.s);
    const L = Math.hypot(dx, dz) || 1, tx = dx / L * c.dir, tz = dz / L * c.dir;
    const off = Math.min(e.w / 4, 1.9); // drive on the left
    c.x = x + tz * off; c.z = z - tx * off;
    const th = Math.atan2(tx, tz); let dh = th - c.h; while (dh > Math.PI) dh -= 6.283; while (dh < -Math.PI) dh += 6.283;
    c.h += dh * Math.min(1, dt * 8);
    const y = H(c.x, c.z), yf = H(c.x + Math.sin(c.h) * 1.4, c.z + Math.cos(c.h) * 1.4), yb = H(c.x - Math.sin(c.h) * 1.4, c.z - Math.cos(c.h) * 1.4);
    c.m.position.set(c.x, (yf + yb) / 2 + .13, c.z); c.m.rotation.set(Math.atan2(yb - yf, 2.8), c.h, 0, 'YXZ');
    if (Math.hypot(c.x - player.x, c.z - player.z) > 1100) aiPlace(c, true);
  }
}

// ---------------------------------------------------------------- input
const keys = {};
const K = { up: ['ArrowUp', 'KeyW'], down: ['ArrowDown', 'KeyS'], left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], hb: ['Space'], sq: ['Space'], poo: ['KeyE'] };
const held = a => K[a].some(k => keys[k]) || touch[a];
const touch = {};
addEventListener('keydown', e => {
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
  keys[e.code] = true;
  if (e.repeat) return;
  if (state.screen === 'drive') {
    if (bike.trainer && (e.code === 'KeyQ' || e.code === 'KeyE')) { TR.simW = clamp(TR.simW + (e.code === 'KeyE' ? 25 : -25), 50, 600); store.set('rideSimW', TR.simW); TR.hudT = 0; }
    if (e.code === 'KeyC') { if (rail.riding) rail.cam++; else if (bike.on) { bike.cam = 1 - bike.cam; store.set('bikecam', bike.cam); toast(bike.cam ? 'Chase view' : 'Rider view'); } else cycleCam(); }
    if (e.code === 'KeyF' && rail.riding) rail.getOff = true;
    if (e.code === 'KeyT') cycleEnv('tod');
    if (e.code === 'KeyY') cycleEnv('wx');
    if (e.code === 'KeyX') setXmas(!XM.on, true);
    if (e.code === 'KeyM') openMap();
    if (e.code === 'KeyR' && !rail.riding) gullOn ? resetGull() : bike.trainer ? 0 : bike.on ? (placeOnRoad(player.x, player.z, player.h), bike.vf = 0, toast('Back on the road')) : resetCar();
    if (e.code === 'KeyP') shotReq = true;
    if (e.code === 'Escape' || e.code === 'KeyP') openMenu();
  } else if (state.screen === 'map' && (e.code === 'KeyM' || e.code === 'Escape')) closeMap();
});
addEventListener('keyup', e => { keys[e.code] = false; });
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
for (const [id, a] of [['tL', 'left'], ['tR', 'right'], ['tG', 'up'], ['tB', 'down'], ['tS', 'sq'], ['tP', 'poo'], ['tBell', 'sq']]) {
  const b = $(id);
  b.addEventListener('pointerdown', e => { e.preventDefault(); touch[a] = true; b.classList.add('on'); b.setPointerCapture?.(e.pointerId); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => { touch[a] = false; b.classList.remove('on'); });
}

// ---------------------------------------------------------------- audio
const audio = { ctx: null };
function startAudio() {
  if (audio.ctx) { audio.ctx.resume?.(); return; }
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)(); audio.ctx = ctx;
    const master = ctx.createGain(); master.gain.value = .5; master.connect(ctx.destination);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900; lp.connect(master);
    const eg = ctx.createGain(); eg.gain.value = 0; eg.connect(lp);
    const o1 = ctx.createOscillator(); o1.type = 'sawtooth'; o1.connect(eg); o1.start();
    const o2 = ctx.createOscillator(); o2.type = 'square'; const g2 = ctx.createGain(); g2.gain.value = .35; o2.connect(g2); g2.connect(eg); o2.start();
    const nb = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), nd = nb.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    const ns = ctx.createBufferSource(); ns.buffer = nb; ns.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2400; bp.Q.value = 4;
    const sg = ctx.createGain(); sg.gain.value = 0; ns.connect(bp); bp.connect(sg); sg.connect(master); ns.start();
    const rumble = ctx.createBiquadFilter(); rumble.type = 'lowpass'; rumble.frequency.value = 300;
    const rg = ctx.createGain(); rg.gain.value = 0; const ns2 = ctx.createBufferSource(); ns2.buffer = nb; ns2.loop = true; ns2.connect(rumble); rumble.connect(rg); rg.connect(master); ns2.start();
    Object.assign(audio, { master, eg, o1, o2, sg, rg, nb, lp });
  } catch { audio.ctx = null; }
}
function thump(strength) {
  if (!audio.ctx) return; const ctx = audio.ctx, s = ctx.createBufferSource(); s.buffer = audio.nb;
  const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 500; const g = ctx.createGain();
  g.gain.setValueAtTime(Math.min(1, strength / 10), ctx.currentTime); g.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + .35);
  s.connect(f); f.connect(g); g.connect(audio.master); s.start(); s.stop(ctx.currentTime + .4);
}
function chime() {
  if (!audio.ctx) return; const ctx = audio.ctx;
  [660, 880, 1320].forEach((fr, i) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = 'triangle'; o.frequency.value = fr; g.gain.setValueAtTime(0, ctx.currentTime + i * .09); g.gain.linearRampToValueAtTime(.25, ctx.currentTime + i * .09 + .02); g.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + i * .09 + .5); o.connect(g); g.connect(audio.master); o.start(ctx.currentTime + i * .09); o.stop(ctx.currentTime + i * .09 + .6); });
}
const GEARS = [0, 8, 15, 22, 30, 38, 60];
function updateAudio(speed, thr, slip, off) {
  if (!audio.ctx) return; const t = audio.ctx.currentTime;
  let g = 1; while (g < GEARS.length - 2 && speed > GEARS[g]) g++;
  const lo = GEARS[g - 1], hi = GEARS[g], f = clamp((speed - lo) / (hi - lo), 0, 1);
  const rpm = 900 + f * 4600 + (thr > 0 ? 400 : 0);
  audio.o1.frequency.setTargetAtTime(rpm / 30, t, .05); audio.o2.frequency.setTargetAtTime(rpm / 60 * 1.01, t, .05);
  audio.lp.frequency.setTargetAtTime(500 + rpm * .25 + thr * 400, t, .08);
  const drv = state.screen === 'drive' && !gullOn && !rail.riding && !bike.on;
  audio.eg.gain.setTargetAtTime(drv ? .16 + thr * .14 : 0, t, .1);
  audio.sg.gain.setTargetAtTime(drv ? clamp((slip - 3) / 6, 0, 1) * .22 : 0, t, .05);
  audio.rg.gain.setTargetAtTime(state.screen !== 'drive' ? 0 : gullOn ? clamp(speed / 28, 0, 1) * .4 : rail.riding ? clamp(speed / 25, 0, 1) * .3 : bike.on ? clamp(speed / 9, 0, 1) * .22 : clamp(speed / 30, 0, 1) * (off ? .5 : .15), t, .1);
}

// ---------------------------------------------------------------- physics
const P = { dt: 1 / 120, acc: 0 };
let shake = 0;
function physics(dt) {
  const thr = held('up') ? 1 : 0, brk = held('down') ? 1 : 0, hb = held('hb');
  const st = (held('left') ? 1 : 0) - (held('right') ? 1 : 0);
  const fx = Math.sin(player.h), fz = Math.cos(player.h), lx = Math.cos(player.h), lz = -Math.sin(player.h);
  let vf = player.vx * fx + player.vz * fz, vl = player.vx * lx + player.vz * lz;
  const nr = nearestRoad(player.x, player.z, true);
  const onRoad = nr && nr.edge < .4, rough = nr && (nr.s.cls === 'track');
  const vmax = onRoad ? (rough ? 22 : 41) : 15;
  if (thr) { if (vf < -.5) vf += 15 * dt; else vf += 8.2 * Math.max(0, 1 - vf / vmax) * dt; }
  if (brk) { if (vf > .5) vf -= 15 * dt; else vf = Math.max(-9, vf - 6 * dt); }
  if (hb) vf -= Math.sign(vf) * Math.min(Math.abs(vf), 7 * dt);
  if (!thr && !brk) vf -= Math.sign(vf) * Math.min(Math.abs(vf), (.7 + .0035 * vf * vf) * dt);
  if (!onRoad && Math.abs(vf) > vmax) vf -= Math.sign(vf) * 10 * dt;
  const hf = H(player.x + fx * 1.4, player.z + fz * 1.4), hbk = H(player.x - fx * 1.4, player.z - fz * 1.4);
  vf -= 9.8 * ((hf - hbk) / 2.8) * dt * .8;
  const grip = hb ? 1.4 : onRoad ? 9 : 5;
  vl *= Math.exp(-grip * dt);
  player.vx = fx * vf + lx * vl; player.vz = fz * vf + lz * vl;
  const maxSteer = .62 / (1 + Math.abs(vf) / 14);
  player.steer = lerp(player.steer, st * maxSteer, Math.min(1, dt * 7));
  let yaw = vf / 2.6 * Math.tan(player.steer);
  if (hb && Math.abs(vf) > 6) yaw *= 1.6;
  player.h += yaw * dt;
  player.x += player.vx * dt; player.z += player.vz * dt;
  collide();
  player.speed = Math.hypot(player.vx, player.vz); player.vf = vf; player.slip = Math.abs(vl); player.onRoad = onRoad; player.thr = thr; player.brk = brk && vf > .5;
  player.road = nr;
}
function pushOut(nx, nz, pen, hard) {
  player.x += nx * pen; player.z += nz * pen;
  const vn = player.vx * nx + player.vz * nz;
  if (vn < 0) {
    player.vx -= nx * vn * 1.35; player.vz -= nz * vn * 1.35;
    player.vx *= hard ? .8 : .9; player.vz *= hard ? .8 : .9;
    const imp = -vn; if (imp > 2.5) { shake = Math.min(1, imp / 12); thump(imp); damage(imp); }
  }
}
function collide() {
  const fx = Math.sin(player.h), fz = Math.cos(player.h);
  for (const off of [1.25, -1.25]) {
    const R = 1.0;
    for (let it = 0; it < 2; it++) {
      const cx = player.x + fx * off, cz = player.z + fz * off;
      for (const b of bldGrid.near(cx, cz, 1)) {
        if (cx < b.x0 - R || cx > b.x1 + R || cz < b.z0 - R || cz > b.z1 + R) continue;
        const p = b.p, n = p.length / 2; let bd = 1e9, qx = 0, qz = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, ax = p[i * 2], az = p[i * 2 + 1], dx = p[j * 2] - ax, dz = p[j * 2 + 1] - az, l2 = dx * dx + dz * dz || 1e-6;
          const t = clamp(((cx - ax) * dx + (cz - az) * dz) / l2, 0, 1), x = ax + dx * t, z = az + dz * t, d = Math.hypot(cx - x, cz - z);
          if (d < bd) { bd = d; qx = x; qz = z; }
        }
        const inside = inPoly(cx, cz, p);
        if (inside || bd < R) {
          let nx = cx - qx, nz = cz - qz; const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l;
          if (inside) { nx = -nx; nz = -nz; }
          pushOut(nx, nz, inside ? bd + R : R - bd, true);
        }
      }
      for (const t of treeGrid.near(cx, cz, 0)) {
        if (t.off) continue;
        const dx = cx - t.x, dz = cz - t.z, d = Math.hypot(dx, dz), r = R * .8 + t.r;
        if (d < r && d > 1e-4) pushOut(dx / d, dz / d, r - d, true);
      }
    }
  }
  for (const off of [1.25, -1.25]) {
    const cx = player.x + fx * off, cz = player.z + fz * off, R = .95;
    for (const s of wallGrid.near(cx, cz, 0)) {
      const [d, qx, qz] = segDist(cx, cz, s);
      if (d < R + s.r && d > 1e-4) pushOut((cx - qx) / d, (cz - qz) / d, R + s.r - d, true);
    }
  }
  for (const c of ai) {
    const dx = player.x - c.x, dz = player.z - c.z, d = Math.hypot(dx, dz);
    if (d < 2.6 && d > 1e-4) { pushOut(dx / d, dz / d, 2.6 - d, false); }
  }
  // edge of the map
  const m = 120;
  if (player.x < B.x0 - m) pushOut(1, 0, B.x0 - m - player.x, false);
  if (player.x > B.x1 + m) pushOut(-1, 0, player.x - B.x1 - m, false);
  if (player.z < B.z0 - m) pushOut(0, 1, B.z0 - m - player.z, false);
  if (player.z > B.z1 + m) pushOut(0, -1, player.z - B.z1 - m, false);
}
function placeOnRoad(x, z, hint) {
  const r = nearestRoad(x, z, true, 4); if (!r) return;
  const s = r.s, [, qx, qz] = segDist(x, z, s); let h = Math.atan2(s.x2 - s.x1, s.z2 - s.z1);
  if (hint != null && Math.cos(h - hint) < 0) h += Math.PI;
  const off = Math.min(s.hw / 2, 1.9);
  Object.assign(player, { x: qx + Math.cos(h) * off, z: qz - Math.sin(h) * off, h, vx: 0, vz: 0, steer: 0 });
}
function resetCar() { placeOnRoad(player.x, player.z, player.h); toast('Back on the road'); }

// ---------------------------------------------------------------- camera
const CAMS = ['Chase cam', 'Far chase', 'Bonnet cam', 'Bird\'s eye'];
let camMode = store.get('cam', 0), camPull = false;
const camPos = new THREE.Vector3(), camLook = new THREE.Vector3();
function cycleCam() { camMode = (camMode + 1) % CAMS.length; store.set('cam', camMode); toast(CAMS[camMode]); }
function updateCamera(dt, snap) {
  const fx = Math.sin(player.h), fz = Math.cos(player.h), y = player.y;
  const sp = player.speed || 0;
  let want, look;
  if (camMode === 0) { want = new THREE.Vector3(player.x - fx * (7.5 + sp * .06), y + 3.1, player.z - fz * (7.5 + sp * .06)); look = new THREE.Vector3(player.x + fx * 4, y + 1.3, player.z + fz * 4); }
  else if (camMode === 1) { want = new THREE.Vector3(player.x - fx * 15, y + 6.5, player.z - fz * 15); look = new THREE.Vector3(player.x + fx * 6, y + 1, player.z + fz * 6); }
  else if (camMode === 2) { want = new THREE.Vector3(player.x + fx * .3, y + 1.45, player.z + fz * .3); look = new THREE.Vector3(player.x + fx * 20, y + 1.2, player.z + fz * 20); }
  else { want = new THREE.Vector3(player.x - fx * 4, y + 60, player.z - fz * 4); look = new THREE.Vector3(player.x + fx * 6, y, player.z + fz * 6); }
  if (camMode <= 1) { // keep the camera out of buildings: pull it in along the line from the car
    const ox = player.x, oz = player.z, oy = y + 1.6, L = Math.hypot(want.x - ox, want.z - oz), steps = Math.ceil(L / .5);
    for (let k = 1; k <= steps; k++) {
      const f = k / steps, x = ox + (want.x - ox) * f, z = oz + (want.z - oz) * f, yy = oy + (want.y - oy) * f;
      let hit = false; for (const b of bldGrid.near(x, z, 0)) if (x > b.x0 - .6 && x < b.x1 + .6 && z > b.z0 - .6 && z < b.z1 + .6 && yy < (b.top || b.ymax + 6) + .5 && inPoly(x, z, b.p)) { hit = true; break; }
      if (hit) { const g = Math.max(.25, (k - 2) / steps); want.set(ox + (want.x - ox) * g, oy + (want.y - oy) * g + (1 - g) * 1.2, oz + (want.z - oz) * g); camPull = true; break; }
    }
  }
  const k = snap || camMode === 2 ? 1 : 1 - Math.exp(-dt * 6);
  camPos.lerp(want, k); camLook.lerp(look, snap ? 1 : 1 - Math.exp(-dt * 10));
  if (camMode === 2) camPos.copy(want), camLook.copy(look);
  const gy = H(camPos.x, camPos.z) + 1.2; if (camPos.y < gy) camPos.y = gy;
  camera.position.copy(camPos);
  if (shake > 0) { camera.position.x += (Math.random() - .5) * shake * .6; camera.position.y += (Math.random() - .5) * shake * .6; shake = Math.max(0, shake - dt * 2.5); }
  camera.lookAt(camLook);
  camera.fov = lerp(camera.fov, 60 + clamp(sp, 0, 40) * .35, dt * 3); camera.updateProjectionMatrix();
}

// ---------------------------------------------------------------- people walking the pavements (some with dogs)
const peds = [], runGrid = new Grid();
const SKIN = ['#f1d3bd', '#e8bfa0', '#c68e6a', '#8d5a3c', '#f3d9c6', '#d9a982'];
const SHIRT = ['#2f4a6b', '#7a1f2b', '#3d5a3a', '#e6e2d6', '#2b2d31', '#c8a24a', '#5a6a7a', '#8a3c5a', '#d46a2a', '#1f6b7a', '#4a3a6b', '#b9bdc2'];
const LEGS = ['#2b3442', '#1d1f22', '#4a4e54', '#3a4a6a', '#6b5a48', '#22262c'];
const DOGC = ['#6b4a2a', '#1d1d1d', '#d9c39a', '#efeeea', '#8a5a2a', '#4a4440'];
let pedMesh;
function buildPeople(n) {
  walkRuns.forEach((run, k) => { for (let i = 0; i < run.length - 1; i += 2) runGrid.add([k, i], run[i][0], run[i][2], run[i][0], run[i][2]); });
  if (!walkRuns.length) return;
  const mkIM = (geo, cnt) => { const m = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .85 }), cnt); m.castShadow = true; m.frustumCulled = false; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); scene.add(m); return m; };
  const C = c => new THREE.Color(c || '#ffffff'), cap = (r, l) => new THREE.CapsuleGeometry(r, l, 4, 10);
  const torso = new MB().add(cap(.16, .36), mat4(0, 1.2, 0, 0, 1.2, 1, .72), C()).add(cap(.13, .12), mat4(0, .95, 0, 0, 1.25, 1, .8), C('#cfcfcf'));
  const head = new MB().add(new THREE.SphereGeometry(.115, 14, 10), mat4(0, 1.66, .01, 0, .92, 1.05, 1), C()).add(new THREE.CylinderGeometry(.05, .06, .1, 8), mat4(0, 1.53, 0), C())
    .add(new THREE.SphereGeometry(.122, 14, 8, 0, Math.PI * 2, 0, Math.PI * .55), mat4(0, 1.685, -.012, 0, .95, 1, 1.02), C('#3a2a20'));
  const leg = new MB().add(cap(.075, .68), mat4(0, -.42, 0), C()).add(new THREE.BoxGeometry(.11, .08, .26), mat4(0, -.84, .05), C('#262626'));
  const arm = new MB().add(cap(.05, .5), mat4(0, -.29, 0), C()).add(new THREE.SphereGeometry(.05, 8, 6), mat4(0, -.59, 0), C('#e0b89a'));
  const dog = new MB().add(cap(.12, .36), mat4(0, .4, 0, 0, 1, 1, 1, Math.PI / 2), C()).add(new THREE.SphereGeometry(.1, 10, 8), mat4(0, .55, .32), C())
    .add(cap(.045, .08), mat4(0, .52, .42, 0, 1, 1, 1, Math.PI / 2), C()).add(cap(.03, .22), mat4(0, .5, -.32, 0, 1, 1, 1, -.7), C());
  for (const [x, z] of [[.07, .18], [-.07, .18], [.07, -.18], [-.07, -.18]]) dog.add(cap(.035, .2), mat4(x, .16, z), C());
  for (const s2 of [1, -1]) dog.add(new THREE.SphereGeometry(.04, 6, 4), mat4(s2 * .06, .64, .3, 0, 1, 1.4, .6), C());
  const lg = leg.build(), ag = arm.build(); pedMesh = { torso: mkIM(torso.build(), n), head: mkIM(head.build(), n), legL: mkIM(lg, n), legR: mkIM(lg, n), armL: mkIM(ag, n), armR: mkIM(ag, n), dog: mkIM(dog.build(), n), food: mkIM(foodGeos()[0], n) };
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const p = { i, run: null, seg: 0, t: 0, dir: 1, sp: 1.1 + Math.random() * .5, phase: Math.random() * 6, ox: 0, oz: 0, side: (Math.random() - .5) * .8, x: 0, y: -999, z: 0, h: 0, hop: 0, dog: i % 5 !== 0 && Math.random() < .22, kid: i % 5 === 0, active: true, wait: 0, scared: 0 };
    const shirt = p.kid ? ['#1f2f57', '#24452f', '#5a1f2b', '#2b2d31'][i % 4] : SHIRT[(Math.random() * SHIRT.length) | 0];
    pedMesh.torso.setColorAt(i, c.set(shirt)); pedMesh.armL.setColorAt(i, c); pedMesh.armR.setColorAt(i, c);
    pedMesh.head.setColorAt(i, c.set(SKIN[(Math.random() * SKIN.length) | 0]));
    const lg = LEGS[(Math.random() * LEGS.length) | 0]; pedMesh.legL.setColorAt(i, c.set(lg)); pedMesh.legR.setColorAt(i, c);
    pedMesh.dog.setColorAt(i, c.set(DOGC[(Math.random() * DOGC.length) | 0]));
    peds.push(p);
  }
}
function spawnPed(p, near) {
  const cand = [...runGrid.near(player.x, player.z, near ? 6 : 11)];
  for (let tries = 0; tries < 12 && cand.length; tries++) {
    const [k, i] = cand[(Math.random() * cand.length) | 0], run = walkRuns[k], q = run[i];
    const d = Math.hypot(q[0] - player.x, q[2] - player.z);
    if (!near && d < 40) continue;
    Object.assign(p, { run, seg: Math.min(i, run.length - 2), t: Math.random(), dir: Math.random() < .5 ? 1 : -1, ox: 0, oz: 0, hop: 0, wait: 0, food: Math.random() < .3 ? [0, 0, 1, 2, 4][(Math.random() * 5) | 0] : -1 });
    return true;
  }
  p.run = null; return false;
}
const PM = new THREE.Matrix4(), PQ = new THREE.Quaternion(), PE = new THREE.Euler(0, 0, 0, 'YXZ'), PV = new THREE.Vector3(), PS = new THREE.Vector3(1, 1, 1), HID = new THREE.Matrix4().makeScale(0, 0, 0);
let pedFirst = true, pedToastT = 0;
function updatePeople(dt) {
  if (!pedMesh) return;
  const show = state.screen === 'drive' || state.screen === 'menu';
  pedToastT -= dt;
  const fx = Math.sin(player.h), fz = Math.cos(player.h), sp = player.speed || 0;
  for (const p of peds) {
    if (!p.active) { if (p.y > -999) { p.run = null; p.y = -999; hidePed(p); } continue; }
    if (!p.run || Math.hypot(p.x - player.x, p.z - player.z) > 280) { if (!spawnPed(p, pedFirst)) { hidePed(p); continue; } p.y = -999; }
    const run = p.run;
    // walk along the pavement, turning back at the ends
    if (p.wait > 0) p.wait -= dt;
    else {
      const a = run[p.seg], b = run[p.seg + 1], L = Math.hypot(b[0] - a[0], b[2] - a[2]) || .01;
      p.t += p.dir * p.sp * dt / L;
      if (p.t > 1) { if (p.seg < run.length - 2) { p.seg++; p.t -= 1; } else { p.t = 1; p.dir = -1; p.wait = Math.random() * 2; } }
      if (p.t < 0) { if (p.seg > 0) { p.seg--; p.t += 1; } else { p.t = 0; p.dir = 1; p.wait = Math.random() * 2; } }
    }
    const a = run[p.seg], b = run[p.seg + 1], L = Math.hypot(b[0] - a[0], b[2] - a[2]) || .01, ux = (b[0] - a[0]) / L, uz = (b[2] - a[2]) / L;
    let x = a[0] + (b[0] - a[0]) * p.t - uz * p.side, z = a[2] + (b[2] - a[2]) * p.t + ux * p.side;
    // a car coming at them: jump out of the way
    const dx = x + p.ox - player.x, dz = z + p.oz - player.z, dist = Math.hypot(dx, dz);
    if (state.screen === 'drive' && !gullOn && !rail.riding && dist < 10 && sp > 2.5) {
      const along = dx * fx + dz * fz, lat = -dx * fz + dz * fx;
      if (along > -1.5 && Math.abs(lat) < 2.6) {
        const s = lat >= 0 ? 1 : -1, push = 5.5 * dt;
        p.ox += -fz * s * push; p.oz += fx * s * push; p.wait = .8;
        if (p.hop <= 0 && dist < 4.5) { p.hop = .45; p.scared = 1.2; }
        if (dist < 2.2 && pedToastT <= 0) { pedToastT = 6; toast('Watch the pavement!', 'Folk walk here'); }
      }
    }
    if (p.scared > 0) p.scared -= dt;
    const ol = Math.hypot(p.ox, p.oz); if (ol > 3.2) { p.ox *= 3.2 / ol; p.oz *= 3.2 / ol; }
    if (dist > 12) { p.ox *= 1 - dt * .6; p.oz *= 1 - dt * .6; }
    x += p.ox; z += p.oz;
    p.hop = Math.max(0, p.hop - dt);
    const y = lerp(a[1], b[1], p.t) - .02 + Math.sin(p.hop / .45 * Math.PI) * .45;
    const moving = p.wait <= 0 ? 1 : 0, h = p.dir > 0 ? Math.atan2(ux, uz) : Math.atan2(-ux, -uz);
    p.h = p.scared > 0 ? p.h : h; p.x = x; p.y = y; p.z = z;
    p.phase += dt * p.sp * 5.2 * moving;
    const sw = Math.sin(p.phase) * .5 * moving;
    if (!show) { hidePed(p); continue; }
    const ks = p.kid ? .68 : 1; PS.setScalar(ks);
    const put = (m, lx, ly, lz, rx, X = x, Z = z, H2 = p.h) => {
      const c = Math.cos(H2), s = Math.sin(H2); lx *= ks; ly *= ks; lz *= ks;
      PV.set(X + lx * c + lz * s, y + ly, Z - lx * s + lz * c); PE.set(rx, H2, 0); PQ.setFromEuler(PE); PM.compose(PV, PQ, PS); m.setMatrixAt(p.i, PM);
    };
    put(pedMesh.torso, 0, 0, 0, 0); put(pedMesh.head, 0, 0, 0, 0);
    put(pedMesh.legL, .1, .86, 0, sw); put(pedMesh.legR, -.1, .86, 0, -sw);
    put(pedMesh.armL, .25, 1.45, 0, -sw * .8); put(pedMesh.armR, -.25, 1.45, 0, p.food >= 0 ? -.9 : sw * .8);
    if (p.food >= 0) put(pedMesh.food, -.25, 1.02, .42, 0); else pedMesh.food.setMatrixAt(p.i, HID);
    if (p.dog) {
      const c = Math.cos(p.h), s = Math.sin(p.h), X = x + c * .75 + s * .9, Z = z - s * .75 + c * .9;
      const dy = y - lerp(a[1], b[1], p.t) + .02; PV.set(X, lerp(a[1], b[1], p.t) + Math.abs(Math.sin(p.phase * 1.6)) * .04 * moving + dy, Z); PE.set(0, p.h, 0); PQ.setFromEuler(PE); PM.compose(PV, PQ, PS); pedMesh.dog.setMatrixAt(p.i, PM);
    } else pedMesh.dog.setMatrixAt(p.i, HID);
  }
  PS.setScalar(1); pedFirst = false;
  for (const k in pedMesh) pedMesh[k].instanceMatrix.needsUpdate = true;
}
function hidePed(p) { for (const k in pedMesh) pedMesh[k].setMatrixAt(p.i, HID); }

// ---------------------------------------------------------------- seagull mode
const FOOT = .44; // body centre above the feet
const gull = { x: 0, y: 0, z: 0, h: 0, sp: 0, vy: 0, bank: 0, pitch: 0, flap: 0, wing: 0, sweep: 0, ground: false, walk: 0, hunger: 80, score: 0, eaten: 0, nicked: 0, splats: 0, combo: 0, comboT: 0,
  sqT: 0, pooT: 0, roadT: 0, bonkT: 0, warnT: 0, hungryToast: false, flapping: false, prevSq: false, prevPoo: false, group: null, wings: [], legs: null, best: store.get('gullBest', 0) };
let gullOn = false, carSave = null;
const FOODS = [
  { n: 'Chips', hunger: 22, pts: 10, w: 5 },
  { n: 'Sausage roll', hunger: 18, pts: 8, w: 4 },
  { n: 'Sandwich crust', hunger: 10, pts: 5, w: 4 },
  { n: 'Steak pie', hunger: 22, pts: 12, w: 2 },
  { n: 'Ice cream', hunger: 14, pts: 15, w: 2 },
  { n: 'Fish supper', hunger: 40, pts: 25, w: 1 },
  { n: 'Mince pie', hunger: 25, pts: 20, w: 0 },
];
const SNATCH = ['Oi! Ma chips!', 'Ya thievin wee rascal!', 'That wis ma piece!', 'Get tae!', 'Flippin gulls!', 'Aw, nae again!'];
const pickFood = () => { let r = Math.random() * FOODS.reduce((a, f) => a + f.w, 0); for (let i = 0; i < FOODS.length; i++) { r -= FOODS[i].w; if (r <= 0) return i; } return 0; };
let foodGeoCache = null;
function foodGeos() {
  if (foodGeoCache) return foodGeoCache;
  const C = c => new THREE.Color(c), S = 1.6;
  const chips = new MB().add(new THREE.BoxGeometry(.2, .04, .14), mat4(0, .02, 0), C('#f2f0ea'));
  for (let k = 0; k < 9; k++) chips.add(new THREE.BoxGeometry(.018, .018, .1), mat4((k % 5 - 2) * .032, .05 + (k > 4 ? .015 : 0), (Math.random() - .5) * .03, (Math.random() - .5) * .9), C(k % 3 ? '#f2c75c' : '#e6b443'));
  chips.add(new THREE.SphereGeometry(.025, 8, 6), mat4(.06, .05, .04, 0, 1, .4, 1), C('#c4231b'));
  const roll = new MB().add(new THREE.CapsuleGeometry(.05, .15, 4, 10), mat4(0, .05, 0, 0, 1, .8, 1, Math.PI / 2), C('#d9a44a')).add(new THREE.CylinderGeometry(.036, .036, .008, 10), mat4(0, .05, .126, 0, 1, 1, 1, Math.PI / 2), C('#b5664a'));
  const sand = new MB().add(new THREE.CylinderGeometry(.11, .11, .022, 3), mat4(0, .012, 0), C('#ead5a3')).add(new THREE.CylinderGeometry(.105, .105, .016, 3), mat4(0, .03, 0), C('#7fb24a')).add(new THREE.CylinderGeometry(.11, .11, .022, 3), mat4(0, .048, 0), C('#ead5a3'));
  const pie = new MB().add(new THREE.CylinderGeometry(.08, .07, .05, 16), mat4(0, .025, 0), C('#c98a3a')).add(new THREE.SphereGeometry(.078, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat4(0, .048, 0, 0, 1, .25, 1), C('#d99c48'));
  const ice = new MB().add(new THREE.ConeGeometry(.04, .13, 10), mat4(0, .04, -.03, 0, 1, 1, 1, -Math.PI / 2 - .2), C('#d9a55a')).add(new THREE.SphereGeometry(.05, 12, 8), mat4(0, .05, .05), C('#f6ead8')).add(new THREE.SphereGeometry(.03, 8, 6), mat4(.02, .09, .06), C('#e07a8a'));
  const fish = new MB().add(new THREE.BoxGeometry(.32, .012, .24), mat4(0, .006, 0, .3), C('#eeeae0')).add(new THREE.CapsuleGeometry(.045, .16, 4, 10), mat4(0, .04, 0, .3 + Math.PI / 2, 1.3, .7, 1, Math.PI / 2), C('#d69a3e'));
  for (let k = 0; k < 6; k++) fish.add(new THREE.BoxGeometry(.018, .018, .09), mat4(-.06 + k * .025, .03, .07, .3 + (Math.random() - .5)), C('#f2c75c'));
  const mince = new MB().add(new THREE.CylinderGeometry(.07, .06, .04, 14), mat4(0, .02, 0), C('#d9a15a')).add(new THREE.CylinderGeometry(.066, .066, .012, 14), mat4(0, .045, 0), C('#e8c27a')).add(new THREE.OctahedronGeometry(.03, 0), mat4(0, .055, 0, 0, 1, .3, 1), C('#f6efe2'));
  foodGeoCache = [chips, roll, sand, pie, ice, fish, mince].map(m => { const g = m.build(); g.scale(S, S, S); return g; });
  return foodGeoCache;
}
const MAXF = 70, food = [], poos = [];
let foodMesh = [], beamMesh, splatMesh, splatN = 0, pooMesh = [], shopSpots = null;
function buildGull() {
  const C = c => new THREE.Color(c), W1 = C('#f6f6f2'), G = C('#a3aeb8'), BK = C('#16171a'), Y = C('#f2c21a'), R = C('#d8322a'), PK = C('#e9a796');
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .72 });
  const body = new MB()
    .add(new THREE.SphereGeometry(1, 20, 14), mat4(0, 0, 0, 0, .13, .12, .3), W1)
    .add(new THREE.SphereGeometry(1, 16, 10), mat4(0, .055, -.03, 0, .108, .07, .21), G)
    .add(new THREE.SphereGeometry(.085, 16, 12), mat4(0, .085, .27), W1)
    .add(new THREE.ConeGeometry(.024, .11, 10), mat4(0, .07, .39, 0, 1, 1, .9, Math.PI / 2), Y)
    .add(new THREE.SphereGeometry(.012, 6, 4), mat4(0, .058, .405), R)
    .add(new THREE.SphereGeometry(.012, 6, 4), mat4(.052, .105, .31), BK).add(new THREE.SphereGeometry(.012, 6, 4), mat4(-.052, .105, .31), BK)
    .add(new THREE.SphereGeometry(1, 12, 8), mat4(0, .015, -.34, 0, .08, .016, .11), W1);
  const grp = new THREE.Group(), bm = new THREE.Mesh(body.build(), mat); bm.castShadow = true; grp.add(bm);
  const inner = new MB().add(new THREE.SphereGeometry(1, 14, 8), mat4(.18, 0, 0, 0, .19, .018, .1), G).add(new THREE.SphereGeometry(1, 12, 6), mat4(.18, -.004, -.075, 0, .18, .012, .035), W1);
  const outer = new MB().add(new THREE.SphereGeometry(1, 14, 8), mat4(.14, 0, -.01, -.12, .16, .014, .075), G).add(new THREE.SphereGeometry(1, 12, 6), mat4(.3, 0, -.03, -.2, .1, .013, .05), BK).add(new THREE.SphereGeometry(.016, 6, 4), mat4(.33, .012, -.03), W1);
  const ig = inner.build(), og = outer.build();
  for (const s of [1, -1]) {
    const sweep = new THREE.Group(), flap = new THREE.Group(), tip = new THREE.Group();
    sweep.position.set(s * .07, .05, .04); sweep.scale.x = s; // mirror the right wing
    const im = new THREE.Mesh(ig, mat), om = new THREE.Mesh(og, mat); im.castShadow = om.castShadow = true;
    tip.position.x = .34; tip.add(om); flap.add(im, tip); sweep.add(flap); grp.add(sweep);
    gull.wings.push({ sweep, flap, tip, s });
  }
  const legs = new MB();
  for (const s of [1, -1]) legs.add(new THREE.CylinderGeometry(.009, .009, .16, 6), mat4(s * .04, -.17, -.02), PK).add(new THREE.CylinderGeometry(.04, .04, .006, 3), mat4(s * .04, -.25, .01, Math.PI / 2), PK);
  gull.legs = new THREE.Mesh(legs.build(), mat); grp.add(gull.legs);
  grp.scale.setScalar(1.75); grp.visible = false; scene.add(grp); gull.group = grp;
  // food, the glow that marks it, and the mess the gull leaves behind
  const fm = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .6 });
  foodMesh = foodGeos().map(g => { const m = new THREE.InstancedMesh(g, fm, MAXF); m.frustumCulled = false; m.castShadow = true; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); for (let i = 0; i < MAXF; i++) m.setMatrixAt(i, HID); scene.add(m); return m; });
  const bc = mk(4, 64), bgc = bc.getContext('2d'), gr = bgc.createLinearGradient(0, 0, 0, 64); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(.7, 'rgba(255,255,255,.45)'); gr.addColorStop(1, 'rgba(255,255,255,1)'); bgc.fillStyle = gr; bgc.fillRect(0, 0, 4, 64);
  beamMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(.55, .55, 7, 12, 1, true).translate(0, 3.5, 0), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(bc), color: new THREE.Color('#ffc93a').multiplyScalar(1.6), transparent: true, opacity: .55, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false }), MAXF);
  beamMesh.frustumCulled = false; for (let i = 0; i < MAXF; i++) beamMesh.setMatrixAt(i, HID); scene.add(beamMesh);
  const sc = mk(64, 64), sg = sc.getContext('2d'); sg.fillStyle = '#f4f4ee';
  for (let k = 0; k < 14; k++) { sg.beginPath(); sg.arc(32 + (Math.random() - .5) * 30, 32 + (Math.random() - .5) * 30, 3 + Math.random() * 9, 0, 7); sg.fill(); }
  splatMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(.5, .5).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ map: new THREE.CanvasTexture(sc), transparent: true, roughness: .3, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 }), 30);
  splatMesh.frustumCulled = false; for (let i = 0; i < 30; i++) splatMesh.setMatrixAt(i, HID); scene.add(splatMesh);
  const pg = new THREE.SphereGeometry(.05, 8, 6), pm = new THREE.MeshStandardMaterial({ color: '#f4f4ee', roughness: .4 });
  for (let i = 0; i < 6; i++) { const m = new THREE.Mesh(pg, pm); m.visible = false; scene.add(m); pooMesh.push(m); }
  for (let i = 0; i < MAXF; i++) food.push({ i, on: false, t: 0, x: 0, y: 0, z: 0, ph: Math.random() * 6 });
}
function bldAt(x, z) { for (const b of bldGrid.near(x, z, 0)) if (x > b.x0 && x < b.x1 && z > b.z0 && z < b.z1 && inPoly(x, z, b.p)) return b; return null; }
function edgeOf(b, x, z) { // nearest wall of a building: [distance, unit direction along it]
  const p = b.p, n = p.length / 2; let bd = 1e9, ux = 1, uz = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, s = { x1: p[i * 2], z1: p[i * 2 + 1], x2: p[j * 2], z2: p[j * 2 + 1] }, [d] = segDist(x, z, s);
    if (d < bd) { bd = d; const L = Math.hypot(s.x2 - s.x1, s.z2 - s.z1) || 1; ux = (s.x2 - s.x1) / L; uz = (s.z2 - s.z1) / L; }
  }
  return [bd, ux, uz];
}
function roofAt(b, x, z) {
  const top = b.top != null ? b.top : b.ymax + 6, eave = b.eave != null ? b.eave : top;
  if (top - eave < .4) return top;
  const [d] = edgeOf(b, x, z), half = Math.max(1, Math.min(b.x1 - b.x0, b.z1 - b.z0) / 2);
  return eave + (top - eave) * clamp(d / half, 0, 1);
}
function floorAt(x, z) { const b = bldAt(x, z); return b ? Math.max(H(x, z), roofAt(b, x, z)) : H(x, z); }
function spawnFood(f, minD, maxD, type) {
  const gx = gull.x, gz = gull.z;
  for (let tries = 0; tries < 14; tries++) {
    let x, y, z; const r = Math.random();
    if (r < .55) { // dropped on the pavement
      const cand = [...runGrid.near(gx + (Math.random() - .5) * maxD * 1.4, gz + (Math.random() - .5) * maxD * 1.4, 2)]; if (!cand.length) continue;
      const [k, i] = cand[(Math.random() * cand.length) | 0], q = walkRuns[k][i]; x = q[0] + (Math.random() - .5) * 1.6; z = q[2] + (Math.random() - .5) * 1.6; y = q[1];
    } else if (r < .75 && bins.length) { // raked out of a wheelie bin
      const b = bins[(Math.random() * bins.length) | 0]; x = b[0] + (Math.random() - .5) * 2; z = b[2] + (Math.random() - .5) * 2; y = H(x, z);
    } else { // supermarket and shopping centre car parks
      if (!shopSpots) shopSpots = binfo.filter(b => b.shop);
      const near = shopSpots.filter(b => Math.hypot(b.cx - gx, b.cz - gz) < maxD + 120); if (!near.length) continue;
      const b = near[(Math.random() * near.length) | 0], a = Math.random() * 6.283, d = Math.max(b.x1 - b.x0, b.z1 - b.z0) / 2 + 8 + Math.random() * 45;
      x = b.cx + Math.sin(a) * d; z = b.cz + Math.cos(a) * d; y = H(x, z);
    }
    const d = Math.hypot(x - gx, z - gz); if (d < minD || d > maxD || bldAt(x, z)) continue;
    Object.assign(f, { on: true, x, y, z, t: type != null ? type : pickFood() }); return true;
  }
  return false;
}
function dropFood(x, z, y, t) { const f = food.find(f => !f.on) || food[0]; Object.assign(f, { on: true, x, y, z, t }); }
function startGull(fresh) {
  carSave = { x: player.x, z: player.z, h: player.h }; gullOn = true;
  if (fresh) {
    Object.assign(gull, { x: player.x, z: player.z, h: player.h, sp: 12, vy: 0, ground: false, hunger: 80, score: 0, eaten: 0, nicked: 0, splats: 0, combo: 0, hungryToast: false, famHit: new Set() });
    buildFamily(); for (const m of fam) { m.run = null; m.hits = 0; m.splat.visible = false; }
    gull.y = floorAt(gull.x, gull.z) + 28;
    for (const f of food) f.on = false;
    for (const f of food) spawnFood(f, 15, 330);
  }
  player.group.visible = false; gull.group.visible = true; player.vx = player.vz = 0;
  for (const m of foodMesh) m.visible = true; beamMesh.visible = true;
}
function stopGull() {
  gullOn = false; gull.group.visible = false; player.group.visible = true;
  for (const m of foodMesh) m.visible = false; beamMesh.visible = false; for (const m of pooMesh) m.visible = false; poos.length = 0;
  if (carSave) { player.x = carSave.x; player.z = carSave.z; player.h = carSave.h; player.vx = player.vz = player.speed = 0; }
}
function resetGull() { gull.y = floorAt(gull.x, gull.z) + 25; gull.ground = false; gull.sp = 10; gull.vy = 0; toast('Back up in the air'); }
function eat(t, bonus, why) {
  const F = FOODS[t]; gull.combo = gull.comboT > 0 ? Math.min(5, gull.combo + 1) : 1; gull.comboT = 5;
  const pts = F.pts * (bonus || 1) * gull.combo; gull.score += pts; gull.eaten++; gull.hunger = Math.min(100, gull.hunger + F.hunger); gull.hungryToast = false;
  nom(); toast(why || `${F.n}! +${pts}`, gull.combo > 1 ? `Scran combo x${gull.combo}` : why ? `${F.n} +${pts}` : '');
}
function gullOver() {
  const nb = gull.score > gull.best; gull.best = Math.max(gull.best, gull.score); store.set('gullBest', gull.best);
  openMenu(`Starved! ${gull.eaten} bits of scran, ${gull.nicked} nicked off folk, ${gull.score} points${nb ? ' · new best!' : ''}`);
}
function gullStep(dt) {
  const g = gull, st = (held('left') ? 1 : 0) - (held('right') ? 1 : 0), up = held('up') && g.hunger > 0, dn = held('down');
  const sq = held('sq'), po = held('poo');
  g.flapping = false; g.comboT -= dt; g.sqT -= dt; g.pooT -= dt; g.bonkT -= dt;
  if (g.ground) {
    g.h += st * 2.6 * dt; g.bank = lerp(g.bank, 0, Math.min(1, dt * 8)); g.vy = 0; g.sp = 0;
    if (dn) { // waddle
      const nx = g.x + Math.sin(g.h) * 1.4 * dt, nz = g.z + Math.cos(g.h) * 1.4 * dt, fl = floorAt(nx, nz);
      if (Math.abs(fl - (g.y - FOOT)) < .6) { g.x = nx; g.z = nz; g.y = fl + FOOT; g.walk += dt * 9; }
    } else g.y = floorAt(g.x, g.z) + FOOT;
    if (up) { g.ground = false; g.vy = 4.5; g.sp = 6; g.y += .1; flapSound(); }
  } else {
    g.bank = lerp(g.bank, st * .8, Math.min(1, dt * 3.5));
    g.h += g.bank * 1.9 * dt * (.5 + Math.min(1, g.sp / 14) * .6);
    let vyT, spT, spK;
    if (up) { vyT = 4.2; spT = 17; spK = .9; g.flapping = true; }
    else if (dn) { vyT = -12; spT = 30; spK = .6; }
    else { vyT = -1.2; spT = 12; spK = .25; }
    g.vy = lerp(g.vy, vyT, Math.min(1, dt * (dn ? 1.5 : 2.2)));
    g.sp += (spT - g.sp) * Math.min(1, spK * dt);
    const fx = Math.sin(g.h), fz = Math.cos(g.h);
    let nx = g.x + fx * g.sp * dt, nz = g.z + fz * g.sp * dt, ny = g.y + g.vy * dt;
    const gh = H(nx, nz); if (ny > gh + 140) { ny = gh + 140; g.vy = Math.min(g.vy, 0); }
    const b = bldAt(nx, nz);
    if (b) {
      const ry = roofAt(b, nx, nz) + FOOT;
      if (ny < ry) {
        if (g.y >= ry - .5) { ny = ry; g.vy = Math.max(0, g.vy); g.sp = Math.max(0, g.sp - 9 * dt); if (g.sp < 6 && !up) g.ground = true; }
        else { // flew into a wall: glance off it
          const [, ux, uz] = edgeOf(b, nx, nz), vx = fx * g.sp, vz = fz * g.sp, d = vx * ux + vz * uz;
          const rx = 2 * d * ux - vx, rz = 2 * d * uz - vz; g.h = Math.atan2(rx, rz); g.sp = Math.max(3, g.sp * .45);
          nx = g.x; nz = g.z; ny = g.y; shake = .5; thump(6);
          if (g.bonkT <= 0) { g.bonkT = 3; toast('Bonk!', 'Mind the walls'); }
        }
      }
    }
    const fl = H(nx, nz) + FOOT;
    if (ny < fl) { ny = fl; g.vy = Math.max(0, g.vy); g.sp = Math.max(0, g.sp - 8 * dt); if (g.sp < 6 && !up) g.ground = true; }
    g.x = nx; g.y = ny; g.z = nz;
  }
  // wings
  if (g.flapping) { const before = Math.sin(g.flap); g.flap += dt * 13; if (before < 0 && Math.sin(g.flap) >= 0) flapSound(); }
  const wingT = g.ground ? -.15 : g.flapping ? Math.sin(g.flap) * .95 : dn ? .05 : .12 + Math.sin(performance.now() / 700) * .04;
  const sweepT = g.ground ? 1.45 : dn ? .85 : 0;
  g.wing = g.flapping ? wingT : lerp(g.wing, wingT, Math.min(1, dt * 6)); g.sweep = lerp(g.sweep, sweepT, Math.min(1, dt * 6));
  for (const w of g.wings) { w.sweep.rotation.y = g.sweep; w.flap.rotation.z = g.wing; w.tip.rotation.z = g.ground ? 0 : g.flapping ? Math.sin(g.flap - .8) * .5 : g.wing * -.3; w.flap.rotation.x = g.ground ? -.15 : 0; }
  g.legs.visible = g.ground;
  g.pitch = lerp(g.pitch, g.ground ? -.08 : Math.atan2(-g.vy, Math.max(g.sp, 4)) * .8, Math.min(1, dt * 5));
  g.group.position.set(g.x, g.y + (g.ground ? Math.abs(Math.sin(g.walk)) * .03 : 0), g.z);
  g.group.rotation.set(g.pitch, g.h, -g.bank + (g.ground ? Math.sin(g.walk) * .08 : 0), 'YXZ');
  // hunger
  g.hunger = Math.max(0, g.hunger - dt * (.75 + (g.flapping ? .45 : 0)));
  if (g.hunger < 25 && !g.hungryToast) { g.hungryToast = true; toast('Starving!', 'Find some scran, quick'); }
  if (g.hunger <= 0) { g.warnT += dt; if (g.ground || g.warnT > 6) { g.warnT = 0; gullOver(); return; } } else g.warnT = 0;
  // grub on the ground
  const bx = g.x + Math.sin(g.h) * .5, bz = g.z + Math.cos(g.h) * .5;
  for (const f of food) {
    if (!f.on) continue;
    const dx = f.x - bx, dz = f.z - bz, dh = Math.hypot(dx, dz);
    if (dh < 1.6 + g.sp * .03 && g.y - FOOT - f.y < 1.8) { f.on = false; eat(f.t); spawnFood(f, 90, 360); }
    else if (dh > 480) { f.on = false; spawnFood(f, 120, 360); }
  }
  for (const f of food) if (!f.on && Math.random() < dt * .2) spawnFood(f, 90, 360);
  // folk with food in their hands
  for (const p of peds) {
    if (p.food < 0 || !p.run || p.y < -900) continue;
    const d = Math.hypot(p.x - g.x, p.z - g.z), dy = g.y - (p.y + 1.1);
    if (!g.ground && d < 1.8 && Math.abs(dy) < 1.4) {
      g.nicked++; const t = p.food; p.food = -1; p.scared = 1.6; p.hop = .45; p.wait = 1.5;
      eat(t, 2, 'Snatched! ' + SNATCH[(Math.random() * SNATCH.length) | 0]);
    }
  }
  // squawk: scares folk, some drop what they're eating
  if (sq && !g.prevSq && g.sqT <= 0) {
    g.sqT = 1; squawkSound(); let dropped = 0;
    for (const p of peds) {
      if (!p.run || p.y < -900 || Math.hypot(p.x - g.x, p.z - g.z) > 14) continue;
      p.scared = 1.2; p.hop = .45; p.wait = 1.2;
      if (p.food >= 0 && Math.random() < .5) { dropFood(p.x + Math.sin(p.h) * .6, p.z + Math.cos(p.h) * .6, p.y, p.food); p.food = -1; dropped++; }
    }
    if (dropped) toast(dropped > 1 ? `${dropped} folk dropped their scran!` : 'They dropped it!', 'Get in there');
  }
  g.prevSq = sq;
  // and what goes in must come out
  if (po && !g.prevPoo && g.pooT <= 0 && !g.ground) {
    g.pooT = .7; const m = pooMesh.find(m => !m.visible);
    if (m) { m.visible = true; m.position.set(g.x, g.y - .25, g.z); poos.push({ m, vx: Math.sin(g.h) * g.sp * .8, vy: Math.min(0, g.vy * .5), vz: Math.cos(g.h) * g.sp * .8 }); }
  }
  g.prevPoo = po;
  for (let i = poos.length - 1; i >= 0; i--) {
    const q = poos[i], m = q.m; q.vy -= 9.8 * dt; m.position.x += q.vx * dt; m.position.y += q.vy * dt; m.position.z += q.vz * dt;
    if (famHit(m.position.x, m.position.y, m.position.z)) { m.visible = false; poos.splice(i, 1); continue; }
    let hit = null;
    for (const c of ai) if (!c.off && Math.hypot(c.x - m.position.x, c.z - m.position.z) < 1.4 && m.position.y < c.m.position.y + 1.5) { hit = ['Splat! Right on the windscreen', 'Wipers on full']; break; }
    if (!hit) for (const p of peds) if (p.run && Math.hypot(p.x - m.position.x, p.z - m.position.z) < .55 && m.position.y < p.y + 1.85) { hit = ['Right on the heid!', 'That\'s meant to be lucky']; p.scared = 1.5; p.hop = .45; break; }
    const fl = floorAt(m.position.x, m.position.z);
    if (hit || m.position.y <= fl + .02) {
      m.visible = false; poos.splice(i, 1);
      if (hit) { g.score += 5; g.splats++; toast(hit[0], `${hit[1]} · +5`); }
      else { splatMesh.setMatrixAt(splatN, mat4(m.position.x, fl + .03, m.position.z, Math.random() * 6)); splatMesh.instanceMatrix.needsUpdate = true; splatN = (splatN + 1) % 30; }
    }
  }
  // let the rest of the game follow the gull
  player.x = g.x; player.z = g.z; player.h = g.h; player.speed = g.sp; player.vx = Math.sin(g.h) * g.sp; player.vz = Math.cos(g.h) * g.sp;
  g.roadT -= dt; if (g.roadT <= 0) { g.roadT = .3; player.road = nearestRoad(g.x, g.z, false, 1); }
}
function updateFood(t) {
  if (!gullOn) return;
  for (const f of food) {
    const y = f.y + .1 + Math.sin(t * 2.4 + f.ph) * .06;
    for (let k = 0; k < foodMesh.length; k++) foodMesh[k].setMatrixAt(f.i, f.on && f.t === k ? mat4(f.x, y, f.z, t * 1.2 + f.ph) : HID);
    beamMesh.setMatrixAt(f.i, f.on ? mat4(f.x, f.y, f.z) : HID);
  }
  for (const m of foodMesh) m.instanceMatrix.needsUpdate = true; beamMesh.instanceMatrix.needsUpdate = true;
}
function gullCamera(dt, snap) {
  const g = gull, fx = Math.sin(g.h), fz = Math.cos(g.h), sp = g.sp;
  let want, look;
  if (camMode === 0) { const back = 4.4 + sp * .07; want = new THREE.Vector3(g.x - fx * back, g.y + 1.5 + Math.max(0, -g.vy) * .08, g.z - fz * back); look = new THREE.Vector3(g.x + fx * 5, g.y + .2 + g.vy * .25, g.z + fz * 5); }
  else if (camMode === 1) { want = new THREE.Vector3(g.x - fx * 13, g.y + 4.5, g.z - fz * 13); look = new THREE.Vector3(g.x + fx * 6, g.y, g.z + fz * 6); }
  else if (camMode === 2) { want = new THREE.Vector3(g.x + fx * .62, g.y + .2, g.z + fz * .62); look = new THREE.Vector3(g.x + fx * 20, g.y + .2 + g.vy * 1.2, g.z + fz * 20); }
  else { want = new THREE.Vector3(g.x - fx * 4, g.y + 45, g.z - fz * 4); look = new THREE.Vector3(g.x + fx * 6, g.y - 2, g.z + fz * 6); }
  if (camMode <= 1) { // pull in rather than hide behind a building
    const L = want.distanceTo(new THREE.Vector3(g.x, g.y, g.z)), steps = Math.ceil(L / .5);
    for (let k = 1; k <= steps; k++) {
      const f = k / steps, x = g.x + (want.x - g.x) * f, z = g.z + (want.z - g.z) * f, y = g.y + (want.y - g.y) * f, b = bldAt(x, z);
      if (b && y < roofAt(b, x, z) + .4) { const q = Math.max(.2, (k - 2) / steps); want.set(g.x + (want.x - g.x) * q, g.y + (want.y - g.y) * q + (1 - q) * .6, g.z + (want.z - g.z) * q); break; }
    }
  }
  const k = snap || camMode === 2 ? 1 : 1 - Math.exp(-dt * 5);
  camPos.lerp(want, k); camLook.lerp(look, snap ? 1 : 1 - Math.exp(-dt * 8));
  const gy = H(camPos.x, camPos.z) + .4; if (camPos.y < gy) camPos.y = gy;
  camera.position.copy(camPos);
  if (shake > 0) { camera.position.x += (Math.random() - .5) * shake * .4; camera.position.y += (Math.random() - .5) * shake * .4; shake = Math.max(0, shake - dt * 2.5); }
  camera.lookAt(camLook); if (camMode !== 3) camera.rotateZ(-g.bank * .28);
  camera.fov = lerp(camera.fov, 62 + clamp(sp, 0, 32) * .55, dt * 3); camera.updateProjectionMatrix();
}
function squawkSound() {
  if (!audio.ctx) return; const ctx = audio.ctx, t0 = ctx.currentTime;
  for (let k = 0; k < 3; k++) {
    const t = t0 + k * .21, f0 = k ? 1250 : 1500, f = ctx.createBiquadFilter(), g = ctx.createGain();
    f.type = 'bandpass'; f.frequency.value = 1900; f.Q.value = 1.1;
    for (const [type, m, v] of [['sawtooth', 1, 1], ['square', .5, .5]]) {
      const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; og.gain.value = v;
      o.frequency.setValueAtTime(f0 * .7 * m, t); o.frequency.linearRampToValueAtTime(f0 * m, t + .04); o.frequency.exponentialRampToValueAtTime(f0 * .55 * m, t + .18);
      o.connect(og); og.connect(f); o.start(t); o.stop(t + .22);
    }
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(.32, t + .02); g.gain.exponentialRampToValueAtTime(.001, t + .2);
    f.connect(g); g.connect(audio.master);
  }
}
function noiseBurst(freq, type, vol, len, at = 0) {
  if (!audio.ctx) return; const ctx = audio.ctx, t = ctx.currentTime + at, s = ctx.createBufferSource(); s.buffer = audio.nb;
  const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; const g = ctx.createGain();
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + len);
  s.connect(f); f.connect(g); g.connect(audio.master); s.start(t, Math.random()); s.stop(t + len + .05);
}
function flapSound() { noiseBurst(500, 'lowpass', .12, .14); }
function nom() { noiseBurst(1400, 'bandpass', .3, .07); noiseBurst(1100, 'bandpass', .25, .07, .11); noiseBurst(1300, 'bandpass', .2, .07, .22); }


// ---------------------------------------------------------------- the family, out and about (seagull targets)
const FAMILY = [
  { n: 'Nicola', hair: '#5a3a24', long: true, top: '#2f6b73', legs: '#2b3442', shoes: '#3a2a22', sc: .97, tag: '#e86a9a',
    lines: ['That\'s my good coat!', 'I\'ve just had my hair done!', 'Right, which one of you fed that gull?', 'That is NOT going in the washing machine'] },
  { n: 'Christopher', hair: '#e6cc78', top: '#f2c230', legs: '#2b3442', shoes: '#f2f2f2', sc: 1.06, tag: '#f2c230',
    lines: ['Ma yellow top! No way!', 'Aw, that\'s honestly rank', 'Russell, stop laughing!', 'Why is it ALWAYS me?'] },
  { n: 'Russell', hair: '#e8d088', top: '#3a3f46', legs: '#1d1f22', shoes: '#f2f2f2', sc: 1.0, tag: '#5cc4ff',
    lines: ['It\'s in ma hair!', 'MUM! The gull got me!', 'That\'s minging!', 'I\'m no even joking, it\'s everywhere'] },
];
const fam = [];
function buildFamily() {
  if (fam.length) return;
  const C = c => new THREE.Color(c), cp = (r, l) => new THREE.CapsuleGeometry(r, l, 5, 12), mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .8 });
  for (const F of FAMILY) {
    const g = new THREE.Group(), part = (mb) => { const m = new THREE.Mesh(mb.build(), mat); m.castShadow = true; return m; };
    const body = new MB().add(cp(.17, .36), mat4(0, 1.2, 0, 0, 1.2, 1, .72), C(F.top)).add(cp(.135, .12), mat4(0, .95, 0, 0, 1.25, 1, .8), C(F.legs))
      .add(new THREE.SphereGeometry(.115, 16, 12), mat4(0, 1.66, .01, 0, .92, 1.05, 1), C('#f1d3bd')).add(new THREE.CylinderGeometry(.05, .06, .1, 8), mat4(0, 1.53, 0), C('#f1d3bd'))
      .add(new THREE.SphereGeometry(.125, 16, 8, 0, Math.PI * 2, 0, Math.PI * .55), mat4(0, 1.69, -.012, 0, .97, 1.05, 1.04), C(F.hair));
    if (F.long) body.add(new THREE.SphereGeometry(.13, 14, 10), mat4(0, 1.55, -.06, 0, 1.05, 1.5, .62), C(F.hair)).add(new THREE.BoxGeometry(.26, .2, .05), mat4(0, 1.5, -.1), C(F.hair));
    else body.add(new THREE.SphereGeometry(.06, 8, 6), mat4(0, 1.79, .07, 0, 1.6, .6, 1), C(F.hair)); // a bit of a quiff
    if (F.top === '#2f6b73') body.add(new THREE.BoxGeometry(.02, .5, .02), mat4(0, 1.18, .125), C('#1d3f45')); // coat zip
    g.add(part(body));
    const leg = new MB().add(cp(.075, .68), mat4(0, -.42, 0), C(F.legs)).add(new THREE.BoxGeometry(.11, .08, .26), mat4(0, -.84, .05), C(F.shoes)), lg = leg.build();
    const arm = new MB().add(cp(.052, .5), mat4(0, -.29, 0), C(F.top)).add(new THREE.SphereGeometry(.05, 8, 6), mat4(0, -.59, 0), C('#f1d3bd')), ag = arm.build();
    const limbs = [];
    for (const [geo, x, y] of [[lg, .1, .86], [lg, -.1, .86], [ag, .25, 1.45], [ag, -.25, 1.45]]) { const pv = new THREE.Group(); pv.position.set(x, y, 0); const m = new THREE.Mesh(geo, mat); m.castShadow = true; pv.add(m); g.add(pv); limbs.push(pv); }
    const splat = new THREE.Mesh(new THREE.SphereGeometry(.09, 10, 6), new THREE.MeshStandardMaterial({ color: '#f4f4ee', roughness: .3 })); splat.scale.set(1.2, .35, 1); splat.position.set(.03, 1.8, 0); splat.visible = false; g.add(splat);
    g.scale.setScalar(F.sc); g.visible = false; scene.add(g);
    const tag = labelSprite(F.n); tag.material.depthTest = false; tag.renderOrder = 10; tag.visible = false; scene.add(tag);
    fam.push({ F, g, limbs, splat, tag, run: null, seg: 0, t: 0, dir: 1, sp: 1.15 + Math.random() * .3, phase: Math.random() * 6, x: 0, y: -999, z: 0, h: 0, hits: 0, react: 0, cool: 0, wait: 0 });
  }
}
function placeFam(m) { // somewhere on a pavement a short flight away
  for (let tries = 0; tries < 30; tries++) {
    const a = Math.random() * 6.283, d = 70 + Math.random() * 150, cand = [...runGrid.near(gull.x + Math.sin(a) * d, gull.z + Math.cos(a) * d, 2)];
    if (!cand.length) continue;
    const [k, i] = cand[(Math.random() * cand.length) | 0], run = walkRuns[k];
    Object.assign(m, { run, seg: Math.min(i, run.length - 2), t: Math.random(), dir: Math.random() < .5 ? 1 : -1, wait: 0 }); return true;
  }
  return false;
}
function updateFamily(dt) {
  const on = gullOn && state.screen === 'drive';
  for (const m of fam) {
    m.g.visible = m.tag.visible = on && !!m.run;
    if (!on) continue;
    if (!m.run || Math.hypot(m.x - gull.x, m.z - gull.z) > 380) { if (!placeFam(m)) continue; }
    const run = m.run; m.cool -= dt; m.react -= dt;
    if (m.react <= 0 && m.wait <= 0) {
      const a = run[m.seg], b = run[m.seg + 1], L = Math.hypot(b[0] - a[0], b[2] - a[2]) || .01;
      m.t += m.dir * m.sp * dt / L;
      if (m.t > 1) { if (m.seg < run.length - 2) { m.seg++; m.t -= 1; } else { m.t = 1; m.dir = -1; m.wait = 1 + Math.random() * 2; } }
      if (m.t < 0) { if (m.seg > 0) { m.seg--; m.t += 1; } else { m.t = 0; m.dir = 1; m.wait = 1 + Math.random() * 2; } }
    } else m.wait -= dt;
    const a = run[m.seg], b = run[m.seg + 1], L = Math.hypot(b[0] - a[0], b[2] - a[2]) || .01, ux = (b[0] - a[0]) / L, uz = (b[2] - a[2]) / L;
    m.x = a[0] + (b[0] - a[0]) * m.t - uz * .3; m.z = a[2] + (b[2] - a[2]) * m.t + ux * .3; m.y = lerp(a[1], b[1], m.t) - .02;
    const walking = m.react <= 0 && m.wait <= 0;
    if (walking) { m.h = m.dir > 0 ? Math.atan2(ux, uz) : Math.atan2(-ux, -uz); m.phase += dt * m.sp * 5.2; }
    else if (m.react > 0) m.h = lerp(m.h, Math.atan2(gull.x - m.x, gull.z - m.z), Math.min(1, dt * 6)); // glare at the gull
    const sw = walking ? Math.sin(m.phase) * .5 : 0, hop = m.react > 1.6 ? Math.sin((m.react - 1.6) / .4 * Math.PI) * .35 : 0;
    m.g.position.set(m.x, m.y + hop, m.z); m.g.rotation.y = m.h;
    m.limbs[0].rotation.x = sw; m.limbs[1].rotation.x = -sw;
    m.limbs[2].rotation.x = -sw * .8; m.limbs[3].rotation.x = m.react > 0 ? -2.8 + Math.sin(m.react * 18) * .3 : sw * .8; // shaking a fist
    const d = m.tag.position.copy(m.g.position).setY(m.y + 2.35 * m.F.sc).distanceTo(camera.position), k = clamp(d * .06, 1.8, 12);
    m.tag.scale.set(k * 2.2, k * 2.2 * 112 / 512, 1);
  }
}
function famHit(x, y, z) {
  for (const m of fam) {
    if (!m.run || m.cool > 0 || Math.hypot(m.x - x, m.z - z) > .8 || y > m.y + 1.95 * m.F.sc || y < m.y + .8) continue;
    m.cool = 3; m.react = 2; m.hits++; m.splat.visible = true;
    const first = !gull.famHit.has(m.F.n); gull.famHit.add(m.F.n);
    let pts = 50; gull.score += pts; gull.splats++;
    const line = m.F.lines[(m.hits - 1) % m.F.lines.length];
    if (first && gull.famHit.size === FAMILY.length) { gull.score += 150; toast(`${m.F.n}: "${line}"`, `+${pts} · Full house! The whole family +150`); }
    else toast(`${m.F.n}: "${line}"`, `Direct hit on ${m.F.n} +${pts}`);
    squawkSound(); return true;
  }
  return false;
}

// ---------------------------------------------------------------- drifting clouds
const CLOUD = { mesh: null, u: null };
function buildClouds() {
  const u = { uTime: { value: 0 }, uSun: { value: SUNDIR }, uSunCol: { value: new THREE.Color('#fff4e0') }, uAmb: { value: new THREE.Color('#9fb6cc') }, uCover: { value: .4 }, uDark: { value: 0 } };
  const m = new THREE.Mesh(new THREE.SphereGeometry(25000, 64, 24, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.ShaderMaterial({
    uniforms: u, transparent: true, depthWrite: false, side: THREE.BackSide, fog: false,
    vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform float uTime, uCover, uDark; uniform vec3 uSun, uSunCol, uAmb; varying vec3 vD;
      float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float n(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
      float fbm(vec2 p){ float a = .5, s = 0.0; for (int k = 0; k < 6; k++) { s += a * n(p); p = p * 2.03 + vec2(1.7, 9.2); a *= .5; } return s; }
      void main(){
        vec3 d = normalize(vD); if (d.y < 0.01) discard;
        vec2 p = d.xz / (d.y + 0.12) * 1.6 + vec2(uTime * 0.006, uTime * 0.002);
        float f = fbm(p), th = 1.0 - uCover;
        float dens = smoothstep(th - 0.05, th + 0.28, f);
        float lit = fbm(p + uSun.xz * 0.35) ; float shade = clamp(0.55 + (f - lit) * 2.2, 0.25, 1.0);
        float sunGlow = pow(max(dot(d, normalize(uSun)), 0.0), 6.0);
        vec3 col = mix(uAmb * 0.82, uSunCol * 1.05, shade) + uSunCol * sunGlow * (1.0 - dens) * 0.6;
        col = mix(col, uAmb * 0.75, uDark);
        float a = dens * smoothstep(0.01, 0.12, d.y) * 0.95;
        gl_FragColor = vec4(col, a);
      }`,
  }));
  m.renderOrder = 0; m.frustumCulled = false; scene.add(m); CLOUD.mesh = m; CLOUD.u = u;
}
// ---------------------------------------------------------------- time of day and weather
const ENV = { tod: store.get('tod2', 'live'), wx: store.get('wx', 'clear') };
const TOD = {
  day: { sun: '#fff0d6', si: 3.1, dir: [-.55, .5, .67], hs: '#d6e4f7', hg: '#5a5c3c', hi: .95, fog: '#c3d1da', sky: ['#3b74b4', '#7ea8d0', '#c3d1da'], glow: 0, lamps: 0, exp: 1, nk: 0, ek: 0,
    gr: { sat: 1.12, con: 1.1, warm: .045, teal: .05, vig: .3, bloom: .45, thr: 1.1, exp: 1 } },
  eve: { sun: '#ffae70', si: 2.3, dir: [-.86, .17, .48], hs: '#e9c6ad', hg: '#4a4234', hi: .75, fog: '#dcb79c', sky: ['#47669a', '#c99d86', '#f2c08f'], glow: .5, lamps: .6, exp: 1.05, nk: 0, ek: 1,
    gr: { sat: 1.18, con: 1.12, warm: .08, teal: .06, vig: .38, bloom: .6, thr: .9, exp: 1.05 } },
  night: { sun: '#9fb4ff', si: .32, dir: [.35, .62, .45], hs: '#33405e', hg: '#111216', hi: .55, fog: '#121925', sky: ['#03070f', '#0b1424', '#1d2a3d'], glow: .75, lamps: 1, exp: 1, nk: 1, ek: 0,
    gr: { sat: 1.05, con: 1.12, warm: .03, teal: .09, vig: .45, bloom: .7, thr: .85, exp: .95 } },
};
const DAWN = { sun: '#ffc49a', si: 1.9, dir: [.86, .2, .45], hs: '#d9c8c0', hg: '#45443a', hi: .7, fog: '#d7c3b6', sky: ['#4a6a9a', '#c4a6a0', '#efc7a6'], glow: .35, lamps: .4, exp: 1.05, nk: 0, ek: .8,
  gr: { sat: 1.1, con: 1.1, warm: .07, teal: .07, vig: .35, bloom: .6, thr: .9, exp: 1.05 } };
// a live clock: 1 real second is half a minute in Westhill, so a day lasts 48 minutes
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const clock = (() => { const d = new Date(); return { t: d.getHours() + d.getMinutes() / 60, day: (d.getDay() + 6) % 7, rate: 1 / 120, lightT: 0, fullT: 0 }; })();
const FIXED_T = { day: 14.5, eve: 19.6, night: 23.4 };
const TODKEYS = [[0, TOD.night], [5.5, TOD.night], [7, DAWN], [9, TOD.day], [17, TOD.day], [19.5, TOD.eve], [21.5, TOD.night], [24, TOD.night]];
function blendTOD(a, b, t) {
  const out = {};
  for (const k in a) {
    const x = a[k], y = b[k];
    if (typeof x === 'number') out[k] = lerp(x, y, t);
    else if (typeof x === 'string') out[k] = '#' + new THREE.Color(x).lerp(new THREE.Color(y), t).getHexString();
    else if (Array.isArray(x)) out[k] = x.map((v, i) => typeof v === 'number' ? lerp(v, y[i], t) : '#' + new THREE.Color(v).lerp(new THREE.Color(y[i]), t).getHexString());
    else out[k] = blendTOD(x, y, t);
  }
  return out;
}
function todAt(h) {
  for (let i = 0; i < TODKEYS.length - 1; i++) {
    const [h0, a] = TODKEYS[i], [h1, b] = TODKEYS[i + 1];
    if (h >= h0 && h <= h1) { const t = (h - h0) / (h1 - h0 || 1); return blendTOD(a, b, t * t * (3 - 2 * t)); }
  }
  return TOD.night;
}
const curTOD = () => ENV.tod === 'live' ? todAt(clock.t) : TOD[ENV.tod];
const WX = {
  clear: { fogK: 1, sunK: 1, grey: 0, rain: 0, snow: 0 },
  rain: { fogK: 10, sunK: .22, grey: .65, rain: 1, snow: 0 },
  haar: { fogK: 70, sunK: .28, grey: .8, rain: 0, snow: 0 },
  snow: { fogK: 14, sunK: .45, grey: .55, rain: 0, snow: 1 },
};
let lampGlow, lampPool, precip, headL; const headRig = { g: null, pool: null, k: 0 };
function paintSky(top, mid, hor, grey, night) {
  const c = mk(1024, 512), g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 256);
  gr.addColorStop(0, top); gr.addColorStop(.55, mid); gr.addColorStop(1, hor);
  g.fillStyle = gr; g.fillRect(0, 0, 1024, 256); g.fillStyle = hor; g.fillRect(0, 256, 1024, 256);
  if (night && grey < .3) for (let i = 0; i < 500; i++) { g.fillStyle = `rgba(255,255,255,${Math.random() * .6})`; g.fillRect(Math.random() * 1024, Math.random() * 230, .7, .5); }
  const n = 70 + grey * 300;
  for (let i = 0; i < n; i++) {
    const x = Math.random() * 1024, y = 40 + Math.random() * 205, r = 18 + Math.random() * 60 * (y / 250) * (1 + grey);
    const cg = g.createRadialGradient(x, y, 0, x, y, r), a = (night ? .05 : .1) + Math.random() * .2 + grey * .2;
    const cc = night ? '60,70,90' : grey > .3 ? '200,204,208' : '255,255,255';
    cg.addColorStop(0, `rgba(${cc},${a})`); cg.addColorStop(1, `rgba(${cc},0)`);
    g.fillStyle = cg; g.save(); g.translate(x, y); g.scale(2.3, .5); g.translate(-x, -y); g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); g.restore();
  }
  if (sky.material.map) sky.material.map.dispose();
  sky.material.map = canvasTex(c); sky.material.needsUpdate = true;
}
function buildNight() {
  // street lamp heads and the pools of light under them
  const n = lampPts.length; if (!n) return;
  lampGlow = new THREE.InstancedMesh(new THREE.BoxGeometry(.34, .06, .6), new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffd6a0').multiplyScalar(6), toneMapped: false }), n);
  const pc = mk(128, 128), pg = pc.getContext('2d'), gr = pg.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,214,160,.32)'); gr.addColorStop(.5, 'rgba(255,200,140,.1)'); gr.addColorStop(1, 'rgba(255,190,120,0)'); pg.fillStyle = gr; pg.fillRect(0, 0, 128, 128);
  lampPool = new THREE.InstancedMesh(new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(pc), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -16, fog: true }), n);
  lampPts.forEach(([x, z, ry], i) => {
    const hx = x + Math.sin(ry) * 1.25, hz = z + Math.cos(ry) * 1.25;
    lampGlow.setMatrixAt(i, mat4(hx, H(x, z) + 6.0, hz, ry));
    lampPool.setMatrixAt(i, mat4(hx, H(hx, hz) + .35, hz));
  });
  lampPool.renderOrder = 2; scene.add(lampGlow, lampPool);
  // headlights
  headRig.g = new THREE.Group(); scene.add(headRig.g);
  headL = new THREE.SpotLight('#fff2d8', 0, 80, .6, .55, 1.3); headL.position.set(0, .8, 2.0); headL.target.position.set(0, -1, 30);
  headRig.g.add(headL, headL.target);
  const bc = document.createElement('canvas'); bc.width = 128; bc.height = 256; const bg2 = bc.getContext('2d');
  const hgr = bg2.createRadialGradient(64, 236, 4, 64, 150, 150); hgr.addColorStop(0, 'rgba(255,240,210,1)'); hgr.addColorStop(.35, 'rgba(255,236,200,.55)'); hgr.addColorStop(1, 'rgba(255,230,190,0)');
  bg2.filter = 'blur(9px)'; bg2.fillStyle = hgr; bg2.beginPath(); bg2.moveTo(54, 250); bg2.lineTo(74, 250); bg2.lineTo(112, 14); bg2.lineTo(16, 14); bg2.closePath(); bg2.fill();
  headRig.pool = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(bc), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -16, toneMapped: false, fog: true }));
  headRig.pool.renderOrder = 3; headRig.g.add(headRig.pool);
  // rain and snow around the camera
  const N = 5000, pos = new Float32Array(N * 6);
  for (let i = 0; i < N; i++) { const x = (Math.random() - .5) * 80, y = Math.random() * 40, z = (Math.random() - .5) * 80; pos.set([x, y, z, x, y + .6, z], i * 6); }
  const pgeo = new THREE.BufferGeometry(); pgeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  precip = new THREE.LineSegments(pgeo, new THREE.LineBasicMaterial({ color: '#c3ccd4', transparent: true, opacity: .45 })); precip.frustumCulled = false; precip.visible = false; scene.add(precip);
  const sgeo = new THREE.BufferGeometry(); const sp = new Float32Array(N * 3); for (let i = 0; i < N; i++) sp.set([(Math.random() - .5) * 80, Math.random() * 40, (Math.random() - .5) * 80], i * 3);
  sgeo.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  precip.snow = new THREE.Points(sgeo, new THREE.PointsMaterial({ color: '#ffffff', size: .14, transparent: true, opacity: .9 })); precip.snow.frustumCulled = false; precip.snow.visible = false; scene.add(precip.snow);
}
let fogBase = 0.000075;
function applyEnv(full = true) {
  if (ENV.tod !== 'live') clock.t = FIXED_T[ENV.tod];
  const T0 = curTOD(), X = WX[ENV.wx], grey = X.grey, nk = T0.nk, ek = T0.ek, night = nk > .5;
  const mix = (a, b, t) => '#' + new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString();
  const overcast = mix(mix('#aab2b8', '#a8a09a', ek), '#151a22', nk);
  const fogC = mix(T0.fog, ENV.wx === 'haar' ? mix('#d3d8da', '#232a33', nk) : overcast, grey);
  FOG.set(fogC); scene.fog.color.set(fogC); renderer.setClearColor(fogC);
  scene.fog.density = fogBase * X.fogK * (1 + nk * .6);
  sun.color.set(T0.sun); sun.intensity = T0.si * X.sunK; SUNDIR.set(...T0.dir).normalize();
  hemi.color.set(mix(T0.hs, overcast, grey * .6)); hemi.groundColor.set(T0.hg); hemi.intensity = T0.hi * (1 + grey * .25);
  renderer.toneMappingExposure = T0.exp;
  if (full) {
    paintSky(mix(T0.sky[0], overcast, grey), mix(T0.sky[1], overcast, grey), mix(T0.sky[2], fogC, Math.max(grey, .3)), grey, night);
    bakeEnv(mix(mix('#4d5a3a', overcast, grey * .7), '#0b0d10', nk));
  }
  Object.assign(post.grade, T0.gr); post.grade.sat -= grey * .2; post.grade.warm *= 1 - grey;
  if (CLOUD.u) { const cu = CLOUD.u; cu.uCover.value = { clear: .42, rain: .88, haar: .92, snow: .82 }[ENV.wx]; cu.uSunCol.value.set(T0.sun).multiplyScalar(lerp(1, .12, nk)); cu.uAmb.value.set(mix(T0.sky[1], overcast, grey)).multiplyScalar(lerp(1, .5, nk)); cu.uDark.value = grey * .55; }
  if (sunSprite) { sunSprite.visible = nk < .5 && grey < .5 && SUNDIR.y > .03; sunSprite.material.color.setRGB(1, lerp(.95, .75, ek), lerp(.85, .5, ek)).multiplyScalar(lerp(22, 14, ek)); }
  UNI.uGlow.value = T0.glow * (grey > .3 && !night ? 1.3 : 1); UNI.uSnow.value = X.snow;
  if (signMat) signMat.emissiveIntensity = T0.glow * .5;
  const lampOn = Math.max(T0.lamps, grey > .6 && (ek > .3 || nk > .3) ? 1 : 0);
  if (lampGlow) { lampGlow.visible = lampOn > .05; lampPool.visible = lampOn > .05; lampPool.material.opacity = lampOn; }
  headRig.k = clamp(Math.max(nk, ek * .7, grey > .6 ? .55 : 0, grey > .3 && ENV.wx === 'haar' ? .6 : 0), 0, 1);
  const lightsOn = nk > .3 || ek > .45 || grey > .6;
  if (rail.glass) rail.glass.emissiveIntensity = lightsOn ? .45 : 0;
  XM.bright = lerp(.55, 2.8, Math.max(nk, ek * .85, grey > .6 ? .45 : 0)); if (XM.u) XM.u.uBright.value = XM.bright;
  CARMAT.lamp.emissiveIntensity = lightsOn ? lerp(3, 6, nk) : 0; CARMAT.tail.emissiveIntensity = lightsOn ? 1.6 : .15;
  if (bike.lamps) { bike.lamps[0].color.setRGB(1, .97, .9).multiplyScalar(lightsOn ? 9 : .6); bike.lamps[1].color.setRGB(1, .05, .03).multiplyScalar(lightsOn ? 7 : .5); }
  if (!full) return;
  for (const m of roadMats) { m.color.setScalar(ENV.wx === 'rain' ? .5 : 1); m.roughness = ENV.wx === 'rain' ? .22 : .92; m.envMapIntensity = ENV.wx === 'rain' ? 1.4 : .7; }
  if (precip) { precip.visible = X.rain > 0; precip.snow.visible = X.snow > 0; }
  for (const b of document.querySelectorAll('#tod .q')) b.setAttribute('aria-pressed', b.dataset.v === ENV.tod);
  for (const b of document.querySelectorAll('#wx .q')) b.setAttribute('aria-pressed', b.dataset.v === ENV.wx);
  store.set('tod2', ENV.tod); store.set('wx', ENV.wx);
  if (typeof updateTown === 'function' && binfo.length) updateTown(true);
}
const TODN = { live: 'Live clock', day: 'Afternoon', eve: 'Evening', night: 'Night' }, WXN = { clear: 'Clear skies', rain: 'Rain', haar: 'Haar rolling in', snow: 'Snow' };
function cycleEnv(k) {
  const L = k === 'tod' ? ['live', ...Object.keys(TOD)] : Object.keys(WX); ENV[k] = L[(L.indexOf(ENV[k]) + 1) % L.length]; applyEnv();
  toast(k === 'tod' ? TODN[ENV.tod] : WXN[ENV.wx]);
}
$('tod').addEventListener('click', e => { const b = e.target.closest('.q'); if (b) { ENV.tod = b.dataset.v; applyEnv(); } });
rideSetupUI(); rideRecUI();
$('season').addEventListener('click', e => { const b = e.target.closest('.q'); if (b) setXmas(b.dataset.v === 'xmas', true); });
$('wx').addEventListener('click', e => { const b = e.target.closest('.q'); if (b) { ENV.wx = b.dataset.v; applyEnv(); } });

// ---------------------------------------------------------------- the town's daily routine
function lotCat(x, z) { // what a car park bay belongs to, from the nearest building
  let best = null, bd = 90;
  for (const b of bldGrid.near(x, z, 4)) { const d = Math.hypot(clamp(x, b.x0, b.x1) - x, clamp(z, b.z0, b.z1) - z); if (d < bd) { bd = d; best = b; } }
  if (!best) return 'other';
  if (best.shop || best.kind === BK.RETAIL) return 'shops';
  if (best.kind === BK.OFFICE || best.kind === BK.IND) return 'office';
  if (best.kind === BK.SCHOOL) return 'school';
  if (best.kind === BK.HOTEL || best.kind === BK.SPORT || best.kind === BK.CHURCH) return 'leisure';
  if (best.kind === BK.HOUSE || best.kind === BK.FLATS) return 'home';
  return 'other';
}
function townLevels(h, day) {
  const wk = day < 5, sat = day === 5, sun = day === 6, bump = (c, w) => Math.exp(-(((h - c) / w) ** 2));
  const schoolRun = wk ? Math.max(bump(8.6, .45), bump(15.2, .4)) : 0;
  const nightQ = h < 6 || h >= 23 ? 1 : h < 7 ? 7 - h : h > 22 ? h - 22 : 0;
  const peds = clamp(lerp(.62 + (sat ? .2 : 0), .07, nightQ) + schoolRun * .3 - (h > 19.5 && h < 23 ? .2 : 0), .06, 1);
  const traffic = clamp(lerp(.5, .12, nightQ) + (wk ? Math.max(bump(8.2, .8), bump(17.2, .9)) * .5 : 0) + schoolRun * .15 + (sat ? .15 * bump(13, 3) : 0), .1, 1);
  const shops = h >= 7 && h < 22 ? clamp(.3 + bump(12.5, 1.5) * .2 + bump(17.8, 1.2) * .25 + (sat ? .6 * bump(13, 3) : 0) + (sun ? .25 * bump(13.5, 2.5) : 0), 0, .97) : .04;
  const office = wk && h >= 7.3 && h < 18.7 ? .05 + .85 * clamp(Math.min(h - 7.3, 18.7 - h) / .8, 0, 1) : .05;
  const school = wk && h >= 7.8 && h < 16.5 ? .8 : .02;
  const home = wk && h >= 8.6 && h < 17.4 ? .38 : sat && h > 10 && h < 16 ? .6 : .9;
  const leisure = h >= 7 && h < 21.5 ? .35 + bump(18.5, 1.5) * .35 + (wk ? 0 : .2) : .03;
  const kids = h > 7.8 && h < 20.5 ? (wk ? (h > 9 && h < 15 ? .06 : .3) + schoolRun * .7 : .5) : 0;
  return { peds, traffic, shops, office, school, home, leisure, other: .55, kids, schoolRun };
}
const town = { t: 0, lv: null };
const EVENTS = [
  [6.5, d => d < 7, 'Morning', 'Westhill is waking up'],
  [8.25, d => d < 5, 'School run', 'Traffic building round the schools'],
  [10, d => d === 5, 'Saturday shop', 'Costco car park filling up fast'],
  [15, d => d < 5, 'Home time', 'Schools are out'],
  [17, d => d < 5, 'Rush hour', 'Everyone heading home from Arnhall'],
  [22, d => d < 7, 'Shops shutting', 'Westhill settles down for the night'],
];
function updateTown(force) {
  if (!parkSlots.length && !peds.length) return;
  const lv = townLevels(clock.t, clock.day); town.lv = lv;
  for (const s of parkSlots) {
    const on = !s.ride && s.r < (lv[s.cat] ?? .55);
    if (on === s.on && !force) continue;
    s.on = on; for (const t of s.circ) t.off = !on; parkLOD.t = 0;
  }
  const adults = peds.filter(p => !p.kid), kids = peds.filter(p => p.kid);
  adults.forEach((p, k) => { p.active = k < Math.round(adults.length * lv.peds); });
  kids.forEach((p, k) => { p.active = k < Math.round(kids.length * lv.kids); });
  const nAI = Math.round(ai.length * lv.traffic);
  ai.forEach((c, k) => {
    const off = k >= nAI;
    if (off && !c.off) { c.off = true; c.m.visible = false; }
    else if (!off && c.off) { c.off = false; aiPlace(c, true); c.m.visible = true; }
  });
}
function updateClock(dt) {
  if (ENV.tod === 'live' && state.screen === 'drive') {
    const before = clock.t; clock.t += dt * clock.rate;
    if (clock.t >= 24) { clock.t -= 24; clock.day = (clock.day + 1) % 7; }
    for (const [h, ok, a, b] of EVENTS) if (before < h && clock.t >= h && ok(clock.day) && toastT <= 0) toast(a, b);
    clock.lightT -= dt; clock.fullT -= dt;
    if (clock.fullT <= 0) { clock.fullT = 50; clock.lightT = 1; applyEnv(true); }
    else if (clock.lightT <= 0) { clock.lightT = 1; applyEnv(false); }
  }
  town.t -= dt; if (town.t <= 0) { town.t = 4; updateTown(false); }
  const hh = Math.floor(clock.t), mm = Math.floor((clock.t - hh) * 60);
  const txt = `${DAYS[clock.day].slice(0, 3)} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  if (txt !== town.txt) { town.txt = txt; $('clock').textContent = txt; }
}
function updatePrecip(dt) {
  if (!precip) return;
  const cx = camera.position.x, cy = camera.position.y - 12, cz = camera.position.z;
  if (precip.visible) {
    const a = precip.geometry.attributes.position.array, vx = -(player.vx || 0) * .03, vz = -(player.vz || 0) * .03;
    for (let i = 0; i < a.length; i += 6) {
      let y = a[i + 1] - 22 * dt; if (y < 0) { y += 40; a[i] = (Math.random() - .5) * 80; a[i + 2] = (Math.random() - .5) * 80; }
      a[i + 1] = y; a[i + 3] = a[i] + vx; a[i + 4] = y + .7; a[i + 5] = a[i + 2] + vz;
    }
    precip.geometry.attributes.position.needsUpdate = true; precip.position.set(cx, cy, cz);
  }
  if (precip.snow.visible) {
    const a = precip.snow.geometry.attributes.position.array, t = performance.now() / 1000;
    for (let i = 0; i < a.length; i += 3) {
      let y = a[i + 1] - 1.6 * dt; if (y < 0) { y += 40; a[i] = (Math.random() - .5) * 80; a[i + 2] = (Math.random() - .5) * 80; }
      a[i + 1] = y; a[i] += Math.sin(t + i) * .3 * dt;
    }
    precip.snow.geometry.attributes.position.needsUpdate = true; precip.snow.position.set(cx, cy, cz);
  }
}

// ---------------------------------------------------------------- cinematic post-processing: HDR, bloom, filmic grade
const post = { on: true, rt: null, mips: [], grade: { sat: 1.1, con: 1.08, warm: .05, teal: .05, vig: .32, bloom: .55, thr: 1.0 } };
const FSV = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
function fsMat(frag, uniforms, blend) {
  return new THREE.ShaderMaterial({ vertexShader: FSV, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, toneMapped: false, blending: blend ? THREE.AdditiveBlending : THREE.NoBlending, transparent: !!blend });
}
function initPost() {
  post.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  post.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); post.quad.frustumCulled = false;
  post.scene = new THREE.Scene(); post.scene.add(post.quad);
  post.down = fsMat(`uniform sampler2D t; uniform vec2 px; uniform float thr; varying vec2 vUv;
    vec3 f(vec2 o){ vec3 c = texture2D(t, vUv + o * px).rgb; if (thr > 0.0) { float b = max(c.r, max(c.g, c.b)); c *= clamp((b - thr) / max(b, 1e-4), 0.0, 1.0); c = min(c, vec3(40.0)); } return c; }
    void main(){ vec3 c = f(vec2(0.0)) * 4.0 + f(vec2(-1.0, -1.0)) + f(vec2(1.0, -1.0)) + f(vec2(-1.0, 1.0)) + f(vec2(1.0, 1.0)); gl_FragColor = vec4(c / 8.0, 1.0); }`,
    { t: { value: null }, px: { value: new THREE.Vector2() }, thr: { value: 0 } });
  post.up = fsMat(`uniform sampler2D t; uniform vec2 px; uniform float k; varying vec2 vUv;
    void main(){ vec3 c = vec3(0.0);
      c += texture2D(t, vUv + vec2(-2.0, 0.0) * px).rgb + texture2D(t, vUv + vec2(2.0, 0.0) * px).rgb + texture2D(t, vUv + vec2(0.0, -2.0) * px).rgb + texture2D(t, vUv + vec2(0.0, 2.0) * px).rgb;
      c += 2.0 * (texture2D(t, vUv + vec2(-1.0, -1.0) * px).rgb + texture2D(t, vUv + vec2(1.0, -1.0) * px).rgb + texture2D(t, vUv + vec2(-1.0, 1.0) * px).rgb + texture2D(t, vUv + vec2(1.0, 1.0) * px).rgb);
      gl_FragColor = vec4(c / 12.0 * k, 1.0); }`, { t: { value: null }, px: { value: new THREE.Vector2() }, k: { value: 1 } }, true);
  post.final = fsMat(`uniform sampler2D tScene, tBloom; uniform float bloom, exposure, sat, con, warm, teal, vig, time, blur, ca;
    varying vec2 vUv;
    vec3 RRT(vec3 v){ vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
    vec3 aces(vec3 c){ const mat3 I = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
      const mat3 O = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
      c *= exposure / 0.6; c = I * c; c = RRT(c); c = O * c; return clamp(c, 0.0, 1.0); }
    vec3 srgb(vec3 c){ return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
    float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + time) * 43758.5453); }
    void main(){
      vec2 d = vUv - 0.5; float r = length(d);
      vec2 off = d * ca * r;
      vec3 c = vec3(texture2D(tScene, vUv + off).r, texture2D(tScene, vUv).g, texture2D(tScene, vUv - off).b);
      if (blur > 0.001) { vec3 acc = c; for (int i = 1; i < 7; i++) acc += texture2D(tScene, vUv - d * blur * r * float(i) / 6.0).rgb; c = acc / 7.0; }
      c += texture2D(tBloom, vUv).rgb * bloom;
      c = srgb(aces(c));
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, sat);
      c = (c - 0.5) * con + 0.5;
      c += vec3(warm, warm * 0.45, -warm * 0.6) * smoothstep(0.45, 1.0, l) + vec3(-teal * 0.6, teal * 0.15, teal) * (1.0 - smoothstep(0.0, 0.45, l));
      c *= 1.0 - vig * smoothstep(0.35, 0.85, r * 1.25);
      c += (hash(vUv * 1000.0) - 0.5) * 0.028;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }`, { tScene: { value: null }, tBloom: { value: null }, bloom: { value: .5 }, exposure: { value: 1 }, sat: { value: 1.1 }, con: { value: 1.08 }, warm: { value: .05 }, teal: { value: .05 }, vig: { value: .3 }, time: { value: 0 }, blur: { value: 0 }, ca: { value: .004 } });
  postReady = true; sizePost();
}
function sizePost() {
  if (!post.cam) return;
  const v = renderer.getDrawingBufferSize(new THREE.Vector2()), w = Math.max(2, v.x), h = Math.max(2, v.y);
  post.rt?.dispose(); for (const m of post.mips) m.dispose(); post.mips = [];
  post.rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: quality.high ? 4 : 2 });
  let mw = w >> 1, mh = h >> 1;
  for (let i = 0; i < (quality.high ? 6 : 5); i++) { post.mips.push(new THREE.WebGLRenderTarget(Math.max(1, mw), Math.max(1, mh), { type: THREE.HalfFloatType })); mw >>= 1; mh >>= 1; }
}
function pass(mat, target) { post.quad.material = mat; renderer.setRenderTarget(target); renderer.render(post.scene, post.cam); }
let shotReq = false;
function takeShot() {
  if (!shotReq) return; shotReq = false;
  const url = renderer.domElement.toDataURL('image/jpeg', .92); $('shotimg').src = url; $('shot').style.display = 'flex';
  $('shotsave').href = url; $('shotsave').download = `westhill-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.jpg`;
  noiseBurst(3000, 'highpass', .2, .08);
}
function renderFrame(speed, t) {
  if (!post.on || !post.cam) { renderer.setRenderTarget(null); renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.render(scene, camera); renderRig(); takeShot(); return; }
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setRenderTarget(post.rt); renderer.render(scene, camera); renderRig();
  // bloom: threshold + downsample chain, then blur back up adding each level
  let src = post.rt.texture;
  post.mips.forEach((m, i) => { const u = post.down.uniforms; u.t.value = src; u.px.value.set(1 / (i ? post.mips[i - 1].width : post.rt.width), 1 / (i ? post.mips[i - 1].height : post.rt.height)); u.thr.value = i ? 0 : post.grade.thr; pass(post.down, m); src = m.texture; });
  renderer.autoClear = false;
  for (let i = post.mips.length - 2; i >= 0; i--) { const u = post.up.uniforms, s = post.mips[i + 1]; u.t.value = s.texture; u.px.value.set(1 / s.width, 1 / s.height); u.k.value = 1; pass(post.up, post.mips[i]); }
  renderer.autoClear = true;
  const f = post.final.uniforms, G = post.grade;
  f.tScene.value = post.rt.texture; f.tBloom.value = post.mips[0].texture;
  f.bloom.value = G.bloom; f.sat.value = G.sat; f.con.value = G.con; f.warm.value = G.warm; f.teal.value = G.teal; f.vig.value = G.vig;
  f.exposure.value = G.exp || 1; f.time.value = t % 100;
  f.blur.value = quality.high ? clamp((speed - 18) / 30, 0, 1) * .05 : 0; f.ca.value = quality.high ? .006 : 0;
  pass(post.final, null); takeShot();
}
// reflections: an environment map baked from the current sky, so paint and glass pick up the weather
let pmrem, envRT;
function bakeEnv(groundCol) {
  if (!pmrem) pmrem = new THREE.PMREMGenerator(renderer);
  const es = new THREE.Scene();
  es.add(new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), new THREE.MeshBasicMaterial({ map: sky.material.map, side: THREE.BackSide })));
  const gnd = new THREE.Mesh(new THREE.CircleGeometry(100, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: groundCol }));
  gnd.position.y = -6; es.add(gnd);
  const old = envRT; envRT = pmrem.fromScene(es, 0.02, .1, 300); scene.environment = envRT.texture; old?.dispose();
}
// a hot sun disc that blooms
let sunSprite;
function buildSun() {
  const c = mk(128, 128), g = c.getContext('2d'), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(.18, 'rgba(255,255,255,1)'); gr.addColorStop(.3, 'rgba(255,240,210,.35)'); gr.addColorStop(1, 'rgba(255,230,200,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), fog: false, depthWrite: false, transparent: true }));
  sunSprite.scale.setScalar(2600); sunSprite.renderOrder = -0.5; scene.add(sunSprite);
}

// ---------------------------------------------------------------- game state
const state = { screen: 'menu', mode: 'free', color: store.get('color', '#c8102e'), target: null, route: null, routeT: 0, time: 0, score: 0, drops: 0, cond: 100, best: store.get('best', 0) };
let beacon;
function buildBeacon() {
  const g = new THREE.Group();
  const col = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, 90, 24, 1, true), new THREE.MeshBasicMaterial({ color: '#ffd23f', transparent: true, opacity: .28, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
  col.position.y = 45; g.add(col);
  const ring = new THREE.Mesh(new THREE.RingGeometry(7, 8.2, 40), new THREE.MeshBasicMaterial({ color: '#ffd23f', transparent: true, opacity: .9, side: THREE.DoubleSide, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = .4; g.add(ring);
  g.visible = false; scene.add(g); beacon = { g, col, ring };
}
function setTarget(t) {
  state.target = t; state.route = null; state.routeT = 0;
  if (!t) { beacon.g.visible = false; $('arrow').style.display = 'none'; return; }
  // snap target to the nearest drivable road so it's reachable
  const r = nearestRoad(t.x, t.z, true, 6);
  if (r) { const [, qx, qz] = segDist(t.x, t.z, r.s); t.rx = qx; t.rz = qz; } else { t.rx = t.x; t.rz = t.z; }
  beacon.g.position.set(t.rx, H(t.rx, t.rz), t.rz); beacon.g.visible = true;
  $('arrow').style.display = 'block';
}
function newDelivery() {
  const far = W.places.filter(p => { const d = Math.hypot(p.x - player.x, p.z - player.z); return d > 500 && d < 2600 && p !== state.target; });
  const p = far[(Math.random() * far.length) | 0] || W.places[0];
  setTarget({ ...p });
  const d = Math.hypot(p.x - player.x, p.z - player.z);
  state.time += Math.round(d * 1.45 / 12 + 14);
  state.cond = 100;
}
function damage(imp) {
  if (state.mode !== 'deliver' || state.screen !== 'drive') return;
  const before = state.cond; state.cond = Math.max(0, state.cond - imp * 2.2);
  if (before >= 50 && state.cond < 50) toast('Careful! Parcel damaged');
}
function arrive() {
  const t = state.target;
  if (bike.on && t.bikeSt != null) { bikeArrive(); return; }
  if (state.mode === 'deliver') {
    const pay = Math.round(100 * state.cond / 100 + Math.max(0, state.time) * 0);
    state.score += pay; state.drops++;
    chime(); toast(`Delivered! +${pay}`, `${t.n} · parcel ${Math.round(state.cond)}%`);
    newDelivery();
  } else { chime(); toast('You have arrived', t.n || 'Waypoint'); setTarget(null); }
}
function endRun() {
  state.screen = 'menu';
  const best = Math.max(state.best, state.score); const nb = state.score > state.best; state.best = best; store.set('best', best);
  openMenu(`Time's up! ${state.drops} parcel${state.drops === 1 ? '' : 's'}, ${state.score} points${nb ? ' · new best!' : ''}`);
}

// ---------------------------------------------------------------- HUD
let toastT = 0;
function toast(a, b) { const el = $('toast'); el.textContent = a; if (b) { const s = document.createElement('small'); s.textContent = b; el.append(s); } el.style.opacity = 1; toastT = 2.2; }
const mini = $('mini').getContext('2d'), speedo = $('speedo').getContext('2d');
function drawMini() {
  const g = mini, Wd = 380, R = 190, sc = 1.35 / (1 + (player.speed || 0) / 45);
  g.save(); g.clearRect(0, 0, Wd, Wd); g.beginPath(); g.arc(R, R, R, 0, 7); g.clip();
  g.fillStyle = '#6f8b4a'; g.fillRect(0, 0, Wd, Wd);
  g.translate(R, R + 40); g.rotate(-(player.h - Math.PI)); g.scale(sc, sc);
  const [px, pz] = toC(player.x, player.z); g.translate(-px, -pz);
  g.drawImage(GC, 0, 0);
  if (state.route) { g.strokeStyle = '#ffd23f'; g.lineWidth = 5 / sc; g.lineJoin = g.lineCap = 'round'; g.beginPath(); state.route.forEach(([x, z], i) => { const [a, b] = toC(x, z); i ? g.lineTo(a, b) : g.moveTo(a, b); }); g.stroke(); }
  g.fillStyle = '#e8ecef';
  for (const c of ai) { if (c.off) continue; const [a, b] = toC(c.x, c.z); g.fillRect(a - 2 / sc, b - 2 / sc, 4 / sc, 4 / sc); }
  if (rail.ok) { g.strokeStyle = '#b26bff'; g.lineWidth = 4 / sc; g.beginPath(); for (let i = 0; i < rail.px.length; i += 3) { const [a, b] = toC(rail.px[i], rail.pz[i]); i ? g.lineTo(a, b) : g.moveTo(a, b); } g.closePath(); g.stroke(); g.fillStyle = '#fff'; for (const st of rail.stations) { const [a, b] = toC(st.x, st.z); g.beginPath(); g.arc(a, b, 6 / sc, 0, 7); g.fill(); g.stroke(); } }
  if (bike.trainer && TR.pts) { g.strokeStyle = '#17a398'; g.lineWidth = 5 / sc; g.lineJoin = g.lineCap = 'round'; g.beginPath(); for (let i = 0; i < TR.pts.length; i += 4) { const [a, b] = toC(TR.pts[i][0], TR.pts[i][1]); i ? g.lineTo(a, b) : g.moveTo(a, b); } g.closePath(); g.stroke(); for (const p of TR.pacers) { const [x, z] = ridePos(p.s), [a, b] = toC(x, z); g.fillStyle = p.c; g.strokeStyle = '#111'; g.lineWidth = 1.5 / sc; g.beginPath(); g.arc(a, b, 5 / sc, 0, 7); g.fill(); g.stroke(); } }
  if (bike.on && !bike.trainer) for (const st of bike.stations) { const [a, b] = toC(st.x, st.z); g.fillStyle = BIKECOL; g.strokeStyle = '#fff'; g.lineWidth = 2 / sc; g.beginPath(); g.arc(a, b, 6 / sc, 0, 7); g.fill(); g.stroke(); }
  if (XM.on && XM.santa) { const [a, b] = toC(XM.santa.x, XM.santa.z); g.fillStyle = '#d8202a'; g.strokeStyle = '#fff'; g.lineWidth = 2 / sc; g.beginPath(); g.arc(a, b, 7 / sc, 0, 7); g.fill(); g.stroke(); }
  if (gullOn) for (const m of fam) if (m.run) { const [a, b] = toC(m.x, m.z); g.fillStyle = m.F.tag; g.strokeStyle = '#111'; g.lineWidth = 2 / sc; g.beginPath(); g.arc(a, b, 7 / sc, 0, 7); g.fill(); g.stroke(); }
  if (gullOn) { g.fillStyle = '#ffc93a'; g.strokeStyle = '#111'; g.lineWidth = 1.5 / sc; for (const f of food) if (f.on) { const [a, b] = toC(f.x, f.z); g.beginPath(); g.arc(a, b, 4 / sc, 0, 7); g.fill(); g.stroke(); } }
  g.restore();
  // target pin, clamped to edge
  if (state.target) {
    const dx = state.target.rx - player.x, dz = state.target.rz - player.z;
    const a = -(player.h - Math.PI); const cx = dx * SX * sc, cz = dz * SZ * sc;
    let rx = cx * Math.cos(a) - cz * Math.sin(a), ry = cx * Math.sin(a) + cz * Math.cos(a) + 40;
    const d = Math.hypot(rx, ry); if (d > R - 14) { rx *= (R - 14) / d; ry *= (R - 14) / d; }
    g.fillStyle = '#ffd23f'; g.strokeStyle = '#111'; g.lineWidth = 3; g.beginPath(); g.arc(R + rx, R + ry, 9, 0, 7); g.fill(); g.stroke();
  }
  // player
  g.save(); g.translate(R, R + 40); g.fillStyle = '#fff'; g.strokeStyle = '#111'; g.lineWidth = 3;
  g.beginPath(); g.moveTo(0, -13); g.lineTo(9, 10); g.lineTo(0, 5); g.lineTo(-9, 10); g.closePath(); g.stroke(); g.fill(); g.restore();
  // north marker
  const na = -(player.h - Math.PI) + Math.PI; const nx = R + Math.sin(-na) * (R - 16), ny = R + 40 * 0 - Math.cos(-na) * (R - 16);
  g.font = '700 22px "Barlow Condensed"'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = 'rgba(16,24,31,.85)'; g.beginPath(); g.arc(nx, ny, 13, 0, 7); g.fill(); g.fillStyle = '#fff'; g.fillText('N', nx, ny + 1);
}
function drawSpeedo() {
  const g = speedo, R = 170, mph = (player.speed || 0) * 2.237;
  g.clearRect(0, 0, 340, 340);
  g.fillStyle = 'rgba(16,24,31,.82)'; g.beginPath(); g.arc(R, R, 160, 0, 7); g.fill();
  const a0 = Math.PI * .75, a1 = Math.PI * 2.25, max = 90;
  g.lineWidth = 10; g.strokeStyle = 'rgba(255,255,255,.12)'; g.beginPath(); g.arc(R, R, 132, a0, a1); g.stroke();
  g.strokeStyle = '#ffd23f'; g.beginPath(); g.arc(R, R, 132, a0, a0 + (a1 - a0) * clamp(mph / max, 0, 1)); g.stroke();
  g.fillStyle = '#c9d2d8'; g.font = '600 20px "Barlow Condensed"'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let v = 0; v <= max; v += 10) { const a = a0 + (a1 - a0) * v / max; g.fillText(v, R + Math.cos(a) * 108, R + Math.sin(a) * 108); }
  const a = a0 + (a1 - a0) * clamp(mph / max, 0, 1);
  g.strokeStyle = '#e5484d'; g.lineWidth = 5; g.lineCap = 'round'; g.beginPath(); g.moveTo(R, R); g.lineTo(R + Math.cos(a) * 118, R + Math.sin(a) * 118); g.stroke();
  g.fillStyle = '#fff'; g.font = '700 64px "Barlow Condensed"'; g.fillText(Math.round(mph), R, R + 58);
  g.font = '600 20px Barlow'; g.fillStyle = '#a9b4bc'; g.fillText(player.vf < -.5 ? 'mph · R' : 'mph', R, R + 100);
}
const CLSNAME = { service: 'Service road', track: 'Farm track', unclassified: 'Country road', residential: 'Unnamed street', trunk: 'A944', primary: 'Main road', secondary: 'B road', tertiary: 'Local road' };
let lastStreet = '';
function updateHUD(dt) {
  let s, sub = 'Westhill, Aberdeenshire';
  const r = player.road;
  if (gullOn) { s = r && r.edge < 14 ? r.s.name || CLSNAME[r.s.cls] || 'Westhill' : 'Over Westhill'; sub = gull.ground ? 'Having a wee seat' : `Altitude ${Math.max(0, Math.round(gull.y - H(gull.x, gull.z)))} m`; }
  else if (!r || r.edge > 3) { s = bike.on ? 'Off the road' : 'Off road'; if (bike.on && r && r.edge < 9) s = 'Pavement'; if (bike.on && r && r.edge < 9 && r.s.name) { s = r.s.name; sub = 'On the pavement'; } }
  else { s = r.s.name || CLSNAME[r.s.cls] || 'Road'; if (r.s.cls === 'trunk') sub = 'A944 · Aberdeen to Alford'; if ((crossT -= dt) <= 0) { crossT = .5; crossName = crossStreet(player.x, player.z, r.s.name); } if (crossName && r.s.cls !== 'trunk') sub = `at ${crossName}, Westhill`; }
  const k = s + '|' + sub; if (k !== lastStreet) { lastStreet = k; const el = $('street'); el.textContent = s; const sm = document.createElement('small'); sm.textContent = sub; el.append(sm); }
  drawMini(); if (!gullOn && !bike.on) drawSpeedo(); if (bike.trainer) updateRideHUD(dt);
  if (gullOn) {
    const hb = $('hbar'); hb.style.width = gull.hunger + '%'; hb.style.background = gull.hunger < 25 ? 'var(--red)' : gull.hunger < 50 ? '#f2a03a' : '#5cc46a';
    $('gscore').textContent = `${gull.score} pts · ${gull.eaten} scoffed · ${gull.nicked} nicked`;
  }
  if (state.target) {
    const t = state.target, dx = t.rx - player.x, dz = t.rz - player.z, d = Math.hypot(dx, dz);
    const rel = Math.atan2(dx, dz) - player.h;
    $('arrow').style.transform = `rotate(${-rel}rad)`;
    if (state.mode === 'deliver') {
      $('dest').textContent = t.n; $('dist').textContent = d > 950 ? (d / 1609).toFixed(1) + ' mi' : Math.round(d / 0.9144) + ' yd';
      const tm = Math.max(0, state.time); $('time').textContent = `${Math.floor(tm / 60)}:${String(Math.floor(tm % 60)).padStart(2, '0')}`;
      $('time').classList.toggle('low', tm < 15); $('score').textContent = `${state.score} pts · ${Math.round(state.cond)}%`;
    } else if (bike.on) { $('dest').textContent = t.n; $('dist').textContent = d > 950 ? (d / 1609).toFixed(1) + ' mi' : Math.round(d / 0.9144) + ' yd'; const tm = bike.tripT; $('time').textContent = `${Math.floor(tm / 60)}:${String(Math.floor(tm % 60)).padStart(2, '0')}`; $('time').classList.remove('low'); $('score').textContent = `${bike.score} pts · ${Math.round(bike.battery)}%`; $('dist').style.whiteSpace = 'nowrap'; }
    else { $('dest').textContent = t.n || 'Waypoint'; $('dist').textContent = d > 950 ? (d / 1609).toFixed(1) + ' mi' : Math.round(d / 0.9144) + ' yd'; $('time').textContent = ''; $('score').textContent = ''; }
    $('job').firstElementChild.textContent = state.mode === 'deliver' ? 'Deliver to' : bike.on ? 'Ride to' : 'Heading to';
    $('job').style.display = 'block';
    if (d < (bike.on ? 6 : 11)) { if ((player.speed || 0) < (bike.on ? 2 : 7)) arrive(); else if (toastT <= 0) toast(bike.on ? 'Stop in the ring to dock' : 'Slow down to stop here'); }
    state.routeT -= dt;
    if (state.routeT <= 0) { state.routeT = 1.5; const a = nearestNode(player.x, player.z), b = nearestNode(t.rx, t.rz); if (a >= 0 && b >= 0) { const r2 = route(a, b); state.route = r2 ? [[player.x, player.z], ...r2, [t.rx, t.rz]] : null; } }
  } else $('job').style.display = 'none';
  if (toastT > 0) { toastT -= dt; if (toastT <= 0) $('toast').style.opacity = 0; }
}
const KEYS_RIDE = '<b>Pedal</b> your trainer, or hold <b>W</b> · <b>Q E</b> keyboard watts · <b>S</b> brake · <b>C</b> view · <b>M</b> map · <b>T</b> time · <b>Y</b> weather · <b>Esc</b> menu';
const KEYS_BIKE = '<b>W/↑</b> pedal · <b>S/↓</b> brake · <b>A D</b> steer · <b>Space</b> bell · <b>C</b> view · <b>M</b> map · <b>R</b> reset · <b>T</b> time · <b>Y</b> weather · <b>X</b> Christmas · <b>Esc</b> menu', KEYS_CAR = $('keys').innerHTML, KEYS_GULL = '<b>W/↑</b> flap · <b>S/↓</b> dive (waddle when landed) · <b>A D</b> turn · <b>Space</b> squawk · <b>E</b> poo · <b>C</b> camera · <b>M</b> map · <b>R</b> reset · <b>T</b> time · <b>Y</b> weather · <b>X</b> Christmas · <b>Esc</b> menu';
function showHUD(on) {
  for (const id of ['street', 'mini', 'speedo', 'clock']) $(id).style.display = on ? 'block' : 'none';
  if (gullOn || bike.on) $('speedo').style.display = 'none';
  $('btouch').style.display = on && bike.on && !bike.trainer && isTouch ? 'flex' : 'none';
  if (on && bike.trainer) $('clock').style.display = 'none';
  $('ghud').style.display = on && gullOn ? 'block' : 'none'; $('gtouch').style.display = on && gullOn && isTouch ? 'flex' : 'none';
  $('keys').innerHTML = gullOn ? KEYS_GULL : bike.trainer ? KEYS_RIDE : bike.on ? KEYS_BIKE : KEYS_CAR;
  $('ridehud').style.display = $('rprof').style.display = on && bike.trainer ? 'block' : 'none';
  $('keys').style.display = on && !isTouch && !bike.trainer ? 'block' : 'none'; if (!(on && bike.trainer)) $('rturn').style.display = 'none'; else renderTurns();
  $('topbtns').style.display = on ? 'flex' : 'none';
  $('touch').style.display = on && isTouch ? 'flex' : 'none';
  if (!on) { $('job').style.display = 'none'; $('arrow').style.display = 'none'; }
  else if (state.target) $('arrow').style.display = 'block';
}

// ---------------------------------------------------------------- menu + map screens
const COLOURS = [['#c8102e', 'Red'], ['#1f5fbf', 'Saltire blue'], ['#eeeeea', 'White'], ['#9aa3ab', 'Silver'], ['#f2c230', 'Yellow'], ['#1d6b46', 'Racing green'], ['#1b1d20', 'Black']];
$('colours').innerHTML = COLOURS.map(([c, n]) => `<button class="swatch" style="background:${c}" data-c="${c}" aria-label="${n}" aria-pressed="${c === state.color}"></button>`).join('');
$('colours').addEventListener('click', e => { const b = e.target.closest('.swatch'); if (!b) return; state.color = b.dataset.c; store.set('color', state.color); for (const s of $('colours').children) s.setAttribute('aria-pressed', s === b); if (player.group.parent) buildPlayer(state.color); });
document.querySelectorAll('.mode').forEach(b => b.addEventListener('click', () => { state.mode = b.dataset.mode; document.querySelectorAll('.mode').forEach(x => x.setAttribute('aria-pressed', x === b)); startLabel(); }));
function startLabel() {
  $('ridecfg').style.display = state.mode === 'ride' ? 'block' : 'none'; if (state.mode === 'ride') routeUI();
  const resumable = running && state.mode === state.runMode && (state.runMode === 'free' || state.runMode === 'bike' || state.runMode === 'ride' && TR.started || state.runMode === 'deliver' && state.time > 0 || state.runMode === 'gull' && gull.hunger > 0);
  $('start').textContent = resumable ? 'Resume' : state.mode === 'gull' ? 'Start flying' : state.mode === 'bike' ? 'Start riding' : state.mode === 'ride' ? 'Start ride' : 'Start driving';
}
function applyQuality() {
  for (const b of document.querySelectorAll('#qual .q')) b.setAttribute('aria-pressed', (b.dataset.q === 'high') === quality.high);
  renderer.setPixelRatio(Math.min(devicePixelRatio, quality.high ? 1.75 : 1.1));
  const sz = quality.high ? 4096 : 1536; sun.shadow.mapSize.set(sz, sz); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  fogBase = quality.high ? 0.000075 : 0.00011; applyEnv(); resize(); sizePost();
}
$('qual').addEventListener('click', e => { const b = e.target.closest('.q'); if (!b) return; quality.high = b.dataset.q === 'high'; store.set('quality', b.dataset.q); applyQuality(); });
applyQuality();
function bestLine() { $('best').textContent = [state.best ? `Best delivery score: ${state.best}` : '', gull.best ? `Best seagull score: ${gull.best}` : ''].filter(Boolean).join(' · '); }
bestLine();
let running = false;
$('start').addEventListener('click', () => {
  startAudio();
  const fresh = !running || state.mode !== state.runMode || state.mode === 'deliver' && state.time <= 0 || state.mode === 'gull' && gull.hunger <= 0;
  state.runMode = state.mode; running = true;
  if (rail.riding && state.mode !== 'free') { rail.riding = false; rail.getOff = false; player.group.visible = true; placeOnRoad(player.x, player.z, player.h); }
  if (state.mode === 'gull') { if (!gullOn || fresh) startGull(fresh); } else if (gullOn) stopGull();
  if (state.mode === 'ride') { if (bike.on && !bike.trainer) stopBike(); if (!bike.on || fresh || !TR.started) startRide(fresh); }
  else if (state.mode === 'bike') { if (bike.on && bike.trainer) stopBike(); if (!bike.on || fresh) startBike(fresh); } else if (bike.on) stopBike();
  if (fresh) {
    if (state.mode === 'deliver') { state.score = 0; state.drops = 0; state.time = 25; newDelivery(); }
    else if (state.mode !== 'bike') setTarget(null);
  }
  $('menu').style.display = 'none'; state.screen = 'drive'; showHUD(true); keepAwake(true); gullOn ? gullCamera(0, true) : bike.on ? bikeCamera(0, true) : updateCamera(0, true);
  if (fresh && bike.on) {} else if (fresh && gullOn) toast('You\'re a Westhill gull', 'Hunt for scran. Swoop low to grab it'); else if (fresh) toast(state.mode === 'deliver' ? 'Go! Follow the yellow route' : 'Enjoy the drive', state.mode === 'deliver' ? 'Stop at the beacon to deliver' : 'Press M for the map');
});
// keep the screen on while playing (indoor rides especially: hands on the bars, not the screen)
let wakeL = null;
async function keepAwake(on) {
  try {
    if (on) { if (!wakeL && navigator.wakeLock && document.visibilityState === 'visible') { wakeL = await navigator.wakeLock.request('screen'); wakeL.addEventListener('release', () => { wakeL = null; }); } }
    else if (wakeL) { const w = wakeL; wakeL = null; await w.release(); }
  } catch { wakeL = null; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.screen === 'drive') keepAwake(true); });
function openMenu(msg) {
  keepAwake(false);
  state.screen = 'menu'; showHUD(false); $('menu').style.display = 'grid';
  startLabel();
  $('loadtxt').textContent = msg || 'Westhill is ready.'; bestLine();
}
$('bMenu').addEventListener('click', () => openMenu()); $('bCam').addEventListener('click', () => { if (rail.riding) rail.cam++; else if (bike.on) { bike.cam = 1 - bike.cam; store.set('bikecam', bike.cam); toast(bike.cam ? 'Chase view' : 'Rider view'); } else cycleCam(); }); $('bShot').addEventListener('click', () => { shotReq = true; }); $('shotclose').addEventListener('click', () => { $('shot').style.display = 'none'; });
$('shotsave').addEventListener('click', async e => { if (!(await getDL())) return; e.preventDefault(); const b = await (await fetch($('shotimg').src)).blob(); await saveFile($('shotsave').download || 'westhill.jpg', b); });
$('shotshare').addEventListener('click', async () => { try { const b = await (await fetch($('shotimg').src)).blob(), f = new File([b], 'westhill.jpg', { type: 'image/jpeg' }); if (navigator.canShare && navigator.canShare({ files: [f] })) await navigator.share({ files: [f], title: 'Westhill' }); else $('shotsave').click(); } catch (e) {} }); $('roff').addEventListener('click', () => { rail.getOff = true; }); $('bMap').addEventListener('click', openMap);

const big = $('bigmap'), bg = big.getContext('2d');
let mapView = null;
function openMap() {
  state.screen = 'map'; showHUD(false); $('map').style.display = 'grid';
  $('maphelp').textContent = state.mode === 'deliver' ? 'Deliveries: the map is for looking only. Pick up where you left off with the button below.' : 'Tap the map to set a waypoint, or pick a place to drive to.';
  $('places').innerHTML = state.mode === 'deliver' ? '' : W.places.slice().sort((a, b) => a.n.localeCompare(b.n)).map(p => `<button data-n="${W.places.indexOf(p)}">${p.n.replace(/[&<>"']/g, '')}</button>`).join('');
  drawBig();
}
function closeMap() { $('map').style.display = 'none'; state.screen = 'drive'; showHUD(true); }
$('closeMap').addEventListener('click', closeMap);
$('places').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; const p = W.places[+b.dataset.n]; setTarget({ ...p }); closeMap(); toast('Route set', p.n); });
function drawBig() {
  const r = big.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio);
  big.width = r.width * dpr; big.height = r.height * dpr;
  const [ax, az] = toC(B.x0 - 100, B.z0 - 100), [bx, bz] = toC(B.x1 + 100, B.z1 + 100);
  const s = Math.min(big.width / (bx - ax), big.height / (bz - az));
  const ox = (big.width - (bx - ax) * s) / 2 - ax * s, oz = (big.height - (bz - az) * s) / 2 - az * s;
  mapView = { s, ox, oz, dpr };
  bg.fillStyle = '#33402b'; bg.fillRect(0, 0, big.width, big.height);
  bg.setTransform(s, 0, 0, s, ox, oz); bg.drawImage(GC, 0, 0); bg.setTransform(1, 0, 0, 1, 0, 0);
  const P2 = (x, z) => { const [a, b] = toC(x, z); return [a * s + ox, b * s + oz]; };
  if (state.route) { bg.strokeStyle = '#ffd23f'; bg.lineWidth = 4 * dpr; bg.beginPath(); state.route.forEach(([x, z], i) => { const [a, b] = P2(x, z); i ? bg.lineTo(a, b) : bg.moveTo(a, b); }); bg.stroke(); }
  if (rail.ok) { bg.strokeStyle = '#b26bff'; bg.lineWidth = 3 * dpr; bg.beginPath(); for (let i = 0; i < rail.px.length; i += 3) { const [a, b] = P2(rail.px[i], rail.pz[i]); i ? bg.lineTo(a, b) : bg.moveTo(a, b); } bg.closePath(); bg.stroke(); for (const st of rail.stations) { const [a, b] = P2(st.x, st.z); bg.fillStyle = '#fff'; bg.strokeStyle = '#b26bff'; bg.lineWidth = 3 * dpr; bg.beginPath(); bg.arc(a, b, 6 * dpr, 0, 7); bg.fill(); bg.stroke(); } }
  bg.font = `600 ${13 * dpr}px Barlow`; bg.textAlign = 'center';
  const KEY = ['Westhill Shopping Centre', 'Costco', 'Westhill Academy', 'Westhill Golf Club', 'Arnhall Business Park', 'Westdyke Leisure Centre', 'Wynford Farm Park', 'Milne Hall', 'Kingshill Business Park', 'Trinity Church', 'Elrick School', 'Westhill Industrial Estate'];
  const ordered = W.places.slice().sort((p, q) => ((KEY.indexOf(p.n) + 1) || 99) - ((KEY.indexOf(q.n) + 1) || 99)), taken = [];
  for (const p of W.places) { const [a, b] = P2(p.x, p.z); bg.fillStyle = '#ffd23f'; bg.strokeStyle = '#111'; bg.lineWidth = 1.5 * dpr; bg.beginPath(); bg.arc(a, b, 4.5 * dpr, 0, 7); bg.fill(); bg.stroke(); }
  for (const p of ordered) {
    const [a, b] = P2(p.x, p.z), w = bg.measureText(p.n).width + 6 * dpr, h = 16 * dpr, box = [a - w / 2, b - 8 * dpr - h, w, h];
    if (taken.some(t => box[0] < t[0] + t[2] && t[0] < box[0] + box[2] && box[1] < t[1] + t[3] && t[1] < box[1] + box[3])) continue;
    taken.push(box);
    bg.lineWidth = 3 * dpr; bg.strokeStyle = 'rgba(10,14,18,.85)'; bg.strokeText(p.n, a, b - 10 * dpr); bg.fillStyle = '#fff'; bg.fillText(p.n, a, b - 10 * dpr);
  }
  if (state.target) { const [a, b] = P2(state.target.rx, state.target.rz); bg.fillStyle = '#ffd23f'; bg.strokeStyle = '#111'; bg.lineWidth = 3 * dpr; bg.beginPath(); bg.arc(a, b, 9 * dpr, 0, 7); bg.fill(); bg.stroke(); }
  const [a, b] = P2(player.x, player.z);
  bg.save(); bg.translate(a, b); bg.rotate(-(player.h - Math.PI)); bg.scale(dpr, dpr); bg.fillStyle = '#fff'; bg.strokeStyle = '#e5484d'; bg.lineWidth = 3;
  bg.beginPath(); bg.moveTo(0, -12); bg.lineTo(8, 9); bg.lineTo(0, 4); bg.lineTo(-8, 9); bg.closePath(); bg.stroke(); bg.fill(); bg.restore();
}
big.addEventListener('pointerdown', e => {
  if (state.mode === 'deliver' || !mapView) return;
  const r = big.getBoundingClientRect(), { s, ox, oz, dpr } = mapView;
  const cx = ((e.clientX - r.left) * dpr - ox) / s, cz = ((e.clientY - r.top) * dpr - oz) / s;
  const x = cx / SX + TX0, z = cz / SZ + TZ0;
  const near = nearestRoad(x, z, true, 3);
  setTarget({ x, z, n: near && near.s.name ? near.s.name : 'Waypoint' }); state.routeT = 0; updateHUD(0); drawBig();
});
addEventListener('resize', () => { if (state.screen === 'map') drawBig(); });

// ---------------------------------------------------------------- main loop
let last = performance.now(), orbit = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  if (!W || !HM || !player.body) { renderFrame(0, now / 1000); return; }
  if (state.screen === 'drive') {
    if (gullOn) gullStep(dt); else if (rail.riding) { P.acc = 0; } else if (bike.on) { P.acc += dt; while (P.acc >= P.dt) { bike.trainer ? ridePhysics(P.dt) : bikePhysics(P.dt); P.acc -= P.dt; } } else { P.acc += dt; while (P.acc >= P.dt) { physics(P.dt); P.acc -= P.dt; } }
    if (state.mode === 'deliver') { state.time -= dt; if (state.time <= 0) { state.time = 0; endRun(); } }
  }
  updateAI(dt); updateRail(dt); updateXmas(dt, now / 1000); if (bike.on) { poseBike(dt); if (bike.trainer) poseRiders(dt); }
  // car pose
  const fx = Math.sin(player.h), fz = Math.cos(player.h), lx = Math.cos(player.h), lz = -Math.sin(player.h);
  const hf = H(player.x + fx * 1.3, player.z + fz * 1.3), hb = H(player.x - fx * 1.3, player.z - fz * 1.3);
  const hl = H(player.x + lx * .8, player.z + lz * .8), hr = H(player.x - lx * .8, player.z - lz * .8);
  player.y = Math.max((hf + hb) / 2, (hl + hr) / 2) + .14;
  player.pitch = lerp(player.pitch, Math.atan2(hb - hf, 2.6) - (player.thr ? .012 : 0) + (player.brk ? .02 : 0), Math.min(1, dt * 10));
  player.roll = lerp(player.roll, Math.atan2(hl - hr, 1.6) + clamp(player.steer * (player.vf || 0) * .004, -.05, .05), Math.min(1, dt * 10));
  player.group.position.set(player.x, player.y, player.z); player.group.rotation.set(player.pitch, player.h, player.roll, 'YXZ');
  player.wheelRot += (player.vf || 0) * dt / .34;
  for (const w of player.wheels) { w.w.rotation.x = player.wheelRot; w.pivot.rotation.y = w.front ? player.steer : 0; }
  player.tailMat.emissiveIntensity = (player.brk || held('hb') ? 4 : 0) + CARMAT.tail.emissiveIntensity;
  updateHeadlights();
  if (state.screen === 'menu' || state.screen === 'map') {
    if (state.screen === 'menu' && !running) {
      orbit += dt * .05; const r = 260;
      camera.position.set(player.x + Math.sin(orbit) * r, player.y + 120, player.z + Math.cos(orbit) * r); camera.lookAt(player.x, player.y, player.z);
      camPos.copy(camera.position);
    }
  } else { if (window.__camFix) { camera.position.set(...__camFix[0]); camera.lookAt(...__camFix[1]); } else if (gullOn) gullCamera(dt); else if (rail.riding) railCamera(dt); else if (bike.on) bikeCamera(dt); else updateCamera(dt); updateHUD(dt); }
  updateAudio(player.speed || 0, state.screen === 'drive' ? player.thr || 0 : 0, player.slip || 0, !player.onRoad);
  // sun + shadows follow the car
  sun.position.set(player.x + SUNDIR.x * 400, player.y + SUNDIR.y * 400, player.z + SUNDIR.z * 400); sun.target.position.set(player.x, player.y, player.z);
  sky.position.copy(camera.position); if (CLOUD.mesh) { CLOUD.mesh.position.copy(camera.position); CLOUD.u.uTime.value = now / 1000; } updateTreeLOD(dt); updateParkLOD(dt);
  updateClock(dt); updatePeople(dt); updateFamily(dt); updatePrecip(dt); updateFood(now / 1000);
  if (beacon.g.visible) { const t = now / 1000; beacon.col.material.opacity = .2 + Math.sin(t * 3) * .08; beacon.ring.scale.setScalar(1 + Math.sin(t * 4) * .06); }
  for (const l of farLabels) { const d = l.position.distanceTo(camera.position); l.visible = d > 1200 && d < 32000; const k = d * .05; l.scale.set(k, k * 112 / 512, 1); }
  for (const l of labels) { const d = l.position.distanceTo(camera.position); l.visible = d < 520 && d > (camMode === 3 ? 90 : 30); l.material.opacity = clamp((520 - d) / 150, 0, 1); }
  if (sunSprite) sunSprite.position.copy(camera.position).addScaledVector(SUNDIR, 30000);
  renderFrame(player.speed || 0, now / 1000);
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    W = await loadWorld();
    // Aberdeen FC's training ground: the map has its pitches but no name
    if (!W.places.some(p => /Cormack/.test(p.n))) W.places.push({ n: 'Cormack Park', x: 1800, z: 330 });
    const h = W.hm; HX0 = h.x0; HZ0 = h.z0; HS = h.step; HNX = h.nx; HNZ = h.nz;
    TX0 = HX0; TZ0 = HZ0; TX1 = HX0 + HS * (HNX - 1); TZ1 = HZ0 + HS * (HNZ - 1);
    const bin = atob(h.data), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const i16 = new Int16Array(u8.buffer); HM = new Float32Array(i16.length); for (let i = 0; i < i16.length; i++) HM[i] = i16[i] / 10;
    indexRoads(); prepBuildings(); genBays();
    progress(.64, 'Painting fields and gardens…'); await tick();
    buildGroundCanvas();
    progress(.70, 'Shaping the hills…'); await tick(); buildTerrain();
    progress(.75, 'Laying tarmac and pavements…'); await tick(); buildRoads(); buildGraph();
    progress(.82, `Building ${W.bld.length.toLocaleString()} houses…`); await tick(); buildBuildings();
    progress(.9, 'Building dykes, hedges and bus stops…'); await tick(); buildProps();
    progress(.94, 'Planting trees…'); await tick(); buildTrees(); window.__lm = buildLandmarks(); buildLabels(); buildRail(); setXmas(XM.on); buildBeacon();
    progress(.97, 'Fuelling up…'); await tick(); buildPlayer(state.color);
    const sc = W.places.find(p => p.n === 'Westhill Shopping Centre') || W.places[0];
    let spawn = segs.filter(s => s.name === 'Westhill Drive').sort((a, b) => Math.hypot(a.x1 - sc.x, a.z1 - sc.z) - Math.hypot(b.x1 - sc.x, b.z1 - sc.z))[0];
    if (spawn) placeOnRoad(spawn.x1, spawn.z1); else placeOnRoad(sc.x, sc.z);
    buildAI(isTouch ? 24 : 40);
    buildPeople(isTouch ? 36 : 70); buildGull(); buildClouds(); buildNight(); initPost(); buildSun(); applyEnv();
    if (/debug/.test(location.search)) window.__sk = prepBuildings.skipped; window.__whd = { TR, ridePhysics, pickRoute, RIDE_ROUTES, bldGrid, inPoly, parked, player, treeGrid, nearestRoad, bikeSpeed, makeTCX, store, junctionOpts, edges, nodes, eEnd, eStart, tp: (x, z, h) => { Object.assign(player, { x, z, h, vx: 0, vz: 0 }); updateCamera(.016, true); }, respawn: () => { pedFirst = true; for (const p of peds) p.run = null; }, ai, peds, walkRuns, ENV, applyEnv, player, state, binfo, W, camera, scene, renderer, setCam: m => { camMode = m; }, gull, food, fam, rail, XM, setXmas, H, bike, bikePhysics, bikeCamera, railStep: (n, dt = .05) => { for (let i = 0; i < n; i++) updateRail(dt); return [rail.mode, rail.s.toFixed(0), rail.v.toFixed(1), rail.next, rail.wait, rail.riding].join(' '); }, railCamera, clock, updateTown: f => updateTown(f), parkSlots, lm: () => window.__lm, gstep: (n, dt = .05) => { for (let i = 0; i < n; i++) gullStep(dt); gullCamera(.016, true); return [gull.x, gull.y, gull.z, gull.sp, gull.ground, gull.score, gull.hunger].map(v => typeof v === 'number' ? +v.toFixed(1) : v).join(' '); }, keys, place: (x, z) => { placeOnRoad(x, z); updateCamera(.016, true); } };
    const hot = window.claude?.hot;
    const restore = d => { if (d && d.x != null) { Object.assign(player, { x: d.x, z: d.z, h: d.h }); } };
    hot?.snapshot?.(() => ({ x: player.x, z: player.z, h: player.h }));
    if (hot?.ready) hot.ready(restore); else restore(hot?.data);
    progress(1, 'Westhill is ready.'); $('start').disabled = false; $('start').textContent = 'Start driving';
  } catch (err) {
    console.error(err); $('loadtxt').textContent = 'Sorry, the map failed to load: ' + err.message;
  }
}
boot();
