// Runs every test file in this folder and prints one summary line.
//   npm install      (once, so the app's libraries exist)
//   node tests/run.mjs
// No network and no real Redis: AI providers, Telegram and Redis are all faked.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const dir = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter(f => /^t_.*\.mjs$/.test(f)).sort();
let bad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--import', path.join(dir, 'setup.mjs'), path.join(dir, f)], { encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const fails = out.split('\n').filter(l => l.startsWith('FAIL'));
  const summary = out.trim().split('\n').filter(l => /passed/.test(l)).pop() || '(no summary: crashed or hung)';
  console.log(`${f}: ${summary}`);
  for (const l of fails) console.log('   ' + l);
  if (r.status !== 0) bad++;
}
console.log(bad ? `\n${bad} test file(s) FAILED` : '\nAll test files passed');
process.exit(bad ? 1 : 0);
