import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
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
const DIRT_RES = 384;              // сетка грязи (ячеек по стороне)
const DIRT_TEX = 2048;             // разрешение текстуры грязи
const CELL_SIZE = WORLD_SIZE / DIRT_RES;
const CELL_AREA = CELL_SIZE * CELL_SIZE;
const CELLS_PER_UNIT = 9;          // 9 ячеек грязи = 1 единица рюкзака
const POWER_SCALE = (DIRT_RES / 256) * (DIRT_RES / 256);
const CRUST = 0.32;                // толщина слоя грязи, м (видимый уступ)
const CRUST_SEGS = 320;            // разрешение меша корки
const HALF = WORLD_SIZE / 2;

/* ---------------- конфиг ---------------- */
const TOOL = {
  names: ['Щётка', 'Пылесос', 'Плазма-очиститель'],
  icons: ['ic-brush', 'ic-vacuum', 'ic-plasma'],
  radius: [0.75, 0.85, 0.95, 1.05, 1.2, 1.35, 1.5, 1.65, 1.8],
  power: [28, 35, 44, 55, 70, 88, 114, 145, 180],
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

const PRICE = 6;                   // кр. за единицу грязи
const DEPOT_POS = { x: 0, z: 0 };
const DEPOT_RADIUS = 4.6;

/* сектора участка */
const SECTORS = 8;                                  // 8 × 8 = 64 секции
const SECTOR_SIZE = WORLD_SIZE / SECTORS;           // 17.5 м
const SECTOR_BONUS = 150;                           // кр. за полностью вычищенный сектор
const SECTOR_DONE_EPS = 0.995;

/* ---------------- состояние ---------------- */
const state = {
  money: 0,
  bag: 0,
  toolLevel: 0,
  activeTool: 0,
  bagLevel: 0,
  bootsLevel: 0,
  scrap: 0,
  sectors: new Array(SECTORS * SECTORS).fill(false),
};

const capacity = () => BAG.values[state.bagLevel];
const tierOfLevel = (lvl) => (lvl < 3 ? 0 : lvl < 6 ? 1 : 2);
const unlockedTier = () => tierOfLevel(state.toolLevel);
/* текущий инструмент выбирается игроком среди открытых */
const toolTier = () => clamp(state.activeTool | 0, 0, unlockedTier());
/* внутри каждого инструмента свои три уровня прокачки */
const toolSubLevel = () => clamp(state.toolLevel - toolTier() * 3, 0, 2);
const toolIndex = () => toolTier() * 3 + toolSubLevel();
const toolRadius = () => TOOL.radius[toolIndex()];
const toolPower = () => TOOL.power[toolIndex()];

function selectTool(i) {
  if (i < 0 || i > 2) return;
  if (i > unlockedTier()) {
    showBanner(`${TOOL.names[i]} ещё не открыт`, 1400);
    return;
  }
  if (state.activeTool === i) return;
  state.activeTool = i;
  updateToolModel();
  updateHUD(1);
  showBanner(`${TOOL.names[i]} · ур. ${toolSubLevel() + 1}/3`, 1200);
}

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
const compassTrack = document.getElementById('compass-track');
const invDirtEl = document.getElementById('inv-dirt');
const invScrapEl = document.getElementById('inv-scrap');
const slotEls = Array.from(document.querySelectorAll('#tool-slots .slot'));
slotEls.forEach((el, i) => {
  el.addEventListener('click', () => {
    if (running) selectTool(i);
  });
});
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
renderer.setClearColor(0xa8c6dd); // страховка: если небо не собралось, фон всё равно голубой
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.92;

const scene = new THREE.Scene();
scene.fog = null;

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 1600);
camera.rotation.order = 'YXZ';
scene.add(camera);

/* ---------------- пост-обработка ---------------- */

/* ---- «фотографический» финальный пасс: дорожка от огней, грейд, зерно, виньетка ---- */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uRes: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uStreak: { value: 0.55 },
    uGrain: { value: 0.016 },
    uSat: { value: 0.9 },
    uVignette: { value: 0.34 },
  },
  vertexShader: [
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = uv;',
    '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
    '}',
  ].join('\n'),
  fragmentShader: [
    'uniform sampler2D tDiffuse;',
    'uniform vec2 uRes;',
    'uniform float uTime;',
    'uniform float uStreak;',
    'uniform float uGrain;',
    'uniform float uSat;',
    'uniform float uVignette;',
    'varying vec2 vUv;',
    '',
    'float hash(vec2 p) {',
    '  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);',
    '}',
    '',
    'void main() {',
    '  vec2 uv = vUv;',
    '  vec2 d = uv - 0.5;',
    '  float r2 = dot(d, d);',
    '  vec2 texel = 1.0 / uRes;',
    '',
    '  // 1. хроматическая аберрация: сильнее к краям кадра',
    '  vec2 ca = d * (0.0008 + r2 * 0.0032);',
    '  vec3 col;',
    '  col.r = texture2D(tDiffuse, uv + ca).r;',
    '  col.g = texture2D(tDiffuse, uv).g;',
    '  col.b = texture2D(tDiffuse, uv - ca).b;',
    '',
    '  // 2. анаморфная дорожка от ярких источников (горизонтальный смаз)',
    '  vec3 streak = vec3(0.0);',
    '  float wsum = 0.0;',
    '  for (int i = -6; i <= 6; i++) {',
    '    float fi = float(i);',
    '    float w = exp(-abs(fi) * 0.42);',
    '    vec2 off = vec2(fi * texel.x * 26.0, 0.0);',
    '    vec3 s = texture2D(tDiffuse, uv + off).rgb;',
    '    float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));',
    '    streak += s * w * smoothstep(0.8, 2.4, lum);',
    '    wsum += w;',
    '  }',
    '  col += (streak / max(wsum, 0.001)) * uStreak;',
    '',
    '  // 3. грейд: чуть меньше насыщенности, подъём чёрного, холодные тени',
    '  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));',
    '  col = mix(vec3(l), col, uSat);',
    '  col += vec3(0.0032, 0.0032, 0.0042);',
    '  col += vec3(-0.004, 0.0, 0.006) * (1.0 - smoothstep(0.0, 0.45, l));',
    '',
    '  // 4. виньетка',
    '  float vig = 1.0 - smoothstep(0.34, 0.98, length(d) * 1.22);',
    '  col *= mix(1.0, vig, uVignette);',
    '',
    '  // 5. зерно плёнки',
    '  float g = hash(uv * uRes + vec2(uTime * 63.0, uTime * 37.0)) - 0.5;',
    '  col += g * uGrain;',
    '',
    '  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);',
    '}',
  ].join('\n'),
};

let gradePass = null;
let postEnabled = !/[?&]nopost\b/.test(location.search);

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
  bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.42, 0.62, 0.88);
  composer.addPass(bloomPass);
  gradePass = new ShaderPass(GradeShader);
  gradePass.uniforms.uRes.value.set(window.innerWidth, window.innerHeight);
  composer.addPass(gradePass);
  composer.addPass(new OutputPass());
} catch (err) {
  composer = null;
}

/* ---------------- окружение: небо как источник отражений (IBL) ---------------- */
function buildEnvironment() {
  const envScene = new THREE.Scene();
  const geo = new THREE.SphereGeometry(40, 36, 22);
  const pos = geo.attributes.position;
  const colors = [];
  const cHorizon = new THREE.Color(0xe4cba4);
  const cZenith = new THREE.Color(0x8b8aa0);
  const cGround = new THREE.Color(0x6d5436);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = pos.getY(i) / 40;
    if (t >= 0) tmp.copy(cHorizon).lerp(cZenith, Math.pow(t, 0.75));
    else tmp.copy(cHorizon).lerp(cGround, Math.min(1, -t * 2.4));
    colors.push(tmp.r, tmp.g, tmp.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  envScene.add(
    new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide }))
  );

  // солнечный диск — даёт яркий блик на металле
  const disc = new THREE.Mesh(
    new THREE.SphereGeometry(3.4, 20, 14),
    new THREE.MeshBasicMaterial({ color: 0xfff6e4 })
  );
  disc.position.copy(new THREE.Vector3(0.72, 0.53, 0.48).normalize().multiplyScalar(30));
  envScene.add(disc);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(envScene, 0.02);
  scene.environment = rt.texture;
  if ('environmentIntensity' in scene) scene.environmentIntensity = 0.62;
  pmrem.dispose();

  geo.dispose();
  disc.geometry.dispose();
}

try {
  buildEnvironment();
} catch (_) {
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.06);
    scene.environment = envRT.texture;
    if ('environmentIntensity' in scene) scene.environmentIntensity = 0.2;
    pmrem.dispose();
  } catch (_) {}
}

/* ---------------- свет ---------------- */
const sun = new THREE.DirectionalLight(0xffc98c, 2.6);
sun.position.set(52, 72, 34);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 200;
sun.shadow.camera.left = -26;
sun.shadow.camera.right = 26;
sun.shadow.camera.top = 26;
sun.shadow.camera.bottom = -26;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.05;
scene.add(sun);
scene.add(sun.target);

const SUN_OFFSET = new THREE.Vector3(54, 40, 36);
const sunFocus = new THREE.Vector3();

/* теневая камера едет за игроком (с привязкой к сетке — чтобы тень не «плыла») */
function updateSun() {
  const sx = Math.round(player.pos.x / 0.5) * 0.5;
  const sz = Math.round(player.pos.z / 0.5) * 0.5;
  const sy = heightAt(sx, sz);
  sunFocus.set(sx, sy, sz);
  sun.target.position.copy(sunFocus);
  sun.position.copy(sunFocus).add(SUN_OFFSET);
  sun.target.updateMatrixWorld();
}

const rimLight = new THREE.DirectionalLight(0xffb877, 0.4);
rimLight.position.set(-50, 35, -60);
scene.add(rimLight);

scene.add(new THREE.HemisphereLight(0xffd9ad, 0x3d2f24, 0.48));
scene.add(new THREE.AmbientLight(0xffe8cc, 0.09));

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

let motes = null;
let sunSprite = null;
let skyDome = null;
let skySunHalo = null;

const skyUniforms = {
  uZenith: { value: new THREE.Color(0x1d4165) },
  uHorizon: { value: new THREE.Color(0x9aabb3) },
  uGround: { value: new THREE.Color(0x5f4a33) },
  uSunDir: { value: new THREE.Vector3(0.3, 0.35, 0.9).normalize() },
  uSunColor: { value: new THREE.Color(0xffe0b0) },
  uCloud: { value: new THREE.Color(0xd9d5cb) },
  uTime: { value: 0 },
};

const SKY_VERT = `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_FRAG = `
varying vec3 vDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uCloud;
uniform float uTime;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = p * 2.03 + 7.1;
    a *= 0.5;
  }
  return v;
}

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;

  vec3 sky = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.62));
  sky = mix(sky, uGround, smoothstep(0.0, 0.22, -h));

  float sd = max(dot(dir, normalize(uSunDir)), 0.0);
  sky += uSunColor * pow(sd, 1400.0) * 3.4;
  sky += uSunColor * pow(sd, 16.0) * 0.3;
  sky += uSunColor * pow(sd, 4.0) * 0.12;

  vec2 cuv = dir.xz / max(h + 0.32, 0.12) * 1.1;
  cuv += vec2(uTime * 0.006, uTime * 0.002);
  float n1 = fbm(cuv * 1.35);
  float n2 = fbm(cuv * 3.3 + 13.0);
  float cl = smoothstep(0.44, 0.8, n1 * 0.62 + n2 * 0.46);
  float fade = smoothstep(0.015, 0.32, h);
  vec3 cloudCol = mix(uCloud * 0.68, uCloud, smoothstep(0.38, 0.85, n1));
  cloudCol += uSunColor * pow(sd, 6.0) * 0.3;
  sky = mix(sky, cloudCol, cl * fade * 0.62);

  gl_FragColor = vec4(sky, 1.0);
}
`;

function buildSky() {
  const domeRadius = 720;
  const geo = new THREE.SphereGeometry(domeRadius, 48, 32);
  const mat = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const dome = new THREE.Mesh(geo, mat);
  dome.renderOrder = -3;
  dome.frustumCulled = false;
  scene.add(dome);
  skyDome = dome;
  sunSprite = null;
  skySunHalo = null;
}


/* ---------------- сгенерированные ассеты из папки tex/ ---------------- */
const EXT = { metal: null, metalNormal: null, earth: null, stencil: null, sign: null };

function solidTexture(r, g, b, a, srgb) {
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  const ctx = c.getContext('2d');
  ctx.fillStyle = `rgba(${r},${g},${b},${a})`;
  ctx.fillRect(0, 0, 1, 1);
  const t = new THREE.Texture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

{
  // заглушки: материалы можно создавать сразу, картинки подставятся позже
  EXT.metal = solidTexture(255, 255, 255, 255, true);
  EXT.metal.wrapS = EXT.metal.wrapT = THREE.RepeatWrapping;
  EXT.metal.repeat.set(2, 2);
  EXT.metalNormal = solidTexture(128, 128, 255, 255, false);
  EXT.metalNormal.wrapS = EXT.metalNormal.wrapT = THREE.RepeatWrapping;
  EXT.metalNormal.repeat.set(2, 2);
  EXT.stencil = solidTexture(255, 255, 255, 0, true); // прозрачная, пока не загрузится
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('нет файла ' + url));
    img.src = url;
  });
}

let earthMesh = null;
let earthGlow = null;

/* Земля в небе: настоящая карта, а не градиент */
function buildEarth(img) {
  if (earthMesh) return;
  const R = 36;
  const tex = new THREE.Texture(img);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  tex.needsUpdate = true;
  EXT.earth = tex;

  const dir = new THREE.Vector3(-0.45, 0.42, -0.66).normalize();
  const pos = dir.multiplyScalar(760);

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    emissive: 0xffffff,
    emissiveMap: tex,
    emissiveIntensity: 0.6,
    roughness: 0.95,
    metalness: 0,
    fog: false,
  });
  earthMesh = new THREE.Mesh(new THREE.SphereGeometry(R, 96, 64), mat);
  earthMesh.position.copy(pos);
  earthMesh.rotation.set(0.22, 1.9, 0.41);
  scene.add(earthMesh);

  const atm = new THREE.Mesh(
    new THREE.SphereGeometry(R * 1.045, 64, 40),
    new THREE.MeshBasicMaterial({
      color: 0x6ea8e0,
      transparent: true,
      opacity: 0.18,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    })
  );
  atm.position.copy(pos);
  scene.add(atm);

  earthGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: makeGlowTexture('rgba(150,200,255,0.5)', 'rgba(80,130,210,0.12)'),
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      opacity: 0.55,
      fog: false,
    })
  );
  earthGlow.position.copy(pos);
  earthGlow.scale.set(R * 3.4, R * 3.4, 1);
  scene.add(earthGlow);
}

async function loadExternalAssets() {
  // 1. потёртый металл: альбедо + нормали из яркости
  try {
    const img = await loadImage('tex/metal-worn.jpg');
    const cv = document.createElement('canvas');
    cv.width = cv.height = 1024;
    cv.getContext('2d').drawImage(img, 0, 0, 1024, 1024);
    EXT.metal.image = cv;
    EXT.metal.anisotropy = maxAniso;
    EXT.metal.needsUpdate = true;
    const nrm = heightToNormalCanvas(cv, 1.7);
    EXT.metalNormal.image = nrm;
    EXT.metalNormal.anisotropy = maxAniso;
    EXT.metalNormal.needsUpdate = true;
  } catch (_) {}

  // 2. панорама закатной свалки: и небо, и отражения
  try {
    const img = await loadImage('tex/sky-pano.jpg');
    const t = new THREE.Texture(img);
    t.colorSpace = THREE.SRGBColorSpace;
    t.mapping = THREE.EquirectangularReflectionMapping;
    t.needsUpdate = true;

    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromEquirectangular(t);
    scene.environment = rt.texture;
    if ('environmentIntensity' in scene) scene.environmentIntensity = 0.95;
    pmrem.dispose();

    // солнце света ставим по азимуту солнца на панораме, высота 28°
    const phi = (0.822 - 0.5) * Math.PI * 2;
    const el = (28 * Math.PI) / 180;
    const D = 120;
    SUN_OFFSET.set(
      Math.cos(phi) * Math.cos(el) * D,
      Math.sin(el) * D,
      Math.sin(phi) * Math.cos(el) * D
    );
    sun.intensity = 2.5;
    sun.shadow.normalBias = 0.06;
  } catch (_) {}



  // 3. Земля
  try {
    const img = await loadImage('tex/earth-map.jpg');
    buildEarth(img);
  } catch (_) {}

  // 4. трафарет на бочки (чёрный фон -> прозрачность)
  try {
    const img = await loadImage('tex/stencil-barrel.jpg');
    const cv = document.createElement('canvas');
    cv.width = img.width;
    cv.height = img.height;
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, cv.width, cv.height);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
      const lum = Math.max(px[i], px[i + 1], px[i + 2]);
      px[i + 3] = lum;
    }
    ctx.putImageData(data, 0, 0);
    EXT.stencil.image = cv;
    EXT.stencil.anisotropy = maxAniso;
    EXT.stencil.needsUpdate = true;
  } catch (_) {}

  // 5. табличка на приёмку: обрезаем серый фон вокруг пластины
  try {
    const img = await loadImage('tex/sign-hazard.jpg');
    const cut = 0.88;
    const cw = Math.round(img.width * cut);
    const ch = Math.round(img.height * cut);
    const cv = document.createElement('canvas');
    cv.width = cw;
    cv.height = ch;
    cv.getContext('2d').drawImage(
      img,
      (img.width - cw) / 2,
      (img.height - ch) / 2,
      cw,
      ch,
      0,
      0,
      cw,
      ch
    );
    const tex = new THREE.Texture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = maxAniso;
    tex.needsUpdate = true;
    EXT.sign = tex;

    if (depotGroup) {
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.72,
        metalness: 0.35,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
      });
      const W = 0.62;
      const H = W * (ch / cw);
      const geo = new THREE.PlaneGeometry(W, H);
      const faces = [
        [0, 0.985, 0],
        [0, -0.985, Math.PI],
        [0.985, 0, Math.PI / 2],
        [-0.985, 0, -Math.PI / 2],
      ];
      for (const [ox, oz, ry] of faces) {
        // по две пластины на грань: повыше и пониже
        for (const y of [1.62, 1.32]) {
          const plate = new THREE.Mesh(geo, mat);
          plate.position.set(ox, y, oz);
          plate.rotation.y = ry;
          depotGroup.add(plate);
        }
      }
    }
  } catch (_) {}
}

/* ---------------- процедурные текстуры ---------------- */
let maxAniso = 4;

function makeCanvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

function heightToNormalCanvas(srcCanvas, strength) {
  const size = srcCanvas.width;
  const src = srcCanvas.getContext('2d').getImageData(0, 0, size, size).data;
  const out = makeCanvas(size);
  const ctx = out.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const at = (x, y) => src[(((y + size) % size) * size + ((x + size) % size)) * 4] / 255;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (at(x - 1, y) - at(x + 1, y)) * strength;
      const ny = (at(x, y - 1) - at(x, y + 1)) * strength;
      const len = Math.hypot(nx, ny, 1) || 1;
      const i = (y * size + x) * 4;
      d[i] = ((nx / len) * 0.5 + 0.5) * 255;
      d[i + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      d[i + 2] = (1 / len * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

function texFrom(canvas, repeat, srgb) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = maxAniso;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}

/* бесшовная текстура: решётчатый value-noise, заворачивающийся по краям */
function tileLattice(period, rand) {
  const g = new Float32Array(period * period);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  return g;
}

function sampleLattice(g, period, x, y) {
  const fx = x * period;
  const fy = y * period;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  let tx = fx - ix;
  let ty = fy - iy;
  tx = tx * tx * (3 - 2 * tx);
  ty = ty * ty * (3 - 2 * ty);
  const x0 = ((ix % period) + period) % period;
  const y0 = ((iy % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y1 = (y0 + 1) % period;
  const a = g[y0 * period + x0];
  const b = g[y0 * period + x1];
  const c = g[y1 * period + x0];
  const d = g[y1 * period + x1];
  const ab = a + (b - a) * tx;
  const cb = c + (d - c) * tx;
  return ab + (cb - ab) * ty;
}

/* альбедо + карта высот поверхности; обе тайлятся без швов */
function makeGroundMaps(size, opts) {
  const rand = mulberry32(opts.seed);
  const lat = {};
  for (const p of [4, 8, 16, 32, 64]) lat[p] = tileLattice(p, rand);
  const S = (p, x, y) => sampleLattice(lat[p], p, x, y);
  const big = (x, y) => S(4, x, y) * 0.55 + S(8, x, y) * 0.27 + S(16, x, y) * 0.18;
  const fine = (x, y) => S(32, x, y) * 0.62 + S(64, x, y) * 0.38;

  const albedo = makeCanvas(size);
  const actx = albedo.getContext('2d');
  const aImg = actx.createImageData(size, size);
  const ad = aImg.data;

  const hCan = makeCanvas(size);
  const hctx = hCan.getContext('2d');
  const hImg = hctx.createImageData(size, size);
  const hd = hImg.data;

  const dr = opts.dark[0], dg = opts.dark[1], db = opts.dark[2];
  const mr = opts.mid[0], mg = opts.mid[1], mb = opts.mid[2];
  const lr = opts.light[0], lg = opts.light[1], lb = opts.light[2];
  const macro = opts.macro == null ? 0.45 : opts.macro;
  const micro = opts.micro == null ? 0.45 : opts.micro;
  const relief = opts.relief == null ? 0.5 : opts.relief;
  const crackK = opts.cracks == null ? 1 : opts.cracks;
  const sharp = opts.sharp == null ? 0.12 : opts.sharp;
  const pebbles = opts.pebbles == null ? 0.04 : opts.pebbles;
  // пиксельная крупа: даёт резкость, которой не даёт решётчатый шум
  const hsh = (ix, iy) => {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = big(u, v);
      const f = fine(u, v);
      const ridge = 1 - Math.abs(2 * S(16, u, v) - 1);
      const crack = Math.pow(ridge, 11) * crackK;

      const g0 = hsh(x, y);
      const pb = hsh(x >> 2, y >> 2);
      let t = clamp((n - 0.3) / 0.42, 0, 1) * macro + clamp((f - 0.3) / 0.42, 0, 1) * micro;
      t = clamp(t + (g0 - 0.5) * sharp - crack * 0.22, 0, 1);

      let r, g, b;
      if (t < 0.5) {
        const k = t * 2;
        r = dr + (mr - dr) * k;
        g = dg + (mg - dg) * k;
        b = db + (mb - db) * k;
      } else {
        const k = (t - 0.5) * 2;
        r = mr + (lr - mr) * k;
        g = mg + (lg - mg) * k;
        b = mb + (lb - mb) * k;
      }
      const o = (y * size + x) * 4;
      ad[o] = r;
      ad[o + 1] = g;
      ad[o + 2] = b;
      ad[o + 3] = 255;

      let hv = 0.5 + (n - 0.5) * relief * 0.28 + (f - 0.5) * relief * 1.25 - crack * relief * 0.6;
      hv += (g0 - 0.5) * sharp * 1.3;
      if (pb > 1 - pebbles) hv += 0.18;   // галька
      hv = clamp(hv, 0, 1);
      const h8 = hv * 255;
      hd[o] = h8;
      hd[o + 1] = h8;
      hd[o + 2] = h8;
      hd[o + 3] = 255;
    }
  }
  actx.putImageData(aImg, 0, 0);
  hctx.putImageData(hImg, 0, 0);
  return { map: albedo, height: hCan };
}

/* песок: альбедо + нормали, без видимых стыков плитки */
function makeSandTextures() {
  const m = makeGroundMaps(768, {
    seed: 777001,
    dark: [150, 126, 96],
    mid: [192, 165, 129],
    light: [231, 211, 180],
    macro: 0.34,
    micro: 0.52,
    relief: 0.42,
    cracks: 0.35,
    sharp: 0.14,
    pebbles: 0.035,
  });
  const normalCanvas = heightToNormalCanvas(m.height, 2.1);
  return {
    map: texFrom(m.map, 56, true),
    normalMap: texFrom(normalCanvas, 56, false),
  };
}

/* крашеный металл: грязь + ржавчина */
function makeWornMetalTextures() {
  const S = 512;
  const rand = mulberry32(99117);

  const hCanvas = makeCanvas(S);
  const h = hCanvas.getContext('2d');
  h.fillStyle = '#808080';
  h.fillRect(0, 0, S, S);
  for (let i = 0; i < 520; i++) {
    const x = rand() * S;
    const y = rand() * S;
    const r = 5 + rand() * 46;
    const v = rand() > 0.45 ? 230 : 30;
    const g = h.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${v},${v},${v},${0.08 + rand() * 0.3})`);
    g.addColorStop(1, `rgba(${v},${v},${v},0)`);
    h.fillStyle = g;
    h.beginPath();
    h.arc(x, y, r, 0, Math.PI * 2);
    h.fill();
  }
  // царапины
  h.globalAlpha = 0.35;
  for (let i = 0; i < 190; i++) {
    h.strokeStyle = rand() > 0.5 ? '#ffffff' : '#000000';
    h.lineWidth = 0.7 + rand() * 1.8;
    const x = rand() * S;
    const y = rand() * S;
    const a = rand() * Math.PI;
    h.beginPath();
    h.moveTo(x, y);
    h.lineTo(x + Math.cos(a) * (8 + rand() * 30), y + Math.sin(a) * (8 + rand() * 30));
    h.stroke();
  }
  h.globalAlpha = 1;

  const normalCanvas = heightToNormalCanvas(hCanvas, 1.4);
  const rough = texFrom(hCanvas, 2, false);
  return {
    normalMap: texFrom(normalCanvas, 2, false),
    roughnessMap: rough,
  };
}

/* полосы «опасно» для приёмки */
function makeHazardTexture() {
  const S = 128;
  const c = makeCanvas(S);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#3c3a30';
  ctx.fillRect(0, 0, S, S);
  ctx.strokeStyle = '#c8a034';
  ctx.lineWidth = 14;
  for (let i = -S; i < S * 2; i += 34) {
    ctx.beginPath();
    ctx.moveTo(i, S);
    ctx.lineTo(i + S, 0);
    ctx.stroke();
  }
  const rand = mulberry32(3131);
  for (let i = 0; i < 180; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(60,40,25,0.5)' : 'rgba(20,18,14,0.45)';
    ctx.beginPath();
    ctx.arc(rand() * S, rand() * S, 1 + rand() * 5, 0, Math.PI * 2);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const TEX = {};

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
      h -= c.depth * 0.55 * Math.sin(t * Math.PI * 0.5);
      const rim = Math.exp(-Math.pow((d - c.r * 0.96) / (c.r * 0.14), 2));
      h += rim * c.depth * 0.2;
    }
  }

  const dDepot = Math.hypot(x - DEPOT_POS.x, z - DEPOT_POS.z);
  const flat = clamp((dDepot - 7) / 14, 0, 1);
  // к границе участка рельеф сходит в ноль, чтобы не было обрыва в пустоту
  const e = 1 - clamp((Math.max(Math.abs(x), Math.abs(z)) - 56) / 14, 0, 1);
  const edge = e * e * (3 - 2 * e);
  return h * flat * 0.42 * edge;
}

let terrainGeo = null;

function buildTerrain() {
  const segments = 170;
  const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segments, segments);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const rand = mulberry32(99);
  const base = new THREE.Color(0xffffff);
  const warm = new THREE.Color(0xfff4e0);
  const cool = new THREE.Color(0xe6d9c6);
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
    map: TEX.sand ? TEX.sand.map : null,
    normalMap: TEX.sand ? TEX.sand.normalMap : null,
    normalScale: new THREE.Vector2(0.85, 0.85),
    vertexColors: true,
    roughness: 0.97,
    metalness: 0.02,
    envMapIntensity: 0.25,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // камешки
  const rockGeo = new THREE.SphereGeometry(0.26, 14, 10);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x8d7c63, roughness: 0.95 });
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

/* скала из крупных треугольников: мало граней, рваный силуэт, плоские сколы */
function makeCrag(rBase, height, rand, tintHex, dustHex) {
  const SEG = 7 + Math.floor(rand() * 4);
  const RINGS = 4 + Math.floor(rand() * 2);
  const seed = rand() * 100;
  const apexX = (rand() - 0.5) * rBase * 0.45;
  const apexZ = (rand() - 0.5) * rBase * 0.45;

  // у каждого азимута своя крутизна — силуэт рваный, а не круглый
  const edgeK = [];
  for (let j = 0; j < SEG; j++) edgeK.push(0.72 + rand() * 0.5);

  const pos = [];
  const uvs = [];
  const rows = [];

  for (let i = 0; i <= RINGS; i++) {
    const t = i / RINGS;
    const y = height * Math.pow(t, 0.82);
    const cx = apexX * t;
    const cz = apexZ * t;
    // средний радиус этого кольца: по нему считаем число плиток текстуры
    const ringR = rBase * Math.max(0.07, 1 - t * 0.88);
    const ringTiles = Math.max(1, Math.round((Math.PI * 2 * ringR) / 4));
    const row = [];
    for (let j = 0; j < SEG; j++) {
      const a = (j / SEG) * Math.PI * 2 + 0.35 * Math.sin(seed + i * 0.7);
      const taper = 1 - t * (0.88 + 0.07 * Math.sin(a * 3 + seed));
      const r = rBase * edgeK[j] * Math.max(0.06, taper) * (0.85 + rand() * 0.32);
      row.push(pos.length / 3);
      pos.push(cx + Math.cos(a) * r, y + (rand() - 0.5) * height * 0.05, cz + Math.sin(a) * r);
      // плитка фототекстуры ~4 м по дуге, целое число плиток на кольцо — шва нет
      uvs.push((j / SEG) * ringTiles, y / 4);
    }
    rows.push(row);
  }

  const idx = [];
  for (let i = 0; i < RINGS; i++) {
    const a = rows[i];
    const b = rows[i + 1];
    for (let j = 0; j < SEG; j++) {
      const j2 = (j + 1) % SEG;
      idx.push(a[j], a[j2], b[j2]);
      idx.push(a[j], b[j2], b[j]);
    }
  }
  const capC = pos.length / 3;
  pos.push(apexX, height, apexZ);
  uvs.push(1.5, height / 4);
  const topRow = rows[RINGS];
  for (let j = 0; j < SEG; j++) idx.push(topRow[j], topRow[(j + 1) % SEG], capC);

  let geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(idx);
  geo = geo.toNonIndexed();
  geo.computeVertexNormals();

  // цвет по граням: тёмная порода на отвесах, пыль на верхних площадках
  const pArr = geo.attributes.position.array;
  const nArr = geo.attributes.normal.array;
  const col = new Float32Array(pArr.length);
  const rock = new THREE.Color(tintHex);
  const dust = new THREE.Color(dustHex);
  const c = new THREE.Color();
  for (let f = 0; f < pArr.length; f += 9) {
    const ny = nArr[f + 1];
    const lit = 0.62 + 0.38 * clamp(ny * 0.5 + 0.5, 0, 1);
    c.copy(rock).multiplyScalar(1.22 * lit * (0.88 + rand() * 0.22));
    const dk = clamp((ny - 0.4) / 0.45, 0, 1);
    c.lerp(dust, dk * 0.8);
    for (let k = 0; k < 3; k++) {
      col[f + k * 3] = c.r;
      col[f + k * 3 + 1] = c.g;
      col[f + k * 3 + 2] = c.b;
    }
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return geo;
}

let rockMats = null;

function getRockMats() {
  if (rockMats) return rockMats;
  // серая карта деталей: цвет задаётся вершинными цветами
  const rk = makeGroundMaps(512, {
    seed: 90210,
    dark: [142, 142, 142],
    mid: [182, 182, 182],
    light: [224, 224, 224],
    macro: 0.52,
    micro: 0.5,
    relief: 0.6,
    cracks: 1.0,
  });
  const normalMap = texFrom(heightToNormalCanvas(rk.height, 2.2), 1, false);
  // фото текстуры: реальная лунная поверхность (NASA/USGS, public domain)
  // из examples/textures/planets/moon_1024.jpg репозитория three.js.
  // Осветлена до 0.52..1.0, чтобы работать картой деталей, а цвет давали вершинные цвета.
  const map = new THREE.TextureLoader().load('tex/moon-rock.jpg');
  map.wrapS = map.wrapT = THREE.MirroredRepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = maxAniso;
  rockMats = {
    map,
    normalMap,
    spire: new THREE.MeshStandardMaterial({
      map,
      normalMap,
      normalScale: new THREE.Vector2(0.7, 0.7),
      vertexColors: true,
      flatShading: true,
      roughness: 1,
      metalness: 0,
    }),
    boulder: new THREE.MeshStandardMaterial({
      map,
      normalMap,
      normalScale: new THREE.Vector2(0.7, 0.7),
      color: 0xbaa07e,
      flatShading: true,
      roughness: 1,
      metalness: 0,
    }),
  };
  return rockMats;
}

function makeBoulderGeo(radius, rand, detail) {
  return deformedRockGeometry(radius, 0.3 + rand() * 0.16, detail == null ? 1 : detail);
}

function buildMountains() {
  const rand = mulberry32(818);
  const FAR_Y = -1.2;
  const mats = getRockMats();

  // дальняя земля — кольцо с той же текстурой, что у площадки.
  // Сплошной диск раньше подрезал рельеф в низинах и оставлял плоские
  // «выцветшие» пятна без текстуры прямо посреди участка.
  const ringGeo = new THREE.RingGeometry(64, 1000, 96, 1);
  ringGeo.rotateX(-Math.PI / 2);
  const ringPos = ringGeo.attributes.position;
  const ringUv = ringGeo.attributes.uv;
  for (let i = 0; i < ringPos.count; i++) {
    ringUv.setXY(i, ringPos.getX(i) * 0.4, ringPos.getZ(i) * 0.4);
  }
  const ringMap = TEX.sand ? TEX.sand.map.clone() : null;
  const ringNrm = TEX.sand ? TEX.sand.normalMap.clone() : null;
  if (ringMap) {
    ringMap.repeat.set(1, 1);
    ringMap.needsUpdate = true;
  }
  if (ringNrm) {
    ringNrm.repeat.set(1, 1);
    ringNrm.needsUpdate = true;
  }
  const farGround = new THREE.Mesh(
    ringGeo,
    new THREE.MeshStandardMaterial({
      map: ringMap,
      normalMap: ringNrm,
      normalScale: new THREE.Vector2(0.6, 0.6),
      color: 0xf2e6d2,
      roughness: 1,
      metalness: 0,
    })
  );
  farGround.position.y = -0.12;
  scene.add(farGround);

  const rockNear = 0x9c8467;
  const rockFar = 0xb59a7c;
  const dustNear = 0xd9c2a2;
  const dustFar = 0xe3d0b2;

  // горы — не «стаканы», а сростки из 2–3 рваных скал
  for (let i = 0; i < 15; i++) {
    const angle = (i / 15) * Math.PI * 2 + rand() * 0.3;
    const dist = 112 + rand() * 168;
    const far = dist > 160;
    const group = new THREE.Group();

    const peaks = 2 + Math.floor(rand() * 3);
    const baseW = 30 + rand() * 44;
    const baseH = 22 + rand() * 40;
    for (let k = 0; k < peaks; k++) {
      const kH = k === 0 ? baseH : baseH * (0.42 + rand() * 0.42);
      const kW = k === 0 ? baseW : baseW * (0.45 + rand() * 0.45);
      const geo = makeCrag(
        kW / 2,
        kH,
        rand,
        far ? rockFar : rockNear,
        far ? dustFar : dustNear
      );
      const mesh = new THREE.Mesh(geo, mats.spire);
      if (k > 0) {
        const a = rand() * Math.PI * 2;
        const d = baseW * (0.28 + rand() * 0.26);
        mesh.position.set(Math.cos(a) * d, -0.6, Math.sin(a) * d);
        mesh.rotation.y = rand() * Math.PI * 2;
      }
      group.add(mesh);
    }

    // осыпь: крупные угловатые глыбы у подножия
    const lumps = 4 + Math.floor(rand() * 4);
    for (let k = 0; k < lumps; k++) {
      const a = rand() * Math.PI * 2;
      const rr = (baseW / 2) * (0.6 + rand() * 0.6);
      const sz = 1.6 + rand() * (baseW * 0.07);
      const lump = new THREE.Mesh(makeBoulderGeo(1, rand, 1), mats.boulder);
      lump.position.set(Math.cos(a) * rr, sz * 0.22, Math.sin(a) * rr);
      lump.scale.set(sz * (0.9 + rand() * 0.5), sz * (0.62 + rand() * 0.45), sz * (0.9 + rand() * 0.5));
      lump.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      group.add(lump);
    }

    group.position.set(Math.cos(angle) * dist, FAR_Y, Math.sin(angle) * dist);
    group.rotation.y = rand() * Math.PI * 2;
    group.scale.setScalar(0.9 + rand() * 0.35);
    scene.add(group);
  }

  // обломки-скалы по краю участка
  for (let i = 0; i < 30; i++) {
    const angle = rand() * Math.PI * 2;
    const dist = 70 + rand() * 24;
    const sz = 1.5 + rand() * 3.6;
    const rock = new THREE.Mesh(makeBoulderGeo(1, rand, 1), mats.boulder);
    rock.position.set(Math.cos(angle) * dist, -0.12 + sz * 0.2, Math.sin(angle) * dist);
    rock.scale.set(sz * (0.9 + rand() * 0.6), sz * (0.55 + rand() * 0.5), sz * (0.9 + rand() * 0.6));
    rock.rotation.set((rand() - 0.5) * 0.5, rand() * Math.PI * 2, (rand() - 0.5) * 0.5);
    scene.add(rock);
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
function pushRibbon(arr, x1, z1, x2, z2, w) {
  const len = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.max(2, Math.ceil(len / 0.6));
  const nx = (-(z2 - z1) / len) * (w / 2);
  const nz = ((x2 - x1) / len) * (w / 2);

  let prevL = null;
  let prevR = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x1 + (x2 - x1) * t;
    const z = z1 + (z2 - z1) * t;
    const y = heightAt(x, z) + crustY(x, z) + 0.025;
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

function ribbonMesh(segments, color, opacity, blending) {
  const arr = [];
  for (const seg of segments) pushRibbon(arr, seg[0], seg[1], seg[2], seg[3], seg[4] || 0.08);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: blending == null ? THREE.AdditiveBlending : blending,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 2;
  return mesh;
}

let sectorMountTimer = 0;
let sectorMountDirty = false;

/* линии секторов лежат на земле, поэтому их надо перестраивать, когда слой грязи меняется */
function refreshSectorMounts() {
  for (const m of [sectorLinesMesh, sectorBorderMesh, sectorHighlight]) {
    if (!m) continue;
    scene.remove(m);
    m.geometry.dispose();
    m.material.dispose();
  }
  sectorLinesMesh = null;
  sectorBorderMesh = null;
  sectorHighlight = null;
  highlightSector = -1;
  buildSectorLines();
  const cs = sectorOf(player.pos.x, player.pos.z);
  rebuildSectorHighlight(cs % SECTORS, Math.floor(cs / SECTORS));
}

function buildSectorLines() {
  const inner = [];
  for (let i = 1; i < SECTORS; i++) {
    const p = -HALF + i * SECTOR_SIZE;
    inner.push([p, -HALF, p, HALF]);
    inner.push([-HALF, p, HALF, p]);
  }
  sectorLinesMesh = ribbonMesh(inner, 0x1a1209, 0.3, THREE.NormalBlending);
  scene.add(sectorLinesMesh);

  const border = [
    [-HALF, -HALF, HALF, -HALF],
    [HALF, -HALF, HALF, HALF],
    [HALF, HALF, -HALF, HALF],
    [-HALF, HALF, -HALF, -HALF],
  ];
  sectorBorderMesh = ribbonMesh(border, 0x1a1209, 0.4, THREE.NormalBlending);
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
    [x0, z0, x1, z0, 0.09],
    [x1, z0, x1, z1, 0.09],
    [x1, z1, x0, z1, 0.09],
    [x0, z1, x0, z0, 0.09],
  ];
  sectorHighlight = ribbonMesh(segs, 0xffc879, 0.26);
  scene.add(sectorHighlight);
}

function claimSectors() {
  for (let i = 0; i < sectorStats.length; i++) {
    if (state.sectors[i]) continue;
    if (sectorStats[i] < SECTOR_DONE_EPS) continue;
    state.sectors[i] = true;
    state.money += SECTOR_BONUS;
    sfxSectorDone();
    showBanner(`Сектор ${sectorName(i)} вычищен! +${SECTOR_BONUS} кр.`, 3000);
    save();
  }
}

/* ---------------- кучи металлолома ---------------- */
function buildScrapHeaps() {
  const rand = mulberry32(8123);
  const nMap = TEX.metal ? TEX.metal.normalMap : null;
  const rMap = TEX.metal ? TEX.metal.roughnessMap : null;
  const heapMat = new THREE.MeshStandardMaterial({
    color: 0x6f6558,
    roughness: 0.9,
    metalness: 0.3,
    normalMap: nMap,
    roughnessMap: rMap,
    flatShading: true,
  });
  const pieceMat = new THREE.MeshStandardMaterial({
    color: 0x8a4a28,
    roughness: 0.84,
    metalness: 0.3,
    normalMap: nMap,
    flatShading: true,
  });

  for (let i = 0; i < 10; i++) {
    const angle = rand() * Math.PI * 2;
    const dist = 16 + rand() * 54;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    if (Math.hypot(x, z) < 11) continue;

    const group = new THREE.Group();
    const r = 1.5 + rand() * 2.4;

    const moundH = r * (0.85 + rand() * 0.5);
    const mound = new THREE.Mesh(deformedRockGeometry(r * 1.25, 0.34), heapMat);
    mound.rotation.y = rand() * 6;
    mound.scale.set(1, moundH / (r * 2.1), 1);
    mound.position.y = moundH * 0.34;
    mound.castShadow = true;
    mound.receiveShadow = true;
    group.add(mound);

    for (let k = 0; k < 7; k++) {
      const a = rand() * Math.PI * 2;
      const rr = r * (0.5 + rand() * 0.85);
      const piece = new THREE.Mesh(
        rand() > 0.5
          ? new RoundedBoxGeometry(0.3 + rand() * 0.6, 0.14 + rand() * 0.4, 0.3 + rand() * 0.7, 2, 0.04)
          : new THREE.CylinderGeometry(0.1 + rand() * 0.18, 0.1 + rand() * 0.18, 0.4 + rand() * 0.9, 8),
        rand() > 0.6 ? pieceMat : heapMat
      );
      piece.position.set(Math.cos(a) * rr, 0.1 + rand() * r * 0.5, Math.sin(a) * rr);
      piece.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      piece.castShadow = true;
      group.add(piece);
    }

    group.position.set(x, heightAt(x, z) - 0.15, z);
    scene.add(group);
    addCollider(x, z, r * 1.42, group.position.y + r * 0.42 + moundH * 0.5, null);
  }
}

/* ---------------- ГРЯЗЬ ПО ВСЕЙ ПОВЕРХНОСТИ ---------------- */
const dirt = new Float32Array(DIRT_RES * DIRT_RES).fill(1);
const DIRT_TOTAL = dirt.length;
let dirtRemaining = DIRT_TOTAL;

/* площадка приёмки всегда стоит на чистом песке — под ней нет слоя грязи */
function clearDepotArea() {
  const R = DEPOT_RADIUS + 0.8;
  const rc = Math.ceil(R / CELL_SIZE);
  const cx = Math.floor((DEPOT_POS.x + HALF) / CELL_SIZE);
  const cz = Math.floor((DEPOT_POS.z + HALF) / CELL_SIZE);
  for (let iz = cz - rc; iz <= cz + rc; iz++) {
    if (iz < 0 || iz >= DIRT_RES) continue;
    for (let ix = cx - rc; ix <= cx + rc; ix++) {
      if (ix < 0 || ix >= DIRT_RES) continue;
      const dx = (ix + 0.5) * CELL_SIZE - HALF - DEPOT_POS.x;
      const dz = (iz + 0.5) * CELL_SIZE - HALF - DEPOT_POS.z;
      if (dx * dx + dz * dz > R * R) continue;
      const i = iz * DIRT_RES + ix;
      if (dirt[i] > 0) {
        dirtRemaining -= dirt[i];
        dirt[i] = 0;
      }
    }
  }
}
let dirtTexture = null;
let dirtMesh = null;
let dirtGeo = null;
let crustBaseY = null;
let crustNoise = null;
let crustTimer = 0;
let dirtDirty = true;
let dirtUploadTimer = 0;

function buildDirt() {
  // грязь: корка спёкшегося грунта. Рисуем процедурно и бесшовно,
  // иначе на стыках плитки читаются швы-квадраты
  const dm = makeGroundMaps(1024, {
    seed: 20241207,
    dark: [30, 25, 19],
    mid: [56, 45, 34],
    light: [94, 76, 57],
    macro: 0.15,
    micro: 0.6,
    relief: 0.3,
    cracks: 0.9,
    sharp: 0.36,
    pebbles: 0.06,
  });
  dirtTexture = texFrom(dm.map, 26, true);
  const dirtNormalTex = texFrom(heightToNormalCanvas(dm.height, 2.4), 26, false);

  const mat = new THREE.MeshStandardMaterial({
    map: dirtTexture,
    normalMap: dirtNormalTex,
    normalScale: new THREE.Vector2(0.95, 0.95),
    vertexColors: true,
    roughness: 0.99,
    metalness: 0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  // отдельная сетка под грязь: своё разрешение, чтобы уступ корки читался
  dirtGeo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, CRUST_SEGS, CRUST_SEGS);
  dirtGeo.rotateX(-Math.PI / 2);
  const dp = dirtGeo.attributes.position;
  crustBaseY = new Float32Array(dp.count);
  for (let i = 0; i < dp.count; i++) {
    const bx = dp.getX(i);
    const bz = dp.getZ(i);
    crustBaseY[i] = heightAt(bx, bz);
    dp.setY(i, crustBaseY[i]);
  }
  // шум обрыва считаем один раз (зависит только от x,z)
  crustNoise = new Float32Array(dp.count);
  for (let i = 0; i < dp.count; i++) {
    const bx = dp.getX(i);
    const bz = dp.getZ(i);
    crustNoise[i] =
      (Math.sin(bx * 0.83 + bz * 0.61) * 0.66 + Math.sin(bx * 1.7 - bz * 1.43) * 0.34) * CRUST * 0.3;
  }
  const crustColors = new Float32Array(dp.count * 3).fill(1);
  dirtGeo.setAttribute('color', new THREE.BufferAttribute(crustColors, 3));

  dirtMesh = new THREE.Mesh(dirtGeo, mat);
  dirtMesh.receiveShadow = true;
  // тень от корки: только там, где реально есть грязь
  const depthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  dirtMesh.customDepthMaterial = depthMat;
  dirtMesh.castShadow = true;
  dirtMesh.renderOrder = 1;
  scene.add(dirtMesh);

  updateDirtTexture();
  updateCrust(true);
}

/* билинейная выборка «сколько грязи» в точке */
function dirtAt(x, z) {
  const gx = clamp((x + HALF) / CELL_SIZE - 0.5, 0, DIRT_RES - 1.001);
  const gz = clamp((z + HALF) / CELL_SIZE - 0.5, 0, DIRT_RES - 1.001);
  const x0 = gx | 0;
  const z0 = gz | 0;
  const fx = gx - x0;
  const fz = gz - z0;
  const i00 = z0 * DIRT_RES + x0;
  const i10 = i00 + 1;
  const i01 = i00 + DIRT_RES;
  const i11 = i01 + 1;
  const a = dirt[i00] * (1 - fx) + dirt[i10] * fx;
  const b = dirt[i01] * (1 - fx) + dirt[i11] * fx;
  return a * (1 - fz) + b * fz;
}

/* высота слоя грязи в точке: у кромки подъём резкий, поэтому уступ видно */
function crustFactor(x, z) {
  const e = Math.min(1, dirtAt(x, z) * 2.2);
  return e * e * (3 - 2 * e);
}
function crustY(x, z) {
  return crustFactor(x, z) * CRUST;
}

/* поднимаем корку грязи: где грязно — слой выше, где чисто — вровень с песком */
function updateCrust(recomputeNormals) {
  if (!dirtGeo || !crustBaseY) return;
  const pos = dirtGeo.attributes.position;
  const arr = pos.array;
  const col = dirtGeo.attributes.color.array;
  for (let i = 0; i < pos.count; i++) {
    const o = i * 3;
    const x = arr[o];
    const z = arr[o + 2];
    const e = Math.min(1, dirtAt(x, z) * 2.2);
    const s = e * e * (3 - 2 * e);          // 0 — чисто, 1 — целая корка
    const rim = s * (1 - s) * 4;            // максимум на кромке слоя
    // рваный обрыв по краю слоя
    // чистая часть опускается под песок и не видна вовсе
    arr[o + 1] = crustBaseY[i] + s * CRUST - (1 - s) * 0.34 + rim * crustNoise[i];
    // медленная неравномерность, чтобы плитка текстуры не читалась повтором
    const macroK = 0.96 + 0.04 * Math.sin(x * 0.19 + z * 0.13) * Math.cos(z * 0.11 - x * 0.23);
    const shade = (1 - rim * 0.06 - s * 0.02) * macroK;
    col[o] = shade;
    col[o + 1] = shade;
    col[o + 2] = shade;
  }
  // второй проход: у крутых стенок убираем растянутую текстуру — сплошная тёмная земля
  const stride = CRUST_SEGS + 1;
  for (let i = 0; i < pos.count; i++) {
    const o = i * 3;
    const y = arr[o + 1];
    let dy = 0;
    if (i % stride > 0) dy = Math.abs(y - arr[o - 2]);
    if (i >= stride) dy = Math.max(dy, Math.abs(y - arr[o - 3 * stride + 1]));
    if (dy < 0.025) continue;
    const w = clamp((dy - 0.025) / 0.09, 0, 1);
    col[o] *= 1 - w * 0.32;
    col[o + 1] *= 1 - w * 0.36;
    col[o + 2] *= 1 - w * 0.4;
  }
  pos.needsUpdate = true;
  dirtGeo.attributes.color.needsUpdate = true;
  if (recomputeNormals) {
    dirtGeo.computeVertexNormals();
    dirtGeo.computeBoundingSphere();
  }
}

/* форма слоя задаётся геометрией, поэтому текстуру грязи перекрашивать не нужно */
const MAP_DIRT_RES = 256;
let mapDirtCanvas = null;
let mapDirtCtx = null;
let mapDirtImg = null;

function updateMapDirt() {
  if (!mapDirtCanvas) {
    mapDirtCanvas = document.createElement('canvas');
    mapDirtCanvas.width = mapDirtCanvas.height = MAP_DIRT_RES;
    mapDirtCtx = mapDirtCanvas.getContext('2d');
    mapDirtImg = mapDirtCtx.createImageData(MAP_DIRT_RES, MAP_DIRT_RES);
  }
  const S = MAP_DIRT_RES;
  const d = mapDirtImg.data;
  const step = DIRT_RES / S;
  for (let y = 0; y < S; y++) {
    const sz = Math.min(DIRT_RES - 1, (y * step) | 0);
    for (let x = 0; x < S; x++) {
      const sx = Math.min(DIRT_RES - 1, (x * step) | 0);
      const v = dirt[sz * DIRT_RES + sx];
      const i = (y * S + x) * 4;
      d[i] = 62;
      d[i + 1] = 44;
      d[i + 2] = 26;
      d[i + 3] = v > 0.02 ? Math.round(70 + v * 150) : 0;
    }
  }
  mapDirtCtx.putImageData(mapDirtImg, 0, 0);
  mapData.dirtImage = mapDirtCanvas;
}

function updateDirtTexture() {
  dirtDirty = false;
  sectorMountDirty = true;
  updateMapDirt();
  crustTimer += 1;
  updateCrust(crustTimer % 2 === 0);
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
  // общий темп уборки: все инструменты чистят медленнее в 0.6 раза
  const CLEAN_SPEED = 0.6;
  let power = toolPower() * CLEAN_SPEED * dt * POWER_SCALE;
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

/* физические объекты на земле: игрок не проходит сквозь них */
const colliders = [];
function addCollider(x, z, r, top, item) {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(r) || !Number.isFinite(top)) {
    console.warn('[collider] пропущен: ', x, z, r, top);
    return;
  }
  colliders.push({ x, z, r, top, item: item || null, box: false });
}
/* коробка, повёрнутая по Y: точный след модели, а не круг «на глаз» */
function addBoxCollider(x, z, hx, hz, rot, top, item) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(z) ||
    !Number.isFinite(hx) ||
    !Number.isFinite(hz) ||
    !Number.isFinite(rot) ||
    !Number.isFinite(top)
  ) {
    console.warn('[collider] пропущена коробка: ', x, z, hx, hz, rot, top);
    return;
  }
  colliders.push({ x, z, hx, hz, rot, top, item: item || null, box: true });
}

function deformedRockGeometry(radius, jitter = 0.24, detail = 2) {
  const geo = new THREE.IcosahedronGeometry(radius, detail);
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

function metalMat(color, roughness = 0.62, metalness = 0.75) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    roughnessMap: TEX.metal ? TEX.metal.roughnessMap : null,
    normalMap: TEX.metal ? TEX.metal.normalMap : null,
    normalScale: new THREE.Vector2(0.55, 0.55),
  });
}

function makeGarbageMesh(type) {
  const group = new THREE.Group();
  const rand = mulberry32(type.length * 977 + type.charCodeAt(0));

  if (type === 'rock') {
    const rock = new THREE.Mesh(
      deformedRockGeometry(0.5),
      new THREE.MeshStandardMaterial({ color: 0x6b6257, roughness: 0.92, metalness: 0.1, normalMap: TEX.metal ? TEX.metal.normalMap : null })
    );
    rock.castShadow = true;
    rock.receiveShadow = true;
    group.add(rock);
  } else if (type === 'barrel') {
    const paint = metalMat(0x9c4526, 0.62, 0.5);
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

    const ringMat = metalMat(0xa8a094, 0.45, 0.85);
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

    const decal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.326, 0.326, 0.42, 22, 1, true, -0.85, 1.7),
      new THREE.MeshStandardMaterial({
        map: EXT.stencil,
        transparent: true,
        alphaTest: 0.4,
        roughness: 0.9,
        metalness: 0.12,
        side: THREE.DoubleSide,
      })
    );
    decal.position.y = -0.07;
    group.add(decal);
  } else if (type === 'panel') {
    const frame = new THREE.Mesh(new RoundedBoxGeometry(1.1, 0.08, 0.72, 3, 0.035), metalMat(0x8f8a7e, 0.5, 0.8));
    frame.castShadow = true;
    group.add(frame);

    const cellMat = new THREE.MeshStandardMaterial({
      color: 0x1f2c28,
      emissive: 0x2f8f7a,
      emissiveIntensity: 0.25,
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
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.23, 0.48, 14, 30), metalMat(0x5d6b54, 0.6, 0.45));
    body.castShadow = true;
    group.add(body);

    const capMat = metalMat(0xa9a294, 0.45, 0.8);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 0.11, 22), capMat);
    neck.position.y = 0.47;
    group.add(neck);

    const valve = new THREE.Mesh(new THREE.SphereGeometry(0.08, 18, 12), capMat);
    valve.position.y = 0.53;
    group.add(valve);

    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.236, 0.236, 0.11, 28),
      new THREE.MeshStandardMaterial({ color: 0x233028, emissive: 0x8fe3c0, emissiveIntensity: 0.3, roughness: 0.5 })
    );
    group.add(band);
  } else if (type === 'crate') {
    const box = new THREE.Mesh(new RoundedBoxGeometry(0.82, 0.66, 0.82, 5, 0.09), metalMat(0x565f48, 0.7, 0.45));
    box.castShadow = true;
    box.receiveShadow = true;
    group.add(box);

    const beamMat = metalMat(0x8d8676, 0.55, 0.75);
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
    const pipe = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.14, 18, 36), metalMat(0x7b7365, 0.5, 0.85));
    pipe.castShadow = true;
    group.add(pipe);

    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.19, 14, 36), metalMat(0x9a5a34, 0.68, 0.55));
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
  const junkMat = metalMat(0x7a6f60, 0.72, 0.65);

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

    const y = heightAt(x, z) + CRUST + 0.28;
    group.position.set(x, y, z);
    group.rotation.y = rand() * Math.PI * 2;
    scene.add(group);

    const item = {
      id: i,
      mesh: group,
      value: spec.value,
      type: spec.type,
      alive: true,
      progress: 0,
      baseY: y,
      x,
      z,
    };
    garbageItems.push(item);
    addCollider(x, z, 0.92, y + 0.62, item);
  }
}

/* ---------------- ассеты polyfork.dev (hotlink, ES-модуль на three) ----------------
   Модуль тянется из их CDN прямо в браузере игрока и берёт 'three' из нашего
   importmap, то есть локальную сборку. Любая ошибка сети не должна ломать игру,
   поэтому импорт динамический и в try/catch. */
const PF_CDN = 'https://polyfork.dev/cdn/';

const PF_PROPS = [
  {
    id: 'steel-wreck-hull-section-b3132a',
    opts: { colorway: 'grey-steel', damage: 0.5, health: 0, plate: '#8d7660', rust: '#a85a2c' },
    x: 34,
    z: -28,
    rot: 0.6,
    hit: [3.4, 3.6],
  },
  {
    id: 'steel-wreck-hull-section-b3132a',
    opts: { colorway: 'grey-steel', damage: 0.65, health: 0, plate: '#857055', rust: '#9c5228' },
    x: -44,
    z: 31,
    rot: 2.4,
    hit: [3.4, 3.6],
  },
  { id: 'iron-standing-brazier-89d117', opts: { color: '#6d5b46' }, x: 6.4, z: 4.2, rot: 0.4, hit: [0.75, 2.2] },
  { id: 'iron-standing-brazier-89d117', opts: { color: '#6d5b46' }, x: -5.4, z: -6.0, rot: 2.1, hit: [0.75, 2.2] },
  { id: 'seafront-litter-bin-2e001f', opts: {}, x: 13, z: -7, rot: 1.2, hit: [0.55, 1.15] },
  { id: 'seafront-litter-bin-2e001f', opts: {}, x: -10, z: 15, rot: 0.3, hit: [0.55, 1.15] },
  { id: 'seafront-litter-bin-2e001f', opts: {}, x: 21, z: 19, rot: 2.7, hit: [0.55, 1.15] },
  { id: 'delivery-tricycle-843727', opts: {}, x: -7.6, z: 5.2, rot: 1.9, hit: [1.3, 1.9] },
];

async function loadPolyforkProps() {
  for (const spec of PF_PROPS) {
    try {
      const mod = await import(PF_CDN + spec.id + '.mjs');
      if (typeof mod.createAsset !== 'function') continue;
      const obj = mod.createAsset(spec.opts || {});
      // габариты снимаем ДО переноса и поворота — только так это локальный след модели
      const bb = new THREE.Box3().setFromObject(obj);
      const emptyBox = !Number.isFinite(bb.min.x) || !Number.isFinite(bb.max.x);
      const hx = emptyBox ? 0.6 : Math.max(0.22, (bb.max.x - bb.min.x) * 0.45);
      const hz = emptyBox ? 0.6 : Math.max(0.22, (bb.max.z - bb.min.z) * 0.45);
      const midX = emptyBox ? 0 : (bb.max.x + bb.min.x) * 0.5;
      const midZ = emptyBox ? 0 : (bb.max.z + bb.min.z) * 0.5;
      const top = emptyBox ? 1.2 : Math.max(0.4, bb.max.y - bb.min.y);
      const y = heightAt(spec.x, spec.z) + crustY(spec.x, spec.z);
      obj.position.set(spec.x, y, spec.z);
      obj.rotation.y = spec.rot;
      obj.traverse((o) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
      });
      scene.add(obj);
      const cs = Math.cos(spec.rot);
      const sn = Math.sin(spec.rot);
      addBoxCollider(
        spec.x + midX * cs + midZ * sn,
        spec.z - midX * sn + midZ * cs,
        hx,
        hz,
        spec.rot,
        y + top,
        null
      );
    } catch (err) {
      console.warn('[polyfork] пропущен ассет', spec.id, err && err.message);
    }
  }
}

/* ---------------- модели пользователя ----------------
   Любой .glb, положенный в models/ и прописанный в models/manifest.json,
   ставится на грунт, получает тени и (по желанию) коллайдер по габаритам.
   Ничего в коде менять не нужно. */
async function loadUserModels() {
  let list = [];
  try {
    const res = await fetch('models/manifest.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    list = Array.isArray(data) ? data : data.models || [];
  } catch (_) {
    return;
  }
  if (!list.length) return;

  const loader = new GLTFLoader();
  for (const spec of list) {
    try {
      const gltf = await loader.loadAsync('models/' + spec.file);
      const obj = gltf.scene || gltf.scenes[0];
      const sc = Number.isFinite(spec.scale) ? spec.scale : 1;
      obj.scale.setScalar(sc);
      obj.updateMatrixWorld(true);

      // габариты — до поворота: локальный след модели
      const bb = new THREE.Box3().setFromObject(obj);
      const emptyBox = !Number.isFinite(bb.min.x) || !Number.isFinite(bb.max.x);
      const hx = emptyBox ? 0.5 : Math.max(0.1, (bb.max.x - bb.min.x) * 0.45);
      const hz = emptyBox ? 0.5 : Math.max(0.1, (bb.max.z - bb.min.z) * 0.45);
      const midX = emptyBox ? 0 : (bb.max.x + bb.min.x) * 0.5;
      const midZ = emptyBox ? 0 : (bb.max.z + bb.min.z) * 0.5;
      const dropY = emptyBox ? 0 : bb.min.y;

      const rot = Number.isFinite(spec.rot) ? spec.rot : 0;
      const groundY = heightAt(spec.x, spec.z) + crustY(spec.x, spec.z);
      obj.position.set(spec.x, groundY - dropY, spec.z);
      obj.rotation.y = rot;

      obj.traverse((o) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
      });
      scene.add(obj);

      if (spec.collider !== false && !emptyBox) {
        const cs = Math.cos(rot);
        const sn = Math.sin(rot);
        addBoxCollider(
          spec.x + midX * cs + midZ * sn,
          spec.z - midX * sn + midZ * cs,
          hx,
          hz,
          rot,
          groundY - dropY + (bb.max.y - bb.min.y),
          null
        );
      }
    } catch (err) {
      console.warn('[models] не загрузилась', spec.file, err && err.message);
    }
  }
}

/* ---------------- база ---------------- */
let depotGroup;
let depotBaseY = 0;
let hologram;
let hologramRing;
const glowMats = [];

function buildDepot() {
  depotGroup = new THREE.Group();
  depotBaseY = heightAt(DEPOT_POS.x, DEPOT_POS.z);
  depotGroup.position.set(DEPOT_POS.x, depotBaseY, DEPOT_POS.z);

  const pad = new THREE.Mesh(
    new THREE.CylinderGeometry(3.4, 3.62, 0.34, 64),
    new THREE.MeshStandardMaterial({ color: 0x6e6457, roughness: 0.85, metalness: 0.2, normalMap: TEX.metal ? TEX.metal.normalMap : null })
  );
  pad.position.y = 0.17;
  pad.receiveShadow = true;
  pad.castShadow = true;
  depotGroup.add(pad);

  const padTop = new THREE.Mesh(
    new THREE.CylinderGeometry(3.0, 3.0, 0.08, 64),
    new THREE.MeshStandardMaterial({ color: 0x574f44, roughness: 0.7, metalness: 0.35, normalMap: TEX.metal ? TEX.metal.normalMap : null })
  );
  padTop.position.y = 0.36;
  depotGroup.add(padTop);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x2a1c08,
    emissive: 0xffa63c,
    emissiveIntensity: 1.1,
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
    new THREE.MeshStandardMaterial({ color: 0x4d5a42, roughness: 0.66, metalness: 0.45, normalMap: TEX.metal ? TEX.metal.normalMap : null })
  );
  container.position.y = 1.2;
  container.castShadow = true;
  container.receiveShadow = true;
  depotGroup.add(container);

  const stripeMat = new THREE.MeshStandardMaterial({
    color: 0x2a1a08,
    emissive: 0xffa63c,
    emissiveIntensity: 0.9,
    roughness: 0.55,
  });
  glowMats.push(stripeMat);

  const stripe = new THREE.Mesh(new RoundedBoxGeometry(2.0, 0.11, 2.0, 3, 0.05), stripeMat);
  stripe.position.y = 1.63;
  depotGroup.add(stripe);

  if (TEX.hazard) {
    const hazardMat = new THREE.MeshStandardMaterial({
      map: TEX.hazard,
      roughness: 0.75,
      metalness: 0.3,
      normalMap: TEX.metal ? TEX.metal.normalMap : null,
    });
    const band = new THREE.Mesh(new RoundedBoxGeometry(2.04, 0.42, 2.04, 3, 0.03), hazardMat);
    band.position.y = 0.55;
    band.castShadow = true;
    depotGroup.add(band);
  }

  const lid = new THREE.Mesh(
    new RoundedBoxGeometry(2.16, 0.2, 2.16, 4, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x6a5c46, roughness: 0.62, metalness: 0.6, normalMap: TEX.metal ? TEX.metal.normalMap : null })
  );
  lid.position.y = 2.1;
  lid.castShadow = true;
  depotGroup.add(lid);

  const lightMat = new THREE.MeshStandardMaterial({
    color: 0x2a1c08,
    emissive: 0xffd48a,
    emissiveIntensity: 1.4,
    roughness: 0.5,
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
      color: 0x2a1c08,
      emissive: 0xffc46a,
      emissiveIntensity: 1.0,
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
      color: 0xffcf8a,
      transparent: true,
      opacity: 0.07,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    })
  );
  beam.position.y = 10.5;
  depotGroup.add(beam);

  const lamp = new THREE.PointLight(0xffb877, 9, 22, 2);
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
  metal: () => new THREE.MeshStandardMaterial({
    color: 0xe9e5db,
    map: EXT.metal,
    roughness: 0.42,
    metalness: 0.85,
    envMapIntensity: 1.35,
    normalMap: EXT.metalNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
  }),
  brass: () => new THREE.MeshStandardMaterial({
    color: 0xd8a866,
    map: EXT.metal,
    roughness: 0.36,
    metalness: 0.92,
    envMapIntensity: 1.5,
    normalMap: EXT.metalNormal,
    normalScale: new THREE.Vector2(0.6, 0.6),
  }),
  dark: () => new THREE.MeshStandardMaterial({
    color: 0x7d786d,
    map: EXT.metal,
    roughness: 0.62,
    metalness: 0.5,
    envMapIntensity: 1.0,
    normalMap: EXT.metalNormal,
    normalScale: new THREE.Vector2(0.8, 0.8),
  }),
  rubber: () => new THREE.MeshStandardMaterial({
    color: 0x4a463f,
    map: EXT.metal,
    roughness: 0.94,
    metalness: 0.06,
    envMapIntensity: 0.5,
    normalMap: EXT.metalNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
  }),
  plastic: (color) => new THREE.MeshStandardMaterial({
    color,
    map: EXT.metal,
    roughness: 0.46,
    metalness: 0.18,
    envMapIntensity: 1.15,
    normalMap: EXT.metalNormal,
    normalScale: new THREE.Vector2(0.7, 0.7),
  }),
  accent: () =>
    new THREE.MeshStandardMaterial({
      color: 0x3a2408,
      emissive: 0xff9c3c,
      emissiveIntensity: 0.7,
      roughness: 0.45,
      metalness: 0.2,
    }),
};

function latheZ(profile, segments = 28) {
  const pts = profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 0.0006), y));
  const geo = new THREE.LatheGeometry(pts, segments);
  geo.rotateX(Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

function makeBrushModel() {
  const g = new THREE.Group();
  const shell = PT.plastic(0x424d45);
  const metal = PT.metal();
  const brass = PT.brass();
  const rubber = PT.rubber();

  // рукоять: кисть держит её у нуля координат, головка уходит вперёд
  const handle = new THREE.Mesh(
    latheZ([
      [0.0006, 0.0],
      [0.030, 0.004],
      [0.036, 0.018],
      [0.041, 0.05],
      [0.0425, 0.085],
      [0.040, 0.12],
      [0.0365, 0.155],
      [0.036, 0.19],
      [0.039, 0.222],
      [0.041, 0.255],
      [0.038, 0.285],
      [0.031, 0.303],
      [0.0006, 0.31],
    ], 30),
    shell
  );
  handle.position.z = -0.19;
  g.add(handle);

  // резиновые кольца хвата
  for (let i = 0; i < 6; i++) {
    const t = i / 5;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.0402 - Math.abs(t - 0.5) * 0.013, 0.0038, 8, 26), rubber);
    ring.position.z = -0.125 + t * 0.2;
    g.add(ring);
  }

  // латунный хомут
  const ferrule = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.0465, 0.055, 32, 1), brass);
  ferrule.rotation.x = Math.PI / 2;
  ferrule.position.z = -0.215;
  g.add(ferrule);

  const ferruleLip = new THREE.Mesh(new THREE.TorusGeometry(0.0502, 0.0038, 10, 32), metal);
  ferruleLip.position.z = -0.188;
  g.add(ferruleLip);

  const ferruleRing = new THREE.Mesh(new THREE.TorusGeometry(0.0478, 0.0042, 10, 32), metal);
  ferruleRing.position.z = -0.242;
  g.add(ferruleRing);

  // плита головки
  const head = new THREE.Mesh(new RoundedBoxGeometry(0.148, 0.052, 0.112, 4, 0.017), shell);
  head.position.set(0, -0.018, -0.3);
  g.add(head);

  const base = new THREE.Mesh(new RoundedBoxGeometry(0.128, 0.013, 0.094, 2, 0.005), rubber);
  base.position.set(0, -0.048, -0.3);
  g.add(base);

  // винтики крепления
  for (const sx of [-0.046, 0.046]) {
    const screw = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.004, 12), metal);
    screw.rotation.x = Math.PI / 2;
    screw.position.set(sx, 0.008, -0.253);
    g.add(screw);
    const slot = new THREE.Mesh(new THREE.BoxGeometry(0.011, 0.0016, 0.0018), rubber);
    slot.position.set(sx, 0.008, -0.2555);
    g.add(slot);
  }

  // светодиодная полоска на головке
  const led = new THREE.Mesh(new THREE.BoxGeometry(0.062, 0.005, 0.009), PT.accent());
  led.position.set(0, 0.01, -0.3);
  g.add(led);

  // щетина
  const COUNT = 560;
  const bGeo = new THREE.CylinderGeometry(0.0042, 0.0026, 1, 5, 1, false);
  bGeo.translate(0, -0.5, 0);
  const bMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.85,
    metalness: 0.0,
    envMapIntensity: 0.55,
    normalMap: TEX.metal ? TEX.metal.normalMap : null,
    normalScale: new THREE.Vector2(0.35, 0.35),
  });
  const bristles = new THREE.InstancedMesh(bGeo, bMat, COUNT);
  bristles.frustumCulled = false;
  const dummy = new THREE.Object3D();
  const bcol = new THREE.Color();
  const brand = mulberry32(4242);
  for (let i = 0; i < COUNT; i++) {
    let ux;
    let uz;
    do {
      ux = brand() * 2 - 1;
      uz = brand() * 2 - 1;
    } while (Math.pow(Math.abs(ux), 3) + Math.pow(Math.abs(uz), 3) > 1);
    const edge = Math.min(1, Math.hypot(ux, uz) * 1.1);
    const len = 0.052 + (1 - edge) * 0.034 + brand() * 0.014;
    dummy.position.set(ux * 0.058, -0.05, -0.3 + uz * 0.04);
    dummy.rotation.set(uz * 0.26 * (0.5 + brand()), brand() * 6.283, -ux * 0.26 * (0.5 + brand()));
    dummy.scale.set(0.9 + brand() * 0.3, len, 0.9 + brand() * 0.3);
    dummy.updateMatrix();
    bristles.setMatrixAt(i, dummy.matrix);
    bcol.setHex(0xc9b795).offsetHSL(0, 0, (brand() - 0.5) * 0.2);
    bristles.setColorAt(i, bcol);
  }
  bristles.instanceMatrix.needsUpdate = true;
  if (bristles.instanceColor) bristles.instanceColor.needsUpdate = true;
  g.add(bristles);

  return g;
}

/* корпус машины всегда сверху и спереди от кисти: origin = точка хвата */
function makeVacuumModel() {
  const g = new THREE.Group();
  const shell = PT.plastic(0x4b5149);
  const metal = PT.metal();
  const rubber = PT.rubber();
  const accent = PT.accent();
  const CY = 0.115; // высота корпуса над кистью

  const body = new THREE.Mesh(
    latheZ([
      [0.0006, 0.0],
      [0.048, 0.004],
      [0.075, 0.026],
      [0.082, 0.07],
      [0.078, 0.14],
      [0.064, 0.19],
      [0.044, 0.218],
      [0.0006, 0.222],
    ], 30),
    shell
  );
  body.rotation.y = Math.PI;
  body.position.set(0, CY, -0.02);
  g.add(body);

  const bellProfile = [];
  for (let i = 0; i <= 14; i++) {
    const t = i / 14;
    bellProfile.push([0.072 + Math.pow(t, 1.7) * 0.078, t * 0.15]);
  }
  const bell = new THREE.Mesh(latheZ(bellProfile, 40), metal);
  bell.rotation.y = Math.PI;
  bell.position.set(0, CY, -0.235);
  g.add(bell);

  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.149, 0.013, 12, 44), metal);
  lip.position.set(0, CY, -0.385);
  g.add(lip);

  for (let i = 0; i < 5; i++) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.005, 0.155, 0.005), metal);
    bar.position.set(0, CY, -0.3);
    bar.rotation.z = (i / 5) * Math.PI;
    g.add(bar);
  }

  for (let i = 0; i < 3; i++) {
    const r = new THREE.Mesh(new THREE.TorusGeometry(0.079 + i * 0.019, 0.0062, 8, 34), accent);
    r.position.set(0, CY, -0.25 - i * 0.05);
    toolRings.push(r);
    g.add(r);
  }

  // прозрачный контейнер с мусором
  const canisterMat = new THREE.MeshPhysicalMaterial({
    color: 0xd8d2c4,
    roughness: 0.12,
    metalness: 0,
    transparent: true,
    opacity: 0.3,
    transmission: 0.55,
    thickness: 0.03,
    envMapIntensity: 1.4,
  });
  const canister = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.13, 24, 1, true), canisterMat);
  canister.rotation.x = Math.PI / 2;
  canister.position.set(0.082, CY + 0.012, -0.1);
  g.add(canister);
  const dustFill = new THREE.Mesh(
    new THREE.CylinderGeometry(0.046, 0.046, 0.07, 20),
    new THREE.MeshStandardMaterial({ color: 0x53412d, roughness: 0.95, metalness: 0.05 })
  );
  dustFill.rotation.x = Math.PI / 2;
  dustFill.position.set(0.082, CY + 0.012, -0.085);
  g.add(dustFill);

  for (let i = 0; i < 5; i++) {
    const vent = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.006, 0.007), rubber);
    vent.position.set(0, CY + 0.077, -0.055 - i * 0.026);
    g.add(vent);
  }

  // вилка: две стойки от корпуса к перекладине
  for (const sx of [-0.05, 0.05]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.16, 10), metal);
    post.position.set(sx, 0.015, -0.015);
    post.rotation.x = -0.16;
    g.add(post);
    const bolt = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.019, 0.014, 10), metal);
    bolt.rotation.z = Math.PI / 2;
    bolt.position.set(sx, -0.032, 0.0);
    g.add(bolt);
  }
  const yoke = new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.026, 0.055), metal);
  yoke.position.set(0, CY - 0.078, -0.025);
  g.add(yoke);

  // перекладина, за которую держится кисть
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.021, 0.021, 0.2, 16), rubber);
  bar.rotation.z = Math.PI / 2;
  bar.position.set(0, -0.03, 0.015);
  g.add(bar);
  for (const sx of [-0.099, 0.099]) {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.027, 0.027, 0.013, 14), metal);
    cap.rotation.z = Math.PI / 2;
    cap.position.set(sx, -0.03, 0.015);
    g.add(cap);
  }

  // спуск и манжета
  const trigger = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.046, 0.026), metal);
  trigger.position.set(0, -0.075, -0.005);
  trigger.rotation.x = 0.34;
  g.add(trigger);
  const wrist = new THREE.Mesh(new THREE.TorusGeometry(0.043, 0.011, 8, 18), rubber);
  wrist.position.set(0, -0.088, 0.055);
  wrist.rotation.x = Math.PI / 2 - 0.25;
  g.add(wrist);

  // гофрошланг
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, CY + 0.03, -0.01),
    new THREE.Vector3(0.035, CY + 0.02, 0.13),
    new THREE.Vector3(0.1, 0.0, 0.21),
    new THREE.Vector3(0.15, -0.14, 0.17),
  ]);
  const hose = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, 0.018, 9, false), rubber);
  g.add(hose);
  const tan = new THREE.Vector3();
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    const rib = new THREE.Mesh(new THREE.TorusGeometry(0.02, 0.004, 6, 14), rubber);
    rib.position.copy(curve.getPointAt(t));
    tan.copy(curve.getTangentAt(t));
    rib.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), tan);
    g.add(rib);
  }

  return g;
}

function makePlasmaModel() {
  const g = new THREE.Group();
  const shell = PT.plastic(0x3b403c);
  const metal = PT.metal();
  const rubber = PT.rubber();
  const accent = PT.accent();
  const CY = 0.105;

  const body = new THREE.Mesh(
    latheZ([
      [0.0006, 0.0],
      [0.046, 0.004],
      [0.08, 0.02],
      [0.088, 0.055],
      [0.085, 0.13],
      [0.074, 0.185],
      [0.055, 0.218],
      [0.0006, 0.224],
    ], 30),
    shell
  );
  body.rotation.y = Math.PI;
  body.position.set(0, CY, -0.05);
  g.add(body);

  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.005, 0.024, 0.11), metal);
    fin.position.set(Math.cos(a) * 0.09, CY + Math.sin(a) * 0.09, -0.16);
    fin.rotation.z = a - Math.PI / 2;
    g.add(fin);
  }

  const shroud = new THREE.Mesh(
    latheZ([
      [0.0006, 0.0],
      [0.04, 0.004],
      [0.066, 0.018],
      [0.08, 0.05],
      [0.079, 0.07],
    ], 28),
    metal
  );
  shroud.rotation.y = Math.PI;
  shroud.position.set(0, CY, -0.265);
  g.add(shroud);

  const core = new THREE.Mesh(
    new THREE.CylinderGeometry(0.036, 0.028, 0.12, 20, 1, false),
    new THREE.MeshPhysicalMaterial({
      color: 0x2a1608,
      emissive: 0xffb35c,
      emissiveIntensity: 1.4,
      roughness: 0.1,
      metalness: 0,
      transparent: true,
      opacity: 0.85,
      envMapIntensity: 1.6,
    })
  );
  core.rotation.x = Math.PI / 2;
  core.position.set(0, CY, -0.315);
  g.add(core);

  const coil = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.012, 10, 40), accent);
  coil.position.set(0, CY, -0.09);
  toolRings.push(coil);
  g.add(coil);

  const coil2 = new THREE.Mesh(new THREE.TorusGeometry(0.082, 0.009, 10, 40), accent);
  coil2.position.set(0, CY, -0.215);
  toolRings.push(coil2);
  g.add(coil2);

  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const prong = new THREE.Mesh(new RoundedBoxGeometry(0.019, 0.019, 0.16, 2, 0.008), metal);
    prong.position.set(Math.cos(a) * 0.056, CY + Math.sin(a) * 0.056, -0.36);
    prong.rotation.z = a;
    g.add(prong);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.011, 10, 8), accent);
    tip.position.set(Math.cos(a) * 0.056, CY + Math.sin(a) * 0.056, -0.44);
    g.add(tip);
  }

  // вилка и перекладина под кисть
  for (const sx of [-0.048, 0.048]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.15, 10), metal);
    post.position.set(sx, 0.012, -0.02);
    post.rotation.x = -0.16;
    g.add(post);
    const bolt = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.013, 10), metal);
    bolt.rotation.z = Math.PI / 2;
    bolt.position.set(sx, -0.03, 0.0);
    g.add(bolt);
  }
  const yoke = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.024, 0.05), metal);
  yoke.position.set(0, CY - 0.072, -0.03);
  g.add(yoke);

  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.19, 16), rubber);
  bar.rotation.z = Math.PI / 2;
  bar.position.set(0, -0.028, 0.012);
  g.add(bar);
  for (const sx of [-0.094, 0.094]) {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.012, 14), metal);
    cap.rotation.z = Math.PI / 2;
    cap.position.set(sx, -0.028, 0.012);
    g.add(cap);
  }

  const trigger = new THREE.Mesh(new THREE.BoxGeometry(0.017, 0.044, 0.024), metal);
  trigger.position.set(0, -0.07, -0.008);
  trigger.rotation.x = 0.34;
  g.add(trigger);

  const gauge = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.011, 18), metal);
  gauge.rotation.x = Math.PI / 2;
  gauge.position.set(0, CY + 0.083, -0.06);
  g.add(gauge);
  const needle = new THREE.Mesh(new THREE.BoxGeometry(0.0022, 0.016, 0.002), accent);
  needle.position.set(0, CY + 0.087, -0.067);
  needle.rotation.z = 0.7;
  g.add(needle);

  return g;
}

function buildTool() {
  toolGroup = new THREE.Group();
  toolGroup.position.copy(TOOL_BASE);

  const lamp = new THREE.PointLight(0xffc98a, 1.4, 18, 2);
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

/* ---------------- руки робота от первого лица ---------------- */
let armsGroup = null;
let armRight = null;
let armLeft = null;

function makeArm(shoulder, grip, thick) {
  const g = new THREE.Group();
  g.position.copy(shoulder);
  const dir = grip.clone().sub(shoulder);
  g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), dir.clone().normalize());
  const len = dir.length();

  const nMap = TEX.metal ? TEX.metal.normalMap : null;
  const rMap = TEX.metal ? TEX.metal.roughnessMap : null;
  const skin = new THREE.MeshStandardMaterial({ color: 0xa89f90, roughness: 0.6, metalness: 0.6, normalMap: nMap, roughnessMap: rMap });
  const rust = new THREE.MeshStandardMaterial({ color: 0x8a4a28, roughness: 0.85, metalness: 0.3, normalMap: nMap });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3a352d, roughness: 0.75, metalness: 0.45, normalMap: nMap });

  const segLen = len * 0.7;
  const upper = new THREE.Mesh(new RoundedBoxGeometry(thick, thick * 0.92, segLen, 3, thick * 0.3), skin);
  upper.position.z = -segLen * 0.5;
  g.add(upper);

  const joint = new THREE.Mesh(new RoundedBoxGeometry(thick * 1.18, thick * 1.1, thick * 0.42, 3, thick * 0.18), rust);
  joint.position.z = -thick * 0.1;
  g.add(joint);

  const cuff = new THREE.Mesh(new RoundedBoxGeometry(thick * 1.16, thick * 1.06, thick * 0.5, 3, thick * 0.2), rust);
  cuff.position.z = -segLen - thick * 0.18;
  g.add(cuff);

  const handLen = len * 0.24;
  const hand = new THREE.Mesh(new RoundedBoxGeometry(thick * 1.06, thick * 0.96, handLen, 3, thick * 0.22), dark);
  hand.position.z = -segLen - thick * 0.45 - handLen * 0.5;
  g.add(hand);

  for (let i = -1; i <= 1; i++) {
    const finger = new THREE.Mesh(new RoundedBoxGeometry(thick * 0.26, thick * 0.28, thick * 0.62, 2, thick * 0.1), dark);
    finger.position.set(i * thick * 0.33, -thick * 0.12, -segLen - thick * 0.45 - handLen - thick * 0.24);
    g.add(finger);
  }
  return g;
}

const TOOL_BASE = new THREE.Vector3(0.36, -0.26, -0.6);

function buildArms() {
  armsGroup = new THREE.Group();

  // правая рука держит инструмент — её двигаем вместе с ним
  armRight = new THREE.Group();
  armRight.add(makeArm(new THREE.Vector3(0.66, -0.72, 0.1), new THREE.Vector3(0.35, -0.27, -0.585), 0.12));

  // левая — свободна, только дышит
  armLeft = new THREE.Group();
  armLeft.add(makeArm(new THREE.Vector3(-0.68, -0.86, 0.06), new THREE.Vector3(-0.24, -0.52, -0.58), 0.12));

  armsGroup.add(armRight);
  armsGroup.add(armLeft);
  camera.add(armsGroup);
}

function buildBrushIndicator() {
  const arr = [];
  const push = (a, b, c) => arr.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  const pt = (t, r) => [Math.cos(t) * r, 0, Math.sin(t) * r];

  // 8 тонких дуг по краю зоны
  const arcs = 8;
  const inner = 0.9;
  for (let i = 0; i < arcs; i++) {
    const a0 = (i / arcs) * Math.PI * 2 + 0.08;
    const a1 = ((i + 1) / arcs) * Math.PI * 2 - 0.08;
    for (let k = 0; k < 5; k++) {
      const t0 = a0 + (a1 - a0) * (k / 5);
      const t1 = a0 + (a1 - a0) * ((k + 1) / 5);
      const A = pt(t0, inner);
      const B = pt(t0, 1);
      const C = pt(t1, 1);
      const D = pt(t1, inner);
      push(A, B, C);
      push(A, C, D);
    }
  }

  // 4 засечки к центру
  for (let i = 0; i < 4; i++) {
    const t = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const A = pt(t - 0.014, 0.55);
    const B = pt(t + 0.014, 0.55);
    const C = pt(t + 0.014, 0.88);
    const D = pt(t - 0.014, 0.88);
    push(A, B, C);
    push(A, C, D);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));

  const material = new THREE.MeshBasicMaterial({
    color: 0xffc46a,
    transparent: true,
    opacity: 0.5,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });

  const mesh = new THREE.Mesh(geo, material);
  mesh.renderOrder = 3;

  const group = new THREE.Group();
  group.add(mesh);
  group.visible = false;
  scene.add(group);

  brushRing = mesh;
  brushDisc = null;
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
let dustAcc = 0;
let sparkAcc = 0;
const _dustP = new THREE.Vector3();
let lastScrubSound = 0;

function buildToolFx() {
  const beamGeo = new THREE.CylinderGeometry(0.052, 0.016, 1, 10, 1, true);
  beamGeo.translate(0, 0.5, 0);
  beamMesh = new THREE.Mesh(
    beamGeo,
    new THREE.MeshBasicMaterial({
      color: 0xffe2b4,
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
      color: 0xffe6c2,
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
      map: makeGlowTexture('rgba(255,246,225,1)', 'rgba(255,150,60,0.55)'),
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
  nozzleWorld.set(0.36, -0.18, -1.0).applyMatrix4(camera.matrixWorld);
  const tier = toolTier();
  let beamOn = false;
  let coneOn = false;

  if (cleaning && hit) {
    const r = toolRadius();
    // пыль поднимается только там, где реально есть грязь
    const dirtHere = clamp(dirtAt(hit.x, hit.z), 0, 1);
    const hasDirt = dirtHere > 0.04;

    scrubPhase += dt * (tier === 0 ? 27 : 38);

    if (tier === 0) {
      // щётка: трёт — пыль летит в стороны, инструмент ходит туда-сюда
      scrubAmount = Math.min(1, scrubAmount + dt * 9);
      if (hasDirt) {
        dustAcc += dt * (80 + 70 * dirtHere);
        while (dustAcc >= 1) {
          dustAcc -= 1;
          const a = Math.random() * Math.PI * 2;
          const rr = Math.sqrt(Math.random()) * r * 0.8;
          _dustP.set(hit.x + Math.cos(a) * rr, 0, hit.z + Math.sin(a) * rr);
          _dustP.y = heightAt(_dustP.x, _dustP.z) + crustY(_dustP.x, _dustP.z);
          emitDust(_dustP, 0, 0.2, 1.3, 0.9, 0xd6bd97);
        }
      } else {
        dustAcc = 0;
      }
      if (actx && actx.currentTime - lastScrubSound > 0.055) {
        lastScrubSound = actx.currentTime;
        sfxScrub();
      }
      stopSustain();
    } else if (tier === 1) {
      // пылесос: пыль стягивается в раструб
      scrubAmount = Math.max(0, scrubAmount - dt * 6);
      if (hasDirt) {
        dustAcc += dt * (110 + 90 * dirtHere);
        while (dustAcc >= 1) {
          dustAcc -= 1;
          const a = Math.random() * Math.PI * 2;
          const rr = Math.sqrt(Math.random()) * r;
          _dustP.set(hit.x + Math.cos(a) * rr, 0, hit.z + Math.sin(a) * rr);
          _dustP.y = heightAt(_dustP.x, _dustP.z) + crustY(_dustP.x, _dustP.z) + 0.04;
          emitDust(_dustP, 1, 0.04, 0, 0, 0xd3bd97);
        }
      } else {
        dustAcc = 0;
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

      if (hasDirt) {
        sparkAcc += dt * (150 + 80 * dirtHere);
        while (sparkAcc >= 1) {
          sparkAcc -= 1;
          emitSpark(hit, Math.random() < 0.5 ? 0xffd27a : 0xff8a3c, 2.6);
        }
        dustAcc += dt * (12 + 14 * dirtHere);
        while (dustAcc >= 1) {
          dustAcc -= 1;
          emitDust(hit, 0, 0.4, 0.7, 1.6, 0xb3a08c);
        }
      } else {
        sparkAcc = 0;
        dustAcc = 0;
      }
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
    } else if (cleaning && hit) {
      // лёгкая вибрация работающего инструмента
      toolModel.position.x = Math.sin(scrubPhase) * 0.0045;
      toolModel.position.z = 0;
      toolModel.rotation.z = Math.sin(scrubPhase * 0.8) * 0.013;
      toolModel.rotation.x = Math.cos(scrubPhase * 0.7) * 0.007;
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

function makeDustSprite(size, blobs) {
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  const rand = mulberry32(blobs * 131 + size);
  for (let i = 0; i < blobs; i++) {
    const r = size * (0.14 + rand() * 0.2);
    const cx = size / 2 + (rand() - 0.5) * size * 0.36;
    const cy = size / 2 + (rand() - 0.5) * size * 0.36;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, 'rgba(255,255,255,0.85)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.34)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const dustSprite = makeDustSprite(64, 7);
const sparkSprite = makeDustSprite(64, 3);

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
    map: opts.map || null,
    alphaTest: 0.01,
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

const dustPool = createPool(420, { size: 0.3, opacity: 0.62, blending: THREE.NormalBlending, map: dustSprite });
const sparkPool = createPool(260, { size: 0.2, opacity: 0.9, blending: THREE.AdditiveBlending, map: sparkSprite });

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
player.pos.y = heightAt(player.pos.x, player.pos.z) + crustY(player.pos.x, player.pos.z);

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
    const gy = heightAt(x, z) + crustY(x, z);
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
    activeTool: state.activeTool,
    bagLevel: state.bagLevel,
    bootsLevel: state.bootsLevel,
    scrap: state.scrap,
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
  state.activeTool = clamp(Number(data.activeTool) || 0, 0, unlockedTier());
  state.bagLevel = clamp(Number(data.bagLevel) || 0, 0, BAG.values.length - 1);
  state.bootsLevel = clamp(Number(data.bootsLevel) || 0, 0, BOOTS.values.length - 1);
  state.scrap = clamp(Number(data.scrap) || 0, 0, 100000);
  if (typeof data.sectors === 'string' && data.sectors.length === SECTORS * SECTORS) {
    for (let i = 0; i < SECTORS * SECTORS; i++) state.sectors[i] = data.sectors[i] === '1';
  }

  if (typeof data.dirt === 'string' && data.dirt) decodeDirt(data.dirt);
  // площадка приёмки должна быть чистой и в старых сохранениях
  clearDepotArea();
  computeSectorStats();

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
  updateCrust(true);          // после загрузки сразу считаем нормали корки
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

const COMPASS_PPD = 2.2;

function initCompass() {
  if (!compassTrack) return;
  const names = { 0: 'С', 45: 'СВ', 90: 'В', 135: 'ЮВ', 180: 'Ю', 225: 'ЮЗ', 270: 'З', 315: 'СЗ' };
  let html = '';
  for (let a = -180; a <= 540; a += 15) {
    const norm = ((a % 360) + 360) % 360;
    const x = ((a + 180) * COMPASS_PPD).toFixed(1);
    if (names[norm] !== undefined) html += `<span style="left:${x}px">${names[norm]}</span>`;
    else html += `<i style="left:${x}px"></i>`;
  }
  compassTrack.innerHTML = html;
}

function updateHUD(dt) {
  const cap = capacity();
  bagFill.style.width = `${clamp((state.bag / cap) * 100, 0, 100)}%`;
  bagFill.classList.toggle('full', state.bag >= cap - 0.5);
  bagText.textContent = `${Math.min(cap, Math.ceil(state.bag))} / ${cap}`;
  toolNameEl.textContent = `${TOOL.names[toolTier()]} · ур. ${toolSubLevel() + 1}/3`;

  hudTimer += dt;
  if (hudTimer < 0.1) return;
  hudTimer = 0;

  moneyEl.textContent = Math.round(state.money);
  invDirtEl.textContent = Math.ceil(state.bag);
  invScrapEl.textContent = state.scrap;

  progressEl.textContent = `${Math.round(cleanedArea())} м²`;

  const cs = sectorOf(player.pos.x, player.pos.z);
  const csProgress = sectorProgress(cs);
  sectorEl.textContent = `${sectorName(cs)} · ${Math.round(csProgress * 100)}%`;
  sectorEl.classList.toggle('done', state.sectors[cs] || csProgress >= SECTOR_DONE_EPS);
  progressFill.style.width = `${clamp(csProgress * 100, 0, 100)}%`;

  const tierNow = toolTier();
  const unlocked = unlockedTier();
  for (let i = 0; i < slotEls.length; i++) {
    slotEls[i].classList.toggle('on', i === tierNow);
    slotEls[i].classList.toggle('locked', i > unlocked);
  }

  if (compassTrack) {
    const heading = ((((-player.yaw * 180) / Math.PI) % 360) + 360) % 360;
    const cw = (compassTrack.parentElement && compassTrack.parentElement.clientWidth) || 268;
    compassTrack.style.transform = `translateX(${(cw / 2 - (heading + 180) * COMPASS_PPD).toFixed(1)}px)`;
  }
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
  mapData.dirtImage = mapDirtCanvas;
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
    ? `<button class="buy locked" disabled><svg class="icon tiny"><use href="#ic-lock"/></svg>${cost} кр.</button>`
    : `<button class="buy" ${canBuy ? '' : 'disabled'} data-buy="${opts.id}">УЛУЧШИТЬ<br><span>${cost} кр.</span></button>`;

  return `
    <div class="shop-item ${locked ? 'is-locked' : ''} tier-${tier}">
      <div class="hex">
        <div class="hex-in"></div>
        <svg class="icon shop-icon"><use href="#${icon}"/></svg>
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
  shopMoney.textContent = `${Math.round(state.money)} кр.`;
  shopList.innerHTML = '';

  // --- инструмент ---
  const lvl = state.toolLevel;
  const maxLvl = TOOL.costs.length - 1;
  const tier = tierOfLevel(lvl);
  const isMaxTool = lvl >= maxLvl;
  const toolCost = isMaxTool ? 0 : TOOL.costs[lvl + 1];
  const nextTierIndex = !isMaxTool ? tierOfLevel(lvl + 1) : tier;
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
    const prevTier = tierOfLevel(lvl);
    state.toolLevel = lvl + 1;
    const newTier = tierOfLevel(state.toolLevel);
    if (newTier !== prevTier) {
      state.activeTool = newTier;
      updateToolModel();
      sfxUnlock();
      showBanner(`Новый инструмент: ${TOOL.names[newTier]} — клавиши 1/2/3`, 3800);
    } else {
      sfxBuy();
      showBanner(`${TOOL.names[toolTier()]} → ур. ${toolSubLevel() + 1}/3`);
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
  showBanner(`Сдано → +${earned} кр.`);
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

  let ground = heightAt(player.pos.x, player.pos.z) + crustY(player.pos.x, player.pos.z);
  // площадка приёмки — твёрдая: на неё можно зайти, но не провалиться внутрь
  if (dCenter < 3.42) ground = Math.max(ground, depotBaseY + 0.36);

  // физические объекты: лом и кучи — сквозь них не пройти, на низкие можно запрыгнуть
  const PLAYER_R = 0.36;
  for (let i = 0; i < colliders.length; i++) {
    const c = colliders[i];
    if (c.item && !c.item.alive) continue;
    if (!Number.isFinite(c.x) || !Number.isFinite(c.z)) continue;
    const dx = player.pos.x - c.x;
    const dz = player.pos.z - c.z;

    if (!c.box) {
      const rr = c.r + PLAYER_R;
      const d2 = dx * dx + dz * dz;
      if (d2 > rr * rr) continue;
      if (player.pos.y > c.top - 0.16) {
        ground = Math.max(ground, c.top);
        continue;
      }
      const d = Math.sqrt(d2) || 0.001;
      player.pos.x = clamp(c.x + (dx / d) * rr, -limit, limit);
      player.pos.z = clamp(c.z + (dz / d) * rr, -limit, limit);
    } else {
      // в локальную систему коробки
      const cs = Math.cos(c.rot);
      const sn = Math.sin(c.rot);
      const lx = dx * cs - dz * sn;
      const lz = dx * sn + dz * cs;
      const ex = c.hx + PLAYER_R;
      const ez = c.hz + PLAYER_R;
      if (Math.abs(lx) > ex || Math.abs(lz) > ez) continue;
      if (player.pos.y > c.top - 0.16) {
        ground = Math.max(ground, c.top);
        continue;
      }
      let nlx = lx;
      let nlz = lz;
      if (ex - Math.abs(lx) < ez - Math.abs(lz)) nlx = (lx < 0 ? -1 : 1) * ex;
      else nlz = (lz < 0 ? -1 : 1) * ez;
      player.pos.x = clamp(c.x + nlx * cs + nlz * sn, -limit, limit);
      player.pos.z = clamp(c.z - nlx * sn + nlz * cs, -limit, limit);
    }
    const g2 = heightAt(player.pos.x, player.pos.z) + crustY(player.pos.x, player.pos.z);
    ground = Math.max(ground, g2);
  }

  if (!Number.isFinite(player.pos.x) || !Number.isFinite(player.pos.y) || !Number.isFinite(player.pos.z)) {
    console.warn('[player] координаты стали NaN — возврат на базу');
    player.pos.set(5, 0, 12);
    player.pos.y = heightAt(player.pos.x, player.pos.z) + crustY(player.pos.x, player.pos.z);
    player.vel.set(0, 0, 0);
  }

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
      if (dirtAt(player.pos.x, player.pos.z) > 0.05) {
        emitDust(new THREE.Vector3(player.pos.x, ground + 0.05, player.pos.z), 0, 0.32, 0.4, 0.45, 0xc0ac8f);
      }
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

  if (armsGroup) {
    armsGroup.position.y = Math.sin(bobTime) * 0.007;
    armsGroup.position.x = Math.cos(bobTime * 0.5) * 0.006;
  }

  if (armRight) {
    let dx = (toolGroup.position.x - TOOL_BASE.x) * 0.9;
    let dy = (toolGroup.position.y - TOOL_BASE.y) * 0.9;
    let dz = (toolGroup.position.z - TOOL_BASE.z) * 0.5;
    let rz = toolGroup.rotation.z * 0.5;
    let rx = 0;
    if (toolModel) {
      dx += toolModel.position.x * 0.95;
      dz += toolModel.position.z * 0.95;
      rz += toolModel.rotation.z * 0.35;
      rx += toolModel.rotation.x * 0.3;
    }
    armRight.position.set(dx, dy, dz);
    armRight.rotation.set(rx, 0, rz);
  }

  if (armLeft) {
    armLeft.position.set(0, Math.sin(bobTime * 0.9 + 1) * 0.008, 0);
    armLeft.rotation.set(Math.sin(bobTime * 0.7) * 0.02, 0, Math.sin(bobTime * 0.5) * 0.015);
  }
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
    indicator.position.set(hit.x, hit.y + 0.05, hit.z);
    indicator.scale.setScalar(r * 0.78);
    brushRing.material.opacity = mouseDown ? 0.66 : 0.32;
  } else {
    indicator.visible = false;
  }

  crosshair.classList.toggle('active', !!scrap || (!!hit && mouseDown));

  let promptText = '';
  const distToDepot = Math.hypot(player.pos.x - DEPOT_POS.x, player.pos.z - DEPOT_POS.z);
  const bagFull = state.bag >= capacity() - 0.5;

  if (distToDepot <= DEPOT_RADIUS) {
    promptText = state.bag >= 0.5 ? `E — сдать (+${Math.round(state.bag * PRICE)} кр.)` : 'Пункт приёма пуст — идите чистить';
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
      state.scrap += 1;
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
let frameErrShown = false;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  try {
  if (!running) player.yaw += dt * 0.035;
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

  // планета медленно вращается вокруг своей оси
  if (earthMesh) earthMesh.rotation.y += dt * 0.02;

  // небо: солнце совпадает с направлением света, облака плывут, купол держится на камере
  if (skyDome) {
    skyUniforms.uSunDir.value.copy(SUN_OFFSET).normalize();
    skyUniforms.uTime.value = t;
    skyDome.position.set(camera.position.x, camera.position.y, camera.position.z);
  }

  updateSun();

  if (sectorMountDirty) {
    sectorMountTimer += dt;
    if (sectorMountTimer > 1.2) {
      sectorMountTimer = 0;
      sectorMountDirty = false;
      refreshSectorMounts();
    }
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

  } catch (err) {
    if (!frameErrShown) {
      frameErrShown = true;
      reportError('Кадр: ' + (err && (err.stack || err.message || err)));
    }
  }

  if (gradePass) gradePass.uniforms.uTime.value = t;

  if (composer && postEnabled) {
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
    if (gradePass) gradePass.uniforms.uRes.value.set(w, h);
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
  if (document.pointerLockElement !== canvas) {
    // пробуем вернуть захват мыши; если браузер откажет — работаем перетаскиванием
    lockBlocked = false;
    requestLock();
    dragging = true;
    mouseDown = true;
    return;
  }
  mouseDown = true;
});
window.addEventListener('mouseup', () => {
  mouseDown = false;
  dragging = false;
});

canvas.addEventListener('click', () => {
  if (running && !shopOpen && !mapOpen && document.pointerLockElement !== canvas) {
    lockBlocked = false;
    requestLock();
  }
});

pauseScreen.addEventListener('click', () => {
  lockBlocked = false;
  pauseScreen.classList.add('hidden');
  if (running) requestLock();
});

document.getElementById('btn-map-open').addEventListener('click', () => {
  if (running) toggleMap(true);
});
document.getElementById('btn-map-close').addEventListener('click', () => toggleMap(false));

document.addEventListener('keydown', (e) => {
  if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
    if (running && !shopOpen) {
      e.preventDefault();
      selectTool(Number(e.code.slice(5)) - 1);
      return;
    }
  }
  if (e.code === 'Numpad1' || e.code === 'Numpad2' || e.code === 'Numpad3') {
    if (running && !shopOpen) {
      e.preventDefault();
      selectTool(Number(e.code.slice(6)) - 1);
      return;
    }
  }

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

document.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyP' || shopOpen || mapOpen) return;
  postEnabled = !postEnabled;
  try {
    showBanner('Пост-обработка: ' + (postEnabled ? 'вкл' : 'выкл'), 1100);
  } catch (_) {}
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
  const _tools = document.getElementById('tools');
  const _howto = document.getElementById('howto');
  if (_tools) _tools.classList.add('hidden');
  if (_howto) _howto.classList.add('hidden');
  bigmapScreen.classList.add('hidden');
  shopScreen.classList.add('hidden');
  pauseScreen.classList.add('hidden');
  mapOpen = false;
  shopOpen = false;
  hud.classList.remove('hidden');
  running = true;
  player.pos.set(5, 0, 12);
  player.pos.y = heightAt(player.pos.x, player.pos.z) + crustY(player.pos.x, player.pos.z);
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
  state.scrap = 0;
  state.sectors.fill(false);
  highlightSector = -1;
  computeSectorStats();
  dirt.fill(1);
  dirtRemaining = DIRT_TOTAL;
  clearDepotArea();
  computeSectorStats();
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
try {
  maxAniso = Math.min(16, renderer.capabilities.getMaxAnisotropy());
} catch (_) {}
try {
  TEX.sand = makeSandTextures();
} catch (_) {
  TEX.sand = null;
}
try {
  TEX.metal = makeWornMetalTextures();
} catch (_) {
  TEX.metal = null;
}
try {
  TEX.hazard = makeHazardTexture();
} catch (_) {
  TEX.hazard = null;
}

clearDepotArea();

buildSky();
const reportError = (msg) => {
  console.error('[error]', msg);
  if (window.__err) window.__err(msg);
};
const safeBuild = (name, fn) => {
  try {
    fn();
  } catch (err) {
    reportError('Сборка «' + name + '»: ' + (err && (err.stack || err.message || err)));
  }
};

safeBuild('terrain', buildTerrain);
safeBuild('scrapHeaps', buildScrapHeaps);
safeBuild('mountains', buildMountains);
safeBuild('dirt', buildDirt);
safeBuild('garbage', buildGarbage);
loadPolyforkProps();
loadUserModels();
buildDepot();
buildTool();
buildArms();
buildBrushIndicator();
buildToolFx();
buildSectorLines();
computeSectorStats();
{
  const cs0 = sectorOf(player.pos.x, player.pos.z);
  rebuildSectorHighlight(cs0 % SECTORS, Math.floor(cs0 / SECTORS));
}

initCompass();
load();
updateToolModel();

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


/* ---------------- меню: главный экран, инструменты, справка ---------------- */
const toolsScreen = document.getElementById('tools');
const howtoScreen = document.getElementById('howto');
const toolGrid = document.getElementById('tool-grid');
const toolNote = document.getElementById('tools-note');
const toolsMoney = document.getElementById('tools-money');
const startLabel = document.getElementById('start-label');
const startSub = document.getElementById('start-sub');
const toolsSub = document.getElementById('tools-sub');
const menuMeta = document.getElementById('menu-meta');
const resetBtn = document.getElementById('btn-reset');

const SECTOR_TOTAL = SECTORS * SECTORS;
const cleanedSectors = () => state.sectors.reduce((n, v) => n + (v ? 1 : 0), 0);
const tierUnlockCost = (tier) => TOOL.costs[Math.min(tier * 3, TOOL.costs.length - 1)];

function refreshMenu() {
  const hasProgress = cleanedSectors() > 0 || state.money > 0 || state.toolLevel > 0;
  startLabel.textContent = hasProgress ? 'ПРОДОЛЖИТЬ' : 'НАЧАТЬ СМЕНУ';
  startSub.textContent = hasProgress ? 'смена продолжается' : 'уборка участка';
  toolsSub.textContent =
    TOOL.names[toolTier()].toLowerCase() + ' · ур. ' + (toolSubLevel() + 1) + '/3';
  menuMeta.textContent =
    state.money + ' кр. · ' + cleanedSectors() + ' / ' + SECTOR_TOTAL + ' секторов';
  resetBtn.classList.toggle('hidden', !hasProgress);
}

function buildToolDeck() {
  const maxTier = unlockedTier();
  const active = toolTier();
  toolGrid.innerHTML = '';
  TOOL.names.forEach((name, i) => {
    const unlocked = i <= maxTier;
    const inHand = unlocked && i === active;
    const card = document.createElement('button');
    card.className = 'tool-card' + (inHand ? ' on' : '') + (unlocked ? '' : ' locked');
    card.dataset.tier = String(i);
    const status = inHand
      ? 'В РУКЕ'
      : unlocked
        ? 'ОТКРЫТ'
        : 'ЗАКРЫТ · ' + tierUnlockCost(i) + ' КР.';
    const step = inHand ? toolSubLevel() + 1 + ' / 3' : unlocked ? 'открыт' : 'закрыт';
    card.innerHTML =
      '<svg class="cine-ic"><use href="#' + TOOL.icons[i] + '"></use></svg>' +
      '<h3>' + name + '</h3>' +
      '<div class="t-status' + (inHand ? ' on' : '') + '">' + status + '</div>' +
      '<div class="t-stats">' +
      '<span>радиус</span><b>' + TOOL.radius[i * 3].toFixed(2).replace('.', ',') + ' м</b>' +
      '<span>сила</span><b>' + TOOL.power[i * 3] + '</b>' +
      '<span>ступень</span><b>' + step + '</b>' +
      '</div>';
    card.addEventListener('click', () => onPickTool(i));
    toolGrid.appendChild(card);
  });
  toolsMoney.textContent = state.money + ' кр.';
}

function onPickTool(i) {
  if (i > unlockedTier()) {
    toolNote.textContent =
      '«' + TOOL.names[i] + '» откроется в мастерской за ' + tierUnlockCost(i) + ' кр.';
    return;
  }
  selectTool(i);
  toolNote.textContent =
    'в руках: ' + TOOL.names[i].toLowerCase() + ' · ступень ' + (toolSubLevel() + 1) + '/3';
  buildToolDeck();
  refreshMenu();
}

function cineShow(id) {
  [startScreen, toolsScreen, howtoScreen].forEach((el) => {
    if (el) el.classList.toggle('hidden', el.id !== id);
  });
  if (id === 'tools') {
    buildToolDeck();
    toolNote.textContent = 'выбери инструмент, чтобы взять его в руку';
  }
  if (id === 'start') refreshMenu();
}

function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen();
    }
  } catch (_) {}
}

const btnTools = document.getElementById('btn-tools');
const btnToolsBack = document.getElementById('btn-tools-back');
const btnHowto = document.getElementById('btn-howto');
const btnHowtoBack = document.getElementById('btn-howto-back');
const btnHowtoPlay = document.getElementById('btn-howto-play');
const btnFullscreen = document.getElementById('btn-fullscreen');

if (btnTools) btnTools.addEventListener('click', () => cineShow('tools'));
if (btnToolsBack) btnToolsBack.addEventListener('click', () => cineShow('start'));
if (btnHowto) btnHowto.addEventListener('click', () => cineShow('howto'));
if (btnHowtoBack) btnHowtoBack.addEventListener('click', () => cineShow('start'));
if (btnHowtoPlay) btnHowtoPlay.addEventListener('click', () => startGame());
if (btnFullscreen) btnFullscreen.addEventListener('click', toggleFullscreen);

/* Esc из вложенных экранов возвращает в главное меню */
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Escape' || running) return;
  if (toolsScreen && !toolsScreen.classList.contains('hidden')) cineShow('start');
  else if (howtoScreen && !howtoScreen.classList.contains('hidden')) cineShow('start');
});

refreshMenu();

loadExternalAssets();
animate();
