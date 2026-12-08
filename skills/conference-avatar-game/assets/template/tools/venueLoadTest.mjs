// 千人页面负载：本机可混合写入；线上模式严格只读并带自动停止阈值。
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { requestEntry } from '../referenceSite/public/js/entryRequest.mjs';
const mode = process.argv[2] || 'local';
const base = process.argv[3] || 'http://127.0.0.1:43913';
const output = process.argv[4] || `evidence/load-tests/${mode}.json`;
const local = ['127.0.0.1', 'localhost'].includes(new URL(base).hostname);
if (!['local', 'mixed', 'startup', 'admission', 'live'].includes(mode) || (mode !== 'live' && !local)) throw Error('本机写入压测仅允许回环地址');
const allowedHost = String(process.env.LOADTEST_ALLOWED_HOST || '').trim();
if (mode === 'live' && (!allowedHost || new URL(base).hostname !== allowedHost)) {
  throw Error('线上压测必须显式设置 LOADTEST_ALLOWED_HOST 与目标域名匹配');
}
const api = base + '/functions/v1/app/venue';
const PEOPLE = Number(process.env.VENUE_PEOPLE || 1600);
const cookie = index => `qoder_venue_session=${(index + 1).toString(16).padStart(64, '0')}`;
const percentile = (items, q) => items.length ? [...items].sort((a, b) => a - b)[Math.min(items.length - 1, Math.floor(items.length * q))] : null;
const json = async (url, data) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(data) });
  if (!r.ok) throw Error(`夹具配置失败 ${r.status}`);
  return r.json();
};
let stopReason = null;
async function runPhase({ name, rps, seconds, mixed = false, moveRps = 20, burst = false, readBurstPath = null, total = PEOPLE, concurrency = 32 }) {
  const latencies = [], errors = {}, recent = [], cursors = Array(PEOPLE).fill(0), byEndpoint = {};
  let moveIndex = 0, httpRequests = 0, rawConflicts = 0;
  let started = 0, finished = 0, ok = 0, bytes = 0, skipped = 0, scheduled = 0, peak = 0;
  const pending = new Set();
  const begin = performance.now();
  async function request(index) {
    const began = performance.now();
    const uid = index % PEOPLE;
    const write = (!readBurstPath && burst) || (mixed && Math.floor((index + 1) * moveRps / rps) > Math.floor(index * moveRps / rps));
    if (write && !local) throw Error('禁止线上写入压测');
    const kind = readBurstPath ? (readBurstPath === '/session' ? 'session' : 'snapshot') : burst ? 'enter' : write ? 'move' : 'events';
    const counter = byEndpoint[kind] ||= { started: 0, successful: 0, errors: 0 };
    counter.started++;
    let endpoint = `/events?after=${cursors[uid]}`, options = {};
    if (readBurstPath) {
      endpoint = readBurstPath;
      options = readBurstPath === '/session' ? {} : { headers: { cookie: cookie(index) } };
    } else if (burst) {
      endpoint = '/enter';
      options = { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie: cookie(index) }, body: JSON.stringify({ nickname: `压测嘉宾${index}`, avatar: { face: 'face-03', hair: 'hair-03', body: 'body-03', accessories: [] }, requestId: `burst-${index}` }) };
    } else if (write) {
      endpoint = '/move';
      options = { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie: cookie(PEOPLE - 80 + (moveIndex++ % 80)) }, body: JSON.stringify({ x: 0.2 + (index % 60) / 100, y: 0.7 }) };
    }
    try {
      let response;
      if (burst && !readBurstPath) {
        const result = await requestEntry(JSON.parse(options.body), { request: async (_url, init) => {
          httpRequests++;
          const value = await fetch(api + endpoint, { ...init, headers: options.headers, signal: AbortSignal.timeout(15000) });
          if (value.status === 409 && (await value.clone().json()).code === 'write_conflict') rawConflicts++;
          return value;
        } });
        response = new Response(JSON.stringify(result.data), { status: result.response.status });
      } else {
        httpRequests++;
        response = await fetch(api + endpoint, { ...options, signal: AbortSignal.timeout(mode === 'live' ? 6000 : 15000) });
      }
      const body = await response.text(); bytes += Buffer.byteLength(body);
      const data = JSON.parse(body);
      if (response.ok) { ok++; counter.successful++; if (Number.isInteger(data.cursor) || typeof data.cursor === 'string') cursors[uid] = data.cursor; }
      else { counter.errors++; errors[`${response.status}:${data.code || 'unknown'}`] = (errors[`${response.status}:${data.code || 'unknown'}`] || 0) + 1; }
      recent.push(response.ok);
    } catch (error) {
      counter.errors++;
      const key = error.name || 'transport'; errors[key] = (errors[key] || 0) + 1; recent.push(false);
    }
    const elapsed = performance.now() - began;
    latencies.push(elapsed); finished++;
    if (recent.length > 50) recent.shift();
    if (mode === 'live' && !stopReason) {
      if (recent.filter(x => !x).length >= 3) stopReason = '最近50次请求中至少3次失败';
      else if (latencies.length >= 20 && percentile(latencies.slice(-50), 0.95) > 1500) stopReason = '最近请求P95超过1500ms';
    }
  }
  function launch(index) {
    started++;
    const work = request(index).finally(() => pending.delete(work));
    pending.add(work); peak = Math.max(peak, pending.size);
    return work;
  }
  if (burst) {
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) { const index = next++; await launch(index); } }));
    scheduled = total;
  } else {
    await new Promise(resolve => {
      const timer = setInterval(() => {
        const elapsed = performance.now() - begin;
        const target = Math.min(Math.floor(elapsed * rps / 1000), Math.floor(seconds * rps));
        while (scheduled < target && !stopReason) {
          const index = scheduled++;
          if (pending.size >= 128) { skipped++; continue; }
          launch(index);
        }
        if (elapsed >= seconds * 1000 || stopReason) { clearInterval(timer); resolve(); }
      }, 20);
    });
    await Promise.all(pending);
  }
  const elapsedSeconds = (performance.now() - begin) / 1000;
  const result = { name, offeredRps: rps || null, durationSeconds: elapsedSeconds, scheduled, started, finished, successful: ok,
    httpRequests, rawConflicts, admissionPolicy: burst && !readBurstPath ? '与浏览器一致：明确未提交的冲突最多重试一次' : null,
    achievedRps: ok / elapsedSeconds, errors, byEndpoint, skipped, peakInFlight: peak, p50Ms: percentile(latencies, .5), p95Ms: percentile(latencies, .95), p99Ms: percentile(latencies, .99),
    decodedMiB: bytes / 1048576, averageResponseBytes: finished ? bytes / finished : 0, stopReason };
  assert.equal(finished, started, '已启动请求必须全部归档');
  assert.equal(ok + Object.values(errors).reduce((sum, count) => sum + count, 0), finished, '成功与失败计数必须守恒');
  if (local) {
    result.server = await (await fetch(base + '/__load/status')).json();
    assert.ok(result.server.activePeople <= 80, '压测不得绕过真实入场人数限制');
    if (burst && !readBurstPath) assert.equal(result.server.totalEntries + (result.server.queuedPeople || 0), ok, '已确认入场与排队之和必须与成功总数一致');
  }
  console.log(JSON.stringify(result));
  return result;
}
const report = { startedAt: new Date().toISOString(), mode, base, machine: { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length, memoryGiB: os.totalmem() / 1073741824, node: process.version }, interpretation: '线上为单机单IP只读负载；本机数据库是内存夹具，延迟为每次数据库操作注入值，不代表生产数据库。decodedMiB为解码后响应正文。', phases: [] };
if (mode === 'local') {
  for (const latency of [0, 10, 30]) {
    await json(base + '/__load/reset', { people: PEOPLE, latency });
    report.phases.push(await runPhase({ name: `${PEOPLE}-viewers-db-${latency}ms`, rps: Math.round(PEOPLE / 4), seconds: 12 }));
  }
  await json(base + '/__load/reset', { people: PEOPLE, latency: 10 });
  report.phases.push(await runPhase({ name: `${PEOPLE}-viewers-plus-20-moves-per-second-db-10ms`, rps: PEOPLE / 4 + 20, seconds: 15, mixed: true }));
  await json(base + '/__load/reset', { people: 0, latency: 10 });
  report.phases.push(await runPhase({ name: `${PEOPLE}-entries-32-concurrent-db-10ms`, burst: true, concurrency: 32 }));
} else if (mode === 'admission') {
  await json(base + '/__load/reset', { people: 0, latency: 10 });
  report.phases.push(await runPhase({ name: `${PEOPLE}-entries-32-concurrent-db-10ms`, burst: true, concurrency: 32 }));
} else if (mode === 'startup') {
  await json(base + '/__load/reset', { people: PEOPLE, latency: 10 });
  report.phases.push(await runPhase({ name: `${PEOPLE}-anonymous-session-bootstrap-db-10ms`, burst: true, readBurstPath: '/session' }));
  await json(base + '/__load/metrics/reset', {});
  report.phases.push(await runPhase({ name: `${PEOPLE}-initial-snapshots-db-10ms`, burst: true, readBurstPath: '/state?guestId=me' }));
} else if (mode === 'mixed') {
  for (const viewers of [100, 500, 1600]) {
    await json(base + '/__load/reset', { people: PEOPLE, latency: 10 });
    report.phases.push(await runPhase({ name: `${viewers}-viewers-plus-20-moves-per-second-db-10ms`, rps: viewers / 4 + 20, seconds: 15, mixed: true }));
  }
} else {
  for (const [rps, seconds] of [[1, 5], [5, 5], [10, 8], [25, 8], [50, 10], [100, 10], [250, 12]]) {
    report.phases.push(await runPhase({ name: `live-read-only-${rps}rps`, rps, seconds }));
    if (stopReason) break;
  }
}
report.finishedAt = new Date().toISOString();
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2));
console.log('REPORT ' + output);
