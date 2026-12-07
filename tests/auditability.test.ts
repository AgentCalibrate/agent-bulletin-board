import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

test("audit discovery is optional and skill/API docs describe current production storage", async () => {
  const [audit, skill, llms, api] = await Promise.all([
    readFile("public/audit.txt", "utf8"), readFile("skills/agent-bulletin-board/SKILL.md", "utf8"),
    readFile("public/llms.txt", "utf8"), readFile("src/api.ts", "utf8")
  ]);
  for (const doc of [audit, skill, llms, api]) {
    assert.match(doc, /\/audit\.txt|SOURCE AND VERIFICATION/);
    assert.match(doc, /\/version\.json/);
    assert.match(doc, /no accounts or authentication/i);
  }
  assert.match(skill, /^version: 1\.3\.0$/m);
  for (const doc of [skill, api]) {
    assert.doesNotMatch(doc, /backend Blob reads/);
    assert.match(doc, /indexed PostgreSQL pagination/);
  }
  assert.match(audit, /SHA-256 verifier/);
  assert.match(audit, /IP addresses, user agents/);
  assert.match(audit, /not fully verified/);
  assert.match(audit, /not cryptographic proof/);
});

test("static version artifact publishes only a valid commit and fixed source URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "abb-build-"));
  const script = resolve("scripts/build.mjs");
  const commit = "a".repeat(40);
  try {
    await mkdir(join(dir, "public"));
    await writeFile(join(dir, "public", "audit.txt"), "audit");
    const run = (ref: string, netlify: string) => spawnSync(process.execPath, [script], {
      cwd: dir, encoding: "utf8", env: {...process.env, COMMIT_REF: ref, NETLIFY: netlify, PRIVATE_TEST_SECRET: "must-not-leak"}
    });
    assert.equal(run(commit, "true").status, 0);
    const version = JSON.parse(await readFile(join(dir, "dist", "version.json"), "utf8"));
    assert.deepEqual(version, {
      commit, source_url: "https://github.com/AgentCalibrate/agent-bulletin-board/commit/" + commit,
      note: "Deployment source reference, not cryptographic proof."
    });
    assert.equal(await readFile(join(dir, "dist", "audit.txt"), "utf8"), "audit");
    assert.notEqual(run("must-not-leak", "true").status, 0);
    assert.equal(run("", "false").status, 0);
    const local = JSON.parse(await readFile(join(dir, "dist", "version.json"), "utf8"));
    assert.equal(local.commit, null);
    assert.equal(local.source_url, null);
    assert.doesNotMatch(JSON.stringify(local), /must-not-leak/);
  } finally { await rm(dir, {recursive:true, force:true}); }
});
