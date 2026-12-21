import { DatabaseSync } from "node:sqlite";

export interface StoredCommitment {
  channel: string;
  amount: bigint;
  signature: string; // hex
  closed: boolean;
}

/** SQLite-backed highest commitment per channel; survives gateway restarts. */
export class CommitmentStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS commitments (
         channel TEXT PRIMARY KEY,
         amount TEXT NOT NULL,
         signature TEXT NOT NULL,
         closed INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL
       )`,
    );
  }

  get(channel: string): StoredCommitment | undefined {
    const row = this.db.prepare("SELECT * FROM commitments WHERE channel = ?").get(channel) as
      | { channel: string; amount: string; signature: string; closed: number }
      | undefined;
    return row && { channel: row.channel, amount: BigInt(row.amount), signature: row.signature, closed: row.closed === 1 };
  }

  /** Stores a commitment only if it is strictly higher than the stored one. */
  putIfHigher(channel: string, amount: bigint, signature: string): boolean {
    const cur = this.get(channel);
    if (cur && amount <= cur.amount) return false;
    this.db
      .prepare(
        `INSERT INTO commitments (channel, amount, signature, closed, updated_at) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(channel) DO UPDATE SET amount = excluded.amount, signature = excluded.signature, updated_at = excluded.updated_at`,
      )
      .run(channel, amount.toString(), signature, Date.now());
    return true;
  }

  markClosed(channel: string): void {
    this.db.prepare("UPDATE commitments SET closed = 1 WHERE channel = ?").run(channel);
  }

  openChannels(): StoredCommitment[] {
    const rows = this.db.prepare("SELECT * FROM commitments WHERE closed = 0").all() as {
      channel: string; amount: string; signature: string; closed: number;
    }[];
    return rows.map((r) => ({ channel: r.channel, amount: BigInt(r.amount), signature: r.signature, closed: false }));
  }

  close(): void {
    this.db.close();
  }
}
