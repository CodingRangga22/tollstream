# AGENTS.md

Tollstream: pay-per-token AI inference over Stellar one-way payment channels, spent from a policy-limited OpenZeppelin smart account. **Testnet only, unaudited.** Read `README.md` for the design and the honest list of limitations.

## Run it

Requirements: Node >= 22.23, pnpm, Rust + `wasm32v1-none` target, Stellar CLI 30.x. Network access to Stellar testnet. No API key, no real funds.

```bash
pnpm install
pnpm demo:all     # bootstrap + setup:account + demo + demo:guardrails (about 5 minutes)
```

Step by step: `pnpm bootstrap`, `pnpm setup:account`, `pnpm demo`, `pnpm demo:guardrails`. Each prints stellar.expert links and writes IDs and hashes to `deployments/testnet.json`. Secrets are generated into the git-ignored `.env`; never print or commit them. The model is a mock by default (`MODEL_PROVIDER=mock`); an optional real model is Groq (`pnpm demo:groq`, see the README section on running with a real model). CI and the tests never call Groq.

## Check it

```bash
pnpm lint && pnpm test          # tsc, eslint, 77 vitest tests (parity test reads testnet; SKIP_NETWORK_TESTS=1 skips it)
cargo test                      # channel and factory
(cd contracts/provider-policy && cargo test)   # policy reject paths
```

Local chat (recorded once on testnet, 2026-12-22, driven by `scripts/record-chat.ts`; see README "Local chat"): `pnpm dev:agent`, then `http://localhost:5173/app/#/agent`; `CHAT_CHAIN=fake` runs it without any transaction. See README "Local chat". The public site only replays recordings.

Evidence for the on-chain rejections: `deployments/rejections.json` (decoded diagnostic events) and the README section "Rejections, on-chain".

## Layout

`contracts/` (channel, channel-factory vendored; provider-policy ours), `gateway/` (Fastify + ws + SQLite), `sdk/` (commitments, channel and smart-account calls), `cli/`, `scripts/`, `site/` (landing page), `web/` (static replay and evidence viewer; `pnpm web:data`, `pnpm web:build`), `deployments/`.

## Rules for changes

Testnet only. No secrets in git (`GROQ_API_KEY` stays in `.env`). Anything not run live is marked as such in the README. Conventional commits.
