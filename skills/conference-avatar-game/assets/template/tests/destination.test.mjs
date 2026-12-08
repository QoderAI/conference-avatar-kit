import test from 'node:test';
import assert from 'node:assert/strict';
import { VenueStageEngine } from '../referenceSite/public/js/venueStage.mjs';

// 验证公开移动协议：直接响应比旧轮询先到时，显示位置仍以最新版本为准。
test('旧移动事件不能覆盖新目的地，快照恢复仍采用更新的位置', () => {
  const engine = Object.create(VenueStageEngine.prototype);
  engine.reducedMotion = true;
  const actor = { phase: 'roam', moveVersion: 0 };
  engine.actors = new Map([['entry-a', actor]]);
  engine.applyParticipantMove({ entryId: 'entry-a', x: 0.75, y: 0.52, destination: true, version: 2 });
  engine.applyParticipantMove({ entryId: 'entry-a', x: 0.25, y: 0.8, destination: true, version: 1 });
  assert.equal(actor.x, 0.75);
  assert.equal(actor.y, 0.52);
  assert.equal(actor.destinationPinned, true);
  engine.syncParticipants([{ entryId: 'entry-a', nickname: '改名嘉宾', avatar: { face: 'face-02' }, moveVersion: 3, spawnSlot: { tx: 0.5, ty: 0.8 } }]);
  assert.equal(actor.x, 0.5);
  assert.equal(actor.y, 0.8);
  assert.equal(actor.moveVersion, 3);
  assert.equal(actor.nickname, '改名嘉宾');
  engine.addParticipant({ entryId: 'entry-a', nickname: '二次改名', avatar: { face: 'face-qoduck' } }, { playEntrance: false });
  assert.equal(actor.nickname, '二次改名');
  assert.equal(actor.x, 0.5);
  assert.equal(actor.y, 0.8);
});

// 验证手机端在飞跃入场途中或越界位置点击移动后，大屏端立即解除空中锁定并收束到当前场景地面，尺寸与地面高度保持正常
test('飞跃入场途中收到移动指令后清除空中锁定并按场景收束坐标，缩放不锁死在最小起跳尺寸', () => {
  const engine = Object.create(VenueStageEngine.prototype);
  engine.scene = 'outdoor';
  engine.width = 1080;
  engine.height = 930;
  engine.reducedMotion = false;
  const actor = {
    entryId: 'entry-jump',
    phase: 'enter_walk',
    phaseTimer: 0.08,
    airborneJump: true,
    groundY: 0.26,
    entryPlan: { routeType: 'right-wing-jump', startX: 1.04, startY: 0.26, duration: 0.88 },
    x: 0.94,
    y: 0.24,
    moveVersion: 0
  };
  engine.actors = new Map([['entry-jump', actor]]);

  // 模拟手机端在飞跃入场未落地前点击移动至前景右侧
  engine.applyParticipantMove({ entryId: 'entry-jump', x: 0.92, y: 0.82, destination: true, version: 1 });
  assert.equal(actor.phase, 'roam');
  assert.equal(actor.airborneJump, false);
  assert.equal(actor.groundY, null);
  assert.equal(actor.entryPlan, null);
  // 落地收束到外场地面内（不再停留在空中 y=0.24）
  assert.ok(actor.y >= 0.50 && actor.y <= 0.90, `预期 y 落回外场地面，实际 ${actor.y}`);
  // 到达前景后透视缩放应与正常落地前景角色一致，而非锁死在起跳最小尺寸
  actor.x = actor.targetX;
  actor.y = actor.targetY;
  const landedScale = engine.computeActorScale(actor);
  const referenceScale = engine.computeActorScale({ phase: 'roam', x: actor.x, y: actor.y });
  assert.equal(landedScale, referenceScale);
  assert.ok(landedScale > 2.4, `前景角色缩放应明显大于最小尺寸，实际 ${landedScale}`);

  // 模拟手机点击外场上方越界区域（如 y=0.38, x=0.92）自动收束至外场梯形地面内
  engine.applyParticipantMove({ entryId: 'entry-jump', x: 0.92, y: 0.38, destination: true, version: 2 });
  assert.ok(actor.targetY >= 0.50, `外场目标 y 应 >= 0.50，实际 ${actor.targetY}`);
  assert.ok(actor.targetX <= 0.805, `外场后排目标 x 应落在梯形内 <= 0.80，实际 ${actor.targetX}`);

  // 模拟内场固定在 y=0.38 后切到外场，自动收束回外场地面
  engine.setScene('indoor');
  engine.applyParticipantMove({ entryId: 'entry-jump', x: 0.5, y: 0.38, destination: true, version: 3 });
  actor.x = actor.targetX;
  actor.y = actor.targetY;
  engine.setScene('outdoor');
  assert.ok(actor.y >= 0.50 && actor.targetY >= 0.50);
});
