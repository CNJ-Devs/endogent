import { isVersion, VersionConflictError } from "../contracts/version.js";

export interface VersionStore {
  currentVersion(key: string): Promise<string>;
  /** Serialize per key. Run the callback once inside the mutation transaction.
   * Commit a never-reused successor only if the callback succeeds. */
  transact<T>(key: string, attempt: (current: string, next: string) => Promise<T>): Promise<T>;
}

/** Keep one store for the lifetime of the targets. Use a shared transactional
 * store when decisions survive restarts or can reach multiple processes. */
export function createMemoryVersionStore(): VersionStore {
  const versions = new Map<string, bigint>();
  const pending = new Map<string, Promise<void>>();
  const read = (key: string) => versions.get(key) ?? 0n;
  return {
    async currentVersion(key) { return String(read(key)); },
    async transact(key, attempt) {
      const previous = pending.get(key);
      let release!: () => void;
      const slot = new Promise<void>(resolve => { release = resolve; });
      pending.set(key, slot);
      try {
        await previous;
        const current = read(key);
        const next = current + 1n;
        const result = await attempt(String(current), String(next));
        versions.set(key, next);
        return result;
      } finally {
        if (pending.get(key) === slot) pending.delete(key);
        release();
      }
    },
  };
}

/** Authorize before entering the guard. A version only establishes freshness. */
export async function runWithExpectedVersion<T>(
  store: VersionStore, key: string, expectedVersion: string, mutate: () => T | Promise<T>,
) {
  if (!key.trim() || !isVersion(expectedVersion)) throw new TypeError("Invalid target or version");
  return store.transact(key, async (current, next) => {
    if (current !== expectedVersion) throw new VersionConflictError(expectedVersion, current);
    if (!isVersion(next) || next === current) throw new TypeError("Invalid successor version");
    return { result: await mutate(), version: next };
  });
}

export function createVersionedGuard(store: VersionStore = createMemoryVersionStore()) {
  return {
    currentVersion: (key: string) => store.currentVersion(key),
    run<T>(key: string, expectedVersion: string, mutate: () => T | Promise<T>) {
      return runWithExpectedVersion(store, key, expectedVersion, mutate);
    },
  };
}
