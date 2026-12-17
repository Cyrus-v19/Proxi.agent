// Photo requests: NVIDIA vision failure handling, Gemini backup, unreadable provider errors.
import assert from 'node:assert/strict';
import { store, ttls, state } from '@vercel/kv';
import agent from '../api/agent.js';

const results = [];
const test = async (name, fn) => { try { await fn(); results.push([name, 'PASS']); } catch (e) { results.push([name, 'FAIL: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')]); } };
const choice = (content, tool_calls, extra = {}) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}), ...extra }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }] });
const tc = (name, args, id = 'c1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const OWNER = 777;

// script entries: a plain object = HTTP 200 body; { __status, body } = that HTTP status
async function run({ body = {}, script = {}, groqVision = false } = {}) {
  store.clear(); ttls.clear(); state.fail = false; state.hang = false; state.calls.length = 0;
  for (const k of ['NVIDIA_API_KEY', 'GEMINI_API_KEY', 'SERPER_API_KEY']) delete process.env[k];
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', DAILY_CHAT_ID: String(OWNER), LLM_TIMEOUT_MS: '300' });
  const queues = { groq: [...(script.groq || [])], nvidia: [...(script.nvidia || [])], gemini: [...(script.gemini || [])] };
  const reqs = { groq: [], nvidia: [], gemini: [] };
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('api.groq.com/openai/v1/models')) return { ok: true, status: 200, json: async () => ({ data: groqVision ? [{ id: 'vision-x', active: true, input_modalities: ['image'], supported_features: ['tools'] }] : [{ id: 'text-only', active: true, input_modalities: ['text'], supported_features: ['tools'] }] }) };
    const which = url.includes('api.groq.com/openai/v1/chat') ? 'groq' : url.includes('nvidia.com') ? 'nvidia' : url.includes('generativelanguage') ? 'gemini' : null;
    if (!which) throw new Error('unrouted ' + url);
    reqs[which].push(JSON.parse(opts.body));
    const next = queues[which].shift();
    if (next === undefined) throw new Error('no scripted response left for ' + which);
    const status = next.__status ?? 200; const b = next.__status ? next.body : next;
    return { ok: status < 400, status, json: async () => b, text: async () => JSON.stringify(b) };
  };
  const out = { body: null, reqs };
  const res = { status() { return this; }, json(b) { out.body = b; return this; } };
  await agent({ method: 'POST', headers: { 'x-proxi-secret': 'pxr-8k2m9qzt4v-default' }, body: { message: 'find this watch', history: [], chatId: OWNER, imageBase64: 'AAAA', ...body } }, res);
  out.n = { groq: reqs.groq.length, nvidia: reqs.nvidia.length, gemini: reqs.gemini.length };
  out.log = JSON.stringify([...store.entries()].filter(([k]) => k === 'errorlog'));
  return out;
}

await test('PHOTO: NVIDIA answers with an empty object -> Gemini reads the photo instead of an error', async () => {
  const o = await run({ script: { nvidia: [{}, {}], gemini: [choice('a black Tentwo watch')] } });
  assert.equal(o.body.reply, 'a black Tentwo watch');
  assert.equal(o.n.nvidia, 1, 'no pointless retry on the failing vision model before Gemini');
  assert.equal(o.n.gemini, 1);
  assert.ok(JSON.stringify(o.reqs.gemini[0]).includes('data:image/jpeg;base64,AAAA'), 'Gemini was sent the photo');
});
await test('PHOTO: NVIDIA {detail} 404 -> real cause is logged with status and text', async () => {
  const o = await run({ script: { nvidia: [{ __status: 404, body: { status: 404, title: 'Not Found', detail: 'Function not found for account' } }], gemini: [choice('ok')] } });
  assert.equal(o.body.reply, 'ok');
  assert.ok(o.log.includes('HTTP 404'), o.log); assert.ok(o.log.includes('Function not found for account'), o.log);
  assert.ok(!o.log.includes('no error detail returned'), 'old useless message is gone');
});
await test('PHOTO: NVIDIA works -> Gemini is not touched', async () => {
  const o = await run({ script: { nvidia: [choice('kimi sees a watch')] } });
  assert.equal(o.body.reply, 'kimi sees a watch'); assert.deepEqual(o.n, { groq: 0, nvidia: 1, gemini: 0 });
});
await test('PHOTO: NVIDIA and Gemini both fail -> plain message, never raw JSON, no crash', async () => {
  const o = await run({ script: { nvidia: [{}, {}], gemini: [{}, {}, {}] } });
  assert.equal(typeof o.body.reply, 'string'); assert.ok(!o.body.reply.includes('{'), o.body.reply);
});
await test('PHOTO: NVIDIA rate limit -> Gemini (unchanged behaviour)', async () => {
  const o = await run({ script: { nvidia: [{ error: { code: 429, message: 'slow down' } }], gemini: [choice('gem')] } });
  assert.equal(o.body.reply, 'gem'); assert.equal(o.n.nvidia, 1);
});
await test('PHOTO with a Groq vision model: Groq answer, nothing else called', async () => {
  const o = await run({ groqVision: true, script: { groq: [choice('groq sees it')] } });
  assert.equal(o.body.reply, 'groq sees it'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 0 });
});
await test('PHOTO tool call on NVIDIA: reasoning text is sent back, then removed from saved history', async () => {
  const o = await run({ script: { nvidia: [choice('', [tc('calculate', { expression: '2+2' })], { reasoning_content: 'think: add' }), choice('four')] } });
  assert.equal(o.body.reply, 'four'); assert.equal(o.n.nvidia, 2);
  const echoed = o.reqs.nvidia[1].messages.find(m => m.role === 'assistant' && m.tool_calls);
  assert.equal(echoed.reasoning_content, 'think: add', 'sent back to NVIDIA');
  assert.ok(!JSON.stringify(o.body.history).includes('reasoning_content'), 'not saved to history');
});
await test('PHOTO tool call on NVIDIA without reasoning text: nothing added', async () => {
  const o = await run({ script: { nvidia: [choice('', [tc('calculate', { expression: '2+2' })]), choice('four')] } });
  const echoed = o.reqs.nvidia[1].messages.find(m => m.role === 'assistant' && m.tool_calls);
  assert.ok(!('reasoning_content' in echoed));
});
await test('PHOTO: NVIDIA fails AFTER a tool call -> Gemini is NOT tried (it rejects another provider\'s tool turns)', async () => {
  const o = await run({ script: { nvidia: [choice('', [tc('calculate', { expression: '2+2' })]), {}, {}], gemini: [choice('should not be used')] } });
  assert.equal(o.n.gemini, 0); assert.ok(!String(o.body.reply).includes('should not be used'));
});
await test('TEXT chain: reasoning text from the regular NVIDIA text model is NOT echoed back', async () => {
  const RL = { error: { code: 'rate_limit_exceeded', message: 'try again in 40s' } };
  const o = await run({ body: { imageBase64: null }, script: { groq: [RL], nvidia: [choice('', [tc('calculate', { expression: '2+2' })], { reasoning_content: 'secret thoughts' }), choice('four')] } });
  assert.equal(o.body.reply, 'four');
  const echoed = o.reqs.nvidia[1].messages.find(m => m.role === 'assistant' && m.tool_calls);
  assert.ok(!('reasoning_content' in echoed));
});
await test('TEXT: Groq answers {} (no answer, no error) -> real status logged, chain continues', async () => {
  const o = await run({ body: { imageBase64: null }, script: { groq: [{}, {}], nvidia: [{}], gemini: [{}] } });
  assert.equal(typeof o.body.reply, 'string');
  assert.ok(o.log.includes('HTTP 200 with no answer'), o.log);
});
await test('TEXT: a normal Groq answer is untouched by the new error wrapping', async () => {
  const o = await run({ body: { imageBase64: null }, script: { groq: [choice('hello')] } });
  assert.equal(o.body.reply, 'hello'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 0 });
});

const failed = results.filter(r => r[1] !== 'PASS');
for (const r of results) console.log(r[1] === 'PASS' ? 'PASS ' + r[0] : 'FAIL ' + r[0] + '\n      ' + r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
