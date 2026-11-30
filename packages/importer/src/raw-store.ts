// Injectable raw-file store for the export import (plan 10 step 1: the raw upload lives outside
// the database only until the import is confirmed, at most delete_raw_after = 72 hours).
// Production backs this with the S3 `exports` bucket; tests use memoryRawStore().

export interface RawStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** In-memory RawStore for tests and local runs. Copies on put, so callers cannot alias bytes. */
export function memoryRawStore(): RawStore {
  const files = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) {
      files.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return files.get(key) ?? null;
    },
    async delete(key) {
      files.delete(key);
    },
  };
}
