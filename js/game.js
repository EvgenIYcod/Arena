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
   Вся поверхность Луны покрыта грязью, 3 инструмента,
   прокачка, экономика, мини-карта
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

const SAVE_KEY = 'moon-cleanup-save-v4';
const WORLD_SIZE = 140;
const DIRT_RES = 256;              // сетка грязи (ячеек по стороне)
const DIRT_TEX = 768;              // разрешение текстуры грязи
const CELL_SIZE = WORLD_SIZE / DIRT_RES;
const CELL_AREA = CELL_SIZE * CELL_SIZE;
const CELLS_PER_UNIT = 4;          // 4 ячейки грязи = 1 единица рюкзака
const HALF = WORLD_SIZE / 2;

/* ---------------- конфиг ---------------- */
const TOOL = {
  names: ['Щётка', 'Пылесос', 'Плазма-очиститель'],
  icons: ['ic-brush', 'ic-vacuum', 'ic-plasma'],
  radius: [1.7, 1.9, 2.1, 2.5, 2.8, 3.1, 3.7, 4.2, 4.7],
  power: [22, 28, 35, 45, 58, 72, 95, 120, 150],
  costs: [0, 500, 900, 1400, 2000, 2700, 3600, 4600, 5800],
};

const BAG = {
  values: [100, 160, 240, 340, 460],
  costs: [0, 700, 1400, 2300, 3400],
};

const BOOTS = {
  values: [5.4, 6.2, 7.0, 7.8],
  costs: [0, 500, 1100, 1900],
};

const PRICE = 6;                   // ₡ за единицу грязи
const DEPOT_POS = { x: 0, z: 0 };
const DEPOT_RADIUS = 4.6;

/* сектора участка */
const SECTORS = 8;                                  // 8 × 8 = 64 секции
const SECTOR_SIZE = WORLD_SIZE / SECTORS;           // 17.5 м
const SECTOR_BONUS = 150;                           // ₡ за полностью вычищенный сектор
const SECTOR_DONE_EPS = 0.995;

/* ---------------- состояние ---------------- */
const state = {
  money: 0,
  bag: 0,
  toolLevel: 0,
  bagLevel: 0,
  bootsLevel: 0,
  sectors: new Array(SECTORS * SECTORS).fill(false),
};

const capacity = () => BAG.values[state.bagLevel];
const toolTier = (lvl = state.toolLevel) => (lvl < 3 ? 0 : lvl < 6 ? 1 : 2);
const toolRadius = () => TOOL.radius[state.toolLevel];
const toolPower = () => TOOL.power[state.toolLevel];

/* ---------------- DOM ---------------- */
const canvas = document.getElementById('scene');
const hud = document.getElementById('hud');
const startScreen = document.getElementById('start');
const pauseScreen = document.getElementById('pause');
const shopScreen = document.getElementById('shop');
const shopList = document.getElementById('shop-list');
const shopMoney = document.getElementById('shop-money');
const promptEl = document.getElementById('prompt');
const crosshair = document.getElementById('crosshair');
const bannerEl = document.getElementById('banner');
const moneyEl = document.getElementById('money');
const progressEl = document.getElementById('progress');
const progressFill = document.getElementById('progress-fill');
const bagFill = document.getElementById('bag-fill');
const bagText = document.getElementById('bag-text');
const toolNameEl = document.getElementById('tool-name');
const sectorEl = document.getElementById('sector');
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
scene.fog = new THREE.Fog(0x1a2440, 62, 190);

const camera = new THREE.PerspectiveCamera(74, window.innerWidth / window.innerHeight, 0.05, 1600);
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
  bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.28, 0.55, 0.95);
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());
} catch (err) {
  composer = null;
}

/* ---------------- окружение ---------------- */
try {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.06);
  scene.environment = envRT.texture;
  if ('environmentIntensity' in scene) scene.environmentIntensity = 0.35;
  pmrem.dispose();
} catch (_) {}

/* ---------------- свет ---------------- */
const sun = new THREE.DirectionalLight(0xfff0d6, 3.1);
sun.position.set(52, 72, 34);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 260;
sun.shadow.camera.left = -70;
sun.shadow.camera.right = 70;
sun.shadow.camera.top = 70;
sun.shadow.camera.bottom = -70;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.035;
scene.add(sun);
scene.add(sun.target);

const rimLight = new THREE.DirectionalLight(0x6f8cff, 0.85);
rimLight.position.set(-50, 35, -60);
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
  for (let i = 0; i < 70; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const r = 8 + rand() * 26;
    ctx.fillStyle = `rgba(255,255,255,${0.05 + rand() * 0.18})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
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
  const domeRadius = 760;
  const geo = new THREE.SphereGeometry(domeRadius, 32, 20);
  const pos = geo.attributes.position;
  const colors = [];
  const zenith = new THREE.Color(0x04060e);
  const middle = new THREE.Color(0x151d3c);
  const horizon = new THREE.Color(0x2a3564);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const t = clamp((pos.getY(i) / domeRadius + 1) / 2, 0, 1);
    if (t < 0.52) tmp.copy(horizon).lerp(middle, t / 0.52);
    else tmp.copy(middle).lerp(zenith, (t - 0.52) / 0.48);
    colors.push(tmp.r, tmp.g, tmp.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

  const dome = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false })
  );
  dome.renderOrder = -3;
  scene.add(dome);

  const layers = [
    { count: 1800, size: 1.3, opacity: 0.85, radius: [560, 700] },
    { count: 340, size: 2.6, opacity: 0.95, radius: [520, 660] },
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
    const pts = new THREE.Points(
      g,
      new THREE.PointsMaterial({
        color: 0xffffff,
        size: layer.size,
        sizeAttenuation: false,
        transparent: true,
        opacity: layer.opacity,
        depthWrite: false,
        fog: false,
      })
    );
    pts.renderOrder = -2;
    scene.add(pts);
  }

  const nebulaTex = makeGlowTexture('rgba(150,120,255,0.5)', 'rgba(90,70,190,0.16)');
  const nebulaTex2 = makeGlowTexture('rgba(90,210,255,0.4)', 'rgba(30,110,190,0.14)');
  const nrand = mulberry32(1212);
  for (let i = 0; i < 9; i++) {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: i % 2 ? nebulaTex : nebulaTex2,
        blending: THREE.AdditiveBlending,
        transparent: true,
        opacity: 0.32 + nrand() * 0.25,
        depthWrite: false,
        fog: false,
      })
    );
    const theta = nrand() * Math.PI * 2;
    const phi = Math.acos(0.25 + nrand() * 0.7);
    const r = 540;
    sprite.position.set(
      Math.sin(phi) * Math.cos(theta) * r,
      Math.cos(phi) * r * 0.7,
      Math.sin(phi) * Math.sin(theta) * r
    );
    const s = 180 + nrand() * 280;
    sprite.scale.set(s, s * (0.5 + nrand() * 0.5), 1);
    scene.add(sprite);
  }

  const earth = new THREE.Mesh(
    new THREE.SphereGeometry(19, 48, 48),
    new THREE.MeshBasicMaterial({ map: makeEarthTexture(), fog: false })
  );
  earth.position.set(-170, 110, -230);
  scene.add(earth);

  const atmo = new THREE.Mesh(
    new THREE.SphereGeometry(21, 32, 32),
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

  const sunGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: makeGlowTexture('rgba(255,255,245,1)', 'rgba(255,220,150,0.35)'),
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      fog: false,
    })
  );
  sunGlow.position.set(330, 460, 220);
  sunGlow.scale.set(160, 160, 1);
  scene.add(sunGlow);
}

/* ---------------- рельеф ---------------- */
const CRATERS = [];
{
  const rand = mulberry32(4242);
  let guard = 0;
  while (CRATERS.length < 10 && guard++ < 500) {
    const angle = rand() * Math.PI * 2;
    const dist = 16 + rand() * 40;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const r = 5 + rand() * 6;
    if (Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z) < r + 11) continue;
    if (CRATERS.some((c) => Math.hypot(c.x - x, c.z - z) < c.r + r + 2.5)) continue;
    CRATERS.push({ x, z, r, depth: 1.1 + rand() * 1.7 });
  }
}

function heightAt(x, z) {
  let h =
    Math.sin(x * 0.05) * 1.15 +
    Math.cos(z * 0.055) * 1.0 +
    Math.sin((x + z) * 0.032) * 1.5 +
    Math.sin(x * 0.13) * Math.cos(z * 0.11) * 0.3 +
    Math.sin(x * 0.34 + z * 0.24) * 0.12 +
    Math.cos(z * 0.3 - x * 0.21) * 0.1;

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
  const flat = clamp((dDepot - 7) / 14, 0, 1);
  return h * flat;
}

let terrainGeo = null;

function buildTerrain() {
  const segments = 170;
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
  terrainGeo = geo;

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.03,
    envMapIntensity: 0.35,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // камешки
  const rockGeo = new THREE.SphereGeometry(0.26, 14, 10);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x8b857c, roughness: 0.92 });
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, 380);
  const dummy = new THREE.Object3D();
  const rr = mulberry32(555);
  for (let i = 0; i < 380; i++) {
    const a = rr() * Math.PI * 2;
    const d = 4 + Math.sqrt(rr()) * 64;
    const x = Math.cos(a) * d;
    const z = Math.sin(a) * d;
    dummy.position.set(x, heightAt(x, z) + 0.03, z);
    dummy.rotation.set(rr() * 3, rr() * 3, rr() * 3);
    dummy.scale.set(0.5 + rr() * 1.7, 0.4 + rr() * 1.2, 0.5 + rr() * 1.7);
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

  const geo = new THREE.LatheGeometry(profile, 30);
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  const sa = rand() * 12;
  const sb = rand() * 12;

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const hf = clamp(v.y / height, 0, 1);
    const ridge =
      Math.sin(v.x * 0.3 + sa) * Math.cos(v.z * 0.26 + sb) * 0.15 +
      Math.sin(v.x * 0.1 + v.z * 0.13 + sa) * 0.11;
    const k = 1 + ridge * (1 - hf * 0.5);
    pos.setXYZ(i, v.x * k, v.y + Math.sin(v.x * 0.24 + sb) * (1 - hf) * 0.9, v.z * k);
  }
  geo.computeVertexNormals();
  return geo;
}

function buildMountains() {
  const rand = mulberry32(818);

  const farGround = new THREE.Mesh(
    new THREE.CircleGeometry(420, 64),
    new THREE.MeshStandardMaterial({ color: 0x333a4d, roughness: 1, metalness: 0 })
  );
  farGround.rotation.x = -Math.PI / 2;
  farGround.position.y = -6;
  scene.add(farGround);

  const nearMat = new THREE.MeshStandardMaterial({ color: 0x464f66, roughness: 0.95, metalness: 0.06 });
  const farMat = new THREE.MeshStandardMaterial({ color: 0x39415a, roughness: 0.98, metalness: 0.03 });

  const clusters = 12;
  for (let c = 0; c < clusters; c++) {
    const baseAngle = (c / clusters) * Math.PI * 2 + rand() * 0.22;
    const baseDist = 78 + rand() * 22;
    const peaks = 3 + Math.floor(rand() * 3);

    for (let p = 0; p < peaks; p++) {
      const angle = baseAngle + (rand() - 0.5) * 0.3;
      const dist = baseDist + (rand() - 0.5) * 18;
      const height = 12 + rand() * 24;
      const radius = 10 + rand() * 15;
      const mesh = new THREE.Mesh(makeMountainGeometry(height, radius, rand), dist < 88 ? nearMat : farMat);
      mesh.position.set(Math.cos(angle) * dist, -4.5, Math.sin(angle) * dist);
      mesh.rotation.y = rand() * Math.PI * 2;
      scene.add(mesh);
    }
  }
}

/* ---------------- СЕКТОРА ---------------- */
const CELLS_PS = DIRT_RES / SECTORS;
const CELLS_PER_SECTOR = CELLS_PS * CELLS_PS;
const sectorDirt = new Float32Array(SECTORS * SECTORS);
const sectorStats = new Float32Array(SECTORS * SECTORS);
let statsTimer = 0;

let sectorLinesMesh = null;
let sectorBorderMesh = null;
let sectorHighlight = null;
let highlightSector = -1;

function sectorOf(x, z) {
  const sx = clamp(Math.floor((x + HALF) / SECTOR_SIZE), 0, SECTORS - 1);
  const sz = clamp(Math.floor((z + HALF) / SECTOR_SIZE), 0, SECTORS - 1);
  return sz * SECTORS + sx;
}

function sectorName(i) {
  const sx = i % SECTORS;
  const sz = Math.floor(i / SECTORS);
  return `${String.fromCharCode(65 + sx)}-${sz + 1}`;
}

function sectorProgress(i) {
  return 1 - sectorDirt[i] / CELLS_PER_SECTOR;
}

function computeSectorStats() {
  sectorDirt.fill(0);
  for (let iz = 0; iz < DIRT_RES; iz++) {
    const base = Math.floor(iz / CELLS_PS) * SECTORS;
    const rowOff = iz * DIRT_RES;
    for (let ix = 0; ix < DIRT_RES; ix++) {
      sectorDirt[base + Math.floor(ix / CELLS_PS)] += dirt[rowOff + ix];
    }
  }
  for (let i = 0; i < sectorStats.length; i++) {
    sectorStats[i] = 1 - sectorDirt[i] / CELLS_PER_SECTOR;
  }
}

/* полоса по рельефу: от (x1,z1) до (x2,z2), ширина w */
function pushRibbon(arr, x1, z1, x2, z2, w, lift) {
  const len = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.max(2, Math.ceil(len / 2));
  const nx = (-(z2 - z1) / len) * (w / 2);
  const nz = ((x2 - x1) / len) * (w / 2);

  let prevL = null;
  let prevR = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x1 + (x2 - x1) * t;
    const z = z1 + (z2 - z1) * t;
    const y = heightAt(x, z) + lift;
    const L = [x - nx, y, z - nz];
    const R = [x + nx, y, z + nz];
    if (prevL) {
      arr.push(...prevL, ...prevR, ...R);
      arr.push(...prevL, ...R, ...L);
    }
    prevL = L;
    prevR = R;
  }
}

function ribbonMesh(segments, color, opacity, lift) {
  const arr = [];
  for (const seg of segments) pushRibbon(arr, seg[0], seg[1], seg[2], seg[3], seg[4] || 0.14, lift);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 2;
  return mesh;
}

function buildSectorLines() {
  const inner = [];
  for (let i = 1; i < SECTORS; i++) {
    const p = -HALF + i * SECTOR_SIZE;
    inner.push([p, -HALF, p, HALF]);
    inner.push([-HALF, p, HALF, p]);
  }
  sectorLinesMesh = ribbonMesh(inner, 0x4fe3f5, 0.2, 0.075);
  scene.add(sectorLinesMesh);

  const border = [
    [-HALF, -HALF, HALF, -HALF],
    [HALF, -HALF, HALF, HALF],
    [HALF, HALF, -HALF, HALF],
    [-HALF, HALF, -HALF, -HALF],
  ];
  sectorBorderMesh = ribbonMesh(border, 0x6ff0ff, 0.42, 0.08);
  scene.add(sectorBorderMesh);
}

function rebuildSectorHighlight(sx, sz) {
  const idx = sz * SECTORS + sx;
  if (idx === highlightSector) return;
  highlightSector = idx;

  if (sectorHighlight) {
    scene.remove(sectorHighlight);
    sectorHighlight.geometry.dispose();
    sectorHighlight.material.dispose();
    sectorHighlight = null;
  }

  const x0 = -HALF + sx * SECTOR_SIZE;
  const x1 = x0 + SECTOR_SIZE;
  const z0 = -HALF + sz * SECTOR_SIZE;
  const z1 = z0 + SECTOR_SIZE;
  const segs = [
    [x0, z0, x1, z0, 0.16],
    [x1, z0, x1, z1, 0.16],
    [x1, z1, x0, z1, 0.16],
    [x0, z1, x0, z0, 0.16],
  ];
  sectorHighlight = ribbonMesh(segs, 0x9ff6ff, 0.62, 0.095);
  scene.add(sectorHighlight);
}

function claimSectors() {
  for (let i = 0; i < sectorStats.length; i++) {
    if (state.sectors[i]) continue;
    if (sectorStats[i] < SECTOR_DONE_EPS) continue;
    state.sectors[i] = true;
    state.money += SECTOR_BONUS;
    sfxSectorDone();
    showBanner(`Сектор ${sectorName(i)} вычищен! +${SECTOR_BONUS} ₡`, 3000);
    save();
  }
}

/* ---------------- ГРЯЗЬ ПО ВСЕЙ ПОВЕРХНОСТИ ---------------- */
const dirt = new Float32Array(DIRT_RES * DIRT_RES).fill(1);
const DIRT_TOTAL = dirt.length;
let dirtRemaining = DIRT_TOTAL;
let dirtBaseCanvas = null;
let dirtCanvas = null;
let dirtCtx = null;
let maskCanvas = null;
let maskCtx = null;
let maskImage = null;
let dirtTexture = null;
let dirtMesh = null;
let dirtDirty = true;
let dirtUploadTimer = 0;

function buildDirt() {
  dirtBaseCanvas = document.createElement('canvas');
  dirtBaseCanvas.width = dirtBaseCanvas.height = DIRT_TEX;
  const bctx = dirtBaseCanvas.getContext('2d');

  bctx.fillStyle = '#6a5b43';
  bctx.fillRect(0, 0, DIRT_TEX, DIRT_TEX);

  const rand = mulberry32(2024);
  for (let i = 0; i < 1100; i++) {
    const x = rand() * DIRT_TEX;
    const y = rand() * DIRT_TEX;
    const r = 6 + rand() * 44;
    const g = bctx.createRadialGradient(x, y, 0, x, y, r);
    if (rand() > 0.5) {
      g.addColorStop(0, 'rgba(72,60,44,0.45)');
      g.addColorStop(1, 'rgba(72,60,44,0)');
    } else {
      g.addColorStop(0, 'rgba(146,128,98,0.4)');
      g.addColorStop(1, 'rgba(146,128,98,0)');
    }
    bctx.fillStyle = g;
    bctx.beginPath();
    bctx.arc(x, y, r, 0, Math.PI * 2);
    bctx.fill();
  }

  for (let i = 0; i < 3000; i++) {
    const x = rand() * DIRT_TEX;
    const y = rand() * DIRT_TEX;
    const s = 1 + rand() * 2.6;
    bctx.fillStyle = rand() > 0.5 ? 'rgba(52,43,31,0.55)' : 'rgba(166,148,116,0.45)';
    bctx.fillRect(x, y, s, s);
  }

  dirtCanvas = document.createElement('canvas');
  dirtCanvas.width = dirtCanvas.height = DIRT_TEX;
  dirtCtx = dirtCanvas.getContext('2d');

  maskCanvas = document.createElement('canvas');
  maskCanvas.width = maskCanvas.height = DIRT_RES;
  maskCtx = maskCanvas.getContext('2d');
  maskImage = maskCtx.createImageData(DIRT_RES, DIRT_RES);

  dirtTexture = new THREE.CanvasTexture(dirtCanvas);
  dirtTexture.colorSpace = THREE.SRGBColorSpace;
  dirtTexture.anisotropy = 4;

  const mat = new THREE.MeshStandardMaterial({
    map: dirtTexture,
    transparent: true,
    roughness: 1,
    metalness: 0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  dirtMesh = new THREE.Mesh(terrainGeo, mat);
  dirtMesh.position.y = 0.035;
  dirtMesh.receiveShadow = true;
  dirtMesh.renderOrder = 1;
  scene.add(dirtMesh);

  updateDirtTexture();
}

function updateDirtTexture() {
  const data = maskImage.data;
  for (let i = 0; i < DIRT_TOTAL; i++) {
    data[i * 4 + 3] = dirt[i] * 255;
  }
  maskCtx.putImageData(maskImage, 0, 0);

  dirtCtx.clearRect(0, 0, DIRT_TEX, DIRT_TEX);
  dirtCtx.globalCompositeOperation = 'source-over';
  dirtCtx.drawImage(dirtBaseCanvas, 0, 0);
  dirtCtx.globalCompositeOperation = 'destination-in';
  dirtCtx.imageSmoothingEnabled = true;
  dirtCtx.drawImage(maskCanvas, 0, 0, DIRT_TEX, DIRT_TEX);
  dirtCtx.globalCompositeOperation = 'source-over';

  dirtTexture.needsUpdate = true;
  dirtDirty = false;
}

/* Очистка круга вокруг точки. Возвращает, сколько грязи убрано (в ячейках) */
function cleanGround(px, pz, dt, maxUnits) {
  const radius = toolRadius();
  const radiusCells = radius / CELL_SIZE;
  const spread = Math.ceil(radiusCells);
  const cx = Math.floor((px + HALF) / CELL_SIZE);
  const cz = Math.floor((pz + HALF) / CELL_SIZE);
  const idxs = [];

  for (let iz = cz - spread; iz <= cz + spread; iz++) {
    if (iz < 0 || iz >= DIRT_RES) continue;
    for (let ix = cx - spread; ix <= cx + spread; ix++) {
      if (ix < 0 || ix >= DIRT_RES) continue;
      const dx = (ix + 0.5) * CELL_SIZE - HALF - px;
      const dz = (iz + 0.5) * CELL_SIZE - HALF - pz;
      if (dx * dx + dz * dz > radius * radius) continue;
      const i = iz * DIRT_RES + ix;
      if (dirt[i] > 0.002) idxs.push(i);
    }
  }
  if (!idxs.length) return 0;

  // сколько ячеек можем убрать за этот кадр (и сколько влезет в рюкзак)
  let power = toolPower() * dt;
  if (typeof maxUnits === 'number') power = Math.min(power, maxUnits * CELLS_PER_UNIT);
  if (power <= 0) return 0;

  const per = power / idxs.length;
  let removed = 0;
  for (const i of idxs) {
    const take = Math.min(dirt[i], per);
    if (take <= 0) continue;
    dirt[i] -= take;
    removed += take;
    if (dirt[i] <= 0.002) dirt[i] = 0;
  }

  if (removed > 0) {
    dirtRemaining -= removed;
    dirtDirty = true;
  }
  return removed;
}

function cleanedArea() {
  return (DIRT_TOTAL - dirtRemaining) * CELL_AREA;
}

function cleanedPercent() {
  return clamp((1 - dirtRemaining / DIRT_TOTAL) * 100, 0, 100);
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
      deformedRockGeometry(0.5),
      new THREE.MeshStandardMaterial({ color: 0x6d6a64, roughness: 0.9, metalness: 0.12 })
    );
    rock.castShadow = true;
    rock.receiveShadow = true;
    group.add(rock);
  } else if (type === 'barrel') {
    const paint = metalMat(0xc0502f, 0.38, 0.55);
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.9, 32), paint);
    body.castShadow = true;
    group.add(body);

    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 28, 14, 0, Math.PI * 2, 0, Math.PI / 2),
      paint
    );
    dome.scale.y = 0.55;
    dome.position.y = 0.45;
    group.add(dome);

    const ringMat = metalMat(0xdfe3e8, 0.26, 0.92);
    for (const y of [-0.28, 0, 0.28]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.327, 0.03, 12, 32), ringMat);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = y;
      group.add(ring);
    }

    const stripe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.323, 0.323, 0.1, 32),
      new THREE.MeshStandardMaterial({ color: 0x3a2a10, emissive: 0xffb545, emissiveIntensity: 0.45, roughness: 0.5 })
    );
    stripe.position.y = 0.14;
    group.add(stripe);
  } else if (type === 'panel') {
    const frame = new THREE.Mesh(new RoundedBoxGeometry(1.1, 0.08, 0.72, 3, 0.035), metalMat(0xb9c2cc, 0.3, 0.9));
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
        const cell = new THREE.Mesh(new RoundedBoxGeometry(0.3, 0.05, 0.28, 2, 0.018), cellMat);
        cell.position.set(cx * 0.33, 0.05, cz * 0.17);
        group.add(cell);
      }
    }
    group.rotation.z = 0.14;
  } else if (type === 'canister') {
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.23, 0.48, 14, 30), metalMat(0x2f8f6f, 0.42, 0.5));
    body.castShadow = true;
    group.add(body);

    const capMat = metalMat(0xd8d2c4, 0.26, 0.9);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 0.11, 22), capMat);
    neck.position.y = 0.47;
    group.add(neck);

    const valve = new THREE.Mesh(new THREE.SphereGeometry(0.08, 18, 12), capMat);
    valve.position.y = 0.53;
    group.add(valve);

    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.236, 0.236, 0.11, 28),
      new THREE.MeshStandardMaterial({ color: 0x0f3a2c, emissive: 0x4dffc4, emissiveIntensity: 0.45, roughness: 0.45 })
    );
    group.add(band);
  } else if (type === 'crate') {
    const box = new THREE.Mesh(new RoundedBoxGeometry(0.82, 0.66, 0.82, 5, 0.09), metalMat(0x6a6f7a, 0.62, 0.45));
    box.castShadow = true;
    box.receiveShadow = true;
    group.add(box);

    const beamMat = metalMat(0x9aa4b2, 0.34, 0.85);
    for (const x of [-0.4, 0.4]) {
      for (const z of [-0.4, 0.4]) {
        const beam = new THREE.Mesh(new RoundedBoxGeometry(0.08, 0.7, 0.08, 2, 0.028), beamMat);
        beam.position.set(x, 0, z);
        group.add(beam);
      }
    }

    const plate = new THREE.Mesh(
      new RoundedBoxGeometry(0.38, 0.14, 0.05, 2, 0.02),
      new THREE.MeshStandardMaterial({ color: 0x2a1608, emissive: 0xffc95c, emissiveIntensity: 0.5, roughness: 0.5 })
    );
    plate.position.set(0, 0.09, 0.42);
    group.add(plate);
  } else {
    const pipe = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.14, 18, 36), metalMat(0x8a8f98, 0.28, 0.92));
    pipe.castShadow = true;
    group.add(pipe);

    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.19, 14, 36), metalMat(0x3f7f9e, 0.45, 0.65));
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
  const junkMat = metalMat(0x7d838d, 0.5, 0.8);

  for (let i = 0; i < count; i++) {
    const spec = GARBAGE_TYPES[i % GARBAGE_TYPES.length];
    const angle = rand() * Math.PI * 2;
    const dist = 9 + Math.sqrt(rand()) * 52;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;

    const group = new THREE.Group();
    group.add(makeGarbageMesh(spec.type));

    const bits = 3 + Math.floor(rand() * 4);
    for (let k = 0; k < bits; k++) {
      const ba = rand() * Math.PI * 2;
      const br = 0.6 + rand() * 1.0;
      const bit = new THREE.Mesh(
        rand() > 0.5
          ? new THREE.BoxGeometry(0.11 + rand() * 0.2, 0.05 + rand() * 0.1, 0.11 + rand() * 0.18)
          : new THREE.CylinderGeometry(0.05 + rand() * 0.05, 0.06 + rand() * 0.05, 0.18 + rand() * 0.26, 6),
        junkMat
      );
      bit.position.set(Math.cos(ba) * br, 0.05 + rand() * 0.07, Math.sin(ba) * br);
      bit.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      bit.castShadow = true;
      group.add(bit);
    }

    const y = heightAt(x, z) + 0.45;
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

  const pad = new THREE.Mesh(
    new THREE.CylinderGeometry(3.4, 3.62, 0.34, 64),
    new THREE.MeshStandardMaterial({ color: 0x2b3140, roughness: 0.62, metalness: 0.55 })
  );
  pad.position.y = 0.17;
  pad.receiveShadow = true;
  pad.castShadow = true;
  depotGroup.add(pad);

  const padTop = new THREE.Mesh(
    new THREE.CylinderGeometry(3.0, 3.0, 0.08, 64),
    new THREE.MeshStandardMaterial({ color: 0x1c2333, roughness: 0.45, metalness: 0.7 })
  );
  padTop.position.y = 0.36;
  depotGroup.add(padTop);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x0a2a30,
    emissive: 0x4fe3f5,
    emissiveIntensity: 1.35,
    roughness: 0.35,
    metalness: 0.2,
  });
  glowMats.push(ringMat);

  const ring = new THREE.Mesh(new THREE.TorusGeometry(3.12, 0.07, 14, 90), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.4;
  depotGroup.add(ring);

  const ring2 = new THREE.Mesh(new THREE.TorusGeometry(2.0, 0.04, 12, 72), ringMat);
  ring2.rotation.x = -Math.PI / 2;
  ring2.position.y = 0.4;
  depotGroup.add(ring2);

  const container = new THREE.Mesh(
    new RoundedBoxGeometry(1.95, 1.7, 1.95, 5, 0.16),
    new THREE.MeshStandardMaterial({ color: 0x3c4557, roughness: 0.48, metalness: 0.68 })
  );
  container.position.y = 1.2;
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

  const stripe = new THREE.Mesh(new RoundedBoxGeometry(2.0, 0.11, 2.0, 3, 0.05), stripeMat);
  stripe.position.y = 1.63;
  depotGroup.add(stripe);

  const lid = new THREE.Mesh(
    new RoundedBoxGeometry(2.16, 0.2, 2.16, 4, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x4f5a6d, roughness: 0.4, metalness: 0.78 })
  );
  lid.position.y = 2.1;
  lid.castShadow = true;
  depotGroup.add(lid);

  const lightMat = new THREE.MeshStandardMaterial({
    color: 0x0b3a44,
    emissive: 0x7ff0ff,
    emissiveIntensity: 1.5,
    roughness: 0.4,
  });
  glowMats.push(lightMat);
  for (const sx of [-1.0, 1.0]) {
    for (const sz of [-1.0, 1.0]) {
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.1, 16, 12), lightMat);
      bulb.position.set(sx, 2.26, sz);
      depotGroup.add(bulb);
    }
  }

  hologramRing = new THREE.Mesh(new THREE.TorusGeometry(0.7, 0.026, 12, 64), ringMat);
  hologramRing.position.y = 3.5;
  hologramRing.rotation.x = Math.PI / 2;
  depotGroup.add(hologramRing);

  hologram = new THREE.Mesh(
    new THREE.ConeGeometry(0.4, 0.74, 24),
    new THREE.MeshStandardMaterial({
      color: 0x0d3940,
      emissive: 0x7ff0ff,
      emissiveIntensity: 1.1,
      roughness: 0.4,
      transparent: true,
      opacity: 0.92,
    })
  );
  hologram.position.y = 3.9;
  depotGroup.add(hologram);

  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.9, 1.5, 20, 32, 1, true),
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
  beam.position.y = 10.5;
  depotGroup.add(beam);

  const lamp = new THREE.PointLight(0x7ff0ff, 10, 22, 2);
  lamp.position.y = 2.8;
  depotGroup.add(lamp);

  scene.add(depotGroup);
}

/* ---------------- инструменты ---------------- */
let toolGroup = null;
let toolModel = null;
let toolKick = 0;
let toolRings = [];
let brushRing = null;
let brushDisc = null;

const PT = {
  metal: () => new THREE.MeshStandardMaterial({ color: 0xdfe5ea, roughness: 0.3, metalness: 0.88 }),
  dark: () => new THREE.MeshStandardMaterial({ color: 0x2a3040, roughness: 0.55, metalness: 0.5 }),
  accent: () =>
    new THREE.MeshStandardMaterial({
      color: 0x12494f,
      emissive: 0x2fd0e0,
      emissiveIntensity: 0.55,
      roughness: 0.4,
      metalness: 0.2,
    }),
};

function makeBrushModel() {
  const g = new THREE.Group();
  const dark = PT.dark();
  const metal = PT.metal();

  const handle = new THREE.Mesh(new RoundedBoxGeometry(0.055, 0.055, 0.42, 3, 0.024), dark);
  handle.rotation.x = 0.35;
  handle.position.set(0, 0.02, 0.1);
  g.add(handle);

  const head = new THREE.Mesh(new RoundedBoxGeometry(0.2, 0.07, 0.24, 4, 0.03), metal);
  head.position.set(0, -0.05, -0.16);
  head.rotation.x = 0.12;
  head.castShadow = true;
  g.add(head);

  const bristleMat = new THREE.MeshStandardMaterial({ color: 0x3d4a55, roughness: 0.95 });
  for (let ix = -1.5; ix <= 1.5; ix++) {
    for (let iz = -1.5; iz <= 1.5; iz++) {
      const bristle = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.008, 0.09, 6), bristleMat);
      bristle.position.set(ix * 0.055, -0.115, -0.16 + iz * 0.065);
      g.add(bristle);
    }
  }

  const strip = new THREE.Mesh(new RoundedBoxGeometry(0.14, 0.015, 0.02, 2, 0.007), PT.accent());
  strip.position.set(0, -0.015, -0.055);
  g.add(strip);

  return g;
}

function makeVacuumModel() {
  const g = new THREE.Group();
  const metal = PT.metal();
  const dark = PT.dark();
  const accent = PT.accent();

  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.32, 12, 28), metal);
  body.rotation.x = Math.PI / 2;
  g.add(body);

  const bellProfile = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    bellProfile.push(new THREE.Vector2(0.1 + Math.pow(t, 1.9) * 0.058, t * 0.19));
  }
  const bell = new THREE.Mesh(new THREE.LatheGeometry(bellProfile, 36), metal);
  bell.rotation.x = -Math.PI / 2;
  bell.position.z = -0.22;
  g.add(bell);

  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.158, 0.02, 14, 40), metal);
  lip.position.z = -0.41;
  g.add(lip);

  for (let i = 0; i < 3; i++) {
    const r = new THREE.Mesh(new THREE.TorusGeometry(0.103 + i * 0.004, 0.011, 10, 30), accent);
    r.position.z = -0.12 + i * 0.075;
    toolRings.push(r);
    g.add(r);
  }

  const handle = new THREE.Mesh(new RoundedBoxGeometry(0.08, 0.21, 0.1, 4, 0.032), dark);
  handle.position.set(0, -0.16, 0.1);
  handle.rotation.x = 0.2;
  g.add(handle);

  const tank = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.13, 10, 24), dark);
  tank.position.set(0.125, -0.02, 0.11);
  tank.rotation.x = Math.PI / 2;
  g.add(tank);

  return g;
}

function makePlasmaModel() {
  const g = new THREE.Group();
  const metal = PT.metal();
  const dark = PT.dark();
  const accent = PT.accent();

  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.1, 0.46, 24), metal);
  body.rotation.x = Math.PI / 2;
  g.add(body);

  const coil = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.028, 12, 36), accent);
  coil.position.z = -0.06;
  toolRings.push(coil);
  g.add(coil);

  const coil2 = new THREE.Mesh(new THREE.TorusGeometry(0.095, 0.022, 12, 36), accent);
  coil2.position.z = 0.09;
  toolRings.push(coil2);
  g.add(coil2);

  const core = new THREE.Mesh(
    new THREE.SphereGeometry(0.075, 20, 16),
    new THREE.MeshStandardMaterial({
      color: 0x0d3a44,
      emissive: 0x66f0ff,
      emissiveIntensity: 0.8,
      roughness: 0.3,
    })
  );
  core.position.z = -0.24;
  g.add(core);

  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const prong = new THREE.Mesh(new RoundedBoxGeometry(0.028, 0.028, 0.2, 2, 0.012), metal);
    prong.position.set(Math.cos(a) * 0.115, Math.sin(a) * 0.115, -0.28);
    prong.rotation.z = a;
    g.add(prong);
  }

  const grip = new THREE.Mesh(new RoundedBoxGeometry(0.075, 0.075, 0.18, 4, 0.03), dark);
  grip.position.set(0, -0.11, 0.13);
  g.add(grip);

  return g;
}

function buildTool() {
  toolGroup = new THREE.Group();
  toolGroup.position.set(0.38, -0.34, -0.62);

  const lamp = new THREE.PointLight(0xbfe9ff, 1.2, 18, 2);
  lamp.position.set(0, 0, -0.45);
  toolGroup.add(lamp);

  camera.add(toolGroup);
  updateToolModel();
}

function updateToolModel() {
  if (toolModel) {
    toolGroup.remove(toolModel);
  }
  toolRings = [];
  const tier = toolTier();
  toolModel = tier === 0 ? makeBrushModel() : tier === 1 ? makeVacuumModel() : makePlasmaModel();
  toolGroup.add(toolModel);
}

function buildBrushIndicator() {
  brushDisc = new THREE.Mesh(
    new THREE.CircleGeometry(1, 56),
    new THREE.MeshBasicMaterial({
      color: 0x4fe3f5,
      transparent: true,
      opacity: 0.09,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  brushDisc.rotation.x = -Math.PI / 2;

  brushRing = new THREE.Mesh(
    new THREE.RingGeometry(0.9, 1, 64),
    new THREE.MeshBasicMaterial({
      color: 0x4fe3f5,
      transparent: true,
      opacity: 0.45,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  brushRing.rotation.x = -Math.PI / 2;

  const group = new THREE.Group();
  group.add(brushDisc);
  group.add(brushRing);
  group.visible = false;
  group.renderOrder = 3;
  scene.add(group);
  brushRing.userData.group = group;
}

/* ---------------- эффекты инструментов ---------------- */
const nozzleWorld = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
let beamMesh = null;
let vacCone = null;
let heatSpot = null;
let scrubPhase = 0;
let scrubAmount = 0;
let lastScrubSound = 0;

function buildToolFx() {
  const beamGeo = new THREE.CylinderGeometry(0.052, 0.016, 1, 10, 1, true);
  beamGeo.translate(0, 0.5, 0);
  beamMesh = new THREE.Mesh(
    beamGeo,
    new THREE.MeshBasicMaterial({
      color: 0xa8f7ff,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  beamMesh.visible = false;
  beamMesh.renderOrder = 5;
  scene.add(beamMesh);

  const coneGeo = new THREE.ConeGeometry(0.06, 1, 18, 1, true);
  coneGeo.translate(0, -0.5, 0);
  vacCone = new THREE.Mesh(
    coneGeo,
    new THREE.MeshBasicMaterial({
      color: 0x9fe9ff,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  vacCone.visible = false;
  vacCone.renderOrder = 5;
  scene.add(vacCone);

  heatSpot = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: makeGlowTexture('rgba(215,255,255,1)', 'rgba(110,225,255,0.5)'),
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      fog: false,
    })
  );
  heatSpot.visible = false;
  heatSpot.renderOrder = 6;
  scene.add(heatSpot);
}

function updateToolFx(dt, hit, cleaning) {
  camera.updateMatrixWorld();
  nozzleWorld.set(0.3, -0.26, -1.0).applyMatrix4(camera.matrixWorld);
  const tier = toolTier();
  let beamOn = false;
  let coneOn = false;

  if (cleaning && hit) {
    const r = toolRadius();

    if (tier === 0) {
      // щётка: трёт — пыль летит в стороны, инструмент ходит туда-сюда
      scrubAmount = Math.min(1, scrubAmount + dt * 9);
      scrubPhase += dt * 27;
      const p = new THREE.Vector3();
      for (let i = 0; i < 2; i++) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.sqrt(Math.random()) * r;
        p.set(hit.x + Math.cos(a) * rr, 0, hit.z + Math.sin(a) * rr);
        p.y = heightAt(p.x, p.z);
        emitDust(p, 0, 0.22, 1.7, 1.1, 0xbda88a);
      }
      if (actx && actx.currentTime - lastScrubSound > 0.055) {
        lastScrubSound = actx.currentTime;
        sfxScrub();
      }
      stopSustain();
    } else if (tier === 1) {
      // пылесос: пыль стягивается в раструб
      scrubAmount = Math.max(0, scrubAmount - dt * 6);
      const p = new THREE.Vector3();
      for (let i = 0; i < 3; i++) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.sqrt(Math.random()) * r;
        p.set(hit.x + Math.cos(a) * rr, 0, hit.z + Math.sin(a) * rr);
        p.y = heightAt(p.x, p.z) + 0.06;
        emitDust(p, 1, 0.04, 0, 0, 0xc9b492);
      }
      const dist = nozzleWorld.distanceTo(hit);
      coneOn = true;
      vacCone.position.copy(nozzleWorld);
      vacCone.lookAt(hit);
      vacCone.rotateX(-Math.PI / 2);
      vacCone.scale.set(1, dist, 1);
      vacCone.material.opacity = 0.1 + Math.random() * 0.05;
      startSustain(1);
    } else {
      // плазма: луч и искры
      scrubAmount = Math.max(0, scrubAmount - dt * 6);
      beamOn = true;
      const dist = nozzleWorld.distanceTo(hit);
      beamMesh.position.copy(nozzleWorld);
      beamMesh.lookAt(hit);
      beamMesh.rotateX(Math.PI / 2);
      beamMesh.scale.set(1, dist, 1);
      beamMesh.material.opacity = 0.38 + Math.random() * 0.34;

      heatSpot.position.copy(hit).addScaledVector(UP, 0.1);
      const sc = 1.0 + Math.random() * 0.55;
      heatSpot.scale.set(sc, sc, 1);

      for (let i = 0; i < 3; i++) emitSpark(hit, i % 2 ? 0x9ff6ff : 0xd2b5ff, 2.6);
      if (Math.random() < 0.25) emitDust(hit, 0, 0.4, 0.7, 1.6, 0xa89ac0);
      startSustain(2);
    }
  } else {
    scrubAmount = Math.max(0, scrubAmount - dt * 6);
    stopSustain();
  }

  beamMesh.visible = beamOn;
  vacCone.visible = coneOn;
  heatSpot.visible = beamOn;

  if (toolModel) {
    if (tier === 0) {
      const k = scrubAmount;
      toolModel.position.x = Math.sin(scrubPhase) * 0.055 * k;
      toolModel.position.z = Math.sin(scrubPhase * 0.5) * 0.04 * k;
      toolModel.rotation.z = Math.sin(scrubPhase) * 0.18 * k;
      toolModel.rotation.x = Math.cos(scrubPhase * 0.7) * 0.08 * k;
    } else {
      toolModel.position.x = 0;
      toolModel.position.z = 0;
      toolModel.rotation.z = 0;
      toolModel.rotation.x = 0;
    }
  }
}

/* ---------------- частицы ---------------- */
/* два пула: пыль (обычное смешивание) и искры (аддитивное) */

function createPool(count, opts) {
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) positions[i * 3 + 1] = -1000;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const mat = new THREE.PointsMaterial({
    size: opts.size,
    vertexColors: true,
    transparent: true,
    opacity: opts.opacity,
    depthWrite: false,
    sizeAttenuation: true,
    blending: opts.blending,
    fog: false,
  });

  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.renderOrder = 4;
  scene.add(points);

  const list = [];
  for (let i = 0; i < count; i++) {
    list.push({
      i,
      alive: false,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      life: 0,
      max: 1,
      mode: 0,
    });
  }
  return { geo, mat, points, list, cursor: 0 };
}

const dustPool = createPool(420, { size: 0.17, opacity: 0.9, blending: THREE.NormalBlending });
const sparkPool = createPool(260, { size: 0.13, opacity: 1, blending: THREE.AdditiveBlending });

const _c = new THREE.Color();

function takeParticle(pool) {
  for (let k = 0; k < pool.list.length; k++) {
    const p = pool.list[(pool.cursor + k) % pool.list.length];
    if (!p.alive) {
      pool.cursor = (p.i + 1) % pool.list.length;
      return p;
    }
  }
  const p = pool.list[pool.cursor];
  pool.cursor = (pool.cursor + 1) % pool.list.length;
  return p;
}

function setColor(pool, p, hex, jitter = 0.12) {
  _c.set(hex);
  const k = 1 + (Math.random() - 0.5) * jitter * 2;
  const arr = pool.geo.attributes.color.array;
  arr[p.i * 3] = clamp(_c.r * k, 0, 1);
  arr[p.i * 3 + 1] = clamp(_c.g * k, 0, 1);
  arr[p.i * 3 + 2] = clamp(_c.b * k, 0, 1);
  pool.geo.attributes.color.needsUpdate = true;
}

/* mode: 0 — разлёт (щётка), 1 — всасывание (пылесос) */
function emitDust(pos, mode, spread, speed, up, hex) {
  const p = takeParticle(dustPool);
  p.alive = true;
  p.life = 0;
  p.mode = mode;
  p.max = mode === 1 ? 0.42 + Math.random() * 0.25 : 0.5 + Math.random() * 0.5;
  p.pos.set(
    pos.x + (Math.random() - 0.5) * spread,
    pos.y + 0.04 + Math.random() * 0.22,
    pos.z + (Math.random() - 0.5) * spread
  );
  if (mode === 0) {
    p.vel.set((Math.random() - 0.5) * speed, up * (0.5 + Math.random()), (Math.random() - 0.5) * speed);
  } else {
    p.vel.set(0, 0, 0);
  }
  setColor(dustPool, p, hex || 0xc8b493, 0.18);
}

function emitSpark(pos, hex, speed) {
  const p = takeParticle(sparkPool);
  p.alive = true;
  p.life = 0;
  p.mode = 2;
  p.max = 0.22 + Math.random() * 0.3;
  p.pos.copy(pos);
  const a = Math.random() * Math.PI * 2;
  const r = Math.random() * speed;
  p.vel.set(Math.cos(a) * r, 1.2 + Math.random() * 2.4, Math.sin(a) * r);
  setColor(sparkPool, p, hex || 0x8ff4ff, 0.25);
}

function updatePool(pool, dt, nozzle) {
  const posArr = pool.geo.attributes.position.array;
  for (const p of pool.list) {
    if (!p.alive) {
      if (posArr[p.i * 3 + 1] !== -1000) posArr[p.i * 3 + 1] = -1000;
      continue;
    }
    p.life += dt;
    if (p.life >= p.max) {
      p.alive = false;
      posArr[p.i * 3 + 1] = -1000;
      continue;
    }

    if (p.mode === 0) {
      p.vel.y -= dt * 2.2;
      p.vel.multiplyScalar(1 - dt * 1.4);
      p.pos.addScaledVector(p.vel, dt);
    } else if (p.mode === 1) {
      const dx = nozzle.x - p.pos.x;
      const dy = nozzle.y - p.pos.y;
      const dz = nozzle.z - p.pos.z;
      const d = Math.hypot(dx, dy, dz) || 1;
      if (d < 0.28) {
        p.alive = false;
        posArr[p.i * 3 + 1] = -1000;
        continue;
      }
      const k = (18 + 26 / Math.max(0.4, d)) * dt;
      p.pos.x += (dx / d) * k;
      p.pos.y += (dy / d) * k;
      p.pos.z += (dz / d) * k;
    } else {
      p.vel.y -= dt * 7.5;
      p.pos.addScaledVector(p.vel, dt);
    }

    posArr[p.i * 3] = p.pos.x;
    posArr[p.i * 3 + 1] = p.pos.y;
    posArr[p.i * 3 + 2] = p.pos.z;
  }
  pool.geo.attributes.position.needsUpdate = true;
}

function updatePools(dt, nozzle) {
  updatePool(dustPool, dt, nozzle);
  updatePool(sparkPool, dt, nozzle);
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
  if (now - lastSuckSound < 0.09) return;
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
  filter.frequency.value = 1300;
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

function sfxUnlock() {
  tone(660, 0.14, 'triangle', 0.06);
  tone(880, 0.14, 'triangle', 0.06, 0.1);
  tone(1100, 0.24, 'triangle', 0.06, 0.2);
}

let noiseBuffer = null;
function getNoise() {
  if (noiseBuffer) return noiseBuffer;
  const len = Math.floor(actx.sampleRate * 2);
  noiseBuffer = actx.createBuffer(1, len, actx.sampleRate);
  const d = noiseBuffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    d[i] = last * 3.2 + white * 0.25;
  }
  return noiseBuffer;
}

function sfxScrub() {
  if (!actx) return;
  const src = actx.createBufferSource();
  src.buffer = getNoise();
  const bp = actx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 1500 + Math.random() * 900;
  bp.Q.value = 1.2;
  const g = actx.createGain();
  const t = actx.currentTime;
  g.gain.setValueAtTime(0.0, t);
  g.gain.linearRampToValueAtTime(0.05, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
  src.connect(bp).connect(g).connect(actx.destination);
  src.start(t, Math.random() * 1.6);
  src.stop(t + 0.12);
}

function sfxSectorDone() {
  tone(720, 0.16, 'triangle', 0.06);
  tone(960, 0.16, 'triangle', 0.06, 0.1);
  tone(1280, 0.3, 'triangle', 0.06, 0.2);
}

/* длительные звуки инструментов */
let sustain = { tier: -1, gain: null, nodes: [] };

function startSustain(tier) {
  if (!actx) return;
  if (sustain.tier === tier) return;
  stopSustain();

  const g = actx.createGain();
  g.gain.value = 0.0001;
  g.connect(actx.destination);
  const nodes = [];
  const now = actx.currentTime;

  if (tier === 1) {
    // пылесос: низкий гул + шипение воздуха
    const src = actx.createBufferSource();
    src.buffer = getNoise();
    src.loop = true;
    const lp = actx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 620;
    lp.Q.value = 5;
    const lfo = actx.createOscillator();
    lfo.frequency.value = 7;
    const lfoGain = actx.createGain();
    lfoGain.gain.value = 130;
    lfo.connect(lfoGain).connect(lp.frequency);
    src.connect(lp).connect(g);

    const osc = actx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 56;
    const og = actx.createGain();
    og.gain.value = 0.35;
    osc.connect(og).connect(g);

    src.start();
    osc.start();
    lfo.start();
    nodes.push(src, osc, lfo);
    g.gain.linearRampToValueAtTime(0.055, now + 0.15);
  } else if (tier === 2) {
    // плазма: треск и электрическое шипение
    const src = actx.createBufferSource();
    src.buffer = getNoise();
    src.loop = true;
    const hp = actx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2600;
    src.connect(hp).connect(g);

    const osc = actx.createOscillator();
    osc.type = 'square';
    osc.frequency.value = 118;
    const lp = actx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 820;
    const og = actx.createGain();
    og.gain.value = 0.16;
    osc.connect(og).connect(lp).connect(g);

    src.start();
    osc.start();
    nodes.push(src, osc);
    g.gain.linearRampToValueAtTime(0.04, now + 0.08);
  }

  sustain = { tier, gain: g, nodes };
}

function stopSustain() {
  if (!sustain.gain || !actx) return;
  const { gain, nodes } = sustain;
  const now = actx.currentTime;
  try {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(Math.max(gain.gain.value, 0.0001), now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
    for (const n of nodes) {
      try { n.stop(now + 0.16); } catch (_) {}
    }
  } catch (_) {}
  sustain = { tier: -1, gain: null, nodes: [] };
}

function sfxDeny() {
  const now = actx ? actx.currentTime : 0;
  if (now - denySoundTime < 0.45) return;
  denySoundTime = now;
  tone(160, 0.18, 'sawtooth', 0.04);
}
let denySoundTime = 0;

/* ---------------- игрок ---------------- */
const player = {
  pos: new THREE.Vector3(5, 0, 12),
  vel: new THREE.Vector3(),
  yaw: 0.36,
  pitch: -0.12,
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

/* ---------------- цели ---------------- */
function groundHit(maxDist = 6) {
  const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  const origin = camera.position;
  const step = 0.1;
  for (let t = 0.25; t < maxDist; t += step) {
    const x = origin.x + dir.x * t;
    const y = origin.y + dir.y * t;
    const z = origin.z + dir.z * t;
    const gy = heightAt(x, z);
    if (y <= gy) return new THREE.Vector3(x, gy, z);
  }
  return null;
}

function findScrapTarget() {
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  const range = toolRadius() + 1.6;
  const origin = camera.position;
  const v = new THREE.Vector3();
  let best = null;

  for (const g of garbageItems) {
    if (!g.alive) continue;
    v.copy(g.mesh.position).sub(origin);
    const dist = v.length();
    if (dist > range) continue;
    v.normalize();
    const ang = fwd.angleTo(v);
    if (ang > 0.5 && dist > 1.9) continue;
    const score = dist + ang * 8;
    if (!best || score < best.score) best = { ref: g, score };
  }
  return best ? best.ref : null;
}

/* ---------------- сохранение ---------------- */
function encodeDirt() {
  const bytes = new Uint8Array(DIRT_TOTAL);
  for (let i = 0; i < DIRT_TOTAL; i++) bytes[i] = Math.round(dirt[i] * 255);
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  try {
    return btoa(s);
  } catch (_) {
    return '';
  }
}

function decodeDirt(str) {
  try {
    const bin = atob(str);
    if (bin.length !== DIRT_TOTAL) return false;
    for (let i = 0; i < DIRT_TOTAL; i++) dirt[i] = bin.charCodeAt(i) / 255;
    dirtRemaining = 0;
    for (let i = 0; i < DIRT_TOTAL; i++) dirtRemaining += dirt[i];
    return true;
  } catch (_) {
    return false;
  }
}

function save() {
  const data = {
    money: Math.round(state.money),
    bag: Math.round(state.bag * 100) / 100,
    toolLevel: state.toolLevel,
    bagLevel: state.bagLevel,
    bootsLevel: state.bootsLevel,
    sectors: state.sectors.map((v) => (v ? 1 : 0)).join(''),
    garbage: garbageItems.map((g) => (g.alive ? 0 : 1)),
    dirt: encodeDirt(),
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
  state.bag = clamp(Number(data.bag) || 0, 0, 100000);
  state.toolLevel = clamp(Number(data.toolLevel) || 0, 0, TOOL.costs.length - 1);
  state.bagLevel = clamp(Number(data.bagLevel) || 0, 0, BAG.values.length - 1);
  state.bootsLevel = clamp(Number(data.bootsLevel) || 0, 0, BOOTS.values.length - 1);
  if (typeof data.sectors === 'string' && data.sectors.length === SECTORS * SECTORS) {
    for (let i = 0; i < SECTORS * SECTORS; i++) state.sectors[i] = data.sectors[i] === '1';
  }

  if (typeof data.dirt === 'string' && data.dirt) decodeDirt(data.dirt);

  if (Array.isArray(data.garbage) && data.garbage.length === garbageItems.length) {
    garbageItems.forEach((g, i) => {
      if (data.garbage[i]) {
        g.alive = false;
        g.mesh.visible = false;
      }
    });
  }

  if (state.bag > capacity()) state.bag = capacity();
  updateDirtTexture();
  return true;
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
  const cap = capacity();
  bagFill.style.width = `${clamp((state.bag / cap) * 100, 0, 100)}%`;
  bagFill.classList.toggle('full', state.bag >= cap - 0.5);
  bagText.textContent = `${Math.min(cap, Math.ceil(state.bag))} / ${cap}`;
  toolNameEl.textContent = `${TOOL.names[toolTier()]} · ур. ${state.toolLevel + 1}`;

  hudTimer += dt;
  if (hudTimer < 0.1) return;
  hudTimer = 0;

  moneyEl.textContent = `${Math.round(state.money)} ₡`;
  const area = cleanedArea();
  progressEl.textContent = `${Math.round(area)} м²`;
  progressFill.style.width = `${cleanedPercent()}%`;

  const cs = sectorOf(player.pos.x, player.pos.z);
  const csProgress = sectorProgress(cs);
  sectorEl.textContent = `${sectorName(cs)} · ${Math.round(csProgress * 100)}%`;
  sectorEl.classList.toggle('done', state.sectors[cs] || csProgress >= SECTOR_DONE_EPS);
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
  garbage: [],
  dirtImage: null,
  cleanedPercent: 0,
  range: 42,
};
let mapTimer = 0;

function collectMapData() {
  mapData.player.x = player.pos.x;
  mapData.player.z = player.pos.z;
  mapData.player.yaw = player.yaw;
  mapData.garbage = garbageItems;
  mapData.dirtImage = dirtCanvas;
  mapData.cleanedPercent = cleanedPercent();
  mapData.sectorStats = sectorStats;
  mapData.sectors = SECTORS;
  mapData.currentSector = sectorOf(player.pos.x, player.pos.z);
  return mapData;
}

function updateMinimap(dt) {
  mapTimer += dt;
  if (mapTimer < 0.1) return;
  mapTimer = 0;

  const data = collectMapData();
  if (running && !hud.classList.contains('hidden')) drawRadar(minimapCanvas, data);
  if (mapOpen) {
    drawFullMap(bigmapCanvas, data);
    const st = mapStats(data);
    mapStatsEl.innerHTML =
      `Сектора: <b>${st.sectorsDone}/${st.sectorsTotal}</b> · ` +
      `Очищено: <b>${Math.round(cleanedArea())} м²</b> · ` +
      `Лом: <b>${st.scrapLeft}/${st.scrapTotal}</b>`;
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
    computeSectorStats();
    updateMinimap(0.1);
  } else {
    bigmapScreen.classList.add('hidden');
    if (running && !shopOpen) requestLock();
  }
}

/* ---------------- магазин ---------------- */
function pips(count, level) {
  let html = '';
  for (let i = 0; i < count; i++) {
    html += `<span class="pip ${i <= level ? 'on' : ''}"></span>`;
  }
  return html;
}

function shopItemHTML(opts) {
  const { icon, tier, tierLabel, name, level, maxLevel, desc, next, cost, canBuy, locked, lockText } = opts;
  const isMax = level >= maxLevel;
  const button = isMax
    ? `<button class="buy maxed" disabled>МАКС</button>`
    : locked
    ? `<button class="buy locked" disabled><svg class="icon tiny"><use href="#ic-lock"/></svg>${cost} ₡</button>`
    : `<button class="buy" ${canBuy ? '' : 'disabled'} data-buy="${opts.id}">УЛУЧШИТЬ<br><span>${cost} ₡</span></button>`;

  return `
    <div class="shop-item ${locked ? 'is-locked' : ''} tier-${tier}">
      <div class="hex">
        <div class="hex-in"></div>
        <svg class="icon shop-icon"><use href="#${icon}"/></svg>
        <span class="tier-chip">${tierLabel}</span>
      </div>
      <div class="shop-body">
        <div class="shop-row1">
          <span class="name">${name}</span>
          <span class="lvl">ур. ${level + 1} / ${maxLevel + 1}</span>
        </div>
        <div class="desc">${desc}</div>
        <div class="levels">${pips(maxLevel + 1, level)}</div>
        ${next ? `<div class="next-line">${next}</div>` : ''}
        ${lockText ? `<div class="lock-line"><svg class="icon tiny"><use href="#ic-lock"/></svg>${lockText}</div>` : ''}
      </div>
      ${button}
    </div>`;
}

function renderShop() {
  shopMoney.textContent = `${Math.round(state.money)} ₡`;
  shopList.innerHTML = '';

  // --- инструмент ---
  const lvl = state.toolLevel;
  const maxLvl = TOOL.costs.length - 1;
  const tier = toolTier(lvl);
  const isMaxTool = lvl >= maxLvl;
  const toolCost = isMaxTool ? 0 : TOOL.costs[lvl + 1];
  const nextTierIndex = !isMaxTool ? toolTier(lvl + 1) : tier;
  const unlocks = !isMaxTool && nextTierIndex > tier;
  const nextLine = isMaxTool
    ? 'Все инструменты прокачаны'
    : `Радиус ${TOOL.radius[lvl].toFixed(1)} → <b>${TOOL.radius[lvl + 1].toFixed(1)} м</b> · ` +
      `скорость ${(TOOL.power[lvl] / CELLS_PER_UNIT).toFixed(1)} → ` +
      `<b>${(TOOL.power[lvl + 1] / CELLS_PER_UNIT).toFixed(1)}</b> ед/с`;

  shopList.innerHTML += shopItemHTML({
    id: 'tool',
    icon: TOOL.icons[tier],
    tier,
    tierLabel: `ТИР ${tier + 1}`,
    name: TOOL.names[tier],
    level: lvl,
    maxLevel: maxLvl,
    desc: 'Инструмент для очистки поверхности',
    next: nextLine,
    cost: toolCost,
    canBuy: state.money >= toolCost,
    locked: false,
    lockText: unlocks ? `Прокачайте до ур. ${(tier + 1) * 3 + 1} — откроется «${TOOL.names[tier + 1]}»` : '',
  });

  // --- рюкзак ---
  const bl = state.bagLevel;
  const bMax = BAG.values.length - 1;
  const bCost = bl >= bMax ? 0 : BAG.costs[bl + 1];
  shopList.innerHTML += shopItemHTML({
    id: 'bag',
    icon: 'ic-bag',
    tier: 1,
    tierLabel: 'МОДУЛЬ',
    name: 'Рюкзак',
    level: bl,
    maxLevel: bMax,
    desc: 'Сколько грязи уносится за один рейс',
    next: bl >= bMax ? '' : `Вместимость ${BAG.values[bl]} → <b>${BAG.values[bl + 1]}</b>`,
    cost: bCost,
    canBuy: state.money >= bCost,
    locked: false,
  });

  // --- ботинки ---
  const sl = state.bootsLevel;
  const sMax = BOOTS.values.length - 1;
  const sCost = sl >= sMax ? 0 : BOOTS.costs[sl + 1];
  shopList.innerHTML += shopItemHTML({
    id: 'boots',
    icon: 'ic-boots',
    tier: 2,
    tierLabel: 'МОДУЛЬ',
    name: 'Лунные ботинки',
    level: sl,
    maxLevel: sMax,
    desc: 'Скорость передвижения',
    next: sl >= sMax ? '' : `Скорость ${BOOTS.values[sl].toFixed(1)} → <b>${BOOTS.values[sl + 1].toFixed(1)} м/с</b>`,
    cost: sCost,
    canBuy: state.money >= sCost,
    locked: false,
  });

  shopList.querySelectorAll('button.buy[data-buy]').forEach((btn) => {
    btn.addEventListener('click', () => buy(btn.dataset.buy));
  });
}

function buy(kind) {
  if (kind === 'tool') {
    const lvl = state.toolLevel;
    if (lvl >= TOOL.costs.length - 1) return;
    const cost = TOOL.costs[lvl + 1];
    if (state.money < cost) return sfxDeny();
    state.money -= cost;
    const prevTier = toolTier(lvl);
    state.toolLevel = lvl + 1;
    const newTier = toolTier();
    if (newTier !== prevTier) {
      updateToolModel();
      sfxUnlock();
      showBanner(`Новый инструмент: ${TOOL.names[newTier]}`, 3200);
    } else {
      sfxBuy();
      showBanner(`Инструмент → ур. ${state.toolLevel + 1}`);
    }
  } else if (kind === 'bag') {
    const lvl = state.bagLevel;
    if (lvl >= BAG.values.length - 1) return;
    const cost = BAG.costs[lvl + 1];
    if (state.money < cost) return sfxDeny();
    state.money -= cost;
    state.bagLevel = lvl + 1;
    sfxBuy();
    showBanner(`Рюкзак → ${BAG.values[state.bagLevel]} ед.`);
  } else if (kind === 'boots') {
    const lvl = state.bootsLevel;
    if (lvl >= BOOTS.values.length - 1) return;
    const cost = BOOTS.costs[lvl + 1];
    if (state.money < cost) return sfxDeny();
    state.money -= cost;
    state.bootsLevel = lvl + 1;
    sfxBuy();
    showBanner(`Ботинки → ${BOOTS.values[state.bootsLevel].toFixed(1)} м/с`);
  }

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

/* ---------------- экономика ---------------- */
function trySell() {
  const dist = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  if (dist > DEPOT_RADIUS) return false;
  if (state.bag < 0.5) return false;

  const earned = Math.round(state.bag * PRICE);
  state.money += earned;
  state.bag = 0;
  sfxSell();
  showBanner(`Сдано → +${earned} ₡`);
  save();
  return true;
}


/* ---------------- игрок ---------------- */
function updatePlayer(dt) {
  const active = inputActive();

  const speed = BOOTS.values[state.bootsLevel];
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

  const limit = WORLD_SIZE / 2 - 5;
  player.pos.x = clamp(player.pos.x, -limit, limit);
  player.pos.z = clamp(player.pos.z, -limit, limit);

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

  const planarSpeed = Math.hypot(player.vel.x, player.vel.z);
  if (player.onGround && planarSpeed > 0.4) {
    bobTime += dt * (sprinting ? 13 : 9);
    stepTimer += dt;
    if (stepTimer > 0.36) {
      stepTimer = 0;
      emitDust(new THREE.Vector3(player.pos.x, ground + 0.06, player.pos.z), 0, 0.32, 0.4, 0.45, 0x9b958c);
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
    -0.62 + toolKick
  );
  toolGroup.rotation.z = Math.sin(bobTime * 0.5) * 0.03;
}

/* ---------------- уборка ---------------- */
let lastCleanPoint = new THREE.Vector3();

function updateCleaning(dt) {
  const active = inputActive();
  const hit = active ? groundHit() : null;
  const scrap = active ? findScrapTarget() : null;

  // если отпустили ЛКМ, недособранный лом возвращается на место
  if (!scrap) {
    for (const g of garbageItems) {
      if (!g.alive || g.progress <= 0) continue;
      g.mesh.position.lerp(new THREE.Vector3(g.x, g.baseY, g.z), 1 - Math.exp(-dt * 7));
      g.mesh.scale.setScalar(Math.max(0.05, 1 - g.progress * 0.9));
    }
  }

  const indicator = brushRing.userData.group;
  if (hit && !scrap) {
    indicator.visible = true;
    const r = toolRadius();
    indicator.position.set(hit.x, hit.y + 0.09, hit.z);
    indicator.scale.setScalar(r);
    brushRing.material.opacity = mouseDown ? 0.75 : 0.35;
  } else {
    indicator.visible = false;
  }

  crosshair.classList.toggle('active', !!scrap || (!!hit && mouseDown));

  let promptText = '';
  const distToDepot = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  const bagFull = state.bag >= capacity() - 0.5;

  if (distToDepot <= DEPOT_RADIUS) {
    promptText = state.bag >= 0.5 ? `E — сдать (+${Math.round(state.bag * PRICE)} ₡)` : 'Пункт приёма пуст — идите чистить';
  } else if (scrap) {
    promptText = `ЛКМ — всосать лом (+${scrap.value} ед.)`;
  } else if (hit && bagFull) {
    promptText = 'Рюкзак полон! Отнесите грязь на базу';
  } else if (hit) {
    promptText = 'ЛКМ — чистить поверхность';
  }
  setPrompt(promptText);

  // эффекты инструмента: трение / всасывание / луч
  const cleaningNow = active && mouseDown && !scrap && !!hit && !bagFull;
  updateToolFx(dt, hit, cleaningNow);

  if (!active || !mouseDown) return;

  // лом всасываем приоритетно
  if (scrap) {
    if (state.bag >= capacity() - 0.001) {
      sfxDeny();
      return;
    }
    const g = scrap;
    g.progress += dt / 0.65;
    const holdPoint = new THREE.Vector3(0, 0, -1.15).applyQuaternion(camera.quaternion).add(camera.position);
    g.mesh.position.lerp(holdPoint, 1 - Math.exp(-dt * 9));
    g.mesh.rotation.y += dt * 12;
    g.mesh.scale.setScalar(Math.max(0.05, 1 - g.progress * 0.9));
    sfxSuck();
    if (Math.random() < 0.7) emitDust(g.mesh.position, 1, 0.5, 0, 0, 0xffcf6a);
    if (Math.random() < 0.25) emitSpark(g.mesh.position, 0xffd98a, 1.2);

    if (g.progress >= 1) {
      g.alive = false;
      g.mesh.visible = false;
      state.bag = Math.min(capacity(), state.bag + g.value);
      showBanner(`+${g.value} ед. лома`, 900);
    }
    return;
  }

  if (!hit) return;

  if (bagFull) {
    sfxDeny();
    return;
  }

  const unitsLeft = capacity() - state.bag;
  const removed = cleanGround(hit.x, hit.z, dt, unitsLeft) / CELLS_PER_UNIT;
  if (removed > 0) {
    state.bag = Math.min(capacity(), state.bag + removed);
    toolKick = 0.028;
    lastCleanPoint.copy(hit);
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
  updatePools(dt, nozzleWorld);

  statsTimer += dt;
  if (statsTimer > 0.35) {
    statsTimer = 0;
    computeSectorStats();
    claimSectors();
    const cs = sectorOf(player.pos.x, player.pos.z);
    rebuildSectorHighlight(cs % SECTORS, Math.floor(cs / SECTORS));
  }
  updateHUD(dt);
  updateMinimap(dt);

  // обновление текстуры грязи (не чаще 8 раз в секунду)
  if (dirtDirty) {
    dirtUploadTimer += dt;
    if (dirtUploadTimer > 0.12) {
      dirtUploadTimer = 0;
      updateDirtTexture();
    }
  }

  hologram.rotation.y += dt * 1.3;
  hologram.position.y = 3.9 + Math.sin(t * 1.8) * 0.12;
  hologramRing.rotation.z += dt * 0.9;

  for (let i = 0; i < toolRings.length; i++) {
    toolRings[i].rotation.z += dt * (1.1 + i * 0.35);
  }

  for (const g of garbageItems) {
    if (!g.alive) continue;
    if (g.progress === 0) {
      g.mesh.rotation.y += dt * 0.4;
      g.mesh.position.y = g.baseY + Math.sin(t * 1.4 + g.id) * 0.05;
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
  if (!pointerLocked && !shopOpen && !mapOpen) {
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
  if (running && !shopOpen && !mapOpen && !lockBlocked && document.pointerLockElement !== canvas) {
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
    if (running) toggleShop();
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
function startGame() {
  ensureAudio();
  startScreen.classList.add('hidden');
  bigmapScreen.classList.add('hidden');
  shopScreen.classList.add('hidden');
  pauseScreen.classList.add('hidden');
  mapOpen = false;
  shopOpen = false;
  hud.classList.remove('hidden');
  running = true;
  player.pos.set(5, 0, 12);
  player.pos.y = heightAt(player.pos.x, player.pos.z);
  player.vel.set(0, 0, 0);
  player.yaw = 0.36;
  player.pitch = -0.12;
  requestLock();
  updateHUD(1);
  updateMinimap(1);
  showBanner('Вся поверхность в грязи. Чистите, сдавайте на базу (E) и улучшайте инструмент (Tab)', 6000);
}

document.getElementById('btn-start').addEventListener('click', () => startGame());
document.getElementById('btn-reset').addEventListener('click', () => {
  try {
    localStorage.removeItem(SAVE_KEY);
  } catch (_) {}
  state.money = 0;
  state.bag = 0;
  state.toolLevel = 0;
  state.bagLevel = 0;
  state.bootsLevel = 0;
  state.sectors.fill(false);
  highlightSector = -1;
  computeSectorStats();
  dirt.fill(1);
  dirtRemaining = DIRT_TOTAL;
  updateDirtTexture();
  updateToolModel();
  for (const g of garbageItems) {
    g.alive = true;
    g.mesh.visible = true;
    g.progress = 0;
    g.mesh.scale.setScalar(1);
    g.mesh.position.set(g.x, g.baseY, g.z);
  }
  startGame();
});

document.getElementById('btn-close-shop').addEventListener('click', () => toggleShop(false));

/* ---------------- инициализация ---------------- */
buildSky();
buildTerrain();
buildMountains();
buildDirt();
buildGarbage();
buildDepot();
buildTool();
buildBrushIndicator();
buildToolFx();
buildSectorLines();
computeSectorStats();
{
  const cs0 = sectorOf(player.pos.x, player.pos.z);
  rebuildSectorHighlight(cs0 % SECTORS, Math.floor(cs0 / SECTORS));
}

const hasSave = load();
updateToolModel();

document.getElementById('btn-start').textContent = hasSave ? 'Продолжить смену' : 'Начать смену';
updateHUD(0);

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
