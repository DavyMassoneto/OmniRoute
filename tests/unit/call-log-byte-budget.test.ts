import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

useDecollidedMigrationsDir();
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-call-log-budget-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
const ORIGINAL_MAX_TOTAL = process.env.CALL_LOG_MAX_TOTAL_MB;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const { cleanupCallLogArtifactsOverByteBudget, rotateCallLogs } =
  await import("../../src/lib/usage/callLogs.ts");
const { getCallLogsDir } = await import("../../src/lib/usage/callLogArtifacts.ts");
const { getCallLogMaxTotalBytes } = await import("../../src/lib/logEnv.ts");
const LOGS_DIR = getCallLogsDir() as string;

function seed(count: number, size: number, { writeFiles = true } = {}) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const db = core.getDbInstance();
  const base = Date.now() - 60_000;
  const insert = db.prepare(
    `INSERT INTO call_logs (id, timestamp, method, path, status, model, provider, account,
       detail_state, artifact_relpath, artifact_size_bytes, artifact_sha256, has_request_body)
     VALUES (?, ?, 'POST', '/v1/chat/completions', 200, 'm', 'p', 'a', 'ready', ?, ?, 'sha', 1)`
  );
  const rels: string[] = [];
  for (let i = 0; i < count; i++) {
    const rel = `day/${String(i).padStart(4, "0")}_200.json`;
    rels.push(rel);
    if (writeFiles) {
      fs.mkdirSync(path.join(LOGS_DIR, "day"), { recursive: true });
      fs.writeFileSync(path.join(LOGS_DIR, rel), "x".repeat(size));
    }
    insert.run(`id-${String(i).padStart(4, "0")}`, new Date(base + i * 1000).toISOString(), rel, size);
  }
  return rels;
}

function row(id: string) {
  return core
    .getDbInstance()
    .prepare(
      "SELECT detail_state, artifact_relpath, artifact_size_bytes, artifact_sha256 FROM call_logs WHERE id = ?"
    )
    .get(id) as Record<string, unknown>;
}

function referencedCount() {
  return (
    core
      .getDbInstance()
      .prepare("SELECT COUNT(*) AS n FROM call_logs WHERE artifact_relpath IS NOT NULL")
      .get() as { n: number }
  ).n;
}

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(LOGS_DIR, { recursive: true, force: true });
  core.getDbInstance().prepare("DELETE FROM call_logs").run();
  delete process.env.CALL_LOG_MAX_TOTAL_MB;
});

test.afterEach(() => core.resetDbInstance());

test.after(() => {
  core.resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  if (ORIGINAL_MAX_TOTAL === undefined) delete process.env.CALL_LOG_MAX_TOTAL_MB;
  else process.env.CALL_LOG_MAX_TOTAL_MB = ORIGINAL_MAX_TOTAL;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("prunes oldest artifacts until under budget, keeping the newest", () => {
  const rels = seed(10, 100);
  const deleted = cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 450);
  assert.equal(deleted, 6);
  assert.equal(referencedCount(), 4);
  for (let i = 0; i < 6; i++) assert.equal(fs.existsSync(path.join(LOGS_DIR, rels[i])), false);
  for (let i = 6; i < 10; i++) assert.equal(fs.existsSync(path.join(LOGS_DIR, rels[i])), true);
  assert.notEqual(row("id-0009").artifact_relpath, null);
});

test("pruned rows become missing with artifact columns cleared", () => {
  seed(5, 100);
  cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 200);
  const pruned = row("id-0000");
  assert.equal(pruned.detail_state, "missing");
  assert.equal(pruned.artifact_relpath, null);
  assert.equal(pruned.artifact_size_bytes, null);
  assert.equal(pruned.artifact_sha256, null);
  assert.equal(row("id-0004").detail_state, "ready");
});

test("batch limit of 100 per pass, second pass drains (files absent on disk)", () => {
  seed(250, 10, { writeFiles: false });
  assert.equal(cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 500, 100), 100);
  assert.equal(referencedCount(), 150);
  // Second pass: drain to budget (50 rows kept); terminates despite missing files.
  assert.equal(cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 500, 100), 100);
  assert.equal(cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 500, 100), 0);
  assert.equal(referencedCount(), 50);
});

test("already within budget deletes nothing", () => {
  seed(3, 100);
  assert.equal(cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 1000), 0);
  assert.equal(referencedCount(), 3);
});

test("CALL_LOG_MAX_TOTAL_MB=0 disables byte pruning in rotateCallLogs", () => {
  seed(5, 1024 * 1024);
  process.env.CALL_LOG_MAX_TOTAL_MB = "0";
  assert.equal(getCallLogMaxTotalBytes(), 0);
  assert.equal(cleanupCallLogArtifactsOverByteBudget(LOGS_DIR, 0), 0);
  rotateCallLogs();
  assert.equal(referencedCount(), 5);
});

test("rotateCallLogs enforces the configured budget", () => {
  seed(5, 1024 * 1024);
  process.env.CALL_LOG_MAX_TOTAL_MB = "2";
  rotateCallLogs();
  assert.equal(referencedCount(), 2);
});

test("invalid or negative CALL_LOG_MAX_TOTAL_MB falls back to 2048 MiB", () => {
  const def = 2048 * 1024 * 1024;
  assert.equal(getCallLogMaxTotalBytes(), def);
  for (const v of ["-5", "abc", ""]) {
    process.env.CALL_LOG_MAX_TOTAL_MB = v;
    assert.equal(getCallLogMaxTotalBytes(), def, v);
  }
});
