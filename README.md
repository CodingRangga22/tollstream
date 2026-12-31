# Tollstream

- Demo video: https://www.youtube.com/watch?v=r84MEdWTs_A
- Live site (replays recorded sessions): https://tollstream.xyz
- Testnet only. Unaudited. No token and no official contract address (CA): Tollstream has no token.

## See it without installing anything

Open **https://tollstream.xyz** (landing page) and **https://tollstream.xyz/app/** (web app). The app replays a testnet session recorded from `pnpm demo:guardrails`; it is not a live session. You can also open the transaction and contract links on stellar.expert and Horizon. Testnet only, unaudited. The default model is a mock (two recorded sessions use a real model and are clearly labelled). TUSD is a test dollar.


Pay-per-token AI inference over Stellar one-way payment channels, spent from an OpenZeppelin smart account whose agent key is limited by on-chain policies.

> **Unaudited. Testnet only. Test tokens only.** Built for *Stellar Hacks: Full Orbit*. Nothing here touches mainnet.

## What it is

An AI agent pays for LLM output **per token** while it streams.

1. The agent opens one Stellar payment channel with a small deposit (1 on-chain tx).
2. The gateway streams tokens over WebSocket. Every 16 tokens the agent signs an off-chain **cumulative commitment** (an IOU for the running total).
3. The gateway never serves more than **48 tokens ahead** of the last valid IOU. If payments stop, the stream pauses.
4. On close, the gateway settles the highest IOU on-chain: the provider gets exactly what was served and the rest is refunded to the agent's wallet (1 on-chain tx).

The agent spends from an **OpenZeppelin smart account**. The agent's key is not the owner: it can only act through context rules a human set in the account. What is proven on testnet today (rejected, on-chain, with decoded events, see [Rejections](#rejections-on-chain)):

- **Provider allowlist.** An `open` to a provider that is not on the list is rejected.
- **Per-channel deposit cap.** An `open` above the cap is rejected.
- **No direct transfers.** A plain `token.transfer` by the agent key is rejected, whether to the provider or to a random address. The only transfer the policies accept is the deposit of an `open` they approved in the same authorization.

- **Daily spending limit.** OpenZeppelin's spending-limit policy, 3 TUSD per 17,280 ledgers (about 24 h). Once the window was used up, an `open` that was valid in every other way (approved provider, deposit under the cap) was rejected with `SpendingLimitExceeded` (3221).

- **Rule expiry.** The agent's rules last about 7 days. After they ran out (ledger 6479421), an `open` to the approved provider and under the cap was rejected with `UnvalidatedContext` (3002) at ledger 6538269.

We do not claim a hard ceiling beyond what is listed above.

## Who it is for

- **Agent builders** who want spending rules enforced by the wallet contract instead of the prompt. *A research agent may only open channels with approved model providers, up to a set deposit, and never holds an API key.*
- **Inference providers** (small model hosts, GPU resellers) who want to sell to agents with no accounts, invoices or chargebacks, and be paid for exactly the tokens served.
- **Wallets and apps** that want pay-as-you-go AI behind a passkey wallet. *(the passkey wallet UI is not built yet, see below)*

The demo uses **one provider** (the gateway's own account). The allowlist supports up to 20, but only one is exercised.

Not a plain x402 paywall: the price is metered per token during the stream, and the limits live in the wallet contract.

## How it works

```
 agent (CLI/SDK)                         gateway (Fastify + ws + SQLite)            Stellar testnet
 ---------------                         -------------------------------            ---------------
 smart account (OZ v0.8.0)
   agent key -> rules:
   1 CallContract(factory)  provider-policy ----------------------------------->  factory.open  --deploys-->  channel
   2 CallContract(token)    spending-limit + provider-policy  (deposit transfer)
   3 Default                provider-policy                   (channel constructor)

 stream ------ start(channel, prompt) ----->  checks channel on-chain (provider, deposit, commitment key)
        <----- tokens ---------------------
        <----- iou_request(cumulative) ----   every 16 tokens
        ------ iou(amount, ed25519 sig) --->  verify locally (no RPC per IOU), persist highest in SQLite
        <----- paused / resumed -----------   when 48 tokens are unpaid
        ------ end ------------------------>  channel.close(highest amount, sig)  -------------------->  provider paid, rest refunded

 (If the funder calls close_start instead, the gateway watcher is meant to settle the highest IOU automatically:
  unit-tested with a fake chain, NOT yet run live.)
```

Key facts:

- **Commitment format** is the channel contract's: an XDR `ScMap` with keys `amount` (cumulative i128), `channel`, `domain` (`chancmmt`), `network`. A test compares our bytes with the deployed contract's `prepare_commitment` result for several amounts (`test/parity.test.ts`).
- **Gateway rejects**: wrong channel, non-increasing or replayed amount, amount above the deposit, bad signature, a channel that does not pay this provider, unknown channel, closed channel. State is persisted in SQLite, so a restart does not forget the highest IOU.
- **`provider-policy`** (`contracts/provider-policy`, our own contract implementing OpenZeppelin's `Policy` trait):
  - `factory.open` and the channel constructor: the token must be the approved one, the funder must be the smart account itself, `to` must be on the allowlist and the deposit must not exceed the per-channel cap.
  - `token.transfer` is allowed **only** as the deposit of an `open` approved a moment earlier in the same authorization: same amount and the exact channel address that the factory will deploy (derived inside the policy from factory, funder and salt). Any other transfer is rejected.
  - Anything else is rejected.
- **Why three rules?** OZ v0.8.0 asks the signer to pick one context rule per authorization context, and one `factory.open` produces three contexts: `open`, the channel's `__constructor` (a contract that does not exist yet, so only a `Default` rule can match it) and the token `transfer`. The `Default` rule holds only `provider-policy`, which rejects everything except a valid constructor call.

## Upstream vs original

**Vendored, not ours** (Apache-2.0, unaudited), from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) at commit `25dea1b`:

- `contracts/channel/` (the one-way payment channel, its events and its 26 tests)
- `contracts/channel-factory/` (the factory and its 2 tests)
- `contracts/LICENSE-APACHE-2.0`, `contracts/NOTICE`, root `Cargo.toml`/`rustfmt.toml` (only change: `soroban-sdk` 25 -> 30.0.0)

**Third-party code we use but did not write:** OpenZeppelin `stellar-accounts` 0.8.0 (smart account wasm, spending-limit policy, `Policy` trait), the Ed25519 verifier, Smart Account Kit 0.11.1 (digest helpers, signer type and one internal auth-payload module), `@stellar/stellar-sdk`, Fastify, ws.

**Written during the hackathon (everything else):**

| Area | Files |
|---|---|
| Our policy contract | `contracts/provider-policy/` (allowlist, per-channel cap, deposit-only transfers; 22 tests) |
| Gateway | `gateway/src/` (`server.ts` WebSocket protocol, `meter.ts` credit window and commitment checks, `store.ts` SQLite, `watcher.ts` close handling, `chain-port.ts`, `mock-model.ts`) |
| SDK | `sdk/src/` (`commitment.ts`, `client.ts`, `channel.ts`, `chain.ts`, `protocol.ts`, `smart-account.ts`, `account-channel.ts`, `env.ts`) |
| CLI and demos | `cli/src/index.ts` (`demo`, `guardrails`, `rejected-open`, `gateway`) |
| Testnet setup | `scripts/bootstrap.ts`, `scripts/setup-account.ts` (smart account, rules, policies) |
| Spike and evidence | `scripts/spike-auth-tree.ts`, `scripts/rejection-evidence.ts`, `deployments/rejections.json`, `deployments/testnet.json` |
| Tests and CI | `test/` (26 vitest tests), `.github/workflows/ci.yml` |
| Docs and site | `README.md`, `AGENTS.md`, `PLAN.md`, `site/index.html` (landing page, provided as a starting point and updated with real status) |

## How to run

Requirements: Node >= 22.23, pnpm, Rust with the `wasm32v1-none` target, and the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.x (`stellar contract build`). Network access to Stellar testnet. No API key and no real funds are needed.

```bash
pnpm install
pnpm demo:all          # = bootstrap + setup:account + demo + demo:guardrails
```

Or step by step:

| Command | What it does |
|---|---|
| `pnpm bootstrap` | Generates demo keys into the git-ignored `.env`, funds them with friendbot, issues the **TUSD** test token and its contract, deploys the channel factory. |
| `pnpm setup:account` | Builds and deploys `provider-policy`, deploys an OZ smart account and a spending-limit policy, adds the three agent rules, funds the account with 5 TUSD. |
| `pnpm demo` | Core loop with a plain funded account: open, stream ~300 tokens (with a visible pause when the client stops signing), settle, refund. Prints explorer links. |
| `pnpm demo:guardrails` | Submits the rejected attempts as real transactions, then opens, streams and settles through the smart account. |
| `pnpm demo:rejected-open` | Shows the readable refusal a wallet would get from simulation for an open to an unapproved provider. |
| `pnpm evidence:rejections` | Decodes the failed transactions' diagnostic events into `deployments/rejections.json`. With `--expiry` it submits and stores the expired-rule case, and refuses to run while the rules are still valid. |

### Environment variables

`.env` is written by `pnpm bootstrap` and `pnpm setup:account`. See `.env.example`. Secrets (`*_SECRET`) are generated locally, never printed and never committed.

| Variable | Meaning |
|---|---|
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Testnet RPC and passphrase (defaults are testnet). |
| `ISSUER_SECRET`, `PROVIDER_SECRET`, `AGENT_SECRET`, `COMMITMENT_SECRET` | Demo accounts: TUSD issuer / fee payer, gateway's provider account, funded plain account, channel commitment key. |
| `ADMIN_SIGNER_SECRET`, `AGENT_SIGNER_SECRET` | Ed25519 signers of the smart account (admin and the limited agent key). |
| `TOKEN_CONTRACT_ID`, `FACTORY_CONTRACT_ID`, `ACCOUNT_ID`, `PROVIDER_POLICY_ID`, `SPENDING_LIMIT_POLICY_ID`, `RULE_*` | Deployed contract IDs and rule ids. |
| `GATEWAY_PORT`, `GATEWAY_DB` | Gateway port and SQLite path. |
| `MODEL_PROVIDER` | `mock` (default, no key, used by CI, tests and the public site) or `groq` (optional real model, see below). |
| `GROQ_API_KEY`, `GROQ_MODEL` | Only for `MODEL_PROVIDER=groq`. The key is read by the gateway process only, from `.env` or the environment. `GROQ_MODEL` defaults to `openai/gpt-oss-20b`. |

## Web app (replay and evidence viewer)

`web/` is a small static app (Vite + TypeScript, no backend, no keys, no environment variables) with three views:

- **Meter.** Tokens flowing, an IOU signed every 16 tokens, the 48-token credit window, channel balance, signed total, the pause at token 96 and the settlement.
- **Guardrails.** Each limit marked *proven on-chain* (allowlist, per-channel cap, no direct transfer, daily limit, rule expiry), with the rejected transactions.
- **Receipts.** Sessions with stellar.expert links for the successful transactions, Horizon links for the failed ones, and the contract IDs.

It repeats the same caveats everywhere: testnet only, unaudited, default mock model (recorded real-model sessions are labelled), TUSD is a test dollar, no passkey wallet (not built).

**Replay vs live.** *Replay* (default, plays once on first open unless your system asks for reduced motion) plays `deployments/session-guardrails.json`, a recording of a real `pnpm demo:guardrails` run on testnet spent through the policy-limited smart account (timestamps, tokens, IOUs, pause, resume, close). It is labelled as a replay and is not live. The plain-account session recorded by `pnpm demo` (`deployments/session.json`) appears in Receipts. *Live* is available only when the page can open a WebSocket to a gateway on your own machine (`ws://localhost:8787/observe`), and it is read-only: the page holds no keys and cannot sign or spend. To see it, run `pnpm web:dev` (open the printed URL, which ends in `/app/`) and, in another terminal, `pnpm demo` or `pnpm demo:guardrails` (their embedded gateway listens on 8787); press **Live**: the page then tries to open a socket to the gateway (it does not probe before you press it), shows Live only if that works, and otherwise says that no gateway was found and stays on the replay. The replay controls are hidden while Live is shown.

*Verified, 2026-12-21 (Windows, headless Chrome only):* (1) a real `pnpm demo:guardrails` run streamed through Live at desktop (1280) and phone (390) width, with the replay controls hidden, up to the final settlement; (2) after that the Live button was changed to probe only when pressed, and re-checked with no gateway (the page says none was found and stays on the replay, with a clean console on load) and with a local gateway started by `pnpm exec tsx cli/src/index.ts gateway` (Live shown, waiting for a session). The second change was not re-run with a full streaming session. Firefox and Safari may block a `ws://localhost` connection from a page served over https.

```bash
pnpm web:data     # rebuild web/public/data/*.json from deployments/ (committed, so a deploy needs no Rust or Stellar CLI)
pnpm web:dev      # local dev server (http://localhost:5173/app/)
pnpm dev:agent    # gateway with local chat + web dev server (see "Local chat")
pnpm web:build    # static build: dist/ = landing page (/), dist/app/ = web app (/app/)
```

**Deployment (Cloudflare Workers static assets, live at the URL above).** `pnpm web:build` assembles `dist/` (landing at `/`, web app at `/app/`). Build command: `pnpm web:build`. Deploy command: `npx wrangler deploy --assets=dist --name=tollstream --compatibility-date=2026-12-01`. Build variable: `NODE_VERSION=24`. It auto-deploys from `main`. The site has no secrets and needs no other variables.

**Testnet resets.** Stellar's testnet is reset from time to time. After a reset the contracts and transactions linked here stop resolving on stellar.expert and Horizon. The evidence is kept in the repository: `deployments/testnet.json` (IDs and hashes), `deployments/rejections.json` (decoded events of the failed transactions) and the session recordings `deployments/session.json` and `deployments/session-guardrails.json`. Re-running `pnpm demo:all` recreates everything on the new testnet.

## Run with a real model (optional)

The default is the mock. You can point the gateway at Groq instead; this costs nothing on the free tier but needs your own key.

1. Create a key at <https://console.groq.com> and put it in the git-ignored `.env`: `GROQ_API_KEY=...` (the key is only ever read by the gateway process; it is never logged, sent to a browser, written to `deployments/*.json` or committed).
2. Pick a model that Groq lists as active (`GET https://api.groq.com/openai/v1/models` with your key). The default is `openai/gpt-oss-20b`, which was listed as active on 2026-12-21; override with `GROQ_MODEL`.
3. One line: `pnpm demo:groq` (it selects Groq itself; needs `pnpm setup:account` first). It opens a channel from the smart account, streams the answer from Groq, settles, checks both transactions on Horizon and writes `deployments/session-groq.json` and `deployments/session-groq-chain.json`. `pnpm web:data` then adds a "Groq (recorded)" replay source to the web app. Recorded 2026-12-22: [open 77ab0b4d…225b](https://stellar.expert/explorer/testnet/tx/77ab0b4d1ed902d75a962146ce975f490fe33fa53cbc26acd17b4f2db683225b) and [close 58872529…9ac2](https://stellar.expert/explorer/testnet/tx/5887252938c5a4725311e764ae2530b8f30b47c367e748b6a3da528ba3229ac2) (ledgers 6383487 and 6383491; 285 units, paid 0.0057 TUSD, refund 0.0443 TUSD of a 0.05 deposit).

Details. The prompt is fixed on the server (a client cannot send free text to Groq). Requests carry only parameters Groq accepts (`stream`, `n=1`, `temperature>0`, `max_completion_tokens<=300`; never `logprobs`, `top_logprobs`, `logit_bias` or `messages[].name`). For `openai/gpt-oss-*` models reasoning is set low and excluded (`reasoning_effort=low`, `include_reasoning=false`), and any separate reasoning text is neither streamed nor charged. A 429 is reported as a clear error and is not retried. If Groq drops the connection or goes silent mid-stream, the gateway tells the client and settles what was already served instead of hanging.

Free-tier limits, which can change: Groq's rate-limit page lists `openai/gpt-oss-20b` at 10 requests per minute, 100 requests per day, 8,000 tokens per minute and 200,000 tokens per day (the page calls these the base limits and does not say which plan, so check your own account). A real response on 2026-12-21 carried `x-ratelimit-limit-requests: 100` and `x-ratelimit-limit-tokens: 8000`.

## Local chat (Agent tab, in development)

The **Agent** tab (`/app/#/agent`) is a three-pane chat: history on the left, the conversation in the middle, the payment meter on the right. It works in two modes:

- **Public site (and any page that is not on localhost).** The input is off. The tab replays the recorded sessions, nothing else, and makes no request to any gateway or model.
- **Local (`pnpm dev:agent`).** Starts the gateway with the chat turned on and the web dev server, then open `http://localhost:5173/app/#/agent`. The first message opens **one payment channel per conversation** (deposit `CHAT_DEPOSIT`, default 0.1 TUSD, never above the 1 TUSD cap), IOUs keep growing across all messages of that conversation, and the channel is settled when you press *End chat*, after 5 minutes idle, or when the tab closes. History (conversations, messages, usage per answer) is kept in `gateway.db` on your machine, and each chat can be deleted from the sidebar.

```bash
pnpm dev:agent                       # mock model; needs pnpm bootstrap + pnpm setup:account first (testnet)
MODEL_PROVIDER=groq pnpm dev:agent   # optional real model, needs GROQ_API_KEY in .env
CHAT_CHAIN=fake pnpm dev:agent       # no network, no transactions: an in-memory fake chain, for trying the UI
```

Limits the gateway enforces (all in code and covered by unit tests with a fake chain): 6 messages per minute, 500 characters per message, at most 300 priced units per answer, only the last 6 messages are sent to the model, and a Groq 429 is shown as a clear message and never retried. The gateway listens on `127.0.0.1` only, and its chat routes answer only requests from `localhost` origins. Your messages go to Groq only when you choose `MODEL_PROVIDER=groq`; the key stays in the gateway process (never in the browser). No tracking or analytics.

**Honest status.** Tested: the gateway logic (one channel per conversation, cumulative IOUs across messages, idle and tab-close settlement, rate limit, deletion, origin rules) with a fake chain, and the UI in a visible Chrome against the fake chain. **On-chain, once:** on 2026-12-22 one real conversation of 3 messages with Groq (`openai/gpt-oss-20b`) ran through the real-chain path (`stellarAgent`) with a 0.1 TUSD deposit: [open 0ff2f908…58ab](https://stellar.expert/explorer/testnet/tx/0ff2f908aeeab0052f80de4cef9632104ecc4b3beac0d6ad599d2f51e7c758ab) (ledger 6384665) and [close 55e44338…e43b](https://stellar.expert/explorer/testnet/tx/55e4433846a876abd2a2111a925bcd7db7b4886621d2243bc3cf6643337be43b) (ledger 6384671), 411 units over 28 IOUs, paid 0.00822 TUSD, refund 0.09178 TUSD. It is recorded in `deployments/session-chat.json` (+ `session-chat-chain.json`, which holds the checks: one open, one close, IOUs strictly increasing across messages, last IOU equals the settled amount, paid + refund = deposit) and replays as "Chat (recorded)". Re-run it with `pnpm exec tsx scripts/record-chat.ts` (spends real testnet limit; needs `GROQ_API_KEY`). **Not tested:** the chat was driven by that script over the `/chat` WebSocket, not by typing in the browser; idle and tab-close settlement have not run on-chain. The "IOU requests" in the recording are derived from the IOUs, not captured separately. It is testnet only, unaudited, and in development. In this mode the gateway process holds the agent and commitment keys (like the CLI demos do), which is fine for a local demo and is not how a production agent would run.

## Verified on a clean clone

On 2026-12-21 the repository was cloned from GitHub into an empty folder (no `.env`, no `node_modules`) and `pnpm install && pnpm demo:all` was run exactly as above. It finished with exit code 0 on the first attempt: bootstrap, `setup:account` (including the admin-signed rules), the core demo and the guardrails demo (four failed transactions with codes 4304, 4305, 4308, 4308, then an approved open that streamed 300 tokens and settled 0.006 TUSD). `pnpm lint`, `pnpm test` (26), `cargo test` (26 + 2) and the policy's `cargo test` (22) also passed in that clone.

| Tool | Version used |
|---|---|
| OS | Windows 10 Pro (Git Bash) |
| Node.js | 26.15.1 (CI uses 24) |
| pnpm | 10.30.3 |
| Rust / Cargo | 1.100.1 |
| Stellar CLI | 30.1.0 |
| smart-account-kit | 0.11.1 (pinned: setup loads one internal kit module by file path) |

## Contract IDs and transaction hashes (testnet)

All IDs and hashes are in [`deployments/testnet.json`](deployments/testnet.json). Highlights from the author's run (a fresh `pnpm demo:all` creates its own set):

| Item | Link |
|---|---|
| Channel factory | [CDWHVAOP…KHQBN](https://stellar.expert/explorer/testnet/contract/CDWHVAOPWUY7MQP3X4LCEY6RD3IBGSPZIRMMRYIYQFPYDZQTJFVKHQBN) |
| TUSD token (SAC) | [CBFMQEV2…TBLK](https://stellar.expert/explorer/testnet/contract/CBFMQEV265JKRNRVWAQUGTRQXIKRXKY5LATZ2HTYFAOIIEQ2WFHUTBLK) |
| Smart account | [CA5E3OBA…QH5C](https://stellar.expert/explorer/testnet/contract/CA5E3OBAIUUUVG4YEAVRVZ3N2WQJ2T6SLJ7UES6RIT76N2J47SUUQH5C) |
| provider-policy | [CDJWSU5M…SAK4E](https://stellar.expert/explorer/testnet/contract/CDJWSU5MCWHDQ4R5LWVOJH3LJVOUAUQJKZQAL2BHOIPGPD2X4P5SAK4E) |
| Approved open via the smart account | [d095afde…f589](https://stellar.expert/explorer/testnet/tx/d095afded8e1d33fdcb85738664b385844e3eac07b13a8bab9d141ceff72f589), settled by [a53181aa…7c76](https://stellar.expert/explorer/testnet/tx/a53181aae221e64d2b0729d2b29c8f0fd76a39ef7719d77552510ec07ae67c76) (300 tokens, 0.006 TUSD) |

### Rejections, on-chain

Six attempts by the agent key were submitted and **failed on-chain** (Horizon shows `successful: false` for each). Decoded diagnostic events are in [`deployments/rejections.json`](deployments/rejections.json).

| Attempt | Transaction | First error thrown in | Code |
|---|---|---|---|
| `open` to a provider outside the allowlist | [dabd326d…e0f6](https://stellar.expert/explorer/testnet/tx/dabd326df2be73a0e2b41d5a903c462af7e602fa517b4e9cf3123b76ff64e0f6) | provider-policy | 4304 `ProviderNotAllowed` |
| `open` of 2 TUSD, above the 1 TUSD cap | [8abc7004…3c0c](https://stellar.expert/explorer/testnet/tx/8abc70049737a18080eaccbc41fb7b84b31e5f0affa25790fb4620901e933c0c) | provider-policy | 4305 `OverCap` |
| `token.transfer` of 1 base unit to the provider | [1a83a28b…8950](https://stellar.expert/explorer/testnet/tx/1a83a28b54c1ed3914f18bdf09a130b0dc7431e68f5a459a8e3ddb3b7e858950) | provider-policy | 4308 `NoMatchingOpen` |
| `token.transfer` of 1 base unit to a random address not on the allowlist | [65c3c71e…f17a](https://stellar.expert/explorer/testnet/tx/65c3c71e253530772e5898df674542fe318f9f702628192655e4cada48c9f17a) | provider-policy | 4308 `NoMatchingOpen` |
| `open` of 0.5 TUSD to the approved provider (valid in every other way) after the 3 TUSD / 24 h window was used up | [d7249a1b…ce2e](https://stellar.expert/explorer/testnet/tx/d7249a1b415b7323fbc1d398a61f3d8f25dead7e85c3a0ef017324342ee8ce2e) (ledger 6362470, 2026-12-21 06:53:26 UTC) | OpenZeppelin spending-limit policy | 3221 `SpendingLimitExceeded` |
| `open` of 0.05 TUSD to the approved provider after the agent's rules expired at ledger 6479421 | [4ef7c9b8…6f19](https://horizon-testnet.stellar.org/transactions/4ef7c9b8cc7417a363a28799ac088b2bd55ca50376aa74c588f7bdce85d96f19) (ledger 6538269, 2026-12-31 11:03:27 UTC) | smart account | 3002 `UnvalidatedContext` |

#### How we know the failures come from `provider-policy`, not from the footprint

RPC simulation refuses a call the policy rejects and returns no resources, so these transactions could not be built the normal way. Their resource footprint (and fee) is **copied from the simulation of a valid `open`**. That is a deliberate shortcut, and it needs an argument that the failure is the policy's:

1. **Where the error is raised.** In each of the first four transactions the first error event in the diagnostic events is a *contract* error raised in the `provider-policy` contract's frame, with the codes above (`firstError` in `rejections.json`). The call sequence is `open|transfer` -> `__check_auth` (smart account) -> ed25519 `verify` (passes) -> `enforce` (provider-policy) -> error. The rejection happens before the factory or token run any logic.
2. **No storage or footprint errors.** A footprint problem would surface as a host storage error (for example `Error(Storage, ...)`). The only non-contract error in these transactions is `system:6` (`InvalidAction`) in the *caller's* frame, which is how a failed `__check_auth` propagates; code 6 is what RPC simulation prints as `Error(Auth, InvalidAction)`.
3. **What the copied footprint contains.** It holds 28 keys (account, 21 contract data keys, 6 contract code keys) and **no trustline key**, so the "trustline of the provider" is not involved in the transfer cases. The only contract in it outside our known set is the channel instance created by the *donor* valid open (one per run); the failing `open`s would have created a *different* channel address, which is not in the footprint. Had execution got that far, it would have failed with a footprint error. It did not: it stopped earlier, in `enforce`.
4. **Simulation agrees.** Simulating the same attempts (no footprint reuse, the RPC computes its own) is also refused. `simulateTransaction` returns the generic text `HostError: Error(Auth, InvalidAction)`; the code is only in the diagnostic events, which show the same `provider-policy` codes 4304 / 4305 / 4308 / 4308 (stored per case under `simulation` in `rejections.json`).
5. **Control.** The same code path with valid arguments (`pnpm demo:guardrails`, step 2) is accepted and settles.

**The daily-limit case (the fifth).** The code 3221 is `SpendingLimitError::SpendingLimitExceeded` in OpenZeppelin `stellar-accounts` 0.8.0, `src/policies/spending_limit.rs` (raised when `cached_total_spent + amount > spending_limit`); the first error event in the failed transaction comes from our spending-limit policy contract. The window was used up by our own demo runs the same day, so no valid `open` could be simulated any more, not even for one base unit. The footprint and resources were therefore copied from the earlier successful open ([d095afde…](https://stellar.expert/explorer/testnet/tx/d095afded8e1d33fdcb85738664b385844e3eac07b13a8bab9d141ceff72f589)) as stored on Horizon, instead of from a fresh simulation. The same argument as above applies: the error is raised in `enforce`, before the factory runs. The call arguments (approved provider, 0.5 TUSD, under the cap) are the ones the approved path accepts, so the only rule that refuses it is the spending limit. We did not raise the limit or use a plain account. The case is stored with its Horizon `successful: false`, ledger and close time in `rejections.json`. After the window resets the same call would be accepted, so `pnpm evidence:rejections` keeps the stored case and only re-runs it with `--daily-limit`.

**The expiry case (the sixth).** The code 3002 is `SmartAccountError::UnvalidatedContext` in OpenZeppelin `stellar-accounts` 0.8.0, `src/smart_account/storage.rs` (`get_validated_context_by_id`, raised when `valid_until < current ledger`). The account checks this before it verifies the signature or calls any policy, so the first error event comes from the smart account itself. The same code also covers a rule of the wrong type, so the script reads `valid_until` of all three rules from the account first (6479421 for each) and stores it next to the ledger that refused the call (`expiry` in `rejections.json`). The rule ids and the kind of call are the ones the account accepted before the expiry, for example in `d095afde…`. The footprint is again copied from that open. Nine ledger entries it names had been archived by testnet after about a week without use, so they were restored first in a separate transaction, [7940de86…6b0f](https://stellar.expert/explorer/testnet/tx/7940de8633e2c674db7dc048f1beb68c6df5a7303507df978545a6570fdc6b0f).

What this does **not** prove: it does not prove that the limit rolls over correctly after 24 h. The rejection records for the 4th, 5th and 6th cases borrow a footprint from a valid open, so they are covered by the argument above.

## What is mocked / known limitations

- **Mock model by default.** Unless you opt in to Groq (next section), the "LLM" is a deterministic canned text: no API key and no real model. CI, the tests and the public site use only the mock. The public site only replays recordings and never calls any model API. Live chat and the rejection demos are off on this public site by design: they would spend one shared testnet account, one shared Groq key and one shared daily limit. Run `pnpm dev:agent` to try them with your own keys.
- **Real-model sessions: one answer and one chat, each recorded once.** On 2026-12-22 (after the daily window reset) `pnpm demo:groq` ran once on testnet with `openai/gpt-oss-20b`, and one chat of 3 messages ran once in a single channel (see "Local chat"). Each was run exactly once, with small deposits (0.05 and 0.1 TUSD); the Groq rate-limit numbers are only the response headers we saw (100 requests, 8000 tokens), not a measured quota.
- **The recorded chat was driven by a script, not by clicking.** `scripts/record-chat.ts` talks to the same `/chat` WebSocket the Agent tab uses, so the gateway, channel and IOU path are the real ones, but the browser UI has not been used on a real-chain conversation. Live chat in the browser is tested against a fake chain only.
- **A priced unit is a stream chunk.** What the payer is charged for is one text chunk (one stream delta) from the model, not a tokenizer token. The price stays 200 base units (0.00002 TUSD) per unit, an IOU is asked every 16 units and the credit window is 48 units. With the mock one word is one unit.
- **TUSD, not USDC.** The bootstrap script issues its own test dollar "TUSD" and its contract, because testnet USDC cannot be obtained by a script. The site and the README label it "TUSD (test dollar)".
- **No `@stellar/mpp` dependency.** `@stellar/mpp@0.7.1` on npm peers `@stellar/stellar-sdk@^15` and `mppx@^0.6`, while Smart Account Kit needs `@stellar/stellar-sdk@^17.4`; two SDK majors in one tree break types and XDR classes. The upstream `main` (unreleased) is on SDK 17. We therefore implement the commitment format ourselves and speak our own WebSocket protocol (MPP is request/response). We **do** use the one-way channel contract and MPP's commitment format.
- **Vendored contracts.** `contracts/channel` and `contracts/channel-factory` come from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) (Apache-2.0, unaudited, commit 25dea1b, only the soroban-sdk version changed). See `contracts/NOTICE`. `provider-policy` builds against OpenZeppelin `stellar-accounts` 0.8.0 and `soroban-sdk` 28, so it has its own Cargo workspace.
- **Smart account wasm.** We reuse the OZ v0.8.0 account and spending-limit wasm that the Smart Account Kit authors uploaded to testnet, and their Ed25519 verifier. The signers are Ed25519 keys held by the CLI.
- **Admin signing uses kit internals.** The kit's public headless signer refuses smart-account mutations by design, so the setup script loads the kit's auth-payload writer by file path (`sdk/src/smart-account.ts`). This is fragile across kit versions.
- **No passkey wallet, policy editor, live-meter web app or receipts dashboard yet.** Only the CLI path exists. The landing page in `site/` still shows the live meter as a browser simulation, and says so.
- **Settle on `close_start`** is implemented (`gateway/src/watcher.ts`) and unit-tested with a fake chain, and we confirmed the channel's `close` event topic live, but we have not yet run a live `close_start` -> automatic settle.
- **The recorded agent key no longer works.** Its rules expired on testnet (that is the sixth rejection), so `demo:guardrails`, `demo:groq` and local chat need a fresh `pnpm setup:account`.
- **Platform coverage.** The clean-clone run below was done on Windows 10 only. CI (Ubuntu) builds the contracts and runs lint and tests but does not run the testnet demo.
- **Demo rewrites `deployments/testnet.json`.** A fresh `pnpm demo:all` replaces the committed IDs and hashes with your own run. `deployments/rejections.json` keeps the author's captured evidence until you run `pnpm evidence:rejections` yourself (note that this submits one more failing transaction only with `--submit-new`).
- **Gateway.** Single provider account, no auth on the WebSocket, price fixed at 200 base units (0.00002) per token. Not production software.

## Tests

```bash
pnpm lint                      # tsc + eslint
pnpm test                      # vitest, 77 tests (needs network for the parity test; set SKIP_NETWORK_TESTS=1 to skip it)
pnpm web:build                 # type-check the web app and assemble dist/ (landing + app)
cargo test                     # channel (26) + factory (2)
cd contracts/provider-policy && cargo test   # 22 tests, every reject path
```

CI (`.github/workflows/ci.yml`) runs all of these on every push.

## License

MIT, see [LICENSE](LICENSE). The vendored channel contracts are Apache-2.0, see [contracts/LICENSE-APACHE-2.0](contracts/LICENSE-APACHE-2.0).
