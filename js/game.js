import * as THREE from '../vendor/three.module.js';

/* =========================================================
   ЛУННАЯ УБОРКА — прототип
   Three.js / WebGL, от первого лица
   ========================================================= */

/* ---------------- утилиты ---------------- */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;

function mulberry32(seed) {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAVE_KEY = 'moon-cleanup-save-v1';
const WORLD_SIZE = 220;

/* ---------------- конфиг ---------------- */
const UPGRADES = [
  {
    id: 'brush',
    name: 'Щётка-пылесос',
    desc: 'Скорость уборки лунной пыли',
    values: [7, 11, 17, 25],
    costs: [0, 60, 180, 400],
    format: (v) => `${v} ед/с`,
  },
  {
    id: 'bag',
    name: 'Рюкзак',
    desc: 'Сколько мусора уносится за один рейс',
    values: [60, 100, 150, 210],
    costs: [0, 60, 170, 380],
    format: (v) => `${v} ед`,
  },
  {
    id: 'boots',
    name: 'Лунные ботинки',
    desc: 'Скорость передвижения',
    values: [5.4, 6.4, 7.6],
    costs: [0, 100, 260],
    format: (v) => `${v.toFixed(1)} м/с`,
  },
  {
    id: 'vacuum',
    name: 'Радиус захвата',
    desc: 'Дальность всасывания пыли и обломков',
    values: [3.6, 4.6, 5.8],
    costs: [0, 130, 320],
    format: (v) => `${v.toFixed(1)} м`,
  },
];

const PRICE = { dust: 3, garbage: 10 };
const ZONE_BONUS = 750;
const DEPOT_POS = { x: 0, z: 0 };
const DEPOT_RADIUS = 5.0;

const upg = (id) => UPGRADES.find((u) => u.id === id);
const upgValue = (id) => upg(id).values[state.upgrades[id]];
const upgLevel = (id) => state.upgrades[id];

/* ---------------- состояние ---------------- */
const state = {
  money: 0,
  bagDust: 0,
  bagGarbage: 0,
  upgrades: { brush: 0, bag: 0, boots: 0, vacuum: 0 },
  finished: false,
};

const bagTotal = () => state.bagDust + state.bagGarbage;
const capacity = () => upgValue('bag');

/* ---------------- DOM ---------------- */
const canvas = document.getElementById('scene');
const hud = document.getElementById('hud');
const startScreen = document.getElementById('start');
const pauseScreen = document.getElementById('pause');
const shopScreen = document.getElementById('shop');
const shopList = document.getElementById('shop-list');
const shopMoney = document.getElementById('shop-money');
const winScreen = document.getElementById('win');
const winText = document.getElementById('win-text');
const promptEl = document.getElementById('prompt');
const crosshair = document.getElementById('crosshair');
const bannerEl = document.getElementById('banner');
const moneyEl = document.getElementById('money');
const progressEl = document.getElementById('progress');
const progressFill = document.getElementById('progress-fill');
const bagFill = document.getElementById('bag-fill');
const bagText = document.getElementById('bag-text');

/* ---------------- рендерер ---------------- */
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (err) {
  document.getElementById('unsupported').classList.remove('hidden');
  startScreen.classList.add('hidden');
  throw err;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.02;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x03040b);
scene.fog = new THREE.Fog(0x03040b, 90, 210);

const camera = new THREE.PerspectiveCamera(72, window.innerWidth / window.innerHeight, 0.05, 1200);
camera.rotation.order = 'YXZ';
scene.add(camera);

/* ---------------- свет ---------------- */
const sun = new THREE.DirectionalLight(0xfff2dd, 2.4);
sun.position.set(70, 95, 45);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 260;
sun.shadow.camera.left = -85;
sun.shadow.camera.right = 85;
sun.shadow.camera.top = 85;
sun.shadow.camera.bottom = -85;
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.03;
scene.add(sun);
scene.add(new THREE.HemisphereLight(0x93a9c9, 0x14161d, 0.75));
scene.add(new THREE.AmbientLight(0xffffff, 0.14));

/* ---------------- небо, звёзды, Земля ---------------- */
function buildSky() {
  const starCount = 2200;
  const positions = new Float32Array(starCount * 3);
  const rand = mulberry32(777);
  for (let i = 0; i < starCount; i++) {
    const theta = rand() * Math.PI * 2;
    const phi = Math.acos(2 * rand() - 1);
    const r = 420 + rand() * 180;
    positions[i * 3] = Math.sin(phi) * Math.cos(theta) * r;
    positions[i * 3 + 1] = Math.abs(Math.cos(phi)) * r * 0.9;
    positions[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * r;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({
    color: 0xffffff,
    size: 1.5,
    sizeAttenuation: false,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    fog: false,
  });
  scene.add(new THREE.Points(geo, mat));

  const earth = new THREE.Mesh(
    new THREE.SphereGeometry(17, 32, 32),
    new THREE.MeshBasicMaterial({ color: 0x2f74d0, fog: false })
  );
  earth.position.set(-150, 95, -210);
  scene.add(earth);

  const atmo = new THREE.Mesh(
    new THREE.SphereGeometry(18.4, 32, 32),
    new THREE.MeshBasicMaterial({ color: 0x66a6ff, transparent: true, opacity: 0.18, depthWrite: false, fog: false })
  );
  atmo.position.copy(earth.position);
  scene.add(atmo);
}

/* ---------------- рельеф ---------------- */
const CRATERS = [];
{
  const rand = mulberry32(4242);
  let guard = 0;
  while (CRATERS.length < 11 && guard++ < 400) {
    const angle = rand() * Math.PI * 2;
    const dist = 26 + rand() * 70;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const r = 7 + rand() * 10;
    // не пересекаемся с уже существующими кратерами и с базой
    if (Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z) < r + 14) continue;
    if (CRATERS.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + r + 3)) continue;
    CRATERS.push({ x, z, r, depth: 1.4 + rand() * 2.1 });
  }
}

function heightAt(x, z) {
  let h =
    Math.sin(x * 0.045) * 1.45 +
    Math.cos(z * 0.05) * 1.25 +
    Math.sin((x + z) * 0.028) * 1.9 +
    Math.sin(x * 0.12) * Math.cos(z * 0.1) * 0.35;

  for (const c of CRATERS) {
    const d = Math.hypot(x - c.x, z - c.z);
    if (d < c.r) {
      const t = 1 - d / c.r;
      h -= c.depth * Math.sin(t * Math.PI * 0.5);
      const rim = Math.exp(-Math.pow((d - c.r * 0.96) / (c.r * 0.14), 2));
      h += rim * c.depth * 0.32;
    }
  }

  // ровная площадка вокруг пункта приёма
  const dDepot = Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z);
  const flat = clamp((dDepot - 9) / 18, 0, 1);
  return h * flat;
}

function buildTerrain() {
  const segments = 110;
  const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segments, segments);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const rand = mulberry32(99);
  const base = new THREE.Color(0x9a958c);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = heightAt(x, z);
    pos.setY(i, y);

    const shade = 0.86 + rand() * 0.2 + clamp(y * 0.02, -0.05, 0.06);
    colors[i * 3] = base.r * shade;
    colors[i * 3 + 1] = base.g * shade;
    colors[i * 3 + 2] = base.b * shade;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.97,
    metalness: 0.02,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // мелкие камешки для детализации
  const rockGeo = new THREE.DodecahedronGeometry(0.32, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x84807a, roughness: 0.95, flatShading: true });
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, 260);
  const dummy = new THREE.Object3D();
  const rr = mulberry32(555);
  for (let i = 0; i < 260; i++) {
    const a = rr() * Math.PI * 2;
    const d = 6 + rr() * 96;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    const s = 0.5 + rr() * 2.2;
    dummy.position.set(x, heightAt(x, z) + 0.05, z);
    dummy.rotation.set(rr() * 3, rr() * 3, rr() * 3);
    dummy.scale.setScalar(s);
    dummy.updateMatrix();
    rocks.setMatrixAt(i, dummy.matrix);
  }
  rocks.castShadow = true;
  rocks.receiveShadow = true;
  scene.add(rocks);
}

/* ---------------- пыль ---------------- */
function makeDustGeometry(radius, rand) {
  const steps = 5;
  const segments = 26;
  const positions = [0, 0, 0];
  const irregular = [];
  for (let s = 0; s < segments; s++) irregular.push(0.78 + rand() * 0.42);

  for (let ring = 1; ring <= steps; ring++) {
    const rr = (radius * ring) / steps;
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * Math.PI * 2;
      const wobble = ring === steps ? irregular[s] : 1;
      positions.push(Math.cos(a) * rr * wobble, 0, Math.sin(a) * rr * wobble);
    }
  }

  const indices = [];
  for (let s = 0; s < segments; s++) {
    indices.push(0, 1 + s, 1 + ((s + 1) % segments));
  }
  for (let ring = 1; ring < steps; ring++) {
    const a0 = 1 + (ring - 1) * segments;
    const b0 = 1 + ring * segments;
    for (let s = 0; s < segments; s++) {
      const s1 = (s + 1) % segments;
      indices.push(a0 + s, b0 + s, b0 + s1);
      indices.push(a0 + s, b0 + s1, a0 + s1);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

const dustPatches = [];

function buildDust() {
  const rand = mulberry32(20260101);
  const count = 26;
  for (let i = 0; i < count; i++) {
    const angle = rand() * Math.PI * 2;
    const dist = 9 + Math.sqrt(rand()) * 84;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const radius = 1.9 + rand() * 1.9;
    const amount = 6 + Math.round(rand() * 8);

    const geo = makeDustGeometry(radius, rand);
    const p = geo.attributes.position;
    const baseY = heightAt(x, z);
    for (let v = 0; v < p.count; v++) {
      p.setY(v, heightAt(x + p.getX(v), z + p.getZ(v)) - baseY + 0.075);
    }
    geo.computeVertexNormals();

    const shade = rand();
    const mat = new THREE.MeshStandardMaterial({
      color: shade > 0.5 ? 0x4c463d : 0x585045,
      roughness: 1,
      metalness: 0,
      transparent: true,
      opacity: 0.96,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, baseY, z);
    mesh.receiveShadow = false;
    mesh.renderOrder = 1;
    scene.add(mesh);

    dustPatches.push({
      id: i,
      group: mesh,
      material: mat,
      amount,
      max: amount,
      radius,
      alive: true,
      x,
      z,
    });
  }
}

/* ---------------- мусор ---------------- */
const garbageItems = [];
const GARBAGE_TYPES = [
  { type: 'rock', value: 6 },
  { type: 'barrel', value: 9 },
  { type: 'panel', value: 12 },
  { type: 'canister', value: 8 },
];

function makeGarbageMesh(type, rand) {
  const group = new THREE.Group();

  if (type === 'rock') {
    const m = new THREE.Mesh(
      new THREE.DodecahedronGeometry(0.52 + rand() * 0.18, 0),
      new THREE.MeshStandardMaterial({ color: 0x5f5d58, roughness: 0.92, flatShading: true })
    );
    m.castShadow = true;
    group.add(m);
  } else if (type === 'barrel') {
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(0.34, 0.34, 0.95, 14),
      new THREE.MeshStandardMaterial({ color: 0xb0472f, roughness: 0.55, metalness: 0.35 })
    );
    body.castShadow = true;
    group.add(body);
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.35, 0.035, 6, 18),
      new THREE.MeshStandardMaterial({ color: 0xe8e2d5, roughness: 0.4, metalness: 0.6 })
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.22;
    group.add(ring);
  } else if (type === 'panel') {
    const panel = new THREE.Mesh(
      new THREE.BoxGeometry(1.05, 0.07, 0.66),
      new THREE.MeshStandardMaterial({ color: 0x2b3d84, roughness: 0.35, metalness: 0.55 })
    );
    panel.castShadow = true;
    group.add(panel);
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(1.12, 0.05, 0.73),
      new THREE.MeshStandardMaterial({ color: 0xb9c2cc, roughness: 0.4, metalness: 0.8 })
    );
    frame.position.y = -0.02;
    group.add(frame);
  } else {
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(0.26, 0.26, 0.78, 12),
      new THREE.MeshStandardMaterial({ color: 0x2f7f63, roughness: 0.5, metalness: 0.3 })
    );
    body.castShadow = true;
    group.add(body);
    const cap = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.28, 0.09, 12),
      new THREE.MeshStandardMaterial({ color: 0xd8d2c4, roughness: 0.4, metalness: 0.7 })
    );
    cap.position.y = 0.44;
    group.add(cap);
  }

  return group;
}

function buildGarbage() {
  const rand = mulberry32(31337);
  const count = 20;
  for (let i = 0; i < count; i++) {
    const spec = GARBAGE_TYPES[i % GARBAGE_TYPES.length];
    const angle = rand() * Math.PI * 2;
    const dist = 10 + Math.sqrt(rand()) * 86;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;

    const mesh = makeGarbageMesh(spec.type, rand);
    const y = heightAt(x, z) + 0.5;
    mesh.position.set(x, y, z);
    mesh.rotation.y = rand() * Math.PI * 2;
    scene.add(mesh);

    garbageItems.push({
      id: i,
      mesh,
      value: spec.value,
      type: spec.type,
      alive: true,
      progress: 0,
      lift: 0,
      baseY: y,
    });
  }
}

/* ---------------- база ---------------- */
let depotGroup;
let hologram;

function buildDepot() {
  depotGroup = new THREE.Group();
  depotGroup.position.set(DEPOT_POS.x, heightAt(DEPOT_POS.x, DEPOT_POS.z), DEPOT_POS.z);

  const pad = new THREE.Mesh(
    new THREE.CylinderGeometry(3.6, 3.75, 0.32, 40),
    new THREE.MeshStandardMaterial({ color: 0x2b303c, roughness: 0.8, metalness: 0.4 })
  );
  pad.position.y = 0.16;
  pad.receiveShadow = true;
  pad.castShadow = true;
  depotGroup.add(pad);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(3.35, 0.075, 8, 64),
    new THREE.MeshStandardMaterial({ color: 0x0a2a30, emissive: 0x4fe3f5, emissiveIntensity: 2.2, roughness: 0.4 })
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.34;
  depotGroup.add(ring);

  const container = new THREE.Mesh(
    new THREE.BoxGeometry(2.0, 1.7, 2.0),
    new THREE.MeshStandardMaterial({ color: 0x39414f, roughness: 0.6, metalness: 0.5 })
  );
  container.position.y = 1.18;
  container.castShadow = true;
  container.receiveShadow = true;
  depotGroup.add(container);

  const lid = new THREE.Mesh(
    new THREE.BoxGeometry(2.2, 0.16, 2.2),
    new THREE.MeshStandardMaterial({ color: 0x4b5566, roughness: 0.5, metalness: 0.6 })
  );
  lid.position.y = 2.1;
  lid.castShadow = true;
  depotGroup.add(lid);

  const stripe = new THREE.Mesh(
    new THREE.BoxGeometry(2.04, 0.1, 2.04),
    new THREE.MeshStandardMaterial({ color: 0x123b42, emissive: 0x4fe3f5, emissiveIntensity: 1.6 })
  );
  stripe.position.y = 1.7;
  depotGroup.add(stripe);

  hologram = new THREE.Mesh(
    new THREE.ConeGeometry(0.42, 0.75, 4),
    new THREE.MeshStandardMaterial({ color: 0x0d3940, emissive: 0x7ff0ff, emissiveIntensity: 2.6 })
  );
  hologram.position.y = 3.5;
  hologram.rotation.y = Math.PI / 4;
  depotGroup.add(hologram);

  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(1.1, 1.5, 18, 20, 1, true),
    new THREE.MeshBasicMaterial({
      color: 0x4fe3f5,
      transparent: true,
      opacity: 0.06,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
  );
  beam.position.y = 9.5;
  depotGroup.add(beam);

  const lamp = new THREE.PointLight(0x7ff0ff, 14, 22, 2);
  lamp.position.y = 2.8;
  depotGroup.add(lamp);

  scene.add(depotGroup);
}

/* ---------------- инструмент в руках ---------------- */
let toolGroup;
let toolKick = 0;

function buildTool() {
  toolGroup = new THREE.Group();
  toolGroup.position.set(0.36, -0.32, -0.58);

  const metal = new THREE.MeshStandardMaterial({ color: 0xd8dee3, roughness: 0.35, metalness: 0.75 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x2a3040, roughness: 0.6, metalness: 0.4 });
  const glow = new THREE.MeshStandardMaterial({
    color: 0x0d3940,
    emissive: 0x4fe3f5,
    emissiveIntensity: 2.4,
    roughness: 0.4,
  });

  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.095, 0.44, 14), metal);
  body.rotation.x = Math.PI / 2;
  toolGroup.add(body);

  const nozzle = new THREE.Mesh(new THREE.ConeGeometry(0.15, 0.26, 16, 1, true), metal);
  nozzle.rotation.x = -Math.PI / 2;
  nozzle.position.z = -0.32;
  toolGroup.add(nozzle);

  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.155, 0.018, 8, 20), glow);
  ring.position.z = -0.2;
  toolGroup.add(ring);

  const handle = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.2, 0.1), dark);
  handle.position.set(0, -0.16, 0.08);
  handle.rotation.x = 0.22;
  toolGroup.add(handle);

  const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 0.3, 12), dark);
  tank.position.set(0, 0.09, 0.12);
  tank.rotation.x = Math.PI / 2;
  toolGroup.add(tank);

  const lamp = new THREE.PointLight(0xbfe9ff, 2.6, 22, 2);
  lamp.position.set(0, 0, -0.4);
  toolGroup.add(lamp);

  camera.add(toolGroup);
}

/* ---------------- частицы ---------------- */
const PARTICLE_COUNT = 320;
let particleGeo;
let particles = [];

function buildParticles() {
  const positions = new Float32Array(PARTICLE_COUNT * 3);
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    positions[i * 3 + 1] = -1000;
    particles.push({ alive: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), life: 0, max: 1 });
  }
  particleGeo = new THREE.BufferGeometry();
  particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

  const mat = new THREE.PointsMaterial({
    color: 0xd9cdb5,
    size: 0.13,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(particleGeo, mat);
  points.frustumCulled = false;
  scene.add(points);
}

function emitParticle(origin) {
  const p = particles.find((x) => !x.alive);
  if (!p) return;
  p.alive = true;
  p.life = 0;
  p.max = 0.5 + Math.random() * 0.5;
  p.pos.copy(origin).add(
    new THREE.Vector3((Math.random() - 0.5) * 0.7, Math.random() * 0.4, (Math.random() - 0.5) * 0.7)
  );
  p.vel.set((Math.random() - 0.5) * 0.9, 0.9 + Math.random() * 1.3, (Math.random() - 0.5) * 0.9);
}

function updateParticles(dt) {
  const arr = particleGeo.attributes.position.array;
  const target = new THREE.Vector3();
  for (let i = 0; i < particles.length; i++) {
    const p = particles[i];
    if (!p.alive) {
      arr[i * 3 + 1] = -1000;
      continue;
    }
    p.life += dt;
    if (p.life >= p.max) {
      p.alive = false;
      arr[i * 3 + 1] = -1000;
      continue;
    }
    // частицы слегка тянутся к камере — эффект всасывания
    target.copy(camera.position).sub(p.pos).normalize().multiplyScalar(dt * 2.4);
    p.vel.add(target);
    p.vel.y -= dt * 0.6;
    p.pos.addScaledVector(p.vel, dt);
    arr[i * 3] = p.pos.x;
    arr[i * 3 + 1] = p.pos.y;
    arr[i * 3 + 2] = p.pos.z;
  }
  particleGeo.attributes.position.needsUpdate = true;
}

/* ---------------- звук ---------------- */
let actx = null;
let lastSuckSound = 0;

function ensureAudio() {
  if (!actx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    actx = new Ctx();
  }
  if (actx.state === 'suspended') actx.resume();
}

function tone(freq, dur, type = 'sine', gain = 0.07, delay = 0) {
  if (!actx) return;
  const t0 = actx.currentTime + delay;
  const osc = actx.createOscillator();
  const g = actx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(actx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

function sfxSuck() {
  if (!actx) return;
  const now = actx.currentTime;
  if (now - lastSuckSound < 0.085) return;
  lastSuckSound = now;
  const bufferSize = Math.floor(actx.sampleRate * 0.09);
  const buffer = actx.createBuffer(1, bufferSize, actx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / bufferSize);
  const src = actx.createBufferSource();
  src.buffer = buffer;
  const filter = actx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 1200;
  const g = actx.createGain();
  g.gain.value = 0.045;
  src.connect(filter).connect(g).connect(actx.destination);
  src.start();
}

function sfxSell() {
  tone(520, 0.16, 'triangle', 0.07);
  tone(700, 0.16, 'triangle', 0.07, 0.09);
  tone(940, 0.26, 'triangle', 0.07, 0.18);
}

function sfxBuy() {
  tone(880, 0.12, 'square', 0.045);
  tone(1240, 0.2, 'square', 0.04, 0.08);
}

let lastDenySound = 0;

function sfxDeny() {
  const now = actx ? actx.currentTime : 0;
  if (now - lastDenySound < 0.45) return;
  lastDenySound = now;
  tone(160, 0.18, 'sawtooth', 0.04);
}

/* ---------------- игрок ---------------- */
const player = {
  pos: new THREE.Vector3(6, 0, 16),
  vel: new THREE.Vector3(),
  yaw: 0.357,
  pitch: -0.08,
  onGround: true,
  eyeHeight: 1.72,
};
player.pos.y = heightAt(player.pos.x, player.pos.z);

const keys = new Set();
let mouseDown = false;
let running = false;
let shopOpen = false;
let pointerLocked = false;
let lockBlocked = false;   // браузер не даёт захватить мышь (например, в iframe)
let dragging = false;      // осмотр мышью «зажми и веди»
let bobTime = 0;

// Управление активно, если есть захват мыши ИЛИ работает резервный режим
function inputActive() {
  return running && !shopOpen && (pointerLocked || lockBlocked);
}

function requestLock() {
  if (lockBlocked) return;
  try {
    canvas.requestPointerLock();
  } catch (_) {
    lockBlocked = true;
    return;
  }
  clearTimeout(requestLock._t);
  requestLock._t = setTimeout(() => {
    if (document.pointerLockElement !== canvas) {
      lockBlocked = true;
      dragging = false;
      pauseScreen.classList.add('hidden');
      showBanner('Мышь без захвата: зажмите ЛКМ и ведите, чтобы осмотреться', 5200);
    }
  }, 700);
}

/* ---------------- сеть целей ---------------- */
function findTarget() {
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  const range = upgValue('vacuum');
  const origin = camera.position;
  const v = new THREE.Vector3();
  let best = null;

  for (const p of dustPatches) {
    if (!p.alive) continue;
    v.copy(p.group.position).sub(origin);
    const dist = v.length();
    if (dist > range + p.radius * 0.85) continue;
    let ang = 0;
    if (dist > 2.4) {
      v.normalize();
      ang = fwd.angleTo(v);
      if (ang > 0.85) continue;
    }
    const score = dist - p.radius * 0.5 + ang * 6;
    if (!best || score < best.score) best = { kind: 'dust', ref: p, score };
  }

  for (const g of garbageItems) {
    if (!g.alive) continue;
    v.copy(g.mesh.position).sub(origin);
    const dist = v.length();
    if (dist > range) continue;
    v.normalize();
    const ang = fwd.angleTo(v);
    if (ang > 0.5 && dist > 1.9) continue;
    const score = dist + ang * 8;
    if (!best || score < best.score) best = { kind: 'garbage', ref: g, score };
  }

  return best;
}

/* ---------------- прогресс / сохранение ---------------- */
function totalUnits() {
  let sum = 0;
  for (const p of dustPatches) sum += p.max;
  for (const g of garbageItems) sum += g.value;
  return sum;
}

function remainingUnits() {
  let sum = 0;
  for (const p of dustPatches) if (p.alive) sum += p.amount;
  for (const g of garbageItems) if (g.alive) sum += g.value;
  return sum;
}

function progressPercent() {
  const total = totalUnits();
  if (total <= 0) return 100;
  return clamp(100 * (1 - remainingUnits() / total), 0, 100);
}

function save() {
  const data = {
    money: Math.round(state.money),
    bagDust: Math.round(state.bagDust * 100) / 100,
    bagGarbage: Math.round(state.bagGarbage * 100) / 100,
    upgrades: { ...state.upgrades },
    dust: dustPatches.map((p) => Math.round((p.alive ? p.amount : 0) * 100) / 100),
    garbage: garbageItems.map((g) => (g.alive ? 0 : 1)),
    finished: state.finished,
  };
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(data));
  } catch (_) {}
}

function load() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null');
  } catch (_) {
    return false;
  }
  if (!data) return false;

  state.money = Number(data.money) || 0;
  state.bagDust = clamp(Number(data.bagDust) || 0, 0, 10000);
  state.bagGarbage = clamp(Number(data.bagGarbage) || 0, 0, 10000);
  if (data.upgrades) {
    for (const u of UPGRADES) {
      const lvl = Number(data.upgrades[u.id]);
      if (Number.isFinite(lvl)) state.upgrades[u.id] = clamp(lvl, 0, u.values.length - 1);
    }
  }
  if (Array.isArray(data.dust) && data.dust.length === dustPatches.length) {
    dustPatches.forEach((p, i) => {
      const amt = Number(data.dust[i]);
      if (!Number.isFinite(amt)) return;
      p.amount = clamp(amt, 0, p.max);
      if (p.amount <= 0.02) {
        p.alive = false;
        p.group.visible = false;
      } else {
        applyDustVisual(p);
      }
    });
  }
  if (Array.isArray(data.garbage) && data.garbage.length === garbageItems.length) {
    garbageItems.forEach((g, i) => {
      if (data.garbage[i]) {
        g.alive = false;
        g.mesh.visible = false;
      }
    });
  }
  const cap = capacity();
  if (state.bagDust + state.bagGarbage > cap) {
    const k = cap / (state.bagDust + state.bagGarbage);
    state.bagDust *= k;
    state.bagGarbage *= k;
  }
  state.finished = !!data.finished;
  return true;
}

function applyDustVisual(p) {
  const frac = clamp(p.amount / p.max, 0, 1);
  const s = 0.6 + 0.4 * frac;
  p.group.scale.set(s, 1, s);
  p.material.opacity = 0.25 + 0.7 * frac;
}

/* ---------------- HUD ---------------- */
let hudTimer = 0;

function showBanner(text, ms = 2200) {
  bannerEl.textContent = text;
  bannerEl.classList.remove('hidden');
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => bannerEl.classList.add('hidden'), ms);
}

function updateHUD(dt) {
  bagFill.style.width = `${clamp((bagTotal() / capacity()) * 100, 0, 100)}%`;
  bagFill.classList.toggle('full', bagTotal() >= capacity() - 0.5);
  bagText.textContent = `${Math.floor(bagTotal())} / ${capacity()}`;

  hudTimer += dt;
  if (hudTimer < 0.12) return;
  hudTimer = 0;

  moneyEl.textContent = `${Math.round(state.money)} ₡`;
  const pr = progressPercent();
  progressEl.textContent = `${pr.toFixed(0)}%`;
  progressFill.style.width = `${pr}%`;
}

function setPrompt(text) {
  if (!text) {
    promptEl.classList.remove('show');
    promptEl.textContent = '';
    return;
  }
  promptEl.textContent = text;
  promptEl.classList.add('show');
}

/* ---------------- магазин ---------------- */
function renderShop() {
  shopMoney.textContent = `${Math.round(state.money)} ₡`;
  shopList.innerHTML = '';

  for (const u of UPGRADES) {
    const level = upgLevel(u.id);
    const maxLevel = u.values.length - 1;
    const isMax = level >= maxLevel;
    const nextCost = isMax ? 0 : u.costs[level + 1];
    const canBuy = !isMax && state.money >= nextCost;

    const item = document.createElement('div');
    item.className = 'shop-item';

    const pips = u.values
      .map((_, i) => `<span class="pip ${i <= level ? 'on' : ''}"></span>`)
      .join('');

    item.innerHTML = `
      <div>
        <div class="name">${u.name} <span style="color:#8fa6b4;font-weight:500">— ур. ${level + 1}</span></div>
        <div class="desc">${u.desc}. Сейчас: <b style="color:#4fe3f5">${u.format(
      u.values[level]
    )}</b>${isMax ? '' : ` → <b style="color:#6ef0c0">${u.format(u.values[level + 1])}</b>`}</div>
        <div class="levels">${pips}</div>
      </div>
      <button class="buy ${isMax ? 'maxed' : ''}" ${isMax ? 'disabled' : canBuy ? '' : 'disabled'} data-id="${
      u.id
    }">
        ${isMax ? 'Максимум' : `Купить · ${nextCost} ₡`}
      </button>
    `;
    shopList.appendChild(item);
  }

  shopList.querySelectorAll('button.buy:not(.maxed)').forEach((btn) => {
    btn.addEventListener('click', () => buyUpgrade(btn.dataset.id));
  });
}

function buyUpgrade(id) {
  const u = upg(id);
  const level = upgLevel(id);
  if (level >= u.values.length - 1) return;
  const cost = u.costs[level + 1];
  if (state.money < cost) {
    sfxDeny();
    return;
  }
  state.money -= cost;
  state.upgrades[id] = level + 1;
  sfxBuy();
  showBanner(`${u.name} → ур. ${level + 2}`);
  renderShop();
  save();
}

function toggleShop(force) {
  const next = typeof force === 'boolean' ? force : !shopOpen;
  if (next === shopOpen) return;
  shopOpen = next;

  if (shopOpen) {
    renderShop();
    shopScreen.classList.remove('hidden');
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    setPrompt('');
  } else {
    shopScreen.classList.add('hidden');
    if (running) requestLock();
  }
}

/* ---------------- взаимодействие ---------------- */
function trySell() {
  const dist = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  if (dist > DEPOT_RADIUS) return false;
  const total = bagTotal();
  if (total < 0.5) return false;

  const earned = Math.round(state.bagDust * PRICE.dust + state.bagGarbage * PRICE.garbage);
  const units = Math.floor(total);
  state.money += earned;
  state.bagDust = 0;
  state.bagGarbage = 0;
  sfxSell();
  showBanner(`Сдано ${units} ед. → +${earned} ₡`);
  save();
  return true;
}

function checkZoneComplete() {
  if (state.finished) return;
  if (remainingUnits() > 0.6) return;
  state.finished = true;
  state.money += ZONE_BONUS;
  sfxSell();
  save();
  if (document.pointerLockElement === canvas) document.exitPointerLock();
  winText.textContent = `Участок у базы полностью очищен! Награда: +${ZONE_BONUS} ₡. Прокачайте снаряжение в магазине и продолжайте зачистку.`;
  winScreen.classList.remove('hidden');
}

/* ---------------- обновление игрока ---------------- */
function updatePlayer(dt) {
  const active = inputActive();

  const speed = upgValue('boots');
  const sprinting = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const targetSpeed = sprinting ? speed * 1.55 : speed;

  let moveX = 0;
  let moveZ = 0;
  if (active) {
    if (keys.has('KeyW')) moveZ += 1;
    if (keys.has('KeyS')) moveZ -= 1;
    if (keys.has('KeyA')) moveX -= 1;
    if (keys.has('KeyD')) moveX += 1;
  }

  const len = Math.hypot(moveX, moveZ);
  if (len > 0) {
    moveX /= len;
    moveZ /= len;
  }

  const sin = Math.sin(player.yaw);
  const cos = Math.cos(player.yaw);
  const forward = { x: -sin, z: -cos };
  const right = { x: cos, z: -sin };

  const desiredX = (forward.x * moveZ + right.x * moveX) * targetSpeed;
  const desiredZ = (forward.z * moveZ + right.z * moveX) * targetSpeed;

  const accel = 1 - Math.exp(-dt * 13);
  player.vel.x = lerp(player.vel.x, desiredX, accel);
  player.vel.z = lerp(player.vel.z, desiredZ, accel);

  const gravity = 9.2;
  player.vel.y -= gravity * dt;

  if (active && player.onGround && keys.has('Space')) {
    player.vel.y = 5.4;
    player.onGround = false;
  }

  player.pos.x += player.vel.x * dt;
  player.pos.y += player.vel.y * dt;
  player.pos.z += player.vel.z * dt;

  const limit = WORLD_SIZE / 2 - 8;
  player.pos.x = clamp(player.pos.x, -limit, limit);
  player.pos.z = clamp(player.pos.z, -limit, limit);

  // не проходим сквозь контейнер пункта приёма
  const dCenter = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  if (dCenter < 1.75) {
    const k = 1.75 / Math.max(dCenter, 0.001);
    player.pos.x *= k;
    player.pos.z *= k;
  }

  const ground = heightAt(player.pos.x, player.pos.z);
  if (player.pos.y <= ground) {
    player.pos.y = ground;
    player.vel.y = 0;
    player.onGround = true;
  }

  // покачивание при ходьбе
  const planarSpeed = Math.hypot(player.vel.x, player.vel.z);
  if (player.onGround && planarSpeed > 0.4) {
    bobTime += dt * (sprinting ? 13 : 9);
  }
  const bob = Math.sin(bobTime) * 0.05 * clamp(planarSpeed / speed, 0, 1);
  const sway = Math.cos(bobTime * 0.5) * 0.03 * clamp(planarSpeed / speed, 0, 1);

  camera.position.set(
    player.pos.x + sway,
    player.pos.y + player.eyeHeight + bob,
    player.pos.z
  );
  camera.rotation.set(player.pitch, player.yaw, 0);

  // инструмент
  toolKick = lerp(toolKick, 0, 1 - Math.exp(-dt * 9));
  toolGroup.position.set(
    0.36 + Math.sin(bobTime * 0.5) * 0.012,
    -0.32 + Math.sin(bobTime) * 0.012,
    -0.58 + toolKick
  );
  toolGroup.rotation.z = Math.sin(bobTime * 0.5) * 0.03;
}

/* ---------------- уборка ---------------- */
function updateCleaning(dt) {
  const target = inputActive() && !state.finished ? findTarget() : null;
  crosshair.classList.toggle('active', !!target);

  let promptText = '';
  const distToDepot = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  const bagFull = bagTotal() >= capacity() - 0.01;

  if (state.finished) {
    setPrompt('');
    return;
  }

  if (distToDepot <= DEPOT_RADIUS) {
    if (bagTotal() >= 0.5) {
      promptText = `E — сдать мусор (+${Math.round(
        state.bagDust * PRICE.dust + state.bagGarbage * PRICE.garbage
      )} ₡)`;
    } else {
      promptText = 'Пункт приёма пуст — найдите пыль и мусор';
    }
  } else if (bagFull && target) {
    promptText = 'Рюкзак полон! Отнесите мусор на базу (голубой луч)';
  } else if (target) {
    promptText =
      target.kind === 'dust'
        ? 'ЛКМ — убрать пыль'
        : `ЛКМ — всосать обломок (+${target.ref.value} ед.)`;
  }

  setPrompt(promptText);

  if (!inputActive() || !target || !mouseDown) return;

  if (target.kind === 'dust') {
    if (bagFull) {
      sfxDeny();
      return;
    }
    const rate = upgValue('brush');
    const space = capacity() - bagTotal();
    const take = Math.min(rate * dt, target.ref.amount, space);
    if (take <= 0) return;

    target.ref.amount -= take;
    state.bagDust += take;
    applyDustVisual(target.ref);
    toolKick = 0.03;
    sfxSuck();

    if (Math.random() < 0.55) emitParticle(target.ref.group.position);
    if (target.ref.amount <= 0.02) {
      target.ref.alive = false;
      target.ref.group.visible = false;
      checkZoneComplete();
    }
  } else {
    const g = target.ref;
    if (bagTotal() + g.value > capacity()) {
      sfxDeny();
      return;
    }
    g.progress += dt / 0.7;
    g.lift = Math.min(1, g.lift + dt * 3);
    const holdPoint = new THREE.Vector3(0, 0, -1.1).applyQuaternion(camera.quaternion).add(camera.position);
    g.mesh.position.lerp(holdPoint, 1 - Math.exp(-dt * 9));
    g.mesh.rotation.y += dt * 12;
    g.mesh.scale.setScalar(Math.max(0.05, 1 - g.progress * 0.9));
    sfxSuck();
    if (Math.random() < 0.6) emitParticle(g.mesh.position);

    if (g.progress >= 1) {
      g.alive = false;
      g.mesh.visible = false;
      state.bagGarbage += g.value;
      showBanner(`+${g.value} ед. мусора`, 900);
      checkZoneComplete();
    }
  }
}

/* ---------------- цикл ---------------- */
const clock = new THREE.Clock();
let autosaveTimer = 0;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);

  updatePlayer(dt);
  updateCleaning(dt);
  updateParticles(dt);

  // анимации мира
  const t = clock.elapsedTime;
  hologram.rotation.y += dt * 1.2;
  hologram.position.y = 3.5 + Math.sin(t * 1.8) * 0.12;

  for (const g of garbageItems) {
    if (!g.alive) continue;
    if (g.progress === 0) {
      g.mesh.rotation.y += dt * 0.5;
      g.mesh.position.y = g.baseY + Math.sin(t * 1.4 + g.id) * 0.06;
    }
  }

  updateHUD(dt);

  autosaveTimer += dt;
  if (autosaveTimer > 8) {
    autosaveTimer = 0;
    save();
  }

  renderer.render(scene, camera);
}

/* ---------------- события ---------------- */
function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}
window.addEventListener('resize', onResize);

document.addEventListener('mousemove', (e) => {
  if (!running || shopOpen) return;
  const lockedNow = document.pointerLockElement === canvas;
  if (!lockedNow && !dragging) return;
  const sens = lockedNow ? 0.0022 : 0.0035;
  player.yaw -= e.movementX * sens;
  player.pitch -= e.movementY * sens;
  player.pitch = clamp(player.pitch, -Math.PI / 2 + 0.05, Math.PI / 2 - 0.05);
});

document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === canvas;
  if (!running) return;
  if (!pointerLocked && !shopOpen && !state.finished) {
    pauseScreen.classList.remove('hidden');
  } else {
    pauseScreen.classList.add('hidden');
  }
});

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !running || shopOpen) return;
  if (document.pointerLockElement !== canvas && !lockBlocked) {
    requestLock();
    return;
  }
  mouseDown = true;
  if (document.pointerLockElement !== canvas) dragging = true;
});
window.addEventListener('mouseup', () => {
  mouseDown = false;
  dragging = false;
});

canvas.addEventListener('click', () => {
  if (running && !shopOpen && !lockBlocked && document.pointerLockElement !== canvas && !state.finished) {
    requestLock();
  }
});

document.addEventListener('pointerlockerror', () => {
  lockBlocked = true;
  pointerLocked = false;
  pauseScreen.classList.add('hidden');
  showBanner('Мышь без захвата: зажмите ЛКМ и ведите, чтобы осмотреться', 5200);
});

pauseScreen.addEventListener('click', () => {
  if (lockBlocked) {
    pauseScreen.classList.add('hidden');
    return;
  }
  if (running) requestLock();
});

document.addEventListener('keydown', (e) => {
  if (e.code === 'Escape' && lockBlocked && running) {
    pauseScreen.classList.remove('hidden');
    return;
  }
  if (e.code === 'Tab') {
    e.preventDefault();
    if (running && !state.finished) toggleShop();
    return;
  }
  if (e.code === 'Space') e.preventDefault();

  if (e.code === 'KeyE' && running && !shopOpen) {
    trySell();
    return;
  }

  keys.add(e.code);
});

document.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => {
  keys.clear();
  mouseDown = false;
});

window.addEventListener('beforeunload', save);

/* ---------------- запуск ---------------- */
function startGame(reset = false) {
  if (reset) {
    try {
      localStorage.removeItem(SAVE_KEY);
    } catch (_) {}
  }
  ensureAudio();
  startScreen.classList.add('hidden');
  winScreen.classList.add('hidden');
  hud.classList.remove('hidden');
  running = true;
  player.pos.set(6, 0, 16);
  player.pos.y = heightAt(player.pos.x, player.pos.z);
  player.vel.set(0, 0, 0);
  player.yaw = 0.357;
  player.pitch = -0.08;
  requestLock();
  updateHUD(1);
  if (!state.finished) {
    showBanner('Пункт приёма — голубой луч рядом. Собирайте пыль и несите туда', 5000);
  }
}

document.getElementById('btn-start').addEventListener('click', () => startGame(false));
document.getElementById('btn-reset').addEventListener('click', () => {
  // пересобрать состояние без сохранения
  try {
    localStorage.removeItem(SAVE_KEY);
  } catch (_) {}
  state.money = 0;
  state.bagDust = 0;
  state.bagGarbage = 0;
  state.finished = false;
  for (const u of UPGRADES) state.upgrades[u.id] = 0;
  for (const p of dustPatches) {
    p.amount = p.max;
    p.alive = true;
    p.group.visible = true;
    applyDustVisual(p);
  }
  for (const g of garbageItems) {
    g.alive = true;
    g.mesh.visible = true;
    g.progress = 0;
    g.lift = 0;
    g.mesh.scale.setScalar(1);
    g.mesh.position.set(g.mesh.position.x, g.baseY, g.mesh.position.z);
  }
  startGame(true);
});

document.getElementById('btn-close-shop').addEventListener('click', () => toggleShop(false));
document.getElementById('btn-win-continue').addEventListener('click', () => {
  winScreen.classList.add('hidden');
  requestLock();
  updateHUD(1);
});

/* ---------------- инициализация мира ---------------- */
buildSky();
buildTerrain();
buildDust();
buildGarbage();
buildDepot();
buildTool();
buildParticles();

const hasSave = load();
for (const p of dustPatches) applyDustVisual(p);

document.getElementById('btn-start').textContent = hasSave ? 'Продолжить смену' : 'Начать смену';
document.querySelector('#btn-start')?.focus?.();

document.addEventListener('visibilitychange', () => {
  if (document.hidden) save();
});

window.addEventListener('error', (ev) => {
  try {
    showBanner('Ошибка: ' + (ev.message || 'неизвестная') + ' — сообщите об этом', 9000);
  } catch (_) {}
});
window.addEventListener('unhandledrejection', (ev) => {
  try {
    showBanner('Ошибка: ' + (ev.reason?.message || ev.reason || 'неизвестная'), 9000);
  } catch (_) {}
});

animate();
