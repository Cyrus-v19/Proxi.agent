// Makes every `import '@vercel/kv'` (in the app AND in the tests) use the
// in-memory fake instead of real Redis.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@vercel/kv') return { url: new URL('./fake-kv.mjs', import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
