// Petit utilitaire fetch avec délai maximal.
export async function fetchWithTimeout(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs = 15000, ...rest } = init;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error(`délai dépassé (${timeoutMs} ms)`)), timeoutMs);
  if (rest.signal) rest.signal.addEventListener('abort', () => ctrl.abort(rest.signal!.reason), { once: true });
  try {
    return await fetch(url, { ...rest, signal: ctrl.signal, redirect: rest.redirect ?? 'follow' });
  } finally {
    clearTimeout(t);
  }
}

export async function fetchText(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<string> {
  const r = await fetchWithTimeout(url, init);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.text();
}

export async function fetchJson<T = any>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const r = await fetchWithTimeout(url, init);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}
