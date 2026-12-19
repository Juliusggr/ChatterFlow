type CacheEntry<T> = {
  value: T;
  at: number;
  epoch: number;
};

const entries = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const keyVersions = new Map<string, number>();
let globalEpoch = 0;

function trimNamespace(prefix: string, maxEntries: number): void {
  const keys: string[] = [];
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) keys.push(key);
  }
  const excess = keys.length - maxEntries;
  for (let i = 0; i < excess; i += 1) {
    entries.delete(keys[i]);
  }
}

export async function cachedQuery<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  options?: { maxEntries?: number; prefix?: string; force?: boolean },
): Promise<T> {
  const now = Date.now();
  const force = options?.force ?? false;
  if (!force) {
    const hit = entries.get(key) as CacheEntry<T> | undefined;
    if (hit && hit.epoch === globalEpoch && now - hit.at < ttlMs) {
      if (options?.maxEntries && options.prefix) {
        // Refresh insertion order for LRU eviction.
        entries.delete(key);
        entries.set(key, hit);
      }
      return hit.value;
    }
    const pending = inFlight.get(key) as Promise<T> | undefined;
    if (pending) return pending;
  }

  const startEpoch = globalEpoch;
  const startVersion = keyVersions.get(key) ?? 0;
  const promise = (async () => {
    const value = await loader();
    if (startEpoch === globalEpoch && (keyVersions.get(key) ?? 0) === startVersion) {
      entries.delete(key);
      entries.set(key, { value, at: Date.now(), epoch: startEpoch });
      if (options?.maxEntries && options.prefix) {
        trimNamespace(options.prefix, options.maxEntries);
      }
    }
    return value;
  })();

  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlight.get(key) === promise) {
      inFlight.delete(key);
    }
  }
}

export function invalidateCache(prefixOrKey: string): void {
  for (const key of [...entries.keys()]) {
    if (key === prefixOrKey || key.startsWith(prefixOrKey)) {
      entries.delete(key);
      keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
    }
  }
  for (const key of [...inFlight.keys()]) {
    if (key === prefixOrKey || key.startsWith(prefixOrKey)) {
      inFlight.delete(key);
      keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
    }
  }
  if (!keyVersions.has(prefixOrKey)) {
    keyVersions.set(prefixOrKey, 1);
  }
}

export function clearAllCaches(): void {
  globalEpoch += 1;
  entries.clear();
  inFlight.clear();
  keyVersions.clear();
}
