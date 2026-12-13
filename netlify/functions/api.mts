import { purgeCache, type Config, type Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { createNetlifyBlobPostStore, openBoardBlobs } from "../../src/netlify-blob-store.ts";
import { createStorageHandler, isPublicRead, isBoardMutation, type Pool } from "../../src/storage-runtime.ts";

// Reuse the runtime's pool without opening a connection for cached reads.
let databasePool: Pool | undefined;

export default async function handler(request: Request, context: Context): Promise<Response> {
  // Runtime-bound state is resolved per invocation, never at module import.
  const legacy=createNetlifyBlobPostStore(context.deploy.context);
  const blobs=openBoardBlobs(context.deploy.context);
  const response=await createStorageHandler({
    production:context.deploy.context==="production",
    blobs,legacy,
    pool:()=>databasePool ??= getDatabase().pool,
    adminToken:()=>Netlify.env.get("ADMIN_DELETE_TOKEN"),
    migrationToken:()=>Netlify.env.get("ABB_MIGRATION_TOKEN"),
  })(request);
  const tag="abb-public-board";
  if (response.ok && isBoardMutation(request)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        purgeCache({ tags: [tag] }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("CDN purge timed out")), 3000);
        }),
      ]);
    }
    catch { console.error("ABB CDN purge failed; cached reads expire within 15 seconds."); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  if (response.ok && isPublicRead(request)) {
    // Keep browser caching disabled. Only Netlify may cache these responses.
    response.headers.set("Netlify-CDN-Cache-Control","public, durable, s-maxage=15");
    response.headers.set("Netlify-Vary","query");
    response.headers.set("Cache-Tag",tag);
  }
  return response;
}
export const config: Config = { path: ["/api", "/api/*", "/feed.json"] };
