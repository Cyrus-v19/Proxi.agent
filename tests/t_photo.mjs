// Photos are read in two steps: a small tool-free request describes the photo
// (Groq vision -> Gemini -> NVIDIA kimi-k3), then the normal text chain answers.
import assert from 'node:assert/strict';
import { store, ttls, state } from '@vercel/kv';
import agent from '../api/agent.js';

const results = [];
const test = async (name, fn) => { try { await fn(); results.push([name, 'PASS']); } catch (e) { results.push([name, 'FAIL: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')]); } };
const choice = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }] });
const tc = (name, args, id = 'c1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const TOOBIG = { error: { code: 'rate_limit_exceeded', message: 'Request too large for model qwen/qwen3.8-27b on input tokens per minute (ITPM): Limit 7000, Requested 8221, please reduce your message size and try again.' } };
const OWNER = 777;

async function run({ body = {}, script = {}, groqVision = true } = {}) {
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
const hasImage = r => JSON.stringify(r.messages).includes('data:image');

await test('Groq vision describes (no tools, small), then the TEXT model answers with the description and all tools', async () => {
  const o = await run({ script: { groq: [choice('a black rubber-strap watch, face says TENTWO'), choice('That looks like a Tentwo watch.')] } });
  assert.equal(o.body.reply, 'That looks like a Tentwo watch.'); assert.deepEqual(o.n, { groq: 2, nvidia: 0, gemini: 0 });
  const [d, a] = o.reqs.groq;
  assert.equal(d.model, 'vision-x'); assert.ok(hasImage(d)); assert.ok(!('tools' in d), 'description call carries no tool definitions');
  assert.equal(a.model, 'openai/gpt-oss-120b'); assert.ok(!hasImage(a), 'image is not sent again'); assert.ok(Array.isArray(a.tools) && a.tools.length > 20);
  assert.ok(JSON.stringify(a.messages).includes('TENTWO') && JSON.stringify(a.messages).includes('find this watch'));
});
await test('the describe request includes the user\'s note and is far smaller than a full tool request', async () => {
  const o = await run({ script: { groq: [choice('desc'), choice('done')] } });
  const [d, a] = o.reqs.groq;
  assert.ok(JSON.stringify(d.messages).includes('find this watch'));
  assert.ok(JSON.stringify(a).length > 3 * JSON.stringify({ ...d, messages: d.messages.map(m => ({ ...m, content: 'x' })) }).length);
});
await test('Groq says "Request too large" -> Gemini describes, Groq text model still answers', async () => {
  const o = await run({ script: { groq: [TOOBIG, choice('final')], gemini: [choice('a watch with a skeleton dial')] } });
  assert.equal(o.body.reply, 'final'); assert.deepEqual(o.n, { groq: 2, nvidia: 0, gemini: 1 });
  assert.ok(hasImage(o.reqs.gemini[0]) && !('tools' in o.reqs.gemini[0]));
  assert.ok(JSON.stringify(o.reqs.groq[1].messages).includes('skeleton dial'));
});
await test('no Groq vision model at all -> Gemini describes', async () => {
  const o = await run({ groqVision: false, script: { gemini: [choice('desc from gemini')], groq: [choice('final')] } });
  assert.equal(o.body.reply, 'final'); assert.equal(o.n.gemini, 1); assert.equal(o.n.groq, 1);
});
await test('Groq and Gemini both fail -> NVIDIA kimi-k3 describes (last resort)', async () => {
  const o = await run({ script: { groq: [TOOBIG, choice('final')], gemini: [{ error: { code: 429, message: 'quota' } }], nvidia: [choice('kimi desc')] } });
  assert.equal(o.body.reply, 'final'); assert.equal(o.reqs.nvidia[0].model, 'moonshotai/kimi-k3'); assert.ok(!('tools' in o.reqs.nvidia[0]));
});
await test('Gemini answers an unreadable {} while describing -> real cause logged, next provider used', async () => {
  const o = await run({ script: { groq: [TOOBIG, choice('final')], gemini: [{}], nvidia: [choice('kimi desc')] } });
  assert.equal(o.body.reply, 'final'); assert.ok(o.log.includes('HTTP 200 with no answer'), o.log); assert.ok(o.log.includes('describing a photo'));
});
await test('every vision provider fails -> plain message, error logged, text chain NOT called', async () => {
  const o = await run({ script: { groq: [TOOBIG], gemini: [{}], nvidia: [{ __status: 404, body: { detail: 'nope' } }] } });
  assert.match(o.body.reply, /can't look at photos/); assert.ok(!o.body.reply.includes('{'));
  assert.equal(o.n.groq, 1); assert.ok(o.log.includes('Gave up on a photo'), o.log);
});
await test('photo + tool call ("find it"): text model calls the tool; saved history has the description but no image data', async () => {
  const o = await run({ script: { groq: [choice('a watch'), choice('', [tc('calculate', { expression: '2+2' })]), choice('four')] } });
  assert.equal(o.body.reply, 'four');
  const h = JSON.stringify(o.body.history);
  assert.ok(h.includes('a watch') && !h.includes('AAAA') && !h.includes('data:image'));
});
await test('photo answer step: Groq short rate limit still waits and retries (existing behaviour kept)', async () => {
  const o = await run({ script: { groq: [choice('a watch'), { error: { code: 'rate_limit_exceeded', message: 'try again in 0.1s' } }, choice('ok after wait')] } });
  assert.equal(o.body.reply, 'ok after wait'); assert.equal(o.n.groq, 3);
});
await test('TEXT message with no photo: nothing changes (one Groq call, no vision lookup)', async () => {
  const o = await run({ body: { imageBase64: null }, script: { groq: [choice('hello')] } });
  assert.equal(o.body.reply, 'hello'); assert.deepEqual(o.n, { groq: 1, nvidia: 0, gemini: 0 });
});
await test('TEXT: Groq answers {} (no answer, no error) -> real status logged, chain continues', async () => {
  const o = await run({ body: { imageBase64: null }, script: { groq: [{}, {}], nvidia: [{}], gemini: [{}] } });
  assert.equal(typeof o.body.reply, 'string'); assert.ok(o.log.includes('HTTP 200 with no answer'), o.log);
});

const failed = results.filter(r => r[1] !== 'PASS');
for (const r of results) console.log(r[1] === 'PASS' ? 'PASS ' + r[0] : 'FAIL ' + r[0] + '\n      ' + r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
