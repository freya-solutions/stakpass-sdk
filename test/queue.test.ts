import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCart, StakPass } from '../src';
import { ADMITTED, fakeFetch, ORDER, PUBLISHABLE, SECRET } from './helpers';

const quiet = { autoTrackView: false, maxRetries: 2 };
const buyer = { email: 'a@b.co', verificationToken: 'vt' };
const state = (status: string, extra: Record<string, unknown> = {}) => ({
    body: {
        status,
        token: `wr_${status}`,
        pollAfterSeconds: 0,
        tickets: [],
        packs: [],
        ...extra,
    },
});

describe('queue', () => {
    afterEach(() => vi.restoreAllMocks());

    describe('waiting room', () => {
        it('waits through polls, then sends the order once with the admitted token', async () => {
            const onWaiting = vi.fn();
            const onPaused = vi.fn();
            const { fetch, calls } = fakeFetch(
                state('WAITING', { position: 3 }),
                state('PAUSED'),
                state('ADMITTED'),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.orders.create({ buyer }, { onWaiting, onPaused });
            expect(calls.map((call) => call.init.method)).toStrictEqual([
                'POST',
                'GET',
                'GET',
                'POST',
            ]);
            expect(calls[1]?.init.headers['X-Waiting-Room-Token']).toBe('wr_WAITING');
            expect(calls[3]?.url).toContain('/orders');
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBe('wr_ADMITTED');
            expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ position: 3 }));
            expect(onPaused).toHaveBeenCalledTimes(1);
        });

        it('creates the order at once when admitted on join', async () => {
            const { fetch, calls } = fakeFetch(ADMITTED, { status: 201, body: ORDER });
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.orders.create({ buyer });
            expect(calls).toHaveLength(2);
        });

        it('rejoins the line when the turn lapsed, without a second order', async () => {
            const { fetch, calls } = fakeFetch(
                state('ADMITTED'),
                {
                    status: 429,
                    body: { message: 'WAITING_ROOM_TURN_EXPIRED' },
                    headers: { 'retry-after': '5' },
                },
                state('ADMITTED', { token: 'wr_again' }),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.orders.create({ buyer });
            expect(
                calls.map(
                    (call) => `${call.init.method} ${new URL(call.url).pathname.split('/').pop()}`,
                ),
            ).toStrictEqual([
                'POST waiting-room',
                'POST orders',
                'POST waiting-room',
                'POST orders',
            ]);
            expect(calls[2]?.init.headers['X-Waiting-Room-Token']).toBeUndefined();
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBe('wr_again');
        });

        it('rejoins the line for a second order once the turn made one', async () => {
            const { fetch, calls } = fakeFetch(
                state('ADMITTED'),
                { status: 201, body: ORDER },
                {
                    status: 429,
                    body: { message: 'WAITING_ROOM_TURN_USED' },
                    headers: { 'retry-after': '5' },
                },
                state('ADMITTED', { token: 'wr_again' }),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.orders.create({ buyer });
            await sp.orders.create({ buyer });
            expect(
                calls.map(
                    (call) => `${call.init.method} ${new URL(call.url).pathname.split('/').pop()}`,
                ),
            ).toStrictEqual([
                'POST waiting-room',
                'POST orders',
                'POST orders',
                'POST waiting-room',
                'POST orders',
            ]);
            expect(calls[2]?.init.headers['X-Waiting-Room-Token']).toBe('wr_ADMITTED');
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBeUndefined();
            expect(calls[4]?.init.headers['X-Waiting-Room-Token']).toBe('wr_again');
        });

        it('stops with WAITING_ROOM_ENTRY_EXPIRED once the place is lost', async () => {
            const onEntryExpired = vi.fn();
            const { fetch } = fakeFetch(state('WAITING'), {
                body: { status: 'ENTRY_EXPIRED', pollAfterSeconds: 30, tickets: [], packs: [] },
            });
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await expect(sp.orders.create({ buyer }, { onEntryExpired })).rejects.toMatchObject({
                code: 'WAITING_ROOM_ENTRY_EXPIRED',
            });
            expect(onEntryExpired).toHaveBeenCalledTimes(1);
        });

        it('joins fresh after a lost place instead of failing again', async () => {
            const { fetch, calls } = fakeFetch(
                state('WAITING'),
                { body: { status: 'ENTRY_EXPIRED', pollAfterSeconds: 30, tickets: [], packs: [] } },
                state('ADMITTED', { token: 'wr_fresh' }),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await expect(sp.orders.create({ buyer })).rejects.toMatchObject({
                code: 'WAITING_ROOM_ENTRY_EXPIRED',
            });
            await sp.orders.create({ buyer });
            expect(calls.map((call) => call.init.method)).toStrictEqual([
                'POST',
                'GET',
                'POST',
                'POST',
            ]);
            expect(calls[2]?.init.headers['X-Waiting-Room-Token']).toBeUndefined();
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBe('wr_fresh');
        });

        it('joins again when the stored token is refused', async () => {
            const { fetch, calls } = fakeFetch(
                state('WAITING'),
                { status: 401, body: { message: 'WAITING_ROOM_TOKEN_INVALID' } },
                state('ADMITTED', { token: 'wr_new' }),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.orders.create({ buyer });
            expect(calls.map((call) => call.init.method)).toStrictEqual([
                'POST',
                'GET',
                'POST',
                'POST',
            ]);
            expect(calls[2]?.init.headers['X-Waiting-Room-Token']).toBeUndefined();
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBe('wr_new');
        });

        it('waits the retry-after before checking again after a refusal', async () => {
            const { fetch, calls } = fakeFetch(
                state('ADMITTED'),
                {
                    status: 429,
                    body: { message: 'WAITING_ROOM_NOT_ADMITTED' },
                    headers: { 'retry-after': '1' },
                },
                state('ADMITTED', { token: 'wr_again' }),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            const started = Date.now();
            await sp.orders.create({ buyer });
            expect(Date.now() - started).toBeGreaterThanOrEqual(900);
            expect(calls.map((call) => call.init.method)).toStrictEqual([
                'POST',
                'POST',
                'GET',
                'POST',
            ]);
            expect(calls[3]?.init.headers['X-Waiting-Room-Token']).toBe('wr_again');
        });

        it('keeps one poller: the keep-alive stops while the order waits its turn', async () => {
            const { fetch, calls } = fakeFetch(
                state('WAITING'),
                state('WAITING'),
                state('WAITING'),
                state('ADMITTED'),
                { status: 201, body: ORDER },
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.queue.join();
            await sp.orders.create({ buyer });
            expect(calls.filter((call) => call.init.method === 'GET')).toHaveLength(3);
        });

        it('a server never joins and sends the token it was given', async () => {
            const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
            const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
            await sp.orders.create({ buyer }, { waitingRoomToken: 'wr_from_page' });
            expect(calls).toHaveLength(1);
            expect(calls[0]?.init.headers['X-Waiting-Room-Token']).toBe('wr_from_page');
            await expect(sp.queue.join()).rejects.toMatchObject({ code: 'BROWSER_ONLY' });
        });

        it('never retries a waiting-room refusal itself', async () => {
            const { fetch, calls } = fakeFetch({
                status: 429,
                body: { message: 'WAITING_ROOM_NOT_ADMITTED' },
                headers: { 'retry-after': '1' },
            });
            const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
            await expect(
                sp.orders.create({ buyer }, { waitingRoomToken: 'x' }),
            ).rejects.toMatchObject({
                code: 'WAITING_ROOM_NOT_ADMITTED',
            });
            expect(calls).toHaveLength(1);
        });

        it('exposes the token for a server once joined', async () => {
            const { fetch } = fakeFetch(state('WAITING'));
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.queue.join();
            sp.queue.stopCheckIns();
            expect(sp.queue.token()).toBe('wr_WAITING');
        });
    });

    describe('waiting room failures', () => {
        const busy = (code: string, retryAfter: string) => ({
            status: code === 'WAITING_ROOM_TOO_MANY_ENTRIES' ? 429 : 503,
            body: { message: code },
            headers: { 'retry-after': retryAfter },
        });
        const serverError = { status: 500, body: { message: 'INTERNAL_ERROR' } };

        beforeEach(() => vi.useFakeTimers());
        afterEach(() => vi.useRealTimers());

        it('keeps checking in after a failed check-in, waiting its retry-after', async () => {
            const { fetch, calls } = fakeFetch(
                state('WAITING', { pollAfterSeconds: 1 }),
                {
                    status: 429,
                    body: { message: 'RATE_LIMIT_EXCEEDED' },
                    headers: { 'retry-after': '30' },
                },
                state('WAITING', { pollAfterSeconds: 1 }),
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await sp.queue.join();
            await vi.advanceTimersByTimeAsync(1000);
            expect(calls).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(29_999);
            expect(calls).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(1);
            expect(calls).toHaveLength(3);
            sp.queue.stopCheckIns();
        });

        it('retries a busy waiting room, then throws the last refusal after 2 minutes', async () => {
            const { fetch, calls } = fakeFetch(
                busy('WAITING_ROOM_FULL', '5'),
                busy('WAITING_ROOM_TOO_MANY_ENTRIES', '5'),
                busy('WAITING_ROOM_BUSY', '5'),
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            const joined = expect(sp.queue.join()).rejects.toMatchObject({
                code: 'WAITING_ROOM_BUSY',
            });
            await vi.advanceTimersByTimeAsync(120_000);
            await joined;
            expect(calls).toHaveLength(25);
        });

        it('throws any other 503 at once', async () => {
            const { fetch, calls } = fakeFetch({ status: 503 });
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            await expect(sp.queue.join()).rejects.toMatchObject({ code: 'HTTP_503' });
            expect(calls).toHaveLength(1);
        });

        it('rejects with ABORTED when aborted while waiting its turn', async () => {
            const { fetch } = fakeFetch(state('WAITING', { pollAfterSeconds: 30 }));
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            const controller = new AbortController();
            const created = expect(
                sp.orders.create({ buyer }, { signal: controller.signal }),
            ).rejects.toMatchObject({ code: 'ABORTED', status: 0 });
            await vi.advanceTimersByTimeAsync(0);
            controller.abort();
            await created;
        });

        it('sends the order again after a busy refusal, once its retry-after passed', async () => {
            const { fetch, calls } = fakeFetch(state('ADMITTED'), busy('WAITING_ROOM_BUSY', '2'), {
                status: 201,
                body: ORDER,
            });
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            const created = sp.orders.create({ buyer });
            await vi.advanceTimersByTimeAsync(1999);
            expect(calls).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(1);
            await expect(created).resolves.toMatchObject({ id: ORDER.id });
            expect(calls.map((call) => new URL(call.url).pathname.split('/').pop())).toStrictEqual([
                'waiting-room',
                'orders',
                'orders',
            ]);
        });

        it('keeps the place checked in after a failed wait for the turn', async () => {
            const { fetch, calls } = fakeFetch(
                state('WAITING', { pollAfterSeconds: 1 }),
                serverError,
                state('WAITING', { pollAfterSeconds: 1 }),
            );
            const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
            const created = expect(sp.orders.create({ buyer })).rejects.toMatchObject({
                code: 'INTERNAL_ERROR',
            });
            await vi.advanceTimersByTimeAsync(1000);
            await created;
            expect(calls).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(1000);
            expect(calls).toHaveLength(3);
            sp.queue.stopCheckIns();
        });
    });

    describe('orders.cancel', () => {
        it('posts to the cancel route', async () => {
            const { fetch, calls } = fakeFetch({ body: { message: 'OK' } });
            const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
            await sp.orders.cancel('order_1');
            expect(calls[0]?.url).toContain('/orders/order_1/cancel');
            expect(calls[0]?.init.method).toBe('POST');
        });
    });

    describe('reserved tickets', () => {
        it('flags more than 20 tickets held on capped lines, packs expanded', () => {
            const catalog = {
                tickets: [
                    {
                        id: 't1',
                        title: 'A',
                        description: null,
                        price: 1,
                        discountPrice: null,
                        discountStartsAt: null,
                        discountEndsAt: null,
                        effectivePrice: 1,
                        originalPrice: null,
                        discountPercent: 0,
                        position: 0,
                        capacity: 100,
                        soldCount: 0,
                        reservedCount: 0,
                        type: 'NORMAL' as const,
                        salesOpen: true,
                        allowMultiplePerBuyer: false,
                    },
                    {
                        id: 't2',
                        title: 'B',
                        description: null,
                        price: 1,
                        discountPrice: null,
                        discountStartsAt: null,
                        discountEndsAt: null,
                        effectivePrice: 1,
                        originalPrice: null,
                        discountPercent: 0,
                        position: 0,
                        capacity: null,
                        soldCount: 0,
                        reservedCount: 0,
                        type: 'NORMAL' as const,
                        salesOpen: true,
                        allowMultiplePerBuyer: false,
                    },
                ],
                packs: [
                    {
                        id: 'p1',
                        title: 'Duo',
                        description: null,
                        price: 2,
                        capacity: 50,
                        soldCount: 0,
                        reservedCount: 0,
                        items: [{ id: 'i', quantity: 2, ticketId: 't2' }],
                    },
                ],
            };
            const cart = createCart().setTicket('t1', 12).setPack('p1', 4).setTicket('t2', 50);
            expect(cart.reservedTicketCount(catalog)).toBe(20);
            expect(cart.validate(catalog)).not.toContainEqual({
                code: 'TOO_MANY_RESERVED_TICKETS',
            });
            cart.setTicket('t1', 13);
            expect(cart.validate(catalog)).toContainEqual({ code: 'TOO_MANY_RESERVED_TICKETS' });
        });

        it('counts held tickets as unavailable', () => {
            const catalog = {
                tickets: [
                    {
                        id: 't1',
                        title: 'A',
                        description: null,
                        price: 1,
                        discountPrice: null,
                        discountStartsAt: null,
                        discountEndsAt: null,
                        effectivePrice: 1,
                        originalPrice: null,
                        discountPercent: 0,
                        position: 0,
                        capacity: 10,
                        soldCount: 5,
                        reservedCount: 4,
                        type: 'NORMAL' as const,
                        salesOpen: true,
                        allowMultiplePerBuyer: false,
                    },
                ],
            };
            expect(createCart().setTicket('t1', 2).validate(catalog)).toContainEqual({
                code: 'INSUFFICIENT_STOCK',
                id: 't1',
            });
        });
    });
});
