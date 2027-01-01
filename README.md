# @stakpass/sdk

Sell your [StakPass](https://stakpass.com) event tickets from your own website or server.

- Written in TypeScript, with no runtime dependency. Runs in browsers, on Node.js 18 and later, and on edge runtimes.
- A publishable key (`spk_pub_…`) sells from a web page; a secret key (`spk_live_…`) sells from a server.
- Keys belong to one event and need the StakPass PRO or CUSTOM plan. Create them in the dashboard, under the event's *Integration* tab.

## Install

```sh
npm install @stakpass/sdk
```

## Sell a ticket from a page

```ts
import { StakPass, createCart } from '@stakpass/sdk';
import { checkout } from '@stakpass/sdk/browser';

const sp = StakPass.init({ publishableKey: 'spk_pub_YOUR_KEY' });
const tickets = await sp.tickets.list();
const cart = createCart().addTicket(tickets[0].id, 1);

await sp.buyerVerification.start(email);
```

Once the buyer types the 6-digit code they received by email:

```ts
await sp.buyerVerification.confirm(email, code);

const order = await sp.orders.create({ buyer: { email }, ...cart.toOrderItems() });
const result = await checkout(sp, order.id, { provider: 'KKIAPAY', buyer: { email } });

if (result.status === 'PAID') {
    const issued = await sp.orders.waitForTickets(order.id);
}
```

`checkout` resolves once the order's status is final, which can also be `EXPIRED` or `CANCELLED`: always check `status`.

## Documentation

The products documentation covers every step and call:

- [Getting started](https://stakpass.com/en/products/sdk/javascript)
- [Sell from a web page](https://stakpass.com/en/products/sdk/javascript/web-page)
- [Sell from a server](https://stakpass.com/en/products/sdk/javascript/server)
- [API reference](https://stakpass.com/en/products/sdk/javascript/api)
- [Errors and retries](https://stakpass.com/en/products/sdk/javascript/errors)

A complete checkout page is in [examples/checkout.html](examples/checkout.html).

## Development

```sh
pnpm install
pnpm verify         # Biome, typecheck, tests and build
pnpm release        # bumpp: pick the version, run the checks, commit, tag and push
```

The contribution rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
