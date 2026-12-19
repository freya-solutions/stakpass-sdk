import type { StakPass } from './client';
import { isBrowser } from './env';
import { SDK_ERROR, StakPassError } from './errors';
import type {
    kkiapayMetadata,
    PartnerOrder,
    PaymentBuyer,
    PaymentInitiation,
    PollOptions,
    StripeMetadata,
} from './types';

export * from './index';

const KKIAPAY_SCRIPT = 'https://cdn.kkiapay.me/k.js';

interface kkiapayGlobals {
    openKkiapayWidget(options: Record<string, unknown>): void;
    addSuccessListener(listener: (response: { transactionId?: string }) => void): void;
    addFailedListener(listener: (response?: { transactionId?: string }) => void): void;
    addKkiapayCloseListener(listener: () => void): void;
}

type kkiapayHandlers = {
    success: (response: { transactionId?: string }) => void;
    failed: (response?: { transactionId?: string }) => void;
    close: () => void;
};

let widgetLoading: Promise<kkiapayGlobals> | undefined;
let handlers: kkiapayHandlers | undefined;

function widgetGlobals() {
    return globalThis as unknown as Partial<kkiapayGlobals>;
}

function loadkkiapay(): Promise<kkiapayGlobals> {
    if (!isBrowser()) {
        return Promise.reject(
            new StakPassError(SDK_ERROR.BROWSER_ONLY, 0, 'The payment widget runs in a page only'),
        );
    }
    widgetLoading ??= new Promise<kkiapayGlobals>((resolve, reject) => {
        const ready = () => {
            const globals = widgetGlobals();
            if (
                globals.openKkiapayWidget &&
                globals.addSuccessListener &&
                globals.addFailedListener &&
                globals.addKkiapayCloseListener
            ) {
                // k.js keeps only the last listener of each kind: register once, dispatch to the
                // payment in progress.
                globals.addSuccessListener((response) => handlers?.success(response));
                globals.addFailedListener((response) => handlers?.failed(response));
                globals.addKkiapayCloseListener(() => handlers?.close());
                resolve(globals as kkiapayGlobals);
                return;
            }
            reject(
                new StakPassError(
                    SDK_ERROR.WIDGET_UNAVAILABLE,
                    0,
                    'The payment widget failed to load',
                ),
            );
        };
        const script = document.createElement('script');
        script.src = KKIAPAY_SCRIPT;
        script.async = true;
        script.onload = ready;
        script.onerror = () => {
            reject(
                new StakPassError(
                    SDK_ERROR.WIDGET_UNAVAILABLE,
                    0,
                    `Could not load ${KKIAPAY_SCRIPT}. Check your Content-Security-Policy and network.`,
                ),
            );
        };
        document.head.append(script);
    });
    // A failed load can be retried by the next payment.
    widgetLoading.catch(() => {
        widgetLoading = undefined;
    });

    return widgetLoading;
}

export interface kkiapayResult {
    transactionId?: string;
}

/**
 * Opens the kkiapay widget for a `KKIAPAY` initiation. Resolves when the buyer pays. Rejects with
 * `PAYMENT_CLOSED` when the buyer closes the widget, and with `PAYMENT_FAILED` when the buyer
 * closes it after the operator refused the payment; its `data.transactionId` is kkiapay's
 * transaction, when the widget sends it. A retry inside the widget that succeeds resolves as paid.
 * Tell the buyer, for instance: "Payment refused by the operator, try another payment method."
 * A paid widget does not mean a paid order: confirm with `orders.waitForPayment`, which `checkout` does.
 * The page's Content-Security-Policy must allow `https://cdn.kkiapay.me` and kkiapay's frames.
 */
export async function payWithkkiapay(
    metadata: kkiapayMetadata,
    options: { buyer?: PaymentBuyer; theme?: string } = {},
): Promise<kkiapayResult> {
    const widget = await loadkkiapay();
    // The widget stringifies keys that are present but undefined.
    const widgetOptions = Object.fromEntries(
        Object.entries({
            email: options.buyer?.email,
            fullname: options.buyer?.name,
            phone: options.buyer?.phone,
            theme: options.theme,
        }).filter(([, value]) => value),
    );

    return new Promise<kkiapayResult>((resolve, reject) => {
        let refusal: StakPassError | undefined;
        handlers = {
            success: (response) => resolve({ transactionId: response?.transactionId }),
            failed: (response) => {
                refusal = new StakPassError(
                    SDK_ERROR.PAYMENT_FAILED,
                    0,
                    'The operator refused the payment',
                    undefined,
                    undefined,
                    undefined,
                    response?.transactionId ? { transactionId: response.transactionId } : undefined,
                );
            },
            close: () =>
                reject(
                    refusal ??
                        new StakPassError(
                            SDK_ERROR.PAYMENT_CLOSED,
                            0,
                            'The buyer closed the widget',
                        ),
                ),
        };
        widget.openKkiapayWidget({
            amount: metadata.amount,
            key: metadata.publicKey,
            sandbox: metadata.sandbox,
            reason: metadata.reason,
            data: metadata.stateData,
            ...widgetOptions,
        });
    });
}

/** Sends the buyer to the Stripe Checkout page. The page unloads; the buyer comes back to `returnUrl`. */
export function redirectToStripe(metadata: StripeMetadata) {
    if (!isBrowser()) {
        throw new StakPassError(SDK_ERROR.BROWSER_ONLY, 0, 'A redirect needs a page');
    }
    globalThis.location.assign(metadata.url);
}

export interface CheckoutOptions extends PollOptions {
    /** Required unless the order is free. */
    provider?: 'KKIAPAY' | 'STRIPE';
    /** Required for STRIPE: an HTTPS page of one of the key's sites. */
    returnUrl?: string;
    buyer?: PaymentBuyer;
    /** kkiapay only: the widget's accent color, a hex string such as `#7C3AED`. */
    theme?: string;
}

/**
 * Confirms an order end to end. A free order is confirmed without payment, then the promise waits
 * until the backend sees it paid. Otherwise, KKIAPAY: starts the payment, opens the widget, then waits until the
 * backend sees the order paid and resolves with it. STRIPE: starts the payment and redirects; the
 * promise never settles, read the result with `parsePaymentReturn` on the return page.
 * Rejects with the errors of `payWithkkiapay`, `PAYMENT_CLOSED` and `PAYMENT_FAILED` included.
 */
export async function checkout(
    sp: StakPass,
    orderId: string,
    options: CheckoutOptions,
): Promise<PartnerOrder> {
    const confirmation = await sp.orders.confirm(orderId, options, options);
    if (confirmation.kind === 'FREE') {
        return sp.orders.waitForPayment(orderId, options);
    }
    const initiation: PaymentInitiation = confirmation.initiation;
    if (initiation.provider === 'STRIPE') {
        redirectToStripe(initiation.metadata);

        return new Promise<PartnerOrder>(() => undefined);
    }
    await payWithkkiapay(initiation.metadata, { buyer: options.buyer, theme: options.theme });

    return sp.orders.waitForPayment(orderId, options);
}
