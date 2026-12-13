# Proxi tests

Run from the project folder:

    npm install
    node tests/run.mjs

Everything outside the code is faked (Redis, Groq, NVIDIA, Gemini, Telegram), so no keys are needed and nothing real is touched.

Files:
- `t_cool.mjs`   provider cooldowns and the Groq -> NVIDIA -> Gemini chain
- `t_health.mjs` the hourly health check
- `t_fixes.mjs`  Gemini tool turns, reaction-only replies, history trimming, proactive check, reminders, price alerts

`SKIP` lines are the comparison-with-an-older-version tests; see `baseline.mjs` to run them.
Not covered yet: the webhook tool, auth, /monitor, the Thinking/stop UI (their tests were lost in an earlier container reset).
