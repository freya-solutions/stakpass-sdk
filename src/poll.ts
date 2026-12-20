import { pause } from './env';
import { SDK_ERROR, StakPassError } from './errors';

const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_MAX_INTERVAL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const BACKOFF_FACTOR = 1.5;
const REQUEST_TIMEOUT_STATUS = 408;
const TOO_MANY_REQUESTS = 429;
const CLIENT_ERROR_MIN = 400;
const SERVER_ERROR_MIN = 500;

export interface Watch<T> {
    /** Stops polling; `done` then rejects with `ABORTED`. */
    stop: () => void;
    /** Resolves with the first value `isDone` accepts. */
    done: Promise<T>;
}

interface PollConfig<T> {
    read: (signal: AbortSignal) => Promise<T>;
    isDone: (value: T) => boolean;
    /** Called when `changeKey(value)` differs from the previous poll. */
    onChange?: (value: T) => void;
    changeKey?: (value: T) => string;
    intervalMs?: number;
    maxIntervalMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}

/** A 4xx other than 408/429 will not heal by itself: stop. Network errors and 5xx are retried. */
function throwIfFatal(error: unknown) {
    const retryable =
        error instanceof StakPassError &&
        error.code !== SDK_ERROR.ABORTED &&
        !(
            error.status >= CLIENT_ERROR_MIN &&
            error.status < SERVER_ERROR_MIN &&
            error.status !== REQUEST_TIMEOUT_STATUS &&
            error.status !== TOO_MANY_REQUESTS
        );
    if (!retryable) {
        throw error;
    }
}

/** Calls `onChange` when the change key moves, then tells whether `value` ends the polling. */
function changeWatcher<T>(config: PollConfig<T>) {
    let previousKey: string | undefined;

    return (value: T) => {
        const key = config.changeKey?.(value);
        if (key !== previousKey) {
            config.onChange?.(value);
        }
        previousKey = key;

        return config.isDone(value);
    };
}

async function pollUntilDone<T>(config: PollConfig<T>, signal: AbortSignal): Promise<T> {
    const isDone = changeWatcher(config);
    const maxInterval = config.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS;
    const deadline = Date.now() + (config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let interval = config.intervalMs ?? DEFAULT_INTERVAL_MS;

    while (!signal.aborted) {
        try {
            const value = await config.read(signal);
            if (isDone(value)) {
                return value;
            }
        } catch (error) {
            if (signal.aborted) {
                break;
            }
            throwIfFatal(error);
        }
        if (Date.now() + interval > deadline) {
            throw new StakPassError(SDK_ERROR.TIMEOUT, 0, 'Gave up waiting');
        }
        await pause(interval, signal);
        interval = Math.min(interval * BACKOFF_FACTOR, maxInterval);
    }

    throw new StakPassError(SDK_ERROR.ABORTED, 0, 'Polling was stopped');
}

/** `stop()` alone must not raise an unhandled rejection: whoever awaits `done` still sees it. */
async function markHandled(promise: Promise<unknown>) {
    try {
        await promise;
    } catch {
        // Handled by whoever awaits the promise.
    }
}

export function startPolling<T>(config: PollConfig<T>): Watch<T> {
    const controller = new AbortController();
    config.signal?.addEventListener('abort', () => controller.abort(), { once: true });
    const done = pollUntilDone(config, controller.signal);
    void markHandled(done);

    return { stop: () => controller.abort(), done };
}
