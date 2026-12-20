import type { VerificationTokenStore } from './buyer-verification';
import { randomId, sleep } from './env';
import { SDK_ERROR, StakPassError } from './errors';
import type { HttpClient } from './http';
import { startPolling, type Watch } from './poll';
import { type QueueResource, retryWhileBusy, WAITING_ROOM_TOKEN_HEADER } from './queue';
import type { OrderTokenStore } from './token-store';
import {
    type CallOptions,
    type ConfirmInput,
    type ConfirmResult,
    type CreateOrderInput,
    type CreateOrderOptions,
    FINAL_ORDER_STATUSES,
    type ListOrdersParams,
    type ListOrdersResult,
    type OkResponse,
    type OrderCallOptions,
    type PartnerOrder,
    type PartnerUserTicket,
    type PayInput,
    type PaymentInitiation,
    type PollOptions,
} from './types';

export type KeyMode = 'browser' | 'server';

export interface OrdersDependencies {
    http: HttpClient;
    mode: KeyMode;
    tokens: OrderTokenStore;
    verifications: VerificationTokenStore;
    queue: QueueResource;
}

const ORDER_TOKEN_HEADER = 'X-Order-Token';
const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/** The declared fields only: the backend refuses any other key. */
function orderBody(input: CreateOrderInput, verificationToken: string) {
    const { buyer, attendeeFormAnswers } = input;
    return {
        buyer: {
            email: buyer.email,
            verificationToken,
            language: input.language,
        },
        tickets: (input.tickets ?? []).map(({ ticketId, quantity }) => ({ ticketId, quantity })),
        packs: (input.packs ?? []).map(({ ticketPackId, quantity }) => ({
            ticketPackId,
            quantity,
        })),
        promoCode: input.promoCode,
        vendorCode: input.vendorCode,
        attendeeFormAnswers: attendeeFormAnswers && {
            order: attendeeFormAnswers.order,
            tickets: attendeeFormAnswers.tickets?.map(({ ticketId, answers }) => ({
                ticketId,
                answers,
            })),
        },
    };
}

export class OrdersResource {
    private readonly http: HttpClient;
    private readonly mode: KeyMode;
    private readonly tokens: OrderTokenStore;
    private readonly verifications: VerificationTokenStore;
    private readonly queue: QueueResource;

    constructor({ http, mode, tokens, verifications, queue }: OrdersDependencies) {
        this.http = http;
        this.mode = mode;
        this.tokens = tokens;
        this.verifications = verifications;
        this.queue = queue;
    }

    /** Browser keys prove access to an order with the token returned when it was created. */
    private orderHeaders(orderId: string, options: OrderCallOptions) {
        if (this.mode !== 'browser') {
            return {};
        }

        return { [ORDER_TOKEN_HEADER]: options.orderToken ?? this.tokens.get(orderId) };
    }

    /**
     * Creates an order in `INIT` status. Its tickets are held for 15 minutes (`holdExpiresAt`), pushed
     * 15 minutes later by each `pay`, up to 45 minutes after creation; unpaid, it becomes `EXPIRED`.
     * One order holds at most `MAX_RESERVED_TICKETS_PER_ORDER` tickets (`ORDER_TOO_MANY_RESERVED_TICKETS`).
     * With a browser key the call first waits for the buyer's turn in the event's waiting room,
     * checking in as told and calling `onWaiting`, `onPaused`, `onSoldOut` or `onEntryExpired`; it
     * never sends the order twice. One admitted turn makes one order: a further order waits for a new
     * turn. The answer carries `accessToken` once; the SDK keeps it. With a
     * secret key, pass the token the page got (`waitingRoomToken`) from any publishable key of the
     * same event; the call is safe to retry: the
     * same idempotency key returns the same order for as long as the order exists.
     * Every order needs a verified buyer: the token (`buyer.verificationToken`, else the one held for
     * the address) is sent along, and without one the call fails before any request with
     * `BUYER_NOT_VERIFIED`. A 403 `BUYER_VERIFICATION_INVALID` drops the held token: verify the address
     * again. Answers to the attendee form go in `attendeeFormAnswers`; on 400 the code is one of
     * `ATTENDEE_FORM_ANSWER_REQUIRED`, `_INVALID`, `_UNKNOWN_FIELD` or `_TICKETS_MISMATCH`. `FREE_TICKET_ALREADY_CLAIMED` means the buyer already holds that free
     * ticket: `freeTicketClaim(error)` returns the existing order and ticket.
     */
    async create(input: CreateOrderInput, options: CreateOrderOptions = {}) {
        const server = this.mode === 'server';
        const { email } = input.buyer;
        const verificationToken = input.buyer.verificationToken ?? this.verifications.get(email);
        if (verificationToken === undefined || verificationToken === '') {
            throw new StakPassError(
                SDK_ERROR.BUYER_NOT_VERIFIED,
                0,
                'Verify the buyer first: call buyerVerification.start, then buyerVerification.confirm',
            );
        }
        const idempotencyKey = options.idempotencyKey ?? `sp_${randomId()}`;
        const send = (waitingRoomToken: string | undefined) =>
            this.http.request<PartnerOrder>({
                method: 'POST',
                path: 'orders',
                body: orderBody(input, verificationToken),
                headers: {
                    ...(server && { [IDEMPOTENCY_HEADER]: idempotencyKey }),
                    [WAITING_ROOM_TOKEN_HEADER]: waitingRoomToken,
                },
                retryable: server,
                signal: options.signal,
            });
        let order: PartnerOrder;
        try {
            order = await (server
                ? send(options.waitingRoomToken)
                : this.createInTurn(send, options));
        } catch (error) {
            if (error instanceof StakPassError && error.code === 'BUYER_VERIFICATION_INVALID') {
                this.verifications.forget(email);
            }
            throw error;
        }
        // The token is single-use: the order consumed it.
        this.verifications.forget(email);
        if (order.accessToken !== undefined && order.accessToken !== '') {
            this.tokens.set(order.id, order.accessToken);
        }

        return order;
    }

    /** Waits for the turn, then sends once; a lapsed or used turn rejoins the line with the same selection. */
    private async createInTurn(
        send: (waitingRoomToken: string | undefined) => Promise<PartnerOrder>,
        options: CreateOrderOptions,
    ) {
        try {
            while (true) {
                const token = await this.queue.waitForTurn(options);
                try {
                    const order = await retryWhileBusy(() => send(token), options.signal);
                    this.queue.stopCheckIns();
                    return order;
                } catch (error) {
                    await this.recoverRefusedTurn(error, options.signal);
                }
            }
        } catch (error) {
            this.queue.stopCheckIns();
            if (!options.signal?.aborted) {
                this.queue.resumeCheckIns();
            }
            throw error;
        }
    }

    /** Rejoins the line or waits after a refused turn; rethrows any other error. */
    private async recoverRefusedTurn(error: unknown, signal?: AbortSignal) {
        if (!(error instanceof StakPassError)) {
            throw error;
        }
        if (error.code === 'WAITING_ROOM_TURN_EXPIRED' || error.code === 'WAITING_ROOM_TURN_USED') {
            await this.queue.rejoin(signal);
        } else if (error.code === 'WAITING_ROOM_NOT_ADMITTED') {
            this.queue.forgetState();
            await sleep((error.retryAfter ?? 5) * 1000, signal);
        } else {
            throw error;
        }
    }

    /**
     * Cancels an unpaid order: its tickets go back on sale. 409 `PAYMENT_IN_PROGRESS` once a payment
     * was received, or while one may be in progress (up to about 20 minutes after a payment was
     * started): if it goes through, the tickets are issued; otherwise retry later.
     */
    cancel(orderId: string, options: OrderCallOptions = {}) {
        return this.http.request<OkResponse>({
            method: 'POST',
            path: `orders/${encodeURIComponent(orderId)}/cancel`,
            headers: this.orderHeaders(orderId, options),
            signal: options.signal,
        });
    }

    get(orderId: string, options: OrderCallOptions = {}) {
        return this.http.request<PartnerOrder>({
            path: `orders/${encodeURIComponent(orderId)}`,
            headers: this.orderHeaders(orderId, options),
            signal: options.signal,
        });
    }

    /** Tickets of a paid order. Empty until the order is fulfilled: see `waitForTickets`. */
    tickets(orderId: string, options: OrderCallOptions = {}) {
        return this.http.request<Array<PartnerUserTicket>>({
            path: `orders/${encodeURIComponent(orderId)}/tickets`,
            headers: this.orderHeaders(orderId, options),
            signal: options.signal,
        });
    }

    /**
     * PDF receipt of a paid order, as a `Blob` (`type` is `application/pdf`). The 404 `ORDER_NOT_FOUND`
     * also covers an order that is not `PAID` yet or a wrong token: check `get` first. The event host
     * needs the PRO or CUSTOM plan, otherwise 403 `PLAN_FEATURE_UNAVAILABLE`.
     */
    receipt(orderId: string, options: OrderCallOptions = {}) {
        return this.http.request<Blob>({
            path: `orders/${encodeURIComponent(orderId)}/receipt`,
            headers: this.orderHeaders(orderId, options),
            responseType: 'binary',
            signal: options.signal,
        });
    }

    /** Orders created by this key, always newest first: the API refuses `sortBy` and `sortOrder`. Secret keys only. */
    list(params: ListOrdersParams = {}, options: CallOptions = {}) {
        if (this.mode !== 'server') {
            throw new StakPassError(
                SDK_ERROR.SERVER_ONLY,
                0,
                'orders.list needs a secret key and must run on a server',
            );
        }

        return this.http.request<ListOrdersResult>({
            path: 'orders',
            query: { status: params.status, page: params.page, take: params.take },
            signal: options.signal,
        });
    }

    /**
     * Picks the provider and returns what the buyer needs to pay: the widget parameters for KKIAPAY,
     * a checkout URL for STRIPE. Calling it again makes the previous attempt unpayable.
     * `@stakpass/sdk/browser` has helpers that open the widget or redirect.
     */
    pay(orderId: string, input: PayInput, options: OrderCallOptions = {}) {
        return this.http.request<PaymentInitiation>({
            method: 'POST',
            path: `orders/${encodeURIComponent(orderId)}/initiate-payment`,
            body: { provider: input.provider, returnUrl: input.returnUrl },
            headers: this.orderHeaders(orderId, options),
            signal: options.signal,
        });
    }

    /**
     * Confirms an order that costs nothing: no payment is involved and fulfillment starts right away.
     * Fails with 404 `ORDER_NOT_FOUND` when the order is not free, 403 `ORDER_ALREADY_PAID` when it
     * is not in `INIT` status, and 409 `TICKET_SALES_CLOSED` when sales are closed.
     */
    confirmFree(orderId: string, options: OrderCallOptions = {}) {
        return this.http.request<OkResponse>({
            method: 'POST',
            path: `orders/${encodeURIComponent(orderId)}/confirm`,
            headers: this.orderHeaders(orderId, options),
            signal: options.signal,
        });
    }

    /**
     * Confirms an order whatever its price: a free order (`amount` 0) goes through `confirmFree`,
     * a paid one through `pay`, which needs `provider`. Costs one extra `get` to read the amount.
     */
    async confirm(
        orderId: string,
        input: ConfirmInput = {},
        options: OrderCallOptions = {},
    ): Promise<ConfirmResult> {
        const order = await this.get(orderId, options);
        if (order.amount === 0) {
            return { kind: 'FREE', result: await this.confirmFree(orderId, options) };
        }
        if (!input.provider) {
            throw new StakPassError(
                SDK_ERROR.VALIDATION_ERROR,
                0,
                'This order is not free: orders.confirm needs a provider',
            );
        }

        return {
            kind: 'PAYMENT',
            initiation: await this.pay(
                orderId,
                { provider: input.provider, returnUrl: input.returnUrl },
                options,
            ),
        };
    }

    /**
     * Polls the order until it is `PAID`, `REFUND`, `CANCELLED` or `EXPIRED`, calling `onChange` on each status
     * change. Gives up after `timeoutMs` (10 minutes by default) and on a 4xx other than 408/429.
     */
    watch(
        orderId: string,
        onChange?: (order: PartnerOrder) => void,
        options: PollOptions = {},
    ): Watch<PartnerOrder> {
        return startPolling({
            read: (signal) => this.get(orderId, { ...options, signal }),
            isDone: (order) => FINAL_ORDER_STATUSES.includes(order.status),
            onChange,
            changeKey: (order) => order.status,
            intervalMs: options.intervalMs,
            maxIntervalMs: options.maxIntervalMs,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
        });
    }

    /** Resolves with the order once its status is final. */
    waitForPayment(orderId: string, options: PollOptions = {}) {
        return this.watch(orderId, undefined, options).done;
    }

    /** A paid order issues its tickets a moment later: resolves once there is at least one. */
    waitForTickets(orderId: string, options: PollOptions = {}) {
        return startPolling({
            read: (signal) => this.tickets(orderId, { ...options, signal }),
            isDone: (tickets) => tickets.length > 0,
            intervalMs: options.intervalMs,
            maxIntervalMs: options.maxIntervalMs,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
        }).done;
    }
}

export interface PaymentReturn {
    orderId: string;
    payment: 'success' | 'cancelled';
}

/**
 * Reads the query the buyer comes back with after Stripe (`?orderId=…&payment=success|cancelled`).
 * Accepts a full URL, a `location.search` string or a `URLSearchParams`. Returns undefined when the
 * query is not a StakPass return.
 */
export function parsePaymentReturn(source: string | URLSearchParams): PaymentReturn | undefined {
    let params: URLSearchParams;
    if (typeof source === 'string') {
        const query = source.includes('?') ? source.slice(source.indexOf('?')) : source;
        params = new URLSearchParams(query);
    } else {
        params = source;
    }
    const orderId = params.get('orderId');
    const payment = params.get('payment');
    if (!orderId || (payment !== 'success' && payment !== 'cancelled')) {
        return undefined;
    }

    return { orderId, payment };
}
