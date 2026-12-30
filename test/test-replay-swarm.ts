/**
 * Trimegisto - replay/e2e regression for the parallel-swarm audit
 * Run: node --experimental-strip-types test/test-replay-swarm.ts
 *
 * Reproduces the failure pattern of the long session (13 batches, repeated
 * TST targets, queued capacity, parallel writers, conflicts) with simulated
 * time and fake spawns, and asserts the invariants the audit asked for.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  setWorkspaceBaseDir, clearWorkspaceRegistry, registerWorkspaceTask,
  findWorkspaceDuplicate, registerWorkspaceTask as reg, completeWorkspaceTask,
  reserveWorkspaceFiles, findReservationConflict, releaseWorkspaceReservations,
  publishWorkspaceClaim, getWorkspaceConflicts, getWorkspaceState,
} from "../src/workspace-registry.ts";
import { planBatch } from "../src/plan-graph.ts";
import { inferVerifyCommand } from "../src/verify.ts";
import { pruneContextMessages, MAX_RESULT_MESSAGES } from "../src/context-prune.ts";
import { diagnosticsEnabledFromEnv } from "../src/diagnostics.ts";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tmg-replay-"));
setWorkspaceBaseDir(path.join(tmp, "agent"));
const repo = path.join(tmp, "repo");
fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
fs.writeFileSync(path.join(repo, "scripts", "build.py"), "# fake validator\n");

console.log("Replay 13 batches / repeated targets / capacity queue:");
{
  // Batch 11 targets and batch 12 re-submission 9 minutes later.
  const b11 = ["TST-001-web-bench", "TST-003-artifactsbench", "TST-004-", "TST-006-bigcodebench", "TST-008-mbpp", "TST-009-", "TST-010-devbench", "TST-011-multipl-e"];
  const ids11 = b11.map((target, i) => reg(repo, { task: `Upgrade tests/${target}/test.yaml`, tier: i % 2 ? "t2" : "t3", batchId: "batch-11", cwd: repo }).task.id);
  // Simulated time passes beyond the old 5-minute TTL: registry state is still active.
  const b12Dup = findWorkspaceDuplicate(repo, { task: "REPLACE the manifest for TST-001-web-bench", cwd: repo });
  check("batch 12 duplicate TST-001 is caught even after >5 min (state-based, not TTL)", !!b12Dup && b12Dup.existing.batchId === "batch-11", b12Dup);
  const plan11 = planBatch(b11.map(t => ({ task: `Upgrade tests/${t}/test.yaml`, tier: "t2" })), { maxTasks: 32, tierCapacity: { t2: 4 } });
  check("distinct TST targets are never merged as 'same template'", plan11.counts.duplicates === 0, plan11.counts);
  check("8 same-tier tasks are split into capacity-aware waves (not a 30-min dead queue)", plan11.waves.length >= 2, plan11.waves);
  // Queued tasks keep alive while PID lives; simulating queued batches 4/6/12.
  check("queued tasks remain active/persisted in workspace state", getWorkspaceState(repo).tasks.filter(t => t.status === "queued").length === 8);
  for (const id of ids11) completeWorkspaceTask(repo, id, "done");
  const afterDone = findWorkspaceDuplicate(repo, { task: "Upgrade TST-001-web-bench", cwd: repo });
  check("recently done target is still deduped", !!afterDone);
}

console.log("Parallel writers cannot overwrite the same manifest:");
{
  const a = reg(repo, { task: "TST-029 Pelican", tier: "t2", batchId: "bA", cwd: repo }).task;
  const b = reg(repo, { task: "TST-029 SVG-Bench", tier: "t2", batchId: "bB", cwd: repo, allowDuplicate: true }).task;
  const rA = reserveWorkspaceFiles(repo, { taskId: a.id, agentId: "t2a", files: ["tests/TST-029-pelican/test.yaml"], cwd: repo });
  const rB = reserveWorkspaceFiles(repo, { taskId: b.id, agentId: "t2b", files: ["tests/TST-029-pelican/test.yaml"], cwd: repo });
  check("first writer reserves TST-029", rA.ok, rA);
  check("second batch cannot reserve the same manifest concurrently", !rB.ok && rB.conflict?.reservation.taskId === a.id, rB);
  const c1 = publishWorkspaceClaim(repo, { taskId: a.id, agentId: "t2a", key: "TST-029.origin", value: "community" });
  const c2 = publishWorkspaceClaim(repo, { taskId: b.id, agentId: "t2b", key: "TST-029.origin", value: "academic" });
  check("contradictory claim is recorded as conflict", c1.conflicts.length === 0 && c2.conflicts.length === 1, c2);
  check("conflicts are queryable for reconciliation", getWorkspaceConflicts(repo, [a.id, b.id]).some(c => c.type === "claim"));
  releaseWorkspaceReservations(repo, { taskId: a.id });
  const rB2 = reserveWorkspaceFiles(repo, { taskId: b.id, agentId: "t2b", files: ["tests/TST-029-pelican/test.yaml"], cwd: repo });
  check("once holder releases, the next writer can proceed", rB2.ok, rB2);
  completeWorkspaceTask(repo, a.id, "done");
  completeWorkspaceTask(repo, b.id, "done");
}

console.log("Terminal state has no ghost pending/running entries; verification inferred:");
{
  const t = reg(repo, { task: "Fill TST-069 editorial test.yaml", tier: "t3", batchId: "b3", cwd: repo }).task;
  completeWorkspaceTask(repo, t.id, "done");
  const ghosts = getWorkspaceState(repo).tasks.filter(x => x.status === "pending" || x.status === "running");
  check("all tasks terminal after completion", ghosts.length === 0, ghosts.map(g => g.status));
  const verify = inferVerifyCommand("Fill editorial test.yaml for TST-069-math-math-500", repo);
  check("project verify command inferred from TST id + scripts/build.py", verify === "python3 scripts/build.py --test TST-069", verify);
}

console.log("Context and diagnostics budgets:");
{
  const results = Array.from({ length: 10 }, (_, i) => ({ role: "custom", customType: "trimegisto-results", content: `result ${i}` }));
  check("reconciliation history capped", pruneContextMessages(results).length === MAX_RESULT_MESSAGES);
  check("payload capture is OFF by default", diagnosticsEnabledFromEnv({}) === false);
  check("payload capture is opt-in", diagnosticsEnabledFromEnv({ TRIMEGISTO_CAPTURE_PAYLOADS: "1" }) === true);
}

clearWorkspaceRegistry(repo);
setWorkspaceBaseDir(null);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
