// 现场三屏联动主控（21m×9.5m 通屏适配、左右副屏新小人亮相起跳、跃入中间主屏左/右半区、现场音效与彩蛋）

import { VenueStageEngine } from './venueStage.mjs';
import { timeoutSignal } from './netUtil.mjs';
import { drawSpriteFrame, retainAiSprites, releaseAiSprites } from './pixelRenderer.mjs';
import { ensurePartAtlas } from './atlasMeta.mjs';
import { ensureOfficialKvImage } from './sceneBackground.mjs';
import { ConferenceSoundEngine } from './soundEngine.mjs';
import { EVENT_CONFIG, applyRuntimeEventBranding, onEventConfigChange } from './eventConfig.mjs';

function syncScreenBrandingDom() {
  document.title = `${EVENT_CONFIG.brand.name} · 现场互动大屏`;
  const titleEl = document.querySelector('.brand-title');
  if (titleEl) titleEl.textContent = `${EVENT_CONFIG.brand.shortName} · ${EVENT_CONFIG.brand.badge}`;
  const triggerEl = document.getElementById('brandEasterTrigger');
  if (triggerEl) triggerEl.title = `双击或按键盘输入 ${EVENT_CONFIG.easterEgg.keyword} 触发大会符号流星雨彩蛋`;
  renderSceneBadge();
}
onEventConfigChange(syncScreenBrandingDom);

const STORAGE_GUEST_KEY = 'ai_coding_mvp_guest_id_v1';
const MAX_WING_QUEUE = 6;
const WING_SHOWCASE_SEC = 1.62;
const WING_HANDOFF_SEC = 1.50;

const venueCanvas = document.getElementById('venueCanvas');
const crowdCounterEl = document.getElementById('crowdCounter');
const venueStatusBadge = document.getElementById('venueStatusBadge');
const sceneRotationBadge = document.getElementById('sceneRotationBadge');
const soundToggleBtn = document.getElementById('soundToggleBtn');
const entryTotalsText = document.getElementById('entryTotalsText');
const midOnlyModeBtn = document.getElementById('midOnlyModeBtn');
const ledWallModeBtn = document.getElementById('ledWallModeBtn');
const resolutionSelect = document.getElementById('resolutionSelect');
const venueWallStage = document.getElementById('venueWallStage');
const venueTriptych = document.getElementById('venueTriptych');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const leftFeedListEl = document.getElementById('leftFeedList');
const rightFeedListEl = document.getElementById('feedList');

let latestVenueMeta = null;
let latestJoinedEntry = null;
let wingDispatchToggle = 0;
let peekTimer = 0;
let hasActiveWingPeer = false;
let lastWingPeerHeartbeat = 0;

const sound = new ConferenceSoundEngine();

// 同机多窗口分屏联动通道（当控台分别打开 ?left=1、?mid=1、?right=1 三个窗口时毫秒级同步起跳与落点）
const wallSyncChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('qoderx_venue_wall_sync_v1')
  : null;

// ---------------------------------------------------------------------------
// 通屏模式 (?led=1) 与独立分屏模式 (?mid=1 | ?left=1 | ?right=1) 识别及切换
// ---------------------------------------------------------------------------
const urlParams = new URLSearchParams(window.location.search);
function detectInitialDisplayMode() {
  const panel = urlParams.get('panel');
  if (urlParams.get('mid') === '1' || urlParams.get('center') === '1' || panel === 'mid' || panel === 'center') {
    return 'mid';
  }
  if (urlParams.get('left') === '1' || panel === 'left') return 'left';
  if (urlParams.get('right') === '1' || panel === 'right') return 'right';
  if (urlParams.get('led') === '1' || panel === 'led') return 'led';
  return 'preview';
}
let displayMode = detectInitialDisplayMode();

function isNativeLedWallViewport() {
  if (window.innerWidth < 2200) return false;
  const ratio = window.innerWidth / Math.max(1, window.innerHeight);
  return Math.abs(ratio - 21 / 9.5) < 0.1;
}

function getEffectiveMode() {
  if (displayMode !== 'preview') return displayMode;
  if (document.fullscreenElement || isNativeLedWallViewport()) return 'led';
  return 'preview';
}

function syncDisplayMode() {
  const effective = getEffectiveMode();
  document.body.classList.toggle('led-wall-mode', effective === 'led');
  document.body.classList.toggle('panel-mid-mode', effective === 'mid');
  document.body.classList.toggle('panel-left-mode', effective === 'left');
  document.body.classList.toggle('panel-right-mode', effective === 'right');

  if (ledWallModeBtn) {
    ledWallModeBtn.classList.toggle('is-active', effective === 'led');
    ledWallModeBtn.textContent = effective === 'led' ? '🖥️ 退出通屏' : '🖥️ 通屏模式';
  }
  if (midOnlyModeBtn) {
    midOnlyModeBtn.classList.toggle('is-active', effective === 'mid');
    midOnlyModeBtn.textContent = effective === 'mid' ? '🎯 返回三屏' : '🎯 单主屏';
  }

  // 纯左/右副屏独立投屏时暂停不可见的 80 人主画布绘制，节省控台 GPU
  if (typeof engine !== 'undefined' && engine) {
    if (effective === 'left' || effective === 'right') {
      engine.paused = true;
    } else {
      if (engine.paused) {
        engine.paused = false;
        engine.start();
      }
      requestAnimationFrame(() => engine.resize());
    }
  }
  applyResolutionPreset();
}

const STORAGE_SCREEN_RES_KEY = 'qoderx_screen_resolution';
let currentResolution = (() => {
  const fromQuery = new URLSearchParams(window.location.search).get('res');
  if (fromQuery && /^\d{3,4}x\d{3,4}$/i.test(fromQuery.trim())) return fromQuery.trim().toLowerCase();
  return localStorage.getItem(STORAGE_SCREEN_RES_KEY) || 'auto';
})();

function ensureCustomResolutionOption(resValue) {
  if (!resolutionSelect || !resValue || resValue === 'auto' || resValue === 'custom') return;
  const exists = Array.from(resolutionSelect.options).some((opt) => opt.value === resValue);
  if (!exists) {
    const opt = document.createElement('option');
    opt.value = resValue;
    opt.textContent = `📐 自定义 ${resValue.replace('x', '×')}`;
    resolutionSelect.insertBefore(opt, resolutionSelect.querySelector('option[value="custom"]'));
  }
}

function applyResolutionPreset() {
  if (!venueTriptych || !venueWallStage) return;
  ensureCustomResolutionOption(currentResolution);
  if (resolutionSelect) resolutionSelect.value = currentResolution;

  const match = /^(\d{3,4})x(\d{3,4})$/i.exec(currentResolution);
  if (!match) {
    venueTriptych.classList.remove('custom-res-mode');
    venueTriptych.style.width = '';
    venueTriptych.style.height = '';
    venueTriptych.style.transform = '';
    if (typeof engine !== 'undefined' && engine && !engine.paused) {
      requestAnimationFrame(() => engine.resize());
    }
    return;
  }

  const rawW = Math.max(640, Math.min(8192, Number(match[1])));
  const rawH = Math.max(360, Math.min(4320, Number(match[2])));
  const effectiveMode = getEffectiveMode();
  // 三屏通屏模式下强制保持 21:9.5（7056×3192）真实物理比例，避免 16:9 预设将左右屏与小人压扁变形
  let targetW = rawW;
  let targetH = rawH;
  if (effectiveMode === 'led' || effectiveMode === 'preview') {
    const wallRatio = 21 / 9.5;
    if (rawW / rawH < wallRatio - 0.02) {
      targetH = Math.round(rawW / wallRatio);
    } else if (rawW / rawH > wallRatio + 0.02) {
      targetW = Math.round(rawH * wallRatio);
    }
  }
  venueTriptych.classList.add('custom-res-mode');
  venueTriptych.style.width = `${targetW}px`;
  venueTriptych.style.height = `${targetH}px`;

  const stageRect = venueWallStage.getBoundingClientRect();
  const scale = Math.min(1, stageRect.width / targetW, stageRect.height / targetH);
  venueTriptych.style.transform = scale < 0.999 ? `scale(${scale.toFixed(4)})` : '';
  if (typeof engine !== 'undefined' && engine && !engine.paused) {
    requestAnimationFrame(() => engine.resize());
  }
}

resolutionSelect?.addEventListener('change', () => {
  const val = resolutionSelect.value;
  if (val === 'custom') {
    const input = window.prompt('请输入大屏输出分辨率（格式：宽x高，例如 3840x2160 或 7056x3192）：', /^\d+x\d+$/i.test(currentResolution) ? currentResolution : '3840x2160');
    if (input && /^\d{3,4}x\d{3,4}$/i.test(input.trim())) {
      currentResolution = input.trim().toLowerCase();
      localStorage.setItem(STORAGE_SCREEN_RES_KEY, currentResolution);
    }
    applyResolutionPreset();
    return;
  }
  currentResolution = val || 'auto';
  localStorage.setItem(STORAGE_SCREEN_RES_KEY, currentResolution);
  applyResolutionPreset();
});

ledWallModeBtn?.addEventListener('click', () => {
  displayMode = getEffectiveMode() === 'led' ? 'preview' : 'led';
  if (displayMode === 'preview' && document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
  syncDisplayMode();
});

midOnlyModeBtn?.addEventListener('click', () => {
  displayMode = getEffectiveMode() === 'mid' ? 'preview' : 'mid';
  syncDisplayMode();
});

fullscreenBtn?.addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

document.addEventListener('fullscreenchange', syncDisplayMode);
window.addEventListener('resize', syncDisplayMode);

const workbenchHeader = document.getElementById('workbenchHeader');
let headerHovered = false;
workbenchHeader?.addEventListener('pointerenter', () => {
  headerHovered = true;
  clearTimeout(peekTimer);
});
workbenchHeader?.addEventListener('pointerleave', () => {
  headerHovered = false;
  clearTimeout(peekTimer);
  peekTimer = window.setTimeout(() => {
    document.body.classList.remove('controls-peek');
  }, 500);
});

window.addEventListener('mousemove', (ev) => {
  const effective = getEffectiveMode();
  if (effective === 'preview' && !document.fullscreenElement) return;
  if (ev.clientY <= 28) {
    document.body.classList.add('controls-peek');
    clearTimeout(peekTimer);
    peekTimer = window.setTimeout(() => {
      if (!headerHovered) document.body.classList.remove('controls-peek');
    }, 1800);
  } else if (!headerHovered && ev.clientY > 72 && document.body.classList.contains('controls-peek')) {
    clearTimeout(peekTimer);
    peekTimer = window.setTimeout(() => {
      if (!headerHovered) document.body.classList.remove('controls-peek');
    }, 360);
  }
});

// ---------------------------------------------------------------------------
// 现场音效控制
// ---------------------------------------------------------------------------
function updateSoundBtnUI() {
  if (!soundToggleBtn) return;
  if (sound.muted || !sound.config.enabled) {
    soundToggleBtn.textContent = '🔇 音效已关';
    soundToggleBtn.classList.add('muted');
    soundToggleBtn.classList.remove('needs-gesture');
  } else if (!sound.unlocked) {
    soundToggleBtn.textContent = '🔊 点此开启现场音效';
    soundToggleBtn.classList.add('needs-gesture');
    soundToggleBtn.classList.remove('muted');
  } else {
    const bgmTag = sound.config.bgmEnabled ? ' · BGM' : '';
    soundToggleBtn.textContent = `🔊 现场音效已开${bgmTag}`;
    soundToggleBtn.classList.remove('muted', 'needs-gesture');
  }
}
sound.onStateChange(updateSoundBtnUI);
updateSoundBtnUI();

let wasUnlockedBeforePointer = false;
soundToggleBtn?.addEventListener('pointerdown', () => {
  wasUnlockedBeforePointer = sound.unlocked;
});

soundToggleBtn?.addEventListener('click', async () => {
  if (!wasUnlockedBeforePointer && !sound.muted) {
    await sound.unlock();
    sound.playEntrance('front-runway');
  } else {
    const unmuted = sound.toggleMute();
    if (unmuted) sound.playBubblePop(1.05);
  }
  updateSoundBtnUI();
});

ensurePartAtlas();
ensureOfficialKvImage();

// ---------------------------------------------------------------------------
// 中间主屏幕 80 人舞台引擎
// ---------------------------------------------------------------------------
const engine = new VenueStageEngine(venueCanvas, {
  isPublicScreen: true,
  onDestination({ x, y }) {
    void moveTo(x, y);
  },
  onStageFeedback({ nickname, tag }) {
    prependFeedItem(rightFeedListEl, { nickname, tag, isAction: true });
  },
  onSoundEvent(eventType, detail = {}) {
    if (eventType === 'enter') {
      if (detail.isQoduck) sound.playEasterEgg('qoduck');
      else sound.playEntrance(detail.routeType);
    } else if (eventType === 'bubble') {
      sound.playBubblePop();
    } else if (eventType === 'locate') {
      sound.playLocateRadar();
    } else if (eventType === 'backflip') {
      sound.playJump(true);
    } else if (eventType === 'jump') {
      sound.playJump(false);
    } else if (eventType === 'firework') {
      sound.playFirework();
    } else if (eventType === 'coding') {
      sound.playCodingTick();
    } else if (eventType === 'wave_all') {
      sound.playStadiumWave();
    } else if (eventType === 'easter_qoduck') {
      sound.playEasterEgg('qoduck');
    } else if (eventType === 'easter_super') {
      sound.playEasterEgg('super');
    }
  }
});

function syncLocalGuestIdentity() {
  const gid = localStorage.getItem(STORAGE_GUEST_KEY);
  engine.setMyGuestId(gid);
  return gid;
}
syncLocalGuestIdentity();
window.addEventListener('storage', syncLocalGuestIdentity);
engine.start();
syncDisplayMode();

// ---------------------------------------------------------------------------
// 左右双副屏（4.5m×5.5m）新嘉宾亮相与跨屏起跳控制器
// ---------------------------------------------------------------------------
function createWingPortal({
  side,
  canvas,
  stageCard,
  nameEl,
  suffixEl,
  queuePillEl,
  feedEl,
  defaultAvatar
}) {
  const ctx = canvas.getContext('2d');
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
  const portal = {
    side,
    canvas,
    ctx,
    stageCard,
    nameEl,
    suffixEl,
    queuePillEl,
    feedEl,
    defaultAvatar,
    queue: [],
    mergedCount: 0,
    active: null,
    latestEntry: null,
    idlePhase: side === 'left' ? 0 : 1.7,
    manualBounce: 0
  };

  canvas.addEventListener('click', async () => {
    await sound.unlock();
    sound.playEasterEgg('qoduck');
    portal.manualBounce = 0.65;
    const targetName = portal.active?.entry?.nickname || portal.latestEntry?.nickname || 'Qoduck 小倔鸭';
    prependFeedItem(portal.feedEl, {
      nickname: targetName,
      tag: side === 'left' ? '左屏打 Call 欢跳 ✨' : '右屏打 Call 欢跳 ✨',
      isAction: true
    });
  });

  portal.updateQueuePill = () => {
    if (!portal.queuePillEl) return;
    portal.queuePillEl.hidden = true;
  };

  portal.startNext = () => {
    const next = portal.queue.shift() || null;
    if (!next) {
      portal.active = null;
      portal.mergedCount = 0;
      portal.stageCard?.classList.remove('active-pop');
      if (portal.latestEntry) {
        portal.nameEl.textContent = portal.latestEntry.nickname;
        portal.suffixEl.textContent = side === 'left' ? '已跃入左区' : '已跃入右区';
      } else {
        portal.nameEl.textContent = '等待新嘉宾登场';
        portal.suffixEl.textContent = side === 'left' ? '左屏就绪' : '右屏就绪';
      }
      portal.updateQueuePill();
      return;
    }

    if (reducedMotion()) {
      portal.latestEntry = next;
      latestJoinedEntry = next;
      engine.addParticipant(next, { playEntrance: true, wingSide: side });
      portal.startNext();
      return;
    }

    portal.active = {
      entry: next,
      elapsed: 0,
      handedOff: false,
      sparkles: []
    };
    portal.latestEntry = next;
    latestJoinedEntry = next;
    portal.stageCard?.classList.add('active-pop');
    portal.nameEl.textContent = next.nickname;
    portal.suffixEl.textContent = '登场亮相 ✨';
    sound.playBubblePop(side === 'left' ? 0.96 : 1.08);
    portal.updateQueuePill();
  };

  portal.enqueue = (entry) => {
    if (
      portal.active?.entry?.entryId === entry.entryId ||
      portal.queue.some((item) => item.entryId === entry.entryId)
    ) {
      return;
    }
    if (portal.queue.length >= MAX_WING_QUEUE) {
      const overflow = portal.queue.shift();
      portal.mergedCount++;
      if (overflow) {
        engine.addParticipant(overflow, { playEntrance: true, wingSide: side });
      }
    }
    portal.queue.push(entry);
    if (!portal.active) {
      portal.startNext();
    } else {
      portal.updateQueuePill();
    }
  };

  portal.flushEntryNow = (entryId) => {
    if (portal.active?.entry?.entryId === entryId) {
      if (!portal.active.handedOff) {
        portal.active.handedOff = true;
        engine.addParticipant(portal.active.entry, { playEntrance: true, wingSide: side });
      }
      portal.startNext();
      return true;
    }
    const idx = portal.queue.findIndex((item) => item.entryId === entryId);
    if (idx >= 0) {
      const [item] = portal.queue.splice(idx, 1);
      engine.addParticipant(item, { playEntrance: true, wingSide: side });
      portal.updateQueuePill();
      return true;
    }
    return false;
  };

  portal.cancelEntry = (entryId, clearHistory = false) => {
    portal.queue = portal.queue.filter((item) => item.entryId !== entryId);
    if (portal.active?.entry?.entryId === entryId) {
      portal.startNext();
    } else {
      portal.updateQueuePill();
    }
    if (clearHistory) {
      portal.feedEl?.querySelectorAll('li').forEach((li) => {
        if (li.dataset.entryId === entryId) li.remove();
      });
      if (portal.latestEntry?.entryId === entryId) {
        portal.latestEntry = null;
        if (!portal.active) {
          portal.nameEl.textContent = '等待新嘉宾登场';
          portal.suffixEl.textContent = side === 'left' ? '左屏就绪' : '右屏就绪';
        }
      }
    }
  };

  portal.tick = (dt) => {
    portal.idlePhase += dt;
    if (portal.manualBounce > 0) {
      portal.manualBounce = Math.max(0, portal.manualBounce - dt);
    }

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const targetEntry = portal.active?.entry || portal.latestEntry;
    const avatar = targetEntry?.avatar || portal.defaultAvatar;
    retainAiSprites(canvas, [avatar]);

    const dir = side === 'left' ? 1 : -1; // 左屏向右跳 (+1)，右屏向左跳 (-1)
    let drawX = w * 0.5;
    let drawY = h * 0.84;
    let pose = 0;
    let scaleX = 1;
    let scaleY = 1;
    let rotation = 0;
    let shadowScale = 1;

    if (portal.active) {
      const act = portal.active;
      act.elapsed += dt;
      const t = act.elapsed;

      if (t < 0.28) {
        // 阶段 1：传送光环弹入亮相
        const p = t / 0.28;
        const pop = Math.sin(p * Math.PI);
        drawY -= pop * 22;
        scaleX = 0.86 + 0.14 * p;
        scaleY = 1.12 - 0.12 * p;
        pose = 4;
      } else if (t < 1.12) {
        // 阶段 2：向观众挥手致意，瞄准主舞台对应半区
        pose = Math.floor((t - 0.28) * 7) % 2 === 0 ? 5 : 6;
        portal.suffixEl.textContent = side === 'left' ? '准备跃向主屏左区 ⚡' : '准备跃向主屏右区 ⚡';
      } else if (t < 1.24) {
        // 阶段 3：蓄力下蹲起跳
        const sq = (t - 1.12) / 0.12;
        scaleX = 1 + 0.16 * sq;
        scaleY = 1 - 0.15 * sq;
        pose = 0;
      } else {
        // 阶段 4：抛物线腾空跃出副屏内侧边缘，跨过 0.5m 物理间隙飞入中间主屏！
        const jt = Math.min(1, (t - 1.24) / (WING_SHOWCASE_SEC - 1.24));
        drawX = w * 0.5 + dir * jt * (w * 0.72);
        drawY = h * 0.84 - Math.sin(jt * Math.PI * 0.82) * (h * 0.36);
        pose = 4;
        scaleX = 0.94;
        scaleY = 1.08;
        rotation = dir * 0.15 * Math.sin(jt * Math.PI);
        shadowScale = Math.max(0.3, 1 - jt * 0.7);
        portal.suffixEl.textContent = side === 'left' ? '跃入主屏左区 🚀' : '跃入主屏右区 🚀';

        if (act.sparkles.length < 18) {
          act.sparkles.push({
            x: drawX - dir * 16,
            y: drawY - 56 + (Math.random() - 0.5) * 18,
            life: 0.28
          });
        }
      }

      // 绘制跨屏跳跃尾迹粒子
      for (let i = act.sparkles.length - 1; i >= 0; i--) {
        const sp = act.sparkles[i];
        sp.life -= dt;
        if (sp.life <= 0) {
          act.sparkles.splice(i, 1);
          continue;
        }
        ctx.fillStyle = i % 2 === 0 ? '#38bdf8' : '#4ade80';
        ctx.globalAlpha = Math.max(0, sp.life / 0.28);
        ctx.fillRect(Math.round(sp.x), Math.round(sp.y), 6, 6);
      }
      ctx.globalAlpha = 1;

      if (!act.handedOff && t >= WING_HANDOFF_SEC) {
        act.handedOff = true;
        wallSyncChannel?.postMessage({ type: 'wing_handoff', side, entry: act.entry });
        if (getEffectiveMode() !== 'left' && getEffectiveMode() !== 'right') {
          engine.addParticipant(act.entry, { playEntrance: true, wingSide: side });
        }
      }

      if (t >= WING_SHOWCASE_SEC) {
        if (!act.handedOff) {
          act.handedOff = true;
          wallSyncChannel?.postMessage({ type: 'wing_handoff', side, entry: act.entry });
          if (getEffectiveMode() !== 'left' && getEffectiveMode() !== 'right') {
            engine.addParticipant(act.entry, { playEntrance: true, wingSide: side });
          }
        }
        portal.startNext();
        return;
      }
    } else {
      // 待机态：展示本侧最近跃入嘉宾或迎宾吉祥物呼吸挥手
      if (portal.manualBounce > 0) {
        const bt = 1 - portal.manualBounce / 0.65;
        drawY -= Math.sin(bt * Math.PI) * 32;
        pose = 4;
      } else {
        pose = Math.floor(portal.idlePhase * 1.4) % 3 === 0 ? 5 : 0;
      }
    }

    // 脚下全息起跳底座光环
    const wingFootY = h * 0.90;
    const adjustedDrawY = drawY + h * 0.05;
    ctx.save();
    ctx.fillStyle = 'rgba(6, 12, 30, 0.45)';
    ctx.beginPath();
    ctx.ellipse(Math.min(w - 28, Math.max(28, drawX)), wingFootY, 54 * shadowScale, 15 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = portal.active ? '#4ade80' : 'rgba(56, 189, 248, 0.62)';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, wingFootY, 64, 17, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    drawSpriteFrame(ctx, avatar, pose, drawX, adjustedDrawY, 9.6, {
      flipX: dir,
      scaleX,
      scaleY,
      rotation
    });
  };

  return portal;
}

const leftWing = createWingPortal({
  side: 'left',
  canvas: document.getElementById('leftWingCanvas'),
  stageCard: document.getElementById('leftWingStageCard'),
  nameEl: document.getElementById('leftWingName'),
  suffixEl: document.getElementById('leftWingSuffix'),
  queuePillEl: document.getElementById('leftWingQueuePill'),
  feedEl: leftFeedListEl,
  defaultAvatar: {
    face: 'face-qoduck',
    hair: 'hair-01',
    body: 'body-10',
    accessories: ['acc-06']
  }
});

const rightWing = createWingPortal({
  side: 'right',
  canvas: document.getElementById('spotlightAvatarCanvas'),
  stageCard: document.getElementById('spotlightStageCard'),
  nameEl: document.getElementById('spotlightName'),
  suffixEl: document.getElementById('spotlightSuffix'),
  queuePillEl: document.getElementById('spotlightQueuePill'),
  feedEl: rightFeedListEl,
  defaultAvatar: {
    face: 'face-qoduck',
    hair: 'hair-01',
    body: 'body-01',
    accessories: ['acc-10', 'acc-01', 'acc-03']
  }
});

function areSideWingsVisible() {
  const effective = getEffectiveMode();
  if (effective === 'mid') return false;
  if (effective === 'left' || effective === 'right') return true;
  return window.innerWidth > 760;
}

function isWingActiveInCurrentMode(side) {
  const effective = getEffectiveMode();
  if (effective === 'left') return side === 'left';
  if (effective === 'right') return side === 'right';
  if (effective === 'mid') return false;
  return window.innerWidth > 760;
}

// 维护同机 ?left=1 / ?right=1 副屏心跳与跨窗口起跳精准交接
if (wallSyncChannel) {
  const announcePeer = () => {
    const effective = getEffectiveMode();
    if (effective === 'left' || effective === 'right') {
      wallSyncChannel.postMessage({ type: 'wing_peer_alive', side: effective });
    }
  };
  announcePeer();
  setInterval(announcePeer, 2000);

  wallSyncChannel.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'wing_peer_alive') {
      hasActiveWingPeer = true;
      lastWingPeerHeartbeat = Date.now();
    } else if (msg.type === 'wing_enqueue' && msg.entry) {
      // 主屏或其他窗口先拉到入场事件时，立即唤醒对应独立副屏窗口开始亮相动画
      const effective = getEffectiveMode();
      if (effective === 'left' && msg.side === 'left') leftWing.enqueue(msg.entry);
      if (effective === 'right' && msg.side === 'right') rightWing.enqueue(msg.entry);
    } else if (msg.type === 'wing_handoff' && msg.entry) {
      // 副屏小人跃出边缘同一帧，独立主屏 (?mid=1) 立即从对应上侧抛物线飞入！
      if (getEffectiveMode() === 'mid') {
        latestJoinedEntry = msg.entry;
        engine.addParticipant(msg.entry, { playEntrance: true, wingSide: msg.side });
      }
    }
  });
}

function chooseWingForEntry(entry) {
  // 全模式统一严格按 seq 奇偶路由左右副屏，确保多台不同屏幕端与三屏分窗看到的左右侧亮相 100% 一致
  const useLeft = Number.isFinite(entry?.seq) ? entry.seq % 2 === 0 : wingDispatchToggle++ % 2 === 0;
  return useLeft ? leftWing : rightWing;
}

function flushPendingWingEntry(entryId) {
  leftWing.flushEntryNow(entryId);
  rightWing.flushEntryNow(entryId);
}

// 左右双副屏统一动画帧调度（页面不可见时自动暂停并释放贴图缓存）
let wingRafId = null;
let lastWingTs = performance.now();

function stepWings(ts) {
  wingRafId = null;
  if (document.hidden) {
    releaseAiSprites(leftWing.canvas);
    releaseAiSprites(rightWing.canvas);
    return;
  }
  const dt = Math.min(0.05, Math.max(0.001, (ts - lastWingTs) / 1000));
  lastWingTs = ts;
  if (isWingActiveInCurrentMode('left')) leftWing.tick(dt);
  if (isWingActiveInCurrentMode('right')) rightWing.tick(dt);
  wingRafId = requestAnimationFrame(stepWings);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (wingRafId != null) {
      cancelAnimationFrame(wingRafId);
      wingRafId = null;
    }
    releaseAiSprites(leftWing.canvas);
    releaseAiSprites(rightWing.canvas);
  } else if (wingRafId == null) {
    lastWingTs = performance.now();
    wingRafId = requestAnimationFrame(stepWings);
  }
});
wingRafId = requestAnimationFrame(stepWings);

// ---------------------------------------------------------------------------
// 顶栏状态与两侧动态流
// ---------------------------------------------------------------------------
function renderSceneBadge() {
  if (!latestVenueMeta || !sceneRotationBadge) return;
  const isOutdoor = latestVenueMeta.scene === 'outdoor';
  const sceneName = isOutdoor
    ? EVENT_CONFIG.scenes?.outdoorLabel || '🌳 嘉年华外场'
    : EVENT_CONFIG.scenes?.indoorLabel || '🏛️ 内场主舞台';
  if (latestVenueMeta.autoRotateScene && latestVenueMeta.nextSceneSwitchAt) {
    const remainSec = Math.max(0, Math.ceil((latestVenueMeta.nextSceneSwitchAt - Date.now()) / 1000));
    sceneRotationBadge.textContent = `${sceneName} · ${remainSec}s 轮播`;
  } else {
    sceneRotationBadge.textContent = sceneName;
  }
}
setInterval(renderSceneBadge, 1000);

function updatePublicVenueHeader(venue) {
  if (!venue) return;
  if (venue.eventBranding) applyRuntimeEventBranding(venue.eventBranding);
  latestVenueMeta = venue;
  if (venue.serverTime) engine.syncServerClock(venue.serverTime);
  venueStatusBadge.textContent = venue.isOpen ? '正在开放入场' : '暂停入场中';
  venueStatusBadge.classList.toggle('paused', !venue.isOpen);
  const queueSuffix = venue.queuedCount > 0 ? ` · 排队 ${venue.queuedCount} 人` : '';
  crowdCounterEl.textContent = `现场同屏 ${venue.totalActiveCount} 位像素极客${queueSuffix}`;
  if (entryTotalsText) {
    entryTotalsText.textContent = `累计入场 ${venue.totalRealEntries} 人次`;
  }
  engine.setScene(venue.scene);
  renderSceneBadge();
}

function prependFeedItem(listEl, { entryId = '', nickname, tag, isAction = false }) {
  if (!listEl) return;
  const li = document.createElement('li');
  li.className = `feed-item${isAction ? ' action-item' : ''}`;
  if (entryId) li.dataset.entryId = entryId;
  const nameSpan = document.createElement('span');
  nameSpan.className = 'feed-item-name';
  nameSpan.textContent = `< ${nickname} >`;
  const tagSpan = document.createElement('span');
  tagSpan.className = 'feed-item-tag';
  tagSpan.textContent = tag;
  li.append(nameSpan, tagSpan);
  listEl.prepend(li);
  while (listEl.children.length > 4) {
    listEl.lastElementChild.remove();
  }
  // 临时弹幕机制：展示 5.5 秒后渐隐退场，避免长期堆积遮挡画面
  window.setTimeout(() => {
    if (!li.isConnected) return;
    li.classList.add('is-fading');
    window.setTimeout(() => li.remove(), 450);
  }, 5500);
}

async function fetchInitialSnapshot() {
  const res = await fetch('/api/state');
  if (!res.ok) return;
  const data = await res.json();
  engine.syncServerClock(data.serverTime || data.venue?.serverTime);
  updatePublicVenueHeader(data.venue);
  if (data.sound) sound.applyServerConfig(data.sound);
  engine.syncParticipants(data.participants || [], { animateNew: false });

  leftFeedListEl.innerHTML = '';
  rightFeedListEl.innerHTML = '';

  const feedItems = data.spotlightFeed || [];
  for (let i = 0; i < feedItems.length; i++) {
    const item = feedItems[i];
    const toLeft = Number.isFinite(item.seq) ? item.seq % 2 === 0 : i % 2 === 0;
    if (toLeft) leftWing.latestEntry = item;
    else rightWing.latestEntry = item;
    latestJoinedEntry = item;
  }

  // 若暂无历史播报，用场内真实/演练嘉宾初始化左右待机展示，保持三屏开场鲜活
  if (!leftWing.latestEntry || !rightWing.latestEntry) {
    const realOrActive = (data.participants || []).slice(-4);
    for (const p of realOrActive) {
      if (!leftWing.latestEntry && (p.spawnSlot?.tx ?? 0.5) <= 0.5) leftWing.latestEntry = p;
      else if (!rightWing.latestEntry && (p.spawnSlot?.tx ?? 0.5) > 0.5) rightWing.latestEntry = p;
    }
  }
  if (leftWing.latestEntry && !leftWing.active) {
    leftWing.nameEl.textContent = leftWing.latestEntry.nickname;
    leftWing.suffixEl.textContent = '已在主屏左区';
  }
  if (rightWing.latestEntry && !rightWing.active) {
    rightWing.nameEl.textContent = rightWing.latestEntry.nickname;
    rightWing.suffixEl.textContent = '已在主屏右区';
  }
}

function connectEventStream() {
  const es = new EventSource('/api/events');
  let refreshVenueTimer = null;
  let refreshVenueInflight = false;
  let refreshVenuePending = false;
  const runRefreshVenue = async () => {
    if (es.providesVenueUpdates) return;
    if (refreshVenueInflight) {
      refreshVenuePending = true;
      return;
    }
    refreshVenueInflight = true;
    try {
      const state = await (await fetch('/api/state')).json();
      updatePublicVenueHeader(state.venue);
    } finally {
      refreshVenueInflight = false;
      if (refreshVenuePending) {
        refreshVenuePending = false;
        scheduleRefreshVenue(120);
      }
    }
  };
  // 20 人批量轮换时会同时派发 20 条 removed/expired 事件，400ms 防抖合并为单次 /api/state 拉取，避免大屏突发惊群。
  const scheduleRefreshVenue = (delayMs = 400) => {
    if (es.providesVenueUpdates) return;
    if (refreshVenueTimer) return;
    refreshVenueTimer = setTimeout(() => {
      refreshVenueTimer = null;
      void runRefreshVenue();
    }, delayMs);
  };
  const refreshVenue = () => {
    scheduleRefreshVenue(400);
  };

  es.addEventListener('participant_entered', async (ev) => {
    syncLocalGuestIdentity();
    const { entry, updated } = JSON.parse(ev.data);
    const existed = engine.actors.has(entry.entryId);

    if (!existed && !updated) {
      const wing = chooseWingForEntry(entry);
      prependFeedItem(wing.feedEl, {
        entryId: entry.entryId,
        nickname: entry.nickname,
        tag: wing.side === 'left' ? '跃入主屏左区 🚀' : '跃入主屏右区 🚀'
      });
      const effective = getEffectiveMode();
      if (effective === 'left' || effective === 'right') {
        if (effective === wing.side) wing.enqueue(entry);
      } else if (effective === 'mid') {
        const peerAlive = hasActiveWingPeer && Date.now() - lastWingPeerHeartbeat < 5500;
        if (peerAlive) {
          // 通知同机对应副屏窗口立即亮相，并在副屏起跳时由 wing_handoff 触发入场（超时兜底防丢）
          wallSyncChannel?.postMessage({ type: 'wing_enqueue', side: wing.side, entry });
          setTimeout(() => {
            if (!engine.actors.has(entry.entryId)) {
              engine.addParticipant(entry, { playEntrance: true, wingSide: wing.side });
            }
          }, 2200);
        } else {
          latestJoinedEntry = entry;
          engine.addParticipant(entry, { playEntrance: true, wingSide: wing.side });
        }
      } else if (areSideWingsVisible()) {
        wing.enqueue(entry);
      } else {
        latestJoinedEntry = entry;
        engine.addParticipant(entry, { playEntrance: true, wingSide: wing.side });
      }
    } else {
      flushPendingWingEntry(entry.entryId);
      engine.addParticipant(entry, { playEntrance: false });
      const targetFeed = (entry.seq ?? 0) % 2 === 0 ? leftFeedListEl : rightFeedListEl;
      prependFeedItem(targetFeed, {
        entryId: entry.entryId,
        nickname: entry.nickname,
        tag: '更新了造型 🎨'
      });
    }
    await refreshVenue();
  });

  es.addEventListener('participant_moved', (ev) => {
    const move = JSON.parse(ev.data);
    flushPendingWingEntry(move.entryId);
    engine.applyParticipantMove(move);
  });

  es.addEventListener('participant_action', (ev) => {
    const action = JSON.parse(ev.data);
    flushPendingWingEntry(action.entryId);
    engine.triggerAction(action);
    const labelMap = {
      easter: '触发隐藏小人彩蛋 👑✨',
      locate: '开启聚光灯定位 📍',
      backflip: '360° 空翻大跳 🚀',
      dance: '跳起街舞 🕺',
      firework: '燃放像素烟花 🎆',
      coding: '现场掏电脑 Coding 💻',
      rally: '召唤伙伴击掌 ⚡',
      jump: '跃起欢呼 🦘',
      wave: '向全场挥手 👋'
    };
    const label = action.text || labelMap[action.type] || '互动打 Call';
    prependFeedItem(rightFeedListEl, {
      entryId: action.entryId,
      nickname: action.nickname,
      tag: label,
      isAction: true
    });
  });

  es.addEventListener('party_wave', () => {
    engine.triggerStadiumWave();
    prependFeedItem(leftFeedListEl, { nickname: '全场嘉宾', tag: '掀起荧光棒人浪 🎉', isAction: true });
    prependFeedItem(rightFeedListEl, { nickname: '全场嘉宾', tag: '掀起荧光棒人浪 🎉', isAction: true });
  });

  es.addEventListener('meteor_easter', () => {
    engine.triggerMeteorEasterEgg();
    prependFeedItem(rightFeedListEl, { nickname: EVENT_CONFIG.easterEgg?.label || '大会彩蛋', tag: '全屏代码符号流星雨 🌠', isAction: true });
  });

  es.addEventListener('sound_updated', (ev) => {
    sound.applyServerConfig(JSON.parse(ev.data));
  });

  const refreshCountsAndRemove = async (ev) => {
    const { entryId, removedByAdmin } = JSON.parse(ev.data);
    leftWing.cancelEntry(entryId, Boolean(removedByAdmin));
    rightWing.cancelEntry(entryId, Boolean(removedByAdmin));
    engine.removeParticipant(entryId, { immediate: Boolean(removedByAdmin) });
    if (removedByAdmin && latestJoinedEntry?.entryId === entryId) {
      latestJoinedEntry = null;
    }
    await refreshVenue();
  };
  es.addEventListener('participant_removed', refreshCountsAndRemove);
  es.addEventListener('participant_expired', refreshCountsAndRemove);

  es.addEventListener('venue_updated', (ev) => {
    updatePublicVenueHeader(JSON.parse(ev.data));
  });

  es.addEventListener('rehearsal_synced', (ev) => {
    const { participants, venue, isCursorReset } = JSON.parse(ev.data);
    if (!isCursorReset) {
      leftWing.queue = [];
      rightWing.queue = [];
      leftWing.startNext();
      rightWing.startNext();
    }
    updatePublicVenueHeader(venue);
    engine.syncParticipants(participants, { animateNew: false });
  });
}

document.getElementById('locateMyActorBtn')?.addEventListener('click', async () => {
  await sound.unlock();
  const gid = syncLocalGuestIdentity();
  if (gid) {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: gid, type: 'locate' })
    });
    if (res.ok) return;
  }
  if (latestJoinedEntry?.entryId) {
    flushPendingWingEntry(latestJoinedEntry.entryId);
    engine.triggerAction({ entryId: latestJoinedEntry.entryId, type: 'locate' });
  }
});

// 顶栏双击或键盘连续输入 2027 触发大会彩蛋符号流星雨；快捷键 L 切换通屏模式
document.getElementById('brandEasterTrigger')?.addEventListener('dblclick', () => {
  engine.triggerMeteorEasterEgg();
  prependFeedItem(rightFeedListEl, { nickname: EVENT_CONFIG.easterEgg?.label || '大会彩蛋', tag: '召唤主视觉符号流星雨 🌠', isAction: true });
});

let codeBuffer = '';
let movePending = false;

async function moveTo(x, y) {
  if (movePending) return;
  movePending = true;
  engine.fx.addRipple(x, y, '#38bdf8', 60);
  try {
    const response = await fetch('/api/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x, y }),
      signal: timeoutSignal(12000)
    });
    const result = await response.json();
    if (!response.ok || !result.move) {
      return;
    }
    flushPendingWingEntry(result.move.entryId);
    engine.applyParticipantMove(result.move);
  } catch {
    // 公共大屏端不弹出底部报错条，避免误触遮挡现场舞美画面
  } finally {
    movePending = false;
  }
}

window.addEventListener('keydown', (event) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (event.key === 'l' || event.key === 'L') {
    displayMode = getEffectiveMode() === 'led' ? 'preview' : 'led';
    syncDisplayMode();
    return;
  }
  if (event.key === 'm' || event.key === 'M') {
    displayMode = getEffectiveMode() === 'mid' ? 'preview' : 'mid';
    syncDisplayMode();
    return;
  }
  const easterKeyword = String(EVENT_CONFIG.easterEgg?.keyword || '2027');
  if (/^[a-zA-Z0-9]$/.test(event.key) && easterKeyword.length > 0) {
    codeBuffer = (codeBuffer + event.key).slice(-easterKeyword.length);
    if (codeBuffer.toLowerCase() === easterKeyword.toLowerCase()) {
      codeBuffer = '';
      engine.triggerMeteorEasterEgg();
      prependFeedItem(rightFeedListEl, { nickname: `神秘口令 ${easterKeyword}`, tag: '解锁全场代码流星雨 🌠', isAction: true });
    }
  }
});

let queueAdvanceBusy = false;
let lastQueueAdvanceTs = 0;
setInterval(async () => {
  if (document.hidden || queueAdvanceBusy || !latestVenueMeta) return;
  const dueAt = latestVenueMeta.nextQueueAdvanceAt;
  if (typeof dueAt !== 'number' || Date.now() < dueAt) return;
  if (Date.now() - lastQueueAdvanceTs < 3500) return;
  queueAdvanceBusy = true;
  lastQueueAdvanceTs = Date.now();
  try {
    await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 500)));
    const res = await fetch('/api/queue/advance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const out = await res.json();
    if (res.ok && out.venue) updatePublicVenueHeader(out.venue);
  } catch {
    // 交由下一周期自然重试
  } finally {
    queueAdvanceBusy = false;
  }
}, 1500);

fetchInitialSnapshot().then(() => connectEventStream());
