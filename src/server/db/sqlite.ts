import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ArenaSession,
  ArenaTurn,
  BlacklistEntry,
  ExternalAppLink,
  IngestionJob,
  MalwareScanVerdict,
  ModelNote,
  ModelRecord,
} from "../../../contracts/index.js";
import { detectAlignmentProfile } from "../utils/model-metadata.js";

function hydrateModelRecord(raw: ModelRecord): ModelRecord {
  if (raw.alignmentProfile && typeof raw.alignmentLocked === "boolean") {
    return raw;
  }
  return {
    ...raw,
    alignmentProfile:
      raw.alignmentProfile ??
      detectAlignmentProfile({
        name: raw.name,
        filePath: raw.filePath,
        tags: raw.note?.tags,
      }),
    alignmentLocked: raw.alignmentLocked ?? false,
  };
}

function hydrateIngestionJob(raw: IngestionJob): IngestionJob {
  if (!raw.selectedCandidate) {
    return raw;
  }
  const cand = raw.selectedCandidate;
  if (typeof cand.blacklisted === "boolean" && Array.isArray(cand.blacklistEntryIds)) {
    return raw;
  }
  return {
    ...raw,
    selectedCandidate: {
      ...cand,
      blacklisted: cand.blacklisted ?? false,
      blacklistEntryIds: cand.blacklistEntryIds ?? [],
    },
  };
}

export class LocalSqliteStore {
  public readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
    const resolved = path.resolve(sqlitePath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        record_json TEXT NOT NULL,
        mtime_ns TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_notes (
        fingerprint TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        markdown TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scan_cache (
        cache_key TEXT PRIMARY KEY,
        verdict_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deprecation_dismissals (
        superseded_fingerprint TEXT NOT NULL,
        superseding_fingerprint TEXT NOT NULL,
        dismissed_at TEXT NOT NULL,
        PRIMARY KEY (superseded_fingerprint, superseding_fingerprint)
      );

      CREATE TABLE IF NOT EXISTS ingestion_jobs (
        id TEXT PRIMARY KEY,
        job_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS arena_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS arena_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES arena_sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS external_links (
        id TEXT PRIMARY KEY,
        link_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloud_spend (
        month_key TEXT PRIMARY KEY,
        spent_usd REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blacklist_entries (
        id TEXT PRIMARY KEY,
        canonical_key TEXT NOT NULL UNIQUE,
        entry_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  public upsertModel(record: ModelRecord, mtimeNs?: string | null): void {
    const stmt = this.db.prepare(`
      INSERT INTO models (id, fingerprint, record_json, mtime_ns, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        fingerprint = excluded.fingerprint,
        record_json = excluded.record_json,
        mtime_ns = COALESCE(excluded.mtime_ns, models.mtime_ns),
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id,
      record.fingerprint,
      JSON.stringify(record),
      mtimeNs ?? null,
      record.updatedAt,
    );
  }

  public getModelById(id: string): ModelRecord | null {
    const row = this.db
      .prepare("SELECT record_json FROM models WHERE id = ?")
      .get(id) as { record_json: string } | undefined;
    return row ? hydrateModelRecord(JSON.parse(row.record_json) as ModelRecord) : null;
  }

  public getModelByFingerprint(fingerprint: string): ModelRecord | null {
    const row = this.db
      .prepare("SELECT record_json FROM models WHERE fingerprint = ?")
      .get(fingerprint) as { record_json: string } | undefined;
    return row ? hydrateModelRecord(JSON.parse(row.record_json) as ModelRecord) : null;
  }

  public listModels(): ModelRecord[] {
    const rows = this.db
      .prepare("SELECT record_json FROM models")
      .all() as Array<{ record_json: string }>;
    return rows
      .map((r) => hydrateModelRecord(JSON.parse(r.record_json) as ModelRecord))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public deleteModelRecord(id: string): void {
    this.db.prepare("DELETE FROM models WHERE id = ?").run(id);
  }

  public saveNote(fingerprint: string, note: ModelNote): void {
    this.db
      .prepare(
        `
        INSERT INTO model_notes (fingerprint, model_id, markdown, tags_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(fingerprint) DO UPDATE SET
          model_id = excluded.model_id,
          markdown = excluded.markdown,
          tags_json = excluded.tags_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        fingerprint,
        note.modelId,
        note.markdown,
        JSON.stringify(note.tags),
        note.updatedAt,
      );
  }

  public getNoteByFingerprint(fingerprint: string, currentModelId?: string): ModelNote | null {
    const row = this.db
      .prepare(
        "SELECT model_id, markdown, tags_json, updated_at FROM model_notes WHERE fingerprint = ?",
      )
      .get(fingerprint) as
      | { model_id: string; markdown: string; tags_json: string; updated_at: string }
      | undefined;
    if (!row) return null;
    return {
      modelId: currentModelId ?? row.model_id,
      markdown: row.markdown,
      tags: JSON.parse(row.tags_json) as string[],
      updatedAt: row.updated_at,
    };
  }

  public getCachedScan(cacheKey: string): MalwareScanVerdict | null {
    const row = this.db
      .prepare("SELECT verdict_json FROM scan_cache WHERE cache_key = ?")
      .get(cacheKey) as { verdict_json: string } | undefined;
    return row ? (JSON.parse(row.verdict_json) as MalwareScanVerdict) : null;
  }

  public setCachedScan(cacheKey: string, verdict: MalwareScanVerdict): void {
    this.db
      .prepare(
        `
        INSERT INTO scan_cache (cache_key, verdict_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          verdict_json = excluded.verdict_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(cacheKey, JSON.stringify(verdict), new Date().toISOString());
  }

  public recordDeprecationDismissal(
    supersededFingerprint: string,
    supersedingFingerprint: string,
  ): void {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO deprecation_dismissals
        (superseded_fingerprint, superseding_fingerprint, dismissed_at)
        VALUES (?, ?, ?)
      `,
      )
      .run(
        supersededFingerprint,
        supersedingFingerprint,
        new Date().toISOString(),
      );
  }

  public isDeprecationDismissed(
    supersededFingerprint: string,
    supersedingFingerprint: string,
  ): boolean {
    const row = this.db
      .prepare(
        `
        SELECT 1 as ok FROM deprecation_dismissals
        WHERE superseded_fingerprint = ? AND superseding_fingerprint = ?
      `,
      )
      .get(supersededFingerprint, supersedingFingerprint) as { ok: number } | undefined;
    return Boolean(row);
  }

  public upsertIngestionJob(job: IngestionJob): void {
    this.db
      .prepare(
        `
        INSERT INTO ingestion_jobs (id, job_json, created_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          job_json = excluded.job_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(job.id, JSON.stringify(job), job.createdAt, job.updatedAt);
  }

  public getIngestionJob(id: string): IngestionJob | null {
    const row = this.db
      .prepare("SELECT job_json FROM ingestion_jobs WHERE id = ?")
      .get(id) as { job_json: string } | undefined;
    return row ? hydrateIngestionJob(JSON.parse(row.job_json) as IngestionJob) : null;
  }

  public listIngestionJobs(): IngestionJob[] {
    const rows = this.db
      .prepare("SELECT job_json FROM ingestion_jobs ORDER BY created_at DESC")
      .all() as Array<{ job_json: string }>;
    return rows.map((r) => hydrateIngestionJob(JSON.parse(r.job_json) as IngestionJob));
  }

  public upsertArenaSessionMeta(params: {
    readonly id: string;
    readonly title: string;
    readonly modelIds: readonly string[];
    readonly createdAt: string;
    readonly updatedAt: string;
  }): void {
    this.db
      .prepare(
        `
        INSERT INTO arena_sessions (id, title, model_ids_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          model_ids_json = excluded.model_ids_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        params.id,
        params.title,
        JSON.stringify(params.modelIds),
        params.createdAt,
        params.updatedAt,
      );
  }

  public upsertArenaTurn(turn: ArenaTurn): void {
    this.db
      .prepare(
        `
        INSERT INTO arena_turns (id, session_id, turn_json, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          turn_json = excluded.turn_json
      `,
      )
      .run(turn.id, turn.sessionId, JSON.stringify(turn), turn.createdAt);

    this.db
      .prepare("UPDATE arena_sessions SET updated_at = ? WHERE id = ?")
      .run(turn.completedAt ?? new Date().toISOString(), turn.sessionId);
  }

  public getArenaTurn(turnId: string): ArenaTurn | null {
    const row = this.db
      .prepare("SELECT turn_json FROM arena_turns WHERE id = ?")
      .get(turnId) as { turn_json: string } | undefined;
    return row ? (JSON.parse(row.turn_json) as ArenaTurn) : null;
  }

  public getArenaSession(sessionId: string): ArenaSession | null {
    const sRow = this.db
      .prepare(
        "SELECT id, title, model_ids_json, created_at, updated_at FROM arena_sessions WHERE id = ?",
      )
      .get(sessionId) as
      | {
          id: string;
          title: string;
          model_ids_json: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!sRow) return null;

    const tRows = this.db
      .prepare(
        "SELECT turn_json FROM arena_turns WHERE session_id = ? ORDER BY created_at ASC",
      )
      .all(sessionId) as Array<{ turn_json: string }>;

    return {
      id: sRow.id,
      title: sRow.title,
      modelIds: JSON.parse(sRow.model_ids_json) as string[],
      turns: tRows.map((t) => JSON.parse(t.turn_json) as ArenaTurn),
      createdAt: sRow.created_at,
      updatedAt: sRow.updated_at,
    };
  }

  public listArenaSessions(): ArenaSession[] {
    const sRows = this.db
      .prepare("SELECT id FROM arena_sessions ORDER BY updated_at DESC")
      .all() as Array<{ id: string }>;
    return sRows
      .map((r) => this.getArenaSession(r.id))
      .filter((s): s is ArenaSession => s !== null);
  }

  public deleteArenaSession(sessionId: string): void {
    this.db.prepare("DELETE FROM arena_sessions WHERE id = ?").run(sessionId);
  }

  public upsertExternalLink(link: ExternalAppLink): void {
    this.db
      .prepare(
        `
        INSERT INTO external_links (id, link_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          link_json = excluded.link_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(link.id, JSON.stringify(link), new Date().toISOString());
  }

  public getExternalLink(id: string): ExternalAppLink | null {
    const row = this.db
      .prepare("SELECT link_json FROM external_links WHERE id = ?")
      .get(id) as { link_json: string } | undefined;
    return row ? (JSON.parse(row.link_json) as ExternalAppLink) : null;
  }

  public listExternalLinks(): ExternalAppLink[] {
    const rows = this.db
      .prepare("SELECT link_json FROM external_links ORDER BY id ASC")
      .all() as Array<{ link_json: string }>;
    return rows.map((r) => JSON.parse(r.link_json) as ExternalAppLink);
  }

  public deleteExternalLink(id: string): void {
    this.db.prepare("DELETE FROM external_links WHERE id = ?").run(id);
  }

  public getMonthlyCloudSpendUsd(monthKey?: string): number {
    const key = monthKey ?? new Date().toISOString().slice(0, 7);
    const row = this.db
      .prepare("SELECT spent_usd FROM cloud_spend WHERE month_key = ?")
      .get(key) as { spent_usd: number } | undefined;
    return row ? row.spent_usd : 0;
  }

  public addMonthlyCloudSpendUsd(amountUsd: number, monthKey?: string): number {
    const key = monthKey ?? new Date().toISOString().slice(0, 7);
    const next = this.getMonthlyCloudSpendUsd(key) + Math.max(0, amountUsd);
    this.db
      .prepare(
        `
        INSERT INTO cloud_spend (month_key, spent_usd)
        VALUES (?, ?)
        ON CONFLICT(month_key) DO UPDATE SET spent_usd = excluded.spent_usd
      `,
      )
      .run(key, next);
    return next;
  }

  public upsertBlacklistEntry(canonicalKey: string, entry: BlacklistEntry): BlacklistEntry {
    const existing = this.getBlacklistEntryByCanonicalKey(canonicalKey);
    if (existing) {
      return existing;
    }
    this.db
      .prepare(
        `
        INSERT INTO blacklist_entries (id, canonical_key, entry_json, created_at)
        VALUES (?, ?, ?, ?)
      `,
      )
      .run(entry.id, canonicalKey, JSON.stringify(entry), entry.createdAt);
    return entry;
  }

  public getBlacklistEntryById(id: string): BlacklistEntry | null {
    const row = this.db
      .prepare("SELECT entry_json FROM blacklist_entries WHERE id = ?")
      .get(id) as { entry_json: string } | undefined;
    return row ? (JSON.parse(row.entry_json) as BlacklistEntry) : null;
  }

  public getBlacklistEntryByCanonicalKey(canonicalKey: string): BlacklistEntry | null {
    const row = this.db
      .prepare("SELECT entry_json FROM blacklist_entries WHERE canonical_key = ?")
      .get(canonicalKey) as { entry_json: string } | undefined;
    return row ? (JSON.parse(row.entry_json) as BlacklistEntry) : null;
  }

  public listBlacklistEntries(): BlacklistEntry[] {
    const rows = this.db
      .prepare("SELECT entry_json FROM blacklist_entries ORDER BY created_at DESC, id ASC")
      .all() as Array<{ entry_json: string }>;
    return rows.map((r) => JSON.parse(r.entry_json) as BlacklistEntry);
  }

  public deleteBlacklistEntries(ids: readonly string[]): string[] {
    const deleted: string[] = [];
    const stmt = this.db.prepare("DELETE FROM blacklist_entries WHERE id = ?");
    for (const id of ids) {
      const res = stmt.run(id);
      if (res.changes > 0) {
        deleted.push(id);
      }
    }
    return deleted;
  }

  public close(): void {
    this.db.close();
  }
}
