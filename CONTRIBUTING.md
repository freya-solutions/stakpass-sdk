# Contributing

Issues and pull requests are welcome.

```sh
pnpm install
pnpm check        # Biome: format and lint
pnpm typecheck
pnpm test
pnpm build
```

- Keep the SDK free of runtime dependencies.
- Code that touches the DOM goes in `src/browser.ts`; the core (`src/index.ts`) must run on Node and edge runtimes.
- A change to a request or a response matches the StakPass partner API. Add a test with a mocked `fetch`.
- `pnpm install` sets up the git hooks: before a commit they scan staged changes with the [gitleaks CLI](https://github.com/gitleaks/gitleaks#installing) (install it first) and format them with Biome; before a push they run `biome ci`.
- Commit messages follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`).
- Releases: `pnpm release` (bumpp).

## Security

Do not open a public issue for a vulnerability. Contact StakPass privately.
