// In-memory stand-in for Redis, with switches to simulate outages.
export const store = new Map();
export const ttls = new Map();   // key -> last ex seconds passed to set
export const state = { fail: false, hang: false, calls: [] };
const gate = async (name, args) => {
  state.calls.push([name, ...args]);
  if (state.hang) return new Promise(() => {});
  if (state.fail) throw new Error('redis down');
};
const impl = {
  async get(k) { return store.has(k) ? store.get(k) : null; },
  async set(k, v, opts) {
    if (opts?.nx && store.has(k)) return null;
    store.set(k, v); if (opts?.ex) ttls.set(k, opts.ex); return 'OK';
  },
  async del(...ks) { let n = 0; for (const k of ks) if (store.delete(k)) n++; return n; },
  async expire() { return 1; },
  async incr(k) { const v = (Number(store.get(k)) || 0) + 1; store.set(k, v); return v; },
  async keys(p) { const re = new RegExp('^' + String(p).replace(/\*/g, '.*') + '$'); return [...store.keys()].filter(k => re.test(k)); },
  async lpush(k, ...v) { const a = store.get(k) || []; store.set(k, [...v.reverse(), ...a]); return a.length + v.length; },
  async rpush(k, ...v) { const a = store.get(k) || []; store.set(k, [...a, ...v]); return a.length + v.length; },
  async lrange(k, s, e) { const a = store.get(k) || []; return a.slice(s, e === -1 ? undefined : e + 1); },
  async ltrim(k, s, e) { const a = store.get(k) || []; store.set(k, a.slice(s, e === -1 ? undefined : e + 1)); return 'OK'; },
  async lrem(k, c, v) { const a = store.get(k) || []; store.set(k, a.filter(x => x !== v)); return 1; }
};
export const kv = new Proxy({}, { get: (_, name) => async (...args) => { await gate(String(name), args); if (!impl[name]) throw new Error('fake kv: unsupported ' + String(name)); return impl[name](...args); } });
export default kv;
