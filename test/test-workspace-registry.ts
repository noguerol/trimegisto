/**
 * Trimegisto - workspace registry tests
 * Run: node --experimental-strip-types test/test-workspace-registry.ts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  setWorkspaceBaseDir, clearWorkspaceRegistry, workspaceKeyOf, extractTargetIds,
  extractWritePaths, taskKey, registerWorkspaceTask, findWorkspaceDuplicate,
  completeWorkspaceTask, reserveWorkspaceFiles, findReservationConflict,
  releaseWorkspaceReservations, publishWorkspaceClaim, getWorkspaceConflicts,
  recordWorkspaceFileWrite, getWorkspaceReservations,
  extractRepoPathFromTask, inferTaskWritePaths, extractBashWritePaths, findWorkspaceRoot,
  cleanupWorkspaceForRestartedPid,
} from "../src/workspace-registry.ts";
import { isMutatingBashCommand } from "../src/enforcement.ts";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tmg-ws-"));
const base = path.join(tmp, "agent");
fs.mkdirSync(base, { recursive: true });
setWorkspaceBaseDir(base);
const repo = path.join(tmp, "repo");
fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
const otherRepo = path.join(tmp, "other");
fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });

console.log("target extraction:");
check("extracts canonical TST id", JSON.stringify(extractTargetIds("Fill editorial test.yaml for TST-069-math-math-500/test.yaml")) === '["TST-069"]', extractTargetIds("Fill editorial test.yaml for TST-069-math-math-500/test.yaml"));
check("pads short ids", extractTargetIds("TST-5")[0] === "TST-005");
check("extracts multiple sorted ids", JSON.stringify(extractTargetIds("TST-010 and TST-002")) === '["TST-002","TST-010"]');
check("extracts paths including globs", extractWritePaths("edit tests/TST-198-*/test.yaml and scripts/build.py").includes("scripts/build.py"), extractWritePaths("edit tests/TST-198-*/test.yaml and scripts/build.py"));
const t1 = taskKey("Fill TST-001-web-bench test.yaml");
const t2 = taskKey("REPLACE TST-001-*/test.yaml");
check("same TST id -> same key despite wording", t1 === t2 && t1 === "t:TST-001", { t1, t2 });

console.log("write extraction precision (no repo-root/read-only false writes):");
{
  const nested = path.join(repo, "tests", "subrepo");
  fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
  fs.writeFileSync(path.join(nested, "scripts_build.py"), "# dummy\n");
  const task = "Upgrade tests/TST-024-*/test.yaml (repo " + nested + ") and run scripts/build.py";
  check("repo path detected from task", extractRepoPathFromTask(task) === nested, extractRepoPathFromTask(task));
  check("repo path detected without 'repo' keyword", extractRepoPathFromTask("replace generic content in " + nested + " now") === nested, extractRepoPathFromTask("replace generic content in " + nested + " now"));
  check("existing directory path is not a write", extractWritePaths(`edit ${nested} file`, repo).every(p => !p.endsWith("subrepo")), extractWritePaths(`edit ${nested} file`, repo));
  const inferred = inferTaskWritePaths(task, nested);
  check("inferred writes keep TST outputs", inferred.some(p => /TST-024/.test(p)), inferred);
  check("inferred writes drop repo root and scripts", !inferred.some(p => p.includes("scripts/") || p === nested), inferred);
  const readCmd = "cd /workspace/repo && grep -c 'x' tests/TST-012-*/test.yaml 2>&1 | sed 's|/test.yaml||;s|tests/||'";
  check("read-only cd/grep/sed pipeline has no write paths", extractBashWritePaths(readCmd, repo).length === 0, extractBashWritePaths(readCmd, repo));
  check("same pipeline classified read-only", isMutatingBashCommand(readCmd) === false);
  const heredocWrite = `cd ${nested} && python3 - <<'PY'\nimport yaml, glob\nfor p in glob.glob('tests/*/test.yaml'):\n    open(p,'w').write('x: 1')\nPY`;
  const hw = extractBashWritePaths(heredocWrite, repo);
  check("inline python heredoc that writes is detected as a write", hw.length > 0 && hw.some(p => p.startsWith(nested)), hw);
  const readCmd2 = `cd ${nested} && python3 - <<'PY'\nimport yaml\nprint(yaml.safe_load(open('tests/TST-024-x/test.yaml')))\nPY`;
  check("inline python heredoc that only reads has no writes", extractBashWritePaths(readCmd2, repo).length === 0, extractBashWritePaths(readCmd2, repo));
  const writeCmd = `cd ${nested} && cat > tests/TST-024-test/test.yaml <<'EOF'\nx: 1\nEOF`;
  const bw = extractBashWritePaths(writeCmd, repo);
  check("redirect inside cd resolves to nested repo file", bw.some(p => p === path.join(nested, "tests/TST-024-test/test.yaml")), bw);
  check("nested workspace root resolves to nested git root", findWorkspaceRoot(path.join(nested, "tests")) === nested);
}

console.log("parent task exclusion (child spawn not deduped against its parent):");
{
  clearWorkspaceRegistry(repo);
  const parent = registerWorkspaceTask(repo, { task: "Upgrade TST-024 test.yaml", tier: "t1", cwd: repo }).task;
  const childDupWithoutExclude = findWorkspaceDuplicate(repo, { task: "Upgrade TST-024 test.yaml", cwd: repo });
  check("child would look like parent duplicate without exclusion", !!childDupWithoutExclude);
  const childDup = findWorkspaceDuplicate(repo, { task: "Upgrade TST-024 test.yaml", cwd: repo, excludeTaskIds: [parent.id] });
  check("child allowed when parent task is excluded", childDup === null, childDup);
  const child = registerWorkspaceTask(repo, { task: "Upgrade TST-024 test.yaml", tier: "t1", cwd: repo, excludeTaskIds: [parent.id], parentId: "t1a" });
  check("child registers with its own id", !child.duplicate && child.task.id !== parent.id, child);
  clearWorkspaceRegistry(repo);
}

console.log("workspace key is repo-scoped:");
check("cwd and subdir share workspace key", workspaceKeyOf(repo) === workspaceKeyOf(path.join(repo, "tests")));
check("different repo => different workspace", workspaceKeyOf(repo) !== workspaceKeyOf(otherRepo));

console.log("dedupe across batches/sessions:");
{
  const a = registerWorkspaceTask(repo, { task: "Upgrade tests/TST-001-web-bench*/test.yaml", tier: "t2", batchId: "b1" });
  check("first task registered", !a.duplicate && a.task.status === "queued");
  const dup = findWorkspaceDuplicate(repo, { task: "Rewrite TST-001-web-bench manifest completely" });
  check("same TST target detected as duplicate even reworded", !!dup && dup.existing.id === a.task.id, dup);
  const disjoint = findWorkspaceDuplicate(repo, { task: "Upgrade tests/TST-002-*/test.yaml" });
  check("template with different TST target is NOT duplicate", disjoint === null, disjoint);
  const b = registerWorkspaceTask(repo, { task: "Rewrite TST-001-web-bench manifest completely" });
  check("register refuses duplicate and returns existing", !!b.duplicate && b.task.id === a.task.id);
  const c = registerWorkspaceTask(repo, { task: "Rewrite TST-001-web-bench manifest completely", allowDuplicate: true });
  check("allowDuplicate bypasses for diversity/sequential", !c.duplicate && c.task.id !== a.task.id);

  completeWorkspaceTask(repo, a.task.id, "error");
  completeWorkspaceTask(repo, c.task.id, "error");
  const retry = findWorkspaceDuplicate(repo, { task: "Upgrade TST-001-web-bench" });
  check("failed task can be retried", retry === null, retry);
  const d = registerWorkspaceTask(repo, { task: "Upgrade TST-001-web-bench" });
  completeWorkspaceTask(repo, d.task.id, "done", { verifyFailed: false });
  const afterDone = findWorkspaceDuplicate(repo, { task: "Upgrade TST-001-web-bench" });
  check("recently done task still deduped (not 5-min TTL)", !!afterDone, afterDone);
  clearWorkspaceRegistry(repo);
}

console.log("file reservations (cross-batch, lease, wildcard):");
{
  const tA = registerWorkspaceTask(repo, { task: "edit tests/TST-010-*/test.yaml", tier: "t1" }).task;
  const tB = registerWorkspaceTask(repo, { task: "edit tests/TST-011-*/test.yaml", tier: "t1" }).task;
  const r1 = reserveWorkspaceFiles(repo, { taskId: tA.id, agentId: "t1a", files: ["tests/TST-010-web/test.yaml"], cwd: repo });
  check("first reservation succeeds", r1.ok && r1.reserved.length === 1, r1);
  const conflict = findReservationConflict(repo, ["tests/TST-010-web/test.yaml"], { cwd: repo });
  check("conflict detected for same file", !!conflict && conflict.reservation.taskId === tA.id, conflict);
  const r2 = reserveWorkspaceFiles(repo, { taskId: tB.id, agentId: "t1b", files: ["tests/TST-010-web/test.yaml"], cwd: repo });
  check("second reservation refused", !r2.ok && r2.conflict?.reservation.taskId === tA.id, r2);
  const r3 = reserveWorkspaceFiles(repo, { taskId: tB.id, agentId: "t1b", files: ["tests/TST-011-web/test.yaml"], cwd: repo });
  check("unrelated file allowed", r3.ok, r3);
  const globConflict = findReservationConflict(repo, ["tests/TST-010-web/test.yaml"], { taskId: "other", cwd: repo });
  check("cross-task conflict lookup works", !!globConflict);
  check("same task can re-acquire its own path", reserveWorkspaceFiles(repo, { taskId: tA.id, agentId: "t1a", files: ["tests/TST-010-web/test.yaml"], cwd: repo }).ok);
  check("release only tA reservations", releaseWorkspaceReservations(repo, { taskId: tA.id }) === 1);
  check("tB reservation remains", getWorkspaceReservations(repo).some(r => r.taskId === tB.id));
  clearWorkspaceRegistry(repo);
}

console.log("claims / contradictions and overwrite tracking:");
{
  const tA = registerWorkspaceTask(repo, { task: "TST-029 Pelican", tier: "t2" }).task;
  const tB = registerWorkspaceTask(repo, { task: "TST-029 SVG-Bench", tier: "t2" }).task;
  const c1 = publishWorkspaceClaim(repo, { taskId: tA.id, agentId: "t2a", key: "TST-029.origin", value: "community" });
  const c2 = publishWorkspaceClaim(repo, { taskId: tB.id, agentId: "t2b", key: "TST-029.origin", value: "academic" });
  check("first claim no conflict", c1.conflicts.length === 0);
  check("different value for same key creates conflict", c2.conflicts.length === 1);
  check("same value on a fresh key does not conflict", publishWorkspaceClaim(repo, { taskId: tB.id, agentId: "t2c", key: "TST-029.deliverable", value: "pelican.svg" }).conflicts.length === 0);
  check("third claim agreeing with one side still surfaces the contradiction", publishWorkspaceClaim(repo, { taskId: tA.id, agentId: "t2c", key: "TST-029.origin", value: "COMMUNITY" }).conflicts.length >= 1);
  check("conflicts queryable", getWorkspaceConflicts(repo, [tA.id, tB.id]).some(c => c.type === "claim"));
  const w1 = recordWorkspaceFileWrite(repo, { taskId: tA.id, agentId: "t2a", path: "tests/TST-029/test.yaml" });
  const w2 = recordWorkspaceFileWrite(repo, { taskId: tB.id, agentId: "t2b", path: "tests/TST-029/test.yaml" });
  check("same agent does not conflict with itself", w1.length === 0);
  check("two tasks writing same file records conflict", w2.length === 1 && w2[0].type === "file", w2);
  clearWorkspaceRegistry(repo);
}

console.log("conflict noise and reload cleanup:");
{
  clearWorkspaceRegistry(repo);
  fs.mkdirSync(path.join(repo, "tests", "dirconflict"), { recursive: true });
  const t1 = registerWorkspaceTask(repo, { task: "TST-090 one", tier: "t2", cwd: repo }).task;
  const t2 = registerWorkspaceTask(repo, { task: "TST-091 two", tier: "t2", cwd: repo }).task;
  const dirWrites = recordWorkspaceFileWrite(repo, { taskId: t1.id, agentId: "a", path: path.join(repo, "tests", "dirconflict"), operation: "bash" });
  check("recording a write to an existing directory is ignored", dirWrites.length === 0);
  reserveWorkspaceFiles(repo, { taskId: t1.id, agentId: "a", files: ["tests/TST-090/x.yaml"], cwd: repo });
  const cleaned = cleanupWorkspaceForRestartedPid(process.pid);
  check("reload cleanup marks this pid's active tasks stale", cleaned >= 2, cleaned);
  check("reload cleanup releases their reservations", getWorkspaceReservations(repo).every(r => r.taskId !== t1.id));
  clearWorkspaceRegistry(repo);
}

setWorkspaceBaseDir(null);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
