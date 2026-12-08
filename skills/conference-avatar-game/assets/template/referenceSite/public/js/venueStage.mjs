// 80 人会场动画引擎（多点位入场、2 分钟场景平滑过渡、小人隐藏彩蛋、音效/气泡音回调与实时自由走位）

import { drawSpriteFrame, drawSpriteReflection, retainAiSprites, releaseAiSprites } from './pixelRenderer.mjs';
import { getVenueBackground } from './sceneBackground.mjs';
import { createEntrancePlan, POKE_QUIPS, StageEffectsManager } from './stageEffects.mjs';
import { EVENT_CONFIG } from './eventConfig.mjs';

function resolveStageAvatar(entry) {
  const av = entry?.avatar;
  if (!av) return av;
  // AI 生图必须经过人工审核通过（aiReviewStatus === 'approved'）才允许在大屏展示
  if (av.useAiSprite && entry.aiReviewStatus !== 'approved') {
    return { ...av, useAiSprite: false };
  }
  return av;
}

// 跨多端大屏一致性的确定性哈希与伪随机（同一服务端时钟下，不同设备/页面算出的小人站位与轨迹完全一致）
function hash32(text) {
  let h = 2166136261 >>> 0;
  const str = String(text || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function detRand(seed) {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export class VenueStageEngine {
  constructor(canvas, { onSpotlightChange, onStageFeedback, onSoundEvent, onDestination, isPublicScreen = false } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSpotlightChange = onSpotlightChange;
    this.onStageFeedback = onStageFeedback;
    this.onSoundEvent = onSoundEvent;
    this.onDestination = onDestination;
    this.isPublicScreen = Boolean(isPublicScreen);
    this._aiSpritesDirty = true;
    this.clockOffset = 0;
    this.clockSynced = false;
    this.scene = 'indoor';
    this.prevScene = 'indoor';
    this.sceneBlend = 0; // > 0 时平滑淡入新场景
    this.actors = new Map();
    this.fx = new StageEffectsManager();
    this.spotlightQueue = [];
    this.mergedSpotlights = 0;
    this.currentSpotlight = null;
    this.stadiumWaveX = -1;
    this.myGuestId = null;
    this.hoveredEntryId = null;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
    this.paused = false;
    this.rafId = null;
    this.lastFrameTs = 0;

    this.fps = 60;
    this._frameCounter = 0;
    this._fpsWindowStart = performance.now();
    this._softShadowCanvas = this._createSoftShadowSprite();

    this._bindLifecycleAndPointer();
  }

  _createSoftShadowSprite() {
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.width = 96;
    c.height = 48;
    const sctx = c.getContext('2d');
    sctx.save();
    sctx.scale(1, 0.5);
    const g = sctx.createRadialGradient(48, 48, 4, 48, 48, 46);
    g.addColorStop(0, 'rgba(2, 6, 18, 0.78)');
    g.addColorStop(0.42, 'rgba(4, 10, 28, 0.46)');
    g.addColorStop(0.75, 'rgba(6, 14, 36, 0.16)');
    g.addColorStop(1, 'rgba(6, 14, 36, 0)');
    sctx.fillStyle = g;
    sctx.beginPath();
    sctx.arc(48, 48, 46, 0, Math.PI * 2);
    sctx.fill();
    sctx.restore();
    return c;
  }

  setMyGuestId(guestId) {
    this.myGuestId = guestId || null;
  }

  // 同步服务端时钟基准（无额外网络请求），让多个独立屏幕端的漫游节奏与位置实时对齐
  syncServerClock(serverTime) {
    const ts = Number(serverTime);
    if (!Number.isFinite(ts) || ts <= 0) return;
    const sample = ts - Date.now();
    const delta = sample - this.clockOffset;
    if (!this.clockSynced || Math.abs(delta) > 1500) {
      this.clockOffset = sample;
      this.clockSynced = true;
    } else if (Math.abs(delta) > 120) {
      // 忽略 120ms 以内的网络轮询抖动，避免时钟微幅回跳引起小人步态与朝向闪烁
      this.clockOffset = this.clockOffset + delta * 0.08;
    }
  }

  getSyncedNowSec() {
    return (Date.now() + this.clockOffset) / 1000;
  }

  // 按角色 ID + 归属锚点 + 服务端时间槽计算确定性分区漫游路径点：
  // 以各自景深带内的舒缓横向散步为主（极小纵深微移 ±0.008），避免前后排角色频繁互穿 Z-order；
  // 外场按比例映射到无障碍凸梯形广场，杜绝后排角色被障碍物边界反复弹回抽动；跨端画面 100% 一致。
  _computeDeterministicWaypoint(actor, epoch) {
    const baseSeed = hash32(`${actor.entryId}:${this.scene}`);
    const seed = (baseSeed ^ Math.imul((epoch | 0) + 0x9e3779b9, 2654435761)) >>> 0;
    const rx = detRand(seed) * 2 - 1;
    const ry = detRand(seed ^ 0x5bd1e995) * 2 - 1;
    const baseHomeY = actor.homeY ?? 0.62;
    const mappedHomeY = this.scene === 'outdoor'
      ? 0.515 + Math.max(0, Math.min(1, (baseHomeY - 0.38) / 0.52)) * 0.375
      : baseHomeY;
    const homeX = actor.homeX ?? 0.5;
    const rawY = Math.max(this.scene === 'outdoor' ? 0.505 : 0.38, Math.min(0.90, mappedHomeY + ry * 0.008));
    const { minX: rowMinX, maxX: rowMaxX } = this._floorBoundsAtY(rawY);
    const minRoamX = actor.wingZone === 'right' ? Math.max(rowMinX, 0.52) : rowMinX;
    const maxRoamX = actor.wingZone === 'left' ? Math.min(rowMaxX, 0.48) : rowMaxX;
    const clampedHomeX = Math.max(minRoamX, Math.min(maxRoamX, homeX));
    const localSpanX = Math.min(0.095, Math.max(0.045, (maxRoamX - minRoamX) * 0.24));
    // 奇数/偶数时间槽交替偏向锚点左右两侧，确保每次迈步距离清晰自然，杜绝原地小碎步挪动
    const sideBias = (((epoch | 0) + (actor.seq || 0)) & 1) === 0 ? 1 : -1;
    const offsetX = sideBias * (0.35 + Math.abs(rx) * 0.65) * localSpanX;
    const rawX = Math.max(minRoamX, Math.min(maxRoamX, clampedHomeX + offsetX));
    return this._clampFloorPoint(rawX, rawY);
  }

  _computeDeterministicRoamState(actor, nowSec) {
    const baseSeed = hash32(actor.entryId);
    const period = 11.0 + detRand(baseSeed ^ 0x11) * 6.0;
    const phase = detRand(baseSeed ^ 0x22) * period;
    const shifted = nowSec + phase;
    const epoch = Math.floor(shifted / period);
    const u = ((shifted % period) + period) % period / period;
    const fromPt = this._computeDeterministicWaypoint(actor, epoch);
    const toPt = this._computeDeterministicWaypoint(actor, epoch + 1);
    const walkFrac = 0.50;
    if (u < walkFrac) {
      const p = u / walkFrac;
      const smooth = p * p * (3 - 2 * p);
      const x = fromPt.x + (toPt.x - fromPt.x) * smooth;
      const y = fromPt.y + (toPt.y - fromPt.y) * smooth;
      const dx = toPt.x - fromPt.x;
      const travelDist = Math.hypot(dx, toPt.y - fromPt.y);
      const inMotion = travelDist > 0.022 && p > 0.03 && p < 0.97;
      return {
        x, y,
        targetX: toPt.x,
        targetY: toPt.y,
        isWalking: inMotion,
        facing: inMotion && Math.abs(dx) > 0.014 ? (dx >= 0 ? 1 : -1) : null
      };
    }
    return {
      x: toPt.x,
      y: toPt.y,
      targetX: toPt.x,
      targetY: toPt.y,
      isWalking: false,
      facing: null
    };
  }

  _bindLifecycleAndPointer() {
    this._onVisibility = () => {
      if (document.hidden) this._stopLoop();
      else if (!this.paused) {
        this.lastFrameTs = performance.now();
        this._startLoop();
      }
    };
    document.addEventListener('visibilitychange', this._onVisibility);

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.canvas);
    this.resize();

    this.canvas.addEventListener('mousemove', (e) => {
      const hit = this._hitTestActor(e);
      this.hoveredEntryId = hit ? hit.entryId : null;
      this.canvas.style.cursor = hit ? 'pointer' : 'crosshair';
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.hoveredEntryId = null;
    });

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const hit = this._hitTestActor(e);
      if (hit) {
        const nowTs = performance.now();
        if (nowTs - (hit.lastPokeTs || 0) < 2600) {
          hit.pokeCount = (hit.pokeCount || 0) + 1;
        } else {
          hit.pokeCount = 1;
        }
        hit.lastPokeTs = nowTs;

        // 连戳 3 次触发小人隐藏彩蛋：「超级极客 / 小倔鸭暴走觉醒」
        if (hit.pokeCount >= 3) {
          hit.pokeCount = 0;
          this.triggerAction({ entryId: hit.entryId, type: 'easter' });
          this.onStageFeedback?.({
            nickname: hit.nickname,
            tag: hit.avatar?.face === 'face-qoduck' ? '彩蛋：小倔鸭狂欢 🦆✨' : '彩蛋：觉醒超级极客 👑'
          });
          return;
        }

        const quip = POKE_QUIPS[Math.floor(Math.random() * POKE_QUIPS.length)];
        const funModes = ['backflip', 'dance', 'firework', 'coding'];
        const mode = funModes[Math.floor(Math.random() * funModes.length)];
        this.triggerAction({ entryId: hit.entryId, type: mode, text: quip });
        this.onStageFeedback?.({ nickname: hit.nickname, tag: `被戳一戳 · ${quip}` });
      } else {
        const rawNx = Math.max(0.06, Math.min(0.94, px / rect.width));
        const rawVisualY = py / rect.height;
        const floorTop = this.scene === 'outdoor' ? 0.565 : 0.425;
        const floorSpan = this.scene === 'outdoor' ? 0.39 : 0.51;
        const logicalClickY = 0.36 + ((rawVisualY - floorTop) * 0.55) / floorSpan;
        const clamped = this.clampFloorPoint(rawNx, logicalClickY);
        if (this.onDestination) this.onDestination(clamped);
        else this.rallyAtSpot(clamped.x, clamped.y);
      }
    });
  }

  // 将逻辑行走区间 [0.36..0.91] 平滑投影到实景地面区间（从 EVENT_CONFIG.scenes 读取）
  projectFloorY(logicalY) {
    const zone =
      this.scene === 'outdoor'
        ? EVENT_CONFIG.scenes?.outdoorWalkZone || [0.565, 0.955]
        : EVENT_CONFIG.scenes?.indoorWalkZone || [0.425, 0.935];
    const floorTop = Number(zone[0]) || (this.scene === 'outdoor' ? 0.565 : 0.425);
    const floorBottom = Number(zone[1]) || (this.scene === 'outdoor' ? 0.955 : 0.935);
    const floorSpan = Math.max(0.1, floorBottom - floorTop);
    if (logicalY <= 0.36) {
      return floorTop - (0.36 - logicalY) * 0.92;
    }
    return Math.min(0.96, floorTop + ((logicalY - 0.36) * floorSpan) / 0.55);
  }

  _projectFloorY(logicalY) {
    return this.projectFloorY(logicalY);
  }

  _computeActorScreenY(actor) {
    if (actor.phase === 'enter_walk' && actor.airborneJump && actor.entryPlan && actor.groundY != null) {
      const p = Math.min(1, actor.phaseTimer / Math.max(0.01, actor.entryPlan.duration));
      const arcLift = Math.max(0, actor.groundY - actor.y);
      const landedFloorY = this._projectFloorY(actor.groundY) - arcLift;
      return (actor.y * (1 - p) + landedFloorY * p) * this.height;
    }
    return this._projectFloorY(actor.y) * this.height;
  }

  _hitTestActor(event) {
    const rect = this.canvas.getBoundingClientRect();
    const mx = (event.clientX - rect.left) * this.width / rect.width;
    const my = (event.clientY - rect.top) * this.height / rect.height;
    const sorted = Array.from(this.actors.values()).sort((a, b) => b.y - a.y);
    for (const actor of sorted) {
      const scale = this._computeActorScale(actor);
      const ax = actor.x * this.width;
      const ay = this._computeActorScreenY(actor);
      if (mx >= ax - 16 * scale && mx <= ax + 16 * scale && my >= ay - 44 * scale && my <= ay + 4) {
        return actor;
      }
    }
    return null;
  }

  rallyAtSpot(nx, ny) {
    const pt = this.clampFloorPoint(nx, ny);
    const vy = this._projectFloorY(pt.y);
    this.fx.addRipple(pt.x, vy, '#38bdf8', 52);
    // 空白区域仅吸引自己的小人走近，不触发全体聚拢与烟花（烟花仅点击小人或动作按钮时触发）
    const mine = this.myGuestId
      ? Array.from(this.actors.values()).filter((a) => a.guestId === this.myGuestId)
      : [];
    const candidates = mine.length > 0
      ? mine
      : Array.from(this.actors.values())
          .filter((a) => a.phase === 'roam' && a.manualTimer <= 0 && !a.destinationPinned)
          .sort((a, b) => Math.hypot(a.x - pt.x, a.y - pt.y) - Math.hypot(b.x - pt.x, b.y - pt.y))
          .slice(0, 1);
    for (const a of candidates) {
      a.airborneJump = false;
      a.groundY = null;
      a.entryPlan = null;
      a.targetX = pt.x;
      a.targetY = pt.y;
      a.manualTimer = 5.0;
    }
  }

  triggerStadiumWave() {
    this.stadiumWaveX = 0;
    for (const a of this.actors.values()) a._waveTriggered = false;
    this.onSoundEvent?.('wave_all');
    if (!this.reducedMotion) {
      this.fx.launchFirework(this.width * 0.22, this.height * 0.24, this.height * 0.72);
      this.fx.launchFirework(this.width * 0.50, this.height * 0.18, this.height * 0.68);
      this.fx.launchFirework(this.width * 0.78, this.height * 0.24, this.height * 0.72);
    }
  }

  // 全场隐藏彩蛋：主视觉符号流星雨 + 全员欢呼
  triggerMeteorEasterEgg() {
    if (!this.reducedMotion) {
      this.fx.launchSymbolMeteorShower(this.width, this.height);
    }
    this.onSoundEvent?.('easter_super');
    const sample = Array.from(this.actors.values()).slice(0, 12);
    for (const a of sample) {
      a.jumpDuration = 0.72;
      a.jumpTime = a.jumpDuration;
      a.waveTime = 2.0;
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = Math.max(320, Math.floor(this.canvas.clientWidth || rect.width));
    const cssH = Math.max(180, Math.floor(this.canvas.clientHeight || rect.height));
    // 高分通屏（如 7056×3192 中屏 3696×3192）使用稳定逻辑坐标宽度，使人物与气泡比例同屏自适应且背板受控在 4K 内
    const logicalScale = cssW > 1200 ? cssW / 1080 : 1;
    this.width = Math.max(320, Math.round(cssW / logicalScale));
    this.height = Math.max(240, Math.round(cssH / logicalScale));
    const backingW = Math.min(4096, Math.round(cssW * dpr));
    const renderScale = backingW / this.width;
    this.renderScale = renderScale;
    this.canvas.width = Math.round(this.width * renderScale);
    this.canvas.height = Math.round(this.height * renderScale);
    this.ctx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
  }

  setScene(scene) {
    const target = scene === 'outdoor' ? 'outdoor' : 'indoor';
    if (target !== this.scene) {
      this.prevScene = this.scene;
      this.scene = target;
      this.sceneBlend = this.reducedMotion ? 0 : 0.48;
      // 场景切换（如内场 -> 外场）时收束所有在场角色的地面锚点与目标点，避免外场后排越界变小或浮空
      if (this.actors) {
        for (const a of this.actors.values()) {
          if (Number.isFinite(a.homeX) && Number.isFinite(a.homeY)) {
            const h = this.clampFloorPoint(a.homeX, a.homeY);
            a.homeX = h.x;
            a.homeY = h.y;
          }
          if (Number.isFinite(a.targetX) && Number.isFinite(a.targetY)) {
            const t = this.clampFloorPoint(a.targetX, a.targetY);
            a.targetX = t.x;
            a.targetY = t.y;
          }
          if (a.phase === 'roam' && Number.isFinite(a.x) && Number.isFinite(a.y)) {
            const c = this.clampFloorPoint(a.x, a.y);
            a.x = c.x;
            a.y = c.y;
          }
        }
      }
    }
  }

  start() {
    this.paused = false;
    if (!document.hidden) this._startLoop();
  }

  _startLoop() {
    if (this.rafId != null) return;
    this.lastFrameTs = performance.now();
    const step = (ts) => {
      this.rafId = null;
      if (this.paused || document.hidden) return;
      const dt = Math.min(0.05, Math.max(0.001, (ts - this.lastFrameTs) / 1000));
      this.lastFrameTs = ts;

      this._frameCounter++;
      if (ts - this._fpsWindowStart >= 1000) {
        this.fps = Math.round((this._frameCounter * 1000) / (ts - this._fpsWindowStart));
        this._frameCounter = 0;
        this._fpsWindowStart = ts;
      }

      this._update(dt);
      this._render();
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  _stopLoop() {
    releaseAiSprites(this.canvas);
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  syncParticipants(participants, { animateNew = false } = {}) {
    // 优先保障大屏上屏美观度与精致高级感：同屏精选展示约 48 位像素角色（本人优先 → 最新真实嘉宾 → 演练补位），杜绝过度拥挤
    const MAX_VISIBLE_STAGE_ACTORS = 48;
    const wasEmpty = this.actors.size === 0;
    const sorted = [...participants].sort((a, b) => {
      // 公共大屏端不以本机 localStorage 身份置顶，确保所有屏幕裁选出 100% 相同的 48 位嘉宾
      if (!this.isPublicScreen) {
        const aMe = this.myGuestId && a.guestId === this.myGuestId ? 1 : 0;
        const bMe = this.myGuestId && b.guestId === this.myGuestId ? 1 : 0;
        if (aMe !== bMe) return bMe - aMe;
      }
      const aReal = a.isRehearsal ? 0 : 1;
      const bReal = b.isRehearsal ? 0 : 1;
      if (aReal !== bReal) return bReal - aReal;
      const timeDiff = (b.enteredAt || b.seq || 0) - (a.enteredAt || a.seq || 0);
      if (timeDiff !== 0) return timeDiff;
      return String(a.entryId || '').localeCompare(String(b.entryId || ''));
    });
    const visibleList = sorted.slice(0, MAX_VISIBLE_STAGE_ACTORS);
    const incomingIds = new Set(visibleList.map((p) => p.entryId));
    for (const [id, actor] of this.actors.entries()) {
      if (!incomingIds.has(id) && actor.phase !== 'exiting') {
        this.removeParticipant(id);
      }
    }
    let addedAny = false;
    for (const p of visibleList) {
      if (!this.actors.has(p.entryId)) {
        const wingSide = !p.isRehearsal && Number.isFinite(p.seq)
          ? (p.seq % 2 === 0 ? 'left' : 'right')
          : null;
        this.addParticipant(p, { playEntrance: animateNew && !p.isRehearsal, wingSide });
        addedAny = true;
      } else {
        const actor = this.actors.get(p.entryId);
        actor.nickname = p.nickname;
        actor.avatar = resolveStageAvatar(p);
        this._aiSpritesDirty = true;
        if (p.moveVersion > (actor.moveVersion || 0)) {
          this.applyParticipantMove({ entryId: p.entryId, x: p.spawnSlot.tx, y: p.spawnSlot.ty, destination: true, moving: false, version: p.moveVersion });
        }
      }
    }
    // 48 位同屏角色采用确定性 8×6 交错透视网格分配各自锚点，无需力导向排斥松弛即可自然铺开
  }

  // 凸梯形可行走地面边界：保证任意两点间直线轨迹严格留在可行走区域内，
  // 外场前移至 y>=0.50 且左斜边从 0.35 展开至 0.06，自然避让签到墙与打卡装置且无非凸孔洞瞬移抖动。
  floorBoundsAtY(y) {
    if (this.scene === 'outdoor') {
      const t = Math.max(0, Math.min(1, (y - 0.50) / 0.40));
      const minX = 0.35 * (1 - t) + 0.06 * t;
      const maxX = 0.80 * (1 - t) + 0.94 * t;
      return { minX, maxX };
    }
    const t = Math.max(0, Math.min(1, (y - 0.37) / 0.53));
    const minX = 0.20 * (1 - t) + 0.06 * t;
    const maxX = 0.80 * (1 - t) + 0.94 * t;
    return { minX, maxX };
  }

  clampFloorPoint(x, y) {
    const minY = this.scene === 'outdoor' ? 0.50 : 0.37;
    const rawY = Number.isFinite(Number(y)) ? Number(y) : 0.68;
    const rawX = Number.isFinite(Number(x)) ? Number(x) : 0.5;
    const cy = Math.max(minY, Math.min(0.90, rawY));
    const { minX, maxX } = this.floorBoundsAtY(cy);
    const cx = Math.max(minX, Math.min(maxX, rawX));
    return { x: cx, y: cy };
  }

  _floorBoundsAtY(y) {
    return this.floorBoundsAtY(y);
  }

  _clampFloorPoint(x, y) {
    return this.clampFloorPoint(x, y);
  }

  addParticipant(entry, { playEntrance = false, wingSide = null } = {}) {
    const stageAvatar = resolveStageAvatar(entry);
    if (this.actors.has(entry.entryId)) {
      const actor = this.actors.get(entry.entryId);
      actor.nickname = entry.nickname;
      actor.avatar = stageAvatar;
      this._aiSpritesDirty = true;
      if (playEntrance) {
        actor.waveTime = 2.0;
        actor.highlightTimer = 5.0;
      }
      return;
    }
    const resolvedSide = wingSide === 'left' || wingSide === 'right'
      ? wingSide
      : (!entry.isRehearsal && Number.isFinite(entry.seq) ? (entry.seq % 2 === 0 ? 'left' : 'right') : null);
    const initialHome = this.clampFloorPoint(entry.spawnSlot?.tx ?? 0.5, entry.spawnSlot?.ty ?? 0.62);
    let homeX = initialHome.x;
    let homeY = initialHome.y;
    // 8×6=48 格交错透视网格：左右半区各 24 格，使用互质步长做确定性无碰撞双射分配，
    // 让 48 位同屏角色各自拥有独立邻域，显著降低重叠率且保证多端大屏坐标 100% 一致。
    const gridCols = 8;
    const gridRows = 6;
    const hasPresetRehearsalSlot = Boolean(
      entry.isRehearsal &&
      entry.spawnSlot &&
      Number.isFinite(entry.spawnSlot.tx) &&
      Number.isFinite(entry.spawnSlot.ty)
    );
    if (!hasPresetRehearsalSlot && !entry.moveVersion && Number.isFinite(entry.seq)) {
      const seqNum = Math.abs(Math.floor(entry.seq));
      let cgx = 0;
      let cgy = 0;
      if (resolvedSide === 'left' || resolvedSide === 'right') {
        const wingCols = gridCols / 2; // 4 列 × 6 行 = 24 格
        const sideIdx = Math.floor(seqNum / 2);
        const offset = resolvedSide === 'left' ? 3 : 7;
        const localCell = (sideIdx * 11 + offset) % (wingCols * gridRows);
        cgx = (resolvedSide === 'right' ? wingCols : 0) + (localCell % wingCols);
        cgy = Math.floor(localCell / wingCols);
      } else {
        const cell = (seqNum * 19 + 5) % (gridCols * gridRows);
        cgx = cell % gridCols;
        cgy = Math.floor(cell / gridCols);
      }
      const rowT = (cgy + 0.5) / gridRows;
      const baseY = 0.385 + Math.pow(rowT, 1.08) * 0.495;
      const { minX: rowMinX, maxX: rowMaxX } = this._floorBoundsAtY(baseY);
      const minWingX = resolvedSide === 'right' ? Math.max(rowMinX, 0.52) : rowMinX;
      const maxWingX = resolvedSide === 'left' ? Math.min(rowMaxX, 0.48) : rowMaxX;
      const wingColIdx = resolvedSide === 'right' ? cgx - gridCols / 2 : cgx;
      const wingCols = resolvedSide === 'left' || resolvedSide === 'right' ? gridCols / 2 : gridCols;
      const stagger = (cgy % 2 === 1 ? 0.16 : -0.16) / wingCols;
      const fracX = Math.max(0.06, Math.min(0.94, (wingColIdx + 0.5) / wingCols + stagger));
      const slotSpanX = Math.max(0.08, maxWingX - minWingX);
      const jx = (Math.sin(seqNum * 78.233 + 1.7) * 0.5) * (slotSpanX / wingCols) * 0.24;
      const jy = (Math.cos(seqNum * 45.164 + 0.9) * 0.5) * (0.495 / gridRows) * 0.22;
      const clampedHome = this._clampFloorPoint(minWingX + fracX * slotSpanX + jx, baseY + jy);
      homeX = clampedHome.x;
      homeY = clampedHome.y;
    }
    const plan = playEntrance ? createEntrancePlan(entry.seq, this.fx.recentGreetPoints, resolvedSide) : null;

    if (plan) {
      this.fx.recordGreetPoint(plan.greetX, plan.greetY);
      const visualGreetY = this._projectFloorY(plan.greetY);
      if (plan.routeType === 'sky-beam') this.fx.addSkyBeam(plan.greetX, visualGreetY);
      this.fx.addRipple(plan.greetX, visualGreetY, resolvedSide === 'left' ? '#38bdf8' : '#34d399', 54);
      this.onSoundEvent?.('enter', {
        routeType: plan.routeType,
        isQoduck: entry.avatar?.face === 'face-qoduck'
      });
    }

    const actor = {
      entryId: entry.entryId,
      seq: entry.seq,
      enteredAt: entry.enteredAt || 0,
      guestId: entry.guestId,
      nickname: entry.nickname,
      avatar: stageAvatar,
      isRehearsal: Boolean(entry.isRehearsal),
      wingZone: resolvedSide,
      x: plan && !this.reducedMotion ? plan.startX : homeX,
      y: plan && !this.reducedMotion ? plan.startY : homeY,
      groundY: plan && !this.reducedMotion && (plan.routeType === 'left-wing-jump' || plan.routeType === 'right-wing-jump') ? plan.startY : null,
      airborneJump: Boolean(plan && !this.reducedMotion && (plan.routeType === 'left-wing-jump' || plan.routeType === 'right-wing-jump')),
      homeX,
      homeY,
      targetX: homeX,
      targetY: homeY,
      entryPlan: plan,
      facing: plan && plan.startX > plan.greetX ? -1 : 1,
      phase: plan && !this.reducedMotion ? 'enter_walk' : 'roam',
      phaseTimer: 0,
      roamWait: 0.25 + (entry.seq % 7) * 0.28,
      walkCycle: (entry.seq * 0.7) % 4,
      isWalking: false,
      walkBlend: 0,
      facingCooldown: 0,
      stuckTimer: 0,
      _prevTargetDist: 0,
      avoidSign: (entry.seq || 0) % 2 === 0 ? 1 : -1,
      manualTimer: 0,
      destinationPinned: Boolean(entry.moveVersion),
      pinnedTimer: entry.moveVersion ? 16.0 : 0,
      moveVersion: entry.moveVersion || 0,
      manualMoving: false,
      dustCooldown: 0,
      locateTimer: playEntrance && entry.guestId === this.myGuestId ? 3.5 : 0,
      superTimer: 0,
      pokeCount: 0,
      lastPokeTs: 0,
      jumpTime: 0,
      jumpDuration: 0.72,
      isBackflip: false,
      waveTime: playEntrance ? 2.4 : 0,
      danceTime: 0,
      codingTime: 0,
      squashTimer: 0,
      bubbleText: playEntrance ? this._entranceBubbleByRoute(plan?.routeType, entry.avatar) : '',
      bubbleTimer: playEntrance ? 3.6 : 0,
      highlightTimer: playEntrance ? 6.2 : 0,
      opacity: 1
    };

    // 已同步服务端时钟且非入场动画/非手动指定坐标时，直接对齐当前确定性漫游帧，保证任意时刻新开的屏幕画面与在播大屏完全一致
    if (this.clockSynced && !playEntrance && !entry.moveVersion) {
      const synced = this._computeDeterministicRoamState(actor, this.getSyncedNowSec());
      actor.x = synced.x;
      actor.y = synced.y;
      actor.targetX = synced.targetX;
      actor.targetY = synced.targetY;
      actor.isWalking = synced.isWalking;
      if (synced.facing) actor.facing = synced.facing;
    }

    this.actors.set(entry.entryId, actor);
    this._aiSpritesDirty = true;
    this._trimExcessVisibleActors();
    if (playEntrance) this.enqueueSpotlight(entry);
  }

  // 增量入场后保持与全量同步相同的 48 人同屏上限与确定性排序，避免不同打开时机的屏幕人数越积越多而失步
  _trimExcessVisibleActors() {
    const MAX_VISIBLE_STAGE_ACTORS = 48;
    const active = [];
    for (const a of this.actors.values()) {
      if (a.phase !== 'exiting') active.push(a);
    }
    if (active.length <= MAX_VISIBLE_STAGE_ACTORS) return;
    active.sort((a, b) => {
      if (!this.isPublicScreen) {
        const aMe = this.myGuestId && a.guestId === this.myGuestId ? 1 : 0;
        const bMe = this.myGuestId && b.guestId === this.myGuestId ? 1 : 0;
        if (aMe !== bMe) return bMe - aMe;
      }
      const aReal = a.isRehearsal ? 0 : 1;
      const bReal = b.isRehearsal ? 0 : 1;
      if (aReal !== bReal) return bReal - aReal;
      const timeDiff = (b.enteredAt || b.seq || 0) - (a.enteredAt || a.seq || 0);
      if (timeDiff !== 0) return timeDiff;
      return String(a.entryId || '').localeCompare(String(b.entryId || ''));
    });
    for (let i = MAX_VISIBLE_STAGE_ACTORS; i < active.length; i++) {
      this.removeParticipant(active[i].entryId);
    }
  }

  _entranceBubbleByRoute(routeType, avatar) {
    if (avatar?.face === 'face-qoduck') {
      if (routeType === 'left-wing-jump') return '嘎嘎！左屏飞跃登场 🦆';
      if (routeType === 'right-wing-jump') return '嘎嘎！右屏飞跃登场 🦆';
      return '嘎嘎！小倔鸭报到 🦆';
    }
    if (routeType === 'left-wing-jump') return '左屏飞跃入场 🚀';
    if (routeType === 'right-wing-jump') return '右屏飞跃入场 🚀';
    if (routeType === 'sky-beam') return '光束空降到场 ⚡';
    if (routeType === 'front-runway') return 'C 位闪亮登场 ✨';
    if (routeType === 'right-run') return '右翼冲刺入场 🚀';
    if (routeType === 'left-run') return '左翼小跑报到 👋';
    return '准时入场 Coding 🎉';
  }

  // 主动点击“击掌”时仅对周围伙伴做轻柔挥手与表情响应，不强行改变朝向或触发群体跳动，避免重叠抖动
  _triggerNeighborWelcome(actor) {
    const neighbors = Array.from(this.actors.values())
      .filter((a) => a !== actor && a.phase === 'roam' && a.manualTimer <= 0)
      .sort((a, b) => Math.hypot(a.x - actor.x, a.y - actor.y) - Math.hypot(b.x - actor.x, b.y - actor.y))
      .slice(0, 3);

    for (const nb of neighbors) {
      nb.waveTime = Math.max(nb.waveTime || 0, 1.4);
      this.fx.spawnGlyphs(nb.x * this.width, this._computeActorScreenY(nb) - 46, ['👏'], '#6ee7b7');
    }
  }

  enqueueSpotlight(entry) {
    if (this.currentSpotlight?.entryId === entry.entryId || this.spotlightQueue.some(item => item.entryId === entry.entryId)) return;
    if (this.spotlightQueue.length >= 8) { this.spotlightQueue.shift(); this.mergedSpotlights++; }
    this.spotlightQueue.push({
      entryId: entry.entryId,
      seq: entry.seq,
      nickname: entry.nickname,
      avatar: resolveStageAvatar(entry),
      remaining: 2.8
    });
    if (!this.currentSpotlight) this._advanceSpotlight();
    else this.onSpotlightChange?.(this.currentSpotlight, this.spotlightQueue.length, this.mergedSpotlights);
  }

  _advanceSpotlight() {
    this.currentSpotlight = this.spotlightQueue.shift() || null;
    if (!this.currentSpotlight) this.mergedSpotlights = 0;
    this.onSpotlightChange?.(this.currentSpotlight, this.spotlightQueue.length, this.mergedSpotlights);
  }

  removeParticipant(entryId, { immediate = false } = {}) {
    this.spotlightQueue = this.spotlightQueue.filter(item => item.entryId !== entryId);
    if (this.currentSpotlight?.entryId === entryId) this._advanceSpotlight();
    const actor = this.actors.get(entryId);
    if (!actor) return;
    if (immediate || this.reducedMotion) {
      this.actors.delete(entryId);
      this._aiSpritesDirty = true;
    } else {
      actor.phase = 'exiting';
      actor.phaseTimer = 0;
    }
  }

  applyParticipantMove({ entryId, x, y, dx, dy, moving, destination = false, version }) {
    const actor = this.actors.get(entryId);
    if (!actor) return;
    // 直接响应可能先于轮询到达；已应用的新目标不能被较旧事件覆盖。
    if (actor.moveVersion > 0 && (!Number.isSafeInteger(version) || version <= actor.moveVersion)) return;
    if (Number.isSafeInteger(version)) actor.moveVersion = version;
    const pt = this.clampFloorPoint(x, y);
    const wasAirborne = Boolean(actor.airborneJump || actor.phase !== 'roam');
    actor.destinationPinned = destination;
    actor.pinnedTimer = destination ? 16.0 : 0;
    if (actor.phase !== 'roam') {
      actor.phase = 'roam';
    }
    // 中断飞跃入场等空中阶段时必须清除空中状态，否则屏幕 Y 与透视缩放会锁死在起跳高度导致人物浮空且过小
    actor.airborneJump = false;
    actor.groundY = null;
    actor.entryPlan = null;
    if (wasAirborne && Number.isFinite(actor.x) && Number.isFinite(actor.y)) {
      const landed = this.clampFloorPoint(actor.x, actor.y);
      actor.x = landed.x;
      actor.y = landed.y;
    }
    actor.homeX = pt.x;
    actor.homeY = pt.y;
    actor.targetX = pt.x;
    actor.targetY = pt.y;
    actor.manualTimer = 8.0;
    actor.manualMoving = Boolean(moving);
    if (this.myGuestId && actor.guestId === this.myGuestId) {
      actor.highlightTimer = Math.max(actor.highlightTimer || 0, 3.6);
    }
    actor.codingTime = 0;
    actor.danceTime = 0;
    if (Math.abs(dx) > 0.05) {
      actor.facing = dx > 0 ? 1 : -1;
    }
    if (this.reducedMotion) {
      actor.x = pt.x;
      actor.y = pt.y;
    }
  }

  triggerAction({ entryId, type, text }) {
    const actor = this.actors.get(entryId);
    if (!actor) return;
    actor.highlightTimer = Math.max(actor.highlightTimer, 4.5);
    const px = actor.x * this.width;
    const py = this._computeActorScreenY(actor);
    const floorY = this._projectFloorY(actor.y);

    if (type === 'easter') {
      // 小人专属隐藏彩蛋：金色极客皇冠光环 + 360 空翻 + 爆出 1024 / QUACK 礼花
      const isDuck = actor.avatar?.face === 'face-qoduck';
      actor.superTimer = 6.5;
      actor.highlightTimer = 6.5;
      actor.jumpDuration = 0.86;
      actor.jumpTime = actor.jumpDuration;
      actor.isBackflip = true;
      actor.danceTime = 4.5;
      this.fx.addRipple(actor.x, floorY, '#fbbf24', 96);
      this.fx.spawnConfetti(px, py - 28, 22);
      this.fx.spawnGlyphs(
        px,
        py - 56,
        isDuck ? ['🦆 QUACK!', '👑 2027', '💛 +1024'] : ['👑 SUPER CODER', '{ 2027 }', '✨ +1024'],
        '#fde047'
      );
      actor.bubbleText = text || (isDuck ? '嘎嘎！小倔鸭彩蛋觉醒 🦆👑' : '解锁隐藏彩蛋 · 码力全开 👑');
      actor.bubbleTimer = 4.5;
      this.onSoundEvent?.(isDuck ? 'easter_qoduck' : 'easter_super');
      this.onSoundEvent?.('bubble');
    } else if (type === 'locate') {
      actor.locateTimer = 4.5;
      actor.highlightTimer = 6.0;
      actor.jumpDuration = 0.7;
      actor.jumpTime = actor.jumpDuration;
      actor.isBackflip = false;
      actor.waveTime = 3.0;
      this.fx.addRipple(actor.x, floorY, '#fbbf24', 92);
      this.fx.addRipple(actor.x, floorY, '#34d399', 56);
      actor.bubbleText = text || '我在这里 👀✨';
      actor.bubbleTimer = 4.2;
      this.onSoundEvent?.('locate');
      this.onSoundEvent?.('bubble');
    } else if (type === 'backflip') {
      actor.jumpDuration = 0.82;
      actor.jumpTime = actor.jumpDuration;
      actor.isBackflip = true;
      this.fx.spawnConfetti(px, py - 24, 16);
      actor.bubbleText = text || '360° 满血空翻 🚀';
      actor.bubbleTimer = 2.8;
      this.onSoundEvent?.('backflip');
      this.onSoundEvent?.('bubble');
    } else if (type === 'dance') {
      actor.danceTime = 4.2;
      this.fx.spawnGlyphs(px, py - 52, ['♪', '♫', '✨'], '#f472b6');
      actor.bubbleText = text || '全栈街舞摇摆 🕺';
      actor.bubbleTimer = 3.2;
      this.onSoundEvent?.('bubble');
    } else if (type === 'firework') {
      actor.jumpTime = actor.jumpDuration;
      actor.isBackflip = false;
      this.fx.launchFirework(px, py - 145, py - 28);
      this.fx.addRipple(actor.x, floorY, '#fbbf24', 58);
      actor.bubbleText = text || '放颗像素烟花 🎆';
      actor.bubbleTimer = 3.0;
      this.onSoundEvent?.('firework');
      this.onSoundEvent?.('bubble');
    } else if (type === 'coding') {
      actor.codingTime = 4.5;
      this.fx.spawnGlyphs(px, py - 50, ['</>', '01', '⚡'], '#38bdf8');
      actor.bubbleText = text || '现场手搓代码中 💻';
      actor.bubbleTimer = 3.5;
      this.onSoundEvent?.('coding');
      this.onSoundEvent?.('bubble');
    } else if (type === 'rally') {
      actor.jumpTime = actor.jumpDuration;
      this.fx.addRipple(actor.x, floorY, '#34d399', 86);
      this._triggerNeighborWelcome(actor);
      actor.bubbleText = text || '周围伙伴击个掌 ⚡';
      actor.bubbleTimer = 3.0;
      this.onSoundEvent?.('jump');
      this.onSoundEvent?.('bubble');
    } else if (type === 'jump' || type === 'cheer') {
      actor.jumpDuration = 0.7;
      actor.jumpTime = actor.jumpDuration;
      actor.isBackflip = false;
      this.fx.spawnConfetti(px, py - 20, 12);
      actor.bubbleText = text || '跃起打 Call 🦘';
      actor.bubbleTimer = 2.8;
      this.onSoundEvent?.('jump');
      this.onSoundEvent?.('bubble');
    } else if (type === 'wave') {
      actor.waveTime = 2.6;
      actor.bubbleText = text || '全场朋友好 👋';
      actor.bubbleTimer = 2.6;
      this.onSoundEvent?.('bubble');
    }
  }

  _update(dt) {
    if (this.sceneBlend > 0) {
      this.sceneBlend = Math.max(0, this.sceneBlend - dt);
    }

    if (this.currentSpotlight) {
      this.currentSpotlight.remaining -= dt;
      if (this.currentSpotlight.remaining <= 0) this._advanceSpotlight();
    }

    if (this.stadiumWaveX >= 0) {
      this.stadiumWaveX += dt * 0.72;
      for (const a of this.actors.values()) {
        if (!a._waveTriggered && a.x <= this.stadiumWaveX) {
          a._waveTriggered = true;
          a.jumpDuration = 0.68;
          a.jumpTime = a.jumpDuration;
          a.isBackflip = false;
          a.waveTime = 1.2;
        }
      }
      if (this.stadiumWaveX > 1.15) this.stadiumWaveX = -1;
    }

    const syncedNowSec = this.clockSynced ? this.getSyncedNowSec() : null;
    // 取消多人靠近/聚拢时的自动偶遇特殊交互，避免小人靠近或重叠时触发急停、转向、跳动等视觉抽搐

    for (const [id, a] of this.actors.entries()) {
      if (a.bubbleTimer > 0) a.bubbleTimer = Math.max(0, a.bubbleTimer - dt);
      if (a.highlightTimer > 0) a.highlightTimer = Math.max(0, a.highlightTimer - dt);
      if (a.locateTimer > 0) a.locateTimer = Math.max(0, a.locateTimer - dt);
      if (a.superTimer > 0) a.superTimer = Math.max(0, a.superTimer - dt);
      if (a.manualTimer > 0) {
        a.manualTimer = Math.max(0, a.manualTimer - dt);
        if (a.manualTimer === 0) a.manualMoving = false;
      }
      if (a.dustCooldown > 0) a.dustCooldown = Math.max(0, a.dustCooldown - dt);
      if (a.facingCooldown > 0) a.facingCooldown = Math.max(0, a.facingCooldown - dt);
      if (a.waveTime > 0) a.waveTime = Math.max(0, a.waveTime - dt);
      if (a.danceTime > 0) {
        a.danceTime = Math.max(0, a.danceTime - dt);
        if (Math.random() < dt * 2.2) {
          this.fx.spawnGlyphs(a.x * this.width, this._computeActorScreenY(a) - 48, ['♪'], '#f472b6');
        }
      }
      if (a.codingTime > 0) {
        a.codingTime = Math.max(0, a.codingTime - dt);
        if (Math.random() < dt * 2.4) {
          this.fx.spawnGlyphs(a.x * this.width, this._computeActorScreenY(a) - 46, ['01'], '#38bdf8');
        }
      }
      if (a.squashTimer > 0) a.squashTimer = Math.max(0, a.squashTimer - dt);
      if (a.jumpTime > 0) {
        a.jumpTime = Math.max(0, a.jumpTime - dt);
        if (a.jumpTime === 0) {
          a.isBackflip = false;
          a.squashTimer = 0.18;
        }
      }

      if (a.phase === 'enter_walk') {
        const plan = a.entryPlan;
        a.phaseTimer += dt;
        const p = Math.min(1, a.phaseTimer / plan.duration);
        const isWingJump = plan.routeType === 'left-wing-jump' || plan.routeType === 'right-wing-jump';
        if (isWingJump) {
          const horizEase = 1 - Math.pow(1 - p, 1.65);
          a.x = plan.startX + (plan.greetX - plan.startX) * horizEase;
          const linearY = plan.startY + (plan.greetY - plan.startY) * p;
          const arcLift = Math.sin(p * Math.PI) * (plan.arcHeight || 0.15);
          a.y = linearY - arcLift;
          a.groundY = linearY;
          a.airborneJump = true;
          if (a.dustCooldown <= 0 && !this.reducedMotion) {
            this.fx.spawnJumpTrail(
              a.x * this.width,
              this._computeActorScreenY(a) - 16,
              plan.wingSide === 'left' ? '#38bdf8' : '#34d399'
            );
            a.dustCooldown = 0.045;
          }
        } else {
          const ease = plan.routeType === 'sky-beam' ? p * p : 1 - Math.pow(1 - p, 3);
          a.x = plan.startX + (plan.greetX - plan.startX) * ease;
          a.y = plan.startY + (plan.greetY - plan.startY) * ease;
        }
        a.walkCycle += dt * 10;
        if (p >= 1) {
          a.phase = 'enter_greet';
          a.phaseTimer = 0;
          a.groundY = null;
          a.airborneJump = false;
          a.facing = plan.wingSide === 'right' ? -1 : 1;
          a.squashTimer = 0.24;
          a.jumpDuration = isWingJump ? 0.44 : 0.72;
          a.jumpTime = a.jumpDuration;
          a.waveTime = 1.8;
          const landPy = this._computeActorScreenY(a);
          this.fx.spawnConfetti(a.x * this.width, landPy - 18, 16);
          this.fx.addRipple(a.x, this._projectFloorY(a.y), plan.wingSide === 'left' ? '#38bdf8' : '#34d399', 62);
          this.onSoundEvent?.('jump');
          this.onSoundEvent?.('bubble');
        }
      } else if (a.phase === 'enter_greet') {
        a.phaseTimer += dt;
        if (a.phaseTimer >= 1.45) {
          a.phase = 'enter_blend';
          a.phaseTimer = 0;
          a.startX = a.x;
          a.startY = a.y;
          a.facing = a.homeX >= a.x ? 1 : -1;
        }
      } else if (a.phase === 'enter_blend') {
        a.phaseTimer += dt;
        const p = Math.min(1, a.phaseTimer / 1.45);
        const smooth = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        a.x = a.startX + (a.homeX - a.startX) * smooth;
        a.y = a.startY + (a.homeY - a.startY) * smooth;
        a.walkCycle += dt * 8.5;
        if (p >= 1) {
          a.phase = 'roam';
          a.roamWait = 1.1;
        }
      } else if (a.phase === 'roam') {
        const dx = a.targetX - a.x;
        const dy = a.targetY - a.y;
        const dist = Math.hypot(dx, dy);

        if (a.manualTimer > 0 || a.destinationPinned) {
          a.stuckTimer = 0;
          if (dist > 0.0015) {
            a.isWalking = true;
            const followSpeed = a.destinationPinned ? 0.24 : Math.max(0.28, dist * 11);
            const step = Math.min(dist, followSpeed * dt);
            a.x += (dx / dist) * step;
            a.y += (dy / dist) * step;
            a.walkCycle += dt * 11.5;
            if (a.dustCooldown <= 0 && !this.reducedMotion) {
              this.fx.spawnFootstepDust(a.x * this.width, this._computeActorScreenY(a));
              a.dustCooldown = 0.14;
            }
          } else {
            a.isWalking = Boolean(a.manualMoving);
            if (a.manualMoving) a.walkCycle += dt * 10;
            else a.walkCycle += dt * 1.8;
            if (a.destinationPinned && a.manualTimer <= 0) {
              a.pinnedTimer = (a.pinnedTimer ?? 16.0) - dt;
              if (a.pinnedTimer <= 0) {
                a.destinationPinned = false;
                a.roamWait = 0.4;
              }
            }
          }
        } else if (syncedNowSec != null && !this.reducedMotion) {
          // 统一服务端时钟驱动的确定性漫游：完全独立不受其他角色影响；
          // 步频与步幅严格耦合真实位移速度，杜绝低速挪动时原地高频蹦跳。
          const canWalk = a.codingTime <= 0 && a.danceTime <= 0;
          const synced = this._computeDeterministicRoamState(a, syncedNowSec);
          a.targetX = synced.targetX;
          a.targetY = synced.targetY;
          const prevX = a.x;
          const prevY = a.y;
          const sdx = synced.x - a.x;
          const sdy = synced.y - a.y;
          const sdist = Math.hypot(sdx, sdy);
          if (canWalk) {
            if (sdist <= 0.016) {
              const blend = Math.min(1, dt * 10);
              a.x = Math.max(0.05, Math.min(0.95, a.x + sdx * blend));
              a.y = Math.max(0.36, Math.min(0.91, a.y + sdy * blend));
            } else {
              // 场景切换或动作结束后平滑汇入新目标轨道，不在单帧内硬拉瞬移
              const catchupSpeed = Math.min(0.12, Math.max(0.038, sdist * 1.5));
              const step = Math.min(sdist, catchupSpeed * dt);
              a.x = Math.max(0.05, Math.min(0.95, a.x + (sdx / sdist) * step));
              a.y = Math.max(0.36, Math.min(0.91, a.y + (sdy / sdist) * step));
            }
            const actualSpeed = Math.hypot(a.x - prevX, a.y - prevY) / Math.max(dt, 0.001);
            a._moveSpeedNorm = Math.min(1, actualSpeed / 0.022);
            const catchingUp = a.isWalking ? sdist > 0.010 : sdist > 0.024;
            a.isWalking = (synced.isWalking || catchingUp) && a._moveSpeedNorm > 0.14;
            if (a.facingCooldown <= 0) {
              const desiredFacing =
                synced.facing != null
                  ? synced.facing
                  : (catchingUp && Math.abs(sdx) > 0.014 ? (sdx >= 0 ? 1 : -1) : a.facing);
              if (desiredFacing !== a.facing) {
                a.facing = desiredFacing;
                a.facingCooldown = 0.6;
              }
            }
            a.walkCycle += dt * (a.isWalking ? (1.6 + 1.6 * a._moveSpeedNorm) : 0.9);
          } else {
            a._moveSpeedNorm = 0;
            a.isWalking = false;
            a.walkCycle += dt * 0.9;
          }
        } else {
          // 非同步回退漫游：无排斥推挤与转向绕行拉锯，角色在各自景深带内舒缓直线漫步
          const canWalk = a.codingTime <= 0 && a.danceTime <= 0 && !this.reducedMotion;
          const shouldWalk = canWalk && (a.isWalking ? dist > 0.006 : dist > 0.016);
          if (shouldWalk) {
            a.isWalking = true;
            const prevX = a.x;
            const prevY = a.y;
            const depthRatio = Math.max(0, Math.min(1, (a.y - 0.36) / 0.55));
            const perspWalkSpeed = 0.020 + 0.020 * depthRatio;
            const step = Math.min(dist, perspWalkSpeed * dt);
            const nvx = dx / dist;
            const nvy = dy / dist;
            const desiredFacing = nvx >= 0 ? 1 : -1;
            if (desiredFacing !== a.facing && Math.abs(nvx) > 0.25 && a.facingCooldown <= 0) {
              a.facing = desiredFacing;
              a.facingCooldown = 0.6;
            }
            const nextPt = this._clampFloorPoint(a.x + nvx * step, a.y + nvy * step);
            a.x = nextPt.x;
            a.y = nextPt.y;
            const actualSpeed = Math.hypot(a.x - prevX, a.y - prevY) / Math.max(dt, 0.001);
            a._moveSpeedNorm = Math.min(1, actualSpeed / 0.022);
            a.walkCycle += dt * (1.6 + 1.6 * a._moveSpeedNorm);
          } else {
            a._moveSpeedNorm = 0;
            a.isWalking = false;
            a.roamWait -= dt;
            a.walkCycle += dt * 0.9;
            if (a.roamWait <= 0 && !this.reducedMotion) {
              const homeX = a.homeX ?? 0.5;
              const homeY = a.homeY ?? 0.62;
              const rawY = Math.max(0.38, Math.min(0.90, homeY + (Math.random() * 2 - 1) * 0.022));
              const { minX: rowMinX, maxX: rowMaxX } = this._floorBoundsAtY(rawY);
              const minRoamX = !a.destinationPinned && a.wingZone === 'right' ? Math.max(rowMinX, 0.52) : rowMinX;
              const maxRoamX = !a.destinationPinned && a.wingZone === 'left' ? Math.min(rowMaxX, 0.48) : rowMaxX;
              const localSpanX = Math.min(0.095, Math.max(0.045, (maxRoamX - minRoamX) * 0.24));
              const sideBias = a.x >= homeX ? -1 : 1;
              const rawX = Math.max(minRoamX, Math.min(maxRoamX, homeX + sideBias * (0.35 + Math.random() * 0.65) * localSpanX));
              const clamped = this._clampFloorPoint(rawX, rawY);
              a.targetX = clamped.x;
              a.targetY = clamped.y;
              a.roamWait = 4.2 + Math.random() * 4.8;
            }
          }
        }
      } else if (a.phase === 'exiting') {
        a.phaseTimer += dt;
        a.opacity = Math.max(0, 1 - a.phaseTimer / 0.65);
        a.waveTime = 0.8;
        if (a.opacity <= 0) {
          this.actors.delete(id);
          this._aiSpritesDirty = true;
        }
      }

      // 平滑混合走路步态权重（与真实移速耦合），启停自然过渡、不原地抽动
      const walkingActive =
        a.phase === 'enter_walk' ||
        a.phase === 'enter_blend' ||
        a.manualMoving ||
        (a.phase === 'roam' && a.isWalking);
      const speedWeight = a.phase === 'roam' && a.manualTimer <= 0 && !a.destinationPinned
        ? Math.max(0, Math.min(1, a._moveSpeedNorm ?? 0))
        : 1;
      const blendTarget =
        walkingActive && !this.reducedMotion && a.jumpTime <= 0 && a.danceTime <= 0 && a.codingTime <= 0
          ? speedWeight
          : 0;
      a.walkBlend = (a.walkBlend || 0) + (blendTarget - (a.walkBlend || 0)) * Math.min(1, dt * 6);
      if (a.walkBlend < 0.005) a.walkBlend = 0;
    }

    this.fx.update(dt);
  }

  computeActorScale(actor) {
    const floorTop = this.scene === 'outdoor' ? 0.565 : 0.425;
    const floorSpan = this.scene === 'outdoor' ? 0.39 : 0.51;
    const floorNormY = actor.phase === 'enter_walk' && actor.airborneJump && actor.groundY != null
      ? Math.max(floorTop, this.projectFloorY(actor.groundY))
      : this.projectFloorY(actor.y ?? 0.62);
    // 大屏/桌面端在保留三维“近大远小”（> 4 倍透视比）的基础上适度收敛前景倍率（0.78x -> 3.22x，约 4.13 倍），
    // 兼顾近景细节与 80 人同屏通透度，减少前排遮挡；移动端小画布则进一步收缓为 1.05x -> 2.50x
    const depthT = Math.max(0, Math.min(1.06, (floorNormY - floorTop) / floorSpan));
    const stageW = this.width || 1080;
    const isCompactMobileStage = stageW < 600;
    const baseDepthScale = isCompactMobileStage
      ? 1.05 + 1.45 * Math.pow(depthT, 1.25)
      : 0.78 + 2.44 * Math.pow(depthT, 1.42);
    const responsiveFactor = isCompactMobileStage
      ? Math.max(0.44, stageW / 860)
      : Math.max(0.78, Math.min(1.25, stageW / 860));
    let scale = baseDepthScale * responsiveFactor;

    if (actor.phase === 'enter_walk' && actor.entryPlan) {
      const p = Math.min(1, actor.phaseTimer / Math.max(0.01, actor.entryPlan.duration));
      const portalStartScale = 1.58 * responsiveFactor;
      scale = portalStartScale * (1 - p) + scale * 1.16 * p;
    } else if (actor.phase === 'enter_greet') {
      scale *= 1.16;
    } else if (actor.phase === 'enter_blend') {
      const p = Math.min(1, actor.phaseTimer / 1.45);
      scale *= 1.16 - 0.16 * p;
    } else if (actor.locateTimer > 0 || actor.superTimer > 0) {
      scale *= 1.18;
    }
    return scale;
  }

  _computeActorScale(actor) {
    return this.computeActorScale(actor);
  }

  _selectPoseIndex(actor) {
    if (actor.airborneJump || actor.jumpTime > 0) return 4;
    if (actor.danceTime > 0) return Math.floor(actor.danceTime * 6.5) % 2 === 0 ? 7 : 8;
    if (actor.codingTime > 0) return 9;
    const moving =
      actor.manualMoving ||
      actor.phase === 'enter_walk' ||
      actor.phase === 'enter_blend' ||
      (actor.phase === 'roam' && actor.isWalking);
    if (moving && !this.reducedMotion) {
      const frame = Math.floor(actor.walkCycle) % 4;
      return frame === 1 ? 1 : frame === 3 ? 3 : 0;
    }
    if (actor.waveTime > 0) return Math.floor(actor.waveTime * 6) % 2 === 0 ? 5 : 6;
    return Math.floor(actor.walkCycle) % 2 === 0 ? 0 : 2;
  }

  _render() {
    if (this._aiSpritesDirty) {
      this._aiSpritesDirty = false;
      const retained = [];
      for (const actor of this.actors.values()) retained.push(actor.avatar);
      retainAiSprites(this.canvas, retained);
    }
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    const rScale = this.renderScale || 1;
    // 以 1:1 物理像素直绘高清背景缓冲，彻底消除二次缩放导致的舞台大屏文字模糊
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.sceneBlend > 0) {
      ctx.drawImage(getVenueBackground(w, h, this.prevScene, rScale), 0, 0, this.canvas.width, this.canvas.height);
      ctx.globalAlpha = 1 - this.sceneBlend / 0.48;
      ctx.drawImage(getVenueBackground(w, h, this.scene, rScale), 0, 0, this.canvas.width, this.canvas.height);
    } else {
      ctx.drawImage(getVenueBackground(w, h, this.scene, rScale), 0, 0, this.canvas.width, this.canvas.height);
    }
    ctx.restore();

    this.fx.renderGroundEffects(ctx, w, h);

    const sorted = Array.from(this.actors.values()).sort((a, b) => (a.y - b.y) || ((a.seq || 0) - (b.seq || 0)));

    for (const actor of sorted) {
      const pxX = actor.x * w;
      const pxY = this._computeActorScreenY(actor);
      const scale = this._computeActorScale(actor);
      const isMe = this.myGuestId && actor.guestId === this.myGuestId;

      if (actor.locateTimer > 0) {
        this._drawLocateSpotlight(ctx, pxX, pxY, actor.locateTimer);
      }

      let jumpOffsetPx = 0;
      let rotation = 0;
      let scaleX = 1;
      let scaleY = 1;

      if (actor.jumpTime > 0 && !this.reducedMotion) {
        const t = 1 - actor.jumpTime / Math.max(0.01, actor.jumpDuration);
        const arc = Math.sin(t * Math.PI);
        const heightBoost = actor.isBackflip ? 40 : 24;
        jumpOffsetPx = arc * (heightBoost * scale * 0.72);
        if (actor.isBackflip) rotation = t * Math.PI * 2 * actor.facing;
        else {
          scaleX = 1 - 0.055 * arc;
          scaleY = 1 + 0.065 * arc;
        }
      } else if (actor.squashTimer > 0 && !this.reducedMotion) {
        const s = Math.sin(Math.min(1, actor.squashTimer / 0.22) * Math.PI);
        scaleX = 1 + 0.08 * s;
        scaleY = 1 - 0.07 * s;
      } else if (actor.danceTime > 0 && !this.reducedMotion) {
        // 舒缓连续节拍律动 + 渐入渐出包络：避免高频左右猛甩与结束瞬归导致的抽搐感
        const env = Math.min(1, actor.danceTime / 0.35);
        const beat = (actor.danceTime * 1.45) % 1;
        const groove = Math.pow(Math.sin(beat * Math.PI), 2);
        jumpOffsetPx = groove * 6.5 * scale * env;
        scaleX = 1 + (0.5 - groove) * 0.06 * env;
        scaleY = 1 - (0.5 - groove) * 0.06 * env;
        rotation = Math.sin(actor.danceTime * 6.2) * 0.08 * env;
      } else if (actor.codingTime > 0 && !this.reducedMotion) {
        // 柔和打字节奏微动（取消 24 rad/s 高频抖动）
        const env = Math.min(1, actor.codingTime / 0.3);
        const typeBeat = Math.sin(actor.codingTime * 8.5);
        scaleX = 1 + typeBeat * 0.012 * env;
        scaleY = 1 - typeBeat * 0.012 * env;
      } else if (!this.reducedMotion && actor.walkBlend > 0.01) {
        // 平滑余弦波柔步起伏（无尖锐折返尖点，幅度随真实移速与 walkBlend 柔顺渐变）
        jumpOffsetPx = 0.5 * (1 - Math.cos(actor.walkCycle * Math.PI)) * 1.35 * scale * actor.walkBlend;
      }

      ctx.save();
      if (actor.opacity < 1) ctx.globalAlpha = actor.opacity;

      const shadowPxY = actor.phase === 'enter_walk' && actor.groundY != null ? Math.max(0.425, this._projectFloorY(actor.groundY)) * h : pxY;
      const airLiftPx = Math.max(0, shadowPxY - pxY) + jumpOffsetPx;
      const airFactor = Math.max(0.32, 1 - airLiftPx / 135);
      const reflFade = Math.max(0, 1 - airLiftPx / 76);
      const poseIdx = this._selectPoseIndex(actor);
      const isIndoor = this.scene !== 'outdoor';

      // 1. 内场镜面舞台地板：绘制角色实时倒立渐隐反光（还原舞美渲染图镜面地砖反射）
      if (isIndoor && reflFade > 0.04) {
        drawSpriteReflection(ctx, actor.avatar, poseIdx, pxX, shadowPxY, scale, actor.facing, reflFade);
      }

      // 2. 柔和羽化接触阴影：移除硬边纯黑椭圆贴片，仅保留轻微径向渐变柔影，不破坏内场镜面地砖反光
      if (this._softShadowCanvas) {
        const sw = Math.max(16, (isIndoor ? 24 : 34) * scale * airFactor);
        const sh = Math.max(6, (isIndoor ? 7.5 : 14) * scale * airFactor);
        const sunShiftX = isIndoor ? 0 : 5 * scale * airFactor;
        const sunShiftY = isIndoor ? -1 : 1.5 * scale * airFactor;
        ctx.save();
        ctx.globalAlpha = (actor.opacity < 1 ? actor.opacity : 1) * (isIndoor ? 0.32 : 0.56) * airFactor;
        ctx.drawImage(
          this._softShadowCanvas,
          Math.round(pxX + sunShiftX - sw / 2),
          Math.round(shadowPxY - 1 + sunShiftY - sh / 2),
          Math.round(sw),
          Math.round(sh)
        );
        ctx.restore();
      }

      // 仅对本人、定位中、街舞节拍脉冲、彩蛋觉醒或刚跃入高亮期的角色绘制脚下光环，保持地板镜面质感纯粹
      if (actor.superTimer > 0 || actor.danceTime > 0 || isMe || actor.locateTimer > 0 || actor.highlightTimer > 0) {
        const isDancingOnly = actor.danceTime > 0 && actor.superTimer <= 0 && !isMe && actor.locateTimer <= 0 && actor.highlightTimer <= 0;
        const ringAlpha = isDancingOnly
          ? 0.50 + 0.30 * Math.abs(Math.sin(actor.danceTime * 6.7))
          : actor.highlightTimer > 0 && !isMe && actor.superTimer <= 0 && actor.locateTimer <= 0
            ? Math.min(1, actor.highlightTimer / 2.5) * 0.75
            : 0.92;
        ctx.save();
        ctx.globalAlpha *= ringAlpha;
        ctx.strokeStyle =
          actor.superTimer > 0
            ? '#fde047'
            : actor.danceTime > 0 && actor.superTimer <= 0
              ? (Math.sin(actor.danceTime * 13.4) >= 0 ? '#f472b6' : '#2ee68a')
              : isMe || actor.locateTimer > 0
                ? '#fbbf24'
                : '#34d399';
        ctx.lineWidth = actor.superTimer > 0 || isMe || actor.locateTimer > 0 ? 2.6 : 2.0;
        const dancePulse = actor.danceTime > 0 ? (1 + 0.14 * Math.abs(Math.sin(actor.danceTime * 6.7))) : 1;
        const ringR = Math.max(9, 13 * scale * dancePulse);
        ctx.beginPath();
        ctx.ellipse(pxX, shadowPxY - 2, ringR, ringR * 0.38, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      drawSpriteFrame(ctx, actor.avatar, poseIdx, pxX, pxY - jumpOffsetPx, scale, {
        flipX: actor.facing,
        scaleX,
        scaleY,
        rotation,
        smoothWalk: {
          walkCycle: actor.walkCycle,
          walkBlend: actor.walkBlend || 0,
          isIdle: actor.jumpTime <= 0 && actor.danceTime <= 0 && actor.codingTime <= 0
        }
      });

      // 小人彩蛋觉醒态：头顶悬浮像素金冠与闪烁能量环
      if (actor.superTimer > 0) {
        this._drawEasterCrown(ctx, pxX, pxY - jumpOffsetPx - 38 * scale, scale, actor.superTimer);
      }

      const bubbleTop = pxY - jumpOffsetPx - (actor.superTimer > 0 ? 52 : 46) * scale;
      const nameAlpha = this.computeActorNameAlpha(actor);
      if (!isMe && actor.locateTimer <= 0 && nameAlpha > 0.02) {
        this._drawNameBubble(ctx, actor, pxX, bubbleTop, false, nameAlpha);
      }
      ctx.restore();
    }

    for (const actor of sorted) {
      const isMe = this.myGuestId && actor.guestId === this.myGuestId;
      if (!isMe && actor.locateTimer <= 0) continue;
      const nameAlpha = this.computeActorNameAlpha(actor);
      if (nameAlpha <= 0.02 && actor.locateTimer <= 0) continue;
      const pxX = actor.x * w;
      const pxY = this._computeActorScreenY(actor);
      const scale = this._computeActorScale(actor);
      let jumpOffsetPx = 0;
      if (actor.jumpTime > 0 && !this.reducedMotion) {
        const t = 1 - actor.jumpTime / actor.jumpDuration;
        jumpOffsetPx = Math.sin(t * Math.PI) * ((actor.isBackflip ? 38 : 25) * scale * 0.72);
      }
      const bubbleTop = pxY - jumpOffsetPx - (actor.superTimer > 0 ? 52 : 46) * scale;
      this._drawNameBubble(ctx, actor, pxX, bubbleTop, isMe, Math.max(nameAlpha, actor.locateTimer > 0 ? 1 : 0));
      if (actor.locateTimer > 0) {
        this._drawLocateArrowBeacon(ctx, pxX, bubbleTop - (actor.bubbleTimer > 0 && actor.bubbleText ? 34 : 18), actor.locateTimer);
      }
    }

    // 内场动态顶棚体积光束微呼吸扫光（还原主舞台炫酷灯光氛围）
    if (this.scene !== 'outdoor' && !this.reducedMotion) {
      this._renderDynamicStageBeams(ctx, w, h);
    }

    this.fx.renderOverlayEffects(ctx, w, h);
  }

  _renderDynamicStageBeams(ctx, w, h) {
    const t = performance.now() * 0.00085;
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    const anchors = [0.22, 0.36, 0.50, 0.64, 0.78];
    for (let i = 0; i < anchors.length; i++) {
      const originX = w * anchors[i];
      const originY = h * 0.08;
      const sway = Math.sin(t + i * 1.35) * w * 0.055;
      const targetX = originX + (anchors[i] - 0.5) * w * 0.34 + sway;
      const targetY = h * 0.68;
      const isWarm = i === 1 || i === 3;
      const alpha = 0.065 + 0.025 * Math.sin(t * 1.7 + i);

      const grad = ctx.createLinearGradient(originX, originY, targetX, targetY);
      grad.addColorStop(0, isWarm ? `rgba(254, 243, 199, ${(alpha * 1.5).toFixed(3)})` : `rgba(186, 230, 253, ${(alpha * 1.6).toFixed(3)})`);
      grad.addColorStop(0.45, isWarm ? `rgba(96, 165, 250, ${(alpha * 0.65).toFixed(3)})` : `rgba(56, 189, 248, ${(alpha * 0.75).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(15, 23, 42, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(originX - 3, originY);
      ctx.lineTo(originX + 3, originY);
      ctx.lineTo(targetX + w * 0.048, targetY);
      ctx.lineTo(targetX - w * 0.048, targetY);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  _drawEasterCrown(ctx, cx, cy, scale, timer) {
    const hover = this.reducedMotion ? 0 : Math.sin(timer * 9) * 3;
    const y = Math.round(cy + hover);
    const s = Math.max(1, Math.round(scale * 1.1));
    ctx.save();
    ctx.fillStyle = '#fde047';
    ctx.strokeStyle = '#92400e';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx - 8 * s, y);
    ctx.lineTo(cx - 8 * s, y - 6 * s);
    ctx.lineTo(cx - 4 * s, y - 3 * s);
    ctx.lineTo(cx, y - 8 * s);
    ctx.lineTo(cx + 4 * s, y - 3 * s);
    ctx.lineTo(cx + 8 * s, y - 6 * s);
    ctx.lineTo(cx + 8 * s, y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(Math.round(cx - 1.5), Math.round(y - 4.5 * s), 3, 3);
    ctx.restore();
  }

  _drawLocateSpotlight(ctx, pxX, pxY, remain) {
    ctx.save();
    const alpha = Math.min(1, remain / 0.6) * 0.42;
    const grad = ctx.createLinearGradient(pxX, 0, pxX, pxY);
    grad.addColorStop(0, 'rgba(251, 191, 36, 0)');
    grad.addColorStop(0.45, `rgba(251, 191, 36, ${(alpha * 0.45).toFixed(3)})`);
    grad.addColorStop(1, `rgba(52, 211, 153, ${(alpha * 0.95).toFixed(3)})`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(pxX - 10, 0);
    ctx.lineTo(pxX + 10, 0);
    ctx.lineTo(pxX + 40, pxY + 4);
    ctx.lineTo(pxX - 40, pxY + 4);
    ctx.closePath();
    ctx.fill();

    const pulse = (performance.now() % 700) / 700;
    ctx.strokeStyle = `rgba(251, 191, 36, ${(1 - pulse) * 0.9})`;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.ellipse(pxX, pxY - 2, 24 + pulse * 34, 10 + pulse * 13, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawLocateArrowBeacon(ctx, x, y, timer) {
    const bounce = this.reducedMotion ? 0 : Math.sin(timer * 10) * 5;
    const by = Math.round(y + bounce);
    const label = '📍 我在这里!';
    ctx.save();
    ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    const w = Math.ceil(ctx.measureText(label).width) + 18;
    const h = 22;
    const clampedX = Math.max(w / 2 + 8, Math.min(this.width - w / 2 - 8, x));
    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = '#78350f';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.roundRect(Math.round(clampedX - w / 2), by - h, w, h, 999);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x - 6, by + 1);
    ctx.lineTo(x + 6, by + 1);
    ctx.lineTo(x, by + 8);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#1e1b4b';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, clampedX, by - h / 2 + 0.5);
    ctx.restore();
  }

  // 仅在登场亮相阶段、主动触发互动/定位/彩蛋或鼠标悬停时展示昵称，常态漫游自动隐藏，避免 80 人同屏文字杂乱
  computeActorNameAlpha(actor) {
    if (!actor) return 0;
    if (
      actor.locateTimer > 0 ||
      actor.superTimer > 0 ||
      this.hoveredEntryId === actor.entryId ||
      actor.phase === 'enter_walk' ||
      actor.phase === 'enter_greet' ||
      actor.phase === 'enter_blend'
    ) {
      return 1;
    }
    if (actor.highlightTimer > 0) {
      return Math.min(1, actor.highlightTimer / 1.2);
    }
    return 0;
  }

  // 无背景框纯文字直显昵称（登场亮相与互动期短暂浮现后平滑淡出，常态漫游不遮挡舞台）
  _drawNameBubble(ctx, actor, x, topY, isMe, alpha = 1) {
    if (alpha <= 0.02) return;
    const isReal = !actor.isRehearsal;
    const hasSpeech = actor.bubbleTimer > 0 && actor.bubbleText;
    const nameText = isMe ? `★ 我 · ${actor.nickname}` : actor.nickname;

    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;

    ctx.font =
      isMe
        ? '700 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
        : isReal
          ? '700 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
          : '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';

    const nameHalfW = Math.ceil(ctx.measureText(nameText).width / 2) + 6;
    const nameX = Math.max(nameHalfW, Math.min(this.width - nameHalfW, Math.round(x)));
    const nameY = Math.max(12, Math.round(topY - 6));

    ctx.strokeStyle = isMe ? 'rgba(28, 16, 4, 0.96)' : 'rgba(8, 12, 26, 0.94)';
    ctx.lineWidth = isMe ? 3.8 : 3.2;
    ctx.strokeText(nameText, nameX, nameY);

    ctx.fillStyle = isMe ? '#fde047' : isReal ? '#ffffff' : 'rgba(248, 250, 252, 0.94)';
    ctx.fillText(nameText, nameX, nameY);

    if (hasSpeech) {
      ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const speechHalfW = Math.ceil(ctx.measureText(actor.bubbleText).width / 2) + 6;
      const speechX = Math.max(speechHalfW, Math.min(this.width - speechHalfW, Math.round(x)));
      const speechY = Math.max(10, nameY - 16);
      ctx.strokeStyle = 'rgba(8, 12, 26, 0.95)';
      ctx.lineWidth = 3.2;
      ctx.strokeText(actor.bubbleText, speechX, speechY);
      ctx.fillStyle = '#7dd3fc';
      ctx.fillText(actor.bubbleText, speechX, speechY);
    }

    ctx.restore();
  }
}
