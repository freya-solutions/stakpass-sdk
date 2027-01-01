# AGENTS.md

`@stakpass/sdk`: the TypeScript client organizers use to sell StakPass event tickets from their own website or server, published on npm. It calls the
StakPass partner API with a publishable key in a web page or a secret key on a server. The full usage is in the products documentation at
<https://stakpass.com/en/products/sdk/javascript>, a quickstart in [README.md](README.md), the contribution rules in [CONTRIBUTING.md](CONTRIBUTING.md).

- Before any work, run git fetch and warn the user if the remote branch has commits the local one lacks.
- When asked to commit, commit straight to `main`, with no feature branch and no PR, unless told otherwise. Commit messages follow Conventional Commits.
- Never describe or justify code by another repo. Naming the partner API as the contract the SDK follows is fine.
- The package has no runtime dependency. The core (`src/index.ts`) runs on Node 18 and later, in browsers and on edge runtimes; code that touches the DOM goes
  in `src/browser.ts`.
- A request or response type matches the partner API. A change to one comes with a test that mocks `fetch`.
- `src/error-codes.generated.ts` is generated from the backend's error catalog with `pnpm generate:error-codes`; never edit it by hand.
- A secret key must never work in a browser: `StakPass.init` throws when it finds one there. Keep that guard and its test.
- Check work with `pnpm check`, `pnpm typecheck`, `pnpm test` and `pnpm build`, or all at once with `pnpm verify`. `scripts/smoke.mjs` runs the built package
  on the current Node version.
- Releases are cut with `pnpm release`: it pushes a `v*` tag, and the release workflow publishes to npm. Never publish by hand.
