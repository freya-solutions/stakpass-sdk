import { BuyerVerificationResource, VerificationTokenStore } from './buyer-verification';
import {
    AttendeeFormFieldsResource,
    EventResource,
    PacksResource,
    PromoResource,
    TicketsResource,
} from './catalog';
import { isBrowser, PUBLISHABLE_KEY_PREFIX, SECRET_KEY_PREFIX } from './env';
import { SDK_ERROR, StakPassError } from './errors';
import { HttpClient } from './http';
import { type KeyMode, OrdersResource } from './orders';
import { QUEUE_TOKEN_PREFIX, QUEUE_TOKEN_TTL_MS, QueueResource } from './queue';
import { OrderTokenStore, TokenStore } from './token-store';
import { TrackResource } from './track';

export const DEFAULT_BASE_URL = 'https://api.stakpass.com';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const TRAILING_SLASHES = /\/+$/u;

export interface StakPassConfig {
    /** Key of a web page (`spk_pub_…`). Safe to publish; works only from the sites it lists. */
    publishableKey?: string;
    /** Key of a server (`spk_live_…`). Never put it in a page: `init` refuses it there. */
    secretKey?: string;
    /** Defaults to `https://api.stakpass.com`. */
    baseUrl?: string;
    timeoutMs?: number;
    /** Retries after a network error, a 502/503/504 or a 429. Defaults to 2. */
    maxRetries?: number;
    /** Browser keys: count a visit on `init`. Defaults to true. */
    autoTrackView?: boolean;
    /** Browser keys: how long an order access token stays stored. Defaults to 30 days. */
    orderTokenTtlMs?: number;
    /** A `fetch` to use instead of the global one. */
    fetch?: typeof fetch;
}

function configError(message: string) {
    return new StakPassError(SDK_ERROR.INVALID_CONFIG, 0, message);
}

function resolveKey(config: StakPassConfig): { key: string; mode: KeyMode } {
    const { publishableKey, secretKey } = config;
    const hasPublishableKey = publishableKey !== undefined && publishableKey !== '';
    const hasSecretKey = secretKey !== undefined && secretKey !== '';
    if (hasPublishableKey && hasSecretKey) {
        throw configError('Pass either publishableKey or secretKey, not both');
    }
    if (hasSecretKey) {
        if (!secretKey.startsWith(SECRET_KEY_PREFIX)) {
            throw configError(`secretKey must start with ${SECRET_KEY_PREFIX}`);
        }
        if (isBrowser()) {
            throw new StakPassError(
                SDK_ERROR.SECRET_KEY_IN_BROWSER,
                0,
                'A secret key must never run in a browser: anyone could read it. Use a publishable key (spk_pub_) in pages, and the secret key on your server only.',
            );
        }

        return { key: secretKey, mode: 'server' };
    }
    if (hasPublishableKey) {
        if (!publishableKey.startsWith(PUBLISHABLE_KEY_PREFIX)) {
            throw configError(`publishableKey must start with ${PUBLISHABLE_KEY_PREFIX}`);
        }

        return { key: publishableKey, mode: 'browser' };
    }
    throw configError('Pass publishableKey (web page) or secretKey (server)');
}

/** Statistics must never break the page. */
async function countVisit(track: TrackResource) {
    try {
        await track.view();
    } catch {
        // Ignored on purpose.
    }
}

/**
 * Entry point. `StakPass.init({ publishableKey })` in a page, `StakPass.init({ secretKey })` on a
 * server. Every resource reads the one event the key belongs to.
 */
export class StakPass {
    readonly event: EventResource;
    readonly tickets: TicketsResource;
    readonly packs: PacksResource;
    readonly promo: PromoResource;
    readonly attendeeFormFields: AttendeeFormFieldsResource;
    readonly track: TrackResource;
    readonly orders: OrdersResource;
    /** The event's waiting room. Browser keys: see `QueueResource`. */
    readonly queue: QueueResource;
    readonly buyerVerification: BuyerVerificationResource;
    /** `browser` for a publishable key, `server` for a secret key. */
    readonly mode: KeyMode;

    private constructor(config: StakPassConfig) {
        const { key, mode } = resolveKey(config);
        const fetchImpl =
            config.fetch ?? (globalThis as Partial<typeof globalThis>).fetch?.bind(globalThis);
        if (!fetchImpl) {
            throw configError('No fetch available: use Node 18+ or pass config.fetch');
        }
        const http = new HttpClient({
            baseUrl: (config.baseUrl ?? DEFAULT_BASE_URL).replace(TRAILING_SLASHES, ''),
            apiKey: key,
            timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
            fetch: fetchImpl,
        });
        this.mode = mode;
        this.event = new EventResource(http);
        this.tickets = new TicketsResource(http);
        this.packs = new PacksResource(http);
        this.promo = new PromoResource(http);
        this.attendeeFormFields = new AttendeeFormFieldsResource(http);
        this.track = new TrackResource(http);
        const verifications = new VerificationTokenStore();
        this.buyerVerification = new BuyerVerificationResource(http, verifications);
        this.queue = new QueueResource(
            http,
            new TokenStore({ prefix: QUEUE_TOKEN_PREFIX, ttlMs: QUEUE_TOKEN_TTL_MS }),
            // One entry per site key: a publishable key belongs to one event.
            key,
            mode === 'browser',
        );
        this.orders = new OrdersResource({
            http,
            mode,
            tokens: new OrderTokenStore(config.orderTokenTtlMs),
            verifications,
            queue: this.queue,
        });

        if (mode === 'browser' && config.autoTrackView !== false) {
            void countVisit(this.track);
        }
    }

    static init(config: StakPassConfig) {
        return new StakPass(config);
    }
}
