# Tollstream: build plan

Status: draft, waiting for owner approval. Testnet only, unaudited.
Checked on 2026-12-21 against upstream sources (not memory).

## 1. Toolchain (this machine)

| Tool | Found | Needed | Note |
|---|---|---|---|
| stellar CLI | 30.1.0 | 30.x | ok |
| rustc / cargo | 1.100.1 | recent | ok |
| wasm target | wasm32v1-none | wasm32v1-none | ok |
| node | 26.15.1 | >= 22.23.4 (`@stellar/mpp` engines) | ok |
| pnpm | 10.30.3 | repo pins 10.33 upstream | ok, minor |
| git | 2.53 | | repo has no commits yet; branch is `master` |

Nothing missing. Open question: GitHub remote and repo name (needed for CI and the submission).

## 2. API findings (real sources)

1. **Channel contract** (`stellar-experimental/one-way-channel`, Apache-2.0, unaudited, pushed 2026-12-18).
   Matches the skill notes. Details that matter:
   - Commitment = XDR `ScMap {amount, channel, domain:"chancmmt", network}`, signed with ed25519 over the raw XDR bytes.
   - `settle`/`close` need `to.require_auth()`, so the gateway needs a funded G-account to submit.
   - `close` auto-refunds the funder with `try_transfer`; `refund` is only possible after `close_start` + waiting period.
   - `close` and `settle` stay callable until `refund` drains the balance.
2. **Factory** `open(salt, token, from, commitment_key, to, amount, refund_waiting_period)`:
   `from.require_auth()` at factory level, then deploys the channel; the constructor's `top_up` does the token transfer.
3. **OZ smart-account v0.8.0**: `Policy` trait = `enforce(e, context, authenticated_signers, context_rule, smart_account)`,
   `install`, `uninstall`, with an associated `AccountParams`. Shipped policies: `spending_limit`
   (rolling window in ledgers, counts every `transfer` in the authorization tree), `simple_threshold`,
   `weighted_threshold`, `social_recovery`, **`recipient_guard`** (allowlist of `transfer` recipients).
4. **`@stellar/mpp`**: npm latest is 0.7.1 with peers `stellar-sdk ^15.1` and `mppx ^0.6.29`.
   Upstream `main` (unreleased) is on `stellar-sdk ^17.4` and `mppx ^0.13.4` and adds
   `closeWithLatestCommitment()` and "close is final" semantics.
5. **Smart Account Kit** 0.11.1 needs `@stellar/stellar-sdk ^17.4` (npm latest is 17.5.0).

## 3. Risks and fallbacks

| # | Risk | Fallback |
|---|---|---|
| R1 | `@stellar/mpp@0.7.1` wants stellar-sdk 15, the kit wants 17. Two SDK majors in one tree breaks types and XDR classes. | Do **not** depend on `@stellar/mpp`. Implement commitment build/sign/verify directly with stellar-sdk 17 (about 60 lines, byte-parity tested against `prepare_commitment`). Read the MPP source for design ideas only. Documented in README. Try the git main of the SDK only if time remains. |
| R2 | MPP is request/response; we need streaming. | Own WebSocket protocol; reuse only contract + commitment format. Already allowed by the skill. |
| R3 | `recipient_guard` guards `transfer` recipients, but our deposit is a token transfer to the **channel** address inside `factory.open`, so a plain recipient allowlist cannot see the provider. | Our `provider-policy` is attached to a rule scoped to the factory and enforces `open` args: `to` in allowlist and `amount <= per-channel cap`. This is the original contract. Unit-test both reject paths. |
| R4 | Unknown: which auth contexts the smart account sees for `factory.open` (root, the channel constructor's `top_up` require_auth, the token transfer). The spending limit only counts a transfer if it appears in the auth tree. | Spike first on testnet in step 2 with a throwaway account. If the transfer context is not visible, add a rule scoped to the token contract carrying the spending limit, and have the demo pre-authorize the nested transfer. Test it. |
| R5 | A C-account cannot be a tx source. | Bootstrap creates a fee-payer G-account (friendbot). OZ Relayer stays an optional extra. |
| R6 | Policy trait API or kit RPC differs in practice (kit probes rule ids 0-8, Ed25519 signers in memory). | Smallest honest fallback: fund the channel from a plain G-account topped up by the smart account; state it in "Known limitations". Core loop must not depend on step 2. |
| R7 | Testnet USDC cannot be faucet-scripted. | Bootstrap issues its own "TUSD" asset + SAC. README says so. |
| R8 | Gateway must settle after `close_start` before `refund`. | Gateway polls `getEvents` for `Close` events and settles at once; vitest covers it. Demo uses a short refund waiting period. |
| R9 | Rust toolchain 1.100 vs soroban-sdk 30.0.0 build quirks on Windows. | Build with `stellar contract build`; run contract tests in CI on Linux too. |

## 4. Architecture

```
agent (CLI / SDK)  --WS: tokens, pause/resume-->  gateway (Fastify + ws, SQLite)
   | signs cumulative ed25519 IOU every N tokens        | verifies locally, never RPC per IOU
   v                                                    v
smart account (OZ) --open/top_up--> channel-factory --deploys--> channel <-- close/settle (provider G-account)
   rules: spending-limit (token), provider-policy (factory.open), expiry
```

Gateway rules: persist highest `(amount, sig)` per channel in SQLite; stream at most `credit_window` tokens
(48) ahead of the last valid IOU; reject wrong channel, non-increasing amount, amount over deposit, bad
signature, `to` is not this provider, unknown channel.

## 5. Task list (skill build order)

Each task ends green (`pnpm lint`, `pnpm test`, `cargo test`) and with a conventional commit.

**Step 0, scaffold**: git init on `main`, pnpm workspace, cargo workspace, `.gitignore`, `.env.example`, LICENSE (MIT) + NOTICE for the Apache-2.0 vendored channel, CI skeleton.

**Step 1, core loop (must ship)**
1. Vendor `channel` + `channel-factory` with attribution; `cargo test` green.
2. `scripts/bootstrap`: generate keys into ignored `.env`, friendbot-fund, issue TUSD + SAC, upload wasm, deploy factory, write `deployments/testnet.json`.
3. `sdk/` commitment module + byte-parity test vs `prepare_commitment` simulation.
4. `gateway/`: mock model, WS protocol, SQLite store, credit-window pause, settle on `close_start`; vitest for all reject paths.
5. `sdk` stream client + `cli`; `pnpm demo` prints open/close tx links and shows the pause and resume.
   *Milestone 1 report with tx hashes.*

**Step 2, guardrails (must ship)**
6. R4 spike on testnet (which contexts the account sees).
7. `contracts/provider-policy` with `cargo test` incl. reject paths (not allowlisted, over cap, not installed).
8. Smart account via Kit with Ed25519 admin, agent signer rule scoped to the factory, spending limit, provider-policy, expiry.
9. Demo adds one deliberately rejected open (non-allowlisted provider and over budget) and prints the simulation error.
   *Milestone 2 report.*

**Step 3, web app (should ship)**: Vite + TS, passkey wallet, policy editor, live meter, receipts from `getEvents`, deploy to Cloudflare Pages or Vercel (asks you first).

**Step 4, extras only if time remains**: real LLM behind `LLM_PROVIDER`, per-second pricing, OZ Relayer, Circle USDC.

**Docs and finish**: README (all sections the skill lists), AGENTS.md, `site/index.html` Status rows flipped to "Live" only with real IDs/hashes, final Definition-of-done run on a fresh clone in a temp dir, secret scan of git history.

## 6. Things I will ask you before doing

- GitHub repo name / remote and visibility.
- Anything that costs money (hosting, LLM API key). Testnet friendbot is free.
- Deploying the web app to a public host.

## 7. Time

Deadline 2026-12-29 20:00 UTC; today is 2026-12-21. About 8 days. Steps 1 and 2 take priority; step 3 starts by day 5 at the latest.
