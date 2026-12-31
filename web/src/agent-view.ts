import type { AgentStatus, ChatClientMessage, ChatServerMessage } from "../../sdk/src/chat-protocol.js";
import {
  GATEWAY_HTTP, GATEWAY_WS, MAX_CHARS, PUBLIC_NOTICE, badge, balanceTile, bannerLine, chatMode, clampInput, emptyChat, groupHistory, parseConversations,
  recordingLength, recordingToActions, reduceChat, statusText, tusd, viewAt, windowLeft, type ChatView, type HistoryItem, type Timed,
} from "./chat-model.js";
import type { Session } from "./replay.js";
import { esc, getJson } from "./util.js";

const EXPERT_TX = "https://stellar.expert/explorer/testnet/tx/";
const reduceMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;
const isHash = (h: string | null): h is string => h !== null && /^[0-9a-f]{64}$/.test(h);
const nice = (base: number): string => String(parseFloat((base / 1e7).toFixed(4)));

interface Source { id: string; label: string; file: string }
interface SessionFile extends Session { provider?: string; model?: string; prompt?: string; date?: string }
interface Recording { src: Source; session: SessionFile; timed: Timed[]; tokens: number; paid: number; prompt: string }

const MOCK_PROMPT = "Explain pay-per-token payments.";

const TEMPLATE = `
<div class="agent" id="agent" data-sb="closed" data-mt="open">
  <div class="scrim" id="scrim" hidden></div>
  <aside class="sb" id="sb" aria-label="Chat history">
    <div class="sb-head">
      <a class="brand" href="../" aria-label="Tollstream, back to the site"><svg viewBox="0 0 64 64" aria-hidden="true"><rect x="1" y="1" width="62" height="62" fill="#0a0a0a"/><rect x="14" y="14" width="36" height="10" fill="#fff"/><rect x="27" y="29" width="10" height="10" fill="#fff"/><rect x="27" y="43" width="10" height="7" fill="#fff"/><rect x="27" y="54" width="10" height="4" fill="#fff"/></svg>Tollstream</a>
      <a class="back" href="../">← Back to site</a>
      <nav class="sb-nav" aria-label="Views">
        <a href="#/agent" aria-current="page">Agent</a><a href="#/meter">Meter</a><a href="#/guardrails">Guardrails</a><a href="#/receipts">Receipts</a><a href="../">About</a>
        <a href="https://github.com/CodingRangga22/tollstream" target="_blank" rel="noopener noreferrer">Code</a>
      </nav>
    </div>
    <div class="sb-top"><button type="button" class="primary" id="new">New chat</button></div>
    <nav class="sb-scroll" id="hist" aria-label="Your chats"></nav>
    <nav class="sb-rec" aria-label="Recorded sessions"><h2>Recorded sessions</h2><div id="recs"></div></nav>
  </aside>
  <section class="cv" aria-label="Conversation">
    <div class="cv-bar">
      <button type="button" class="ghost sbtn" id="sbtn" aria-controls="sb" aria-expanded="false">History</button>
      <h1 class="cv-title" id="title">New chat</h1>
      <span class="chip" id="chip" role="status" aria-live="polite" data-s="ready"></span>
      <button type="button" class="ghost" id="mbtn" aria-controls="mt" aria-expanded="true">Meter</button>
    </div>
    <div class="msgs" id="msgs" role="log" aria-live="polite" aria-relevant="additions text" aria-label="Messages" tabindex="0"><div class="thread" id="thread"></div></div>
    <form class="composer" id="form" autocomplete="off">
      <div class="cv-note" id="note"></div>
      <div class="err" id="err" role="alert" hidden></div>
      <div class="box">
        <textarea id="input" rows="1" maxlength="${MAX_CHARS}" aria-label="Message to the agent"></textarea>
        <button type="submit" class="primary send" id="send">Send</button>
        <button type="button" id="stop" hidden>Stop</button>
      </div>
      <div class="foot"><span id="count" aria-hidden="true">0 / ${MAX_CHARS}</span><button type="button" class="ghost" id="end" hidden>End chat</button><span class="hint" id="hint"></span></div>
      <p class="legal" id="legal"></p>
    </form>
  </section>
  <aside class="mt" id="mt" aria-label="Payment meter">
    <div class="mt-head"><h2>Payment meter</h2><button type="button" class="ghost dark" id="mclose" aria-label="Hide the meter">Hide</button></div>
    <div class="mstatus"><span class="status" id="mstatus" data-s="idle"></span></div>
    <div class="readout">
      <div><b id="r-tok">0</b><span>tokens</span></div>
      <div><b id="r-iou">0</b><span>IOUs signed</span></div>
      <div><b id="r-paid">0</b><span>TUSD signed</span></div>
      <div><b id="r-bal">0</b><span id="r-bal-l">TUSD in channel</span></div>
    </div>
    <div class="win"><span id="win-l"></span><div class="bar" aria-hidden="true"><i id="win-bar"></i></div></div>
    <div class="mlog"><h3>Last IOUs</h3><ol id="ious"></ol></div>
    <div class="mlinks" id="links"></div>
    <div class="mdaily" id="daily" hidden></div>
    <p class="mfine" id="mfine"></p>
  </aside>
</div>`;

/** The Agent tab: a chat in three panes. Public site: replays recordings. On localhost with a gateway: live chat. */
export async function renderAgent(main: HTMLElement): Promise<() => void> {
  document.body.classList.add("agent-mode");
  main.innerHTML = TEMPLATE;
  const $ = <T extends HTMLElement>(id: string): T => main.querySelector<T>(`#${id}`)!;
  const root = $("agent");
  const ac = new AbortController();
  const on = <K extends keyof HTMLElementEventMap>(el: EventTarget, ev: K | string, fn: (e: never) => void): void => el.addEventListener(ev, fn as EventListener, { signal: ac.signal });

  /* ---- layout: the app fills the whole window (the site header is hidden on this route), also with an on-screen keyboard ---- */
  const layout = (): void => {
    document.documentElement.style.setProperty("--app-h", `${Math.round(window.visualViewport?.height ?? window.innerHeight)}px`);
  };
  layout();
  on(window, "resize", layout);
  window.visualViewport?.addEventListener("resize", layout, { signal: ac.signal });

  /* ---- data ---- */
  const sources = await getJson<Source[]>("sources.json");
  const recordings: Recording[] = await Promise.all(sources.map(async (src) => {
    const session = await getJson<SessionFile>(src.file);
    const prompt = session.provider === "groq" ? (session.prompt ?? MOCK_PROMPT) : MOCK_PROMPT;
    const timed = recordingToActions(session, prompt);
    const closed = session.events.find((e) => e.type === "closed");
    return { src, session, timed, prompt, tokens: session.events.filter((e) => e.type === "token").length, paid: closed?.type === "closed" ? Number(closed.amount) : 0 };
  }));

  let agent: AgentStatus | undefined;
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
    try {
      const r = await fetch(`${GATEWAY_HTTP}/agent/status`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) agent = (await r.json()) as AgentStatus;
    } catch { /* no gateway: public mode */ }
  }
  const mode = chatMode(location.hostname, agent);

  /* ---- state ---- */
  let live: ChatView = emptyChat();                // the one live conversation of this tab (local mode)
  let shown: { kind: "live" } | { kind: "recording"; rec: Recording } | { kind: "stored"; view: ChatView; item: HistoryItem } = { kind: "live" };
  let storedView: ChatView | undefined;
  let history: HistoryItem[] = [];
  let ws: WebSocket | undefined;
  let player: ReturnType<typeof setInterval> | undefined;
  let dailyOpened = agent ? Number(agent.dailyOpened) : 0;
  let pendingText = "";

  const view = (): ChatView => (shown.kind === "live" ? live : shown.kind === "stored" ? storedView ?? live : viewOfRecording);
  let viewOfRecording: ChatView = emptyChat();

  /* ---- rendering ---- */
  const thread = $("thread");
  const msgEls: { root: HTMLElement; txt: HTMLElement; bdg: HTMLElement | null; len: number; fin: boolean }[] = [];

  function syncMessages(v: ChatView): void {
    if (msgEls.length > v.messages.length || (v.messages.length === 0 && msgEls.length)) { thread.textContent = ""; msgEls.length = 0; }
    if (v.messages.length === 0) { renderEmpty(); return; }
    thread.querySelector(".empty")?.remove();
    v.messages.forEach((m, i) => {
      let e = msgEls[i];
      if (!e) {
        const el = document.createElement("div");
        el.className = `m ${m.role === "user" ? "user" : "bot"}`;
        const txt = document.createElement("div");
        txt.className = m.role === "user" ? "bub" : "txt";
        if (m.role === "assistant") { const who = document.createElement("div"); who.className = "who"; who.textContent = "Agent"; el.append(who); }
        el.append(txt);
        thread.append(el);
        e = { root: el, txt, bdg: null, len: -1, fin: false };
        msgEls[i] = e;
      }
      if (e.len !== m.text.length) { e.txt.textContent = m.text; e.len = m.text.length; }
      if (m.role === "assistant") {
        if (!e.bdg) { e.bdg = document.createElement("div"); e.bdg.className = "bdg"; e.root.append(e.bdg); }
        e.bdg.textContent = `${badge(m)}${m.streaming ? "" : m.stopped ? " · stopped" : ""}`;
      }
    });
  }

  function renderEmpty(): void {
    if (thread.querySelector(".empty")) return;
    const e = document.createElement("div");
    e.className = "empty";
    e.innerHTML = `<h2>Ask the agent.</h2>
      <p>${mode === "local"
        ? `Your first message opens one payment channel on ${agent?.chain === "fake" ? "a simulated chain (no transactions)" : "Stellar testnet"}. Every streamed chunk is paid for with signed IOUs, in one channel, until you end the chat.`
        : "This page replays recorded testnet sessions. Pick one on the left."}</p>
      <p class="small">Live chat on-chain is in development. One chat was recorded on testnet: pick "Chat (recorded)". Testnet only, unaudited.</p>`;
    thread.append(e);
  }

  const recEl = (s: string): HTMLElement => { const d = document.createElement("div"); d.innerHTML = s; return d.firstElementChild as HTMLElement; };

  function renderHistory(): void {
    const el = $("hist");
    el.textContent = "";
    if (mode !== "local") { el.hidden = true; return; }
    el.hidden = false;
    const groups = groupHistory(history, Date.now());
    if (!groups.length) { el.innerHTML = `<p class="sb-empty">No chats yet. Your chats are kept in this gateway's gateway.db, on this machine only.</p>`; return; }
    for (const g of groups) {
      const h = document.createElement("h2"); h.textContent = g.label; el.append(h);
      for (const it of g.items) {
        const cur = (shown.kind === "live" && live.id === it.id) || (shown.kind === "stored" && shown.item.id === it.id);
        const now = live.id === it.id ? { units: live.meter.units, paid: live.meter.signed } : { units: it.units, paid: it.paidBase };
        const row = recEl(`<div class="hrow"><button type="button" class="hi" data-id="${esc(it.id)}"${cur ? ' aria-current="true"' : ""}><span class="t">${esc(it.title)}</span><span class="s">${new Date(it.createdAt).toTimeString().slice(0, 5)} · ${now.units} tokens · ${tusd(now.paid)} TUSD</span></button><button type="button" class="hdel" data-del="${esc(it.id)}" aria-label="Delete chat ${esc(it.title)}"${it.active ? " disabled title=\"End the chat first\"" : ""}>Delete</button></div>`);
        el.append(row);
      }
    }
  }

  function renderRecs(): void {
    const el = $("recs");
    el.textContent = "";
    for (const r of recordings) {
      const cur = shown.kind === "recording" && shown.rec.src.id === r.src.id;
      el.append(recEl(`<button type="button" class="hi" data-rec="${esc(r.src.id)}"${cur ? ' aria-current="true"' : ""}><span class="t">${esc(r.src.label)}${r.src.label.includes("recorded") ? "" : " replay"}</span><span class="s">${r.tokens} tokens · ${tusd(r.paid)} TUSD · recorded${r.session.provider === "groq" ? ", real model" : ", mock model"}</span></button>`));
    }
  }

  function renderMeter(v: ChatView): void {
    const m = v.meter;
    $("r-tok").textContent = String(m.units);
    $("r-iou").textContent = String(m.ious);
    $("r-paid").textContent = tusd(m.signed);
    const tile = balanceTile(m);
    $("r-bal").textContent = tusd(tile.base);
    $("r-bal-l").textContent = tile.label;
    const left = windowLeft(m);
    $("win-l").textContent = m.price ? `credit window: ${left} of ${m.creditWindow} tokens left` : "credit window: opens with the first message";
    ($("win-bar") as HTMLElement).style.width = `${m.price ? (left / m.creditWindow) * 100 : 100}%`;
    const ol = $("ious");
    ol.textContent = "";
    if (!m.last.length) ol.append(recEl(`<li class="none">none yet</li>`));
    for (const i of [...m.last].reverse()) ol.append(recEl(`<li><span>${i.units} tokens</span><b>${tusd(i.amount)}</b></li>`));
    const link = (label: string, h: string | null): string => (h ? (isHash(h) ? `<a href="${EXPERT_TX}${h}" target="_blank" rel="noopener noreferrer">${label} tx ${h.slice(0, 8)}…</a>` : `<span>${label} tx: ${esc(h)} (simulated)</span>`) : "");
    $("links").innerHTML = [link("open", m.openTx), link("close", m.closeTx)].filter(Boolean).join("");
    const daily = $("daily");
    daily.hidden = !(mode === "local" && agent && shown.kind === "live");
    if (agent) daily.innerHTML = `Daily limit: <b>${nice(dailyOpened)} of ${nice(Number(agent.dailyLimit))} TUSD</b><small>deposits this gateway opened in the last 24 h, an estimate of what the policy counts</small>`;
    $("mfine").textContent = shown.kind === "recording" ? "Replay of a recorded testnet session. Nothing here is live." : mode === "local" ? "Amounts are test dollars on Stellar testnet. Unaudited." : "";
  }

  function renderStatus(v: ChatView): void {
    const text = shown.kind === "stored" ? (shown.item.status === "settled" ? "Settled" : "Left open by an earlier run") : statusText(v);
    $("chip").textContent = text;
    $("chip").setAttribute("data-s", v.status);
    const ms = $("mstatus");
    ms.textContent = text;
    ms.setAttribute("data-s", v.status === "streaming" ? "run" : v.status === "paused" ? "pause" : v.status === "settled" ? "done" : "idle");
  }

  function renderComposer(v: ChatView): void {
    const input = $("input") as HTMLTextAreaElement;
    const sendBtn = $("send") as HTMLButtonElement;
    const busy = v.status === "opening" || v.status === "streaming" || v.status === "paused" || v.status === "settling";
    const canType = mode === "local" && shown.kind === "live" && v.status !== "settled" && v.status !== "settling";
    input.disabled = !canType;
    sendBtn.disabled = !canType || busy;
    ($("stop") as HTMLElement).hidden = !(canType && (v.status === "streaming" || v.status === "paused"));
    sendBtn.hidden = !($("stop").hidden);
    ($("end") as HTMLElement).hidden = !(canType && v.id !== null && !busy);
    const note = $("note");
    if (mode === "public") note.textContent = PUBLIC_NOTICE;
    else if (shown.kind === "recording") note.textContent = "You are watching a recorded session. Press New chat to talk to the agent.";
    else if (shown.kind === "stored") note.textContent = "This chat is read-only. Press New chat to start another.";
    else if (v.status === "settled") note.textContent = "This chat is settled. Press New chat to start another.";
    else note.textContent = "";
    note.hidden = !note.textContent;
    input.placeholder = canType ? "Message the agent" : mode === "public" ? "Chat is off on the public site" : "";
    $("hint").textContent = mode === "local" && agent
      ? `Enter sends, Shift+Enter adds a line. One channel per chat (deposit ${nice(Number(agent.deposit))} TUSD); it settles on End chat, after ${Math.round(agent.idleMs / 60000)} min idle, or when the tab closes.`
      : "";
    $("count").textContent = `${input.value.length} / ${MAX_CHARS}`;
    $("legal").textContent = bannerLine(
      shown.kind === "recording" ? { kind: "recording", provider: shown.rec.session.provider === "groq" ? "groq" : "mock", ...(shown.rec.session.model ? { model: shown.rec.session.model } : {}) }
      : mode === "local" && agent ? { kind: "local", provider: agent.provider, model: agent.model, chain: agent.chain }
      : { kind: "recording", provider: "mock" });
    const err = $("err");
    err.hidden = !v.error;
    err.textContent = v.error ?? "";
  }

  let stick = true;
  const msgs = $("msgs");
  on(msgs, "scroll", () => { stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80; });

  function render(): void {
    const v = view();
    $("title").textContent = v.title;
    syncMessages(v);
    renderMeter(v);
    renderStatus(v);
    renderComposer(v);
    // While an answer streams the log is busy, so a screen reader announces it once it is complete instead of chunk by chunk.
    msgs.setAttribute("aria-busy", String(v.status === "streaming"));
    if (stick) msgs.scrollTop = msgs.scrollHeight;
  }
  function renderSide(): void { renderHistory(); renderRecs(); }

  /* ---- recordings ---- */
  const stopPlayer = (): void => { clearInterval(player); player = undefined; };
  function playRecording(rec: Recording): void {
    stopPlayer();
    shown = { kind: "recording", rec };
    stick = true;
    syncReset();
    const end = recordingLength(rec.timed);
    if (reduceMotion()) { viewOfRecording = viewAt(rec.timed, end); renderSide(); render(); return; }
    const t0 = performance.now();
    viewOfRecording = viewAt(rec.timed, 0);
    renderSide(); render();
    player = setInterval(() => {
      const t = (performance.now() - t0) * 2;
      viewOfRecording = viewAt(rec.timed, t);
      render();
      if (t >= end) stopPlayer();
    }, 50);
  }
  function syncReset(): void { thread.textContent = ""; msgEls.length = 0; }

  /* ---- local gateway ---- */
  async function refreshHistory(): Promise<void> {
    if (mode !== "local") return;
    try {
      history = parseConversations(await (await fetch(`${GATEWAY_HTTP}/conversations`)).json());
      const st = (await (await fetch(`${GATEWAY_HTTP}/agent/status`)).json()) as AgentStatus;
      agent = st; dailyOpened = Number(st.dailyOpened);
    } catch { /* keep what we have */ }
    renderSide(); render();
  }

  function connect(): Promise<WebSocket> {
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    return new Promise((resolve, reject) => {
      const s = new WebSocket(GATEWAY_WS);
      s.onopen = () => { ws = s; resolve(s); };
      s.onerror = () => reject(new Error("Could not reach the gateway on localhost:8787. Is pnpm dev:agent running?"));
      s.onmessage = (e: MessageEvent<string>) => onServer(JSON.parse(e.data) as ChatServerMessage);
      s.onclose = () => {
        if (ws === s) ws = undefined;
        if (live.id && live.status !== "settled" && live.status !== "settling") {
          live = reduceChat(live, { type: "error", id: live.id, code: "closed", message: "The connection to the gateway closed. The gateway settles the chat on its own." });
          render();
        }
      };
    });
  }

  function onServer(m: ChatServerMessage): void {
    if (m.type === "error" && live.id === null) {
      // The channel could not be opened: take the optimistic message back so it can be edited and sent again.
      live = { ...emptyChat(), error: m.message };
      const input = $("input") as HTMLTextAreaElement;
      input.value = pendingText;
      syncReset(); render();
      return;
    }
    if (m.type === "error" && ["rate_limited", "too_long", "busy", "empty_message", "chat_ended"].includes(m.code) && live.messages.at(-1)?.role === "user") {
      // The gateway refused the message before using it: take it back so it can be edited and sent again.
      live = { ...reduceChat(live, m), messages: live.messages.slice(0, -1) };
      ($("input") as HTMLTextAreaElement).value = pendingText;
      syncReset(); render();
      return;
    }
    if ("id" in m && m.id && live.id && m.id !== live.id && m.type !== "error") return;
    live = reduceChat(live, m);
    if (m.type === "conversation" || m.type === "answer_done" || m.type === "closed") void refreshHistory();
    if (m.type === "iou" && live.id) {
      // Update the live chat's line in place: rebuilding the list would drop keyboard focus.
      const line = main.querySelector(`[data-id="${CSS.escape(live.id)}"] .s`);
      if (line) line.textContent = line.textContent!.replace(/·.*$/, `· ${live.meter.units} tokens · ${tusd(live.meter.signed)} TUSD`);
    }
    if (shown.kind === "live") render(); else renderSide();
  }

  function sendMsg(m: ChatClientMessage): void { ws?.send(JSON.stringify(m)); }

  async function submit(): Promise<void> {
    const input = $("input") as HTMLTextAreaElement;
    const text = clampInput(input.value).trim();
    if (!text || mode !== "local" || shown.kind !== "live") return;
    pendingText = text;
    try { await connect(); } catch (e) { live = reduceChat(live, { type: "error", id: null, code: "no_gateway", message: e instanceof Error ? e.message : "no gateway" }); render(); return; }
    live = reduceChat(live, { type: "user", text });
    input.value = "";
    stick = true;
    sendMsg({ type: "send", ...(live.id ? { conversationId: live.id } : {}), text });
    render();
  }

  async function newChat(): Promise<void> {
    stopPlayer();
    if (live.id && live.status !== "settled" && live.status !== "settling") sendMsg({ type: "end", conversationId: live.id });
    live = emptyChat();
    shown = { kind: "live" };
    syncReset();
    ($("input") as HTMLTextAreaElement).value = "";
    renderSide(); render();
    closeDrawers();
    if (!($("input") as HTMLTextAreaElement).disabled) ($("input") as HTMLTextAreaElement).focus();
  }

  async function openStored(id: string): Promise<void> {
    if (shown.kind === "live" && live.id === id) { closeDrawers(); return; }
    stopPlayer();
    try {
      const r = (await (await fetch(`${GATEWAY_HTTP}/conversations/${encodeURIComponent(id)}`)).json()) as { conversation: unknown; messages: { role: "user" | "assistant"; text: string; units: number }[] };
      const item = parseConversations([r.conversation])[0];
      if (!item) return;
      if (item.active && live.id === id) { shown = { kind: "live" }; syncReset(); renderSide(); render(); closeDrawers(); return; }
      let v = emptyChat();
      v = { ...v, id, title: item.title, status: item.status === "settled" ? "settled" : "ready", meter: { ...v.meter, units: item.units, signed: item.paidBase, deposit: item.deposit, openTx: item.openTx, closeTx: item.closeTx, closedAmount: item.status === "settled" ? item.paidBase : undefined } };
      v = { ...v, messages: r.messages.map((x) => ({ role: x.role, text: x.text, units: x.units, paidBase: x.units * 200, streaming: false, stopped: false })) };
      storedView = v;
      shown = { kind: "stored", view: v, item };
      stick = true; syncReset(); renderSide(); render(); closeDrawers();
    } catch { /* ignore */ }
  }

  async function deleteChat(id: string): Promise<void> {
    if (!confirm("Delete this chat from this machine?")) return;
    const r = await fetch(`${GATEWAY_HTTP}/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (r.status === 204 && shown.kind === "stored" && shown.item.id === id) await newChat();
    await refreshHistory();
  }

  /* ---- drawers (phone) and meter toggle ---- */
  const sbtn = $("sbtn");
  const mbtn = $("mbtn");
  const scrim = $("scrim");
  const wide = (): boolean => matchMedia("(min-width: 901px)").matches;
  function setSb(open: boolean): void { root.dataset["sb"] = open ? "open" : "closed"; sbtn.setAttribute("aria-expanded", String(open)); scrim.hidden = !(open || (!wide() && root.dataset["mt"] === "open")); }
  function setMt(open: boolean): void { root.dataset["mt"] = open ? "open" : "closed"; mbtn.setAttribute("aria-expanded", String(open)); scrim.hidden = !(open && !wide()) && root.dataset["sb"] !== "open"; }
  function closeDrawers(): void { if (!wide()) { setSb(false); setMt(false); } }
  if (!wide()) setMt(false);
  // Crossing the desktop/phone breakpoint resets the panels to each layout's default, without a reload.
  const mq = matchMedia("(min-width: 901px)");
  on(mq, "change", () => { setSb(false); setMt(mq.matches); });
  on(sbtn, "click", () => { const o = root.dataset["sb"] !== "open"; setSb(o); if (o) { setMt(false); ($("new") as HTMLElement).focus(); } else sbtn.focus(); });
  on(mbtn, "click", () => { const o = root.dataset["mt"] !== "open"; setMt(o); if (o && !wide()) setSb(false); });
  on($("mclose"), "click", () => { setMt(false); mbtn.focus(); });
  on(scrim, "click", () => { setSb(false); setMt(false); });
  on(document, "keydown", (e: KeyboardEvent) => { if (e.key === "Escape" && !wide() && (root.dataset["sb"] === "open" || root.dataset["mt"] === "open")) { const was = root.dataset["sb"] === "open" ? sbtn : mbtn; closeDrawers(); was.focus(); } });

  /* ---- events ---- */
  on($("new"), "click", () => { void newChat(); });
  on($("hist"), "click", (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const del = t.closest<HTMLElement>("[data-del]");
    if (del) { void deleteChat(del.dataset["del"]!); return; }
    const hi = t.closest<HTMLElement>("[data-id]");
    if (hi) void openStored(hi.dataset["id"]!);
  });
  on($("recs"), "click", (e: MouseEvent) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-rec]");
    const rec = recordings.find((r) => r.src.id === b?.dataset["rec"]);
    if (rec) { playRecording(rec); closeDrawers(); }
  });
  const input = $("input") as HTMLTextAreaElement;
  const grow = (): void => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; $("count").textContent = `${input.value.length} / ${MAX_CHARS}`; };
  on(input, "input", () => { if (input.value.length > MAX_CHARS) input.value = clampInput(input.value); grow(); });
  on(input, "keydown", (e: KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); } });
  on($("form"), "submit", (e: Event) => { e.preventDefault(); void submit(); });
  on($("stop"), "click", () => { if (live.id) sendMsg({ type: "stop", conversationId: live.id }); });
  on($("end"), "click", () => { if (live.id) sendMsg({ type: "end", conversationId: live.id }); });

  /* ---- start ---- */
  if (mode === "local") { await refreshHistory(); renderSide(); render(); }
  else if (recordings[0]) { playRecording(recordings[0]); }
  else { renderSide(); render(); }

  return () => {
    ac.abort();
    stopPlayer();
    ws?.close();
    document.body.classList.remove("agent-mode");
    for (const p of ["--app-h"]) document.documentElement.style.removeProperty(p);
  };
}
