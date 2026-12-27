# @stakpass/sdk

Sell your [StakPass](https://stakpass.com) event tickets from your own website or server.

- TypeScript, no runtime dependency, works in browsers, Node 18+ and edge runtimes.
- One package, two modes. The key decides the mode:
  - **Web page** — publishable key `spk_pub_…`. Safe to publish; works only from the sites you list when you create it.
  - **Server** — secret key `spk_live_…`. Never ship it in a page: `StakPass.init` throws if it finds one in a browser.
- API keys belong to **one event** and need the StakPass **PRO** plan. Create them in the dashboard, under the event's *Integration* tab.

```sh
pnpm add @stakpass/sdk      # or npm i / yarn add
```

Without a bundler:

```html
<script src="https://cdn.jsdelivr.net/npm/@stakpass/sdk"></script>
<script>
    const sp = StakPass.init({ publishableKey: 'spk_pub_…' });
</script>
```

## In a web page

```ts
import { StakPass, createCart, parsePaymentReturn } from '@stakpass/sdk';
import { checkout } from '@stakpass/sdk/browser';

const sp = StakPass.init({ publishableKey: 'spk_pub_…' }); // also counts a visit

const event = await sp.event.get();
const tickets = await sp.tickets.list();

const cart = createCart().addTicket(tickets[0].id, 2);
console.log(cart.validate({ tickets }), cart.totals({ tickets }));

// 1. Verify the buyer's email, then create the order. The SDK stores its access token, so other tabs and later visits can read it.
await sp.buyerVerification.start('ada@example.com');
await sp.buyerVerification.confirm('ada@example.com', codeTypedByTheBuyer, { name: 'Ada' });
const order = await sp.orders.create({
    buyer: { email: 'ada@example.com' },
    ...cart.toOrderItems(),
});

// 2. Pay. kkiapay opens its widget; the promise resolves once the backend sees the order paid.
const paid = await checkout(sp, order.id, { provider: 'KKIAPAY', buyer: { email: 'ada@example.com' } });

// 3. The tickets are issued a moment after payment.
const issued = await sp.orders.waitForTickets(paid.id);
```

Stripe redirects the buyer, so the page unloads. Give it a `returnUrl` on one of your sites and read the result on that page:

```ts
await checkout(sp, order.id, { provider: 'STRIPE', returnUrl: 'https://shop.example/thanks' });

// On https://shop.example/thanks?orderId=…&payment=success
const back = parsePaymentReturn(location.search);
if (back?.payment === 'success') {
    const order = await sp.orders.waitForPayment(back.orderId);
}
```

With kkiapay, `checkout` and `payWithkkiapay` reject when the buyer closes the widget: with `PAYMENT_FAILED` if the mobile-money operator refused the payment before, `PAYMENT_CLOSED` otherwise. `error.data.transactionId` holds the refused kkiapay transaction when the widget sends one. A retry inside the widget that succeeds counts as paid. Tell the buyer which one happened:

```ts
import { SDK_ERROR, StakPassError } from '@stakpass/sdk';

try {
    await checkout(sp, order.id, { provider: 'KKIAPAY' });
} catch (error) {
    if (error instanceof StakPassError && error.code === SDK_ERROR.PAYMENT_FAILED) {
        show('Payment refused by the operator, try another payment method.');
    } else if (error instanceof StakPassError && error.code === SDK_ERROR.PAYMENT_CLOSED) {
        show('Payment cancelled.');
    } else {
        throw error;
    }
}
```

Your page's Content-Security-Policy must allow `https://api.stakpass.com`, and for kkiapay `https://cdn.kkiapay.me` and its frames.

## Verify the buyer's email

```ts
const sp = StakPass.init({ publishableKey: 'spk_pub_…' });

await sp.buyerVerification.start('ada@example.com', { language: 'EN' });
await sp.buyerVerification.confirm('ada@example.com', codeTypedByTheBuyer, { name: 'Ada' }); // 400 OTP_INVALID: ask again
await sp.orders.create({ buyer: { email: 'ada@example.com' }, ...cart.toOrderItems() });
```

Every order needs a verified buyer. `orders.create` sends the token held for the buyer's address, or `buyer.verificationToken`; without one it fails at once with `BUYER_NOT_VERIFIED`, before any request. Check `sp.buyerVerification.isVerified(email)` before ordering if your page needs it. On 403 `BUYER_VERIFICATION_INVALID` the token is dropped: verify again. `confirm` creates the account, already verified, when the address has none, with the `name`, `phone` and `language` given; an existing account keeps its own name. On 409 `BUYER_UNAVAILABLE` the address belongs to an account being deleted or deleted.

## On a server

```ts
import { StakPass } from '@stakpass/sdk';

const sp = StakPass.init({ secretKey: process.env.STAKPASS_SECRET_KEY });

await sp.buyerVerification.start('ada@example.com');
await sp.buyerVerification.confirm('ada@example.com', codeTypedByTheBuyer); // see "Verify the buyer's email"

const order = await sp.orders.create({
    buyer: { email: 'ada@example.com' },
    tickets: [{ ticketId: 'ticket_id', quantity: 1 }],
});
// A retry returns the same order: the SDK sends an Idempotency-Key. Pass your own with { idempotencyKey }.

const { data, total } = await sp.orders.list({ status: 'PAID' }); // secret keys only
```

## API

| Call | What it does |
|---|---|
| `StakPass.init({ publishableKey \| secretKey, baseUrl?, timeoutMs?, maxRetries?, autoTrackView?, orderTokenTtlMs?, fetch? })` | Creates the client. `baseUrl` defaults to `https://api.stakpass.com`. `orderTokenTtlMs`: how long a page keeps an order's access token, 30 days by default. |
| `sp.event.get()` | The event the key belongs to. |
| `sp.tickets.list()` / `sp.packs.list()` | What is on sale. `salesOpen: false` means listed but not buyable now. `remaining` is what is left (null when unlimited); a pack's is also bounded by its tickets. A ticket's `allowMultiplePerBuyer` says whether one buyer may take a free ticket more than once. |
| `sp.promo.validate(code)` | Checks a promo code. The order applies the discount. |
| `sp.attendeeFormFields.list()` | Questions the organizer asks buyers, in order: `scope` `ORDER` (once per purchase) or `TICKET` (once per ticket, limited to `ticketIds` when not empty). Empty array when there is no form. PRO plan, otherwise 403 `PLAN_FEATURE_UNAVAILABLE`. |
| `sp.track.view(input?)` / `sp.track.share(platform)` | Statistics. `platform` is `LINK`, `WHATSAPP`, `TWITTER`, `FACEBOOK`, `LINKEDIN`, `TELEGRAM`, `INSTAGRAM` or `EMAIL`. |
| `sp.buyerVerification.start(email, { language? })` / `confirm(email, otp, { name?, phone?, language? })` | Mails a 6-digit code (10 min), then exchanges it for a single-use token (30 min). The SDK keeps the token in memory and `orders.create` sends it. Wait 60 s before resending; 5 wrong codes burn it. |
| `sp.orders.create({ buyer, tickets?, packs?, promoCode?, vendorCode?, attendeeFormAnswers?, language? })` | Creates an order in `INIT` status. Its tickets are held for 15 minutes (`holdExpiresAt`), pushed 15 minutes later by each `pay`, up to 45 minutes after creation; unpaid, it becomes `EXPIRED`. At most `MAX_RESERVED_TICKETS_PER_ORDER` tickets held (`ORDER_TOO_MANY_RESERVED_TICKETS`). With a publishable key it first waits for the buyer's turn in the event's waiting room (`onWaiting`, `onPaused`, `onSoldOut`, `onEntryExpired` in the options) and the order is never resent once accepted, after a network failure or a timeout (a waiting-room refusal created nothing and is retried, `WAITING_ROOM_BUSY` for up to 2 minutes); `WAITING_ROOM_ORDER_IN_PROGRESS` (409) means a double submit on the same entry. One admitted turn makes one order: once an order is created, a further order needs a new turn (`WAITING_ROOM_TURN_USED`, 429), while changing the open order's selection does not; on `WAITING_ROOM_TURN_USED` or `WAITING_ROOM_TURN_EXPIRED` the SDK rejoins the line with the same callbacks. A token is bound to the publishable key that joined: a publishable key orders only with its own tokens; with a secret key pass the page's token as `waitingRoomToken`, joined by any publishable key of the same event. Tokens issued before the waiting room was always on are refused: the buyer rejoins. `language`: `'EN'` or `'FR'`, left out when not set. `attendeeFormAnswers: { order?, tickets? }`: `order` maps ORDER question ids to values; `tickets` holds exactly one `{ ticketId, answers }` per issued ticket targeted by a question (two tickets `t1` = two entries, packs expanded). Values: string (TEXT, LONG_TEXT, EMAIL, PHONE, SELECT, DATE `YYYY-MM-DD`), number, boolean (required CHECKBOX must be `true`), string array (MULTI_SELECT). Skip it when the event has no form. 400 codes: `ATTENDEE_FORM_ANSWER_REQUIRED`, `_INVALID`, `_UNKNOWN_FIELD`, `_TICKETS_MISMATCH`. The order comes back with `attendeeFormAnswers` (`{ label, type, value }` per answer, `null` without form). |
| `sp.orders.get(id)` / `sp.orders.tickets(id)` | Reads an order and its issued tickets. |
| `sp.orders.receipt(id)` | PDF receipt of a paid order, as a `Blob`. Needs the PRO or CUSTOM plan. A 404 also means "not paid yet": check `get` first. |
| `sp.orders.pay(id, { provider, returnUrl? })` | Starts a payment (`KKIAPAY` or `STRIPE`). A new call makes the previous attempt unpayable. |
| `sp.orders.confirmFree(id)` | Confirms an order that costs nothing (`POST /orders/:id/confirm`). Fulfillment starts right away. |
| `sp.orders.confirm(id, { provider?, returnUrl? })` | Confirms an order whatever its price: `confirmFree` when `amount` is 0, `pay` otherwise (then `provider` is required). Returns `{ kind: 'FREE' \| 'PAYMENT', … }`. |
| `sp.orders.cancel(id)` | Cancels an unpaid order; its tickets go back on sale. 409 `PAYMENT_IN_PROGRESS` once a payment was received, or while one may be in progress: up to about 20 minutes after a payment was started. Retry later. |
| `sp.queue.join()` / `waitForTurn(callbacks)` / `rejoin()` / `token()` | The event's waiting room, publishable keys only. Call `join` when the buyer starts buying, never on page load; the place is kept while the page checks in, and a failed check-in is tried again. A busy waiting room (`WAITING_ROOM_BUSY`, `WAITING_ROOM_FULL`, `WAITING_ROOM_TOO_MANY_ENTRIES`) is asked again after its `Retry-After` for up to 2 minutes, then the last refusal is thrown. `rejoin()` joins the line again after the place was lost or the turn was used (`WAITING_ROOM_TURN_USED`), keeping the selection on the page. `token()` is what you hand to a server that creates the order. |
| `sp.orders.watch(id, onChange?)` / `waitForPayment(id)` / `waitForTickets(id)` | Polling with backoff. `watch` returns `{ stop, done }`. |
| `sp.orders.list(params?)` | Orders of the key. Secret keys only. |
| `createCart()` | In-memory basket: `addTicket`, `addPack`, `setTicket`, `remove…`, `totals`, `validate`, `toOrderItems`. Totals are indicative; the backend is the authority and adds the fees. |
| `checkout(sp, orderId, options)` · `payWithkkiapay` · `redirectToStripe` (`@stakpass/sdk/browser`) | Payment helpers for a page. |
| `parsePaymentReturn(search)` | Reads `?orderId=…&payment=success\|cancelled`. |

Order statuses: `INIT`, `PENDING`, `PAID`, `REFUND`, `CANCELLED`, `EXPIRED`. The last four are final; `pendingRefund` is true when a payment reached an expired or cancelled order.

### Errors

Every failure is a `StakPassError { code, status, message, details?, retryAfter?, requestId? }`. `code` is one of the backend's codes, which `API_ERROR_CODE` lists (`ORDER_NOT_FOUND`, `INVALID_API_KEY`, `RATE_LIMIT_EXCEEDED`, `INSUFFICIENT_STOCK`, `PLAN_FEATURE_UNAVAILABLE`, …), one of `SDK_ERROR` (`NETWORK_ERROR`, `TIMEOUT`, `ABORTED`, `SECRET_KEY_IN_BROWSER`, `SERVER_ONLY`, `PAYMENT_CLOSED`, `PAYMENT_FAILED`, …), or `HTTP_<status>` when the error body carries no message. A validation failure has code `VALIDATION_ERROR`. The SDK raises it for invalid input it catches itself (status 0, no `details`); the backend answers it with one `{ field, rule, message }` per failed rule in `details`. Quote `requestId` when you contact support. Extra fields the backend sends next to the code land in `data`. `orders.create` fails with `FREE_TICKET_ALREADY_CLAIMED` when the buyer already holds a free ticket; `freeTicketClaim(error)` returns `{ ticketId, orderId, orderStatus, userTicketId }` of the existing claim.

### Retries and timeouts

Network errors, 502/503/504 and 429 (when `Retry-After` is 10 s or less) are retried up to `maxRetries` times (default 2), with backoff. A 429 is retried on any call, since nothing ran, except the waiting room's `WAITING_ROOM_*` answers, which `orders.create` and `queue` pace themselves. Other failures are retried only on reads, and on `orders.create` with a secret key, where the idempotency key makes it safe. With a publishable key, `orders.create` is never resent once accepted: check whether an order exists before trying again. Every call accepts `{ signal }` to abort it; an aborted call or wait rejects with `ABORTED`.

## Security notes

- A publishable key is public by design. The backend accepts it only from the sites listed on the key, and never sends or accepts cookies on this API. From any other site a call fails with `API_KEY_ORIGIN_NOT_ALLOWED` (403). For local development, the key may list `http://localhost:<port>` or `http://127.0.0.1:<port>` (HTTPS too); `returnUrl` stays HTTPS.
- An order created from a page can only be read, paid and listed with the access token returned once at creation. The SDK keeps it in `localStorage` with an expiry (`orderTokenTtlMs`, 30 days by default), so the order stays readable from another tab, a link in an email or the payment return page. Without `localStorage` it falls back to `sessionStorage`, then memory. Losing the token makes the order unreadable (404).
- Trade-off: a script injected into your page can read a token from `localStorage`. A token opens only the order it was issued for, never other orders or buyers.
- A page can order for any email address it verifies; each order and payment attempt is rate-limited per visitor and per email.
- Revoking a key in the dashboard stops it working within about a minute.

## Development

```sh
pnpm install
pnpm check && pnpm typecheck && pnpm test && pnpm build
pnpm release        # bumpp: pick the version, run the checks, commit, tag and push
```

## License

MIT
