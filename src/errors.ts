import type { API_ERROR_CODE } from './error-codes.generated';

export type ApiErrorCode = keyof typeof API_ERROR_CODE;

/**
 * Codes the SDK raises itself, next to the backend's (`ORDER_NOT_FOUND`, `INVALID_API_KEY`...).
 * The backend also answers `VALIDATION_ERROR`; only its answer carries `details`.
 */
export const SDK_ERROR = {
    INVALID_CONFIG: 'INVALID_CONFIG',
    SECRET_KEY_IN_BROWSER: 'SECRET_KEY_IN_BROWSER',
    SERVER_ONLY: 'SERVER_ONLY',
    BROWSER_ONLY: 'BROWSER_ONLY',
    NETWORK_ERROR: 'NETWORK_ERROR',
    TIMEOUT: 'TIMEOUT',
    ABORTED: 'ABORTED',
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    WIDGET_UNAVAILABLE: 'WIDGET_UNAVAILABLE',
    PAYMENT_CLOSED: 'PAYMENT_CLOSED',
    PAYMENT_FAILED: 'PAYMENT_FAILED',
    BUYER_NOT_VERIFIED: 'BUYER_NOT_VERIFIED',
} as const;

/** Backend code of `orders.create` when the buyer already holds this free ticket. */
export const FREE_TICKET_ALREADY_CLAIMED = 'FREE_TICKET_ALREADY_CLAIMED' satisfies ApiErrorCode;

/** What the backend adds to a `FREE_TICKET_ALREADY_CLAIMED` answer: the claim that already exists. */
export interface FreeTicketClaim {
    ticketId: string;
    orderId: string;
    orderStatus: string;
    /** `null` until the existing order has an issued ticket. */
    userTicketId: string | null;
}

/** One rule a field of a `VALIDATION_ERROR` failed; `field` is dotted through nested objects and arrays (`buyer.email`). */
export interface ValidationDetail {
    field: string;
    rule: string;
    message: string;
}

/** What a `StakPassError` carries besides its code, status and message. */
export interface StakPassErrorOptions extends ErrorOptions {
    /** The failed rules of a `VALIDATION_ERROR`. */
    details?: Array<ValidationDetail>;
    /** Seconds to wait, from the `Retry-After` header of a 429. */
    retryAfter?: number;
    requestId?: string;
    /** Fields the backend sent next to the code, e.g. the claim of a `FREE_TICKET_ALREADY_CLAIMED`. */
    data?: Record<string, unknown>;
}

export class StakPassError extends Error {
    override readonly name = 'StakPassError';
    readonly details?: Array<ValidationDetail>;
    readonly retryAfter?: number;
    readonly requestId?: string;
    readonly data?: Record<string, unknown>;

    constructor(
        /** A backend code (`ORDER_NOT_FOUND`, `RATE_LIMIT_EXCEEDED`...) or one of `SDK_ERROR`. */
        readonly code: string,
        /** HTTP status, 0 when no answer came back. */
        readonly status: number,
        message?: string,
        options?: StakPassErrorOptions,
    ) {
        super(message ?? code, options);
        this.details = options?.details;
        this.retryAfter = options?.retryAfter;
        this.requestId = options?.requestId;
        this.data = options?.data;
    }
}

export function isStakPassError(error: unknown): error is StakPassError {
    return error instanceof StakPassError;
}

/** The existing claim when `error` is a `FREE_TICKET_ALREADY_CLAIMED`, else `undefined`. */
export function freeTicketClaim(error: unknown): FreeTicketClaim | undefined {
    if (!isStakPassError(error) || error.code !== FREE_TICKET_ALREADY_CLAIMED) {
        return undefined;
    }
    const { ticketId, orderId, orderStatus, userTicketId } = error.data ?? {};
    if (
        typeof ticketId !== 'string' ||
        typeof orderId !== 'string' ||
        typeof orderStatus !== 'string' ||
        (typeof userTicketId !== 'string' && userTicketId !== null)
    ) {
        return undefined;
    }

    return { ticketId, orderId, orderStatus, userTicketId };
}

const HTTP_BAD_REQUEST = 400;

/** The backend puts its code in `message`. */
export function errorFromResponse(
    status: number,
    body: unknown,
    headers: { retryAfter?: string | null; requestId?: string | null },
) {
    let code = `HTTP_${status}`;
    let details: Array<ValidationDetail> | undefined;
    let data: Record<string, unknown> | undefined;
    if (typeof body === 'object' && body !== null) {
        const {
            message,
            error,
            statusCode,
            details: failedRules,
            ...rest
        } = body as Record<string, unknown>;
        if (Object.keys(rest).length > 0) {
            data = rest;
        }
        if (Array.isArray(failedRules)) {
            details = failedRules as Array<ValidationDetail>;
        }
        if (typeof message === 'string' && message) {
            code = message;
        }
    }
    const retryAfter = Number(headers.retryAfter);

    return new StakPassError(code, status >= HTTP_BAD_REQUEST ? status : 0, undefined, {
        details,
        retryAfter:
            Number.isFinite(retryAfter) && headers.retryAfter != null && headers.retryAfter !== ''
                ? retryAfter
                : undefined,
        requestId: headers.requestId ?? undefined,
        data,
    });
}
