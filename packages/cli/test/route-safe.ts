/**
 * A page.route handler that reads the real answer (route.fetch) and changes it: when the page gave up on the request
 * (it navigated or closed) the read fails; that ends here, not as an unhandled rejection that fails the whole run.
 */
type Route = import('playwright-core').Route;
export const safeRoute = (fn: (r: Route) => Promise<unknown>) => async (r: Route): Promise<void> => {
  try { await fn(r); } catch { await r.abort().catch(() => undefined); }
};
