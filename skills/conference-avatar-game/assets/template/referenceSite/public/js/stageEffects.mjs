// 多点位入场路线规划、粒子/烟花/光束特效与场内社交及小人彩蛋模块
import { EVENT_CONFIG } from './eventConfig.mjs';

const ROUTE_TYPES = [
  'left-run',
  'right-run',
  'front-runway',
  'sky-beam',
  'upper-left-aisle',
  'upper-right-aisle'
];

export const POKE_QUIPS = [
  '别戳啦，正在 Vibe Coding 💻',
  '一次编译通过 ✨',
  '再来一杯冰美式 ☕',
  '看我 360° 像素空翻 🚀',
  'Bug 退散！全绿通过 ✅',
  '再戳两下触发隐藏彩蛋 👀'
];

function randRange(min, max) {
  return min + Math.random() * (max - min);
}

// 为每位新入场嘉宾分配不同方向、不同迎宾落点；指定 wingSide ('left' | 'right') 时从对应副屏高度抛物线跃入中间主屏左/右半区
export function createEntrancePlan(seq, recentGreetPoints = [], wingSide = null) {
  if (wingSide === 'left' || wingSide === 'right') {
    const isLeft = wingSide === 'left';
    const routeType = isLeft ? 'left-wing-jump' : 'right-wing-jump';
    let greetX = isLeft ? 0.26 : 0.74;
    let greetY = 0.66;

    for (let attempt = 0; attempt < 16; attempt++) {
      greetX = isLeft ? randRange(0.12, 0.43) : randRange(0.57, 0.88);
      greetY = randRange(0.46, 0.86);
      const tooClose = recentGreetPoints.some(
        (pt) => Math.hypot(pt.x - greetX, pt.y - greetY) < 0.12
      );
      if (!tooClose) break;
    }

    // 对齐 5.5m 副屏起跳出口物理高度（约占 9.5m 主屏高度的 26%~32%）
    const startX = isLeft ? -0.04 : 1.04;
    const startY = Math.max(0.22, Math.min(0.35, 0.28 + (greetY - 0.66) * 0.14));

    return {
      routeType,
      wingSide,
      startX,
      startY,
      greetX,
      greetY,
      arcHeight: 0.15,
      duration: 0.88
    };
  }

  let routeType = ROUTE_TYPES[seq % ROUTE_TYPES.length];
  let greetX = 0.5;
  let greetY = 0.75;

  for (let attempt = 0; attempt < 16; attempt++) {
    if (attempt >= 8) {
      routeType = ROUTE_TYPES[(seq + attempt) % ROUTE_TYPES.length];
    }
    if (routeType === 'left-run') {
      greetX = randRange(0.13, 0.30);
      greetY = randRange(0.60, 0.87);
    } else if (routeType === 'right-run') {
      greetX = randRange(0.70, 0.87);
      greetY = randRange(0.60, 0.87);
    } else if (routeType === 'front-runway') {
      greetX = randRange(0.32, 0.68);
      greetY = randRange(0.78, 0.90);
    } else if (routeType === 'sky-beam') {
      greetX = randRange(0.20, 0.80);
      greetY = randRange(0.50, 0.82);
    } else if (routeType === 'upper-left-aisle') {
      greetX = randRange(0.20, 0.38);
      greetY = randRange(0.45, 0.60);
    } else {
      greetX = randRange(0.62, 0.80);
      greetY = randRange(0.45, 0.60);
    }

    const tooClose = recentGreetPoints.some(
      (pt) => Math.hypot(pt.x - greetX, pt.y - greetY) < 0.13
    );
    if (!tooClose) break;
  }

  let startX = greetX;
  let startY = greetY;
  if (routeType === 'left-run') {
    startX = -0.05;
    startY = Math.min(0.91, greetY + randRange(-0.05, 0.05));
  } else if (routeType === 'right-run') {
    startX = 1.05;
    startY = Math.min(0.91, greetY + randRange(-0.05, 0.05));
  } else if (routeType === 'front-runway') {
    startX = greetX + randRange(-0.06, 0.06);
    startY = 1.08;
  } else if (routeType === 'sky-beam') {
    startX = greetX;
    startY = -0.08;
  } else if (routeType === 'upper-left-aisle') {
    startX = 0.09;
    startY = 0.34;
  } else {
    startX = 0.91;
    startY = 0.34;
  }

  return {
    routeType,
    startX,
    startY,
    greetX,
    greetY,
    duration: routeType === 'sky-beam' ? 0.72 : 0.92
  };
}

export class StageEffectsManager {
  constructor() {
    this.particles = [];
    this.glyphs = [];
    this.ripples = [];
    this.beacons = [];
    this.beams = [];
    this.rockets = [];
    this.meteors = [];
    this.recentGreetPoints = [];
    this.socialCooldown = 1.5;
  }

  recordGreetPoint(x, y) {
    this.recentGreetPoints.push({ x, y, ts: performance.now() });
    if (this.recentGreetPoints.length > 8) {
      this.recentGreetPoints.shift();
    }
  }

  addRipple(nx, ny, color = '#34d399', maxRadius = 54) {
    if (this.ripples.length > 26) return;
    this.ripples.push({ nx, ny, color, radius: 6, maxRadius, life: 0.85, maxLife: 0.85 });
  }

  addSkyBeam(nx, ny, color = '#38bdf8') {
    this.beams.push({ nx, ny, color, life: 0.8, maxLife: 0.8 });
  }

  spawnConfetti(px, py, count = 10) {
    if (this.particles.length > 190) return;
    const colors = ['#34d399', '#38bdf8', '#fbbf24', '#f472b6', '#a78bfa', '#fde047'];
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI * 0.1 - Math.random() * Math.PI * 0.8;
      const speed = 42 + Math.random() * 92;
      this.particles.push({
        x: px,
        y: py,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 26,
        size: 3 + (i % 3),
        color: colors[i % colors.length],
        life: 0.65 + Math.random() * 0.45
      });
    }
  }

  spawnFootstepDust(px, py) {
    if (this.particles.length > 190) return;
    for (let i = 0; i < 2; i++) {
      this.particles.push({
        x: px + randRange(-5, 5),
        y: py - 2,
        vx: randRange(-14, 14),
        vy: randRange(-18, -6),
        size: 3,
        color: 'rgba(226, 232, 240, 0.72)',
        life: 0.28
      });
    }
  }

  spawnJumpTrail(px, py, color = '#38bdf8') {
    if (this.particles.length > 190) return;
    for (let i = 0; i < 2; i++) {
      this.particles.push({
        x: px + randRange(-4, 4),
        y: py + randRange(-4, 4),
        vx: randRange(-18, 18),
        vy: randRange(-12, 16),
        size: i === 0 ? 4 : 3,
        color: i === 0 ? color : '#fde047',
        life: 0.34
      });
    }
  }

  addTargetBeacon(nx, ny, color = '#2ee68a') {
    this.beacons = [{ nx, ny, color, life: 2.4, maxLife: 2.4, phase: 0 }];
  }

  spawnGlyphs(px, py, symbols = ['♪', '♫'], color = '#6ee7b7') {
    if (this.glyphs.length > 56) return;
    for (let i = 0; i < symbols.length; i++) {
      this.glyphs.push({
        x: px + (i - (symbols.length - 1) / 2) * 18 + randRange(-4, 4),
        y: py - i * 6,
        vx: randRange(-14, 14),
        vy: -30 - Math.random() * 18,
        text: symbols[i],
        color,
        life: 1.25,
        maxLife: 1.25
      });
    }
  }

  launchFirework(px, targetPy, startPy) {
    if (this.rockets.length > 12) return;
    const palette = ['#34d399', '#38bdf8', '#f472b6', '#fbbf24', '#a78bfa'];
    const color = palette[Math.floor(Math.random() * palette.length)];
    this.rockets.push({
      x: px,
      y: startPy,
      targetY: Math.max(48, targetPy),
      vy: -340,
      color
    });
  }

  // 全场隐藏口令/舞台彩蛋：主视觉符号流星雨（从 EVENT_CONFIG 读取）
  launchSymbolMeteorShower(width, height) {
    const tokens =
      Array.isArray(EVENT_CONFIG.easterEgg?.tokens) && EVENT_CONFIG.easterEgg.tokens.length
        ? EVENT_CONFIG.easterEgg.tokens
        : ['{ 2027 }', '</> BUILD', '✨ AI ON', '🚀 JUMP IN'];
    const colors = ['#4ade80', '#fde047', '#38bdf8', '#f97316', '#f472b6', '#a78bfa'];
    for (let i = 0; i < 9; i++) {
      if (this.meteors.length > 18) break;
      this.meteors.push({
        x: width * (0.08 + i * 0.1) + randRange(-20, 20),
        y: -20 - i * 24,
        vx: randRange(48, 86),
        vy: randRange(155, 225),
        text: tokens[i % tokens.length],
        color: colors[i % colors.length],
        life: 2.2,
        maxLife: 2.2
      });
    }
    this.launchFirework(width * 0.25, height * 0.22, height * 0.68);
    this.launchFirework(width * 0.75, height * 0.22, height * 0.68);
  }

  _explodeFirework(x, y, mainColor) {
    const colors = [mainColor, '#fef08a', '#38bdf8', '#f472b6'];
    for (let i = 0; i < 22; i++) {
      const angle = (Math.PI * 2 * i) / 22 + randRange(-0.08, 0.08);
      const speed = 48 + Math.random() * 85;
      if (this.particles.length < 220) {
        this.particles.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 12,
          size: i % 2 === 0 ? 4 : 3,
          color: colors[i % colors.length],
          life: 0.75 + Math.random() * 0.35
        });
      }
    }
    this.spawnGlyphs(x, y - 6, ['{ }', '✨', EVENT_CONFIG.easterEgg?.keyword || '2027'], mainColor);
  }

  // 取消多人靠近/聚拢时的自动偶遇特殊交互（保留空接口兼容旧调用，避免贴身/重叠触发急停、转向与跳动抽搐）
  tickSocialEncounters() {}

  update(dt) {
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const r = this.ripples[i];
      r.life -= dt;
      r.radius = r.maxRadius * (1 - r.life / r.maxLife);
      if (r.life <= 0) this.ripples.splice(i, 1);
    }

    for (let i = this.beams.length - 1; i >= 0; i--) {
      this.beams[i].life -= dt;
      if (this.beams[i].life <= 0) this.beams.splice(i, 1);
    }

    for (let i = this.rockets.length - 1; i >= 0; i--) {
      const rk = this.rockets[i];
      rk.y += rk.vy * dt;
      if (this.particles.length < 200) {
        this.particles.push({
          x: rk.x + randRange(-2, 2),
          y: rk.y + 4,
          vx: randRange(-10, 10),
          vy: 24,
          size: 2,
          color: rk.color,
          life: 0.22
        });
      }
      if (rk.y <= rk.targetY) {
        this._explodeFirework(rk.x, rk.y, rk.color);
        this.rockets.splice(i, 1);
      }
    }

    for (let i = this.meteors.length - 1; i >= 0; i--) {
      const m = this.meteors[i];
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      m.life -= dt;
      if (this.particles.length < 210 && Math.random() < 0.5) {
        this.particles.push({
          x: m.x - 8,
          y: m.y - 4,
          vx: -m.vx * 0.15,
          vy: -m.vy * 0.15,
          size: 3,
          color: m.color,
          life: 0.25
        });
      }
      if (m.life <= 0) this.meteors.splice(i, 1);
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i];
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vy += 175 * dt;
      pt.life -= dt;
      if (pt.life <= 0) this.particles.splice(i, 1);
    }

    for (let i = this.beacons.length - 1; i >= 0; i--) {
      const bc = this.beacons[i];
      bc.life -= dt;
      bc.phase += dt * 7.5;
      if (bc.life <= 0) this.beacons.splice(i, 1);
    }

    for (let i = this.glyphs.length - 1; i >= 0; i--) {
      const g = this.glyphs[i];
      g.x += g.vx * dt;
      g.y += g.vy * dt;
      g.life -= dt;
      if (g.life <= 0) this.glyphs.splice(i, 1);
    }
  }

  renderGroundEffects(ctx, width, height) {
    for (const r of this.ripples) {
      const alpha = Math.max(0, r.life / r.maxLife);
      ctx.save();
      ctx.strokeStyle = r.color;
      ctx.globalAlpha = alpha * 0.85;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.ellipse(r.nx * width, r.ny * height, r.radius, r.radius * 0.38, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    for (const bc of this.beacons) {
      const alpha = Math.min(1, bc.life / 0.45);
      const bx = Math.round(bc.nx * width);
      const by = Math.round(bc.ny * height);
      const bob = Math.sin(bc.phase) * 4.5;
      ctx.save();
      ctx.globalAlpha = alpha * 0.92;
      ctx.strokeStyle = bc.color;
      ctx.lineWidth = 2;
      // 地面像素目标准星椭圆与十字刻度
      ctx.beginPath();
      ctx.ellipse(bx, by, 14, 5.5, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = bc.color;
      ctx.fillRect(bx - 18, by - 1, 5, 2);
      ctx.fillRect(bx + 13, by - 1, 5, 2);
      // 上方悬浮弹跳像素倒三角信标
      const tipY = Math.round(by - 12 + bob);
      ctx.fillRect(bx - 6, tipY - 8, 12, 3);
      ctx.fillRect(bx - 4, tipY - 5, 8, 3);
      ctx.fillRect(bx - 2, tipY - 2, 4, 3);
      ctx.restore();
    }
  }

  renderOverlayEffects(ctx, width, height) {
    for (const b of this.beams) {
      const alpha = Math.max(0, b.life / b.maxLife);
      const bx = b.nx * width;
      const by = b.ny * height;
      const grad = ctx.createLinearGradient(bx, 0, bx, by);
      grad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      grad.addColorStop(0.5, `rgba(52, 211, 153, ${(alpha * 0.34).toFixed(3)})`);
      grad.addColorStop(1, `rgba(56, 189, 248, ${(alpha * 0.65).toFixed(3)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(Math.round(bx - 22 * alpha), 0, Math.round(44 * alpha), by);
    }

    for (const rk of this.rockets) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(rk.x - 2), Math.round(rk.y - 4), 4, 6);
    }

    for (const pt of this.particles) {
      ctx.fillStyle = pt.color;
      ctx.fillRect(Math.round(pt.x), Math.round(pt.y), pt.size, pt.size);
    }

    ctx.save();
    ctx.textAlign = 'center';
    for (const m of this.meteors) {
      ctx.globalAlpha = Math.min(1, m.life / m.maxLife);
      ctx.font = '800 14px ui-monospace, -apple-system, sans-serif';
      ctx.fillStyle = m.color;
      ctx.fillText(m.text, Math.round(m.x), Math.round(m.y));
    }
    ctx.font = '700 13px ui-monospace, -apple-system, sans-serif';
    for (const g of this.glyphs) {
      ctx.globalAlpha = Math.min(1, g.life / g.maxLife + 0.15);
      ctx.fillStyle = g.color;
      ctx.fillText(g.text, Math.round(g.x), Math.round(g.y));
    }
    ctx.restore();
  }
}
