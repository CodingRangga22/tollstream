# Tollstream: build plan

Status: approved by owner on 2026-12-21 (repo CodingRangga22/tollstream, no @stellar/mpp dependency, mock model only). Milestone 1 done; milestone 2 waits for the owner go-ahead. Testnet only, unaudited.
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

## 8. Spike R4 result (2026-12-21): what a smart account must authorize for `factory.open`

Method: funded a stand-in contract address with TUSD (txs
[`9a31d7b0...`](https://stellar.expert/explorer/testnet/tx/9a31d7b05980603292ab68841ebd099bec1cb2fa87ec79f779747bd0af8bf947),
[`5be19936...`](https://stellar.expert/explorer/testnet/tx/5be199368da6425c4f558c4354b733cfa4210c159b1e47d65063c11622f05c43);
the first run crashed while printing, so the funding ran twice), then simulated `factory.open` with that contract as `from`
and read the recorded authorization entry (`scripts/spike-auth-tree.ts`). Then read OZ `stellar-contracts` v0.8.0
(`do_check_auth`, `spending_limit::enforce`).

Recorded tree for the funder (one auth entry, credentials type `sorobanCredentialsAddressV2`):

```
factory.open(7 args)
  +- channel.__constructor(6 args)     <- constructor calls from.require_auth() (top_up)
       +- token.transfer(3 args)        <- SAC transfer(from, channel, amount)
```

Findings:
1. The nested token transfer **is visible** to the account. It arrives as its own `Context`, so OZ `spending_limit`
   (reads `transfer` arg index 2) can cap it. No extra pre-authorization is needed.
2. OZ v0.8.0 `do_check_auth` takes one `context_rule_id` **per context** and enforces the policies of each chosen rule.
   So the agent signature must pick three rules: one for `open`, one for `__constructor`, one for `transfer`.
3. **Problem:** the `__constructor` context targets the *new* channel address, which is unknown when the rules are written, so no
   `CallContract(addr)` rule can match it. Only a `Default` rule matches it.
4. `recipient_guard` only inspects `transfer` recipients (here the channel), so it cannot express "approved provider";
   our own policy is needed.

Decision for milestone 2 (not built yet):
- Rule A `CallContract(factory)`: `provider-policy` (allowlist + per-channel cap on `open` args) + expiry.
- Rule B `CallContract(token)`: OZ `spending_limit` (daily) + expiry.
- Rule C `Default` for the agent signer, with `provider-policy` as its **only** policy, configured to accept exactly
  one thing: a `__constructor` context whose `to`/`amount`/`token` args pass the same allowlist and cap checks, and to reject
  every other context. The policy also rejects empty `authenticated_signers` (OZ warns a policy-only rule may otherwise authorize unsigned).
- Fallback if rule C is rejected by the kit or the account: fund the channel from a plain G-account topped up by the smart account (R6).

Caveat: this is a structural result from simulation plus source reading, not yet a live enforcement test. The first
real check is the deliberately rejected `open` in milestone 2.

## 9. Milestone 1 status

Done: vendored contracts (`cargo test`: 26 + 2 pass), `pnpm bootstrap`, `pnpm demo`, gateway, SDK, CLI, 24 vitest tests
(including byte parity with the deployed contract's `prepare_commitment`), CI workflow (not yet run on GitHub: nothing is pushed).
Not done: README, AGENTS.md, site Status update, real GitHub Actions run.

## 10. Milestone 2 status (2026-12-21)

Done on testnet (IDs and hashes in `deployments/testnet.json`):
- `contracts/provider-policy` (22 cargo tests incl. every reject path) deployed; OZ v0.8.0 account + spending-limit policy
  deployed from the kit's uploaded wasm hashes; agent and admin are Ed25519 signers behind the kit's Ed25519 verifier.
- Rules: 1 `CallContract(factory)`, 2 `CallContract(token)` (spending limit 3 TUSD/day + provider-policy), 3 `Default`
  (constructor context). R4 decision from section 8 worked: no fallback to a plain G-account was needed.
- Three real failed transactions with the policy's own error codes (4304 provider, 4305 cap, 4308 arbitrary transfer),
  and one approved open + stream + settle through the same agent key.
- Price: gateway and site both use 200 base units per token (0.00002, $20 per million).

Caveats to carry into the README:
- The daily spending limit is installed and counted but no rejected transaction demonstrates it yet.
- Admin and agent signing use the kit's digest helpers plus its internal auth-payload writer (loaded by path), because the
  public headless helper refuses account mutations by design.
- Rejected transactions reuse the footprint of a valid simulation (RPC simulation refuses them), which is why they land as FAILED.
- Settle-on-`close_start` is covered by unit tests with a fake chain only; the `close` event topic was confirmed live.
- Passkey wallet, policy editor and web app (milestone 3) are not started.
