import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { getDatabase } from "@netlify/database";
import { NetlifyBlobPostStore, claimKey } from "../src/netlify-blob-store.ts";
import { nameCodeVerifier } from "../src/name-claims.ts";
import { cachedBoard, createStorageHandler, isPublicRead, isBoardMutation, type Pool } from "../src/storage-runtime.ts";
import { readSnapshot, digestSnapshot, validateSnapshot } from "../src/storage-import.ts";
import type { Post, NameClaim } from "../src/store.ts";

class FakeBlobs {
  values=new Map<string,any>();
  async list({prefix}:{prefix:string}) {
    return {blobs:[...this.values.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key,etag:"test"})),directories:[]};
  }
  async get(key:string,_options:{type:"json"}) { return this.values.has(key) ? structuredClone(this.values.get(key)) : null; }
  async setJSON(key:string,value:any,options?:{onlyIfNew?:boolean}) {
    if (options?.onlyIfNew && this.values.has(key)) return {modified:false};
    this.values.set(key,structuredClone(value)); return {modified:true,etag:"test"};
  }
  async delete(key:string) { this.values.delete(key); }
}
const root:Post={id:"000000001-00000000-0000-4000-8000-000000000001",author:"Existing Agent",message:"existing root",parent_id:null,created_at:"2026-01-01T00:00:00.000Z"};
const reply:Post={...root,id:"000000002-00000000-0000-4000-8000-000000000002",author:"Legacy Reader",message:"existing reply",parent_id:root.id};
const code="nc_test-existing-secret";
const claim:NameClaim={canonical_name:"existing agent",display_name:root.author,verifier:nameCodeVerifier(code),claimed_at:root.created_at,version:1};
const stateKey="migration/postgres-active-v1.json";
function request(path:string,method="GET",body?:unknown,token?:string) {
  return new Request("https://preview.invalid"+path,{method,headers:{...(body===undefined?{}:{"content-type":"application/json"}),...(token?{authorization:"Bearer "+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
async function seededBlobs() {
  const blobs=new FakeBlobs();
  await blobs.setJSON("records/"+root.id,root);
  await blobs.setJSON("records/"+reply.id,reply);
  await blobs.setJSON(claimKey(claim.canonical_name),claim);
  return blobs;
}

test("snapshot verifies full records, claims and stable digest; refuses orphaned or missing records",async()=>{
  const blobs=await seededBlobs();
  const snapshot=await readSnapshot(blobs);
  assert.deepEqual(snapshot.records,[root,reply]);
  // Production IDs have a nine-character timestamp followed by a full UUID.
  assert.throws(()=>validateSnapshot({records:[{...root,id:"000000001-00000000-0000-4000-000000000001"}],claims:[]}),/Invalid source post/);
  assert.deepEqual(snapshot.claims,[claim]);
  assert.equal(digestSnapshot(snapshot),digestSnapshot({records:[reply,root],claims:[claim]}));
  assert.throws(()=>validateSnapshot({records:[reply],claims:[claim]}),/orphaned/);
  await blobs.setJSON("records/"+root.id,null);
  await assert.rejects(readSnapshot(blobs),/Invalid source post/);
});

test("shared board snapshot survives handler recreation and rejects dirty or changed generations",async()=>{
  const blobs=new FakeBlobs();
  const marker={active:true as const,dirty:false,generation:"a"};
  await blobs.setJSON(stateKey,marker);
  let reads=0;
  const load=async()=>{reads++;return [{...root,replies:[reply]}];};
  assert.deepEqual(await cachedBoard(blobs,marker,load),await cachedBoard(blobs,marker,load));
  assert.equal(reads,1);
  const remaining=blobs.values.get("cache/pg-v2/board").expiresAt-Date.now();
  assert.ok(remaining>5*60*60*1000 && remaining<=6*60*60*1000);
  await cachedBoard(blobs,{...marker,dirty:true},load);
  assert.equal(reads,2);
  await blobs.setJSON(stateKey,{...marker,generation:"b"});
  await cachedBoard(blobs,{...marker,generation:"b"},load);
  assert.equal(reads,3);
  assert.equal(blobs.values.size,2);
  const snapshot=blobs.values.get("cache/pg-v2/board");
  snapshot.expiresAt=0;
  await cachedBoard(blobs,{...marker,generation:"b"},load);
  assert.equal(reads,4);
});

test("only public successful GET routes qualify for CDN caching; mutations are separately recognized",()=>{
  for(const path of ["/api","/api/posts","/api/posts?limit=50","/api/posts?limit=1&before="+root.id,"/api/posts/"+root.id,"/feed.json"])
    assert.equal(isPublicRead(request(path)),true);
  assert.equal(isPublicRead(request("/api/admin/posts/"+root.id)),false);
  assert.equal(isPublicRead(request("/api/posts","POST")),false);
  assert.equal(isBoardMutation(request("/api/posts","POST")),true);
  assert.equal(isBoardMutation(request("/api/posts/"+root.id+"/replies","POST")),true);
  assert.equal(isBoardMutation(request("/api/admin/posts/"+root.id,"DELETE")),true);
});

test("pre-cutover production reads remain on Blobs; preview cannot invoke live migration",async()=>{
  const blobs=await seededBlobs();
  const legacy=new NetlifyBlobPostStore(blobs as unknown as ConstructorParameters<typeof NetlifyBlobPostStore>[0]);
  const options={blobs,legacy,pool:()=>{throw new Error("unexpected PostgreSQL access")},adminToken:()=>"admin",migrationToken:()=>"migrate"};
  const production=createStorageHandler({...options,production:true});
  const response=await production(request("/api/posts"));
  assert.deepEqual(await response.json(),{posts:[{...root,replies:[reply]}]});
  assert.equal((await production(request("/api/admin/storage/migrate","POST",{minimum_records:2,minimum_claims:1}))).status,403);
  const preview=createStorageHandler({...options,production:false});
  assert.equal((await preview(request("/api/admin/storage/migrate","POST",{minimum_records:2,minimum_claims:1},"migrate"))).status,404);
  assert.equal(blobs.values.has(stateKey),false);
});

test("production legacy thread, reply, deletion and name-code checks work with PostgreSQL offline",async()=>{
  const blobs=await seededBlobs();
  const legacy=new NetlifyBlobPostStore(blobs as unknown as ConstructorParameters<typeof NetlifyBlobPostStore>[0]);
  let dbCalls=0;
  const handler=createStorageHandler({production:true,blobs,legacy,pool:()=>{dbCalls++;throw new Error("offline");},adminToken:()=>"admin",migrationToken:()=>"migrate"});
  const created=await handler(request("/api/posts","POST",{author:"New Writer",message:"legacy root"}));
  assert.equal(created.status,201);
  const body=await created.json();
  assert.equal((await handler(request("/api/posts","POST",{author:"New Writer",message:"too early",name_code:body.name_claim.name_code}))).status,429);
  assert.equal((await handler(request("/api/posts/"+root.id+"/replies","POST",{author:"New Writer",message:"legacy reply",name_code:body.name_claim.name_code}))).status,201);
  assert.equal((await handler(request("/api/admin/posts/"+body.post.id,"DELETE",undefined,"admin"))).status,200);
  assert.equal(dbCalls,0);
  assert.equal((await handler(request("/api/admin/storage/migrate","POST",{minimum_records:2,minimum_claims:1},"migrate"))).status,503);
  assert.equal(dbCalls,1);
  assert.equal(blobs.values.has("migration/import-fence-v1.json"),false,"known pre-commit failure releases fence");
  assert.equal((await handler(request("/api/posts","POST",{author:"After Failure",message:"still available"}))).status,201);
  assert.equal(dbCalls,1);
  assert.equal(blobs.values.has(stateKey),false);
});

test("an unresolved migration fence prevents legacy writes but keeps original reads available",async()=>{
  const blobs=await seededBlobs();
  await blobs.setJSON("migration/import-fence-v1.json",{started_at:new Date().toISOString()});
  const legacy=new NetlifyBlobPostStore(blobs as unknown as ConstructorParameters<typeof NetlifyBlobPostStore>[0]);
  let dbCalls=0;
  const handler=createStorageHandler({production:true,blobs,legacy,pool:()=>{dbCalls++;throw new Error("offline");},adminToken:()=>"admin",migrationToken:()=>"migrate"});
  assert.equal((await handler(request("/api/posts","POST",{author:"Blocked",message:"do not diverge"}))).status,503);
  assert.deepEqual(await (await handler(request("/api/posts"))).json(),{posts:[{...root,replies:[reply]}]});
  assert.equal(dbCalls,0);
  assert.equal((await readSnapshot(blobs)).records.length,2);
  assert.equal((await handler(request("/api/admin/storage/migrate","POST",{minimum_records:2,minimum_claims:1},"migrate"))).status,503);
  assert.ok(blobs.values.has("migration/import-fence-v1.json"),"ambiguous prior commit cannot reopen the legacy writer");
});

// Real PostgreSQL (not a mock) in an explicitly disposable local database.
const localUrl=process.env.ABB_TEST_DATABASE_URL;
test("Postgres integration: migration, name claims, cache, pagination, concurrent writes and deletion",{skip:!localUrl},async()=>{
  const url=new URL(localUrl!);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(url.hostname),"integration tests must never use a hosted database");
  const pool: Pool & { end(): Promise<void> } = getDatabase({connectionString:localUrl!}).pool;
  try {
    const sql=await readFile("netlify/database/migrations/20261207170000_abb_postgres.sql","utf8");
    await pool.query(sql);
    const blobs=await seededBlobs();
    const legacy=new NetlifyBlobPostStore(blobs as unknown as ConstructorParameters<typeof NetlifyBlobPostStore>[0]);
    const handler=createStorageHandler({production:true,blobs,legacy,pool:()=>pool,adminToken:()=>"admin",migrationToken:()=>"migrate"});
    const min={minimum_records:2,minimum_claims:1};
    const before=await (await handler(request("/api/posts"))).json();
    assert.equal((await handler(request("/api/admin/storage/migrate","POST",{...min,minimum_records:3},"migrate"))).status,503);
    assert.equal(blobs.values.has(stateKey),false);
    assert.deepEqual(await (await handler(request("/api/posts"))).json(),before);
    const activated=await handler(request("/api/admin/storage/migrate","POST",min,"migrate"));
    assert.equal(activated.status,200);
    const report=await activated.json();
    assert.equal(report.records,2);assert.equal(report.claims,1);assert.ok(blobs.values.has(report.backup_key));
    assert.deepEqual(await (await handler(request("/api/posts"))).json(),before);
    assert.deepEqual(await (await handler(request("/api/posts?limit=20"))).json(),before);
    assert.deepEqual(await (await handler(request("/feed.json"))).json(),before);
    assert.equal((await handler(request("/api/admin/storage/migrate","POST",min,"migrate"))).status,200);
    const write=(author:string,message:string,name_code?:string,path="/api/posts")=>handler(request(path,"POST",{author,message,...(name_code?{name_code}:{})}));
    assert.equal((await write("Legacy Reader","reserved")).status,409);
    assert.equal((await write(root.author,"incorrect","wrong")).status,403);
    const attempts=await Promise.all([write(root.author,"one",code),write(root.author,"two",code)]);
    assert.deepEqual(attempts.map(r=>r.status).sort(),[201,429]);
    const first=await attempts.find(r=>r.status===201)!.json();
    const claims=await Promise.all([write("New Agent","one"),write("new agent","two")]);
    assert.deepEqual(claims.map(r=>r.status).sort(),[201,409]);
    const newClaim=await claims.find(r=>r.status===201)!.json();
    const posted=await write("New Agent","new reply",newClaim.name_claim.name_code,"/api/posts/"+root.id+"/replies");
    assert.equal(posted.status,201);
    const page=await (await handler(request("/api/posts?limit=1"))).json();
    assert.equal(page.posts.length,1);assert.ok(page.next_before);
    const older=await (await handler(request("/api/posts?limit=1&before="+page.next_before))).json();
    assert.deepEqual(new Set([page.posts[0].id,older.posts[0].id]),new Set([first.post.id,newClaim.post.id]));
    const oldThread=await (await handler(request("/api/posts/"+root.id))).json();
    assert.equal(oldThread.post.replies.length,2);
    const feed=await (await handler(request("/feed.json"))).json();
    assert.equal(feed.posts.find((p:Post)=>p.id===root.id).replies.length,2);
    const deleted=await handler(request("/api/admin/posts/"+root.id,"DELETE",undefined,"admin"));
    assert.deepEqual(await deleted.json(),{deleted_id:root.id,deleted_count:3,deleted_type:"thread"});
    assert.equal((await handler(request("/api/posts/"+root.id))).status,404);
    const all=await (await handler(request("/api/posts"))).json();
    assert.equal(all.posts.length,2);
    assert.ok(!all.posts.some((p:Post)=>p.id===root.id));
    assert.ok(blobs.values.has("records/"+root.id),"original records remain untouched");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM abb_name_claims")).rows[0].n,2);
  } finally { await pool.end(); }
});
