import assert from 'node:assert/strict';
import { needBase, oldModule } from './baseline.mjs';
const oldHandler = await oldModule('api/cron/health-check.js');
import { store, state } from '@vercel/kv';
import handler from '../api/cron/health-check.js';
import { classify, checkHealth } from '../lib/health.js';

const results = [];
const test = async (name, fn) => { try { await fn(); results.push([name, 'PASS']); } catch (e) { results.push([name, e?.skip ? 'SKIP' : 'FAIL: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')]); } };
const okBody = { choices: [{ message: { content: 'pong' } }] };

async function runCheck(h, behaviour) {
  store.clear(); state.fail = false; state.hang = false;
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ' });
  delete process.env.DAILY_CHAT_ID; delete process.env.CRON_SECRET;
  const timeouts = [];
  globalThis.fetch = async (url, opts = {}) => {
    const which = url.includes('groq.com') ? 'groq' : url.includes('nvidia.com') ? 'nvidia' : url.includes('generativelanguage') ? 'gemini' : url.includes('api.telegram.org') ? 'telegram' : null;
    if (!which) throw new Error('unrouted ' + url);
    const b = behaviour[which];
    if (b === 'abort') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    if (b === '429') return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit' } }) };
    if (which === 'telegram') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    return { ok: true, status: 200, json: async () => okBody };
  };
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await h({ method: 'GET', headers: {}, query: {} }, res);
  out.log = (store.get('errorlog') || []).map(x => JSON.parse(x));
  return out;
}

await test('classify: timeout detail now says 9s (was 6s)', () => {
  const r = classify({ network: true, aborted: true, ms: 9000 });
  assert.equal(r.status, 'degraded'); assert.equal(r.detail, 'timed out after 9s');
});
await test('everything healthy: no log entries, healthy true', async () => {
  const o = await runCheck(handler, {});
  assert.equal(o.body.healthy, true); assert.equal(o.log.length, 0);
});
await test('Groq rate-limited: NOT written to the error log any more, still shown in the health result, not an alert', async () => {
  const o = await runCheck(handler, { groq: '429' });
  assert.equal(o.log.filter(e => e.source === 'health:groq').length, 0);
  assert.equal(o.body.providers.groq.status, 'limited'); assert.equal(o.body.healthy, true);
  assert.ok(store.get('health:last'), 'saved result still has it');
});
await test('DIFFERENTIAL: the pushed version DID log the 429 (proves the change is the cause)', async () => { needBase();
  const o = await runCheck(oldHandler, { groq: '429' });
  assert.equal(o.log.filter(e => e.source === 'health:groq').length, 1);
});
await test('NVIDIA timing out once: shown in the health result, NOT logged yet (a blip), not an alert', async () => {
  const o = await runCheck(handler, { nvidia: 'abort' });
  assert.equal(o.log.filter(x => x.source === 'health:nvidia').length, 0);
  assert.equal(o.body.providers.nvidia.status, 'degraded'); assert.ok(o.body.providers.nvidia.detail.includes('timed out after 9s'));
  assert.equal(o.body.healthy, true);
});
// Runs the check several times in a row WITHOUT wiping Redis in between (and past the 60s result cache).
async function runSeries(behaviours) {
  let log = [];
  for (const b of behaviours) {
    // restore state that survives between hourly runs, drop the 60s result cache
    const o = await runCheckKeeping(handler, b);
    log = o.log;
  }
  return log.filter(e => e.source.startsWith('health:'));
}
async function runCheckKeeping(h, behaviour) {
  const out = await (async () => {
    // same as runCheck but without clearing the store
    Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ' });
    delete process.env.DAILY_CHAT_ID; delete process.env.CRON_SECRET;
    state.fail = false; state.hang = false; store.delete('health:last');
    globalThis.fetch = async (url) => {
      const which = url.includes('groq.com') ? 'groq' : url.includes('nvidia.com') ? 'nvidia' : url.includes('generativelanguage') ? 'gemini' : url.includes('api.telegram.org') ? 'telegram' : null;
      if (!which) throw new Error('unrouted ' + url);
      const b = behaviour[which];
      if (b === 'abort') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      if (b === '503') return { ok: false, status: 503, json: async () => ({ error: { message: 'high demand' } }) };
      if (b === '401') return { ok: false, status: 401, json: async () => ({ error: { message: 'bad key' } }) };
      if (which === 'telegram') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return { ok: true, status: 200, json: async () => okBody };
    };
    const o = { code: 200, body: null }; const res = { status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; } };
    await h({ method: 'GET', headers: {}, query: {} }, res);
    o.log = (store.get('errorlog') || []).map(x => JSON.parse(x));
    return o;
  })();
  return out;
}
const reset = () => { store.clear(); state.fail = false; state.hang = false; };
await test('STREAK: Gemini degraded 5 hours in a row -> exactly ONE log entry (on the 3rd), saying so', async () => {
  reset(); const gem = { gemini: 'abort' };
  const log = await runSeries([gem, gem, gem, gem, gem]);
  const e = log.filter(x => x.source === 'health:gemini');
  assert.equal(e.length, 1); assert.equal(e[0].level, 'warn'); assert.ok(e[0].message.includes('(3 checks in a row)'), e[0].message);
});
await test('STREAK: a good check in between resets the count (degraded, degraded, ok, degraded, degraded -> no entry)', async () => {
  reset(); const bad = { gemini: '503' };
  const log = await runSeries([bad, bad, {}, bad, bad]);
  assert.equal(log.filter(x => x.source === 'health:gemini').length, 0);
});
await test('STREAK: a long outage reminds once every 12 hours (15 bad checks -> entries on #3 and #15)', async () => {
  reset(); const bad = { gemini: 'abort' };
  const log = await runSeries(Array(15).fill(bad));
  const e = log.filter(x => x.source === 'health:gemini'); assert.equal(e.length, 2);
  assert.ok(e[0].message.includes('(15 checks') && e[1].message.includes('(3 checks'), JSON.stringify(e.map(x => x.message)));
});
await test('STREAK: Telegram blips are counted separately from providers; 2 in a row stays quiet', async () => {
  reset(); const bad = { telegram: 'abort' };
  const log = await runSeries([bad, bad]);
  assert.equal(log.filter(x => x.source === 'health:telegram').length, 0);
});
await test('STREAK: a genuinely DOWN provider (bad key) is still logged as an error on the FIRST check', async () => {
  reset(); const log = await runSeries([{ groq: '401' }]);
  const e = log.filter(x => x.source === 'health:groq'); assert.equal(e.length, 1); assert.equal(e[0].level, 'error');
});
await test('a provider that is genuinely DOWN (401) is still logged as an error and raises an issue', async () => {
  store.clear();
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ' });
  globalThis.fetch = async url => url.includes('groq.com') ? { ok: false, status: 401, json: async () => ({ error: { message: 'Invalid API Key' } }) } : url.includes('telegram') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200, json: async () => okBody };
  const out = {}; const res = { status() { return this; }, json(b) { out.body = b; return this; } };
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  const log = (store.get('errorlog') || []).map(x => JSON.parse(x));
  assert.equal(out.body.healthy, false); assert.ok(out.body.issues.some(i => i.startsWith('Groq')));
  assert.ok(log.some(e => e.source === 'health:groq' && e.level === 'error'));
});
await test('probe window really is 9s: a slow-but-answering NVIDIA (7s) is OK now (fake timers via short real delay is not possible, so check the constant through behaviour)', async () => {
  const t0 = Date.now(); let aborted = false;
  store.clear();
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ' });
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('nvidia.com')) return new Promise((resolve, rej) => { const t = setTimeout(() => resolve({ ok: true, status: 200, json: async () => okBody }), 7000); opts.signal.addEventListener('abort', () => { aborted = true; clearTimeout(t); const e = new Error('a'); e.name = 'AbortError'; rej(e); }); });
    return url.includes('telegram') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200, json: async () => okBody };
  };
  const h = await checkHealth();
  assert.equal(aborted, false, 'aborted a 7s answer'); assert.equal(h.providers.nvidia.status, 'ok'); assert.ok(Date.now() - t0 >= 6900);
});

const failed = results.filter(r => r[1] !== 'PASS' && r[1] !== 'SKIP');
for (const r of results) console.log((r[1] === 'PASS' || r[1] === 'SKIP') ? r[1] + ' ' + r[0].slice(0, 110) : 'FAIL ' + r[0] + '\n      ' + r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed (${results.filter(r => r[1] === 'SKIP').length} skipped)`);
process.exit(failed.length ? 1 : 0);
