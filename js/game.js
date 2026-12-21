import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { drawRadar, drawFullMap, mapStats } from './minimap.js';

/* =========================================================
   ЛУННАЯ УБОРКА — стилизованный 3D-прототип
   Three.js / WebGL2 + bloom, мини-карта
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

const SAVE_KEY = 'moon-cleanup-save-v2';
const WORLD_SIZE = 220;

/* ---------------- конфиг ---------------- */
const UPGRADES = [
  {
    id: 'brush',
    icon: 'ic-brush',
    name: 'Щётка-пылесос',
    desc: 'Скорость уборки лунной пыли',
    values: [7, 11, 17, 25],
    costs: [0, 60, 180, 400],
    format: (v) => `${v} ед/с`,
  },
  {
    id: 'bag',
    icon: 'ic-bag',
    name: 'Рюкзак',
    desc: 'Сколько мусора уносится за один рейс',
    values: [60, 100, 150, 210],
    costs: [0, 60, 170, 380],
    format: (v) => `${v} ед`,
  },
  {
    id: 'boots',
    icon: 'ic-boots',
    name: 'Лунные ботинки',
    desc: 'Скорость передвижения',
    values: [5.4, 6.4, 7.6],
    costs: [0, 100, 260],
    format: (v) => `${v.toFixed(1)} м/с`,
  },
  {
    id: 'vacuum',
    icon: 'ic-magnet',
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
const minimapCanvas = document.getElementById('minimap');
const bigmapScreen = document.getElementById('bigmap');
const bigmapCanvas = document.getElementById('bigmap-canvas');
const mapStatsEl = document.getElementById('map-stats');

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
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x1a2440, 105, 300);

const camera = new THREE.PerspectiveCamera(74, window.innerWidth / window.innerHeight, 0.05, 2000);
camera.rotation.order = 'YXZ';
scene.add(camera);

/* ---------------- пост-обработка ---------------- */
let composer = null;
let bloomPass = null;
try {
  const rt = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
    type: THREE.HalfFloatType,
    samples: 4,
  });
  composer = new EffectComposer(renderer, rt);
  composer.setSize(window.innerWidth, window.innerHeight);
  composer.addPass(new RenderPass(scene, camera));
  bloomPass = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight),
    0.28,
    0.55,
    0.95
  );
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());
} catch (err) {
  composer = null;
}

/* ---------------- окружение для бликов ---------------- */
try {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.06);
  scene.environment = envRT.texture;
  if ('environmentIntensity' in scene) scene.environmentIntensity = 0.35;
  pmrem.dispose();
} catch (_) {
  /* без env-карты игра тоже работает */
}

/* ---------------- свет ---------------- */
const sun = new THREE.DirectionalLight(0xfff0d6, 3.1);
sun.position.set(72, 98, 46);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 300;
sun.shadow.camera.left = -90;
sun.shadow.camera.right = 90;
sun.shadow.camera.top = 90;
sun.shadow.camera.bottom = -90;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.035;
scene.add(sun);
scene.add(sun.target);

const rimLight = new THREE.DirectionalLight(0x6f8cff, 0.85);
rimLight.position.set(-60, 40, -70);
scene.add(rimLight);

scene.add(new THREE.HemisphereLight(0x9fb4d8, 0x1a1622, 0.85));
scene.add(new THREE.AmbientLight(0xffffff, 0.16));

/* ---------------- небо ---------------- */
function makeGlowTexture(inner, outer) {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, inner);
  g.addColorStop(0.45, outer);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeEarthTexture() {
  const w = 512;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1f5fb8';
  ctx.fillRect(0, 0, w, h);

  const rand = mulberry32(9091);
  // материки
  for (let i = 0; i < 46; i++) {
    const x = rand() * w;
    const y = 40 + rand() * (h - 80);
    const r = 12 + rand() * 46;
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, 'rgba(74, 148, 80, 0.95)');
    grad.addColorStop(0.6, 'rgba(58, 128, 66, 0.8)');
    grad.addColorStop(1, 'rgba(58, 128, 66, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // облака
  for (let i = 0; i < 70; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const r = 8 + rand() * 26;
    ctx.fillStyle = `rgba(255,255,255,${0.05 + rand() * 0.18})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // полюса
  const poleTop = ctx.createLinearGradient(0, 0, 0, 46);
  poleTop.addColorStop(0, 'rgba(240,248,255,0.85)');
  poleTop.addColorStop(1, 'rgba(240,248,255,0)');
  ctx.fillStyle = poleTop;
  ctx.fillRect(0, 0, w, 46);
  const poleBottom = ctx.createLinearGradient(0, h, 0, h - 46);
  poleBottom.addColorStop(0, 'rgba(240,248,255,0.85)');
  poleBottom.addColorStop(1, 'rgba(240,248,255,0)');
  ctx.fillStyle = poleBottom;
  ctx.fillRect(0, h - 46, w, 46);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildSky() {
  // градиентный купол
  const geo = new THREE.SphereGeometry(900, 32, 20);
  const pos = geo.attributes.position;
  const colors = [];
  const zenith = new THREE.Color(0x04060e);
  const middle = new THREE.Color(0x151d3c);
  const horizon = new THREE.Color(0x2a3564);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const t = clamp((pos.getY(i) / 900 + 1) / 2, 0, 1);
    if (t < 0.52) tmp.copy(horizon).lerp(middle, t / 0.52);
    else tmp.copy(middle).lerp(zenith, (t - 0.52) / 0.48);
    colors.push(tmp.r, tmp.g, tmp.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

  const dome = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.BackSide,
      fog: false,
      depthWrite: false,
    })
  );
  dome.renderOrder = -3;
  scene.add(dome);

  // звёзды — два слоя
  const layers = [
    { count: 2000, size: 1.3, opacity: 0.85, radius: [600, 760] },
    { count: 380, size: 2.6, opacity: 0.95, radius: [560, 720] },
  ];
  const rand = mulberry32(777);
  for (const layer of layers) {
    const positions = new Float32Array(layer.count * 3);
    for (let i = 0; i < layer.count; i++) {
      const theta = rand() * Math.PI * 2;
      const phi = Math.acos(2 * rand() - 1);
      const r = layer.radius[0] + rand() * (layer.radius[1] - layer.radius[0]);
      positions[i * 3] = Math.sin(phi) * Math.cos(theta) * r;
      positions[i * 3 + 1] = Math.abs(Math.cos(phi)) * r;
      positions[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * r;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const m = new THREE.PointsMaterial({
      color: 0xffffff,
      size: layer.size,
      sizeAttenuation: false,
      transparent: true,
      opacity: layer.opacity,
      depthWrite: false,
      fog: false,
    });
    const pts = new THREE.Points(g, m);
    pts.renderOrder = -2;
    scene.add(pts);
  }

  // туманности
  const nebulaTex = makeGlowTexture('rgba(150,120,255,0.5)', 'rgba(90,70,190,0.16)');
  const nebulaTex2 = makeGlowTexture('rgba(90,210,255,0.4)', 'rgba(30,110,190,0.14)');
  const nrand = mulberry32(1212);
  for (let i = 0; i < 9; i++) {
    const mat = new THREE.SpriteMaterial({
      map: i % 2 ? nebulaTex : nebulaTex2,
      blending: THREE.AdditiveBlending,
      transparent: true,
      opacity: 0.32 + nrand() * 0.25,
      depthWrite: false,
      fog: false,
    });
    const sprite = new THREE.Sprite(mat);
    const theta = nrand() * Math.PI * 2;
    const phi = Math.acos(0.25 + nrand() * 0.7);
    const r = 620;
    sprite.position.set(
      Math.sin(phi) * Math.cos(theta) * r,
      Math.cos(phi) * r * 0.7,
      Math.sin(phi) * Math.sin(theta) * r
    );
    const s = 200 + nrand() * 320;
    sprite.scale.set(s, s * (0.5 + nrand() * 0.5), 1);
    scene.add(sprite);
  }

  // Земля
  const earth = new THREE.Mesh(
    new THREE.SphereGeometry(24, 48, 48),
    new THREE.MeshBasicMaterial({ map: makeEarthTexture(), fog: false })
  );
  earth.position.set(-210, 135, -280);
  scene.add(earth);

  const atmo = new THREE.Mesh(
    new THREE.SphereGeometry(26, 32, 32),
    new THREE.MeshBasicMaterial({
      color: 0x6aa8ff,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
    })
  );
  atmo.position.copy(earth.position);
  scene.add(atmo);

  // сияние Солнца
  const sunGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: makeGlowTexture('rgba(255,255,245,1)', 'rgba(255,220,150,0.35)'),
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      fog: false,
    })
  );
  sunGlow.position.set(400, 560, 270);
  sunGlow.scale.set(190, 190, 1);
  scene.add(sunGlow);
}

/* ---------------- рельеф ---------------- */
const CRATERS = [];
{
  const rand = mulberry32(4242);
  let guard = 0;
  while (CRATERS.length < 12 && guard++ < 500) {
    const angle = rand() * Math.PI * 2;
    const dist = 26 + rand() * 72;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const r = 7 + rand() * 11;
    if (Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z) < r + 14) continue;
    if (CRATERS.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + r + 3)) continue;
    CRATERS.push({ x, z, r, depth: 1.5 + rand() * 2.3 });
  }
}

function heightAt(x, z) {
  let h =
    Math.sin(x * 0.045) * 1.45 +
    Math.cos(z * 0.05) * 1.25 +
    Math.sin((x + z) * 0.028) * 1.9 +
    Math.sin(x * 0.12) * Math.cos(z * 0.1) * 0.35 +
    Math.sin(x * 0.31 + z * 0.22) * 0.14 +
    Math.cos(z * 0.28 - x * 0.19) * 0.11;

  for (const c of CRATERS) {
    const d = Math.hypot(x - c.x, z - c.z);
    if (d < c.r) {
      const t = 1 - d / c.r;
      h -= c.depth * Math.sin(t * Math.PI * 0.5);
      const rim = Math.exp(-Math.pow((d - c.r * 0.96) / (c.r * 0.14), 2));
      h += rim * c.depth * 0.34;
    }
  }

  const dDepot = Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z);
  const flat = clamp((dDepot - 9) / 18, 0, 1);
  return h * flat;
}

function buildTerrain() {
  const segments = 186;
  const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segments, segments);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const rand = mulberry32(99);
  const base = new THREE.Color(0x9b958c);
  const warm = new THREE.Color(0xa89a83);
  const cool = new THREE.Color(0x7f8a9a);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = heightAt(x, z);
    pos.setY(i, y);

    const n = 0.5 + 0.5 * Math.sin(x * 0.7 + z * 0.53) * Math.cos(z * 0.61 - x * 0.42);
    tmp.copy(base).lerp(warm, n * 0.55).lerp(cool, clamp(-y * 0.06, 0, 0.35));

    let inCrater = 0;
    for (const c of CRATERS) {
      const d = Math.hypot(x - c.x, z - c.z);
      if (d < c.r) inCrater = Math.max(inCrater, 1 - d / c.r);
    }
    const shade = (0.9 + rand() * 0.16) * (1 - inCrater * 0.24);

    colors[i * 3] = tmp.r * shade;
    colors[i * 3 + 1] = tmp.g * shade;
    colors[i * 3 + 2] = tmp.b * shade;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.03,
    envMapIntensity: 0.35,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // мелкие камешки
  const rockGeo = new THREE.SphereGeometry(0.32, 16, 12);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x8b857c, roughness: 0.92 });
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, 420);
  const dummy = new THREE.Object3D();
  const rr = mulberry32(555);
  for (let i = 0; i < 420; i++) {
    const a = rr() * Math.PI * 2;
    const d = 5 + Math.sqrt(rr()) * 100;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    dummy.position.set(x, heightAt(x, z) + 0.04, z);
    dummy.rotation.set(rr() * 3, rr() * 3, rr() * 3);
    dummy.scale.set(0.5 + rr() * 1.9, 0.4 + rr() * 1.3, 0.5 + rr() * 1.9);
    dummy.updateMatrix();
    rocks.setMatrixAt(i, dummy.matrix);
  }
  rocks.castShadow = true;
  rocks.receiveShadow = true;
  scene.add(rocks);
}

function makeMountainGeometry(height, radius, rand) {
  const profile = [];
  const steps = 14;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const r = radius * Math.pow(Math.cos(t * Math.PI * 0.5), 0.72);
    profile.push(new THREE.Vector2(Math.max(0.02, r), t * height));
  }

  const geo = new THREE.LatheGeometry(profile, 32);
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  const sa = rand() * 12;
  const sb = rand() * 12;

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const hf = clamp(v.y / height, 0, 1);
    const ridge =
      Math.sin(v.x * 0.22 + sa) * Math.cos(v.z * 0.19 + sb) * 0.16 +
      Math.sin(v.x * 0.07 + v.z * 0.09 + sa) * 0.12;
    const k = 1 + ridge * (1 - hf * 0.5);
    pos.setXYZ(i, v.x * k, v.y + Math.sin(v.x * 0.18 + sb) * (1 - hf) * 1.2, v.z * k);
  }
  geo.computeVertexNormals();
  return geo;
}

function buildMountains() {
  const rand = mulberry32(818);

  // дальняя подложка, чтобы за краем карты не было пустоты
  const farGround = new THREE.Mesh(
    new THREE.CircleGeometry(560, 64),
    new THREE.MeshStandardMaterial({ color: 0x333a4d, roughness: 1, metalness: 0 })
  );
  farGround.rotation.x = -Math.PI / 2;
  farGround.position.y = -7;
  scene.add(farGround);

  const nearMat = new THREE.MeshStandardMaterial({
    color: 0x464f66,
    roughness: 0.95,
    metalness: 0.06,
  });
  const farMat = new THREE.MeshStandardMaterial({
    color: 0x39415a,
    roughness: 0.98,
    metalness: 0.03,
  });

  // горные гряды из округлых вершин
  const clusters = 13;
  for (let c = 0; c < clusters; c++) {
    const baseAngle = (c / clusters) * Math.PI * 2 + rand() * 0.22;
    const baseDist = 118 + rand() * 34;
    const peaks = 3 + Math.floor(rand() * 3);

    for (let p = 0; p < peaks; p++) {
      const angle = baseAngle + (rand() - 0.5) * 0.3;
      const dist = baseDist + (rand() - 0.5) * 26;
      const height = 15 + rand() * 30;
      const radius = 13 + rand() * 20;
      const geo = makeMountainGeometry(height, radius, rand);
      const mesh = new THREE.Mesh(geo, dist < 132 ? nearMat : farMat);
      mesh.position.set(Math.cos(angle) * dist, -5, Math.sin(angle) * dist);
      mesh.rotation.y = rand() * Math.PI * 2;
      scene.add(mesh);
    }
  }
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
  for (let s = 0; s < segments; s++) indices.push(0, 1 + s, 1 + ((s + 1) % segments));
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

    const group = new THREE.Group();
    const baseY = heightAt(x, z);

    // основной слой пыли
    const geo = makeDustGeometry(radius, rand);
    const p = geo.attributes.position;
    for (let v = 0; v < p.count; v++) {
      p.setY(v, heightAt(x + p.getX(v), z + p.getZ(v)) - baseY + 0.08);
    }
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      color: 0x6d5c46,
      roughness: 1,
      metalness: 0,
      transparent: true,
      opacity: 0.96,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      emissive: 0x120d07,
      emissiveIntensity: 0.4,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 1;
    group.add(mesh);

    // второй, более светлый слой — объём
    const geo2 = makeDustGeometry(radius * 0.62, rand);
    const p2 = geo2.attributes.position;
    for (let v = 0; v < p2.count; v++) {
      p2.setY(v, heightAt(x + p2.getX(v), z + p2.getZ(v)) - baseY + 0.12);
    }
    geo2.computeVertexNormals();
    const mat2 = new THREE.MeshStandardMaterial({
      color: 0x8a7359,
      roughness: 1,
      metalness: 0,
      transparent: true,
      opacity: 0.75,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    });
    const mesh2 = new THREE.Mesh(geo2, mat2);
    mesh2.renderOrder = 2;
    group.add(mesh2);

    // камешки в пыли
    const pebbleMat = new THREE.MeshStandardMaterial({ color: 0x7b6a52, roughness: 0.95 });
    const pebbleCount = 4 + Math.floor(rand() * 4);
    for (let k = 0; k < pebbleCount; k++) {
      const pa = rand() * Math.PI * 2;
      const pr = rand() * radius * 0.8;
      const px = Math.cos(pa) * pr;
      const pz = Math.sin(pa) * pr;
      const peb = new THREE.Mesh(new THREE.SphereGeometry(0.1 + rand() * 0.16, 14, 10), pebbleMat);
      peb.position.set(px, heightAt(x + px, z + pz) - baseY + 0.12, pz);
      peb.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      group.add(peb);
    }

    group.position.set(x, baseY, z);
    scene.add(group);

    dustPatches.push({
      id: i,
      group,
      material: mat,
      material2: mat2,
      amount,
      max: amount,
      radius,
      alive: true,
      x,
      z,
    });
  }
}

/* ---------------- металлолом ---------------- */
const garbageItems = [];

const GARBAGE_TYPES = [
  { type: 'rock', value: 6 },
  { type: 'barrel', value: 9 },
  { type: 'panel', value: 12 },
  { type: 'canister', value: 8 },
  { type: 'crate', value: 10 },
  { type: 'pipe', value: 7 },
];

function deformedRockGeometry(radius, jitter = 0.24) {
  const geo = new THREE.IcosahedronGeometry(radius, 2);
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const n =
      1 +
      jitter * Math.sin(v.x * 3.1 + v.y * 2.4) +
      jitter * 0.6 * Math.cos(v.z * 2.7 - v.x * 1.9) +
      jitter * 0.3 * Math.sin(v.y * 4.3 + v.z * 3.9);
    v.multiplyScalar(n);
    pos.setXYZ(i, v.x, v.y * 0.86, v.z);
  }
  geo.computeVertexNormals();
  return geo;
}

function metalMat(color, roughness = 0.4, metalness = 0.8) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function makeGarbageMesh(type) {
  const group = new THREE.Group();
  const rand = mulberry32(type.length * 977 + type.charCodeAt(0));

  if (type === 'rock') {
    const rock = new THREE.Mesh(
      deformedRockGeometry(0.55),
      new THREE.MeshStandardMaterial({ color: 0x6d6a64, roughness: 0.9, metalness: 0.12 })
    );
    rock.castShadow = true;
    rock.receiveShadow = true;
    group.add(rock);
  } else if (type === 'barrel') {
    const paint = metalMat(0xc0502f, 0.38, 0.55);

    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 0.95, 36, 1), paint);
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    const domeGeo = new THREE.SphereGeometry(0.35, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2);
    const dome = new THREE.Mesh(domeGeo, paint);
    dome.scale.y = 0.55;
    dome.position.y = 0.475;
    group.add(dome);

    const ringMat = metalMat(0xdfe3e8, 0.26, 0.92);
    for (const y of [-0.3, 0, 0.3]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.357, 0.032, 12, 36), ringMat);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = y;
      group.add(ring);
    }

    const stripe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.353, 0.353, 0.1, 36),
      new THREE.MeshStandardMaterial({ color: 0x3a2a10, emissive: 0xffb545, emissiveIntensity: 0.45, roughness: 0.5 })
    );
    stripe.position.y = 0.15;
    group.add(stripe);
  } else if (type === 'panel') {
    const frame = new THREE.Mesh(
      new RoundedBoxGeometry(1.18, 0.09, 0.78, 3, 0.04),
      metalMat(0xb9c2cc, 0.3, 0.9)
    );
    frame.castShadow = true;
    group.add(frame);

    const cellMat = new THREE.MeshStandardMaterial({
      color: 0x16224d,
      emissive: 0x2f6bff,
      emissiveIntensity: 0.4,
      roughness: 0.25,
      metalness: 0.65,
    });
    for (let cx = -1; cx <= 1; cx++) {
      for (let cz = -1; cz <= 1; cz += 2) {
        const cell = new THREE.Mesh(new RoundedBoxGeometry(0.32, 0.05, 0.3, 2, 0.02), cellMat);
        cell.position.set(cx * 0.36, 0.05, cz * 0.19);
        group.add(cell);
      }
    }
    group.rotation.z = 0.14;
  } else if (type === 'canister') {
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.25, 0.52, 14, 32), metalMat(0x2f8f6f, 0.42, 0.5));
    body.castShadow = true;
    group.add(body);

    const capMat = metalMat(0xd8d2c4, 0.26, 0.9);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 0.12, 24), capMat);
    neck.position.y = 0.5;
    group.add(neck);

    const valve = new THREE.Mesh(new THREE.SphereGeometry(0.085, 20, 14), capMat);
    valve.position.y = 0.57;
    group.add(valve);

    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.256, 0.256, 0.12, 32),
      new THREE.MeshStandardMaterial({ color: 0x0f3a2c, emissive: 0x4dffc4, emissiveIntensity: 0.45, roughness: 0.45 })
    );
    group.add(band);
  } else if (type === 'crate') {
    const box = new THREE.Mesh(new RoundedBoxGeometry(0.9, 0.72, 0.9, 5, 0.1), metalMat(0x6a6f7a, 0.62, 0.45));
    box.castShadow = true;
    box.receiveShadow = true;
    group.add(box);

    const beamMat = metalMat(0x9aa4b2, 0.34, 0.85);
    for (const x of [-0.44, 0.44]) {
      for (const z of [-0.44, 0.44]) {
        const beam = new THREE.Mesh(new RoundedBoxGeometry(0.09, 0.76, 0.09, 2, 0.03), beamMat);
        beam.position.set(x, 0, z);
        group.add(beam);
      }
    }

    const plate = new THREE.Mesh(
      new RoundedBoxGeometry(0.42, 0.16, 0.05, 2, 0.02),
      new THREE.MeshStandardMaterial({ color: 0x2a1608, emissive: 0xffc95c, emissiveIntensity: 0.5, roughness: 0.5 })
    );
    plate.position.set(0, 0.1, 0.46);
    group.add(plate);
  } else {
    const pipe = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.15, 18, 40), metalMat(0x8a8f98, 0.28, 0.92));
    pipe.castShadow = true;
    group.add(pipe);

    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.2, 14, 40), metalMat(0x3f7f9e, 0.45, 0.65));
    collar.scale.set(1, 1, 0.4);
    collar.position.z = 0.03;
    group.add(collar);

    group.rotation.x = Math.PI / 2.4;
  }

  group.rotation.y = rand() * Math.PI * 2;
  return group;
}

function buildGarbage() {
  const rand = mulberry32(31337);
  const count = 20;
  const junkMat = new THREE.MeshStandardMaterial({ color: 0x7d838d, roughness: 0.5, metalness: 0.8 });

  for (let i = 0; i < count; i++) {
    const spec = GARBAGE_TYPES[i % GARBAGE_TYPES.length];
    const angle = rand() * Math.PI * 2;
    const dist = 10 + Math.sqrt(rand()) * 86;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;

    const group = new THREE.Group();
    const mesh = makeGarbageMesh(spec.type);
    group.add(mesh);

    // мелкие обломки вокруг — «свалка»
    const bits = 3 + Math.floor(rand() * 4);
    for (let k = 0; k < bits; k++) {
      const ba = rand() * Math.PI * 2;
      const br = 0.7 + rand() * 1.2;
      const bit = new THREE.Mesh(
        rand() > 0.5
          ? new THREE.BoxGeometry(0.12 + rand() * 0.22, 0.05 + rand() * 0.1, 0.12 + rand() * 0.2)
          : new THREE.CylinderGeometry(0.05 + rand() * 0.06, 0.06 + rand() * 0.06, 0.2 + rand() * 0.3, 6),
        junkMat
      );
      bit.position.set(Math.cos(ba) * br, 0.06 + rand() * 0.08, Math.sin(ba) * br);
      bit.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      bit.castShadow = true;
      group.add(bit);
    }

    const y = heightAt(x, z) + 0.5;
    group.position.set(x, y, z);
    group.rotation.y = rand() * Math.PI * 2;
    scene.add(group);

    garbageItems.push({
      id: i,
      mesh: group,
      value: spec.value,
      type: spec.type,
      alive: true,
      progress: 0,
      lift: 0,
      baseY: y,
      x,
      z,
    });
  }
}

/* ---------------- база ---------------- */
let depotGroup;
let hologram;
let hologramRing;
const glowMats = [];

function buildDepot() {
  depotGroup = new THREE.Group();
  depotGroup.position.set(DEPOT_POS.x, heightAt(DEPOT_POS.x, DEPOT_POS.z), DEPOT_POS.z);

  const padMat = new THREE.MeshStandardMaterial({ color: 0x2b3140, roughness: 0.62, metalness: 0.55 });
  const pad = new THREE.Mesh(new THREE.CylinderGeometry(3.6, 3.82, 0.36, 64, 1), padMat);
  pad.position.y = 0.18;
  pad.receiveShadow = true;
  pad.castShadow = true;
  depotGroup.add(pad);

  const padTop = new THREE.Mesh(
    new THREE.CylinderGeometry(3.18, 3.18, 0.08, 64),
    new THREE.MeshStandardMaterial({ color: 0x1c2333, roughness: 0.45, metalness: 0.7 })
  );
  padTop.position.y = 0.38;
  depotGroup.add(padTop);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x0a2a30,
    emissive: 0x4fe3f5,
    emissiveIntensity: 1.35,
    roughness: 0.35,
    metalness: 0.2,
  });
  glowMats.push(ringMat);

  const ring = new THREE.Mesh(new THREE.TorusGeometry(3.3, 0.075, 14, 96), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.42;
  depotGroup.add(ring);

  const ring2 = new THREE.Mesh(new THREE.TorusGeometry(2.15, 0.04, 12, 72), ringMat);
  ring2.rotation.x = -Math.PI / 2;
  ring2.position.y = 0.42;
  depotGroup.add(ring2);

  // контейнер со скруглёнными рёбрами
  const container = new THREE.Mesh(
    new RoundedBoxGeometry(2.1, 1.8, 2.1, 5, 0.16),
    new THREE.MeshStandardMaterial({ color: 0x3c4557, roughness: 0.48, metalness: 0.68 })
  );
  container.position.y = 1.26;
  container.castShadow = true;
  container.receiveShadow = true;
  depotGroup.add(container);

  const stripeMat = new THREE.MeshStandardMaterial({
    color: 0x123b42,
    emissive: 0x4fe3f5,
    emissiveIntensity: 1.0,
    roughness: 0.45,
  });
  glowMats.push(stripeMat);

  const stripe = new THREE.Mesh(new RoundedBoxGeometry(2.16, 0.12, 2.16, 3, 0.05), stripeMat);
  stripe.position.y = 1.72;
  depotGroup.add(stripe);

  const lid = new THREE.Mesh(
    new RoundedBoxGeometry(2.32, 0.22, 2.32, 4, 0.09),
    new THREE.MeshStandardMaterial({ color: 0x4f5a6d, roughness: 0.4, metalness: 0.78 })
  );
  lid.position.y = 2.26;
  lid.castShadow = true;
  depotGroup.add(lid);

  // угловые огни
  const lightMat = new THREE.MeshStandardMaterial({
    color: 0x0b3a44,
    emissive: 0x7ff0ff,
    emissiveIntensity: 1.5,
    roughness: 0.4,
  });
  glowMats.push(lightMat);
  for (const sx of [-1.1, 1.1]) {
    for (const sz of [-1.1, 1.1]) {
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), lightMat);
      bulb.position.set(sx, 2.44, sz);
      depotGroup.add(bulb);
    }
  }

  hologramRing = new THREE.Mesh(new THREE.TorusGeometry(0.75, 0.028, 12, 64), ringMat);
  hologramRing.position.y = 3.7;
  hologramRing.rotation.x = Math.PI / 2;
  depotGroup.add(hologramRing);

  hologram = new THREE.Mesh(
    new THREE.ConeGeometry(0.42, 0.78, 24),
    new THREE.MeshStandardMaterial({
      color: 0x0d3940,
      emissive: 0x7ff0ff,
      emissiveIntensity: 1.1,
      roughness: 0.4,
      transparent: true,
      opacity: 0.92,
    })
  );
  hologram.position.y = 4.1;
  depotGroup.add(hologram);

  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(1.0, 1.7, 22, 32, 1, true),
    new THREE.MeshBasicMaterial({
      color: 0x4fe3f5,
      transparent: true,
      opacity: 0.05,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  beam.position.y = 11.5;
  depotGroup.add(beam);

  const lamp = new THREE.PointLight(0x7ff0ff, 10, 24, 2);
  lamp.position.y = 3;
  depotGroup.add(lamp);

  scene.add(depotGroup);
}

/* ---------------- инструмент в руках ---------------- */
let toolGroup;
let toolKick = 0;
let toolRings = [];

function buildTool() {
  toolGroup = new THREE.Group();
  toolGroup.position.set(0.38, -0.34, -0.62);

  const metal = new THREE.MeshStandardMaterial({ color: 0xdfe5ea, roughness: 0.3, metalness: 0.88 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x2a3040, roughness: 0.55, metalness: 0.5 });
  const accent = new THREE.MeshStandardMaterial({
    color: 0x12494f,
    emissive: 0x2fd0e0,
    emissiveIntensity: 0.55,
    roughness: 0.4,
    metalness: 0.2,
  });
  glowMats.push(accent);

  // корпус — скруглённая капсула
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.095, 0.34, 12, 32), metal);
  body.rotation.x = Math.PI / 2;
  body.castShadow = true;
  toolGroup.add(body);

  // раструб — округлый «колокол» (тело вращения)
  const bellProfile = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    bellProfile.push(new THREE.Vector2(0.105 + Math.pow(t, 1.9) * 0.062, t * 0.2));
  }
  const bell = new THREE.Mesh(new THREE.LatheGeometry(bellProfile, 40), metal);
  bell.rotation.x = -Math.PI / 2;
  bell.position.z = -0.24;
  bell.castShadow = true;
  toolGroup.add(bell);

  // скруглённая кромка раструба
  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.168, 0.022, 14, 44), metal);
  lip.position.z = -0.44;
  toolGroup.add(lip);

  // мягкое свечение в глубине раструба
  const glowDisc = new THREE.Mesh(
    new THREE.CircleGeometry(0.145, 36),
    new THREE.MeshStandardMaterial({
      color: 0x0d3b42,
      emissive: 0x2fd0e0,
      emissiveIntensity: 0.5,
      roughness: 0.6,
      side: THREE.DoubleSide,
    })
  );
  glowDisc.position.z = -0.4;
  toolGroup.add(glowDisc);

  // декоративные кольца
  for (let i = 0; i < 3; i++) {
    const r = new THREE.Mesh(new THREE.TorusGeometry(0.108 + i * 0.004, 0.012, 10, 32), accent);
    r.position.z = -0.14 + i * 0.08;
    toolRings.push(r);
    toolGroup.add(r);
  }

  // рукоять и хват — со скруглёнными рёбрами
  const handle = new THREE.Mesh(new RoundedBoxGeometry(0.085, 0.23, 0.11, 4, 0.035), dark);
  handle.position.set(0, -0.17, 0.1);
  handle.rotation.x = 0.2;
  toolGroup.add(handle);

  const grip = new THREE.Mesh(new RoundedBoxGeometry(0.08, 0.08, 0.2, 4, 0.03), dark);
  grip.position.set(0, 0.12, 0.14);
  toolGroup.add(grip);

  const tank = new THREE.Mesh(new THREE.CapsuleGeometry(0.07, 0.14, 10, 28), dark);
  tank.position.set(0.135, -0.02, 0.12);
  tank.rotation.x = Math.PI / 2;
  toolGroup.add(tank);

  const lamp = new THREE.PointLight(0xbfe9ff, 1.2, 18, 2);
  lamp.position.set(0, 0, -0.45);
  toolGroup.add(lamp);

  camera.add(toolGroup);
}

/* ---------------- частицы ---------------- */
const PARTICLE_COUNT = 380;
let particleGeo;
const particles = [];

function buildParticles() {
  const positions = new Float32Array(PARTICLE_COUNT * 3);
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    positions[i * 3 + 1] = -1000;
    particles.push({ alive: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), life: 0, max: 1 });
  }
  particleGeo = new THREE.BufferGeometry();
  particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

  const mat = new THREE.PointsMaterial({
    color: 0xe6d9bf,
    size: 0.15,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(particleGeo, mat);
  points.frustumCulled = false;
  scene.add(points);
}

function emitParticle(origin, spread = 0.7, speed = 1.3, up = 1.1) {
  const p = particles.find((x) => !x.alive);
  if (!p) return;
  p.alive = true;
  p.life = 0;
  p.max = 0.5 + Math.random() * 0.55;
  p.pos.copy(origin).add(
    new THREE.Vector3((Math.random() - 0.5) * spread, Math.random() * 0.35, (Math.random() - 0.5) * spread)
  );
  p.vel.set(
    (Math.random() - 0.5) * speed,
    up * (0.6 + Math.random()),
    (Math.random() - 0.5) * speed
  );
}

function updateParticles(dt) {
  const arr = particleGeo.attributes.position.array;
  const pull = new THREE.Vector3();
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
    pull.copy(camera.position).sub(p.pos).normalize().multiplyScalar(dt * 2.6);
    p.vel.add(pull);
    p.vel.y -= dt * 0.55;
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
let lastDenySound = 0;
let suckBuffer = null;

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

  if (!suckBuffer) {
    const size = Math.floor(actx.sampleRate * 0.1);
    suckBuffer = actx.createBuffer(1, size, actx.sampleRate);
    const data = suckBuffer.getChannelData(0);
    for (let i = 0; i < size; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / size);
  }

  const src = actx.createBufferSource();
  src.buffer = suckBuffer;
  const filter = actx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 1400;
  const g = actx.createGain();
  g.gain.value = 0.05;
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
let mapOpen = false;
let pointerLocked = false;
let lockBlocked = false;
let dragging = false;
let bobTime = 0;
let stepTimer = 0;

function inputActive() {
  return running && !shopOpen && !mapOpen && (pointerLocked || lockBlocked);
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

/* ---------------- поиск цели ---------------- */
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
  const s = 0.55 + 0.45 * frac;
  p.group.scale.set(s, 1, s);
  p.material.opacity = 0.18 + 0.78 * frac;
  if (p.material2) p.material2.opacity = 0.1 + 0.7 * frac;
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
  bagText.textContent = `${Math.ceil(bagTotal())} / ${capacity()}`;

  hudTimer += dt;
  if (hudTimer < 0.1) return;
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

/* ---------------- карта ---------------- */
const mapData = {
  worldSize: WORLD_SIZE,
  craters: CRATERS,
  depot: DEPOT_POS,
  player: { x: 0, z: 0, yaw: 0 },
  dust: [],
  garbage: [],
  range: 52,
};
let mapTimer = 0;

function collectMapData() {
  mapData.player.x = player.pos.x;
  mapData.player.z = player.pos.z;
  mapData.player.yaw = player.yaw;
  mapData.dust = dustPatches;
  mapData.garbage = garbageItems;
  return mapData;
}

function updateMinimap(dt) {
  mapTimer += dt;
  if (mapTimer < 0.1) return;
  mapTimer = 0;

  const data = collectMapData();
  if (running && !hud.classList.contains('hidden')) {
    drawRadar(minimapCanvas, data);
  }
  if (mapOpen) {
    drawFullMap(bigmapCanvas, data);
    const st = mapStats(data);
    mapStatsEl.innerHTML =
      `Пыль: <b>${st.dustLeft}/${st.dustTotal}</b> · ` +
      `Лом: <b>${st.scrapLeft}/${st.scrapTotal}</b> · ` +
      `Зачистка: <b>${progressPercent().toFixed(0)}%</b>`;
  }
}

function toggleMap(force) {
  const next = typeof force === 'boolean' ? force : !mapOpen;
  if (next === mapOpen) return;
  mapOpen = next;

  if (mapOpen) {
    bigmapScreen.classList.remove('hidden');
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    setPrompt('');
    mapTimer = 1;
    updateMinimap(0.1);
  } else {
    bigmapScreen.classList.add('hidden');
    if (running && !shopOpen) requestLock();
  }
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
      <svg class="icon shop-icon"><use href="#${u.icon}" /></svg>
      <div>
        <div class="name">${u.name} <span style="color:#8fa6b4;font-weight:500">— ур. ${level + 1}</span></div>
        <div class="desc">${u.desc}. Сейчас: <b style="color:#4fe3f5">${u.format(
      u.values[level]
    )}</b>${isMax ? '' : ` → <b style="color:#6ef0c0">${u.format(u.values[level + 1])}</b>`}</div>
        <div class="levels">${pips}</div>
      </div>
      <button class="buy ${isMax ? 'maxed' : ''}" ${isMax ? 'disabled' : canBuy ? '' : 'disabled'} data-id="${u.id}">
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
    if (mapOpen) toggleMap(false);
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
  winText.textContent = `Участок полностью очищен! Награда: +${ZONE_BONUS} ₡. Прокачайте снаряжение в мастерской и продолжайте зачистку.`;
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

  player.vel.y -= 9.2 * dt;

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

  const dCenter = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  if (dCenter < 1.85) {
    const k = 1.85 / Math.max(dCenter, 0.001);
    player.pos.x *= k;
    player.pos.z *= k;
  }

  const ground = heightAt(player.pos.x, player.pos.z);
  if (player.pos.y <= ground) {
    player.pos.y = ground;
    player.vel.y = 0;
    player.onGround = true;
  }

  const planarSpeed = Math.hypot(player.vel.x, player.vel.z);
  if (player.onGround && planarSpeed > 0.4) {
    bobTime += dt * (sprinting ? 13 : 9);
    stepTimer += dt;
    if (stepTimer > 0.34) {
      stepTimer = 0;
      emitParticle(
        new THREE.Vector3(player.pos.x, ground + 0.1, player.pos.z),
        0.35,
        0.5,
        0.55
      );
    }
  }
  const bob = Math.sin(bobTime) * 0.05 * clamp(planarSpeed / speed, 0, 1);
  const sway = Math.cos(bobTime * 0.5) * 0.03 * clamp(planarSpeed / speed, 0, 1);

  camera.position.set(player.pos.x + sway, player.pos.y + player.eyeHeight + bob, player.pos.z);
  camera.rotation.set(player.pitch, player.yaw, 0);

  toolKick = lerp(toolKick, 0, 1 - Math.exp(-dt * 9));
  toolGroup.position.set(
    0.38 + Math.sin(bobTime * 0.5) * 0.012,
    -0.34 + Math.sin(bobTime) * 0.012,
    -0.6 + toolKick
  );
  toolGroup.rotation.z = Math.sin(bobTime * 0.5) * 0.03;
}

/* ---------------- уборка ---------------- */
function updateCleaning(dt) {
  const target = inputActive() && !state.finished ? findTarget() : null;
  crosshair.classList.toggle('active', !!target);

  let promptText = '';
  const distToDepot = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  const bagFull = bagTotal() >= capacity() - 0.001;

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
      promptText = 'Пункт приёма пуст — найдите пыль и мусор (карта: M)';
    }
  } else if (bagFull && target) {
    promptText = 'Рюкзак полон! Отнесите мусор на базу (голубой луч)';
  } else if (target) {
    promptText =
      target.kind === 'dust'
        ? 'ЛКМ — убрать пыль'
        : `ЛКМ — всосать лом (+${target.ref.value} ед.)`;
  }

  setPrompt(promptText);

  if (!inputActive() || !target || !mouseDown) return;

  if (target.kind === 'dust') {
    if (bagTotal() >= capacity() - 0.001) {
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

    if (Math.random() < 0.6) emitParticle(target.ref.group.position, 0.9, 1.2, 1.3);
    if (target.ref.amount <= 0.02) {
      target.ref.alive = false;
      target.ref.group.visible = false;
      checkZoneComplete();
    }
  } else {
    const g = target.ref;
    // блокируем только когда рюкзак реально полон:
    // иначе он «застревал» на 59 из 60 и ничего не всасывалось
    if (bagTotal() >= capacity() - 0.001) {
      sfxDeny();
      return;
    }
    g.progress += dt / 0.7;
    g.lift = Math.min(1, g.lift + dt * 3);
    const holdPoint = new THREE.Vector3(0, 0, -1.15).applyQuaternion(camera.quaternion).add(camera.position);
    g.mesh.position.lerp(holdPoint, 1 - Math.exp(-dt * 9));
    g.mesh.rotation.y += dt * 12;
    g.mesh.scale.setScalar(Math.max(0.05, 1 - g.progress * 0.9));
    sfxSuck();
    if (Math.random() < 0.7) emitParticle(g.mesh.position, 0.5, 1.6, 1.5);

    if (g.progress >= 1) {
      g.alive = false;
      g.mesh.visible = false;
      state.bagGarbage += g.value;
      showBanner(`+${g.value} ед. лома`, 900);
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
  const t = clock.elapsedTime;

  updatePlayer(dt);
  updateCleaning(dt);
  updateParticles(dt);
  updateHUD(dt);
  updateMinimap(dt);

  // анимации мира
  hologram.rotation.y += dt * 1.3;
  hologram.position.y = 4.1 + Math.sin(t * 1.8) * 0.13;
  hologramRing.rotation.z += dt * 0.9;

  for (let i = 0; i < toolRings.length; i++) {
    toolRings[i].rotation.z += dt * (1.2 + i * 0.4);
  }

  for (const g of garbageItems) {
    if (!g.alive) continue;
    if (g.progress === 0) {
      g.mesh.rotation.y += dt * 0.45;
      g.mesh.position.y = g.baseY + Math.sin(t * 1.4 + g.id) * 0.06;
    }
  }

  autosaveTimer += dt;
  if (autosaveTimer > 8) {
    autosaveTimer = 0;
    save();
  }

  if (composer) {
    try {
      composer.render();
    } catch (err) {
      // если пост-обработка не завелась — рисуем напрямую
      composer = null;
      renderer.render(scene, camera);
    }
  } else {
    renderer.render(scene, camera);
  }
}

/* ---------------- события ---------------- */
function onResize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  if (composer) {
    composer.setSize(w, h);
    if (bloomPass) bloomPass.setSize(w, h);
  }
}
window.addEventListener('resize', onResize);

document.addEventListener('mousemove', (e) => {
  if (!running || shopOpen || mapOpen) return;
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
  if (!pointerLocked && !shopOpen && !mapOpen && !state.finished) {
    pauseScreen.classList.remove('hidden');
  } else {
    pauseScreen.classList.add('hidden');
  }
});

document.addEventListener('pointerlockerror', () => {
  lockBlocked = true;
  pointerLocked = false;
  pauseScreen.classList.add('hidden');
  showBanner('Мышь без захвата: зажмите ЛКМ и ведите, чтобы осмотреться', 5200);
});

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !running || shopOpen || mapOpen) return;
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
  if (running && !shopOpen && !mapOpen && !lockBlocked && document.pointerLockElement !== canvas && !state.finished) {
    requestLock();
  }
});

pauseScreen.addEventListener('click', () => {
  if (lockBlocked) {
    pauseScreen.classList.add('hidden');
    return;
  }
  if (running) requestLock();
});

document.getElementById('btn-map-open').addEventListener('click', () => {
  if (running) toggleMap(true);
});
document.getElementById('btn-map-close').addEventListener('click', () => toggleMap(false));

document.addEventListener('keydown', (e) => {
  if (e.code === 'KeyM' && running && !shopOpen) {
    e.preventDefault();
    toggleMap();
    return;
  }

  if (e.code === 'Escape') {
    if (mapOpen) {
      toggleMap(false);
      return;
    }
    if (lockBlocked && running) {
      pauseScreen.classList.remove('hidden');
      return;
    }
  }

  if (e.code === 'Tab') {
    e.preventDefault();
    if (running && !state.finished) toggleShop();
    return;
  }

  if (e.code === 'Space') e.preventDefault();

  if (e.code === 'KeyE' && running && !shopOpen && !mapOpen) {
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
  bigmapScreen.classList.add('hidden');
  shopScreen.classList.add('hidden');
  pauseScreen.classList.add('hidden');
  mapOpen = false;
  shopOpen = false;
  hud.classList.remove('hidden');
  running = true;
  player.pos.set(6, 0, 16);
  player.pos.y = heightAt(player.pos.x, player.pos.z);
  player.vel.set(0, 0, 0);
  player.yaw = 0.357;
  player.pitch = -0.08;
  requestLock();
  updateHUD(1);
  updateMinimap(1);
  if (!state.finished) {
    showBanner('Пункт приёма — голубой луч рядом. Карта участка — клавиша M', 5200);
  }
}

document.getElementById('btn-start').addEventListener('click', () => startGame(false));
document.getElementById('btn-reset').addEventListener('click', () => {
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
    g.mesh.position.set(g.x, g.baseY, g.z);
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
buildMountains();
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
