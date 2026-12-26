import {
  apply, channelBalance, initialState, iouLog, refund, sessionLength, stateAt, tusd, unpaidTokens, windowLeft,
  type IouLine, type MeterEvent, type MeterState, type Session,
} from "./replay.js";
import { esc, getJson, link, pill, short } from "./util.js";
import { isLocalHostname } from "./chat-model.js";

const PUBLIC_OFF = "Off on the public site by design (shared key and shared limit). Run pnpm dev:agent.";

const EXPERT_TX = "https://stellar.expert/explorer/testnet/tx/";
let autoplayed = false;
let savedPos = 0;
const LIVE_URL = "ws://localhost:8787/observe";
const reduceMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;
type Mode = "replay" | "live";

interface SessionFile extends Session {
  openTxUrl: string; closeTxUrl: string; channelUrl: string;
  provider?: string; model?: string; date?: string; prompt?: string; kind?: string; messages?: { role: string; text: string }[];
}
interface Source { id: string; label: string; file: string; command: string; spender: string }

let sourceId = "mock";

function status(st: MeterState): { text: string; warn: boolean } {
  if (st.closed) return { text: "Settled on-chain: provider paid, rest refunded", warn: false };
  if (st.paused) return { text: "PAUSED: credit window used up, waiting for a signed IOU", warn: true };
  if (st.withholding) return { text: "Agent is not signing right now (demo of a stalled payer)", warn: true };
  if (st.done) return { text: "Stream finished, settling", warn: false };
  if (st.served === 0) return { text: "Ready", warn: false };
  return { text: "Streaming", warn: false };
}

/** Replay source picker: Mock (default) and, when a recording exists, Groq (recorded). The public site only replays recordings. */
export async function renderMeter(main: HTMLElement): Promise<() => void> {
  const sources = await getJson<Source[]>("sources.json");
  let inner: () => void = () => undefined;
  const open = async (id: string): Promise<void> => {
    inner();
    sourceId = id;
    savedPos = 0;
    inner = await mount(main, sources, sources.find((x) => x.id === id) ?? sources[0]!, open);
  };
  const start = sources.find((x) => x.id === sourceId) ?? sources[0]!;
  sourceId = start.id;
  inner = await mount(main, sources, start, open);
  return () => inner();
}

async function mount(main: HTMLElement, sources: Source[], src: Source, pick: (id: string) => Promise<void>): Promise<() => void> {
  const session = await getJson<SessionFile>(src.file);
  const real = session.provider === "groq";
  main.innerHTML = `
    <h1>Meter</h1>
    <p class="lede">The agent pays per token while the answer streams. Every ${session.tokensPerIou} tokens it signs an IOU for the running total. The gateway never runs more than ${session.creditWindow} tokens ahead of the last IOU, so if payment stops, the stream stops.</p>
    ${sources.length > 1 ? `<div class="modes" role="group" aria-label="Replay source"><span class="modenote" style="flex:0 0 auto;margin:0 12px 0 0">Replay source</span>${sources.map((x) => `<button type="button" data-src="${esc(x.id)}" class="${x.id === src.id ? "primary" : ""}" aria-pressed="${x.id === src.id}">${esc(x.label)}</button>`).join("")}</div>` : ""}
    <div class="modes" role="group" aria-label="Meter mode">
      <button id="m-replay" class="primary" aria-pressed="true">Replay</button>
      <button id="m-live" aria-pressed="false">Live</button>
      <span class="modenote" id="modenote"></span>
    </div>
    <div class="meter">
      <div class="mhead"><span id="badge"></span><span id="chan"></span></div>
      <p class="q">${session.kind === "chat" ? `Chat of ${(session.messages ?? []).filter((m) => m.role === "user").length} messages in one channel (real model: ${esc(session.model ?? "")}). Open the Agent tab to read the conversation.` : real ? `Prompt (fixed on the server): "${esc(session.prompt ?? "")}" (real model: ${esc(session.model ?? "")})` : `Prompt: "Explain pay-per-token payments." (mock model, canned text)`}</p>
      <div class="chat" id="chat" aria-live="off"><span id="text"></span></div>
      <div class="statusrow"><div class="status" id="status" role="status"></div><div class="settle" id="settle"></div></div>
      <div class="readout">
        <div><b id="r-tok">0</b><span>tokens served</span></div>
        <div><b id="r-iou">0</b><span>IOUs signed</span></div>
        <div><b id="r-paid">0</b><span>signed total, TUSD (off-chain)</span></div>
        <div><b id="r-bal">0</b><span id="r-bal-l">channel balance, TUSD</span></div>
      </div>
      <div class="win"><span id="win-l"></span><div class="bar" aria-hidden="true"><i id="win-bar"></i></div></div>
      <div class="log" id="log" aria-label="IOU log"></div>
    </div>
    <div class="ctrls" id="ctrls">
      <button id="play" class="primary">Pause</button><button id="restart">Restart</button>
      <label>Speed <select id="speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
      <input id="scrub" type="range" min="0" max="${sessionLength(session)}" value="0" step="1" aria-label="Replay position">
      <span class="time" id="time"></span>
    </div>
    <div class="links" id="links"></div>
    <p class="fine" id="fine"></p>`;

  const $ = <T extends HTMLElement>(id: string): T => {
    const el = main.querySelector<T>(`#${id}`);
    if (!el) throw new Error(`missing #${id}`);
    return el;
  };
  let mode: Mode = "replay";
  let pos = 0;
  // Auto-play once, the first time the meter is opened; never when the user prefers reduced motion.
  let playing = !autoplayed && !reduceMotion();
  autoplayed = true;
  pos = Math.min(savedPos, sessionLength(session));
  // Not auto-playing (reduced motion, or a return visit): show the finished meter with Play, never an empty "Ready" box.
  if (!playing && pos === 0) pos = sessionLength(session);
  let speed = 1;
  let last = performance.now();
  let raf = 0;
  let rendered = "";

  // live state
  let ws: WebSocket | undefined;
  let liveState: MeterState = initialState(session);
  let liveIous: IouLine[] = [];
  let liveServed = 0;
  let liveChannel = "";
  let liveHasSession = false;
  let liveNote = "";
  let liveStart = performance.now();

  const paint = (st: MeterState, ious: IouLine[], t: number): void => {
    const s = status(st);
    const key = `${st.served}|${st.ious}|${st.signed}|${s.text}|${st.closed?.txHash ?? ""}|${t}|${mode}`;
    if (key === rendered) return;
    rendered = key;
    $("text").textContent = st.text;
    const chat = $("chat");
    chat.scrollTop = chat.scrollHeight;
    const stEl = $("status");
    stEl.textContent = s.text;
    stEl.classList.toggle("warn", s.warn);
    stEl.dataset["s"] = st.closed ? "done" : s.warn ? "pause" : st.served === 0 ? "idle" : "run";
    $("settle").innerHTML = st.closed ? `Close tx: ${link(EXPERT_TX + st.closed.txHash, short(st.closed.txHash, 10))}` : "";
    $("r-tok").textContent = String(st.served);
    $("r-iou").textContent = String(st.ious);
    $("r-paid").textContent = tusd(st.closed ? st.closed.amount : st.signed);
    $("r-bal").textContent = st.closed ? `${tusd(refund(st))} refunded` : tusd(channelBalance(st));
    $("r-bal-l").textContent = st.closed ? "returned to the payer, TUSD" : "channel balance, TUSD";
    const left = windowLeft(st);
    $("win-l").textContent = `Credit window: ${unpaidTokens(st)} of ${st.creditWindow} unpaid tokens used, ${left} left`;
    ($("win-bar") as HTMLElement).style.width = `${(unpaidTokens(st) / st.creditWindow) * 100}%`;
    $("log").innerHTML = ious.length
      ? [...ious].reverse().map((i) => `<div><s>${(i.t / 1000).toFixed(1)}s</s><span>IOU #${i.n} at token ${i.served}: total ${tusd(i.amount)} TUSD</span></div>`).join("")
      : "<div><span>No IOU yet. The first is signed at token " + st.tokensPerIou + ".</span></div>";
  };

  const setBadge = (): void => {
    $("badge").innerHTML = mode === "replay"
      ? `${pill("replay", "Replay", false)} <span>${real ? "Replay of a recorded testnet session with a real model (Groq), not live" : "Replay of a recorded testnet session, not live"}</span>`
      : `${pill("live", "Live", true)} <span>Live from a local gateway at ${esc(LIVE_URL)}</span>`;
    $("chan").innerHTML = mode === "replay"
      ? `channel ${link(session.channelUrl, short(session.channelId))}`
      : liveChannel ? `channel ${esc(short(liveChannel))}` : "";
    $("links").innerHTML = mode === "replay"
      ? `<span>Open tx: ${link(session.openTxUrl, short(session.openTx, 10))}</span><span>Close tx: ${link(session.closeTxUrl, short(session.closeTx, 10))}</span><span>Recorded ${esc(session.recordedAt)}</span>`
      : `<span>Live sessions are on a local gateway: their transactions are printed in your terminal by the demo.</span>`;
    $("fine").textContent = mode === "replay"
      ? `This replays a real session recorded from \`${src.command}\` on Stellar testnet, spent through a ${src.spender}: the timing, units, IOUs, the pause and the settlement are what happened. ${real ? `The text came from ${session.model ?? "a real model"} on Groq${session.date ? ` (recorded ${session.date.slice(0, 10)})` : ""}. This page never calls Groq; it only plays the recording. One priced unit is one stream chunk, not a tokenizer token.` : "The model is a mock that returns canned text."}`
      : "Live mode only watches. It shows what a gateway on this machine is doing right now and cannot sign or spend: the page holds no keys.";
    $("ctrls").hidden = mode === "live";
  };

  const tick = (now: number): void => {
    const dt = Math.min(now - last, 100); // a tab that was hidden resumes smoothly instead of jumping to the end
    last = now;
    if (mode === "replay") {
      if (playing) {
        pos = Math.min(sessionLength(session), pos + dt * speed);
        if (pos >= sessionLength(session)) { playing = false; $("play").textContent = "Replay again"; }
      }
      ($("scrub") as HTMLInputElement).value = String(Math.round(pos));
      $("time").textContent = `${(pos / 1000).toFixed(1)} s / ${(sessionLength(session) / 1000).toFixed(1)} s`;
      paint(stateAt(session, pos), iouLog(session, pos), Math.floor(pos / 50));
    } else {
      paint(liveState, liveIous, liveServed);
    }
    raf = requestAnimationFrame(tick);
  };

  const setMode = (m: Mode): void => {
    mode = m;
    rendered = "";
    $("m-replay").classList.toggle("primary", m === "replay");
    $("m-replay").setAttribute("aria-pressed", String(m === "replay"));
    $("m-live").classList.toggle("primary", m === "live");
    $("m-live").setAttribute("aria-pressed", String(m === "live"));
    setBadge();
    $("modenote").textContent = m === "live"
      ? (liveHasSession ? "" : "Connected to the local gateway. Waiting for a session: run pnpm demo in a terminal.")
      : liveNote || "Live is optional and needs a gateway on this machine (ws://localhost:8787). Press Live to look for one.";
  };

  // No socket is opened until the user presses Live; Live mode is shown only while a real socket is open.
  let liveAvailable = false;
  let connecting = false;
  const connect = (): void => {
    let sock: WebSocket;
    try { sock = new WebSocket(LIVE_URL); } catch { return; }
    ws = sock;
    sock.onopen = () => { liveAvailable = true; connecting = false; liveNote = ""; setMode("live"); };
    sock.onmessage = (e: MessageEvent<string>) => {
      const m = JSON.parse(e.data) as MeterEvent | { type: "session"; channel: string; deposit: string } | { type: "ready"; pricePerToken: string; creditWindow: number; tokensPerIou: number } | { type: "error"; code: string; message: string };
      const base = { depositBaseUnits: String(liveState.deposit), pricePerToken: String(liveState.price), creditWindow: liveState.creditWindow, tokensPerIou: liveState.tokensPerIou };
      if (m.type === "session") {
        liveHasSession = true; liveStart = performance.now(); liveChannel = m.channel; liveIous = []; liveServed = 0;
        liveState = initialState({ ...base, depositBaseUnits: m.deposit });
        setMode(mode);
      } else if (m.type === "ready") {
        liveState = initialState({ ...base, pricePerToken: m.pricePerToken, creditWindow: m.creditWindow, tokensPerIou: m.tokensPerIou, depositBaseUnits: String(liveState.deposit) });
      } else if (m.type === "error") {
        $("modenote").textContent = `Gateway error ${m.code}: ${m.message}`;
      } else {
        const served = m.type === "iou_request" ? m.served : liveServed;
        if (m.type === "iou_ok") liveIous = [...liveIous, { n: liveIous.length + 1, t: performance.now() - liveStart, served: liveServed, amount: Number(m.amount) }];
        liveServed = served;
        liveState = apply(liveState, m);
      }
    };
    sock.onclose = () => {
      liveNote = liveAvailable
        ? "The local gateway disconnected, so this is the replay again."
        : "No gateway found at ws://localhost:8787. Start one with pnpm demo, then press Live again.";
      liveAvailable = false;
      connecting = false;
      setMode("replay");
    };
    sock.onerror = () => sock.close();
  };

  main.querySelectorAll<HTMLButtonElement>("button[data-src]").forEach((b) => b.addEventListener("click", () => { if (b.dataset["src"] !== src.id) void pick(b.dataset["src"] ?? src.id); }));
  $("m-replay").addEventListener("click", () => setMode("replay"));
  if (!isLocalHostname(location.hostname)) {
    const lb = $("m-live") as HTMLButtonElement;
    lb.disabled = true; lb.title = PUBLIC_OFF; lb.setAttribute("aria-describedby", "modenote");
    liveNote = PUBLIC_OFF; setMode(mode);
  }
  $("m-live").addEventListener("click", () => {
    if (liveAvailable) return setMode("live");
    if (connecting) return;
    connecting = true;
    liveNote = "Looking for a gateway on ws://localhost:8787 ...";
    setMode(mode);
    connect();
  });
  $("play").addEventListener("click", () => {
    if (pos >= sessionLength(session)) pos = 0;
    playing = !playing;
    $("play").textContent = playing ? "Pause" : "Play";
  });
  $("restart").addEventListener("click", () => { pos = 0; playing = true; $("play").textContent = "Pause"; });
  $("speed").addEventListener("change", (e) => { speed = Number((e.target as HTMLSelectElement).value); });
  $("scrub").addEventListener("input", (e) => { pos = Number((e.target as HTMLInputElement).value); playing = false; $("play").textContent = "Play"; });

  $("play").textContent = playing ? "Pause" : pos >= sessionLength(session) ? "Replay again" : "Play";
  setMode("replay");
  raf = requestAnimationFrame(tick);

  return () => {
    cancelAnimationFrame(raf);
    savedPos = pos;
    if (ws) { ws.onclose = null; ws.close(); }
  };
}
