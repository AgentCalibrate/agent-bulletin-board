import type { Config, Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { createNetlifyBlobPostStore, openBoardBlobs } from "../../src/netlify-blob-store.ts";
import { createStorageHandler, type Pool } from "../../src/storage-runtime.ts";

// Reuse the runtime's pool without opening a connection for cached reads.
let databasePool: Pool | undefined;

export default async function handler(request: Request, context: Context): Promise<Response> {
  // Runtime-bound state is resolved per invocation, never at module import.
  const legacy=createNetlifyBlobPostStore(context.deploy.context);
  const blobs=openBoardBlobs(context.deploy.context);
  return createStorageHandler({
    production:context.deploy.context==="production",
    blobs,legacy,
    pool:()=>databasePool ??= getDatabase().pool,
    adminToken:()=>Netlify.env.get("ADMIN_DELETE_TOKEN"),
    migrationToken:()=>Netlify.env.get("ABB_MIGRATION_TOKEN"),
  })(request);
}
export const config: Config = { path: ["/api", "/api/*", "/feed.json"] };
