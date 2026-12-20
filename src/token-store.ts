import { safeStorage } from './env';

export const ORDER_TOKEN_PREFIX = 'stakpass:order-token:';
export const DEFAULT_ORDER_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface Entry {
    value: string;
    expiresAt: number;
}

interface TokenStoreOptions {
    /** Storage key prefix; the id is appended. */
    prefix: string;
    /** Lifetime of an entry when `set` is given none. */
    ttlMs: number;
}

/** A JSON entry, or a bare token. A missing expiry never expires (JSON writes Infinity as null). */
function parse(raw: string): Entry {
    try {
        const entry = JSON.parse(raw) as Partial<Entry> | null;
        if (typeof entry?.value === 'string') {
            const { expiresAt } = entry;

            return {
                value: entry.value,
                expiresAt: typeof expiresAt === 'number' ? expiresAt : Number.POSITIVE_INFINITY,
            };
        }
    } catch {
        // Not JSON: a bare token.
    }

    return { value: raw, expiresAt: Number.POSITIVE_INFINITY };
}

function remove(storage: Storage, key: string) {
    try {
        storage.removeItem(key);
    } catch {
        // Nothing to clean up.
    }
}

/**
 * Tokens kept per id with an expiry, in `localStorage` so another tab or a link opened later can
 * read them, falling back to `sessionStorage`, then memory. Storage is read before memory since
 * another tab may have written a newer value. Expired entries are removed on read and at creation.
 */
export class TokenStore {
    private readonly memory = new Map<string, Entry>();
    private readonly storages = [safeStorage('localStorage'), safeStorage('sessionStorage')].filter(
        (storage) => storage !== undefined,
    );

    constructor(private readonly options: TokenStoreOptions) {
        this.purge();
    }

    get(id: string): string | undefined {
        const key = this.options.prefix + id;
        const now = Date.now();
        for (const storage of this.storages) {
            const raw = storage.getItem(key);
            if (raw === null) {
                continue;
            }
            const entry = parse(raw);
            if (entry.expiresAt > now) {
                return entry.value;
            }
            remove(storage, key);
        }
        const entry = this.memory.get(id);
        if (entry && entry.expiresAt <= now) {
            this.memory.delete(id);

            return undefined;
        }

        return entry?.value;
    }

    set(id: string, value: string, ttlMs = this.options.ttlMs) {
        const key = this.options.prefix + id;
        const entry = { value, expiresAt: Date.now() + ttlMs };
        // An older value left in a store read earlier would hide the new one.
        this.forget(id);
        for (const storage of this.storages) {
            try {
                storage.setItem(key, JSON.stringify(entry));

                return;
            } catch {
                // Full or blocked: try the next store.
            }
        }
        this.memory.set(id, entry);
    }

    forget(id: string) {
        this.memory.delete(id);
        for (const storage of this.storages) {
            remove(storage, this.options.prefix + id);
        }
    }

    private purge() {
        const now = Date.now();
        for (const storage of this.storages) {
            const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
            for (const key of keys) {
                if (!key?.startsWith(this.options.prefix)) {
                    continue;
                }
                const raw = storage.getItem(key);
                if (raw !== null && parse(raw).expiresAt <= now) {
                    remove(storage, key);
                }
            }
        }
    }
}

/** Order access tokens of a browser key. */
export class OrderTokenStore extends TokenStore {
    constructor(ttlMs = DEFAULT_ORDER_TOKEN_TTL_MS) {
        super({ prefix: ORDER_TOKEN_PREFIX, ttlMs });
    }
}
