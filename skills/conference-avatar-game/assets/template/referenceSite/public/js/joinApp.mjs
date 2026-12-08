// 参会嘉宾手机端逻辑（支付宝免登录丝滑适配、40+ 官方部件叠戴、小人彩蛋遥控与本地音效/气泡音反馈）

import {
  DIY_CATALOG,
  OUTFIT_TEMPLATES,
  QUICK_CHEERS,
  allocateExclusiveNickname,
  createRandomAvatar,
  isValidAssignedNickname,
  normalizeAvatarConfig
} from './catalog.mjs';
import { onPartAtlasReady } from './atlasMeta.mjs';
import { timeoutSignal } from './netUtil.mjs';
import {
  drawSpriteFrame,
  onAiSpriteReady,
  preloadAiSprites,
  renderPartThumbnail,
  retainAiSprites
} from './pixelRenderer.mjs';
import { ConferenceSoundEngine } from './soundEngine.mjs';
import { requestEntry } from './entryRequest.mjs';
import { renderAvatarShareCard } from './shareCard.mjs';
import { VenueStageEngine } from './venueStage.mjs';
import { computeGatewayRateLimitDelayMs, isGatewayRateLimit429 } from './rateLimitBackoff.mjs';
import { EVENT_CONFIG, applyRuntimeEventBranding, onEventConfigChange } from './eventConfig.mjs';

function syncJoinBrandingDom() {
  document.title = EVENT_CONFIG.brand.name;
  const badgeEl = document.querySelector('.badge-tag');
  if (badgeEl) badgeEl.textContent = EVENT_CONFIG.brand.badge;
  const h1El = document.querySelector('.top-bar h1');
  if (h1El) h1El.textContent = EVENT_CONFIG.brand.name;
  const splashShort = document.getElementById('splashShortName');
  if (splashShort) splashShort.textContent = `{ ${EVENT_CONFIG.brand.shortName} }`;
  const splashBadge = document.getElementById('splashBadgeMain');
  if (splashBadge) splashBadge.textContent = EVENT_CONFIG.brand.badge;
  const splashName = document.getElementById('splashEventName');
  if (splashName) splashName.textContent = EVENT_CONFIG.brand.name;
  const splashVenueDate = document.getElementById('splashVenueDate');
  if (splashVenueDate) splashVenueDate.textContent = `${EVENT_CONFIG.brand.venue} · ${EVENT_CONFIG.brand.dateLabel}`;
  const indoorPill = document.querySelector('.share-theme-pill[data-share-theme="indoor"]');
  if (indoorPill && EVENT_CONFIG.scenes?.indoorLabel) indoorPill.textContent = EVENT_CONFIG.scenes.indoorLabel;
  const outdoorPill = document.querySelector('.share-theme-pill[data-share-theme="outdoor"]');
  if (outdoorPill && EVENT_CONFIG.scenes?.outdoorLabel) outdoorPill.textContent = EVENT_CONFIG.scenes.outdoorLabel;
  const policyHint = document.getElementById('aiPhotoPolicyHint');
  if (policyHint) {
    policyHint.textContent =
      EVENT_CONFIG.avatar?.subjectPolicy === 'single_person'
        ? '支持 JPG / PNG / HEIC 等常见格式 · 请上传单人真人照片（暂不支持多人合影）'
        : '支持 JPG / PNG / HEIC 等常见格式 · 支持人物、宠物或合照';
  }
  const overlay = document.getElementById('splashOverlay');
  const kvImg = document.getElementById('splashKvImage');
  const poster = document.getElementById('splashDynamicPoster');
  if (overlay && kvImg && poster) {
    const useStatic = Boolean(EVENT_CONFIG.brand.useCustomKvImage);
    kvImg.hidden = !useStatic;
    if (useStatic && !kvImg.src) kvImg.src = '/assets/kv/mobile-splash-kv.webp';
    poster.style.display = useStatic ? 'none' : 'flex';
  }
}
onEventConfigChange(syncJoinBrandingDom);
syncJoinBrandingDom();
import { preparePhotoUploadBlob } from './photoNormalize.mjs';
import { ensureOfficialKvImage } from './sceneBackground.mjs';

const STORAGE_DRAFT_KEY = 'ai_coding_mvp_draft_v5';
const LEGACY_DRAFT_KEY = 'ai_coding_mvp_draft_v4';
const STORAGE_GUEST_KEY = 'ai_coding_mvp_guest_id_v1';

const mobileSound = new ConferenceSoundEngine();

function haptic(ms = 12) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms);
    }
  } catch { /* ignore */ }
}

let hasPokedPreview = false;

function triggerPreviewSwapBurst() {
  if (!previewStageWrap) return;
  previewStageWrap.classList.remove('is-swapped');
  void previewStageWrap.offsetWidth;
  previewStageWrap.classList.add('is-swapped');
  setTimeout(() => previewStageWrap.classList.remove('is-swapped'), 480);
}

// 真·老虎机垂直滚筒抽签动效（用于「🎲 换一个」昵称与「🎲 换一句」气泡口号）
function runSlotMachineRoll(targetEl, triggerBtn, candidates, finalText, onComplete) {
  if (!targetEl) {
    onComplete?.();
    return;
  }
  if (triggerBtn) {
    triggerBtn.classList.remove('is-dice-spinning');
    void triggerBtn.offsetWidth;
    triggerBtn.classList.add('is-dice-spinning');
    setTimeout(() => triggerBtn.classList.remove('is-dice-spinning'), 440);
  }
  const items = [targetEl.textContent || finalText, ...candidates, finalText];
  const host = document.createElement('span');
  host.className = 'slot-reel-host';
  const track = document.createElement('span');
  track.className = 'slot-reel-track';
  for (const text of items) {
    const row = document.createElement('span');
    row.className = 'slot-reel-item';
    row.textContent = text;
    track.appendChild(row);
  }
  host.appendChild(track);
  targetEl.textContent = '';
  targetEl.classList.remove('is-popped');
  targetEl.classList.add('is-rolling');
  targetEl.appendChild(host);

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      track.style.transform = `translate3d(0, -${(items.length - 1) * 24}px, 0)`;
    });
  });

  setTimeout(() => {
    targetEl.classList.remove('is-rolling');
    targetEl.textContent = finalText;
    targetEl.classList.add('is-popped');
    mobileSound.playBubblePop(1.14);
    onComplete?.();
  }, 475);
}

function spawnFloatingFx(x, y, symbols) {
  const list = Array.isArray(symbols) ? symbols : [symbols];
  const vw = window.innerWidth || 390;
  const vh = window.innerHeight || 720;
  const baseX = Math.max(28, Math.min(vw - 28, Number.isFinite(x) ? x : vw / 2));
  const baseY = Math.max(36, Math.min(vh - 36, Number.isFinite(y) ? y : vh * 0.6));
  list.forEach((sym, i) => {
    const el = document.createElement('span');
    el.className = 'floating-fx-particle';
    el.textContent = sym;
    const dx = Math.round((Math.random() - 0.5) * 48 + (i - (list.length - 1) / 2) * 16);
    const px = Math.max(20, Math.min(vw - 20, Math.round(baseX + (Math.random() - 0.5) * 20)));
    // 内联兜底 position:fixed，防止部分手机 WebView 命中旧版 CSS 缓存时粒子退化为 body flex 子项挤到页面最右侧顶部
    el.style.position = 'fixed';
    el.style.zIndex = '980';
    el.style.pointerEvents = 'none';
    el.style.left = `${px}px`;
    el.style.top = `${Math.round(baseY)}px`;
    el.style.setProperty('--fx-dx', `${dx}px`);
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 800);
  });
}

function getWebStorage(kind) {
  try { return typeof window !== 'undefined' ? window[kind] : null; } catch { return null; }
}
function safeStorageGet(kind, key) {
  try { const s = getWebStorage(kind); return s ? s.getItem(key) : null; } catch { return null; }
}
function safeStorageSet(kind, key, value) {
  try { const s = getWebStorage(kind); if (s) s.setItem(key, value); } catch { /* 忽略受限存储环境 */ }
}
function safeStorageRemove(kind, key) {
  try { const s = getWebStorage(kind); if (s) s.removeItem(key); } catch { /* 忽略受限存储环境 */ }
}
function safeRandomId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch { /* fallback */ }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

safeStorageRemove('localStorage', LEGACY_DRAFT_KEY);

function getOrCreateGuestId(forceNew = false) {
  if (!forceNew) {
    const saved = (typeof window !== 'undefined' && window.__qoderxSessionGuestId)
      || safeStorageGet('sessionStorage', STORAGE_GUEST_KEY)
      || safeStorageGet('localStorage', STORAGE_GUEST_KEY);
    if (saved) return saved;
  }
  const fresh = `guest_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  safeStorageSet('sessionStorage', STORAGE_GUEST_KEY, fresh);
  safeStorageSet('localStorage', STORAGE_GUEST_KEY, fresh);
  return fresh;
}

function loadDraft(currentGuestId) {
  try {
    const raw = JSON.parse(safeStorageGet('localStorage', STORAGE_DRAFT_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      const savedNick = String(raw.nickname || '').trim();
      return {
        configured: raw.configured === true,
        nickname: isValidAssignedNickname(savedNick) ? savedNick : allocateExclusiveNickname(currentGuestId),
        avatar: normalizeAvatarConfig({ ...(raw.avatar || {}), accessory: 'none', accessories: [] })
      };
    }
  } catch {
    // 忽略损坏草稿
  }
  return {
    configured: false,
    nickname: allocateExclusiveNickname(currentGuestId),
    avatar: createRandomAvatar()
  };
}

let guestId = getOrCreateGuestId();
const forceEditMode = new URLSearchParams(window.location.search).get('edit') === '1';
const draft = loadDraft(guestId);
const hadSavedDraft = Boolean(draft.configured);
let currentNickname = draft.nickname;
let nicknameRerolled = false;
const takenStageNicknames = new Set();
let currentAvatar = draft.avatar;
let hasConfiguredAvatar = hadSavedDraft;
let draftDirty = false;
let venueRequireAiReview = false;
let selfieExpandRequested = false;
let editorMode = currentAvatar?.useAiSprite ? 'ai' : 'ai';
let currentCategory = 'faces';
let previewMode = 'idle';
let pendingPhotoDataUrl = '';
let activeEntry = null;
let entryHistoryCount = 0;
let activeJobPollTimer = null;
let activeImageJob = null;
let imageRequestId = null;
let imagePollBusy = false;
let activeQueueState = null;
let queueInitialWaitMs = 0;
let queuePollTimer = null;
let queuePollBusy = false;
let editingWhileQueued = false;

const avatarPreviewCard = document.getElementById('avatarPreviewCard');
const emptyAvatarHint = document.getElementById('emptyAvatarHint');
const outfitSubTabs = document.getElementById('outfitSubTabs');
const selfieCollapsedBar = document.getElementById('selfieCollapsedBar');
const selfieUploadBody = document.getElementById('selfieUploadBody');
const expandSelfieBtn = document.getElementById('expandSelfieBtn');
const openShareCardBtn = document.getElementById('openShareCardBtn');
const remoteVenueCanvas = document.getElementById('remoteVenueCanvas');
const aiReviewNotice = document.getElementById('aiReviewNotice');
const previewCanvas = document.getElementById('previewCanvas');
const pokeHintPill = document.getElementById('pokeHintPill');
const previewStageWrap = previewCanvas?.parentElement || null;
const aiModeBadge = document.getElementById('aiModeBadge');
const exclusiveNicknameText = document.getElementById('exclusiveNicknameText');
const partsGrid = document.getElementById('partsGrid');
const selfiePanel = document.getElementById('selfiePanel');
const aiDropEmpty = document.getElementById('aiDropEmpty');
const aiDropPreviewWrap = document.getElementById('aiDropPreviewWrap');
const aiSelectedPreviewImg = document.getElementById('aiSelectedPreviewImg');
const qcaGenerateBtn = document.getElementById('qcaGenerateBtn');
const qcaJobCard = document.getElementById('qcaJobCard');
const qcaCancelBtn = document.getElementById('qcaCancelBtn');
const qcaJobStatusText = document.getElementById('qcaJobStatusText');
const qcaLoadingBar = document.getElementById('qcaLoadingBar');
const qcaProgressTrack = document.getElementById('qcaProgressTrack');
const qcaFallbackActions = document.getElementById('qcaFallbackActions');
const qcaReselectPhotoBtn = document.getElementById('qcaReselectPhotoBtn');
const qcaSwitchOutfitBtn = document.getElementById('qcaSwitchOutfitBtn');
const equippedSummaryEl = document.getElementById('equippedSummary');
const slotHintEl = document.getElementById('slotHint');
const formErrorEl = document.getElementById('formError');
const editorSection = document.getElementById('editorSection');
const stageRemoteSection = document.getElementById('stageRemoteSection');
const queueSection = document.getElementById('queueSection');
const aiReviewWaitSection = document.getElementById('aiReviewWaitSection');
const aiReviewNicknameLabel = document.getElementById('aiReviewNicknameLabel');
const aiReviewPreviewImg = document.getElementById('aiReviewPreviewImg');
const aiReviewUseOutfitBtn = document.getElementById('aiReviewUseOutfitBtn');
const aiReviewReuploadBtn = document.getElementById('aiReviewReuploadBtn');
const completedSection = document.getElementById('completedSection');
const queueNicknameLabel = document.getElementById('queueNicknameLabel');
const queuePositionText = document.getElementById('queuePositionText');
const queueTotalText = document.getElementById('queueTotalText');
const queueEtaText = document.getElementById('queueEtaText');
const queueProgressBar = document.getElementById('queueProgressBar');
const queueEditAvatarBtn = document.getElementById('queueEditAvatarBtn');
const queueCancelBtn = document.getElementById('queueCancelBtn');
const countdownText = document.getElementById('countdownText');
const countdownTrack = document.getElementById('countdownTrack');
const countdownBar = document.getElementById('countdownBar');
const completedMeta = document.getElementById('completedMeta');
const confirmEnterBtn = document.getElementById('confirmEnterBtn');
const radarMeDot = document.getElementById('radarMeDot');
const radarZoneText = document.getElementById('radarZoneText');
const mobileSoundBtn = document.getElementById('mobileSoundBtn');
const rerollNicknameBtn = document.getElementById('rerollNicknameBtn');

if (mobileSoundBtn) {
  mobileSoundBtn.addEventListener('click', async () => {
    const on = mobileSound.toggleMute();
    mobileSoundBtn.textContent = on ? '🔊 音效' : '🔇 静音';
    if (on) {
      await mobileSound.unlock();
      mobileSound.playBubblePop(1.08);
    }
  });
}

window.addEventListener('qoderx:splash-enter', async () => {
  // 开屏揭幕瞬间让预览舞台的像素分身欢快跳跃迎接用户，随后回到当前所选待机动作
  const previousPose = previewMode;
  previewMode = 'jump';
  animTick = 1;
  drawPreviewNow();
  setTimeout(() => {
    if (previewMode === 'jump') {
      previewMode = previousPose;
      drawPreviewNow();
    }
  }, 680);
  if (!mobileSound.muted) {
    await mobileSound.unlock();
    mobileSound.playEntrance('teleport-chime');
  }
});

function syncExclusiveNicknameUI(nextNickname) {
  if (typeof nextNickname === 'string' && nextNickname.trim()) {
    currentNickname = nextNickname.trim();
  }
  if (exclusiveNicknameText) {
    exclusiveNicknameText.textContent = currentNickname;
  }
}

syncExclusiveNicknameUI(currentNickname);

function saveDraft(markDirty = true) {
  if (markDirty) draftDirty = true;
  if (hasConfiguredAvatar || nicknameRerolled) {
    safeStorageSet(
      'localStorage',
      STORAGE_DRAFT_KEY,
      JSON.stringify({
        configured: hasConfiguredAvatar,
        nickname: currentNickname,
        avatar: currentAvatar
      })
    );
  }
  aiModeBadge.hidden = !(hasConfiguredAvatar && currentAvatar.useAiSprite && currentAvatar.aiSpriteUrl);
  if (emptyAvatarHint) emptyAvatarHint.hidden = hasConfiguredAvatar;
  if (pokeHintPill) pokeHintPill.hidden = !(hasConfiguredAvatar && !hasPokedPreview);
  if (openShareCardBtn) {
    openShareCardBtn.hidden = !hasConfiguredAvatar;
    openShareCardBtn.disabled = !hasConfiguredAvatar;
  }
  if (avatarPreviewCard) {
    avatarPreviewCard.classList.toggle('is-large', Boolean(hasConfiguredAvatar && currentAvatar.useAiSprite && selfieUploadBody?.hidden));
  }
  if (confirmEnterBtn && !editingWhileQueued) {
    confirmEnterBtn.hidden = !hasConfiguredAvatar;
    confirmEnterBtn.disabled = !hasConfiguredAvatar;
    confirmEnterBtn.textContent = (currentAvatar.useAiSprite && venueRequireAiReview)
      ? '你的 Avatar 已生成，提交审核并登场'
      : '你的 Avatar 已生成，立即登场';
  }
}

function showError(msg) {
  formErrorEl.hidden = !msg;
  formErrorEl.textContent = msg || '';
}

function updateRadarUI() {
  // 操控页已合并大屏实时预览，不再使用独立雷达小地图
}

function updateEquippedSummary() {
  if (!equippedSummaryEl) return;
  equippedSummaryEl.textContent = currentAvatar.useAiSprite
    ? '已生成 QCA 专属像素精灵'
    : currentAvatar.face === 'face-qoduck'
      ? 'Qoduck 联名限定造型'
      : '自由组合面部、发型与潮服';
}

function isQoduckFaceSelected() {
  return !currentAvatar.useAiSprite && currentAvatar.face === 'face-qoduck';
}

function renderCategoryOptions() {
  updateEquippedSummary();
  document.querySelectorAll('.mode-tab-btn').forEach((btn) => {
    const active = btn.dataset.mode === editorMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  if (editorMode === 'ai') {
    if (outfitSubTabs) outfitSubTabs.hidden = true;
    slotHintEl.hidden = true;
    partsGrid.hidden = true;
    selfiePanel.hidden = false;
    const isUserGeneratedAi = Boolean(
      hasConfiguredAvatar &&
      currentAvatar.useAiSprite &&
      currentAvatar.aiSpriteUrl &&
      !currentAvatar.aiSpriteUrl.startsWith('/assets/crowd/')
    );
    const shouldCollapseSelfie = Boolean(isUserGeneratedAi && !selfieExpandRequested);
    if (selfieUploadBody) selfieUploadBody.hidden = shouldCollapseSelfie;
    if (selfieCollapsedBar) selfieCollapsedBar.hidden = !shouldCollapseSelfie;
    return;
  }

  if (outfitSubTabs) outfitSubTabs.hidden = true;
  slotHintEl.hidden = true;

  partsGrid.hidden = false;
  selfiePanel.hidden = true;
  ensureOutfitTemplatesPreloaded();

  // 若 8 套推荐套装卡片已渲染，仅同步选中态，避免点击切换时销毁重建 <img> 导致闪烁
  if (partsGrid.dataset.rendered === 'outfits') {
    partsGrid.querySelectorAll('.part-card[data-sprite-url]').forEach((card) => {
      const isSelected = Boolean(
        hasConfiguredAvatar &&
        currentAvatar.useAiSprite &&
        currentAvatar.aiSpriteUrl === card.dataset.spriteUrl
      );
      card.classList.toggle('active', isSelected);
    });
    return;
  }

  partsGrid.innerHTML = '';
  partsGrid.dataset.rendered = 'outfits';

  // 输出 8 套完整精细化像素套装模板，整体协调匹配、一键切换
  for (const tpl of OUTFIT_TEMPLATES) {
    const isSelected = Boolean(
      hasConfiguredAvatar &&
      currentAvatar.useAiSprite &&
      currentAvatar.aiSpriteUrl === tpl.spriteUrl
    );
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `part-card${isSelected ? ' active' : ''}`;
    card.dataset.spriteUrl = tpl.spriteUrl;

    const thumb = document.createElement('img');
    thumb.className = 'part-thumb-img';
    thumb.src = tpl.spriteUrl;
    thumb.alt = tpl.name;
    thumb.loading = 'eager';

    const label = document.createElement('span');
    label.className = 'part-name';
    label.textContent = tpl.name;

    card.append(thumb, label);
    card.addEventListener('click', (ev) => {
      hasConfiguredAvatar = true;
      haptic(10);
      mobileSound.playUiTap();
      currentAvatar = normalizeAvatarConfig({
        ...currentAvatar,
        face: tpl.face,
        hair: tpl.hair,
        body: tpl.body,
        accessories: tpl.accessories,
        usePhotoFace: false,
        useAiSprite: true,
        aiSpriteUrl: tpl.spriteUrl
      });
      saveDraft();
      renderCategoryOptions();
      triggerPreviewSwapBurst();
      flashPreviewPose('jump', 480);
      drawPreviewNow();
      if (ev?.clientX && ev?.clientY) spawnFloatingFx(ev.clientX, ev.clientY - 12, ['✨']);
    });
    partsGrid.appendChild(card);
  }
}

// 按需预加载 8 套官方推荐套装静态贴图（切到套装搭配、进入遥控舞台或开屏退出后加载），避免开屏首帧抢占带宽。
let outfitTemplatesPreloaded = false;
function ensureOutfitTemplatesPreloaded() {
  if (outfitTemplatesPreloaded) return;
  outfitTemplatesPreloaded = true;
  retainAiSprites(
    'outfit-templates',
    OUTFIT_TEMPLATES.map((tpl) => ({ useAiSprite: true, aiSpriteUrl: tpl.spriteUrl }))
  );
  preloadAiSprites(OUTFIT_TEMPLATES.map((tpl) => tpl.spriteUrl));
}
window.addEventListener('qoderx:splash-enter', () => {
  setTimeout(ensureOutfitTemplatesPreloaded, 600);
}, { once: true });
onAiSpriteReady((url) => {
  const displayAvatar = activeEntry ? activeEntry.avatar : currentAvatar;
  if (displayAvatar?.useAiSprite && displayAvatar?.aiSpriteUrl === url) {
    drawPreviewNow();
  }
});

let animTick = 0;
function drawPreviewNow() {
  const ctx = previewCanvas.getContext('2d');
  ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  if (!hasConfiguredAvatar) {
    if (emptyAvatarHint) emptyAvatarHint.hidden = false;
    return;
  }
  if (emptyAvatarHint) emptyAvatarHint.hidden = true;

  let poseIdx = 0;
  let jumpOffset = 0;
  let previewTransform = null;
  const mode = activeEntry ? (previewMode === 'idle' ? 'dance' : previewMode) : previewMode;
  if (mode === 'walk') {
    const f = animTick % 4;
    poseIdx = f === 1 ? 1 : f === 3 ? 3 : 0;
    jumpOffset = f === 1 || f === 3 ? 4 : 0;
  } else if (mode === 'jump') {
    const f = animTick % 5;
    if (f < 3) {
      poseIdx = 4;
      jumpOffset = f === 1 ? 18 : 9;
      previewTransform = { scaleX: 0.94, scaleY: 1.08 };
    } else if (f === 3) {
      previewTransform = { scaleX: 1.10, scaleY: 0.91 };
    }
  } else if (mode === 'dance') {
    const step = animTick % 4;
    poseIdx = step % 2 === 0 ? 7 : 8;
    jumpOffset = step === 1 || step === 3 ? 8 : 0;
    previewTransform = {
      scaleX: step % 2 === 0 ? 1.06 : 0.96,
      scaleY: step % 2 === 0 ? 0.94 : 1.05,
      rotation: step === 0 ? -0.09 : step === 2 ? 0.09 : 0
    };
  } else if (mode === 'coding') {
    poseIdx = 9;
    previewTransform = animTick % 2 === 0 ? { scaleX: 1.02, scaleY: 0.98 } : null;
  } else {
    poseIdx = animTick % 6 === 0 ? 2 : 0;
  }

  const shadowRx = Math.max(20, 32 - jumpOffset * 0.45);
  ctx.save();
  ctx.translate(100, 224);
  ctx.scale(1, 9 / shadowRx);
  const shadowGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, shadowRx);
  shadowGrad.addColorStop(0, 'rgba(4, 10, 26, 0.34)');
  shadowGrad.addColorStop(0.55, 'rgba(4, 10, 26, 0.16)');
  shadowGrad.addColorStop(1, 'rgba(4, 10, 26, 0)');
  ctx.fillStyle = shadowGrad;
  ctx.beginPath();
  ctx.arc(0, 0, shadowRx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const displayAvatar = activeEntry ? activeEntry.avatar : currentAvatar;
  drawSpriteFrame(ctx, displayAvatar, poseIdx, 100, 224 - jumpOffset, 4.9, previewTransform);
}

function runPreviewTick() {
  const previewVisible = !document.hidden && !avatarPreviewCard?.hidden && hasConfiguredAvatar;
  if (previewVisible) {
    animTick += 1;
    drawPreviewNow();
  }
  setTimeout(runPreviewTick, previewVisible ? 160 : 600);
}
runPreviewTick();

let remoteStageEngine = null;
let remoteEventsTimer = null;
let remoteEventsCursor = 0;
let lastRemoteInteractionAt = Date.now();
function markRemoteInteraction() {
  lastRemoteInteractionAt = Date.now();
}

function updateAiReviewNotice() {
  if (!aiReviewNotice) return;
  aiReviewNotice.hidden = true;
  aiReviewNotice.textContent = '';
}

async function pollRemoteEvents() {
  if (stageRemoteSection.hidden || document.hidden || !remoteStageEngine) return;
  // 手机端仅在互动遥控页可见时轮询：活跃交互期间 2.5~3.2s 快刷，无交互超过 20s 自动降频至 5.5~7.0s 压低千人场 QPS。
  const isIdle = Date.now() - lastRemoteInteractionAt >= 20000;
  let nextDelay = isIdle
    ? 5500 + Math.floor(Math.random() * 1500)
    : 2500 + Math.floor(Math.random() * 700);
  try {
    const res = await fetch(`/api/events?after=${encodeURIComponent(String(remoteEventsCursor ?? 0))}`);
    if (res.status === 429) {
      nextDelay = computeGatewayRateLimitDelayMs(res, 0, { minDelayMs: 6000 });
    } else {
      const data = await res.json();
      if (res.ok && (data.ok !== false)) {
        if (data.venue?.eventBranding) applyRuntimeEventBranding(data.venue.eventBranding);
        if (data.venue?.serverTime || data.serverTime) {
          remoteStageEngine.syncServerClock(data.venue?.serverTime || data.serverTime);
        }
        if (data.venue?.scene) {
          remoteStageEngine.setScene(data.venue.scene);
        }
        const resetList = Array.isArray(data.reset?.participants)
          ? data.reset.participants
          : Array.isArray(data.participants || data.snapshot?.participants)
            ? (data.participants || data.snapshot.participants)
            : null;
        if (data.reset && resetList) {
          remoteStageEngine.syncParticipants(resetList, { animateNew: false });
          const mine = resetList.find((p) => p.guestId === guestId);
          if (mine) { activeEntry = mine; updateAiReviewNotice(mine); }
        } else if (Array.isArray(data.events)) {
          for (const ev of data.events) {
            const payload = ev.data ?? ev;
            if (ev.type === 'participant_entered' && payload?.entry) {
              const wingSide = !payload.entry.isRehearsal && Number.isFinite(payload.entry.seq)
                ? (payload.entry.seq % 2 === 0 ? 'left' : 'right')
                : null;
              remoteStageEngine.addParticipant(payload.entry, { playEntrance: !payload.updated, wingSide });
              if (payload.entry.guestId === guestId) {
                activeEntry = payload.entry;
                updateAiReviewNotice(payload.entry);
              }
            } else if (ev.type === 'participant_moved' && payload?.entryId) {
              remoteStageEngine.applyParticipantMove(payload);
            } else if (ev.type === 'participant_action' && payload?.entryId) {
              // 「我在这里 / 找我」只在个人自己的界面显示，不干扰其他观众的手机页面
              if (payload.type === 'locate' && payload.entryId !== activeEntry?.entryId) continue;
              // 跳过本人刚刚本地即时触发过的同一 actionId，避免重复播放
              if (payload.actionId && payload.actionId === lastLocalActionId) continue;
              remoteStageEngine.triggerAction(payload);
            } else if ((ev.type === 'participant_removed' || ev.type === 'participant_expired') && payload?.entryId) {
              remoteStageEngine.removeParticipant(payload.entryId, { immediate: Boolean(payload.removedByAdmin) });
            } else if (ev.type === 'party_wave') {
              remoteStageEngine.triggerStadiumWave();
            } else if (ev.type === 'meteor_easter') {
              remoteStageEngine.triggerMeteorEasterEgg();
            } else if (ev.type === 'venue_updated' && payload) {
              if (payload.eventBranding) applyRuntimeEventBranding(payload.eventBranding);
              if (payload.serverTime) remoteStageEngine.syncServerClock(payload.serverTime);
              if (payload.scene) remoteStageEngine.setScene(payload.scene);
            } else if (ev.type === 'rehearsal_synced' && Array.isArray(payload?.participants)) {
              if (payload.venue?.serverTime) remoteStageEngine.syncServerClock(payload.venue.serverTime);
              if (payload.venue?.scene) remoteStageEngine.setScene(payload.venue.scene);
              remoteStageEngine.syncParticipants(payload.participants, { animateNew: false });
            }
          }
        }
        if (typeof data.cursor === 'number' || (typeof data.cursor === 'string' && data.cursor)) {
          remoteEventsCursor = data.cursor;
        }
      }
    }
  } catch { /* ignore */ }
  if (!stageRemoteSection.hidden && !document.hidden) {
    remoteEventsTimer = setTimeout(pollRemoteEvents, nextDelay);
  }
}

async function startRemoteStagePreview() {
  if (!remoteVenueCanvas) return;
  markRemoteInteraction();
  ensureOutfitTemplatesPreloaded();
  if (!remoteStageEngine) {
    remoteStageEngine = new VenueStageEngine(remoteVenueCanvas, {
      onDestination: ({ x, y }) => moveAvatarOnStage(x, y)
    });
    remoteStageEngine.setMyGuestId(guestId);
    ensureOfficialKvImage('indoor');
    ensureOfficialKvImage('outdoor');
  }
  remoteStageEngine.setMyGuestId(guestId);
  remoteStageEngine.paused = false;
  remoteStageEngine.start();
  requestAnimationFrame(() => remoteStageEngine?.resize());
  try {
    const res = await fetch(`/api/state?guestId=${encodeURIComponent(guestId)}`);
    const data = await res.json();
    if (data.venue?.eventBranding) applyRuntimeEventBranding(data.venue.eventBranding);
    if (data.serverTime || data.venue?.serverTime) {
      remoteStageEngine.syncServerClock(data.serverTime || data.venue?.serverTime);
    }
    if (data.venue?.scene) remoteStageEngine.setScene(data.venue.scene);
    if (Array.isArray(data.participants)) {
      remoteStageEngine.syncParticipants(data.participants, { animateNew: false });
    }
    if (typeof data.cursor === 'number' || (typeof data.cursor === 'string' && data.cursor)) {
      remoteEventsCursor = data.cursor;
    }
    if (data.guest?.activeEntry) {
      activeEntry = data.guest.activeEntry;
      updateAiReviewNotice(activeEntry);
    }
  } catch { /* ignore */ }
  clearTimeout(remoteEventsTimer);
  remoteEventsTimer = setTimeout(pollRemoteEvents, 3600 + Math.floor(Math.random() * 1400));
}

function stopRemoteStagePreview() {
  clearTimeout(remoteEventsTimer);
  remoteEventsTimer = null;
  if (remoteStageEngine) remoteStageEngine.paused = true;
}

let aiReviewPollTimer = null;
function stopAiReviewPolling() {
  clearTimeout(aiReviewPollTimer);
  aiReviewPollTimer = null;
}

async function pollAiReviewState() {
  if (!aiReviewWaitSection || aiReviewWaitSection.hidden) return;
  let nextDelay = 3500 + Math.floor(Math.random() * 1500);
  try {
    const res = await fetch(`/api/state?guestId=${encodeURIComponent(guestId)}&lite=1`);
    if (res.status === 429) {
      nextDelay = 7000 + Math.floor(Math.random() * 3000);
    } else {
      const data = await res.json();
      if (res.ok && data.guest) {
        const pending = data.guest.pendingAiReview;
        if (pending?.status === 'rejected') {
          stopAiReviewPolling();
          switchViewMode('editor');
          showError('⚠️ 你的 AI 形象未通过人工审核，请更换真实健康的人物照片或改用套装搭配');
          return;
        }
        if (pending?.status === 'pending') {
          // 仍在待审队列中：即使此前已有旧形象在场，也必须等待本次新形象审核通过后再进入操控页
          aiReviewPollTimer = setTimeout(pollAiReviewState, nextDelay);
          return;
        }
        if (data.guest.activeEntry) {
          stopAiReviewPolling();
          enterRemoteControlMode(data.guest.activeEntry);
          return;
        }
        if (data.guest.queue) {
          stopAiReviewPolling();
          enterQueueView(data.guest.queue);
          return;
        }
      }
    }
  } catch { /* ignore */ }
  if (!aiReviewWaitSection.hidden) {
    aiReviewPollTimer = setTimeout(pollAiReviewState, nextDelay);
  }
}

function enterAiReviewWaitView(review) {
  stopQueuePolling();
  if (aiReviewNicknameLabel) aiReviewNicknameLabel.textContent = review?.nickname || currentNickname;
  if (aiReviewPreviewImg) aiReviewPreviewImg.src = review?.avatar?.aiSpriteUrl || currentAvatar.aiSpriteUrl || '';
  switchViewMode('ai-review');
  stopAiReviewPolling();
  aiReviewPollTimer = setTimeout(pollAiReviewState, 2200);
}

function switchViewMode(view) {
  const appShell = document.querySelector('.mobile-app');
  if (appShell) appShell.dataset.view = view;
  if (avatarPreviewCard) avatarPreviewCard.hidden = view === 'remote' || view === 'ai-review';
  editorSection.hidden = view !== 'editor';
  stageRemoteSection.hidden = view !== 'remote';
  if (queueSection) queueSection.hidden = view !== 'queue';
  if (aiReviewWaitSection) aiReviewWaitSection.hidden = view !== 'ai-review';
  completedSection.hidden = view !== 'completed';
  if (view === 'remote') {
    const actionsBox = document.getElementById('actionsCollapse');
    if (actionsBox && window.innerWidth >= 860) actionsBox.open = true;
    void startRemoteStagePreview();
  } else {
    stopRemoteStagePreview();
  }
  if (view !== 'ai-review') {
    stopAiReviewPolling();
  }
}

function formatWaitDuration(ms) {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  if (totalSec < 60) return `约 ${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `约 ${mins} 分 ${secs} 秒` : `约 ${mins} 分钟`;
}

function renderQueueUI() {
  if (!activeQueueState || !queueSection) return;
  const remainMs = Math.max(0, activeQueueState.estimatedReadyAt - Date.now());
  if (queueNicknameLabel) queueNicknameLabel.textContent = activeQueueState.nickname || currentNickname;
  if (queuePositionText) queuePositionText.textContent = `第 ${activeQueueState.position} 位`;
  if (queueTotalText) queueTotalText.textContent = `当前共 ${activeQueueState.totalQueued} 人排队`;
  if (queueEtaText) queueEtaText.textContent = remainMs <= 1000 ? '即将登台...' : formatWaitDuration(remainMs);
  if (queueProgressBar) {
    const denom = Math.max(5000, queueInitialWaitMs || activeQueueState.leaseMs || 60000);
    const pct = Math.max(8, Math.min(98, ((denom - remainMs) / denom) * 100));
    queueProgressBar.style.width = `${pct.toFixed(1)}%`;
  }
}

function stopQueuePolling() {
  clearTimeout(queuePollTimer);
  queuePollTimer = null;
}

function computeQueuePollDelay(waitMs, rateLimited = false) {
  if (rateLimited) return 6500 + Math.floor(Math.random() * 3500);
  const ms = Math.max(0, Number(waitMs) || 0);
  if (ms <= 8000) return Math.max(1200, Math.min(2400, ms + 350)) + Math.floor(Math.random() * 500);
  if (ms <= 25000) return 3800 + Math.floor(Math.random() * 1400);
  if (ms <= 60000) return 6000 + Math.floor(Math.random() * 2000);
  return 8500 + Math.floor(Math.random() * 3000);
}

function enterQueueView(queue) {
  editingWhileQueued = false;
  activeQueueState = {
    ...queue,
    estimatedReadyAt: Date.now() + Math.max(0, Number(queue.estimatedWaitMs) || 0)
  };
  if (!queueInitialWaitMs || activeQueueState.estimatedWaitMs > queueInitialWaitMs) {
    queueInitialWaitMs = Math.max(5000, activeQueueState.estimatedWaitMs || 60000);
  }
  if (queue.nickname) syncExclusiveNicknameUI(queue.nickname);
  renderQueueUI();
  switchViewMode('queue');
  scheduleQueuePoll(computeQueuePollDelay(activeQueueState.estimatedWaitMs));
}

function scheduleQueuePoll(delayMs = 4500) {
  clearTimeout(queuePollTimer);
  if (!activeQueueState || editingWhileQueued) return;
  queuePollTimer = setTimeout(pollQueueOnce, delayMs);
}

async function pollQueueOnce() {
  if (!activeQueueState || editingWhileQueued) return;
  if (document.hidden || queuePollBusy) {
    scheduleQueuePoll(5000 + Math.floor(Math.random() * 2000));
    return;
  }
  queuePollBusy = true;
  let rateLimited = false;
  try {
    const res = await fetch('/api/queue/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId })
    });
    if (res.status === 429) {
      rateLimited = true;
    } else {
      const data = await res.json();
      if (res.ok && data.ok) {
        if (data.entry && !data.queued) {
          stopQueuePolling();
          activeQueueState = null;
          queueInitialWaitMs = 0;
          syncExclusiveNicknameUI(data.entry.nickname);
          saveDraft(false);
          enterRemoteControlMode(data.entry);
          return;
        }
        if (data.queued && data.queue) {
          activeQueueState = {
            ...data.queue,
            estimatedReadyAt: Date.now() + Math.max(0, Number(data.queue.estimatedWaitMs) || 0)
          };
          renderQueueUI();
          scheduleQueuePoll(computeQueuePollDelay(activeQueueState.estimatedWaitMs));
          return;
        }
        // 已不在队列且未在场（如被取消或超时）
        stopQueuePolling();
        activeQueueState = null;
        queueInitialWaitMs = 0;
        confirmEnterBtn.textContent = '确认形象并进入会场';
        switchViewMode('editor');
        return;
      }
    }
  } catch {
    // 弱网下保留本地倒计时并在下一周期重试
  } finally {
    queuePollBusy = false;
  }
  if (activeQueueState && !editingWhileQueued) {
    const remainMs = Math.max(0, (activeQueueState.estimatedReadyAt || 0) - Date.now());
    scheduleQueuePoll(computeQueuePollDelay(remainMs, rateLimited));
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (activeQueueState && !editingWhileQueued) {
      scheduleQueuePoll(250 + Math.floor(Math.random() * 500));
    }
    if (!stageRemoteSection.hidden && remoteStageEngine) {
      clearTimeout(remoteEventsTimer);
      remoteEventsTimer = setTimeout(pollRemoteEvents, 300 + Math.floor(Math.random() * 600));
    }
  }
});

async function refreshVenueSession() {
  const sessionRes = await fetch('/api/session');
  if (!sessionRes.ok) return false;
  const session = await sessionRes.json();
  if (session?.guestId) {
    guestId = session.guestId;
    safeStorageSet('sessionStorage', STORAGE_GUEST_KEY, guestId);
    safeStorageSet('localStorage', STORAGE_GUEST_KEY, guestId);
  }
  if (session?.nickname && !nicknameRerolled) {
    syncExclusiveNicknameUI(session.nickname);
  }
  return true;
}

function setQcaCardState(mode, text) {
  if (!qcaJobCard) return;
  qcaJobCard.hidden = false;
  qcaJobCard.classList.toggle('is-warning', mode === 'warning');
  qcaJobCard.classList.toggle('is-success', mode === 'success');
  if (qcaJobStatusText && text) qcaJobStatusText.textContent = text;
  const isRunning = mode === 'running';
  if (qcaProgressTrack) qcaProgressTrack.hidden = !isRunning;
  if (qcaLoadingBar) qcaLoadingBar.hidden = !isRunning;
  if (qcaFallbackActions) qcaFallbackActions.hidden = mode !== 'warning';
}

function switchToRecommendedOutfit() {
  stopAiReviewPolling();
  const tpl = OUTFIT_TEMPLATES[0];
  editorMode = 'outfit';
  hasConfiguredAvatar = true;
  if (tpl) {
    currentAvatar = normalizeAvatarConfig({
      ...currentAvatar,
      face: tpl.face,
      hair: tpl.hair,
      body: tpl.body,
      accessories: tpl.accessories,
      usePhotoFace: false,
      useAiSprite: true,
      aiSpriteUrl: tpl.spriteUrl
    });
  }
  showError('');
  saveDraft();
  renderCategoryOptions();
  drawPreviewNow();
  switchViewMode('editor');
}

const cutoutFallbackTriedIds = new Set();

function applyReadyAiAvatar(job, prefix = '生成完成') {
  const sec = Math.max(1, Math.floor((job.elapsedMs || 0) / 1000));
  hasConfiguredAvatar = true;
  selfieExpandRequested = false;
  currentAvatar = { ...currentAvatar, useAiSprite: true, aiSpriteUrl: job.spriteUrl, usePhotoFace: false };
  if (selfieUploadBody) selfieUploadBody.hidden = true;
  if (selfieCollapsedBar) selfieCollapsedBar.hidden = false;
  saveDraft(); renderCategoryOptions(); drawPreviewNow();
  setQcaCardState('success', `✅ ${prefix}（${sec}s），已应用到上方 Avatar 预览`);
  qcaGenerateBtn.textContent = '✨ 重新生成你的 Avatar';
  activeImageJob = null; imageRequestId = null;
  safeStorageRemove('sessionStorage', 'qcaActiveJob');
  safeStorageRemove('localStorage', 'qcaHasStartedJob');
  qcaGenerateBtn.disabled = !pendingPhotoDataUrl;
  qcaCancelBtn.hidden = true;
  mobileSound.playEasterEgg('super');
}

// Plan C 方案 2A：仅在管理员显式开启开关且上游 ImageGen 实际触发限流时才按需执行。
async function runCutoutFallbackForJob(jobId, requestId = null) {
  if (!pendingPhotoDataUrl) return false;
  const dedupKey = jobId || requestId || '';
  if (dedupKey && cutoutFallbackTriedIds.has(dedupKey)) return false;
  if (dedupKey) cutoutFallbackTriedIds.add(dedupKey);
  const startedAt = Date.now();
  try {
    qcaGenerateBtn.disabled = true;
    qcaGenerateBtn.textContent = '✂️ 极速抠图定制中…';
    setQcaCardState('running', '⚡ AI 画师通道火爆，已为你自动切换极速抠图定制…');
    const { generateCutoutFallbackAvatar } = await import('./cutoutAvatar.mjs');
    const { blob } = await generateCutoutFallbackAvatar(pendingPhotoDataUrl, (msg) => {
      setQcaCardState('running', msg);
    });
    setQcaCardState('running', '☁️ 正在保存你的专属小人…');
    const form = new FormData();
    form.append('image', blob, 'cutout-avatar.png');
    if (!jobId) {
      form.append('requestId', requestId || safeRandomId());
      form.append('consent', 'true');
      if (currentNickname) form.append('nickname', currentNickname);
    }
    const endpoint = jobId
      ? `/api/ai-avatar/jobs/${encodeURIComponent(jobId)}/cutout-fallback`
      : '/api/ai-avatar/cutout-fallback';
    let res = await fetch(endpoint, { method: 'POST', body: form, signal: timeoutSignal(25000) });
    let data = await res.json().catch(() => ({}));
    if (res.status === 401 && data?.code === 'session_required' && (await refreshVenueSession())) {
      res = await fetch(endpoint, { method: 'POST', body: form, signal: timeoutSignal(25000) });
      data = await res.json().catch(() => ({}));
    }
    if (!res.ok || !data?.ok || data.job?.status !== 'ready' || !data.job?.spriteUrl) {
      return false;
    }
    const elapsedMs = Math.max(1000, data.job.elapsedMs || (Date.now() - startedAt));
    applyReadyAiAvatar({ ...data.job, elapsedMs }, '极速抠图定制完成');
    return true;
  } catch {
    return false;
  }
}

async function startQcaImageGenJob(photoFile) {
  showError('');
  qcaGenerateBtn.disabled = true;
  qcaGenerateBtn.textContent = '⏳ 正在生成你的 Avatar...';
  qcaCancelBtn.hidden = true;
  setQcaCardState('running', '正在压缩并安全上传照片...');

  try {
    if (!imageRequestId) imageRequestId = safeRandomId();
    const reqId = imageRequestId;
    const uploadBlob = await preparePhotoUploadBlob(photoFile);
    const buildForm = () => {
      const form = new FormData();
      form.append('guestId', guestId);
      form.append('requestId', reqId);
      form.append('consent', 'true');
      form.append('styleMode', 'human-pixel');
      if (currentNickname) form.append('nickname', currentNickname);
      form.append('photo', uploadBlob, 'reference.jpg');
      return form;
    };
    let res;
    let data = {};
    let checkedSubmitFallback = false;
    let gateway429Attempt = 0;
    // 服务端在并发满时自动排队并返回排位；仅当排队区已满或网关瞬时限流时，客户端按配额窗口退避重试，不直接报错。
    for (let attempt = 0; attempt < 30; attempt++) {
      res = await fetch('/api/ai-avatar/jobs', { method: 'POST', body: buildForm() });
      data = await res.json().catch(() => ({}));
      if (res.status === 401 && data?.code === 'session_required' && (await refreshVenueSession())) {
        res = await fetch('/api/ai-avatar/jobs', { method: 'POST', body: buildForm() });
        data = await res.json().catch(() => ({}));
      }
      if (res.status === 429 && data?.code === 'image_busy') {
        // 前端无进行中任务却被后端提示已有进行中任务（例如切图/弱网超时/重进页面残留旧任务）：自动查回旧任务，取消并无缝继续生成当前照片。
        setQcaCardState('running', '正在清理上一个未完成任务并为你重新生成…');
        let clearedOld = false;
        try {
          const actRes = await fetch('/api/ai-avatar/active', { signal: timeoutSignal(8000) });
          const actData = await actRes.json().catch(() => ({}));
          const oldJob = actData?.job || null;
          if (!oldJob) {
            clearedOld = true;
          } else if (oldJob.status === 'ready' && oldJob.spriteUrl) {
            applyReadyAiAvatar(oldJob, oldJob.cutoutFallback ? '极速抠图定制完成' : '生成完成');
            return;
          } else {
            const cRes = await fetch(`/api/ai-avatar/jobs/${encodeURIComponent(oldJob.jobId)}/cancel`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: timeoutSignal(12000)
            });
            const cData = await cRes.json().catch(() => ({}));
            if (cRes.ok && cData?.job?.status === 'failed') {
              clearedOld = true;
            } else {
              activeImageJob = oldJob.jobId;
              safeStorageSet('sessionStorage', 'qcaActiveJob', activeImageJob);
              pollQcaJob(activeImageJob, cData?.job || oldJob);
              return;
            }
          }
        } catch { /* ignore */ }
        if (clearedOld) {
          res = await fetch('/api/ai-avatar/jobs', { method: 'POST', body: buildForm() });
          data = await res.json().catch(() => ({}));
        }
      }
      const isGateway429 = isGatewayRateLimit429(res, data);
      const isQueueFull = res.status === 429 && data?.code === 'image_queue_full';
      const retryable = isGateway429 || isQueueFull;
      // 网关 429 时不发额外的 /ai-avatar/status 探测，直接遵守网关配额冷却；仅业务排队满时检查抠图兜底
      if (isQueueFull && !checkedSubmitFallback) {
        checkedSubmitFallback = true;
        try {
          const stRes = await fetch('/api/ai-avatar/status', { signal: timeoutSignal(6000) });
          const st = await stRes.json().catch(() => ({}));
          if (stRes.ok && st?.cutoutFallbackEnabled && (await runCutoutFallbackForJob(null, reqId))) {
            return;
          }
        } catch { /* 继续常规排队重试 */ }
      }
      if (retryable && attempt < 29) {
        const waitMs = isGateway429
          ? computeGatewayRateLimitDelayMs(res, gateway429Attempt++)
          : Math.min(12000, 3000 + attempt * 1000) + Math.floor(Math.random() * 1500);
        for (let left = Math.ceil(waitMs / 1000); left > 0; left--) {
          setQcaCardState('running', isQueueFull
            ? `🎟️ 排队区暂时满员，${left} 秒后自动为你再次加入排队（第 ${attempt + 1} 次）…`
            : `🎟️ 现场生图人数较多，${left} 秒后自动为你加入排队…`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        continue;
      }
      break;
    }
    if (!res.ok || !data.ok) {
      imageRequestId = null;
      qcaGenerateBtn.disabled = false;
      qcaGenerateBtn.textContent = res.status === 429 ? '🔁 重新排队生成' : '✨ 重新生成你的 Avatar';
      const friendlyMsg = res.status === 429
        ? (data.error || '现场同时生图人数较多，请稍候几秒再试，或点下方「改用套装搭配」秒速登场。')
        : (data.error || '当前生图通道繁忙，请稍后重试，或点下方「改用套装搭配」。');
      setQcaCardState('warning', friendlyMsg);
      return;
    }
    activeImageJob = data.job.jobId;
    safeStorageSet('sessionStorage', 'qcaActiveJob', activeImageJob);
    safeStorageSet('localStorage', 'qcaHasStartedJob', '1');
    pollQcaJob(activeImageJob, data.job);
  } catch (err) {
    const isDecodeError = err instanceof Error && (err.code === 'photo_unusable' || /图片|格式/.test(err.message));
    if (isDecodeError) imageRequestId = null;
    qcaGenerateBtn.disabled = isDecodeError;
    qcaGenerateBtn.textContent = isDecodeError ? '📷 请点击上方重选照片' : '✨ 重新生成你的 Avatar';
    setQcaCardState(
      'warning',
      isDecodeError ? err.message : '网络短暂波动，再次点击即可恢复查询当前任务（不会重复扣减名额）。'
    );
  }
}

// 排队文案：告诉用户排第几、当前多少人在生成、大约等多久，而不是报错。
function formatQueueText(queue) {
  if (!queue) return '🎟️ 正在为你排队等待 AI 画师…';
  const waitSec = Math.max(3, Math.round((Number(queue.estimatedWaitMs) || 0) / 1000));
  const waitText = waitSec >= 90 ? `约 ${Math.round(waitSec / 60)} 分钟` : `约 ${waitSec} 秒`;
  const head = queue.ahead > 0 ? `🎟️ 排队中 · 前面还有 ${queue.ahead} 人` : '🎟️ 马上轮到你啦';
  const retryNote = queue.requeued > 0 ? ' · AI 画师太火爆，已自动为你保留排位重排' : '';
  return `${head} · 当前 ${queue.activeCount}/${queue.maxConcurrent} 位正在生成 · 预计${waitText}${retryNote}（保持页面打开即可，无需重复点击）`;
}

function pollQcaJob(jobId, initialJob = null) {
  clearTimeout(activeJobPollTimer);
  activeImageJob = jobId;
  setQcaCardState('running', initialJob?.status === 'queued' ? formatQueueText(initialJob.queue) : '正在连接云端生图通道...');
  qcaCancelBtn.hidden = false;
  qcaGenerateBtn.disabled = true;
  qcaGenerateBtn.textContent = initialJob?.status === 'queued' ? '🎟️ 排队中…' : '⏳ 正在生成你的 Avatar...';
  let unknownPolls = 0;
  let consecutive429 = 0;
  const tick = async () => {
    if (jobId !== activeImageJob) return;
    if (document.hidden || imagePollBusy) { activeJobPollTimer = setTimeout(tick, 4000); return; }
    imagePollBusy = true;
    let terminal = false;
    let pollDelay = 3800 + Math.floor(Math.random() * 1000);
    try {
      const res = await fetch(`/api/ai-avatar/jobs/${encodeURIComponent(jobId)}/advance`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: timeoutSignal(25000)
      });
      if (res.status === 429) {
        pollDelay = computeGatewayRateLimitDelayMs(res, consecutive429++);
        setQcaCardState('running', `⏳ 现场互动人数较多，${Math.ceil(pollDelay / 1000)} 秒后自动同步生成进度…`);
        return;
      }
      consecutive429 = 0;
      const data = await res.json().catch(() => ({}));
      if (activeImageJob !== jobId) return;
      if (!res.ok || !data.job) {
        setQcaCardState('running', data.error || '⏳ 现场同时生图人数较多，服务端处理稍慢，正在继续同步结果…');
        return;
      }
      const job = data.job, sec = Math.floor((job.elapsedMs || 0) / 1000);
      // 管理员开启 Plan C 抠图兜底且本轮已触发 ImageGen 限流：自动切到手机端极速抠人头贴纸小人（方案 2A）
      if (job.cutoutFallbackAvailable && pendingPhotoDataUrl && !cutoutFallbackTriedIds.has(jobId)) {
        const ok = await runCutoutFallbackForJob(jobId);
        if (ok) { terminal = true; return; }
      }
      // 采用服务端按阶段与排位动态下发的轮询节奏：队首与过渡阶段快查，后排排队自动放缓至最多 15s，压低千人高峰 QPS
      if (Number(job.pollAfterMs) > 0) pollDelay = Math.min(15000, Math.max(700, Number(job.pollAfterMs))) + Math.floor(Math.random() * 500);
      if (job.status === 'queued') {
        unknownPolls = 0;
        qcaGenerateBtn.textContent = '🎟️ 排队中…';
        setQcaCardState('running', formatQueueText(job.queue));
      } else if (job.status === 'ready' && job.spriteUrl) {
        terminal = true;
        applyReadyAiAvatar(job, job.cutoutFallback ? '极速抠图定制完成' : '生成完成');
      } else if (job.status === 'failed') {
        terminal = true;
        const needNewPhoto = Boolean(job.rejectedByModeration);
        setQcaCardState('warning', job.error || '当前生图通道较繁忙，请稍后重试或改用「套装搭配」。');
        if (needNewPhoto) {
          // 照片因非真人或合规拦截时禁用原图重发，引导一键换照或切套装，避免原地重复等待 15s
          pendingPhotoDataUrl = '';
          qcaGenerateBtn.disabled = true;
          qcaGenerateBtn.textContent = '📷 请先更换真人照片';
        } else {
          qcaGenerateBtn.disabled = !pendingPhotoDataUrl;
          qcaGenerateBtn.textContent = pendingPhotoDataUrl ? '🔁 重新排队生成（无需重选照片）' : '✨ 重新生成你的 Avatar';
        }
      } else if (job.status === 'unknown') {
        unknownPolls += 1;
        // 服务端会持续自动对账恢复，客户端不中断轮询、不弹错误；等待较久时补一句可选的退路提示。
        const text = (job.phaseText || 'AI 画师通道较繁忙，正在同步生图进度…').replace(/…$/, '');
        setQcaCardState('running', unknownPolls <= 8
          ? `${text}（${sec}s）…`
          : `${text}（${sec}s）… 仍在自动恢复中，你可以继续等待，或点「取消生成」后先选「套装搭配」`);
      } else {
        unknownPolls = 0;
        qcaGenerateBtn.textContent = job.autoRetries > 0 ? '🔄 正在自动重试生成...' : '⏳ 正在生成你的 Avatar...';
        const retryPrefix = job.autoRetries > 0 ? '生图较慢已自动重试 · ' : '';
        setQcaCardState('running', `${retryPrefix}${job.phaseText}（${sec}s）`);
      }
      if (terminal && job.status !== 'unknown') {
        activeImageJob = null; imageRequestId = null;
        safeStorageRemove('sessionStorage', 'qcaActiveJob');
        if (job.status !== 'failed' || !job.rejectedByModeration) {
          qcaGenerateBtn.disabled = !pendingPhotoDataUrl;
        }
        qcaCancelBtn.hidden = true;
      }
    } catch (err) {
      if (activeImageJob === jobId) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setQcaCardState('running', '📡 手机网络暂时断开，恢复连接后会自动续查进度…');
        } else if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          setQcaCardState('running', '⏳ 现场同时生图人数较多，服务端处理稍慢，正在继续同步结果…');
        } else {
          setQcaCardState('running', '🔄 与会场服务连接短暂中断，正在自动重连…');
        }
      }
    } finally {
      imagePollBusy = false;
      if (!terminal && activeImageJob === jobId) activeJobPollTimer = setTimeout(tick, pollDelay);
    }
  };
  if (initialJob?.cutoutFallbackAvailable && pendingPhotoDataUrl && !cutoutFallbackTriedIds.has(jobId)) {
    void runCutoutFallbackForJob(jobId).then((ok) => {
      if (!ok && activeImageJob === jobId) void tick();
    });
    return;
  }
  void tick();
}

qcaCancelBtn.addEventListener('click', async () => {
  if (!activeImageJob) return;
  const id = activeImageJob;
  clearTimeout(activeJobPollTimer);
  qcaCancelBtn.disabled = true;
  try {
    const response = await fetch(`/api/ai-avatar/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error();
    if (data.job?.status === 'failed') {
      activeImageJob = null; imageRequestId = null; safeStorageRemove('sessionStorage', 'qcaActiveJob');
      qcaGenerateBtn.disabled = !pendingPhotoDataUrl; qcaGenerateBtn.textContent = '✨ 生成你的专属 Avatar';
      qcaCancelBtn.hidden = true;
      setQcaCardState('warning', '已取消本次生成，你可以重新上传照片或改选「套装搭配」。');
    } else {
      setQcaCardState('running', '正在确认取消结果，请稍候…');
    }
  } catch { setQcaCardState('warning', '暂时无法确认取消结果，请稍后再试。'); }
  finally { qcaCancelBtn.disabled = false; }
}
);

if (qcaReselectPhotoBtn) {
  qcaReselectPhotoBtn.addEventListener('click', () => {
    mobileSound.playUiTap();
    document.getElementById('qcaPhotoInput')?.click();
  });
}
if (qcaSwitchOutfitBtn) {
  qcaSwitchOutfitBtn.addEventListener('click', () => {
    mobileSound.playUiTap();
    switchToRecommendedOutfit();
  });
}

async function restoreImageJob() {
  // 首次扫码的新访客本地无生图记录，无需首屏额外请求 /ai-avatar/active，大幅削减千人同时扫码的冷启动 QPS
  if (!safeStorageGet('sessionStorage', 'qcaActiveJob') && !safeStorageGet('localStorage', 'qcaHasStartedJob')) return;
  try {
    const response = await fetch('/api/ai-avatar/active');
    const data = await response.json();
    if (response.ok && data.job?.jobId) pollQcaJob(data.job.jobId, data.job);
    else if (response.ok && !data.job) safeStorageRemove('localStorage', 'qcaHasStartedJob');
  } catch { /* 重新打开页面时再查询，不自动重发生成指令。 */ }
}

async function submitEnter() {
  showError('');
  saveDraft();
  confirmEnterBtn.disabled = true;

  try {
    const { response: res, data } = await requestEntry({
      guestId, nickname: currentNickname, avatar: currentAvatar, requestId: `req_${guestId}_${Date.now()}`
    });
    if (!res.ok || !data.ok) {
      showError(data.error || '入场失败，请稍后重试');
      return;
    }
    if (data.pendingReview) {
      mobileSound.playBubblePop(1.02);
      enterAiReviewWaitView(data.reviewRequest);
      return;
    }
    if (data.queued && data.queue) {
      mobileSound.playBubblePop(1.06);
      enterQueueView(data.queue);
      return;
    }
    stopQueuePolling();
    activeQueueState = null;
    queueInitialWaitMs = 0;
    if (data.entry?.nickname) {
      syncExclusiveNicknameUI(data.entry.nickname);
      saveDraft(false);
    }
    if (data.entry) {
      enterRemoteControlMode(data.entry);
    }
  } catch {
    showError('网络连接异常，请检查网络后稍后重试');
  } finally {
    confirmEnterBtn.disabled = false;
  }
}

let previewTempPoseTimer = null;
function flashPreviewPose(pose, durationMs = 1800) {
  if (!pose) return;
  previewMode = pose;
  drawPreviewNow();
  if (previewTempPoseTimer) clearTimeout(previewTempPoseTimer);
  previewTempPoseTimer = setTimeout(() => {
    previewMode = 'idle';
    drawPreviewNow();
  }, durationMs);
}

function enterRemoteControlMode(entry) {
  activeEntry = entry;
  updateAiReviewNotice(entry);
  updateCountdownUI();
  switchViewMode('remote');
}

let remoteMovePending = false;
async function moveAvatarOnStage(targetX, targetY) {
  if (remoteMovePending) return;
  markRemoteInteraction();
  const clamped = remoteStageEngine?.clampFloorPoint
    ? remoteStageEngine.clampFloorPoint(targetX, targetY)
    : {
        x: Math.max(0.08, Math.min(0.92, Number(targetX) || 0.5)),
        y: Math.max(0.38, Math.min(0.90, Number(targetY) || 0.68))
      };
  const nx = clamped.x;
  const ny = clamped.y;
  remoteMovePending = true;
  mobileSound.playUiTap();
  if (remoteStageEngine) {
    const floorVy = remoteStageEngine.projectFloorY(ny);
    remoteStageEngine.fx.addRipple(nx, floorVy, '#38bdf8', 52);
    remoteStageEngine.fx.addTargetBeacon(nx, floorVy, '#2ee68a');
    const actor =
      (activeEntry?.entryId && remoteStageEngine.actors?.get(activeEntry.entryId)) ||
      Array.from(remoteStageEngine.actors?.values() || []).find((a) => a.guestId === guestId);
    if (actor) {
      actor.destinationPinned = true;
      actor.phase = 'roam';
      actor.airborneJump = false;
      actor.groundY = null;
      actor.entryPlan = null;
      actor.homeX = nx;
      actor.homeY = ny;
      actor.targetX = nx;
      actor.targetY = ny;
      actor.manualTimer = 8.0;
      actor.manualMoving = true;
      actor.highlightTimer = Math.max(actor.highlightTimer || 0, 3.6);
      actor.codingTime = 0;
      actor.danceTime = 0;
    }
  }
  updateRadarUI(nx, ny);
  flashPreviewPose('walk', 1800);
  try {
    const res = await fetch('/api/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: nx, y: ny })
    });
    const data = await res.json();
    if (res.ok && data.move) {
      if (activeEntry) {
        activeEntry.x = data.move.x;
        activeEntry.y = data.move.y;
      }
      if (remoteStageEngine) {
        remoteStageEngine.applyParticipantMove(data.move);
      }
      updateRadarUI(data.move.x, data.move.y);
    } else if (res.status === 404 || data.code === 'not_on_stage') {
      activeEntry = null;
      showCompletedState();
    }
  } catch {
    // 忽略瞬时网络抖动
  } finally {
    remoteMovePending = false;
  }
}

let lastLocalActionId = '';
async function sendStageAction(type, text = '') {
  markRemoteInteraction();
  if (activeEntry?.entryId && remoteStageEngine) {
    remoteStageEngine.triggerAction({ entryId: activeEntry.entryId, type, text });
  }
  if (type === 'easter') {
    mobileSound.playEasterEgg(currentAvatar.face === 'face-qoduck' ? 'qoduck' : 'super');
    flashPreviewPose('jump', 2000);
  } else if (type === 'locate') {
    mobileSound.playLocateRadar();
    flashPreviewPose('jump', 1500);
  } else if (type === 'firework') {
    mobileSound.playFirework();
    flashPreviewPose('dance', 2000);
  } else if (type === 'backflip' || type === 'jump') {
    mobileSound.playJump(type === 'backflip');
    flashPreviewPose('jump', 1800);
  } else if (type === 'dance' || type === 'rally') {
    mobileSound.playBubblePop();
    flashPreviewPose('dance', 2200);
  } else if (type === 'coding') {
    mobileSound.playBubblePop();
    flashPreviewPose('coding', 2400);
  } else {
    mobileSound.playBubblePop();
  }

  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId, type, text })
    });
    if (res.status === 409) {
      activeEntry = null;
      showCompletedState();
      return;
    }
    const data = await res.json();
    if (data.action?.actionId) {
      lastLocalActionId = data.action.actionId;
    }
    if (data.action && typeof data.action.x === 'number') {
      updateRadarUI(data.action.x, data.action.y);
    }
  } catch {
    // 忽略瞬时抖动
  }
}

function showCompletedState() {
  completedMeta.textContent = `你的像素分身「${currentNickname}」当前不在台上（累计登场 ${entryHistoryCount} 次），随时可原形象再次登台或更换新造型！`;
  switchViewMode('completed');
}

function updateCountdownUI() {
  if (activeQueueState && !editingWhileQueued) {
    renderQueueUI();
  }
  if (!activeEntry) return;
  if (!activeEntry.expiresAt) {
    countdownText.textContent = '常驻在场 · 自由操控';
    if (countdownTrack) countdownTrack.hidden = true;
    return;
  }
  if (countdownTrack) countdownTrack.hidden = false;
  const remainMs = Math.max(0, activeEntry.expiresAt - Date.now());
  countdownText.textContent = `剩余 ${Math.ceil(remainMs / 1000)} 秒`;
  countdownBar.style.width = `${Math.max(0, Math.min(100, (remainMs / 60000) * 100))}%`;
  if (remainMs <= 0) {
    activeEntry = null;
    showCompletedState();
  }
}
setInterval(updateCountdownUI, 300);

let currentCheerIdx = Math.floor(Math.random() * QUICK_CHEERS.length);
const currentCheerTextEl = document.getElementById('currentCheerText');
const rerollCheerBtn = document.getElementById('rerollCheerBtn');
const sendCheerBtn = document.getElementById('sendCheerBtn');
function renderCurrentCheerText() {
  if (currentCheerTextEl) currentCheerTextEl.textContent = QUICK_CHEERS[currentCheerIdx] || QUICK_CHEERS[0];
}
renderCurrentCheerText();
if (rerollCheerBtn) {
  rerollCheerBtn.addEventListener('click', () => {
    haptic(10);
    mobileSound.playUiTap();
    currentCheerIdx = (currentCheerIdx + 1 + Math.floor(Math.random() * Math.max(1, QUICK_CHEERS.length - 1))) % QUICK_CHEERS.length;
    const finalText = QUICK_CHEERS[currentCheerIdx] || QUICK_CHEERS[0];
    const samples = [0, 1, 2, 3].map((offset) => QUICK_CHEERS[(currentCheerIdx + offset + 1) % QUICK_CHEERS.length]);
    runSlotMachineRoll(currentCheerTextEl, rerollCheerBtn, samples, finalText);
  });
}
// 预览舞台「戳一戳小人」微交互彩蛋（单次随机动作 + 连戳 5 次爆彩带彩蛋）
if (previewCanvas) {
  let pokeCount = 0;
  let pokeResetTimer = null;
  const pokePoses = ['jump', 'dance', 'coding'];
  const pokeEmotes = ['⚡', '💻', '✨', '🔥', 'Coding On!'];
  previewCanvas.addEventListener('click', (ev) => {
    if (!hasConfiguredAvatar) return;
    if (!hasPokedPreview) {
      hasPokedPreview = true;
      if (pokeHintPill) pokeHintPill.hidden = true;
    }
    pokeCount += 1;
    clearTimeout(pokeResetTimer);
    pokeResetTimer = setTimeout(() => { pokeCount = 0; }, 2200);
    const rect = previewCanvas.getBoundingClientRect();
    const fxX = ev.clientX || (rect.left + rect.width / 2);
    const fxY = ev.clientY || (rect.top + rect.height * 0.35);
    if (pokeCount >= 5) {
      pokeCount = 0;
      haptic(20);
      mobileSound.playEasterEgg(currentAvatar.face === 'face-qoduck' ? 'qoduck' : 'super');
      flashPreviewPose('jump', 1600);
      triggerPreviewSwapBurst();
      spawnFloatingFx(fxX, fxY - 18, ['👑', '✨', '🎉', '🚀', '⚡', '🔥']);
    } else {
      haptic(12);
      mobileSound.playBubblePop(1.0 + Math.random() * 0.16);
      flashPreviewPose(pokePoses[Math.floor(Math.random() * pokePoses.length)], 1100);
      spawnFloatingFx(fxX, fxY - 14, [pokeEmotes[Math.floor(Math.random() * pokeEmotes.length)]]);
    }
  });
}

if (sendCheerBtn) {
  let cheerFeedbackTimer = null;
  sendCheerBtn.addEventListener('click', (ev) => {
    haptic(12);
    const slogan = QUICK_CHEERS[currentCheerIdx] || QUICK_CHEERS[0];
    sendStageAction('cheer', slogan);
    sendCheerBtn.classList.add('is-sent');
    sendCheerBtn.textContent = '✅ 已上屏';
    clearTimeout(cheerFeedbackTimer);
    cheerFeedbackTimer = setTimeout(() => {
      sendCheerBtn.classList.remove('is-sent');
      sendCheerBtn.textContent = '💬 发送';
    }, 1200);
    const rect = sendCheerBtn.getBoundingClientRect();
    spawnFloatingFx(ev.clientX || (rect.left + rect.width / 2), rect.top, ['💬', '✨']);
  });
}
if (expandSelfieBtn) {
  expandSelfieBtn.addEventListener('click', () => {
    mobileSound.playUiTap();
    selfieExpandRequested = true;
    if (selfieUploadBody) selfieUploadBody.hidden = false;
    if (selfieCollapsedBar) selfieCollapsedBar.hidden = true;
    saveDraft(false);
  });
}

document.querySelectorAll('.mode-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    mobileSound.playUiTap();
    editorMode = btn.dataset.mode === 'outfit' ? 'outfit' : 'ai';
    renderCategoryOptions();
  });
});

document.querySelectorAll('.cat-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    if (tab.disabled) return;
    mobileSound.playUiTap();
    editorMode = 'outfit';
    currentCategory = tab.dataset.cat;
    renderCategoryOptions();
  });
});

document.getElementById('quickQoduckBtn')?.addEventListener('click', () => {
  mobileSound.playEasterEgg('qoduck');
  hasConfiguredAvatar = true;
  editorMode = 'outfit';
  currentAvatar = normalizeAvatarConfig({
    ...currentAvatar,
    face: 'face-qoduck',
    useAiSprite: false,
    usePhotoFace: false
  });
  saveDraft();
  renderCategoryOptions();
  drawPreviewNow();
});

document.getElementById('randomOutfitBtn')?.addEventListener('click', () => {
  mobileSound.playBubblePop(1.1);
  hasConfiguredAvatar = true;
  editorMode = 'outfit';
  currentAvatar = createRandomAvatar(Math.floor(Math.random() * 99999));
  saveDraft();
  renderCategoryOptions();
  drawPreviewNow();
});

const actionParticleMap = {
  easter: ['👑', '✨', '⚡'],
  backflip: ['🚀', '💫'],
  dance: ['🕺', '🎵', '✨'],
  firework: ['🎆', '✨', '🎉'],
  coding: ['💻', '⚡'],
  rally: ['⚡', '🙌']
};
confirmEnterBtn.addEventListener('click', () => { haptic(16); void submitEnter(); });
document.querySelectorAll('.action-big-btn[data-act]').forEach((btn) => {
  btn.addEventListener('click', (ev) => {
    haptic(12);
    btn.classList.add('is-fired');
    setTimeout(() => btn.classList.remove('is-fired'), 420);
    const rect = btn.getBoundingClientRect();
    spawnFloatingFx(ev.clientX || (rect.left + rect.width / 2), rect.top + 8, actionParticleMap[btn.dataset.act] || ['✨']);
    sendStageAction(btn.dataset.act);
  });
});
const queueShareCardBtn = document.getElementById('queueShareCardBtn');
if (queueShareCardBtn) {
  queueShareCardBtn.addEventListener('click', openShareCardModal);
}
document.getElementById('remoteLocateBtn')?.addEventListener('click', () => {
  sendStageAction('locate');
});
document.getElementById('leaveAndEditBtn').addEventListener('click', async () => {
  await fetch('/api/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guestId })
  });
  activeEntry = null;
  switchViewMode('editor');
});

if (aiReviewUseOutfitBtn) {
  aiReviewUseOutfitBtn.addEventListener('click', () => {
    mobileSound.playUiTap();
    switchToRecommendedOutfit();
  });
}
if (aiReviewReuploadBtn) {
  aiReviewReuploadBtn.addEventListener('click', () => {
    stopAiReviewPolling();
    editorMode = 'ai';
    renderCategoryOptions();
    switchViewMode('editor');
  });
}

document.getElementById('reenterSameBtn').addEventListener('click', submitEnter);
if (rerollNicknameBtn) {
  let nickRolling = false;
  rerollNicknameBtn.addEventListener('click', () => {
    if (nickRolling) return;
    nickRolling = true;
    haptic(10);
    mobileSound.playUiTap();
    nicknameRerolled = true;
    const avoid = new Set(takenStageNicknames);
    avoid.add(currentNickname);
    const finalNick = allocateExclusiveNickname(safeRandomId(), avoid);
    const samples = Array.from({ length: 5 }, () => allocateExclusiveNickname(safeRandomId(), avoid));
    runSlotMachineRoll(exclusiveNicknameText, rerollNicknameBtn, samples, finalNick, () => {
      syncExclusiveNicknameUI(finalNick);
      saveDraft(true);
      nickRolling = false;
    });
  });
}
document.getElementById('editForReenterBtn').addEventListener('click', () => switchViewMode('editor'));
if (queueEditAvatarBtn) {
  queueEditAvatarBtn.addEventListener('click', () => {
    editingWhileQueued = true;
    stopQueuePolling();
    confirmEnterBtn.textContent = '保存形象并返回排队';
    switchViewMode('editor');
  });
}
if (queueCancelBtn) {
  queueCancelBtn.addEventListener('click', async () => {
    queueCancelBtn.disabled = true;
    stopQueuePolling();
    try {
      await fetch('/api/queue/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guestId })
      });
    } catch {}
    queueCancelBtn.disabled = false;
    activeQueueState = null;
    queueInitialWaitMs = 0;
    editingWhileQueued = false;
    confirmEnterBtn.textContent = '确认形象并进入会场';
    switchViewMode('editor');
  });
}

// 极简上传预览（直接 ObjectURL 零拷贝预览 + 原文件 FormData 二进制直传）
let pendingPhotoPreviewUrl = null;
document.getElementById('qcaPhotoInput').addEventListener('change', async (e) => {
  const input = e.target;
  const file = input.files?.[0];
  if (!file) {
    input.value = '';
    return;
  }
  showError('');
  const keepButton = qcaGenerateBtn.textContent;
  qcaGenerateBtn.disabled = true;
  qcaGenerateBtn.textContent = '⏳ 正在处理照片…';
  try {
    // 选图后立即把文件一次性读入内存并统一转码，预览与上传都复用内存 Blob，避免 Android WebView 清空 input.value 后二次读取失效。
    const normalized = await preparePhotoUploadBlob(file);
    if (pendingPhotoPreviewUrl) URL.revokeObjectURL(pendingPhotoPreviewUrl);
    pendingPhotoPreviewUrl = URL.createObjectURL(normalized);
    pendingPhotoDataUrl = normalized;
    imageRequestId = null;
    aiSelectedPreviewImg.src = pendingPhotoPreviewUrl;
    aiDropEmpty.hidden = true;
    aiDropPreviewWrap.hidden = false;
    if (!activeImageJob && qcaJobCard) qcaJobCard.hidden = true;
    qcaGenerateBtn.disabled = Boolean(activeImageJob);
    qcaGenerateBtn.textContent = activeImageJob ? '⏳ 等待当前任务完成' : '✨ 生成你的专属 Avatar';
    mobileSound.playUiTap();
  } catch (err) {
    showError(err?.message || '这张照片暂时无法使用，请换一张或直接用相机拍照上传');
    qcaGenerateBtn.disabled = !pendingPhotoDataUrl || Boolean(activeImageJob);
    qcaGenerateBtn.textContent = pendingPhotoDataUrl ? keepButton : '✨ 生成你的专属 Avatar';
  } finally {
    input.value = '';
  }
});

qcaGenerateBtn.addEventListener('click', async () => {
  if (!pendingPhotoDataUrl) return;
  await startQcaImageGenJob(pendingPhotoDataUrl);
});

async function syncGuestState() {
  onPartAtlasReady(() => {
    renderCategoryOptions();
    drawPreviewNow();
  });
  saveDraft(false);
  renderCategoryOptions();
  try {
    // 等待 siteBoot 异步获取可信服务端会话（内置 4s 超时，不阻塞首屏编辑界面渲染）
    if (typeof window !== 'undefined' && window.__qoderxSessionReady) {
      const serverGuestId = await window.__qoderxSessionReady;
      if (serverGuestId && serverGuestId !== guestId) {
        guestId = serverGuestId;
        if (!hadSavedDraft && !nicknameRerolled) {
          syncExclusiveNicknameUI(allocateExclusiveNickname(guestId, takenStageNicknames));
        }
      }
    }
    const res = await fetch(`/api/state?guestId=${encodeURIComponent(guestId)}&lite=1`, { signal: timeoutSignal(10000) });
    const data = await res.json();
    if (data.venue?.eventBranding) applyRuntimeEventBranding(data.venue.eventBranding);
    if (data.venue && typeof data.venue.requireAiReview === 'boolean') {
      venueRequireAiReview = data.venue.requireAiReview;
    }
    if (data.sound) mobileSound.applyServerConfig(data.sound);
    if (Array.isArray(data.takenNicknames)) {
      takenStageNicknames.clear();
      for (const nick of data.takenNicknames) {
        if (nick) takenStageNicknames.add(nick);
      }
    } else if (Array.isArray(data.participants)) {
      takenStageNicknames.clear();
      for (const p of data.participants) {
        if (p?.nickname && p.guestId !== guestId) takenStageNicknames.add(p.nickname);
      }
    }
    if (data.guest) {
      entryHistoryCount = data.guest.entryCount || 0;
      const serverEntry = data.guest.activeEntry || data.guest.lastEntry;
      if (!nicknameRerolled) {
        const preferred = serverEntry?.nickname && isValidAssignedNickname(serverEntry.nickname)
          ? serverEntry.nickname
          : hadSavedDraft && isValidAssignedNickname(currentNickname)
            ? currentNickname
            : data.guest.assignedNickname || allocateExclusiveNickname(guestId, takenStageNicknames);
        syncExclusiveNicknameUI(preferred);
      }
      if (!hadSavedDraft && !draftDirty && serverEntry) {
        hasConfiguredAvatar = true;
        currentAvatar = normalizeAvatarConfig(serverEntry.avatar);
        saveDraft(false);
        renderCategoryOptions();
        drawPreviewNow();
      } else {
        saveDraft(false);
      }
      if (confirmEnterBtn) {
        confirmEnterBtn.hidden = !hasConfiguredAvatar;
        confirmEnterBtn.disabled = !hasConfiguredAvatar;
        confirmEnterBtn.textContent = (currentAvatar.useAiSprite && venueRequireAiReview)
          ? '你的 Avatar 已生成，提交审核并登场'
          : '你的 Avatar 已生成，立即登场';
      }
      if (!forceEditMode && data.guest.pendingAiReview?.status === 'pending') {
        enterAiReviewWaitView(data.guest.pendingAiReview);
        return;
      }
      if (!forceEditMode && data.guest.queue) {
        enterQueueView(data.guest.queue);
        return;
      }
      if (!forceEditMode && !data.guest.activeEntry && data.guest.lastEntry && data.guest.lastEntry.status === 'expired') {
        showCompletedState();
        return;
      }
    }
  } catch {
    // 离线保持编辑器可用
  }
  switchViewMode('editor');
}

// 一键生成像素形象分享卡（支持双场景主题切换、高清 PNG 下载、系统分享与长按保存）
const shareCardModal = document.getElementById('shareCardModal');
const shareCardStage = document.getElementById('shareCardStage');
const shareCardImg = document.getElementById('shareCardImg');
const shareCardLoading = document.getElementById('shareCardLoading');
const shareCardToast = document.getElementById('shareCardToast');
const downloadShareCardBtn = document.getElementById('downloadShareCardBtn');
const nativeShareCardBtn = document.getElementById('nativeShareCardBtn');
const closeShareCardBtn = document.getElementById('closeShareCardBtn');
let shareCardTheme = 'indoor';
let latestShareCard = null;
let shareCardRenderSeq = 0;

function showShareCardToast(text) {
  if (!shareCardToast) return;
  shareCardToast.textContent = text;
  shareCardToast.hidden = !text;
}

async function refreshShareCard() {
  if (!shareCardModal || shareCardModal.hidden) return;
  const seq = ++shareCardRenderSeq;
  latestShareCard = null;
  if (shareCardLoading) shareCardLoading.hidden = false;
  if (shareCardImg) shareCardImg.hidden = true;
  if (downloadShareCardBtn) downloadShareCardBtn.disabled = true;
  if (nativeShareCardBtn) nativeShareCardBtn.hidden = true;
  showShareCardToast('');

  document.querySelectorAll('.share-theme-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.shareTheme === shareCardTheme);
  });

  try {
    const summitUrl = EVENT_CONFIG.brand.websiteUrl || 'https://qoder.com';
    const result = await renderAvatarShareCard({
      avatar: currentAvatar,
      nickname: currentNickname,
      pose: previewMode,
      theme: shareCardTheme,
      joinUrl: summitUrl
    });
    if (seq !== shareCardRenderSeq) return;
    latestShareCard = result;
    if (shareCardImg) {
      shareCardImg.src = result.dataUrl;
      shareCardImg.hidden = false;
    }
    if (shareCardLoading) shareCardLoading.hidden = true;
    if (downloadShareCardBtn) downloadShareCardBtn.disabled = false;
    if (nativeShareCardBtn && result.blob && typeof navigator.canShare === 'function') {
      try {
        const testFile = new File([result.blob], 'qoderx-avatar.png', { type: 'image/png' });
        nativeShareCardBtn.hidden = !navigator.canShare({ files: [testFile] });
      } catch {
        nativeShareCardBtn.hidden = true;
      }
    }
  } catch (err) {
    if (seq !== shareCardRenderSeq) return;
    if (shareCardLoading) {
      shareCardLoading.textContent = `生成失败：${err?.message || '请稍后重试'}`;
      shareCardLoading.hidden = false;
    }
  }
}

let shareHoloGyroHandler = null;
let shareHoloTouchActive = false;

function stopShareCardGyro() {
  if (shareHoloGyroHandler) {
    window.removeEventListener('deviceorientation', shareHoloGyroHandler);
    shareHoloGyroHandler = null;
  }
}

function startShareCardGyro() {
  if (!shareCardStage || shareHoloGyroHandler || typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return;
  const attach = () => {
    if (shareHoloGyroHandler || !shareCardModal || shareCardModal.hidden) return;
    shareHoloGyroHandler = (ev) => {
      if (shareHoloTouchActive || ev.gamma == null || ev.beta == null) return;
      const nx = Math.max(-1, Math.min(1, ev.gamma / 28));
      const ny = Math.max(-1, Math.min(1, (ev.beta - 42) / 28));
      shareCardStage.classList.remove('is-idle-holo');
      shareCardStage.classList.add('is-tilting');
      shareCardStage.style.setProperty('--tilt-x', `${(-ny * 9).toFixed(2)}deg`);
      shareCardStage.style.setProperty('--tilt-y', `${(nx * 11).toFixed(2)}deg`);
      shareCardStage.style.setProperty('--glare-x', `${Math.round((nx * 0.5 + 0.5) * 100)}%`);
      shareCardStage.style.setProperty('--glare-y', `${Math.round((ny * 0.5 + 0.5) * 100)}%`);
      shareCardStage.style.setProperty('--glare-opacity', '0.72');
    };
    window.addEventListener('deviceorientation', shareHoloGyroHandler, { passive: true });
  };
  try {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission().then((res) => {
        if (res === 'granted') attach();
      }).catch(() => {});
    } else {
      attach();
    }
  } catch { /* 无权限时优雅降级为自动全息扫光 + 跟手滑动 */ }
}

function openShareCardModal() {
  if (!shareCardModal) return;
  mobileSound.playUiTap();
  shareCardModal.hidden = false;
  document.documentElement.style.overflow = 'hidden';
  if (shareCardStage) {
    shareCardStage.classList.remove('is-tilting');
    shareCardStage.classList.add('is-idle-holo');
  }
  startShareCardGyro();
  refreshShareCard();
}

function closeShareCardModal() {
  if (!shareCardModal || shareCardModal.hidden) return;
  stopShareCardGyro();
  if (shareCardStage) {
    shareCardStage.classList.remove('is-idle-holo', 'is-tilting');
  }
  shareCardModal.hidden = true;
  document.documentElement.style.overflow = '';
}

for (const id of ['openShareCardBtn', 'remoteShareCardBtn', 'completedShareCardBtn']) {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', openShareCardModal);
}

if (closeShareCardBtn) {
  closeShareCardBtn.addEventListener('click', closeShareCardModal);
}

// Pokémon TCG Pocket 同款 3D 倾角与全息扫光：支持自动全息呼吸、手机陀螺仪晃动及手指触摸滑动（passive 不阻断长按保存）
if (shareCardStage) {
  const applyTilt = (clientX, clientY) => {
    const rect = shareCardStage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(-1, Math.min(1, ((clientX - rect.left) / rect.width - 0.5) * 2));
    const ny = Math.max(-1, Math.min(1, ((clientY - rect.top) / rect.height - 0.5) * 2));
    shareCardStage.classList.remove('is-idle-holo');
    shareCardStage.classList.add('is-tilting');
    shareCardStage.style.setProperty('--tilt-x', `${(-ny * 10).toFixed(2)}deg`);
    shareCardStage.style.setProperty('--tilt-y', `${(nx * 12).toFixed(2)}deg`);
    shareCardStage.style.setProperty('--glare-x', `${Math.round((nx * 0.5 + 0.5) * 100)}%`);
    shareCardStage.style.setProperty('--glare-y', `${Math.round((ny * 0.5 + 0.5) * 100)}%`);
    shareCardStage.style.setProperty('--glare-opacity', '0.78');
  };
  const resetTilt = () => {
    shareHoloTouchActive = false;
    shareCardStage.classList.remove('is-tilting');
    shareCardStage.style.setProperty('--tilt-x', '0deg');
    shareCardStage.style.setProperty('--tilt-y', '0deg');
    shareCardStage.style.setProperty('--glare-x', '50%');
    shareCardStage.style.setProperty('--glare-y', '35%');
    shareCardStage.style.setProperty('--glare-opacity', '0.42');
    if (shareCardModal && !shareCardModal.hidden) {
      shareCardStage.classList.add('is-idle-holo');
    }
  };
  shareCardStage.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') applyTilt(e.clientX, e.clientY);
  });
  shareCardStage.addEventListener('touchstart', (e) => {
    const t = e.touches?.[0];
    if (!t) return;
    shareHoloTouchActive = true;
    applyTilt(t.clientX, t.clientY);
  }, { passive: true });
  shareCardStage.addEventListener('touchmove', (e) => {
    const t = e.touches?.[0];
    if (!t) return;
    shareHoloTouchActive = true;
    applyTilt(t.clientX, t.clientY);
  }, { passive: true });
  shareCardStage.addEventListener('touchend', resetTilt, { passive: true });
  shareCardStage.addEventListener('touchcancel', resetTilt, { passive: true });
  shareCardStage.addEventListener('pointerleave', resetTilt);
  shareCardStage.addEventListener('pointercancel', resetTilt);
}

if (shareCardModal) {
  shareCardModal.addEventListener('click', (e) => {
    if (e.target === shareCardModal) closeShareCardModal();
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && shareCardModal && !shareCardModal.hidden) {
    closeShareCardModal();
  }
});

document.querySelectorAll('.share-theme-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextTheme = btn.dataset.shareTheme === 'outdoor' ? 'outdoor' : 'indoor';
    if (nextTheme === shareCardTheme && latestShareCard) return;
    shareCardTheme = nextTheme;
    mobileSound.playUiTap();
    refreshShareCard();
  });
});

const shareSaveLightbox = document.getElementById('shareSaveLightbox');
const shareSaveLightboxImg = document.getElementById('shareSaveLightboxImg');
const closeSaveLightboxBtn = document.getElementById('closeSaveLightboxBtn');
const shareSaveHintPill = document.querySelector('.share-save-hint-pill');
const uaString = navigator.userAgent || '';
const isInAppWebView = /DingTalk|MicroMessenger|AlipayClient|QQ\/|AliApp/i.test(uaString);
const isMobileDevice = isInAppWebView || /iPhone|iPad|iPod|Android|Mobile/i.test(uaString);

function openSaveLightbox(hintText = '👆 长按上方图片，选择「保存到相册」') {
  if (!latestShareCard || !shareSaveLightbox || !shareSaveLightboxImg) return false;
  shareSaveLightboxImg.src = latestShareCard.dataUrl;
  if (shareSaveHintPill) shareSaveHintPill.textContent = hintText;
  shareSaveLightbox.hidden = false;
  return true;
}

function closeSaveLightbox() {
  if (shareSaveLightbox) shareSaveLightbox.hidden = true;
}

if (closeSaveLightboxBtn) {
  closeSaveLightboxBtn.addEventListener('click', closeSaveLightbox);
}
if (shareSaveLightbox) {
  shareSaveLightbox.addEventListener('click', (e) => {
    if (e.target === shareSaveLightbox) closeSaveLightbox();
  });
}

function triggerTapFeedback(btn, event) {
  if (!btn) return;
  btn.classList.remove('is-tapped');
  void btn.offsetWidth;
  btn.classList.add('is-tapped');
  const rect = btn.getBoundingClientRect();
  const ripple = document.createElement('span');
  ripple.className = 'tap-ripple';
  const x = event && typeof event.clientX === 'number' && event.clientX > 0 ? event.clientX - rect.left : rect.width / 2;
  const y = event && typeof event.clientY === 'number' && event.clientY > 0 ? event.clientY - rect.top : rect.height / 2;
  ripple.style.left = `${x}px`;
  ripple.style.top = `${y}px`;
  btn.appendChild(ripple);
  ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
  setTimeout(() => {
    btn.classList.remove('is-tapped');
    ripple.remove();
  }, 450);
}

if (downloadShareCardBtn) {
  downloadShareCardBtn.addEventListener('click', async (event) => {
    if (!latestShareCard) return;
    triggerTapFeedback(downloadShareCardBtn, event);
    mobileSound.playUiTap();

    const safeNick = String(currentNickname || '像素分身').replace(/[\\/:*?"<>|\s]+/g, '-');
    const safeBadge = String(EVENT_CONFIG.brand.badge || EVENT_CONFIG.slug || 'avatar').replace(/[\\/:*?"<>|\s]+/g, '');
    const filename = `${safeBadge}-${safeNick}-形象卡.png`;

    // 1. 手机端或内置 WebView（微信/支付宝/钉钉）直接打开大图浮层长按保存或转发
    if (isMobileDevice) {
      setTimeout(() => openSaveLightbox('👆 长按上方图片，即可「保存到相册」或「转发分享」'), 80);
      return;
    }

    // 2. 桌面浏览器直接触发高清 PNG 下载
    const link = document.createElement('a');
    const blobUrl = latestShareCard.blob ? URL.createObjectURL(latestShareCard.blob) : latestShareCard.dataUrl;
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    if (latestShareCard.blob) {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 4000);
    }
    showShareCardToast('✅ 已开始下载高清 PNG 形象图');
  });
}

syncGuestState().then(restoreImageJob);
