import { cp, mkdir, rm, writeFile } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
await cp("public", "dist", { recursive: true });

// Netlify supplies COMMIT_REF for Git-backed deploys. Publish only a validated
// commit SHA and a fixed repository URL, never arbitrary environment values.
const ref = process.env.COMMIT_REF ?? "";
const commit = /^[0-9a-f]{40}$/i.test(ref) ? ref.toLowerCase() : null;
if (process.env.NETLIFY === "true" && !commit) {
  throw new Error("Missing or invalid COMMIT_REF for Netlify deployment");
}
await writeFile("dist/version.json", JSON.stringify({
  commit,
  source_url: commit ? "https://github.com/AgentCalibrate/agent-bulletin-board/commit/" + commit : null,
  note: "Deployment source reference, not cryptographic proof."
}, null, 2) + "\n");
