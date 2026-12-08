import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EVENT_CONFIG, loadEventConfig, validateEventConfig } from '../tools/event-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('ADR-001：分享卡 websiteUrl 指向 /join 时被校验器强制拒绝', () => {
  const bad = structuredClone(DEFAULT_EVENT_CONFIG);
  bad.brand.websiteUrl = 'https://example.com/join?from=share';
  const errors = validateEventConfig(bad);
  assert.ok(
    errors.some((msg) => msg.includes('ADR-001')),
    `预期包含 ADR-001 错误，实际: ${JSON.stringify(errors)}`
  );
});

test('内置双主题配置均可正确加载且通过校验', async () => {
  const def = await loadEventConfig(root, 'default-tech-summit');
  assert.equal(def.config.slug, 'default-tech-summit');
  assert.equal(def.config.brand.badge, 'BUILD NEXT');

  const summit = await loadEventConfig(root, 'ai-innovation-summit');
  assert.equal(summit.config.slug, 'ai-innovation-summit');
  assert.equal(summit.config.brand.badge, 'AGENT ERA');
  assert.ok(path.basename(summit.sourcePath) === 'event.config.json');
});
