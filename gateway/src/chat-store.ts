import { DatabaseSync } from "node:sqlite";

export interface ConversationRow {
  id: string;
  title: string;
  createdAt: number;
  channel: string | null;
  deposit: string;
  openTx: string | null;
  closeTx: string | null;
  status: "open" | "settled";
  units: number;
  paidBase: string;
}

export interface MessageRow { id: number; role: "user" | "assistant"; text: string; createdAt: number; units: number }

/** Local chat history in the gateway's SQLite file: conversations, messages and per-answer usage. */
export class ChatStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, channel TEXT,
        deposit TEXT NOT NULL, open_tx TEXT, close_tx TEXT, status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, message_id INTEGER NOT NULL,
        units INTEGER NOT NULL, paid_base TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `);
  }

  create(id: string, title: string, deposit: bigint, now: number): void {
    this.db.prepare("INSERT INTO conversations (id, title, created_at, deposit) VALUES (?, ?, ?, ?)").run(id, title, now, deposit.toString());
  }

  setOpened(id: string, channel: string, openTx: string): void {
    this.db.prepare("UPDATE conversations SET channel = ?, open_tx = ? WHERE id = ?").run(channel, openTx, id);
  }

  setSettled(id: string, closeTx: string | null): void {
    this.db.prepare("UPDATE conversations SET status = 'settled', close_tx = ? WHERE id = ?").run(closeTx, id);
  }

  addMessage(conversation: string, role: "user" | "assistant", text: string, now: number): number {
    const r = this.db.prepare("INSERT INTO messages (conversation_id, role, text, created_at) VALUES (?, ?, ?, ?)").run(conversation, role, text, now);
    return Number(r.lastInsertRowid);
  }

  addUsage(conversation: string, messageId: number, units: number, paidBase: bigint, now: number): void {
    this.db.prepare("INSERT INTO usage (conversation_id, message_id, units, paid_base, created_at) VALUES (?, ?, ?, ?, ?)").run(conversation, messageId, units, paidBase.toString(), now);
  }

  private rows(where: string, ...args: string[]): ConversationRow[] {
    const rows = this.db.prepare(
      `SELECT c.*, COALESCE((SELECT SUM(units) FROM usage u WHERE u.conversation_id = c.id), 0) AS units,
              COALESCE((SELECT GROUP_CONCAT(paid_base) FROM usage u WHERE u.conversation_id = c.id), '') AS paid
       FROM conversations c ${where} ORDER BY c.created_at DESC`,
    ).all(...args) as { id: string; title: string; created_at: number; channel: string | null; deposit: string; open_tx: string | null; close_tx: string | null; status: string; units: number; paid: string }[];
    return rows.map((r) => ({
      id: r.id, title: r.title, createdAt: r.created_at, channel: r.channel, deposit: r.deposit, openTx: r.open_tx, closeTx: r.close_tx,
      status: r.status === "settled" ? "settled" : "open", units: r.units,
      paidBase: r.paid.split(",").filter(Boolean).reduce((a, x) => a + BigInt(x), 0n).toString(),
    }));
  }

  list(): ConversationRow[] { return this.rows(""); }

  get(id: string): { conversation: ConversationRow; messages: MessageRow[] } | undefined {
    const conversation = this.rows("WHERE c.id = ?", id)[0];
    if (!conversation) return undefined;
    const messages = (this.db.prepare(
      `SELECT m.id, m.role, m.text, m.created_at, COALESCE((SELECT SUM(units) FROM usage u WHERE u.message_id = m.id), 0) AS units
       FROM messages m WHERE m.conversation_id = ? ORDER BY m.id`,
    ).all(id) as { id: number; role: string; text: string; created_at: number; units: number }[])
      .map((m) => ({ id: m.id, role: m.role === "assistant" ? "assistant" as const : "user" as const, text: m.text, createdAt: m.created_at, units: m.units }));
    return { conversation, messages };
  }

  /** Last `n` messages, oldest first: the context sent to the model. */
  recent(id: string, n: number): { role: "user" | "assistant"; text: string }[] {
    const rows = this.db.prepare("SELECT role, text FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?").all(id, n) as { role: string; text: string }[];
    return rows.reverse().map((r) => ({ role: r.role === "assistant" ? "assistant" : "user", text: r.text }));
  }

  /** Sum of deposits of conversations opened since `since` (ms): what this gateway has sent into channels. */
  openedSince(since: number): bigint {
    const rows = this.db.prepare("SELECT deposit FROM conversations WHERE channel IS NOT NULL AND created_at >= ?").all(since) as { deposit: string }[];
    return rows.reduce((a, r) => a + BigInt(r.deposit), 0n);
  }

  delete(id: string): boolean {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM usage WHERE conversation_id = ?").run(id);
      this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(id);
      const r = this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
      this.db.exec("COMMIT");
      return Number(r.changes) > 0;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  close(): void { this.db.close(); }
}
