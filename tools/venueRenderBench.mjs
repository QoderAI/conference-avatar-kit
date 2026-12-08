// 单页渲染基准：只替换本机测试响应，真实执行现有页面与 Canvas 引擎。
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = 'http://127.0.0.1:43913';
const output = process.argv[2] || 'evidence/load-tests/render';
const percentile = (a, q) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))] : null;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const infoSession = await browser.newBrowserCDPSession();
const info = await infoSession.send('SystemInfo.getInfo').catch(() => null);
const results = [];
const profiles = [
  { name: 'desktop-ai64', count: 64, ai: true, width: 1280, height: 900, cpu: 1, repeats: 2 },
  { name: 'desktop-ai80', count: 80, ai: true, width: 1280, height: 900, cpu: 1, repeats: 2 },
  { name: 'mobile-ai80-cpu4', count: 80, ai: true, width: 390, height: 844, cpu: 4, repeats: 1 },
  { name: 'desktop-empty', count: 0, width: 1280, height: 900, cpu: 1, repeats: 1 },
  { name: 'desktop-80', count: 80, width: 1280, height: 900, cpu: 1, repeats: 3 },
  { name: 'desktop-300-hypothetical', count: 300, width: 1280, height: 900, cpu: 1, repeats: 1 },
  { name: 'desktop-1000-hypothetical', count: 1000, width: 1280, height: 900, cpu: 1, repeats: 3 },
  { name: 'desktop-80-burst800-events', count: 80, burst: 800, width: 1280, height: 900, cpu: 1, repeats: 1 },
  { name: 'mobile-80-cpu4', count: 80, width: 390, height: 844, cpu: 4, repeats: 3 },
  { name: 'desktop-1600-hypothetical', count: 1600, width: 1280, height: 900, cpu: 1, repeats: 3 },
  { name: 'mobile-1600-cpu4-hypothetical', count: 1600, width: 390, height: 844, cpu: 4, repeats: 3 }
];
try {
  const selected = process.env.RENDER_PROFILE?.split(',');
  for (const profile of profiles.filter(p => !selected || selected.includes(p.name))) {
    const response = await fetch(`${base}/__load/render?count=${profile.ai ? 80 : profile.count}`);
    const snapshot = await response.json();
    if (profile.ai) {
      snapshot.participants = snapshot.participants.slice(0, profile.count);
      snapshot.participants.forEach((p, index) => { p.avatar = { ...p.avatar, useAiSprite: true, aiSpriteUrl: `/functions/v1/app/venue/generated/img_load${index}.png` }; });
      snapshot.venue.totalActiveCount = profile.count;
      snapshot.venue.realActiveCount = profile.count;
    }
    assert.equal(snapshot.participants.length, profile.count);
    const burstEvents = [];
    if (profile.burst) {
      const all = await (await fetch(base + '/__load/render?count=1000')).json();
      snapshot.participants = all.participants.slice(0, 80);
      for (let i = 80; i < 80 + profile.burst; i++) {
        const entry = all.participants[i];
        burstEvents.push({ type: 'participant_expired', data: { entryId: all.participants[i - 80].entryId } });
        burstEvents.push({ type: 'participant_entered', data: { entry, feedItem: entry } });
      }
    }
    for (let repeat = 1; repeat <= profile.repeats; repeat++) {
      const context = await browser.newContext({ viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/functions/v1/app/venue/session', route => route.fulfill({ json: { guestId: 'load-person-999' } }));
      await page.route('**/functions/v1/app/venue/state**', route => route.fulfill({ json: snapshot }));
      await page.route('**/functions/v1/app/venue/generated/**', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="white"/><circle cx="512" cy="400" r="180" fill="#ffd391"/><rect x="320" y="550" width="384" height="700" fill="#299de0"/></svg>' }));
      let burstSent = false;
      await page.route('**/functions/v1/app/venue/events**', route => {
        const events = burstSent ? [] : burstEvents;
        burstSent = true;
        return route.fulfill({ json: { cursor: burstEvents.length, events, venue: snapshot.venue, reset: null } });
      });
      await page.addInitScript(() => {
        let seed = 1234567;
        Math.random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
        const original = window.requestAnimationFrame.bind(window);
        const stats = window.__renderBench = { gaps: [], costs: [], longTasks: [], imageLoads: 0, frames: 0, previous: 0, reset() { this.gaps = []; this.costs = []; this.frames = 0; this.previous = 0; this.imageLoads = 0; } };
        const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        Object.defineProperty(HTMLImageElement.prototype, 'src', { ...descriptor, set(value) { if (String(value).includes('/generated/')) stats.imageLoads++; descriptor.set.call(this, value); } });
        new PerformanceObserver(list => { for (const entry of list.getEntries()) stats.longTasks.push(entry.duration); }).observe({ type: 'longtask', buffered: true });
        window.requestAnimationFrame = callback => original(timestamp => {
          const start = performance.now();
          if (stats.previous) stats.gaps.push(timestamp - stats.previous);
          stats.previous = timestamp;
          callback(timestamp);
          stats.costs.push(performance.now() - start);
          stats.frames++;
        });
      });
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      if (profile.cpu !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
      await page.goto(base + '/screen.html', { waitUntil: profile.ai ? 'domcontentloaded' : 'networkidle' });
      await page.waitForTimeout(2000);
      await cdp.send('HeapProfiler.collectGarbage');
      const before = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
      await page.evaluate(() => window.__renderBench.reset());
      const begin = performance.now();
      await page.waitForTimeout(8000);
      const duration = performance.now() - begin;
      const stats = await page.evaluate(() => ({ gaps: window.__renderBench.gaps, costs: window.__renderBench.costs, frames: window.__renderBench.frames, imageLoads: window.__renderBench.imageLoads, longTasks: window.__renderBench.longTasks, queueText: document.querySelector('#spotlightQueuePill')?.textContent || '', hidden: document.hidden, counter: document.querySelector('#crowdCounter').textContent }));
      const after = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
      const record = { profile: profile.name, count: profile.count, repeat, durationMs: duration, frames: stats.frames, fps: stats.frames * 1000 / duration,
        frameGapP50Ms: percentile(stats.gaps, .5), frameGapP95Ms: percentile(stats.gaps, .95), frameGapP99Ms: percentile(stats.gaps, .99),
        callbackP95Ms: percentile(stats.costs, .95), longFramePercent: stats.gaps.filter(x => x > 34).length / Math.max(1, stats.gaps.length) * 100,
        heapMiB: after.JSHeapUsedSize / 1048576, heapGrowthMiB: (after.JSHeapUsedSize - before.JSHeapUsedSize) / 1048576,
        rendererTaskTimeMs: (after.TaskDuration - before.TaskDuration) * 1000, aiImageLoads: stats.imageLoads, initialMaxLongTaskMs: Math.max(0, ...stats.longTasks), queueText: stats.queueText, hidden: stats.hidden, counter: stats.counter, errors };
      assert.equal(stats.hidden, false);
      assert.ok(stats.frames > 0);
      assert.equal(errors.length, 0);
      results.push(record);
      console.log(JSON.stringify(record));
      await writeFile(path.join(output, 'samples.json'), JSON.stringify({ complete: false, results }, null, 2));
      if (repeat === 1) {
        try { await page.screenshot({ path: path.join(output, profile.name + '.png'), timeout: 3000 }); }
        catch (error) { record.screenshotError = String(error.message).split('\n')[0]; console.log(JSON.stringify({ profile: profile.name, screenshotError: record.screenshotError })); }
      }
      await context.close();
    }
  }
} finally { await browser.close(); }
const report = { at: new Date().toISOString(), browser: browser.version(), viewportDpr: 2,
  methodology: '单独真实Chrome页面，2秒预热、8秒采样；CPU4为桌面节流模拟，不能代替真实手机；300/1000角色绕过生产80人上限，仅为假想渲染探测；截图在采样后捕获。AI样本为1024x1536合成SVG，经真实AI裁切代码处理；路由拦截禁用HTTP缓存，imageLoads统计Image.src赋值次数，不等于生产网络请求数。',
  gpu: info?.gpu ? { devices: info.gpu.devices.map(d => ({ deviceString: d.deviceString, vendorString: d.vendorString })), featureStatus: info.gpu.featureStatus } : null,
  results };
await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
console.log('REPORT ' + path.join(output, 'result.json'));
