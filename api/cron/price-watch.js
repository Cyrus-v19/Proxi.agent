import { recordAssistantMessage } from '../../lib/history.js';
import { sendTelegramText } from '../../lib/telegram-send.js';
import { logError } from '../../lib/errorlog.js';
// Called repeatedly by a QStash recurring schedule (one per active alert)
// every 30 minutes. Checks the live price via CoinGecko; if the target
// condition is met, sends the alert and deletes its own schedule so it
// stops repeating. If not met, does nothing — QStash fires it again later.
export default async function handler(req, res) {
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  const QSTASH_TOKEN = process.env.QSTASH_TOKEN;
  const REMINDER_SECRET = process.env.REMINDER_SECRET || 'pxr-8k2m9qzt4v-default';

  if (req.query.secret !== REMINDER_SECRET) {
    return res.status(403).json({ error: 'Invalid secret' });
  }

  const { chatId, coinId, targetPrice, direction, scheduleId } = req.body || {};
  if (!chatId || !coinId || targetPrice === undefined || !direction || !scheduleId) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Critical: always return 200, even on failure. This is a RECURRING
  // schedule that fires again in 30 minutes regardless — QStash's own
  // retry-on-failure (12s, then 2m28s, then 30m8s) would stack extra
  // duplicate attempts on top of that natural cadence, risking duplicate
  // alerts once things recover. One missed check just means we check
  // again on the next scheduled run, which is already the safety net.
  try {
    // CoinGecko ids are lowercase ("bitcoin"); "Bitcoin" used to return no
    // data forever, so the alert silently never fired.
    const coin = String(coinId).trim().toLowerCase();
    const priceRes = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coin)}&vs_currencies=usd`);
    const priceData = await priceRes.json();
    const currentPrice = priceData[coin]?.usd;

    if (currentPrice === undefined) {
      return res.status(200).json({ skipped: `No price data for ${coinId}` });
    }

    const triggered = direction === 'above' ? currentPrice >= targetPrice : currentPrice <= targetPrice;

    if (triggered) {
      const alertText = `Price alert: ${coinId} is now $${currentPrice}, which is ${direction} your target of $${targetPrice}.`;
      const sent = await sendTelegramText(TOKEN, chatId, alertText);
      if (!sent.ok) {
        // Keep the schedule: it fires again in 30 minutes and tries again. It
        // used to be deleted even when the alert never reached the chat.
        await logError('price-watch', `Price alert for ${coinId} was NOT delivered (Telegram ${sent.status || 'no response'}): ${sent.detail}`, `chat ${chatId}`);
        return res.status(200).json({ triggered: true, delivered: false, currentPrice });
      }
      // So a reply like "ok what now?" has the alert to refer to.
      await recordAssistantMessage(chatId, alertText);

      // Stop repeating now that it's triggered
      await fetch(`https://qstash.upstash.io/v2/schedules/${scheduleId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${QSTASH_TOKEN}` }
      });

      return res.status(200).json({ triggered: true, currentPrice });
    }

    return res.status(200).json({ triggered: false, currentPrice });
  } catch (e) {
    return res.status(200).json({ error: e.message });
  }
}
