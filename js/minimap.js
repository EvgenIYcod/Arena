/* =========================================================
   Мини-карта: радар в HUD + развёрнутая карта участка
   ========================================================= */

const C = {
  bgInner: '#0e1a2b',
  bgOuter: '#060a12',
  grid: 'rgba(79, 227, 245, 0.10)',
  gridStrong: 'rgba(79, 227, 245, 0.22)',
  craterFill: 'rgba(6, 10, 18, 0.55)',
  craterRim: 'rgba(150, 180, 215, 0.16)',
  dust: '#c08a52',
  dustEdge: '#6d4a26',
  scrap: '#ffc95c',
  scrapEdge: '#8a5f18',
  depot: '#4fe3f5',
  player: '#ffffff',
  glow: 'rgba(79, 227, 245, 0.55)',
};

function fitCanvas(canvas, fallback) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || fallback;
  const h = canvas.clientHeight || fallback;
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawBackground(ctx, cx, cy, R, rings, labels) {
  const grad = ctx.createRadialGradient(cx, cy, R * 0.08, cx, cy, R);
  grad.addColorStop(0, C.bgInner);
  grad.addColorStop(1, C.bgOuter);
  ctx.fillStyle = grad;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

  ctx.lineWidth = 1;
  for (let i = 1; i <= rings; i++) {
    const r = (R * i) / rings;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = i === rings ? C.gridStrong : C.grid;
    ctx.stroke();
  }

  ctx.strokeStyle = C.grid;
  ctx.beginPath();
  ctx.moveTo(cx - R, cy);
  ctx.lineTo(cx + R, cy);
  ctx.moveTo(cx, cy - R);
  ctx.lineTo(cx, cy + R);
  ctx.stroke();

  if (labels) {
    ctx.fillStyle = 'rgba(143, 166, 180, 0.55)';
    ctx.font = '9px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('С', cx, cy - R + 10);
    ctx.fillText('Ю', cx, cy + R - 4);
    ctx.textAlign = 'left';
    ctx.fillText('З', cx - R + 5, cy - 4);
    ctx.textAlign = 'right';
    ctx.fillText('В', cx + R - 5, cy - 4);
  }
}

function drawPlayer(ctx, cx, cy, yaw) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-yaw);
  ctx.beginPath();
  ctx.moveTo(0, -7);
  ctx.lineTo(5.2, 5.5);
  ctx.lineTo(0, 2.8);
  ctx.lineTo(-5.2, 5.5);
  ctx.closePath();
  ctx.fillStyle = C.player;
  ctx.shadowColor = C.glow;
  ctx.shadowBlur = 10;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(79, 227, 245, 0.9)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function drawDepot(ctx, sx, sy, scale) {
  const r = Math.max(5, 3.4 * scale);
  ctx.beginPath();
  ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(79, 227, 245, 0.14)';
  ctx.fill();
  ctx.strokeStyle = C.depot;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sx - r * 0.45, sy);
  ctx.lineTo(sx + r * 0.45, sy);
  ctx.moveTo(sx, sy - r * 0.45);
  ctx.lineTo(sx, sy + r * 0.45);
  ctx.strokeStyle = C.depot;
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

function drawDust(ctx, sx, sy, r, frac) {
  ctx.beginPath();
  ctx.arc(sx, sy, Math.max(2.2, r), 0, Math.PI * 2);
  ctx.fillStyle = C.dust;
  ctx.globalAlpha = 0.22 + 0.62 * frac;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = C.dustEdge;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function drawScrap(ctx, sx, sy, size) {
  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = C.scrap;
  ctx.strokeStyle = C.scrapEdge;
  ctx.lineWidth = 1;
  ctx.fillRect(-size, -size, size * 2, size * 2);
  ctx.strokeRect(-size, -size, size * 2, size * 2);
  ctx.restore();
}

/* ---------- радар вокруг игрока ---------- */
export function drawRadar(canvas, data) {
  const { ctx, w, h } = fitCanvas(canvas, 168);
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(w, h) / 2 - 3;
  const range = data.range || 52;
  const scale = R / range;
  const px = data.player.x;
  const pz = data.player.z;

  ctx.clearRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();

  drawBackground(ctx, cx, cy, R, 3, false);

  const toX = (x) => cx + (x - px) * scale;
  const toY = (z) => cy + (z - pz) * scale;

  // кратеры
  for (const c of data.craters) {
    const sx = toX(c.x);
    const sy = toY(c.z);
    const rr = c.r * scale;
    if (sx + rr < cx - R || sx - rr > cx + R || sy + rr < cy - R || sy - rr > cy + R) continue;
    ctx.beginPath();
    ctx.arc(sx, sy, rr, 0, Math.PI * 2);
    ctx.fillStyle = C.craterFill;
    ctx.fill();
    ctx.strokeStyle = C.craterRim;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // пыль
  for (const p of data.dust) {
    if (!p.alive) continue;
    const sx = toX(p.x);
    const sy = toY(p.z);
    if (sx < cx - R - 10 || sx > cx + R + 10 || sy < cy - R - 10 || sy > cy + R + 10) continue;
    drawDust(ctx, sx, sy, p.radius * scale, p.amount / p.max);
  }

  // мусор
  for (const g of data.garbage) {
    if (!g.alive) continue;
    const sx = toX(g.x);
    const sy = toY(g.z);
    if (sx < cx - R - 6 || sx > cx + R + 6 || sy < cy - R - 6 || sy > cy + R + 6) continue;
    drawScrap(ctx, sx, sy, 2.4);
  }

  // пункт приёма
  const dx = toX(data.depot.x);
  const dy = toY(data.depot.z);
  const inRange = Math.hypot(dx - cx, dy - cy) < R - 8;
  if (inRange) {
    drawDepot(ctx, dx, dy, scale);
  } else {
    // стрелка на краю радара
    const ang = Math.atan2(dy - cy, dx - cx);
    const ax = cx + Math.cos(ang) * (R - 10);
    const ay = cy + Math.sin(ang) * (R - 10);
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(7, 0);
    ctx.lineTo(-4, 4.5);
    ctx.lineTo(-4, -4.5);
    ctx.closePath();
    ctx.fillStyle = C.depot;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.restore();
  }

  drawPlayer(ctx, cx, cy, data.player.yaw);
  ctx.restore();

  // рамка радара
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(79, 227, 245, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // сектор обзора
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-data.player.yaw);
  const coneGrad = ctx.createLinearGradient(0, 0, 0, -R * 0.85);
  coneGrad.addColorStop(0, 'rgba(79, 227, 245, 0.16)');
  coneGrad.addColorStop(1, 'rgba(79, 227, 245, 0)');
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, R * 0.85, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55);
  ctx.closePath();
  ctx.fillStyle = coneGrad;
  ctx.fill();
  ctx.restore();
}

/* ---------- развёрнутая карта всего участка ---------- */
export function drawFullMap(canvas, data) {
  const { ctx, w, h } = fitCanvas(canvas, 520);
  const size = Math.min(w, h);
  const cx = w / 2;
  const cy = h / 2;
  const R = size / 2 - 6;
  const half = data.worldSize / 2;
  const scale = R / half;

  ctx.clearRect(0, 0, w, h);

  const grad = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R);
  grad.addColorStop(0, '#0d1727');
  grad.addColorStop(1, '#050810');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();

  // сетка каждые 20 м
  ctx.strokeStyle = C.grid;
  ctx.lineWidth = 1;
  for (let m = -half; m <= half; m += 20) {
    ctx.beginPath();
    ctx.moveTo(cx + m * scale, cy - R);
    ctx.lineTo(cx + m * scale, cy + R);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - R, cy + m * scale);
    ctx.lineTo(cx + R, cy + m * scale);
    ctx.stroke();
  }

  const toX = (x) => cx + x * scale;
  const toY = (z) => cy + z * scale;

  for (const c of data.craters) {
    ctx.beginPath();
    ctx.arc(toX(c.x), toY(c.z), c.r * scale, 0, Math.PI * 2);
    const cg = ctx.createRadialGradient(toX(c.x), toY(c.z), 0, toX(c.x), toY(c.z), c.r * scale);
    cg.addColorStop(0, 'rgba(3, 6, 12, 0.75)');
    cg.addColorStop(0.82, 'rgba(9, 14, 22, 0.5)');
    cg.addColorStop(1, 'rgba(150, 180, 215, 0.10)');
    ctx.fillStyle = cg;
    ctx.fill();
    ctx.strokeStyle = C.craterRim;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  for (const p of data.dust) {
    if (!p.alive) continue;
    drawDust(ctx, toX(p.x), toY(p.z), p.radius * scale, p.amount / p.max);
  }

  for (const g of data.garbage) {
    if (!g.alive) continue;
    drawScrap(ctx, toX(g.x), toY(g.z), 3.4);
  }

  drawDepot(ctx, toX(data.depot.x), toY(data.depot.z), scale);
  drawPlayer(ctx, toX(data.player.x), toY(data.player.z), data.player.yaw);

  ctx.restore();

  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(79, 227, 245, 0.4)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

/* ---------- счётчики ---------- */
export function mapStats(data) {
  let dustLeft = 0;
  let dustTotal = 0;
  let scrapLeft = 0;
  let scrapTotal = 0;

  for (const p of data.dust) {
    dustTotal += 1;
    if (p.alive) dustLeft += 1;
  }
  for (const g of data.garbage) {
    scrapTotal += 1;
    if (g.alive) scrapLeft += 1;
  }

  return { dustLeft, dustTotal, scrapLeft, scrapTotal };
}
