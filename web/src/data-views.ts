import { copyable, esc, getJson, link, pill, short, wireCopy } from "./util.js";

interface Guardrails {
  smartAccount: string;
  providerPolicy: string;
  capturedAt: string;
  limits: { id: string; label: string; detail: string; proven: boolean }[];
  rejections: {
    name: string; attempt: string; txHash: string; ledger: number; horizonUrl: string; errorCode: number; meaning: string;
    thrownIn: string; policyContract: string; eventSummary: string; simulation: string | null;
  }[];
}
interface Receipts {
  sessions: {
    label: string; spender: string; at: string; channelId: string; tokens: number; ious: number; paidTusd: string;
    openTx: string; closeTx: string; openUrl: string; closeUrl: string;
  }[];
}
interface Deployments {
  token: { code: string; contractId: string };
  factory: string; smartAccount: string; providerPolicy: string; spendingLimitPolicy: string; explorer: string;
}

export async function renderGuardrails(main: HTMLElement): Promise<() => void> {
  const [g, r] = await Promise.all([getJson<Guardrails>("guardrails.json"), getJson<Receipts>("receipts.json")]);
  const approved = r.sessions.find((s) => s.spender === "smart account");
  main.innerHTML = `
    <h1>Guardrails</h1>
    <p class="lede">The agent spends from an OpenZeppelin smart account. Its agent key is limited by a policy contract we wrote (<code>provider-policy</code>). Each limit below is marked by what has actually been shown on testnet.</p>
    <div class="gtab">${g.limits.map((l) => `
      <div class="grow"><h3>${esc(l.label)}</h3>
        <p>${esc(l.detail)}${l.proven ? "" : " No rejected transaction exists for this limit yet, so it is not claimed as proven."}</p>
        ${l.proven ? pill("check", "Proven on-chain", true) : pill("circle", "Installed, not proven", false)}
      </div>`).join("")}</div>
    ${approved ? `<p>For contrast, the approved path works: the same smart account opened and closed a channel with the allowed provider (${link(approved.openUrl, "open tx")}, ${link(approved.closeUrl, "close tx")}).</p>` : ""}
    <p class="lede" id="why-off">Live chat and the rejection demos are off on this public site by design: they would spend one shared testnet account, one shared Groq key and one shared daily limit. Run <code>pnpm dev:agent</code> to try them with your own keys.</p>
    <div class="sec"><h2>Rejected transactions</h2>
    <p class="lede">Each one was submitted to testnet and failed. The first error in each is a contract error thrown inside a policy contract: <code>provider-policy</code>, or OpenZeppelin's spending-limit policy for the daily limit (the same code appears again in the smart account, plus a system-level escalation in the factory).${g.rejections.some((x) => x.errorCode === 3002) ? " The expired rule is refused by the smart account itself, before any policy runs." : ""} Failed transactions link to Horizon.</p>
    ${g.rejections.map((x) => `
      <article class="rej">
        <div class="rhead">${pill("x", `Rejected, error ${x.errorCode}`, true)}<h3>${esc(x.name)}</h3></div>
        <p>${esc(x.meaning)}.</p>
        <div class="links">
          <span>Failed tx: ${link(x.horizonUrl, short(x.txHash, 10))} (Horizon)</span>
          <span>Thrown in: ${esc(x.thrownIn)} ${link(`https://stellar.expert/explorer/testnet/contract/${x.policyContract}`, short(x.policyContract))}</span>
        </div>
        <details><summary>Attempt and event details</summary>
          <dl>
            <dt>Attempt</dt><dd><code>${esc(x.attempt)}</code></dd>
            <dt>Events</dt><dd>${esc(x.eventSummary)}</dd>
            <dt>Simulation</dt><dd>${esc(x.simulation ?? "n/a")}. Simulation hides the policy's own code, so the code comes from the failed transaction's diagnostic events.</dd>
            <dt>Ledger</dt><dd>${x.ledger}</dd>
          </dl>
        </details>
      </article>`).join("")}
    </div>
    <p class="fine">Evidence captured ${esc(g.capturedAt)}; the decoded events are in <code>deployments/rejections.json</code> in the repository. Passkey admin is not built: the admin and the agent are plain Ed25519 keys.</p>`;
  return () => undefined;
}

export async function renderReceipts(main: HTMLElement): Promise<() => void> {
  const [r, d, g] = await Promise.all([getJson<Receipts>("receipts.json"), getJson<Deployments>("deployments.json"), getJson<Guardrails>("guardrails.json")]);
  const x = (id: string): string => `${d.explorer}/contract/${id}`;
  const contract = (label: string, id: string): string =>
    `<div class="kv"><div class="k">${esc(label)}</div><div class="v">${copyable(id)} ${link(x(id), "stellar.expert")}</div></div>`;
  main.innerHTML = `
    <h1>Receipts</h1>
    <p class="lede">Every session is two on-chain transactions: one to open the channel, one to settle it. Everything between them is off-chain IOUs.</p>
    <div class="tablewrap"><table>
      <thead><tr><th>Session</th><th>Tokens</th><th>IOUs</th><th>Paid (TUSD)</th><th>Open</th><th>Close</th></tr></thead>
      <tbody>${r.sessions.map((s) => `<tr>
        <td data-h="Session">${esc(s.label)}<br><span class="fine">${esc(s.at)}</span></td>
        <td class="num" data-h="Tokens">${s.tokens}</td><td class="num" data-h="IOUs">${s.ious}</td>
        <td class="num" data-h="Paid (TUSD)">${esc(s.paidTusd)}</td>
        <td data-h="Open">${link(s.openUrl, short(s.openTx))}</td><td data-h="Close">${link(s.closeUrl, short(s.closeTx))}</td></tr>`).join("")}</tbody>
    </table></div>
    <p class="fine">Successful transactions link to stellar.expert, failed ones to Horizon. The price is 0.00002 TUSD per token. TUSD is a test dollar issued for this demo.</p>
    <div class="sec"><h2>Failed (rejected) transactions</h2>
    <div class="tablewrap"><table>
      <thead><tr><th>Attempt</th><th>Error</th><th>Transaction</th></tr></thead>
      <tbody>${g.rejections.map((e) => `<tr><td data-h="Attempt">${esc(e.name)}</td><td data-h="Error">${e.errorCode}: ${esc(e.meaning)}</td><td data-h="Transaction">${link(e.horizonUrl, short(e.txHash))} (Horizon)</td></tr>`).join("")}</tbody>
    </table></div></div>
    <div class="sec" id="contracts"><h2>Contracts on testnet</h2>
      ${contract("Channel factory", d.factory)}
      ${contract(`${d.token.code} token (test dollar)`, d.token.contractId)}
      ${contract("Smart account", d.smartAccount)}
      ${contract("provider-policy", d.providerPolicy)}
      ${contract("Spending-limit policy", d.spendingLimitPolicy)}
    </div>
    <p class="fine">Stellar's testnet is reset from time to time, after which these links stop resolving. The evidence is kept in <code>deployments/*.json</code> in the repository.</p>`;
  wireCopy(main);
  return () => undefined;
}
