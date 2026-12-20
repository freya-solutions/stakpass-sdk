import type { StakPass } from './client';
import { isBrowser } from './env';
import { SDK_ERROR, StakPassError } from './errors';
import type {
    KkiapayMetadata,
    PartnerOrder,
    PaymentBuyer,
    PaymentInitiation,
    PollOptions,
    StripeMetadata,
} from './types';

const KKIAPAY_SCRIPT = 'https://cdn.kkiapay.me/k.js';

interface KkiapayGlobals {
    openKkiapayWidget: (options: Record<string, unknown>) => void;
    addSuccessListener: (listener: (response: { transactionId?: string }) => void) => void;
    addFailedListener: (listener: (response?: { transactionId?: string }) => void) => void;
    addKkiapayCloseListener: (listener: () => void) => void;
}

interface KkiapayHandlers {
    success: (response: { transactionId?: string }) => void;
    failed: (response?: { transactionId?: string }) => void;
    close: () => void;
}

let widgetLoading: Promise<KkiapayGlobals> | undefined;
let handlers: KkiapayHandlers | undefined;

function widgetGlobals() {
    return globalThis as unknown as Partial<KkiapayGlobals>;
}

function injectWidgetScript() {
    return new Promise<KkiapayGlobals>((resolve, reject) => {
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
                resolve(globals as KkiapayGlobals);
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
}

async function loadkkiapay(): Promise<KkiapayGlobals> {
    if (!isBrowser()) {
        throw new StakPassError(
            SDK_ERROR.BROWSER_ONLY,
            0,
            'The payment widget runs in a page only',
        );
    }
    widgetLoading ??= injectWidgetScript();
    try {
        return await widgetLoading;
    } catch (error) {
        // A failed load can be retried by the next payment.
        widgetLoading = undefined;
        throw error;
    }
}

export interface KkiapayResult {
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
    metadata: KkiapayMetadata,
    options: { buyer?: PaymentBuyer; theme?: string } = {},
): Promise<KkiapayResult> {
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

    return new Promise<KkiapayResult>((resolve, reject) => {
        let refusal: StakPassError | undefined;
        handlers = {
            success: (response) => resolve({ transactionId: response?.transactionId }),
            failed: (response) => {
                refusal = new StakPassError(
                    SDK_ERROR.PAYMENT_FAILED,
                    0,
                    'The operator refused the payment',
                    {
                        data: response?.transactionId
                            ? { transactionId: response.transactionId }
                            : undefined,
                    },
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

        return new Promise<PartnerOrder>(() => {
            // Never settles: the page unloads.
        });
    }
    await payWithkkiapay(initiation.metadata, { buyer: options.buyer, theme: options.theme });

    return sp.orders.waitForPayment(orderId, options);
}

export type {
    ApiErrorCode,
    AttendeeAnswerValue,
    AttendeeFieldScope,
    AttendeeFieldType,
    AttendeeFormAnswers,
    AttendeeFormAnswersInput,
    AttendeeFormField,
    Buyer,
    BuyerVerification,
    BuyerVerificationConfirmOptions,
    BuyerVerificationStartOptions,
    CallOptions,
    CartIssue,
    CartIssueCode,
    CartTotals,
    Catalog,
    ConfirmInput,
    ConfirmResult,
    CreateOrderInput,
    CreateOrderOptions,
    DiscountType,
    EventStatus,
    EventType,
    FreeTicketClaim,
    KeyMode,
    KkiapayMetadata,
    Language,
    ListOrdersParams,
    ListOrdersResult,
    OkResponse,
    OnlinePaymentProvider,
    OrderCallOptions,
    OrderItem,
    OrderStatus,
    PackLine,
    PartnerEvent,
    PartnerOrder,
    PartnerPack,
    PartnerTicket,
    PartnerUserTicket,
    PayInput,
    PaymentBuyer,
    PaymentInitiation,
    PaymentProvider,
    PaymentReturn,
    PollOptions,
    PromoCode,
    QueueCallbacks,
    QueueResource,
    QueueState,
    QueueStatus,
    QueueStock,
    SharePlatform,
    StakPassConfig,
    StakPassErrorOptions,
    StoredAttendeeAnswer,
    StripeMetadata,
    TicketAttendeeAnswers,
    TicketLine,
    TicketType,
    TrackViewInput,
    UserTicketStatus,
    ValidationDetail,
    WaitOptions,
    Watch,
} from './index';
export {
    API_ERROR_CODE,
    Cart,
    createCart,
    DEFAULT_BASE_URL,
    FINAL_ORDER_STATUSES,
    FREE_TICKET_ALREADY_CLAIMED,
    freeTicketClaim,
    isStakPassError,
    MAX_ORDER_LINE_QUANTITY,
    MAX_ORDER_TICKETS,
    MAX_RESERVED_TICKETS_PER_ORDER,
    parsePaymentReturn,
    SDK_ERROR,
    SHARE_PLATFORMS,
    StakPass,
    StakPassError,
} from './index';
