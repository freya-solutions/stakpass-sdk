import { isBrowser, sleep } from './env';
import { SDK_ERROR, StakPassError } from './errors';
import type { HttpClient } from './http';
import type { TokenStore } from './token-store';

export const WAITING_ROOM_TOKEN_HEADER = 'X-Waiting-Room-Token';
export const QUEUE_TOKEN_PREFIX = 'stakpass:queue-token:';
/** A token stops being accepted 2 hours after it was issued; every answer brings a fresh one. */
export const QUEUE_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
/** A busy waiting room is asked again for at most this long before its last refusal is thrown. */
const MAX_BUSY_WAIT_MS = 2 * 60 * 1000;
const BUSY_CODES = ['WAITING_ROOM_BUSY', 'WAITING_ROOM_FULL', 'WAITING_ROOM_TOO_MANY_ENTRIES'];
const BUSY_RETRY_SECONDS = 5;

export type QueueStatus =
    | 'ADMITTED'
    | 'WAITING'
    | 'PAUSED'
    | 'SOLD_OUT'
    | 'CLOSED'
    | 'ENTRY_EXPIRED';

/** Tickets left per ticket type and pack (`null`: no limit), refreshed on every answer. */
export interface QueueStock {
    tickets: Array<{ ticketId: string; remaining: number | null }>;
    packs: Array<{ ticketPackId: string; remaining: number | null }>;
}

export interface QueueState extends QueueStock {
    status: QueueStatus;
    /** False while orders of this site are not checked yet: create them at once. Join only. */
    enforced?: boolean;
    token?: string;
    /** Entries ahead, when waiting or paused. */
    position?: number;
    estimatedWaitSeconds?: number;
    /** End of the 10-minute turn, when admitted. */
    admittedUntil?: string;
    admittedForSeconds?: number;
    pollAfterSeconds: number;
}

export interface QueueCallbacks {
    /** In line: position, estimated wait and tickets left. */
    onWaiting?: (state: QueueState) => void;
    /** Every remaining ticket is held by unpaid orders; the buyer keeps their place. */
    onPaused?: (state: QueueState) => void;
    /** Everything is sold; the SDK keeps checking, admission resumes if tickets come back. */
    onSoldOut?: (state: QueueState) => void;
    /** The page stopped checking too long and lost its place: join again to get back in line. */
    onEntryExpired?: (state: QueueState) => void;
}

export interface WaitOptions extends QueueCallbacks {
    signal?: AbortSignal;
}

/**
 * The event's waiting room, run by StakPass for every event and invisible while nobody waits.
 * Browser keys only: the buyer's page joins when the buyer starts buying, never on page load, and
 * keeps its place by checking in as told. A server with a secret key never queues: it creates the
 * order with the token the page hands it (`token()`).
 */
export class QueueResource {
    private state: QueueState | undefined;
    private keepAlive: Promise<void> | undefined;
    private stopKeepAlive: AbortController | undefined;

    constructor(
        private readonly http: HttpClient,
        private readonly tokens: TokenStore,
        private readonly storeId: string,
        private readonly browser: boolean,
    ) {}

    /** The current token, to send to a server that creates the order. Undefined before joining. */
    token(): string | undefined {
        return this.tokens.get(this.storeId);
    }

    /**
     * Takes a place in line when the buyer starts buying (opening the ticket choice, say), then
     * checks in in the background so the place is kept while the buyer chooses.
     */
    async join(signal?: AbortSignal): Promise<QueueState> {
        this.assertBrowser();
        const state = await this.joinOnce(signal);
        this.startKeepAlive();
        return state;
    }

    /**
     * Resolves with the token once the turn has come (or at once when this site's orders are not
     * checked yet). Rejects with `WAITING_ROOM_ENTRY_EXPIRED` once the place is lost, with
     * `WAITING_ROOM_CLOSED` when nothing is on sale.
     */
    async waitForTurn(options: WaitOptions = {}): Promise<string | undefined> {
        this.assertBrowser();
        this.stopCheckIns();
        let state = this.state ?? (await this.poll(options.signal));
        while (true) {
            if (state.enforced === false || state.status === 'ADMITTED') {
                return state.token ?? this.token();
            }
            if (state.status === 'CLOSED') {
                throw new StakPassError('WAITING_ROOM_CLOSED', 0, 'No tickets are on sale');
            }
            if (state.status === 'ENTRY_EXPIRED') {
                options.onEntryExpired?.(state);
                this.forgetState();
                this.tokens.forget(this.storeId);
                throw new StakPassError(
                    'WAITING_ROOM_ENTRY_EXPIRED',
                    0,
                    'The place in line was lost: join again',
                );
            }
            if (state.status === 'PAUSED') {
                options.onPaused?.(state);
            } else if (state.status === 'SOLD_OUT') {
                options.onSoldOut?.(state);
            } else {
                options.onWaiting?.(state);
            }
            await this.waitUntilDue(state.pollAfterSeconds * 1000, options.signal);
            state = await this.poll(options.signal);
        }
    }

    /** Joins again after a lapsed turn or a lost place, keeping the selection on the page. */
    async rejoin(signal?: AbortSignal): Promise<QueueState> {
        this.tokens.forget(this.storeId);
        this.forgetState();
        return await this.join(signal);
    }

    /** Stops the background check-ins (the order is created, or the buyer left the checkout). */
    stopCheckIns() {
        this.stopKeepAlive?.abort();
        this.stopKeepAlive = undefined;
        this.keepAlive = undefined;
    }

    /** @internal Checks in again after a failed wait, while the place is still held. */
    resumeCheckIns() {
        const status = this.state?.status;
        if (status === 'WAITING' || status === 'PAUSED' || status === 'SOLD_OUT') {
            this.startKeepAlive();
        }
    }

    /** The next `waitForTurn` polls instead of answering from the cached state. */
    forgetState() {
        this.state = undefined;
    }

    private assertBrowser() {
        if (!this.browser) {
            throw new StakPassError(
                SDK_ERROR.BROWSER_ONLY,
                0,
                "The waiting room is joined by the buyer's page: use a publishable key there and pass its token to your server",
            );
        }
    }

    /** One entry per browser: tabs take a lock, then reuse the token another tab stored. */
    private async joinOnce(signal?: AbortSignal): Promise<QueueState> {
        const locks = isBrowser()
            ? (globalThis.navigator as Navigator | undefined)?.locks
            : undefined;
        const run = () => this.requestWaitingRoom('POST', signal);
        const state = locks
            ? await locks.request(QUEUE_TOKEN_PREFIX + this.storeId, run)
            : await run();
        return state;
    }

    private async poll(signal?: AbortSignal): Promise<QueueState> {
        if (!this.token()) {
            return await this.joinOnce(signal);
        }
        try {
            return await this.requestWaitingRoom('GET', signal);
        } catch (error) {
            if (error instanceof StakPassError && error.code === 'WAITING_ROOM_TOKEN_INVALID') {
                this.tokens.forget(this.storeId);
                return await this.joinOnce(signal);
            }
            throw error;
        }
    }

    private async requestWaitingRoom(
        method: 'GET' | 'POST',
        signal?: AbortSignal,
    ): Promise<QueueState> {
        const state = await retryWhileBusy(
            () =>
                this.http.request<QueueState>({
                    method,
                    path: 'waiting-room',
                    headers: { [WAITING_ROOM_TOKEN_HEADER]: this.token() },
                    signal,
                }),
            signal,
        );
        this.saveState(state);
        return state;
    }

    private saveState(state: QueueState) {
        const enforced = state.enforced ?? this.state?.enforced;
        this.state = { ...state, ...(enforced !== undefined && { enforced }) };
        if (state.token) {
            this.tokens.set(this.storeId, state.token, QUEUE_TOKEN_TTL_MS);
        } else if (state.status === 'ENTRY_EXPIRED') {
            this.tokens.forget(this.storeId);
        }
    }

    /** Hidden tabs are throttled: a tab coming back checks in at once rather than at its next timer. */
    private waitUntilDue(ms: number, signal?: AbortSignal) {
        const doc = isBrowser() ? globalThis.document : undefined;
        if (typeof doc?.addEventListener !== 'function') {
            return sleep(ms, signal);
        }
        return new Promise<void>((resolve, reject) => {
            const done = () => {
                doc.removeEventListener('visibilitychange', onVisible);
                resolve();
            };
            const onVisible = () => {
                if (doc.visibilityState === 'visible') {
                    done();
                }
            };
            doc.addEventListener('visibilitychange', onVisible);
            sleep(ms, signal).then(done, (error: unknown) => {
                doc.removeEventListener('visibilitychange', onVisible);
                reject(error);
            });
        });
    }

    private startKeepAlive() {
        if (this.keepAlive) {
            return;
        }
        const controller = new AbortController();
        this.stopKeepAlive = controller;
        this.keepAlive = (async () => {
            let retryAfter: number | undefined;
            while (!controller.signal.aborted) {
                const state = this.state;
                if (!state || state.status === 'ADMITTED' || state.status === 'ENTRY_EXPIRED') {
                    return;
                }
                await this.waitUntilDue(
                    (retryAfter ?? state.pollAfterSeconds) * 1000,
                    controller.signal,
                );
                try {
                    await this.poll(controller.signal);
                    retryAfter = undefined;
                } catch (error) {
                    // The place outlives a failed check-in: try again.
                    retryAfter = error instanceof StakPassError ? error.retryAfter : undefined;
                }
            }
        })()
            .catch(() => undefined)
            .finally(() => {
                if (this.stopKeepAlive === controller) {
                    this.keepAlive = undefined;
                }
            });
    }
}

/** Sends `request` again while the waiting room answers busy, for `MAX_BUSY_WAIT_MS` at most. */
export async function retryWhileBusy<T>(request: () => Promise<T>, signal?: AbortSignal) {
    const giveUpAt = Date.now() + MAX_BUSY_WAIT_MS;
    while (true) {
        try {
            return await request();
        } catch (error) {
            if (!(error instanceof StakPassError && BUSY_CODES.includes(error.code))) {
                throw error;
            }
            const waitMs = (error.retryAfter ?? BUSY_RETRY_SECONDS) * 1000;
            if (Date.now() + waitMs > giveUpAt) {
                throw error;
            }
            await sleep(waitMs, signal);
        }
    }
}
