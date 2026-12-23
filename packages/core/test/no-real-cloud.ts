/**
 * A guard for the cloud tests: any call to a real AWS or Google endpoint (*.amazonaws.com, *.googleapis.com) through
 * fetch is refused and recorded, and the test that set the guard expects none. Tests reach emulators or nothing.
 */
const REAL = /(^|\.)(amazonaws\.com|amazonaws\.com\.cn|googleapis\.com)$/i;

export function guardRealClouds(): { hits: string[]; restore: () => void } {
  const real = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(url).hostname;
    if (REAL.test(host)) { hits.push(host); throw new Error(`test guard: no real cloud endpoint (${host})`); }
    return real(input, init);
  }) as typeof fetch;
  return { hits, restore: () => { globalThis.fetch = real; } };
}

/** What serve's cloud accounts use in tests that have no emulator: every call is refused, nothing leaves. */
export const offline = async (url: string): Promise<never> => { throw new Error(`offline in tests: ${new URL(url).hostname} not reached`); };
