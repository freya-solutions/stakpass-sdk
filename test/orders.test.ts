import { describe, expect, it } from 'vitest';
import { freeTicketClaim, parsePaymentReturn, StakPass } from '../src';
import { ADMITTED, fakeFetch, ORDER, PUBLISHABLE, rejectionOf, SECRET, sentBody } from './helpers';

const buyer = { email: 'a@b.co', verificationToken: 'vt' };
const quiet = { autoTrackView: false, maxRetries: 2 };

describe('orders with a secret key', () => {
    it('sends an idempotency key and keeps it across a retry', async () => {
        const { fetch, calls } = fakeFetch(new TypeError('offline'), { status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await sp.orders.create({ buyer, tickets: [{ ticketId: 't1', quantity: 2 }] });
        expect(calls).toHaveLength(2);
        const first = calls[0]?.init.headers['Idempotency-Key'];
        expect(first).toMatch(/^sp_[0-9a-f]{32}$/u);
        expect(calls[1]?.init.headers['Idempotency-Key']).toBe(first);
        expect(sentBody(calls[0])).toMatchObject({
            buyer,
            tickets: [{ ticketId: 't1', quantity: 2 }],
            packs: [],
        });
    });

    it('exposes the existing claim on FREE_TICKET_ALREADY_CLAIMED', async () => {
        const claim = {
            ticketId: 't1',
            orderId: 'o1',
            orderStatus: 'PAID',
            userTicketId: 'ut1',
        };
        const { fetch } = fakeFetch({
            status: 409,
            body: { message: 'FREE_TICKET_ALREADY_CLAIMED', ...claim },
        });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        const error = await rejectionOf(sp.orders.create({ buyer }));
        expect(error).toMatchObject({ code: 'FREE_TICKET_ALREADY_CLAIMED', data: claim });
        expect(freeTicketClaim(error)).toStrictEqual(claim);
        expect(freeTicketClaim(new Error('x'))).toBeUndefined();
    });

    it('exposes a claim whose order has no issued ticket yet', async () => {
        const claim = { ticketId: 't1', orderId: 'o1', orderStatus: 'INIT', userTicketId: null };
        const { fetch } = fakeFetch({
            status: 409,
            body: { message: 'FREE_TICKET_ALREADY_CLAIMED', ...claim },
        });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        expect(freeTicketClaim(await rejectionOf(sp.orders.create({ buyer })))).toStrictEqual(
            claim,
        );
    });

    it('sends the language inside the buyer', async () => {
        const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await sp.orders.create({ buyer, language: 'FR' });
        const body = sentBody(calls[0]);
        expect(body).toMatchObject({ buyer: { language: 'FR' } });
        expect(body).not.toHaveProperty('language');
    });

    it('leaves the language out when not given', async () => {
        const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await sp.orders.create({ buyer });
        const body = sentBody(calls[0]);
        expect(body).not.toHaveProperty('buyer.language');
        expect(body).not.toHaveProperty('language');
    });

    it('sends only the declared fields of an order', async () => {
        const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        const extra = { internalRef: 'x' };
        await sp.orders.create({
            buyer: { ...buyer, ...extra },
            tickets: [{ ticketId: 't1', quantity: 1, ...extra }],
            packs: [{ ticketPackId: 'p1', quantity: 2, ...extra }],
            attendeeFormAnswers: {
                order: { f1: 'a' },
                tickets: [{ ticketId: 't1', answers: { f2: 'b' }, ...extra }],
                ...extra,
            },
            language: 'EN',
        } as Parameters<typeof sp.orders.create>[0]);
        expect(sentBody(calls[0])).toStrictEqual({
            buyer: {
                email: buyer.email,
                verificationToken: 'vt',
                language: 'EN',
            },
            tickets: [{ ticketId: 't1', quantity: 1 }],
            packs: [{ ticketPackId: 'p1', quantity: 2 }],
            attendeeFormAnswers: {
                order: { f1: 'a' },
                tickets: [{ ticketId: 't1', answers: { f2: 'b' } }],
            },
        });
    });

    it('sends the attendee form answers', async () => {
        const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        const attendeeFormAnswers = {
            order: { q1: 'Acme SARL' },
            tickets: [
                { ticketId: 't1', answers: { q2: 'M' } },
                { ticketId: 't1', answers: { q2: 'L' } },
            ],
        };
        await sp.orders.create({
            buyer,
            tickets: [{ ticketId: 't1', quantity: 2 }],
            attendeeFormAnswers,
        });
        expect(sentBody(calls[0]).attendeeFormAnswers).toStrictEqual(attendeeFormAnswers);
    });

    it('lets the caller pick the idempotency key', async () => {
        const { fetch, calls } = fakeFetch({ status: 201, body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await sp.orders.create({ buyer }, { idempotencyKey: 'my-order-0001' });
        expect(calls[0]?.init.headers['Idempotency-Key']).toBe('my-order-0001');
    });

    it('never sends an order token', async () => {
        const { fetch, calls } = fakeFetch({ body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await sp.orders.get('order_1', { orderToken: 'ignored' });
        expect(calls[0]?.init.headers['X-Order-Token']).toBeUndefined();
    });

    it('lists orders with a filter', async () => {
        const { fetch, calls } = fakeFetch({ body: { data: [ORDER], total: 1 } });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await expect(sp.orders.list({ status: 'PAID', page: 2 })).resolves.toMatchObject({
            total: 1,
        });
        expect(calls[0]?.url).toBe(
            'https://api.stakpass.com/core/partner/v1/orders?status=PAID&page=2',
        );
    });
});

describe('orders with a publishable key', () => {
    it('keeps the access token once and sends it on every later call', async () => {
        const { fetch, calls } = fakeFetch(
            ADMITTED,
            { status: 201, body: { ...ORDER, accessToken: 'tok_secret' } },
            { body: ORDER },
            { body: { provider: 'STRIPE', metadata: { url: 'https://stripe', sessionId: 's' } } },
            { body: [] },
        );
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        const order = await sp.orders.create({ buyer });
        expect(calls[0]?.url).toContain('/waiting-room');
        expect(calls[1]?.init.headers['Idempotency-Key']).toBeUndefined();
        expect(calls[1]?.init.headers['X-Order-Token']).toBeUndefined();
        expect(calls[1]?.init.headers['X-Waiting-Room-Token']).toBe('wr_token');

        await sp.orders.get(order.id);
        await sp.orders.pay(order.id, {
            provider: 'STRIPE',
            returnUrl: 'https://shop.example/done',
        });
        await sp.orders.tickets(order.id);
        for (const call of calls.slice(2)) {
            expect(call.init.headers['X-Order-Token']).toBe('tok_secret');
        }
        expect(sentBody(calls[3])).toStrictEqual({
            provider: 'STRIPE',
            returnUrl: 'https://shop.example/done',
        });
    });

    it('confirms a free order with the token', async () => {
        const { fetch, calls } = fakeFetch({ body: { message: 'OK' } });
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        await sp.orders.confirmFree('order_1', { orderToken: 'tok_1' });
        expect(calls[0]?.url).toContain('/orders/order_1/confirm');
        expect(calls[0]?.init.method).toBe('POST');
        expect(calls[0]?.init.headers['X-Order-Token']).toBe('tok_1');
    });

    it('confirm picks confirm for a free order and initiate-payment for a paid one', async () => {
        const { fetch, calls } = fakeFetch(
            { body: { ...ORDER, amount: 0 } },
            { body: { message: 'OK' } },
            { body: { ...ORDER, amount: 5000 } },
            { body: { provider: 'KKIAPAY', metadata: {} } },
        );
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        const free = await sp.orders.confirm('order_1', {}, { orderToken: 't' });
        expect(free.kind).toBe('FREE');
        expect(calls[1]?.url).toContain('/orders/order_1/confirm');
        const paid = await sp.orders.confirm(
            'order_1',
            { provider: 'KKIAPAY' },
            { orderToken: 't' },
        );
        expect(paid.kind).toBe('PAYMENT');
        expect(calls[3]?.url).toContain('/orders/order_1/initiate-payment');
    });

    it('confirm needs a provider for a paid order', async () => {
        const { fetch } = fakeFetch({ body: { ...ORDER, amount: 5000 } });
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        await expect(sp.orders.confirm('order_1', {}, { orderToken: 't' })).rejects.toMatchObject({
            code: 'VALIDATION_ERROR',
        });
    });

    it('lets the caller pass a token it holds', async () => {
        const { fetch, calls } = fakeFetch({ body: ORDER });
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        await sp.orders.get('order_9', { orderToken: 'tok_other' });
        expect(calls[0]?.init.headers['X-Order-Token']).toBe('tok_other');
    });

    it('cannot list orders', () => {
        const { fetch, calls } = fakeFetch({});
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        expect(() => sp.orders.list()).toThrowError(
            expect.objectContaining({ code: 'SERVER_ONLY' }),
        );
        expect(calls).toHaveLength(0);
    });
});

describe('waiting for an order', () => {
    const fast = { intervalMs: 1, maxIntervalMs: 2 };

    it('reports each status change and resolves on PAID', async () => {
        const { fetch } = fakeFetch(
            { body: { ...ORDER, status: 'INIT' } },
            { body: { ...ORDER, status: 'INIT' } },
            { body: { ...ORDER, status: 'PENDING' } },
            { body: { ...ORDER, status: 'PAID' } },
        );
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        const seen: Array<string> = [];
        const order = await sp.orders.watch(
            'order_1',
            (next) => {
                seen.push(next.status);
            },
            fast,
        ).done;
        expect(order.status).toBe('PAID');
        expect(seen).toStrictEqual(['INIT', 'PENDING', 'PAID']);
    });

    it('keeps going through a network error but stops on a 404', async () => {
        const ok = fakeFetch(new TypeError('offline'), { body: { ...ORDER, status: 'PAID' } });
        const sp = StakPass.init({ secretKey: SECRET, fetch: ok.fetch, maxRetries: 0 });
        await expect(sp.orders.waitForPayment('order_1', fast)).resolves.toMatchObject({
            status: 'PAID',
        });

        const gone = fakeFetch({ status: 404, body: { message: 'ORDER_NOT_FOUND' } });
        const other = StakPass.init({ secretKey: SECRET, fetch: gone.fetch, maxRetries: 0 });
        await expect(other.orders.waitForPayment('x', fast)).rejects.toMatchObject({
            code: 'ORDER_NOT_FOUND',
        });
    });

    it('can be stopped', async () => {
        const { fetch } = fakeFetch({ body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        const watch = sp.orders.watch('order_1', undefined, fast);
        watch.stop();
        await expect(watch.done).rejects.toMatchObject({ code: 'ABORTED' });
    });

    it('gives up after the timeout', async () => {
        const { fetch } = fakeFetch({ body: ORDER });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await expect(
            sp.orders.waitForPayment('order_1', { ...fast, timeoutMs: 20 }),
        ).rejects.toMatchObject({
            code: 'TIMEOUT',
        });
    });

    it('waits for the tickets of a paid order', async () => {
        const ticket = {
            id: 'ut_1',
            code: 'ABC',
            status: 'UNVERIFIED',
            ticketId: 't1',
            orderId: 'order_1',
        };
        const { fetch } = fakeFetch({ body: [] }, { body: [ticket] });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await expect(sp.orders.waitForTickets('order_1', fast)).resolves.toStrictEqual([ticket]);
    });
});

describe('parsePaymentReturn', () => {
    it('reads the query Stripe sends the buyer back with', () => {
        expect(parsePaymentReturn('?orderId=o1&payment=success')).toStrictEqual({
            orderId: 'o1',
            payment: 'success',
        });
        expect(
            parsePaymentReturn('https://shop.example/done?x=1&orderId=o2&payment=cancelled'),
        ).toStrictEqual({
            orderId: 'o2',
            payment: 'cancelled',
        });
        expect(parsePaymentReturn(new URLSearchParams('orderId=o3&payment=success'))).toMatchObject(
            {
                orderId: 'o3',
            },
        );
    });

    it('returns nothing for any other query', () => {
        expect(parsePaymentReturn('?orderId=o1')).toBeUndefined();
        expect(parsePaymentReturn('?orderId=o1&payment=maybe')).toBeUndefined();
        expect(parsePaymentReturn('')).toBeUndefined();
    });
});

describe('orders.receipt', () => {
    it('returns the PDF as a blob and sends the order token with a publishable key', async () => {
        const calls: Array<{ url: string; headers: Record<string, string> }> = [];
        const fetch = ((url: string, init: { headers: Record<string, string> }) => {
            calls.push({ url, headers: init.headers });

            return Promise.resolve(
                new Response('%PDF-1.4', {
                    headers: { 'Content-Type': 'application/pdf' },
                }),
            );
        }) as unknown as typeof globalThis.fetch;
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, ...quiet });
        const pdf = await sp.orders.receipt('order_1', { orderToken: 'tok' });
        expect(await pdf.text()).toBe('%PDF-1.4');
        expect(calls[0]?.url).toBe(
            'https://api.stakpass.com/core/partner/v1/orders/order_1/receipt',
        );
        expect(calls[0]?.headers['X-Order-Token']).toBe('tok');
    });

    it('throws the API error as JSON', async () => {
        const { fetch } = fakeFetch({
            status: 404,
            body: { statusCode: 404, message: 'ORDER_NOT_FOUND' },
        });
        const sp = StakPass.init({ secretKey: SECRET, fetch, ...quiet });
        await expect(sp.orders.receipt('order_1')).rejects.toMatchObject({ status: 404 });
    });
});
