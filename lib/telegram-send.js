// Sends a plain text message and REPORTS whether Telegram accepted it.
//
// reminder-fire and price-watch used to fire the request and carry on without
// looking at the answer, so a rate limit (429) or a Telegram hiccup (5xx) lost
// the reminder or price alert with no trace. This retries once when Telegram
// says "not now" (it did not deliver in those cases, so a retry cannot
// duplicate the message) and tells the caller what happened.
//
// It never throws, and a thrown network error is NOT retried: the request may
// have reached Telegram, and a duplicate reminder is worse than a missed one.
export async function sendTelegramText(token, chatId, text, { fetchImpl = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let last = { ok: false, status: 0, detail: 'not attempted' };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok !== false) return { ok: true, status: r.status, detail: '' };
      last = { ok: false, status: r.status, detail: String(j.description || `HTTP ${r.status}`).slice(0, 200) };
      const transient = r.status === 429 || r.status >= 500;
      if (!transient || attempt === 1) return last;
      const wait = Math.min(5, Math.max(1, Number(j.parameters?.retry_after) || 1));
      await sleep(wait * 1000);
    } catch (e) {
      return { ok: false, status: 0, detail: String(e?.message || e).slice(0, 200) };
    }
  }
  return last;
}
