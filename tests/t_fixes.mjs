import assert from 'node:assert/strict';
import { needBase, oldModule } from './baseline.mjs';
const oldAgent = await oldModule('api/agent.js');
const oldWorker = await oldModule('api/telegram-worker.js');
const oldProactive = await oldModule('api/cron/proactive-check.js');
const oldReminder = await oldModule('api/reminder-fire.js');
const oldPrice = await oldModule('api/cron/price-watch.js');
import { store, ttls, state } from '@vercel/kv';
import newAgent from '../api/agent.js';
import newWorker from '../api/telegram-worker.js';
import newProactive from '../api/cron/proactive-check.js';
import newReminder from '../api/reminder-fire.js';
import newPrice from '../api/cron/price-watch.js';
import { trimHistory } from '../lib/history.js';
import { sendTelegramText } from '../lib/telegram-send.js';

const results = [];
const test = async (name, fn) => { try { await fn(); results.push([name, 'PASS']); } catch (e) { results.push([name, e?.skip ? 'SKIP' : 'FAIL: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')]); } };
const OWNER = 777;
const SECRET = 'pxr-8k2m9qzt4v-default';
const choice = (content, tool_calls) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? 'tool_calls' : 'stop' }] });
const tc = (name, args, id = 'c1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const RL = { error: { code: 'rate_limit_exceeded', message: 'try again in 10s' } };
function resetEnv() {
  store.clear(); ttls.clear(); state.fail = false; state.hang = false; state.calls.length = 0;
  Object.assign(process.env, { GROQ_API_KEY: 'g-key-12345678', NVIDIA_API_KEY: 'n-key-12345678', GEMINI_API_KEY: 'm-key-12345678', DAILY_CHAT_ID: String(OWNER), TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJ', QSTASH_TOKEN: 'q-token-12345678', LLM_TIMEOUT_MS: '300' });
  delete process.env.REMINDER_SECRET; delete process.env.CRON_SECRET; delete process.env.TELEGRAM_WEBHOOK_SECRET;
}
const mkRes = () => { const o = { code: 200, body: null }; return { o, status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; }, send(b) { o.body = b; return this; } }; };

// ---------------------------------------------------------------- A. Gemini keeps this turn's tool results
async function runGemini(agent, geminiScript, { history = [] } = {}) {
  resetEnv();
  const gem = [];
  const q = [...geminiScript];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('generativelanguage')) { gem.push(JSON.parse(opts.body)); const n = q.shift(); if (n === undefined) throw new Error('no gemini script left'); return { ok: true, json: async () => n }; }
    if (url.includes('groq') || url.includes('nvidia')) return { ok: true, json: async () => RL };
    throw new Error('unrouted ' + url);
  };
  const res = mkRes();
  await agent({ method: 'POST', headers: { 'x-proxi-secret': SECRET }, body: { message: 'what time is it', history, chatId: OWNER } }, res);
  return { gem, body: res.o.body, roles: i => gem[i]?.messages.map(m => m.role + (m.tool_calls ? '(calls)' : '')).join(',') };
}
const OLD_HIST = [{ role: 'user', content: 'old q' }, { role: 'assistant', content: null, tool_calls: [tc('get_current_datetime', {}, 'old')] }, { role: 'tool', tool_call_id: 'old', name: 'get_current_datetime', content: 'OLD RESULT' }, { role: 'assistant', content: 'old answer' }];
await test('GEMINI: after its own tool call, the next Gemini request contains that call AND its result', async () => {
  const o = await runGemini(newAgent, [choice(null, [tc('get_current_datetime', {})]), choice('it is noon')], { history: OLD_HIST });
  assert.equal(o.body.reply, 'it is noon'); assert.equal(o.gem.length, 2);
  assert.equal(o.roles(1), 'system,user,assistant,user,assistant(calls),tool');
  assert.ok(JSON.stringify(o.gem[1].messages).includes('"tool_call_id":"c1"'));
});
await test('GEMINI: OLD tool turns from earlier history are still stripped (no OLD RESULT sent)', async () => {
  const o = await runGemini(newAgent, [choice(null, [tc('get_current_datetime', {})]), choice('ok')], { history: OLD_HIST });
  for (const r of o.gem) assert.ok(!JSON.stringify(r).includes('OLD RESULT') && !JSON.stringify(r).includes('"old"'));
});
await test('GEMINI: first request is byte-identical to the pushed version (differential)', async () => { needBase();
  const a = await runGemini(oldAgent, [choice('x')], { history: OLD_HIST });
  const b = await runGemini(newAgent, [choice('x')], { history: OLD_HIST });
  assert.equal(JSON.stringify(a.gem[0]), JSON.stringify(b.gem[0]));
});
await test('GEMINI: if Gemini rejects the tool history (400) it retries ONCE with every tool turn stripped', async () => {
  const bad = { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Function call is missing a thought_signature' } };
  const o = await runGemini(newAgent, [choice(null, [tc('get_current_datetime', {})]), bad, choice('recovered')], { history: OLD_HIST });
  assert.equal(o.body.reply, 'recovered'); assert.equal(o.gem.length, 3);
  assert.equal(o.roles(2), 'system,user,assistant,user', 'last attempt had no tool turns');
});
await test('GEMINI: a 400 on the FIRST call (no tool turns yet) does not trigger the strip-retry', async () => {
  const bad = { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'nope' } };
  const o = await runGemini(newAgent, [bad, bad, bad], {});
  // old catch-all retries once on the same provider; nothing extra from the new code
  assert.equal(o.gem.length, 2);
});
await test('GEMINI: no repeated-tool loop any more — one reminder-style tool call, then an answer, 2 requests only', async () => {
  const o = await runGemini(newAgent, [choice(null, [tc('get_current_datetime', {})]), choice('done')]);
  assert.equal(o.gem.length, 2);
});

// ---------------------------------------------------------------- B. worker: reaction-only, history trim
async function runWorker(worker, { text = 'thanks!', agentReply, preHistory } = {}) {
  resetEnv();
  if (preHistory) store.set(`history:${OWNER}`, preHistory);
  const tg = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('/api/agent')) return { ok: true, status: 200, text: async () => JSON.stringify(agentReply), json: async () => agentReply };
    if (url.includes('api.telegram.org')) { const method = url.split('/').pop(); tg.push({ method, body: opts.body ? JSON.parse(opts.body) : null }); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 99 } }), text: async () => '{"ok":true}' }; }
    throw new Error('unrouted ' + url);
  };
  const res = mkRes();
  await worker({ method: 'POST', headers: { host: 'proxi.test' }, query: {}, body: { update_id: 1, message: { message_id: 5, chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text } } }, res, true);
  return { tg, sent: tg.filter(t => t.method === 'sendMessage').map(t => t.body.text), reactions: tg.filter(t => t.method === 'setMessageReaction') };
}
const HIST = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }];
await test('WORKER: reaction with no text -> emoji only, NO "Something went wrong."', async () => {
  const o = await runWorker(newWorker, { agentReply: { reply: null, reactionEmoji: '👍', history: HIST } });
  assert.equal(o.reactions.length, 1); assert.deepEqual(o.sent, []);
});
await test('DIFFERENTIAL: the pushed version DID send "Something went wrong." there (proves the fix)', async () => { needBase();
  const o = await runWorker(oldWorker, { agentReply: { reply: null, reactionEmoji: '👍', history: HIST } });
  assert.deepEqual(o.sent, ['Something went wrong.']);
});
await test('WORKER: reaction PLUS text still sends the text; text alone still works; empty reply with no reaction still errors', async () => {
  let o = await runWorker(newWorker, { agentReply: { reply: 'Glad to help!', reactionEmoji: '🙏', history: HIST } });
  assert.equal(o.reactions.length, 1); assert.deepEqual(o.sent, ['Glad to help!']);
  o = await runWorker(newWorker, { agentReply: { reply: 'plain', history: HIST } });
  assert.deepEqual(o.sent, ['plain']);
  o = await runWorker(newWorker, { agentReply: { reply: null, history: HIST } });
  assert.deepEqual(o.sent, ['Something went wrong.']);
});
const toolHist = [];
for (let i = 0; i < 3; i++) toolHist.push({ role: 'user', content: 'q' + i }, { role: 'assistant', content: null, tool_calls: [tc('get_current_datetime', {}, 't' + i)] }, { role: 'tool', tool_call_id: 't' + i, name: 'get_current_datetime', content: 'r' + i }, { role: 'assistant', content: 'a' + i });
toolHist.push({ role: 'user', content: 'q9' }, { role: 'assistant', content: 'a9' }); // 14 messages: keeping the last 12 cuts right after the first tool call
await test('HISTORY: a 14-message tool-heavy history saves without starting on an orphan tool/tool_calls message', async () => {
  await runWorker(newWorker, { agentReply: { reply: 'ok', history: toolHist } });
  const saved = store.get(`history:${OWNER}`);
  assert.ok(saved.length <= 12 && saved.length > 0);
  assert.ok(!['tool'].includes(saved[0].role) && !(saved[0].role === 'assistant' && saved[0].tool_calls), JSON.stringify(saved[0]));
  const ids = new Set(); for (const m of saved) { if (m.tool_calls) m.tool_calls.forEach(c => ids.add(c.id)); if (m.role === 'tool') assert.ok(ids.has(m.tool_call_id), 'orphan tool result ' + m.tool_call_id); }
});
await test('DIFFERENTIAL: the pushed version DID start the saved history on an orphan', async () => { needBase();
  await runWorker(oldWorker, { agentReply: { reply: 'ok', history: toolHist } });
  const saved = store.get(`history:${OWNER}`);
  assert.equal(saved[0].role, 'tool');
});
await test('HISTORY: plain chat history (no tools) is trimmed to exactly the same 12 messages as before', async () => { needBase();
  const plain = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i }));
  await runWorker(oldWorker, { agentReply: { reply: 'ok', history: plain } }); const a = JSON.stringify(store.get(`history:${OWNER}`));
  await runWorker(newWorker, { agentReply: { reply: 'ok', history: plain } }); const b = JSON.stringify(store.get(`history:${OWNER}`));
  assert.equal(a, b); assert.equal(JSON.parse(b).length, 12);
});
await test('trimHistory unit: drops only leading orphans; keeps complete pairs; handles empty and short lists', () => {
  const h = [{ role: 'tool', tool_call_id: 'x', content: 'r' }, { role: 'assistant', content: null, tool_calls: [{ id: 'y' }] }, { role: 'tool', tool_call_id: 'y', content: 'r' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'u' }];
  assert.deepEqual(trimHistory(h, 12).map(m => m.role), ['assistant', 'user']);
  const ok = [{ role: 'user', content: 'u' }, { role: 'assistant', content: null, tool_calls: [{ id: 'y' }] }, { role: 'tool', tool_call_id: 'y', content: 'r' }, { role: 'assistant', content: 'a' }];
  assert.equal(trimHistory(ok, 12).length, 4); assert.deepEqual(trimHistory([], 12), []);
});

// ---------------------------------------------------------------- C. proactive check
async function runProactive(handler, agentOut) {
  resetEnv(); store.set(`history:${OWNER}`, HIST);
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('/api/agent')) return { ok: true, status: 200, json: async () => agentOut };
    if (url.includes('api.telegram.org')) { sent.push(JSON.parse(opts.body).text); return { ok: true, json: async () => ({ ok: true }) }; }
    throw new Error('unrouted ' + url);
  };
  const res = mkRes();
  await handler({ method: 'GET', headers: { host: 'proxi.test' }, query: {} }, res);
  return { sent, body: res.o.body, hist: store.get(`history:${OWNER}`) };
}
await test('PROACTIVE: an AI error sentence (no history) is NOT sent and NOT saved', async () => {
  const o = await runProactive(newProactive, { reply: "I'm at my request limit right now — please wait about 30 seconds and try again." });
  assert.deepEqual(o.sent, []); assert.equal(o.body.proposed, false); assert.equal(JSON.stringify(o.hist), JSON.stringify(HIST));
});
await test('DIFFERENTIAL: the pushed version DID send that error sentence to the chat', async () => { needBase();
  const o = await runProactive(oldProactive, { reply: "I'm at my request limit right now — please wait about 30 seconds and try again." });
  assert.equal(o.sent.length, 1);
});
await test('PROACTIVE: "NOTHING" is silent; a real suggestion containing the word "nothing" is now sent', async () => {
  let o = await runProactive(newProactive, { reply: 'NOTHING', history: HIST }); assert.deepEqual(o.sent, []);
  o = await runProactive(newProactive, { reply: 'nothing.', history: HIST }); assert.deepEqual(o.sent, []);
  o = await runProactive(newProactive, { reply: 'You said nothing about the Rix post yet — want me to draft it?', history: HIST });
  assert.equal(o.sent.length, 1); assert.equal(o.hist.at(-1).content, 'You said nothing about the Rix post yet — want me to draft it?');
});
await test('PROACTIVE: a normal good proposal is sent and remembered, as before', async () => {
  const o = await runProactive(newProactive, { reply: 'Shall I check the match odds for tonight?', history: HIST });
  assert.deepEqual(o.sent, ['Shall I check the match odds for tonight?']); assert.equal(o.body.proposed, true);
});

// ---------------------------------------------------------------- D. reliable sends
const tgResp = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
await test('sendTelegramText: ok -> 1 call; 429 then ok -> retried once after retry_after; 429 twice -> reports failure', async () => {
  let n = 0, slept = [];
  const mk = seq => async () => { n++; return seq.shift(); };
  const sleep = ms => { slept.push(ms); return Promise.resolve(); };
  n = 0; let r = await sendTelegramText('t', 1, 'x', { fetchImpl: mk([tgResp(200, { ok: true })]), sleep }); assert.equal(r.ok, true); assert.equal(n, 1);
  n = 0; r = await sendTelegramText('t', 1, 'x', { fetchImpl: mk([tgResp(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 2 } }), tgResp(200, { ok: true })]), sleep });
  assert.equal(r.ok, true); assert.equal(n, 2); assert.deepEqual(slept, [2000]);
  n = 0; r = await sendTelegramText('t', 1, 'x', { fetchImpl: mk([tgResp(429, { ok: false, description: 'Too Many Requests' }), tgResp(429, { ok: false, description: 'Too Many Requests' })]), sleep });
  assert.equal(r.ok, false); assert.equal(r.status, 429); assert.equal(n, 2);
});
await test('sendTelegramText: 400 (bad chat) is NOT retried; a thrown network error is NOT retried; never throws; retry_after capped at 5s', async () => {
  let n = 0; const sleep = () => Promise.resolve();
  let r = await sendTelegramText('t', 1, 'x', { fetchImpl: async () => { n++; return tgResp(400, { ok: false, description: 'chat not found' }); }, sleep });
  assert.equal(r.ok, false); assert.equal(n, 1); assert.ok(r.detail.includes('chat not found'));
  n = 0; r = await sendTelegramText('t', 1, 'x', { fetchImpl: async () => { n++; throw new Error('socket hang up'); }, sleep });
  assert.equal(r.ok, false); assert.equal(n, 1);
  const slept = []; n = 0;
  r = await sendTelegramText('t', 1, 'x', { fetchImpl: async () => { n++; return n === 1 ? tgResp(429, { ok: false, parameters: { retry_after: 600 } }) : tgResp(200, { ok: true }); }, sleep: ms => { slept.push(ms); return Promise.resolve(); } });
  assert.deepEqual(slept, [5000]); assert.equal(r.ok, true);
});
async function runFire(handler, { tgStatuses = [200], body = { chatId: OWNER, message: 'drink water' } } = {}) {
  resetEnv(); const sentCalls = []; const q = [...tgStatuses];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('api.telegram.org')) { sentCalls.push(JSON.parse(opts.body).text); const s = q.shift() ?? q.at(-1) ?? 200; return tgResp(s, s === 200 ? { ok: true } : { ok: false, description: 'Bad Request: chat not found', parameters: { retry_after: 0 } }); }
    throw new Error('unrouted ' + url);
  };
  const res = mkRes();
  await handler({ method: 'POST', headers: {}, query: { secret: SECRET }, body }, res);
  return { body: res.o.body, code: res.o.code, sentCalls, hist: store.get(`history:${OWNER}`), log: (store.get('errorlog') || []).map(x => JSON.parse(x)) };
}
await test('REMINDER: delivered -> remembered in history exactly as before', async () => {
  const o = await runFire(newReminder); assert.equal(o.body.delivered, true); assert.equal(o.hist.at(-1).content, 'Reminder: drink water'); assert.equal(o.log.length, 0);
});
await test('REMINDER: Telegram refuses -> still HTTP 200 (no QStash retry storm), logged as an error, NOT written to history', async () => {
  const o = await runFire(newReminder, { tgStatuses: [400] });
  assert.equal(o.code, 200); assert.equal(o.body.delivered, false); assert.equal(o.hist, undefined);
  assert.equal(o.log.length, 1); assert.equal(o.log[0].source, 'reminder'); assert.equal(o.log[0].level, 'error'); assert.ok(o.log[0].message.includes('NOT delivered'));
});
await test('DIFFERENTIAL: the pushed version recorded the failed reminder into history and logged nothing', async () => { needBase();
  const o = await runFire(oldReminder, { tgStatuses: [400] });
  assert.equal(o.hist.at(-1).content, 'Reminder: drink water'); assert.equal(o.log.length, 0);
});
await test('REMINDER: a one-off 429 is retried and delivered ONCE (no duplicate)', async () => {
  const o = await runFire(newReminder, { tgStatuses: [429, 200] });
  assert.equal(o.body.delivered, true); assert.equal(o.sentCalls.length, 2); assert.equal(o.hist.filter(m => m.content === 'Reminder: drink water').length, 1);
});
async function runPrice(handler, { tgStatuses = [200], price = { bitcoin: { usd: 70000 } }, body } = {}) {
  resetEnv(); const calls = []; const q = [...tgStatuses];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes('coingecko')) { calls.push('cg:' + new URL(url).searchParams.get('ids')); return { ok: true, json: async () => price }; }
    if (url.includes('api.telegram.org')) { calls.push('tg'); const s = q.shift() ?? q.at(-1) ?? 200; return tgResp(s, s === 200 ? { ok: true } : { ok: false, description: 'Forbidden: bot was blocked' }); }
    if (url.includes('qstash.upstash.io') && opts.method === 'DELETE') { calls.push('DELETE:' + url.split('/').pop()); return { ok: true, json: async () => ({}) }; }
    throw new Error('unrouted ' + url);
  };
  const res = mkRes();
  await handler({ method: 'POST', headers: {}, query: { secret: SECRET }, body: body || { chatId: OWNER, coinId: 'bitcoin', targetPrice: 65000, direction: 'above', scheduleId: 'sch_1' } }, res);
  return { calls, body: res.o.body, hist: store.get(`history:${OWNER}`), log: (store.get('errorlog') || []).map(x => JSON.parse(x)) };
}
await test('PRICE: triggered + delivered -> alert, history, schedule deleted (as before)', async () => {
  const o = await runPrice(newPrice); assert.deepEqual(o.calls, ['cg:bitcoin', 'tg', 'DELETE:sch_1']); assert.equal(o.body.triggered, true);
});
await test('PRICE: alert NOT delivered -> schedule is KEPT (retries in 30 min), error logged, nothing saved to history', async () => {
  const o = await runPrice(newPrice, { tgStatuses: [403] });
  assert.ok(!o.calls.some(c => c.startsWith('DELETE'))); assert.equal(o.body.delivered, false); assert.equal(o.hist, undefined);
  assert.equal(o.log.length, 1); assert.equal(o.log[0].source, 'price-watch');
});
await test('DIFFERENTIAL: the pushed version deleted the schedule even though the alert never arrived', async () => { needBase();
  const o = await runPrice(oldPrice, { tgStatuses: [403] }); assert.ok(o.calls.some(c => c.startsWith('DELETE')));
});
await test('PRICE: "Bitcoin" (capitalised) now matches CoinGecko; not-yet-triggered stays quiet', async () => {
  let o = await runPrice(newPrice, { body: { chatId: OWNER, coinId: 'Bitcoin', targetPrice: 65000, direction: 'above', scheduleId: 's2' } });
  assert.deepEqual(o.calls.slice(0, 2), ['cg:bitcoin', 'tg']);
  o = await runPrice(newPrice, { body: { chatId: OWNER, coinId: 'bitcoin', targetPrice: 99000, direction: 'above', scheduleId: 's3' } });
  assert.deepEqual(o.calls, ['cg:bitcoin']); assert.equal(o.body.triggered, false);
});

const failed = results.filter(r => r[1] !== 'PASS' && r[1] !== 'SKIP');
for (const r of results) console.log((r[1] === 'PASS' || r[1] === 'SKIP') ? r[1] + ' ' + r[0].slice(0, 120) : 'FAIL ' + r[0] + '\n      ' + r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed (${results.filter(r => r[1] === 'SKIP').length} skipped)`);
process.exit(failed.length ? 1 : 0);
