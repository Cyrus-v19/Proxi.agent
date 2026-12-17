import assert from 'node:assert/strict';
import { needBase, oldModule } from './baseline.mjs';
const oldAgent = await oldModule('api/agent.js');
import { store, ttls, state } from '@vercel/kv';
import newAgent from '../api/agent.js';
import { parseWaitSeconds, cooldownSeconds, getCooling, setCooling } from '../lib/cooldown.js';

const results = [];
const test = async (name, fn) => { try { await fn(); results.push([name, 'PASS']); } catch (e) { results.push([name, e?.skip ? 'SKIP' : 'FAIL: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')]); } };
const choice = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }] });
const tc = (name, args, id = 'c1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const RL14 = { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for model openai/gpt-oss-120b: Limit 8000, Used 7900. Please try again in 14.2s.' } };
const RLGEM = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded. Please retry in 35.5s.' } };
const OWNER = 777;

// script: { groq:[...], nvidia:[...], gemini:[...] }; 'HANG' = never answers until aborted; undefined queue entry throws
async function run(agent, { body = {}, script = {}, env = {}, keepStore = false, setup } = {}) {
  if (!keepStore) { store.clear(); ttls.clear(); }
  state.fail = false; state.hang = false; state.calls.length = 0;
  for (const k of ['NVIDIA_API_KEY', 'GEMINI_API_KEY', 'SERPER_API_KEY']) delete process.env[k];
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', DAILY_CHAT_ID: String(OWNER), LLM_TIMEOUT_MS: '300' }, env);
  for (const [k, v] of Object.entries(env)) if (v === null) delete process.env[k];
  if (setup) await setup();
  const queues = { groq: [...(script.groq || [])], nvidia: [...(script.nvidia || [])], gemini: [...(script.gemini || [])] };
  const reqs = { groq: [], nvidia: [], gemini: [] };
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('api.groq.com/openai/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'vision-x', active: true, input_modalities: ['image'], supported_features: ['tools'] }] }) };
    const which = url.includes('api.groq.com/openai/v1/chat') ? 'groq' : url.includes('nvidia.com') ? 'nvidia' : url.includes('generativelanguage') ? 'gemini' : null;
    if (!which) throw new Error('unrouted ' + url);
    reqs[which].push(JSON.parse(opts.body));
    const next = queues[which].shift();
    if (next === undefined) throw new Error('no scripted response left for ' + which);
    if (next === 'HANG') return new Promise((_, rej) => opts.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }));
    return { ok: true, status: 200, json: async () => next, text: async () => JSON.stringify(next) };
  };
  const out = { code: 200, body: null, reqs };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  const t0 = Date.now();
  await agent({ method: 'POST', headers: { 'x-proxi-secret': 'pxr-8k2m9qzt4v-default' }, body: { message: 'hi', history: [], chatId: OWNER, ...body } }, res);
  out.ms = Date.now() - t0;
  out.n = { groq: reqs.groq.length, nvidia: reqs.nvidia.length, gemini: reqs.gemini.length };
  return out;
}

// ------------------------------------------------------------------ unit: helpers
await test('parseWaitSeconds: seconds, ms, minutes+seconds, hours, none', () => {
  assert.equal(parseWaitSeconds('Please try again in 14.2s.'), 14.2);
  assert.equal(parseWaitSeconds('try again in 820ms'), 0.82);
  assert.equal(parseWaitSeconds('Please try again in 2m3.5s'), 123.5);
  assert.equal(parseWaitSeconds('try again in 1h2m'), 3720);
  assert.equal(parseWaitSeconds('Quota exceeded. Please retry in 35.5s.'), 35.5);
  assert.equal(parseWaitSeconds('no hint here'), null); assert.equal(parseWaitSeconds(undefined), null);
});
await test('cooldownSeconds: groq limit uses its own wait; caps; defaults; timeouts; non-limits are 0', () => {
  assert.equal(cooldownSeconds('groq', RL14.error), 15);
  assert.equal(cooldownSeconds('groq', { code: 'rate_limit_exceeded', message: 'try again in 20m' }), 300, 'capped at 5 min');
  assert.equal(cooldownSeconds('groq', { code: 'rate_limit_exceeded', message: 'try again in 100ms' }), 5, 'floor of 5s');
  assert.equal(cooldownSeconds('groq', { code: 429, message: 'slow down' }), 20);
  assert.equal(cooldownSeconds('nvidia', { code: 429, message: 'x' }), 60);
  assert.equal(cooldownSeconds('gemini', RLGEM.error), 36);
  assert.equal(cooldownSeconds('nvidia', { code: 'timeout' }), 180); assert.equal(cooldownSeconds('groq', { code: 'timeout' }), 60);
  for (const e of [{ code: 'tool_use_failed' }, { code: 503 }, { code: 400, message: 'bad' }, { message: 'network' }, null, undefined]) assert.equal(cooldownSeconds('groq', e), 0);
  assert.equal(cooldownSeconds('nvidia-vision', { code: 'timeout' }), 0, 'vision path never cools');
});
await test('getCooling / setCooling: round trip with ttl', async () => {
  store.clear(); ttls.clear(); state.fail = false; state.hang = false;
  await setCooling('nvidia', 90);
  assert.deepEqual(await getCooling(['groq', 'nvidia', 'gemini']), { groq: false, nvidia: true, gemini: false });
  assert.equal(ttls.get('cool:nvidia'), 90);
  await setCooling('groq', 0); assert.ok(!store.has('cool:groq'), 'zero seconds writes nothing');
});
await test('getCooling fails OPEN when Redis is down', async () => {
  state.fail = true; const r = await getCooling(['groq', 'nvidia']); state.fail = false;
  assert.deepEqual(r, { groq: false, nvidia: false });
});
await test('getCooling fails OPEN (within ~1.5s) when Redis hangs; setCooling does not hang either', async () => {
  state.hang = true; const t0 = Date.now();
  const r = await getCooling(['groq']); await setCooling('groq', 30); const dt = Date.now() - t0; state.hang = false;
  assert.deepEqual(r, { groq: false }); assert.ok(dt < 3500, 'took ' + dt);
});

// ------------------------------------------------------------------ agent chain
await test('healthy path: Groq answers, nothing else called, no cooldown written', async () => {
  const o = await run(newAgent, { script: { groq: [choice('hello')] } });
  assert.equal(o.body.reply, 'hello'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 0 });
  assert.ok(![...store.keys()].some(k => k.startsWith('cool:')));
});
await test('DIFFERENTIAL: healthy path sends Groq the exact same payload as the pushed version', async () => { needBase();
  const a = await run(oldAgent, { script: { groq: [choice('x')] } });
  const b = await run(newAgent, { script: { groq: [choice('x')] } });
  assert.equal(JSON.stringify(a.reqs.groq[0]), JSON.stringify(b.reqs.groq[0])); assert.equal(a.body.reply, b.body.reply);
});
await test('Groq limit -> NVIDIA answers; cool:groq stored for the time Groq asked (15s)', async () => {
  const o = await run(newAgent, { script: { groq: [RL14], nvidia: [choice('from nvidia')] } });
  assert.equal(o.body.reply, 'from nvidia'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 });
  assert.equal(ttls.get('cool:groq'), 15);
});
await test('NEXT message while Groq cools: Groq is skipped (0 calls) and NVIDIA answers directly', async () => {
  await run(newAgent, { script: { groq: [RL14], nvidia: [choice('first')] } });
  const o = await run(newAgent, { keepStore: true, script: { nvidia: [choice('second')] } });
  assert.equal(o.body.reply, 'second'); assert.deepEqual(o.n, { groq: 0, nvidia: 1, gemini: 0 });
});
await test('NVIDIA hangs -> Gemini answers; cool:nvidia = 180s; next message goes straight to Gemini (no 20s wait)', async () => {
  const o = await run(newAgent, { script: { groq: [RL14], nvidia: ['HANG'], gemini: [choice('from gemini')] } });
  assert.equal(o.body.reply, 'from gemini'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 1 }); assert.equal(ttls.get('cool:nvidia'), 180);
  const o2 = await run(newAgent, { keepStore: true, script: { gemini: [choice('fast')] } });
  assert.equal(o2.body.reply, 'fast'); assert.deepEqual(o2.n, { groq: 0, nvidia: 0, gemini: 1 });
});
await test('Groq cooling + NVIDIA healthy but only NVIDIA key set: starts on NVIDIA', async () => {
  await run(newAgent, { script: { groq: [RL14], nvidia: [choice('a')] }, env: { GEMINI_API_KEY: null } });
  const o = await run(newAgent, { keepStore: true, env: { GEMINI_API_KEY: null }, script: { nvidia: [choice('b')] } });
  assert.equal(o.body.reply, 'b'); assert.deepEqual(o.n, { groq: 0, nvidia: 1, gemini: 0 });
});
await test('Groq limited while NVIDIA is cooling: skips NVIDIA, goes to Gemini (saves the hang)', async () => {
  const o = await run(newAgent, { setup: () => setCooling('nvidia', 100), script: { groq: [RL14], gemini: [choice('g')] } });
  assert.equal(o.body.reply, 'g'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 1 });
});
await test('EVERYTHING cooling: nothing is skipped — tries Groq first like before', async () => {
  const o = await run(newAgent, { setup: async () => { for (const n of ['groq', 'nvidia', 'gemini']) await setCooling(n, 100); }, script: { groq: [choice('groq is fine now')] } });
  assert.equal(o.body.reply, 'groq is fine now'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 0 });
});
await test('Groq + NVIDIA cooling + Gemini answers directly; on a tool round-trip stays on Gemini', async () => {
  const o = await run(newAgent, { setup: async () => { await setCooling('groq', 100); await setCooling('nvidia', 100); },
    script: { gemini: [choice(null, [tc('get_current_datetime', {})]), choice('it is time')] } });
  assert.equal(o.body.reply, 'it is time'); assert.deepEqual(o.n, { groq: 0, nvidia: 0, gemini: 2 });
});
await test('all three limited: user gets the friendly limit message and all three are cooled', async () => {
  const o = await run(newAgent, { script: { groq: [RL14], nvidia: [{ error: { code: 429, message: 'nvidia busy' } }], gemini: [RLGEM] } });
  assert.ok(/free-tier limit/.test(o.body.reply), o.body.reply);
  assert.ok(store.has('cool:groq') && store.has('cool:nvidia') && store.has('cool:gemini'));
  assert.equal(ttls.get('cool:gemini'), 36);
});
await test('Groq hangs (timeout) -> escalates and cools Groq 60s', async () => {
  const o = await run(newAgent, { script: { groq: ['HANG'], nvidia: [choice('n')] } });
  assert.equal(o.body.reply, 'n'); assert.equal(ttls.get('cool:groq'), 60);
});
await test('non-limit errors (tool_use_failed, 503) do NOT start a cooldown', async () => {
  await run(newAgent, { script: { groq: [{ error: { code: 'tool_use_failed', message: 'bad' } }, choice('recovered')] } });
  assert.ok(![...store.keys()].some(k => k.startsWith('cool:')));
  await run(newAgent, { script: { groq: [choice(null, [tc('get_current_datetime', {})]), { error: { code: 503, message: 'overloaded' } }, { error: { code: 503, message: 'overloaded' } }] } });
  assert.ok(![...store.keys()].some(k => k.startsWith('cool:')));
});
await test('Redis DOWN: chain still works exactly as before (Groq first, fallback on limit)', async () => {
  const o = await run(newAgent, { setup: () => { state.fail = true; }, script: { groq: [RL14], nvidia: [choice('n')] } });
  assert.equal(o.body.reply, 'n'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 });
});
await test('Redis HANGS: request still completes (cooldown lookup gives up after ~1.5s)', async () => {
  const o = await run(newAgent, { setup: () => { state.hang = true; }, script: { groq: [choice('ok despite hang')] } });
  state.hang = false;
  assert.equal(o.body.reply, 'ok despite hang'); assert.ok(o.ms < 5000, 'took ' + o.ms);
});
await test('PHOTO: describing the photo ignores cooldowns; the answer step then skips the cooling provider', async () => {
  const o = await run(newAgent, { body: { imageBase64: 'AAAA' }, setup: async () => { await setCooling('groq', 100); }, script: { groq: [choice('a brown box')], nvidia: [choice('final answer')] } });
  assert.equal(o.body.reply, 'final answer'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 });
  assert.equal(o.reqs.groq[0].model, 'vision-x');
});
await test('PHOTO, Groq limited on the answer step: escalates to the NVIDIA TEXT model (not kimi)', async () => {
  const o = await run(newAgent, { body: { imageBase64: 'AAAA' }, script: { groq: [choice('a brown box'), RL14], nvidia: [choice('nvidia answer')] } });
  assert.equal(o.body.reply, 'nvidia answer'); assert.equal(o.reqs.nvidia[0].model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
});
await test('DIFFERENTIAL: failure sequence gives the same reply as the pushed version (Groq limit -> NVIDIA)', async () => { needBase();
  const a = await run(oldAgent, { script: { groq: [RL14], nvidia: [choice('same')] } });
  const b = await run(newAgent, { script: { groq: [RL14], nvidia: [choice('same')] } });
  assert.equal(a.body.reply, b.body.reply);
});

// ------------------------------------------------------------------ Groq short-wait retry
const RLs = sec => ({ error: { code: 'rate_limit_exceeded', message: `Rate limit reached for model openai/gpt-oss-120b on tokens per minute (TPM): Limit 8000, Used 3115, Requested 5455. Please try again in ${sec}s.` } });
await test('GROQ WAIT: a 0.2s limit -> waits, asks Groq AGAIN, Groq answers; NVIDIA/Gemini never touched, nothing logged, no cooldown', async () => {
  const o = await run(newAgent, { script: { groq: [RLs(0.2), choice('groq answered after a short wait')] } });
  assert.equal(o.body.reply, 'groq answered after a short wait'); assert.deepEqual(o.n, { groq: 2, nvidia: 0, gemini: 0 });
  assert.ok(o.ms >= 550, 'did not wait: ' + o.ms);
  assert.ok(![...store.keys()].some(k => k.startsWith('cool:')));
  assert.equal((store.get('errorlog') || []).length, 0, 'an absorbed limit should not be logged');
});
await test('GROQ WAIT: the retry also limited -> logged, Groq cooled, chain moves on to NVIDIA (Groq asked exactly twice)', async () => {
  const o = await run(newAgent, { script: { groq: [RLs(0.2), RLs(0.2)], nvidia: [choice('nvidia')] } });
  assert.equal(o.body.reply, 'nvidia'); assert.deepEqual(o.n, { groq: 2, nvidia: 1, gemini: 0 }); assert.ok(store.has('cool:groq'));
  assert.equal((store.get('errorlog') || []).length, 1);
});
await test('GROQ WAIT: a LONG wait (14s, or minutes for a daily limit) is NOT waited for: straight to the fallback', async () => {
  let o = await run(newAgent, { script: { groq: [RLs(14.2)], nvidia: [choice('n')] } });
  assert.equal(o.body.reply, 'n'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 }); assert.ok(o.ms < 500, 'waited ' + o.ms);
  o = await run(newAgent, { script: { groq: [{ error: { code: 'rate_limit_exceeded', message: 'tokens per day (TPD): Limit 200000. Please try again in 12m3.5s.' } }], nvidia: [choice('n2')] } });
  assert.equal(o.body.reply, 'n2'); assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 }); assert.equal(ttls.get('cool:groq'), 300);
});
await test('GROQ WAIT: only for a parsable per-minute limit; 503 and "no wait given" go straight to the normal path', async () => {
  let o = await run(newAgent, { script: { groq: [{ error: { code: 'rate_limit_exceeded', message: 'slow down' }, }], nvidia: [choice('n')] } });
  assert.deepEqual(o.n, { groq: 1, nvidia: 1, gemini: 0 });
  o = await run(newAgent, { script: { groq: [{ error: { code: 503, message: 'overloaded, try again in 1s' }, }, { error: { code: 503, message: 'x' } }] } });
  assert.equal(o.n.nvidia, 0, 'a 503 is not a rate limit, so no escalation: ' + JSON.stringify(o.n)); assert.ok(o.ms < 500);
});
await test('GROQ WAIT: at most 2 waits per reply (the 3rd limit goes to the fallback without waiting)', async () => {
  const dt = n => choice(null, [tc('get_current_datetime', {}, 'c' + n)]);
  const o = await run(newAgent, { script: { groq: [dt(1), RLs(0.1), dt(2), RLs(0.1), dt(3), RLs(0.1)], nvidia: [choice('end')] } });
  assert.equal(o.body.reply, 'end'); assert.deepEqual(o.n, { groq: 6, nvidia: 1, gemini: 0 });
});
await test('GROQ WAIT: the tool_use_failed retry and Gemini 503 retry still behave (no interference)', async () => {
  const o = await run(newAgent, { script: { groq: [{ error: { code: 'tool_use_failed', message: 'bad' } }, choice('fine')] } });
  assert.equal(o.body.reply, 'fine'); assert.deepEqual(o.n, { groq: 2, nvidia: 0, gemini: 0 });
});

const failed = results.filter(r => r[1] !== 'PASS' && r[1] !== 'SKIP');
for (const r of results) console.log((r[1] === 'PASS' || r[1] === 'SKIP') ? r[1] + ' ' + r[0] : 'FAIL ' + r[0] + '\n      ' + r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed (${results.filter(r => r[1] === 'SKIP').length} skipped)`);
process.exit(failed.length ? 1 : 0);
