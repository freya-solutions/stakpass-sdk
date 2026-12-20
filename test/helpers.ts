import { vi } from 'vitest';

export interface Call {
    url: string;
    init: RequestInit & { headers: Record<string, string> };
}

export type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that answers from a queue and records every call. */
export function fakeFetch(...replies: Array<Reply>) {
    const calls: Array<Call> = [];
    const queue = [...replies];
    const impl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init as Call['init'] });
        const reply = queue.length > 1 ? queue.shift() : queue[0];
        if (reply instanceof Error) {
            return Promise.reject(reply);
        }
        const status = reply?.status ?? 200;

        return Promise.resolve(
            new Response(reply?.body === undefined ? '' : JSON.stringify(reply.body), {
                status,
                headers: reply?.headers,
            }),
        );
    });

    return { fetch: impl as unknown as typeof fetch, calls };
}

export const PUBLISHABLE = 'spk_pub_test';
export const SECRET = 'spk_live_test';

export const ORDER = {
    id: 'order_1',
    status: 'INIT',
    amount: 5000,
    currency: 'XOF',
    paymentProvider: null,
    buyerEmail: 'a@b.co',
    attendeeFormAnswers: null,
    paidAt: null,
    createdAt: '2026-10-21T00:00:00.000Z',
    items: [],
    holdExpiresAt: '2026-10-21T00:15:00.000Z',
    pendingRefund: false,
};

/** A waiting-room answer: the turn has come. */
export const ADMITTED = {
    body: {
        status: 'ADMITTED',
        token: 'wr_token',
        pollAfterSeconds: 5,
        tickets: [],
        packs: [],
    },
};

/** The JSON body a recorded call sent. */
export function sentBody(call: Call | undefined): Record<string, unknown> {
    return JSON.parse(String(call?.init.body)) as Record<string, unknown>;
}

/** What `promise` rejects with; fails the test when it resolves. */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    throw new Error('Expected the promise to reject');
}

/** Pretends the code runs in a page, as `isBrowser` sees it. */
export function pretendBrowser(extra: Record<string, unknown> = {}) {
    const scope = globalThis as Record<string, unknown>;
    scope.window = {};
    scope.document = { referrer: '', ...extra };

    return () => {
        scope.window = undefined;
        scope.document = undefined;
    };
}

/** A Web Storage kept in a Map; `blocked` makes every write throw, as a full or denied store does. */
export class MemoryStorage implements Storage {
    private readonly items = new Map<string, string>();

    constructor(private readonly blocked = false) {}

    get length() {
        return this.items.size;
    }

    key(index: number) {
        return [...this.items.keys()][index] ?? null;
    }

    getItem(key: string) {
        return this.items.get(key) ?? null;
    }

    setItem(key: string, value: string) {
        if (this.blocked) {
            throw new Error('QuotaExceededError');
        }
        this.items.set(key, value);
    }

    removeItem(key: string) {
        this.items.delete(key);
    }

    clear() {
        this.items.clear();
    }
}
