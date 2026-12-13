// Some tests compare today's code with an OLDER copy ("differential" tests) to
// prove a fix is what changed the behaviour. They only run when
// PROXI_BASE_DIR points at an older checkout (a folder containing api/ and lib/):
//
//   mkdir -p tests/_old && git archive <old-commit> api lib | tar -x -C tests/_old
//   PROXI_BASE_DIR=$PWD/tests/_old node tests/run.mjs
//
// (tests/_old must stay inside the project so it can find the installed libraries.)
//
// Without it they report SKIP, which is normal.
import { pathToFileURL } from 'node:url';
const BASE = process.env.PROXI_BASE_DIR;
export const hasBase = Boolean(BASE);
export async function oldModule(path) {
  return BASE ? (await import(pathToFileURL(`${BASE}/${path}`).href)).default : null;
}
export function needBase() {
  if (!BASE) { const e = new Error('needs PROXI_BASE_DIR'); e.skip = true; throw e; }
}
