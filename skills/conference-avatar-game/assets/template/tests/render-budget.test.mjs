import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAvatarCache } from '../referenceSite/public/js/avatarCache.mjs';
import { VenueStageEngine } from '../referenceSite/public/js/venueStage.mjs';
import { createEntrancePlan, StageEffectsManager } from '../referenceSite/public/js/stageEffects.mjs';
import { DIY_CATALOG, isValidAvatarConfig, normalizeAvatarConfig } from '../referenceSite/public/js/catalog.mjs';
import { ATLAS_COORDS, HAIR_ANCHORS, ACC_ANCHORS } from '../referenceSite/public/js/atlasMeta.mjs';
import { drawSpriteReflection } from '../referenceSite/public/js/pixelRenderer.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
test('可见的80张图片不会互相淘汰，预热后重复绘制不重新加载', async () => {
  let calls = 0;
  const cache = createAvatarCache(async () => { calls++; return { width: 100, height: 160 }; });
  const keys = Array.from({ length: 80 }, (_, i) => `image-${i}`);
  cache.retain('venue', keys);
  for (const key of keys) cache.get(key);
  await flush();
  for (let frame = 0; frame < 10; frame++) for (const key of keys) assert.ok(cache.get(key));
  assert.equal(calls, 80);
});

test('缓存满且条目全部可见时使用回退图，不突破条数或并发预算', async () => {
  let active = 0, peak = 0;
  const release = [];
  const cache = createAvatarCache(async () => { active++; peak = Math.max(peak, active); await new Promise(r => release.push(r)); active--; return { width: 1, height: 1 }; }, { maxEntries: 2, concurrency: 1 });
  cache.retain('venue', ['a', 'b', 'c']);
  cache.get('a'); cache.get('b'); assert.equal(cache.get('c'), null);
  await flush(); release.shift()(); await flush(); release.shift()(); await flush();
  assert.equal(peak, 1);
  assert.ok(cache.get('a')); assert.ok(cache.get('b'));
});

test('播报队列有上限，已离场角色不再等待播报', () => {
  const engine = Object.create(VenueStageEngine.prototype);
  engine.actors = new Map(); engine.reducedMotion = true;
  engine.currentSpotlight = { entryId: 'current' }; engine.spotlightQueue = []; engine.mergedSpotlights = 0;
  for (let i = 0; i < 800; i++) engine.enqueueSpotlight({ entryId: `entry-${i}` });
  assert.equal(engine.spotlightQueue.length, 8);
  assert.equal(engine.mergedSpotlights, 792);
  engine.removeParticipant('entry-799');
  assert.equal(engine.spotlightQueue.some(item => item.entryId === 'entry-799'), false);
});

test('左右副屏跨屏跃入路线严格落入中间主屏幕对应左右半区，且流星雨不含已移除标识', () => {
  const recent = [];
  for (let i = 0; i < 20; i++) {
    const leftPlan = createEntrancePlan(i * 2, recent, 'left');
    assert.equal(leftPlan.routeType, 'left-wing-jump');
    assert.ok(leftPlan.startX < 0, '左屏起跳应从主屏左侧边缘进入');
    assert.ok(leftPlan.startY >= 0.2 && leftPlan.startY <= 0.36, '左屏起跳高度应对齐 5.5m 副屏物理出口');
    assert.ok(leftPlan.greetX >= 0.12 && leftPlan.greetX <= 0.43, `左屏小人应落在主屏左半区，实际: ${leftPlan.greetX}`);

    const rightPlan = createEntrancePlan(i * 2 + 1, recent, 'right');
    assert.equal(rightPlan.routeType, 'right-wing-jump');
    assert.ok(rightPlan.startX > 1, '右屏起跳应从主屏右侧边缘进入');
    assert.ok(rightPlan.startY >= 0.2 && rightPlan.startY <= 0.36, '右屏起跳高度应对齐 5.5m 副屏物理出口');
    assert.ok(rightPlan.greetX >= 0.57 && rightPlan.greetX <= 0.88, `右屏小人应落在主屏右半区，实际: ${rightPlan.greetX}`);
  }

  const fx = new StageEffectsManager();
  fx.launchSymbolMeteorShower(1080, 950);
  for (const meteor of fx.meteors) {
    assert.equal(/CODING ON/i.test(meteor.text), false);
  }
});

test('Qoder 团队新增 57 款设计部件全部具备完整图集坐标、锚点与合法穿搭契约', () => {
  assert.equal(DIY_CATALOG.hairs.length, 28);
  assert.equal(DIY_CATALOG.bodies.length, 30);
  assert.equal(DIY_CATALOG.accessories.length, 30);
  assert.equal(DIY_CATALOG.accessories.some((a) => a.id === 'qoduck-hood'), false);
  assert.deepEqual(
    normalizeAvatarConfig({ face: 'face-01', hair: 'hair-01', body: 'body-01', accessories: ['qoduck-hood'] }).accessories,
    []
  );

  for (const f of DIY_CATALOG.faces) assert.ok(ATLAS_COORDS[f.id], `缺少面部图集: ${f.id}`);
  for (const h of DIY_CATALOG.hairs) {
    assert.ok(ATLAS_COORDS[h.id], `缺少发型图集: ${h.id}`);
    assert.ok(HAIR_ANCHORS[h.id], `缺少发型锚点: ${h.id}`);
  }
  for (const b of DIY_CATALOG.bodies) assert.ok(ATLAS_COORDS[b.id], `缺少服饰图集: ${b.id}`);
  for (const a of DIY_CATALOG.accessories) {
    if (a.id === 'none') continue;
    assert.ok(ATLAS_COORDS[a.id], `缺少配饰图集: ${a.id}`);
    assert.ok(ACC_ANCHORS[a.id], `缺少配饰锚点: ${a.id}`);
    assert.equal(
      isValidAvatarConfig({ face: 'face-03', hair: 'hair-18', body: 'body-17', accessories: [a.id] }),
      true,
      `新增部件组合校验未通过: ${a.id}`
    );
  }
});

test('实景舞美 WebP 底图体积受控，且镜面倒影在极低透明度下零绘制跳过', () => {
  const kvDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../referenceSite/public/assets/kv');
  for (const name of ['venue-indoor-bg.webp']) {
    const stat = fs.statSync(path.join(kvDir, name));
    assert.ok(stat.size > 30_000 && stat.size < 360_000, `${name} 体积应在合理预算内，实际: ${stat.size}`);
  }
  let drawCalls = 0;
  const mockCtx = { save() { drawCalls++; }, restore() {} };
  drawSpriteReflection(mockCtx, { face: 'face-01', hair: 'hair-01', body: 'body-01', accessories: [] }, 0, 100, 200, 2, 1, 0.01);
  assert.equal(drawCalls, 0);

  const engine = Object.create(VenueStageEngine.prototype);
  engine.width = 1080;
  engine.height = 933;
  engine.hoveredEntryId = null;
  assert.equal(engine.computeActorNameAlpha({ entryId: 'a', phase: 'roam', highlightTimer: 0, locateTimer: 0, superTimer: 0 }), 0);
  assert.equal(engine.computeActorNameAlpha({ entryId: 'a', phase: 'enter_walk', highlightTimer: 6, locateTimer: 0, superTimer: 0 }), 1);
  assert.equal(engine.computeActorNameAlpha({ entryId: 'a', phase: 'roam', highlightTimer: 0.6, locateTimer: 0, superTimer: 0 }), 0.5);
  engine.hoveredEntryId = 'a';
  assert.equal(engine.computeActorNameAlpha({ entryId: 'a', phase: 'roam', highlightTimer: 0, locateTimer: 0, superTimer: 0 }), 1);

  // 验证三维透视近大远小契约：近景角色显著大于远景舞台前角色（> 4 倍）
  const farScale = engine.computeActorScale({ y: 0.36, phase: 'roam', locateTimer: 0, superTimer: 0 });
  const midScale = engine.computeActorScale({ y: 0.64, phase: 'roam', locateTimer: 0, superTimer: 0 });
  const nearScale = engine.computeActorScale({ y: 0.91, phase: 'roam', locateTimer: 0, superTimer: 0 });
  assert.ok(farScale < midScale && midScale < nearScale, '角色缩放须随纵深单调递增');
  assert.ok(nearScale / farScale > 4.0, `近大远小透视比应大于 4 倍，实际: ${(nearScale / farScale).toFixed(2)}`);
});

test('多端大屏画面一致性：相同服务端时钟下，不同到达顺序与本地身份的两块大屏展示相同人员与坐标', () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  globalThis.window = { matchMedia: () => ({ matches: false }), devicePixelRatio: 1 };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    createElement() {
      return {
        width: 96, height: 48,
        getContext: () => ({
          save() {}, restore() {}, scale() {}, beginPath() {}, arc() {}, fill() {},
          createRadialGradient: () => ({ addColorStop() {} })
        })
      };
    }
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    const makeCanvas = () => ({
      width: 1080, height: 933, clientWidth: 1080, clientHeight: 933, style: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 933 }),
      addEventListener() {},
      getContext: () => ({ setTransform() {} })
    });
    const screenA = new VenueStageEngine(makeCanvas(), { isPublicScreen: true });
    const screenB = new VenueStageEngine(makeCanvas(), { isPublicScreen: true });
    screenA.setMyGuestId('guest-local-a');
    screenB.setMyGuestId(null);
    const fixedServerTime = Date.now() + 12345;
    screenA.syncServerClock(fixedServerTime);
    screenB.syncServerClock(fixedServerTime);

    const list = Array.from({ length: 55 }, (_, i) => ({
      entryId: `entry-${String(i + 1).padStart(3, '0')}`,
      guestId: i === 0 ? 'guest-local-a' : `guest-${i + 1}`,
      seq: i + 1,
      enteredAt: 1_700_000_000_000 + i * 1000,
      nickname: `极客${i + 1}`,
      isRehearsal: false,
      avatar: { face: 'face-01', hair: 'hair-01', body: 'body-01', accessories: [] },
      spawnSlot: { tx: 0.5, ty: 0.62 }
    }));

    screenA.syncParticipants(list, { animateNew: false });
    screenB.syncParticipants([...list].reverse(), { animateNew: false });

    assert.equal(screenA.actors.size, 48);
    assert.equal(screenB.actors.size, 48);
    assert.deepEqual([...screenA.actors.keys()].sort(), [...screenB.actors.keys()].sort());
    for (const [id, a] of screenA.actors.entries()) {
      const b = screenB.actors.get(id);
      assert.ok(Math.abs(a.x - b.x) < 0.002, `${id} x 不一致: ${a.x} vs ${b.x}`);
      assert.ok(Math.abs(a.y - b.y) < 0.002, `${id} y 不一致: ${a.y} vs ${b.y}`);
      assert.ok(Math.abs(a.targetX - b.targetX) < 0.002, `${id} targetX 不一致`);
      assert.ok(Math.abs(a.targetY - b.targetY) < 0.002, `${id} targetY 不一致`);
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
  }
});

test('小人漫游与重叠稳定性：48人同步漫游无高频步态抖动，且多人靠近/重叠不触发自动偶遇交互', () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevNow = Date.now;
  const prevPerf = globalThis.performance;
  let now = 1_700_000_000_000;
  let ts = 1000;
  let stepFn = null;
  Date.now = () => now;
  globalThis.performance = { now: () => ts };
  globalThis.requestAnimationFrame = (fn) => { stepFn = fn; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.window = { matchMedia: () => ({ matches: false }), devicePixelRatio: 1 };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    createElement() {
      return {
        width: 96, height: 48,
        getContext: () => ({
          save() {}, restore() {}, scale() {}, beginPath() {}, arc() {}, fill() {},
          createRadialGradient: () => ({ addColorStop() {} })
        })
      };
    }
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    const noop = () => {};
    const canvas = {
      width: 1080, height: 933, clientWidth: 1080, clientHeight: 933, style: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 933 }),
      addEventListener() {},
      getContext: () => new Proxy({}, {
        get: (_, prop) => prop === 'measureText'
          ? () => ({ width: 40 })
          : prop === 'createLinearGradient' || prop === 'createRadialGradient'
            ? () => ({ addColorStop: noop })
            : noop
      })
    };
    let soundEvents = 0;
    const engine = new VenueStageEngine(canvas, {
      isPublicScreen: true,
      onSoundEvent: () => { soundEvents++; }
    });
    engine.syncServerClock(now);
    const list = Array.from({ length: 48 }, (_, i) => ({
      entryId: `entry-${String(i + 1).padStart(3, '0')}`,
      guestId: `guest-${i + 1}`,
      seq: i + 1,
      enteredAt: now + i * 1000,
      nickname: `极客${i + 1}`,
      isRehearsal: false,
      avatar: { face: i % 5 === 0 ? 'face-qoduck' : 'face-01', hair: 'hair-01', body: 'body-01', accessories: [] },
      spawnSlot: { tx: 0.5, ty: 0.62 }
    }));
    engine.syncParticipants(list, { animateNew: false });

    const actors = [...engine.actors.values()];
    const prevWalking = new Map(actors.map((a) => [a.entryId, a.isWalking]));
    let walkFlips = 0;

    engine.start();
    for (let f = 0; f < 600; f++) {
      ts += 16.6667;
      now += 16.6667;
      if (f % 120 === 0 && f > 0) engine.syncServerClock(now + (f % 240 === 0 ? 40 : -40));
      try { stepFn(ts); } catch {}
      for (const a of actors) {
        if (a.isWalking !== prevWalking.get(a.entryId)) {
          walkFlips++;
          prevWalking.set(a.entryId, a.isWalking);
        }
        assert.equal(a.jumpTime, 0, '漫游靠近/重叠不应自动触发跳跃');
        assert.equal(a.danceTime, 0, '漫游靠近/重叠不应自动触发街舞');
        assert.equal(a.codingTime, 0, '漫游靠近/重叠不应自动触发打代码停顿');
      }
    }
    assert.equal(soundEvents, 0, '漫游靠近/重叠不应自动触发偶遇音效');
    assert.ok(walkFlips < 220, `48人10秒内步态切换应平缓无抽搐，实际: ${walkFlips}`);

    // 外场与内外场切换时，后排角色也不得因非凸障碍物裁剪出现单帧瞬移或反复弹跳
    engine.setScene('outdoor');
    const prevPos = new Map(actors.map((a) => [a.entryId, { x: a.x, y: a.y }]));
    for (let f = 0; f < 600; f++) {
      ts += 16.6667;
      now += 16.6667;
      try { stepFn(ts); } catch {}
      for (const a of actors) {
        const p = prevPos.get(a.entryId);
        const jumpPx = Math.hypot((a.x - p.x) * 1080, (a.y - p.y) * 933);
        assert.ok(jumpPx < 4.5, `外场后排角色不得单帧瞬移跳动，实际 ${jumpPx.toFixed(1)}px`);
        p.x = a.x;
        p.y = a.y;
      }
    }
  } finally {
    Date.now = prevNow;
    globalThis.performance = prevPerf;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
  }
});

test('AI 贴图与官方套装小人在 coding 动作下渲染像素笔记本电脑道具', async () => {
  const { drawSpriteFrame, POSES } = await import('../referenceSite/public/js/pixelRenderer.mjs');
  const prevImage = globalThis.Image;
  const prevDoc = globalThis.document;
  try {
    const makeCanvas = () => {
      const fills = [];
      const c = {
        width: 64,
        height: 96,
        _fills: fills,
        getContext: () => ({
          save() {}, restore() {}, translate() {}, scale() {}, rotate() {},
          clearRect() {}, drawImage() {},
          fillRect(x, y, w, h) { fills.push({ x, y, w, h, fill: this.fillStyle }); },
          getImageData: (_x, _y, w, h) => {
            const data = new Uint8ClampedArray(w * h * 4);
            // 在中心区域填充非透明像素，通过 processAiAvatarImage 裁剪逻辑
            for (let y = 10; y < h - 10; y++) {
              for (let x = 10; x < w - 10; x++) {
                const i = (y * w + x) * 4;
                data[i] = 200; data[i + 1] = 160; data[i + 2] = 140; data[i + 3] = 255;
              }
            }
            return { data, width: w, height: h };
          },
          putImageData() {},
          fillStyle: ''
        })
      };
      return c;
    };
    globalThis.document = { createElement: () => makeCanvas() };
    globalThis.Image = class MockImage {
      constructor() { this.naturalWidth = 64; this.naturalHeight = 96; this.width = 64; this.height = 96; }
      set src(v) { this._src = v; queueMicrotask(() => this.onload?.()); }
      get src() { return this._src; }
    };

    const avatar = { useAiSprite: true, aiSpriteUrl: '/assets/test-coding-sprite.png' };
    const idleCanvas = makeCanvas();
    const idleCtx = idleCanvas.getContext('2d');
    // 触发异步加载并等待微任务完成
    drawSpriteFrame(idleCtx, avatar, 0, 100, 200, 2);
    await new Promise((r) => setTimeout(r, 10));

    idleCanvas._fills.length = 0;
    drawSpriteFrame(idleCtx, avatar, POSES.indexOf('idle'), 100, 200, 2);
    assert.equal(idleCanvas._fills.length, 0, 'idle 态不应叠加笔记本电脑');

    const codingCanvas = makeCanvas();
    const codingCtx = codingCanvas.getContext('2d');
    drawSpriteFrame(codingCtx, avatar, POSES.indexOf('coding'), 100, 200, 2);
    assert.ok(codingCanvas._fills.length >= 6, `coding 态应绘制笔记本电脑图层，实际 fillRect 次数=${codingCanvas._fills.length}`);
    assert.ok(codingCanvas._fills.some((f) => f.fill === '#38bdf8'), '应包含青色发光贴标');
    assert.ok(codingCanvas._fills.some((f) => f.fill === '#2ee68a'), '应包含绿色极客高亮');
  } finally {
    globalThis.Image = prevImage;
    globalThis.document = prevDoc;
  }
});

test('手机迷你舞台与大屏端均 100% 保留全部嘉宾真实 AI 形象（不做路人预设降级）', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  try {
    globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1 };
    globalThis.document = {
      addEventListener() {}, removeEventListener() {}, hidden: false,
      createElement: () => ({ width: 96, height: 48, getContext: () => ({ save() {}, restore() {}, scale() {}, createRadialGradient: () => ({ addColorStop() {} }), beginPath() {}, arc() {}, fill() {}, fillStyle: '' }) })
    };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    const { VenueStageEngine } = await import('../referenceSite/public/js/venueStage.mjs');
    const makeCanvas = () => ({ width: 360, height: 220, parentElement: { clientWidth: 360, clientHeight: 220 }, getBoundingClientRect: () => ({ width: 360, height: 220, left: 0, top: 0 }), getContext: () => ({ setTransform() {} }), addEventListener() {}, removeEventListener() {} });

    const mobileEngine = new VenueStageEngine(makeCanvas());
    mobileEngine.setMyGuestId('guest-me');
    const urlA = '/functions/v1/app/venue/generated/img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';
    const urlB = '/functions/v1/app/venue/generated/img_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png';
    mobileEngine.syncParticipants([
      { entryId: 'e-me', guestId: 'guest-me', nickname: '自己', seq: 1, spawnSlot: { tx: 0.4, ty: 0.6 }, avatar: { useAiSprite: true, aiSpriteUrl: urlA } },
      { entryId: 'e-other', guestId: 'guest-other', nickname: '观众', seq: 2, spawnSlot: { tx: 0.6, ty: 0.6 }, avatar: { useAiSprite: true, aiSpriteUrl: urlB } }
    ], { animateNew: false });

    assert.equal(mobileEngine.actors.get('e-me').avatar.aiSpriteUrl, urlA);
    assert.equal(mobileEngine.actors.get('e-other').avatar.aiSpriteUrl, urlB, '手机迷你舞台必须与大屏一致保留其他观众真实 AI 形象');
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
  }
});
