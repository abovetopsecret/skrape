import { readFile, writeFile } from 'node:fs/promises';

const LATEST_URL = 'https://registry.npmjs.org/@mogulmoretti/skrape/latest';
const DAY_MS = 24 * 60 * 60 * 1000;

/** True when `latest` is a higher x.y.z than `current`. */
export function isNewer(latest: string, current: string): boolean {
  const parse = (v: string) => v.split('-')[0]!.split('.').map((n) => Number(n) || 0);
  const [a, b] = [parse(latest), parse(current)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/**
 * The "update available" line, or null. Asks npm at most once a day (cached in `cacheFile`),
 * with a short timeout, so an offline or slow network never holds up a run.
 */
export async function updateNotice(
  current: string,
  cacheFile: string,
  { now = Date.now(), fetchImpl = fetch }: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<string | null> {
  let cache: { checkedAt?: number; latest?: string } = {};
  try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* first run */ }

  if (!cache.checkedAt || now - cache.checkedAt > DAY_MS) {
    try {
      const response = await fetchImpl(LATEST_URL, { signal: AbortSignal.timeout(1500) });
      const { version } = (await response.json()) as { version?: unknown };
      if (response.ok && typeof version === 'string') {
        cache = { checkedAt: now, latest: version };
        await writeFile(cacheFile, JSON.stringify(cache)).catch(() => {});
      }
    } catch {
      // offline or npm slow: keep whatever we knew
    }
  }
  return cache.latest && isNewer(cache.latest, current)
    ? `skrape ${cache.latest} is out (you have ${current}). Update: npm install -g @mogulmoretti/skrape@latest`
    : null;
}
