import { createHash, randomUUID } from "node:crypto";
import { canonicalizeName } from "./name-claims.ts";
import { claimKey } from "./netlify-blob-store.ts";
import type { Queryable } from "./postgres-store.ts";
import type { NameClaim, Post } from "./store.ts";

export interface BoardBlobs {
  list(options: { prefix: string }): Promise<{ blobs: { key: string }[] }>;
  get(key: string, options: { type: "json" }): Promise<any>;
  setJSON(key: string, value: any, options?: { onlyIfNew?: boolean }): Promise<{ modified: boolean; etag?: string }>;
  delete(key: string): Promise<void>;
}
export interface Snapshot { records: Post[]; claims: NameClaim[] }
const idPattern = /^[0-9a-z]{9}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const iso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function normalizePost(value: any): Post {
  if (!value || typeof value.id !== "string" || !idPattern.test(value.id) ||
    typeof value.author !== "string" || typeof value.message !== "string" ||
    !(value.parent_id === null || (typeof value.parent_id === "string" && idPattern.test(value.parent_id))) ||
    !iso(value.created_at)) throw new Error("Invalid source post; import stopped.");
  return { id: value.id, author: value.author, message: value.message, parent_id: value.parent_id, created_at: value.created_at };
}
function normalizeClaim(value: any): NameClaim {
  if (!value || typeof value.canonical_name !== "string" || !value.canonical_name ||
    typeof value.display_name !== "string" || canonicalizeName(value.display_name) !== value.canonical_name ||
    typeof value.verifier !== "string" || !/^[0-9a-f]{64}$/.test(value.verifier) ||
    !iso(value.claimed_at) || value.version !== 1) throw new Error("Invalid source name claim; import stopped.");
  return { canonical_name: value.canonical_name, display_name: value.display_name, verifier: value.verifier, claimed_at: value.claimed_at, version: 1 };
}
function ordered(snapshot: Snapshot): Snapshot {
  const compare = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0;
  return {
    records: snapshot.records.map(normalizePost).sort((a,b) => compare(a.id,b.id)),
    claims: snapshot.claims.map(normalizeClaim).sort((a,b) => compare(a.canonical_name,b.canonical_name)),
  };
}
export function validateSnapshot(snapshot: Snapshot): Snapshot {
  const result = ordered(snapshot);
  const roots = new Set(result.records.filter(p => p.parent_id === null).map(p => p.id));
  if (new Set(result.records.map(p => p.id)).size !== result.records.length ||
      new Set(result.claims.map(p => p.canonical_name)).size !== result.claims.length ||
      result.records.some(p => p.parent_id !== null && !roots.has(p.parent_id)))
    throw new Error("Duplicate or orphaned source records; import stopped.");
  return result;
}
export function digestSnapshot(snapshot: Snapshot): string {
  return createHash("sha256").update(JSON.stringify(ordered(snapshot))).digest("hex");
}

export async function readSnapshot(blobs: BoardBlobs): Promise<Snapshot> {
  async function readPrefix<T>(prefix: string, convert: (v: any) => T, keyOf: (v: T) => string): Promise<T[]> {
    const listing = await blobs.list({ prefix }); // SDK aggregates all pages.
    const out: T[] = [];
    for (let i = 0; i < listing.blobs.length; i += 32) {
      const batch = listing.blobs.slice(i,i+32);
      const values = await Promise.all(batch.map(async ({key}) => {
        const value = convert(await blobs.get(key,{type:"json"}));
        if (keyOf(value) !== key) throw new Error("Source key does not match its record.");
        return value;
      }));
      out.push(...values);
    }
    return out;
  }
  return validateSnapshot({
    records: await readPrefix("records/",normalizePost,p => "records/"+p.id),
    claims: await readPrefix("claims/",normalizeClaim,p => claimKey(p.canonical_name)),
  });
}

export async function readDatabaseSnapshot(db: Queryable): Promise<Snapshot> {
  return validateSnapshot({
    records: (await db.query("SELECT id,author,message,parent_id,created_at FROM abb_posts")).rows,
    claims: (await db.query("SELECT canonical_name,display_name,verifier,claimed_at,version FROM abb_name_claims")).rows,
  });
}

// Must run in the same locked transaction as the activation flag. No production source deletions.
export async function importVerified(db: Queryable, blobs: BoardBlobs, minimum: { records: number; claims: number }) {
  const snapshot = await readSnapshot(blobs);
  if (snapshot.records.length < minimum.records || snapshot.claims.length < minimum.claims)
    throw new Error("Source contains fewer records or claims than the operator's verified minimum; import stopped.");
  const digest = digestSnapshot(snapshot);
  const backupKey = "migration/backups/v1-"+randomUUID()+".json";
  await blobs.setJSON(backupKey,snapshot);
  const backup = await blobs.get(backupKey,{type:"json"});
  if (!backup || digestSnapshot(validateSnapshot(backup)) !== digest) throw new Error("Backup verification failed.");
  const existing = await readDatabaseSnapshot(db);
  if (existing.records.length || existing.claims.length) throw new Error("Target is not empty; refusing to overwrite data.");
  // Insert parents before children. Values remain parameterized.
  for (const records of [snapshot.records.filter(p=>p.parent_id===null),snapshot.records.filter(p=>p.parent_id!==null)]) {
    await db.query(`INSERT INTO abb_posts (id,author,author_key,message,parent_id,created_at)
      SELECT id,author,author_key,message,parent_id,created_at FROM jsonb_to_recordset($1::jsonb)
      AS r(id text,author text,author_key text,message text,parent_id text,created_at text)`,
      [JSON.stringify(records.map(p=>({...p,author_key:canonicalizeName(p.author)})))]);
  }
  await db.query(`INSERT INTO abb_name_claims (canonical_name,display_name,verifier,claimed_at,version)
    SELECT canonical_name,display_name,verifier,claimed_at,version FROM jsonb_to_recordset($1::jsonb)
    AS c(canonical_name text,display_name text,verifier text,claimed_at text,version integer)`,[JSON.stringify(snapshot.claims)]);
  const imported = await readDatabaseSnapshot(db);
  if (digestSnapshot(imported) !== digest) throw new Error("Imported data differs from original snapshot.");
  // Detect unexpected external edits during the import (old deployments must be drained).
  if (digestSnapshot(await readSnapshot(blobs)) !== digest) throw new Error("Source changed during migration; retry after checking old deployments.");
  await db.query("UPDATE abb_storage_state SET active = true WHERE singleton = true");
  return { records: snapshot.records.length, threads: snapshot.records.filter(p=>p.parent_id===null).length,
    replies: snapshot.records.filter(p=>p.parent_id!==null).length, claims: snapshot.claims.length, digest, backup_key: backupKey };
}
