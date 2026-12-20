import { afterEach, describe, expect, it, vi } from 'vitest';
import { StakPass } from '../src';
import { ADMITTED, fakeFetch, ORDER, PUBLISHABLE, pretendBrowser, rejectionOf } from './helpers';

const metadata = {
    amount: 5000,
    publicKey: 'kkia_pub',
    sandbox: true,
    reason: 'Tickets',
    stateData: { orderId: 'order_1' },
};

/** A page whose script tag "loads" the widget at once; `events` is what the widget fires, in order. */
function pageWithWidget(...events: Array<'success' | 'failed' | 'close'>) {
    const scope = globalThis as Record<string, unknown>;
    const listeners: Record<string, (arg?: unknown) => void> = {};
    const responses = {
        success: { transactionId: 'tx_1' },
        failed: { transactionId: 'tx_2', reason: { message: 'declined' } },
        close: undefined,
    };
    const open = vi.fn(() => {
        for (const event of events) {
            listeners[event]?.(responses[event]);
        }
    });
    const script: { src?: string; onload?: () => void; onerror?: () => void } = {};
    const restore = pretendBrowser({
        createElement: () => script,
        head: {
            append: () => {
                scope.openKkiapayWidget = open;
                scope.addSuccessListener = (listener: () => void) => {
                    listeners.success = listener;
                };
                scope.addFailedListener = (listener: () => void) => {
                    listeners.failed = listener;
                };
                scope.addKkiapayCloseListener = (listener: () => void) => {
                    listeners.close = listener;
                };
                script.onload?.();
            },
        },
    });

    return { open, script, restore };
}

/** The widget loader caches the script per page: each test gets a fresh page. */
function freshBrowserModule() {
    vi.resetModules();

    return import('../src/browser');
}

describe('kkiapay widget', () => {
    let restore: (() => void) | undefined;
    afterEach(() => {
        restore?.();
        for (const name of [
            'openKkiapayWidget',
            'addSuccessListener',
            'addFailedListener',
            'addKkiapayCloseListener',
        ]) {
            Reflect.deleteProperty(globalThis, name);
        }
    });

    it('passes the theme to the widget', async () => {
        const page = pageWithWidget('success');
        ({ restore } = page);
        const { payWithkkiapay } = await freshBrowserModule();
        await payWithkkiapay(metadata, { theme: '#7C3AED' });
        expect(page.open).toHaveBeenCalledWith(expect.objectContaining({ theme: '#7C3AED' }));
    });

    it('opens the widget with the payment parameters and the buyer', async () => {
        const page = pageWithWidget('success');
        ({ restore } = page);
        const { payWithkkiapay } = await freshBrowserModule();
        const result = await payWithkkiapay(metadata, {
            buyer: { email: 'a@b.co', name: 'Ada' },
        });
        expect(result).toStrictEqual({ transactionId: 'tx_1' });
        expect(page.script.src).toBe('https://cdn.kkiapay.me/k.js');
        expect(page.open).toHaveBeenCalledWith({
            amount: 5000,
            key: 'kkia_pub',
            sandbox: true,
            reason: 'Tickets',
            data: { orderId: 'order_1' },
            email: 'a@b.co',
            fullname: 'Ada',
        });
    });

    it('rejects when the buyer closes the widget', async () => {
        const page = pageWithWidget('close');
        ({ restore } = page);
        const { payWithkkiapay } = await freshBrowserModule();
        await expect(payWithkkiapay(metadata)).rejects.toMatchObject({ code: 'PAYMENT_CLOSED' });
    });

    it('rejects with the refused transaction when the buyer closes the widget after a refusal', async () => {
        const page = pageWithWidget('failed', 'close');
        ({ restore } = page);
        const { payWithkkiapay } = await freshBrowserModule();
        const error = await rejectionOf(payWithkkiapay(metadata));
        expect(error).toMatchObject({ code: 'PAYMENT_FAILED' });
        expect((error as { data: object }).data).toStrictEqual({ transactionId: 'tx_2' });
    });

    it('resolves as paid when a retry inside the widget succeeds after a refusal', async () => {
        const page = pageWithWidget('failed', 'success');
        ({ restore } = page);
        const { payWithkkiapay } = await freshBrowserModule();
        await expect(payWithkkiapay(metadata)).resolves.toStrictEqual({ transactionId: 'tx_1' });
    });

    it('checkout passes a refused payment on as PAYMENT_FAILED', async () => {
        const page = pageWithWidget('failed', 'close');
        ({ restore } = page);
        const { checkout } = await freshBrowserModule();
        const { fetch } = fakeFetch({ body: ORDER }, { body: { provider: 'KKIAPAY', metadata } });
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, autoTrackView: false });
        await expect(
            checkout(sp, 'order_1', { provider: 'KKIAPAY', intervalMs: 1, maxIntervalMs: 2 }),
        ).rejects.toMatchObject({ code: 'PAYMENT_FAILED', data: { transactionId: 'tx_2' } });
    });

    it('needs a page', async () => {
        const { payWithkkiapay } = await freshBrowserModule();
        await expect(payWithkkiapay(metadata)).rejects.toMatchObject({ code: 'BROWSER_ONLY' });
    });

    it('checkout pays, then waits until the backend sees the order paid', async () => {
        const page = pageWithWidget('success');
        ({ restore } = page);
        const { checkout } = await freshBrowserModule();
        const { fetch, calls } = fakeFetch(
            ADMITTED,
            { status: 201, body: { ...ORDER, accessToken: 'tok' } },
            { body: ORDER },
            { body: { provider: 'KKIAPAY', metadata } },
            { body: { ...ORDER, status: 'PENDING' } },
            { body: { ...ORDER, status: 'PAID' } },
        );
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, autoTrackView: false });
        const order = await sp.orders.create({
            buyer: { email: 'a@b.co', verificationToken: 'vt' },
        });
        const paid = await checkout(sp, order.id, {
            provider: 'KKIAPAY',
            buyer: { email: 'a@b.co' },
            intervalMs: 1,
            maxIntervalMs: 2,
        });
        expect(paid.status).toBe('PAID');
        expect(calls[3]?.url).toContain('/orders/order_1/initiate-payment');
        expect(calls[3]?.init.headers['X-Order-Token']).toBe('tok');
    });

    it('checkout confirms a free order without a provider', async () => {
        const { checkout } = await freshBrowserModule();
        const { fetch, calls } = fakeFetch(
            { body: { ...ORDER, amount: 0 } },
            { body: { message: 'OK' } },
            { body: { ...ORDER, amount: 0, status: 'PAID' } },
        );
        const sp = StakPass.init({ publishableKey: PUBLISHABLE, fetch, autoTrackView: false });
        const paid = await checkout(sp, 'order_1', { intervalMs: 1, maxIntervalMs: 2 });
        expect(paid.status).toBe('PAID');
        expect(calls[1]?.url).toContain('/orders/order_1/confirm');
    });

    it('redirects to Stripe', async () => {
        const { redirectToStripe } = await freshBrowserModule();
        const assign = vi.fn();
        restore = pretendBrowser();
        (globalThis as Record<string, unknown>).location = { assign };
        redirectToStripe({ url: 'https://checkout.stripe.com/x', sessionId: 's' });
        expect(assign).toHaveBeenCalledWith('https://checkout.stripe.com/x');
        (globalThis as Record<string, unknown>).location = undefined;
    });
});
