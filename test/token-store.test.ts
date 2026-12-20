import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StakPass } from '../src';
import { DEFAULT_ORDER_TOKEN_TTL_MS, ORDER_TOKEN_PREFIX, TokenStore } from '../src/token-store';
import { ADMITTED, fakeFetch, MemoryStorage, ORDER, PUBLISHABLE, pretendBrowser } from './helpers';

const quiet = { autoTrackView: false, maxRetries: 0 };
const KEY = `${ORDER_TOKEN_PREFIX}order_1`;
const DAY_MS = 24 * 60 * 60 * 1000;

function page(local?: Storage, session?: Storage) {
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);
    const restore = pretendBrowser();

    return () => {
        restore();
        vi.unstubAllGlobals();
    };
}

/** Creates order_1 in one client, then reads it from a second one, as a new tab would. */
async function tokenSeenByNewClient(config: { orderTokenTtlMs?: number } = {}) {
    const first = fakeFetch(ADMITTED, { status: 201, body: { ...ORDER, accessToken: 'tok_1' } });
    await StakPass.init({
        publishableKey: PUBLISHABLE,
        fetch: first.fetch,
        ...quiet,
        ...config,
    }).orders.create({ buyer: { email: 'a@b.co', verificationToken: 'vt' } });

    return async () => {
        const second = fakeFetch({ body: ORDER });
        await StakPass.init({
            publishableKey: PUBLISHABLE,
            fetch: second.fetch,
            ...quiet,
        }).orders.get('order_1');

        return second.calls[0]?.init.headers['X-Order-Token'];
    };
}

describe('order token storage', () => {
    let restore: () => void;
    afterEach(() => {
        restore();
        vi.useRealTimers();
    });

    it('keeps the token in localStorage with an expiry, readable by a new client', async () => {
        const local = new MemoryStorage();
        const session = new MemoryStorage();
        restore = page(local, session);
        vi.useFakeTimers({ now: 1_000_000 });
        const read = await tokenSeenByNewClient();
        expect(JSON.parse(local.getItem(KEY) ?? '')).toStrictEqual({
            value: 'tok_1',
            expiresAt: 1_000_000 + DEFAULT_ORDER_TOKEN_TTL_MS,
        });
        expect(session).toHaveLength(0);
        expect(await read()).toBe('tok_1');
    });

    it('drops a token past orderTokenTtlMs on read', async () => {
        const local = new MemoryStorage();
        restore = page(local);
        vi.useFakeTimers({ now: 1_000_000 });
        const read = await tokenSeenByNewClient({ orderTokenTtlMs: DAY_MS });
        vi.setSystemTime(1_000_000 + DAY_MS - 1);
        expect(await read()).toBe('tok_1');
        const store = new TokenStore({ prefix: ORDER_TOKEN_PREFIX, ttlMs: DAY_MS });
        vi.setSystemTime(1_000_000 + DAY_MS);
        expect(store.get('order_1')).toBeUndefined();
        expect(local.getItem(KEY)).toBeNull();
    });

    it('purges expired entries when a client starts', () => {
        const local = new MemoryStorage();
        local.setItem(KEY, JSON.stringify({ value: 't', expiresAt: Date.now() - 1 }));
        local.setItem(
            `${ORDER_TOKEN_PREFIX}order_2`,
            JSON.stringify({ value: 't', expiresAt: Date.now() + DAY_MS }),
        );
        restore = page(local);
        StakPass.init({ publishableKey: PUBLISHABLE, fetch: fakeFetch().fetch, ...quiet });
        expect(local.getItem(KEY)).toBeNull();
        expect(local.getItem(`${ORDER_TOKEN_PREFIX}order_2`)).not.toBeNull();
    });

    it('falls back to sessionStorage when localStorage refuses writes', async () => {
        const session = new MemoryStorage();
        restore = page(new MemoryStorage(true), session);
        const read = await tokenSeenByNewClient();
        expect(JSON.parse(session.getItem(KEY) ?? '')).toMatchObject({ value: 'tok_1' });
        expect(await read()).toBe('tok_1');
    });

    it('keeps the token in memory without any storage', async () => {
        restore = page();
        const { fetch, calls } = fakeFetch(
            ADMITTED,
            { status: 201, body: { ...ORDER, accessToken: 'tok_1' } },
            { body: ORDER },
        );
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        await sp.orders.create({ buyer: { email: 'a@b.co', verificationToken: 'vt' } });
        const read = await tokenSeenByNewClient();
        await sp.orders.get('order_1');
        expect(calls[2]?.init.headers['X-Order-Token']).toBe('tok_1');
        expect(await read()).toBeUndefined();
    });

    it('reads a bare token left in sessionStorage by an earlier version', () => {
        const session = new MemoryStorage();
        session.setItem(KEY, 'tok_legacy');
        restore = page(new MemoryStorage(), session);
        const store = new TokenStore({ prefix: ORDER_TOKEN_PREFIX, ttlMs: DAY_MS });
        expect(store.get('order_1')).toBe('tok_legacy');
    });
});

describe('TokenStore', () => {
    let local: MemoryStorage;
    let session: MemoryStorage;
    let restore: () => void;
    beforeEach(() => {
        local = new MemoryStorage();
        session = new MemoryStorage();
        restore = page(local, session);
    });
    afterEach(() => {
        restore();
        vi.useRealTimers();
    });

    it('reads storage before memory, so a value written by another tab wins', () => {
        const tab = new TokenStore({ prefix: 'p:', ttlMs: DAY_MS });
        const otherTab = new TokenStore({ prefix: 'p:', ttlMs: DAY_MS });
        tab.set('a', 'old');
        otherTab.set('a', 'new');
        expect(tab.get('a')).toBe('new');
        otherTab.forget('a');
        expect(tab.get('a')).toBeUndefined();
    });

    it('forgets an id in every store', () => {
        const store = new TokenStore({ prefix: 'p:', ttlMs: DAY_MS });
        session.setItem('p:a', 'legacy');
        store.set('a', 'v');
        store.forget('a');
        expect(local.getItem('p:a')).toBeNull();
        expect(session.getItem('p:a')).toBeNull();
        expect(store.get('a')).toBeUndefined();
    });

    it('takes another prefix and a per-entry lifetime', () => {
        vi.useFakeTimers({ now: 0 });
        const store = new TokenStore({ prefix: 'stakpass:other:', ttlMs: DAY_MS });
        store.set('a', 'short', 1000);
        store.set('b', 'long');
        expect(local.getItem('stakpass:other:a')).not.toBeNull();
        vi.setSystemTime(1000);
        expect(store.get('a')).toBeUndefined();
        expect(store.get('b')).toBe('long');
    });

    it('replaces a value even when the first store refuses the write', () => {
        const store = new TokenStore({ prefix: 'p:', ttlMs: DAY_MS });
        store.set('a', 'old');
        vi.spyOn(local, 'setItem').mockImplementation(() => {
            throw new Error('QuotaExceededError');
        });
        store.set('a', 'new');
        expect(local.getItem('p:a')).toBeNull();
        expect(store.get('a')).toBe('new');
    });

    it('keeps a value set with an infinite lifetime', () => {
        const store = new TokenStore({ prefix: 'p:', ttlMs: Number.POSITIVE_INFINITY });
        store.set('a', 'v');
        expect(store.get('a')).toBe('v');
    });

    it('expires entries held in memory', () => {
        restore();
        restore = page();
        vi.useFakeTimers({ now: 0 });
        const store = new TokenStore({ prefix: 'p:', ttlMs: 1000 });
        store.set('a', 'v');
        expect(store.get('a')).toBe('v');
        vi.setSystemTime(1000);
        expect(store.get('a')).toBeUndefined();
    });
});
