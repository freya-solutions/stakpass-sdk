import type { QueueCallbacks } from './queue';

export type EventStatus = 'DRAFTED' | 'PUBLISHED' | 'ENDED' | 'ARCHIVED';
export type EventType = 'LIVE' | 'ONLINE';
export type TicketType = 'NORMAL' | 'GUEST';
export type DiscountType = 'FIXED' | 'PERCENTAGE';
export type PaymentProvider =
    'CASH' | 'STRIPE' | 'KKIAPAY' | 'KKIAPAY_DIRECT' | 'FEDAPAY' | 'PAYDUNYA';
/** Providers a partner site can start a payment with. */
export type OnlinePaymentProvider = Extract<PaymentProvider, 'KKIAPAY' | 'STRIPE'>;
export type OrderStatus = 'INIT' | 'PENDING' | 'PAID' | 'REFUND' | 'CANCELLED' | 'EXPIRED';
export type UserTicketStatus = 'UNVERIFIED' | 'VERIFIED' | 'REVOKED' | 'USED';

export const SHARE_PLATFORMS = [
    'LINK',
    'WHATSAPP',
    'TWITTER',
    'FACEBOOK',
    'LINKEDIN',
    'TELEGRAM',
    'INSTAGRAM',
    'EMAIL',
] as const;
export type SharePlatform = (typeof SHARE_PLATFORMS)[number];

/** Statuses an order never leaves: stop polling once it reaches one. */
export const FINAL_ORDER_STATUSES: ReadonlyArray<OrderStatus> = [
    'PAID',
    'REFUND',
    'CANCELLED',
    'EXPIRED',
];

/** Backend limits, used to validate a cart before it is sent. */
export const MAX_ORDER_LINE_QUANTITY = 100;
export const MAX_ORDER_TICKETS = 200;
/** Tickets an unpaid order may hold on ticket types and packs with a limited quantity. */
export const MAX_RESERVED_TICKETS_PER_ORDER = 20;

export interface PartnerEvent {
    id: string;
    slug: string;
    title: string;
    description: string;
    coverKey: string | null;
    logoKey: string | null;
    startingDate: string;
    endingDate: string;
    timeZone: string;
    type: EventType;
    status: EventStatus;
    categories: Array<string>;
    location: Record<string, unknown> | null;
    host: { id: string; name: string; avatarKey: string | null; avatarUrl: string | null };
    tags: Array<Record<string, unknown>>;
    enabledPaymentProviders: Array<PaymentProvider>;
    organizerBearsFees: boolean;
}

export interface PartnerTicket {
    id: string;
    title: string;
    description: string | null;
    price: number;
    /** Reduced price charged instead of `price` while the discount window is open. */
    discountPrice: number | null;
    discountStartsAt: string | null;
    discountEndsAt: string | null;
    /** Amount charged per unit right now. */
    effectivePrice: number;
    /** Regular price while a discount is active, else null. */
    originalPrice: number | null;
    /** Whole-number percentage off, 0 when no discount. */
    discountPercent: number;
    capacity: number | null;
    soldCount: number;
    /** Held by unpaid orders. */
    reservedCount: number;
    /** Left for sale now, null when unlimited. Older API versions omit it: `capacity - soldCount - reservedCount`. */
    remaining?: number | null;
    /** Display order within the event, ascending. */
    position: number;
    type: TicketType;
    /** False when the ticket is listed but cannot be bought now. */
    salesOpen: boolean;
    /** Free tickets only: whether one buyer may take this ticket more than once. */
    allowMultiplePerBuyer: boolean;
}

export interface PartnerPack {
    id: string;
    title: string;
    description: string | null;
    price: number;
    capacity: number | null;
    soldCount: number;
    /** Held by unpaid orders. */
    reservedCount: number;
    /**
     * Left for sale now, bounded by the pack's own stock and by the stock of each of its tickets;
     * null when unlimited. Older API versions omit it.
     */
    remaining?: number | null;
    items: Array<{ id: string; quantity: number; ticketId: string }>;
}

export type AttendeeFieldScope = 'ORDER' | 'TICKET';
export type AttendeeFieldType =
    | 'TEXT'
    | 'LONG_TEXT'
    | 'EMAIL'
    | 'PHONE'
    | 'NUMBER'
    | 'SELECT'
    | 'MULTI_SELECT'
    | 'CHECKBOX'
    | 'DATE';

/** A question the organizer asks buyers. */
export interface AttendeeFormField {
    id: string;
    /** `ORDER`: asked once per purchase. `TICKET`: asked once per issued ticket. */
    scope: AttendeeFieldScope;
    type: AttendeeFieldType;
    label: string;
    helpText: string | null;
    required: boolean;
    /** Set for `SELECT` and `MULTI_SELECT` only, `null` otherwise. */
    options: Array<string> | null;
    position: number;
    /** `TICKET` questions: empty means every ticket, otherwise only these tickets. */
    ticketIds: Array<string>;
}

export interface PromoCode {
    code: string;
    discountType: DiscountType;
    discountValue: number;
}

/** Value of one answer: a string (`TEXT`, `LONG_TEXT`, `EMAIL`, `PHONE`, `SELECT`, `DATE` as `YYYY-MM-DD`), a number (`NUMBER`), a boolean (`CHECKBOX`) or distinct options (`MULTI_SELECT`). */
export type AttendeeAnswerValue = string | number | boolean | Array<string>;

/** Answers of one issued ticket, keyed by question id. */
export interface TicketAttendeeAnswers {
    ticketId: string;
    answers: Record<string, AttendeeAnswerValue>;
}

/**
 * Answers sent with `orders.create`. Leave it out when the event has no form.
 * `order`: `ORDER` questions keyed by id (skip an optional question left blank).
 * `tickets`: exactly one entry per issued ticket targeted by at least one `TICKET` question. Two
 * tickets `t1` give two entries; a pack counts pack quantity × item quantity entries.
 */
export interface AttendeeFormAnswersInput {
    order?: Record<string, AttendeeAnswerValue>;
    tickets?: Array<TicketAttendeeAnswers>;
}

/** An answer as stored on the order, with the question it answered. */
export interface StoredAttendeeAnswer {
    label: string;
    type: AttendeeFieldType;
    value: AttendeeAnswerValue;
}

/** Answers stored on an order. */
export interface AttendeeFormAnswers {
    order: Record<string, StoredAttendeeAnswer> | null;
    tickets: Array<{ ticketId: string; answers: Record<string, StoredAttendeeAnswer> }> | null;
}

export interface OrderItem {
    ticketId: string;
    /** Set when the line comes from a pack. */
    ticketPackId: string | null;
    packQuantity: number | null;
    quantity: number;
    unitPrice: number;
}

export interface PartnerOrder {
    id: string;
    status: OrderStatus;
    /** Final amount the buyer pays, fees included and discount deducted. */
    amount: number;
    currency: string;
    paymentProvider: PaymentProvider | null;
    buyerEmail: string | null;
    paidAt: string | null;
    createdAt: string;
    items: Array<OrderItem>;
    /** `null` when the event has no form. */
    attendeeFormAnswers: AttendeeFormAnswers | null;
    /**
     * Until when the tickets of an unpaid order are held. Each `pay` pushes it 15 minutes later, up
     * to 45 minutes after creation; then the order becomes `EXPIRED`.
     */
    holdExpiresAt: string | null;
    /** A payment arrived after the order expired or was cancelled: it will be refunded. */
    pendingRefund: boolean;
    /** Only in the answer to `orders.create` with a publishable key, and only once. */
    accessToken?: string;
}

export interface PartnerUserTicket {
    id: string;
    /** What the entrance scan reads; null once the buyer gave the ticket to someone else. */
    code: string | null;
    /** Readable code to show the buyer, read aloud at the entrance. Cannot be scanned. */
    shortCode: string | null;
    status: UserTicketStatus;
    ticketId: string;
    orderId: string;
    /** The ticket's personal join link for an online event; null for an event in person or a ticket the buyer gave to someone else. */
    joinUrl: string | null;
    /** ISO date when the join link opens; null while the organizer has not released it. */
    joinUrlAvailableAt: string | null;
}

export interface KkiapayMetadata {
    amount: number;
    publicKey: string;
    sandbox: boolean;
    reason: string;
    stateData: Record<string, string>;
}

export interface StripeMetadata {
    /** Stripe Checkout URL to send the buyer to. */
    url: string;
    sessionId: string;
}

export type PaymentInitiation =
    | { provider: 'KKIAPAY'; metadata: KkiapayMetadata }
    | { provider: 'STRIPE'; metadata: StripeMetadata };

/** Prefills the kkiapay widget. Not sent with the order. */
export interface PaymentBuyer {
    email: string;
    name?: string;
    phone?: string;
}

export interface Buyer {
    /** Where the tickets are sent. */
    email: string;
    /**
     * Proof that the buyer owns `email`, from `buyerVerification.confirm`. Left out, `orders.create`
     * uses the token the SDK holds for this address. One of the two is required.
     */
    verificationToken?: string;
}

export interface TicketLine {
    ticketId: string;
    quantity: number;
}

export interface PackLine {
    ticketPackId: string;
    quantity: number;
}

export type Language = 'EN' | 'FR';
export interface CreateOrderInput {
    buyer: Buyer;
    tickets?: Array<TicketLine>;
    packs?: Array<PackLine>;
    promoCode?: string;
    /** Vendor tracking code of a sales link. Ignored by the backend when unknown. */
    vendorCode?: string;
    /** Answers to the attendee form (`attendeeFormFields.list`). Left out when the event has no form. */
    attendeeFormAnswers?: AttendeeFormAnswersInput;
    /** Language of the buyer's emails, sent as `buyer.language`. */
    language?: Language;
}

export interface PayInput {
    provider: OnlinePaymentProvider;
    /** HTTPS page the buyer returns to. Required for STRIPE, and its origin must be a site of the key. */
    returnUrl?: string;
}

export interface BuyerVerificationStartOptions extends CallOptions {
    /** Language of the code email. */
    language?: Language;
}

export interface BuyerVerificationConfirmOptions extends CallOptions {
    /** Used only when no account exists for the address: the account is created verified with it. */
    name?: string;
    /** Used only when no account exists for the address. */
    phone?: string;
    /** Language of the account's emails, used only when it is created. */
    language?: Language;
}

export interface BuyerVerification {
    /** Single-use, valid for this key and this address only. */
    verificationToken: string;
    expiresAt: string;
}

export interface OkResponse {
    message: string;
}

/** What `orders.confirm` did: confirmed a free order, or started the payment of a paid one. */
export type ConfirmResult =
    { kind: 'FREE'; result: OkResponse } | { kind: 'PAYMENT'; initiation: PaymentInitiation };

/** Like `PayInput`, but `provider` can be left out when the order is free. */
export type ConfirmInput = Partial<PayInput>;

/** Orders always come newest first: the API refuses `sortBy` and `sortOrder` with 400 `VALIDATION_ERROR`. */
export interface ListOrdersParams {
    status?: OrderStatus;
    page?: number;
    take?: number;
}

export interface ListOrdersResult {
    data: Array<PartnerOrder>;
    total: number;
}

export interface TrackViewInput {
    /** Defaults to the page's referrer. */
    referrer?: string;
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
}

export interface CallOptions {
    signal?: AbortSignal;
}

/** Options of a call that reads an order. */
export interface OrderCallOptions extends CallOptions {
    /** Browser keys only: use this token instead of the one stored when the order was created. */
    orderToken?: string;
}

export interface CreateOrderOptions extends CallOptions, QueueCallbacks {
    /** Secret keys only: defaults to a generated key, which makes retries safe. */
    idempotencyKey?: string;
    /** Secret keys only: the waiting-room token the buyer's page got from `queue.token()`. */
    waitingRoomToken?: string;
}

export interface PollOptions extends OrderCallOptions {
    intervalMs?: number;
    maxIntervalMs?: number;
    timeoutMs?: number;
}
