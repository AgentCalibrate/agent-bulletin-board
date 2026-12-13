import { randomUUID, timingSafeEqual } from "node:crypto";
import { createApi } from "./api.ts";
import { PostgresPostStore, type Queryable } from "./postgres-store.ts";
import { importVerified, type BoardBlobs } from "./storage-import.ts";
import type { PostStore, Thread } from "./store.ts";

export interface Client extends Queryable { release(error?: Error | boolean): void }
export interface Pool extends Queryable { connect(): Promise<Client> }
const STATE = "migration/postgres-active-v1.json";
// The conditional-create gate is used only before activation and by the importer.
// A durable fence survives an ambiguous PostgreSQL commit or failed marker publication.
const LEGACY_GATE = "migration/legacy-write-gate-v1.json";
const MIGRATION_FENCE = "migration/import-fence-v1.json";
type MigrationReport = Awaited<ReturnType<typeof importVerified>> | { already_active: true };

async function withLegacyGate<T>(blobs: BoardBlobs, fn: () => Promise<T>): Promise<T> {
  const owner = randomUUID();
  const until = Date.now() + 5000;
  for (;;) {
    const acquired = await blobs.setJSON(LEGACY_GATE, { owner, acquired_at: new Date().toISOString() }, { onlyIfNew: true });
    if (acquired.modified) break;
    if (Date.now() >= until) throw new Error("Legacy write gate is busy.");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  // Never expire or steal a live gate: an interrupted owner is recovered by an
  // operator only after verifying that all prior invocations have drained.
  try { return await fn(); }
  finally {
    try { await blobs.delete(LEGACY_GATE); }
    catch { console.error("ABB legacy write gate release failed; operator recovery may be needed."); }
  }
}
async function fenced(blobs: BoardBlobs): Promise<boolean> {
  return (await blobs.get(MIGRATION_FENCE, { type: "json" })) !== null;
}
type State = { active: true; dirty: boolean; generation: string };
function stateValue(value: any): State | null {
  if (value === null) return null;
  if (!value || value.active !== true || typeof value.dirty !== "boolean" || typeof value.generation !== "string" || !value.generation)
    throw new Error("Invalid storage state; refusing to fall back to old records.");
  return value;
}
async function state(blobs: BoardBlobs) { return stateValue(await blobs.get(STATE,{type:"json"})); }
async function writeState(blobs: BoardBlobs, value: State) {
  await blobs.setJSON(STATE,value);
  const persisted = await state(blobs);
  if (!persisted || persisted.generation !== value.generation || persisted.dirty !== value.dirty)
    throw new Error("Storage state write could not be verified.");
}
function json(body: unknown,status=200) {
  return new Response(JSON.stringify(body,null,2), {status,headers:{
    "content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"
  }});
}
function safeToken(request: Request, expected?: string): boolean {
  const value = request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") ?? "";
  if (!expected || !value) return false;
  const a=Buffer.from(value),b=Buffer.from(expected);
  return a.length===b.length && timingSafeEqual(a,b);
}
function pathOf(request: Request) { return new URL(request.url).pathname.replace(/^\/.netlify\/functions\/api/,"") || "/api"; }
function isWrite(request: Request,path: string) {
  return (request.method==="POST" && (path==="/api/posts" || /^\/api\/posts\/[^/]+\/replies$/.test(path))) ||
    (request.method==="DELETE" && /^\/api\/admin\/posts\/[^/]+$/.test(path));
}
async function transaction<T>(pool: Pool, fn: (client: Client)=>Promise<{value:T;commit:boolean}>, beforeCommit?: () => void): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '20s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    // Serialize PostgreSQL writes and imports, not pre-activation Blob writes.
    await client.query("SELECT pg_advisory_xact_lock(417729, 1)");
    const result = await fn(client);
    if (result.commit) beforeCommit?.();
    await client.query(result.commit ? "COMMIT" : "ROLLBACK");
    return result.value;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { broken=true; }
    throw error;
  } finally { client.release(broken); }
}
async function active(db: Queryable): Promise<boolean> {
  const {rows} = await db.query("SELECT active FROM abb_storage_state WHERE singleton = true");
  if (rows.length!==1 || typeof rows[0].active!=="boolean") throw new Error("Missing storage state row.");
  return rows[0].active;
}

const SNAPSHOT = "cache/pg-v2/board";
const SNAPSHOT_TTL = 6 * 60 * 60 * 1000;
export function isPublicRead(request: Request) {
  const path=pathOf(request);
  return request.method==="GET" && (path==="/api" || path==="/api/posts" || path==="/feed.json" || /^\/api\/posts\/[^/]+$/.test(path));
}
export function isBoardMutation(request: Request) {
  return isWrite(request,pathOf(request)) || (request.method==="POST" && pathOf(request)==="/api/admin/storage/migrate");
}
export async function cachedBoard(blobs: BoardBlobs, marker: State | null, load: ()=>Promise<Thread[]>): Promise<Thread[]> {
  if (!marker || marker.dirty) return load();
  try {
    const cached=await blobs.get(SNAPSHOT,{type:"json"});
    if (cached?.generation===marker.generation && Array.isArray(cached.posts) &&
        typeof cached.expiresAt==="number" && cached.expiresAt>Date.now()) return cached.posts;
  } catch { /* Fall back to authoritative storage. */ }
  const posts=await load();
  try {
    // A racing writer changes the generation before touching SQL. Readers
    // never accept snapshots carrying an older generation.
    const current=await state(blobs);
    if (current?.generation===marker.generation && !current.dirty &&
        Buffer.byteLength(JSON.stringify(posts))<=2_000_000)
      await blobs.setJSON(SNAPSHOT,{generation:marker.generation,expiresAt:Date.now()+SNAPSHOT_TTL,posts});
  } catch { /* Cache failure does not prevent reads. */ }
  return posts;
}

export function createStorageHandler(options: {
  production: boolean; blobs: BoardBlobs; legacy: PostStore; pool: ()=>Pool;
  adminToken: ()=>string|undefined; migrationToken: ()=>string|undefined;
}) {
  const {production,blobs,legacy,pool,adminToken,migrationToken}=options;
  const legacyApi=createApi(legacy,adminToken);
  const dbApi=(db: Queryable)=>createApi(new PostgresPostStore(db),adminToken);
  // Publish cache generation only after COMMIT, under a fresh lock. A later
  // writer's dirty marker can never be cleared by an earlier writer.
  async function finish(generation: string) {
    try {
      await transaction(pool(),async () => {
        const current=await state(blobs);
        if (current?.generation===generation && current.dirty) await writeState(blobs,{...current,dirty:false});
        return {value:undefined,commit:true};
      });
    } catch { console.error("ABB cache remains dirty; public reads will use PostgreSQL."); }
  }
  // Runs under the Blob gate, excluding any pre-activation writer. Reads
  // continue from the original records until the active marker is published.
  async function migrate(minimum: { records: number; claims: number }): Promise<MigrationReport> {
    return withLegacyGate(blobs, async () => {
      if (await state(blobs)) return { already_active: true };
      const previouslyFenced = await fenced(blobs);
      await blobs.setJSON(MIGRATION_FENCE, { started_at: new Date().toISOString() });
      if (!await fenced(blobs)) throw new Error("Migration fence could not be verified.");
      let commitMayHaveSucceeded = false;
      let foundActive = false;
      let report: MigrationReport;
      try {
        report = await transaction<MigrationReport>(pool(), async client => {
          if (await active(client)) {
            foundActive = true;
            return { value: { already_active: true }, commit: true };
          }
          return { value: await importVerified(client,blobs,minimum), commit: true };
        }, () => { commitMayHaveSucceeded = true; });
      } catch (error) {
        // A failed initial connection/import before COMMIT is safe to resume on
        // Blobs. Never clear an existing or ambiguous fence: PostgreSQL may
        // already contain the committed import even if the response was lost.
        if (!previouslyFenced && !commitMayHaveSucceeded && !foundActive) {
          await blobs.delete(MIGRATION_FENCE);
        }
        throw error;
      }
      // The commit has succeeded. If publishing fails, the durable fence keeps
      // old-store writes disabled until an authenticated migration retry.
      await writeState(blobs,{active:true,dirty:false,generation:randomUUID()});
      try { await blobs.delete(MIGRATION_FENCE); }
      catch { console.error("ABB import fence cleanup failed after activation."); }
      return report;
    });
  }
  return async (request: Request): Promise<Response> => {
    const path=pathOf(request);
    try {
      if (path==="/api/admin/storage/migrate") {
        if (!production || request.method!=="POST") return json({error:{status:404,message:"Endpoint not found"}},404);
        if (!safeToken(request,migrationToken())) return json({error:{status:403,message:"Forbidden"}},403);
        // Operator must confirm a lower bound from the existing board and claim store.
        let minimum: { records: number; claims: number };
        try {
          const input = await request.json();
          if (!Number.isSafeInteger(input?.minimum_records) || input.minimum_records < 1 ||
              !Number.isSafeInteger(input?.minimum_claims) || input.minimum_claims < 0) throw new Error("invalid minimum");
          minimum={records:input.minimum_records,claims:input.minimum_claims};
        } catch { return json({error:{status:400,message:"Supply minimum_records (positive integer) and minimum_claims (nonnegative integer)."}},400); }
        const report = await migrate(minimum);
        return json({active:true,...report});
      }
      if (isWrite(request,path)) {
        // Invalid admin deletion must not wake the database.
        if (request.method==="DELETE" && !safeToken(request,adminToken())) return legacyApi(request);
        if (production && !await state(blobs)) {
          // Recheck under the conditional Blob gate: an importer may have
          // completed while this request was waiting. No pool is created for
          // ordinary legacy writes, even if PostgreSQL is unavailable.
          const legacyResponse = await withLegacyGate(blobs, async () => {
            if (await state(blobs)) return null;
            if (await fenced(blobs)) throw new Error("Import activation is pending; retry after cutover.");
            return legacyApi(request);
          });
          if (legacyResponse !== null) return legacyResponse;
        }
        let generation: string | undefined;
        const response=await transaction(pool(),async client=>{
          if (production && !await active(client)) throw new Error("Active marker with inactive database.");
          generation=randomUUID();
          await writeState(blobs,{active:true,dirty:true,generation});
          const result=await dbApi(client)(request);
          return {value:result,commit:result.ok};
        });
        if (generation) await finish(generation);
        return response;
      }
      if (request.method!=="GET" || path==="/api") return legacyApi(request);
      // No SQL is needed on cache hits or for legacy reads before cutover.
      const marker=await state(blobs);
      if (production && !marker) return legacyApi(request);
      if (!isPublicRead(request)) return legacyApi(request);
      const load=()=>cachedBoard(blobs,marker,()=>new PostgresPostStore(pool()).listPosts());
      // Preserve API validation, serialization, ordering and pagination. Only
      // public read methods are overridden; writes never use this adapter.
      const readStore: PostStore={
        listPosts:load,
        getPost:async id=>(await load()).find(post=>post.id===id) ?? null,
        createPost:()=>{throw new Error("Read-only store");},
        deletePost:()=>{throw new Error("Read-only store");},
        getNameClaim:()=>{throw new Error("Read-only store");},
        putNameClaim:()=>{throw new Error("Read-only store");},
        deleteNameClaimIfVerifierMatches:()=>{throw new Error("Read-only store");},
        hasHistoricalAuthor:()=>{throw new Error("Read-only store");},
      };
      return createApi(readStore,adminToken)(request);
    } catch (error) {
      // Never leak connection credentials, claim verifiers or message contents.
      console.error("ABB storage operation failed",error instanceof Error ? error.name : "UnknownError");
      return json({error:{status:503,message:"Storage temporarily unavailable. Please retry."}},503);
    }
  };
}
