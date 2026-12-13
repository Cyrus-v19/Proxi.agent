import { kv } from '@vercel/kv';

// Short-term memory of which AI provider just failed, so the next messages go
// straight to one that works instead of paying for the same failure again.
//
// Why: when Groq hit its 8000 tokens-per-minute limit, every message first
// failed on Groq, then waited up to 20s on NVIDIA (which often hangs), and only
// then reached Gemini. Remembering "NVIDIA just timed out" for a few minutes
// skips that wait.
//
// Everything here is best-effort and fails OPEN: if Redis is down or slow, no
// provider is treated as cooling and the chain behaves exactly as it did before.

const PREFIX = 'cool:';
const REDIS_WAIT_MS = 1500;
const MIN_SECONDS = 5;
const MAX_SECONDS = 300;

function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('redis slow')), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// "try again in 14.2s", "retry in 2m3.5s", "try again in 820ms" -> seconds (or null)
export function parseWaitSeconds(message) {
  const m = String(message || '').match(/(?:try again|retry) in\s+((?:\d+(?:\.\d+)?\s*(?:ms|h|m|s)\s*)+)/i);
  if (!m) return null;
  let total = 0;
  for (const part of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi)) {
    const n = parseFloat(part[1]);
    const unit = part[2].toLowerCase();
    total += unit === 'h' ? n * 3600 : unit === 'm' ? n * 60 : unit === 'ms' ? n / 1000 : n;
  }
  return total > 0 ? total : null;
}

// How long to leave a provider alone after this error (0 = don't).
export function cooldownSeconds(provider, err) {
  if (provider !== 'groq' && provider !== 'nvidia' && provider !== 'gemini') return 0;
  const code = err?.code;
  const limited = code === 'rate_limit_exceeded' || code === 429 || err?.status === 'RESOURCE_EXHAUSTED';
  if (code === 'timeout') return provider === 'nvidia' ? 180 : 60;
  if (!limited) return 0;
  const asked = parseWaitSeconds(err?.message);
  const secs = asked ?? (provider === 'groq' ? 20 : 60);
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.ceil(secs)));
}

// { groq: true, nvidia: false, ... } — true means "skip it for now".
export async function getCooling(names) {
  const out = {};
  for (const n of names) out[n] = false;
  try {
    const vals = await withTimeout(Promise.all(names.map(n => kv.get(PREFIX + n))), REDIS_WAIT_MS);
    names.forEach((n, i) => { out[n] = vals[i] != null && vals[i] !== false; });
  } catch (e) { /* Redis unavailable: treat everything as available */ }
  return out;
}

export async function setCooling(name, seconds) {
  if (!seconds) return;
  try { await withTimeout(kv.set(PREFIX + name, 1, { ex: seconds }), REDIS_WAIT_MS); } catch (e) { /* best-effort */ }
}
