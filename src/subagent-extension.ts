/**
 * Trimegisto - Sub-agent Extension
 *
 * Loaded by sub-agent pi processes via --extension.
 * Registers the following tools for agents:
 *
 *   trimegisto_spawn  — Auto-spawning other agents (async, non-blocking)
 *   file_lock         — Acquire advisory lock before writing files
 *   file_unlock       — Release a file lock when done
 *   file_read_track   — Register a file read for context invalidation
 *
 * Additionally, polls for context-invalidation notifications
 * and spawn responses, injecting them as system messages when detected.
 *
 * KEY DESIGN: trimegisto_spawn is NON-BLOCKING. It writes spawn requests
 * and polls asynchronously for responses. Results are injected as system
 * messages so the agent can continue working while sub-agents run.
 *
 * The instance directory is passed via TRIMEGISTO_INSTANCE_DIR env var.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { publishNote } from "./shared-context.ts";
import { drainAgentControls } from "./agent-control.ts";
import {
  extractBashWritePaths,
  workspaceRootsForCommand,
  findReservationConflict,
  reserveWorkspaceFiles,
  releaseWorkspaceReservations,
  recordWorkspaceFileWrite,
  publishWorkspaceClaim,
  getWorkspaceNotificationsDir,
  getWorkspaceNotesDir,
} from "./workspace-registry.ts";
import { isMutatingBashCommand, looksLikeMalformedToolcall } from "./enforcement.ts";

/** Per-instance IPC directory, set by the main extension via env var */
const INSTANCE_DIR = process.env.TRIMEGISTO_INSTANCE_DIR || path.join(
  process.env.HOME || "/home",
  ".pi/agent/trimegisto",
);

// ── Helpers ───────────────────────────────────────────────

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeRequest(tier: string, task: string, parentId: string, cwd: string): string {
  const requestId = generateId();
  const request = { requestId, tier, task, parentId, cwd, timestamp: Date.now() };

  const requestsDir = path.join(INSTANCE_DIR, "requests");
  fs.mkdirSync(requestsDir, { recursive: true });

  const reqPath = path.join(requestsDir, `${requestId}.json`);
  fs.writeFileSync(reqPath, JSON.stringify(request), { encoding: "utf-8", mode: 0o600 });
  return requestId;
}

/**
 * Wait for a spawn response asynchronously (NON-BLOCKING).
 * Uses fs.promises + setTimeout polling instead of synchronous blocking.
 * This prevents freezing the sub-agent process during spawn-wait.
 */
async function waitForResponse(requestId: string, timeoutMs: number = Number(process.env.TRIMEGISTO_SPAWN_WAIT_MS || 120_000)): Promise<any> {
  const responsesDir = path.join(INSTANCE_DIR, "responses");
  const respPath = path.join(responsesDir, `${requestId}.json`);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const data = await fsp.readFile(respPath, "utf-8");
      const response = JSON.parse(data);
      // Clean up
      try { await fsp.unlink(respPath); } catch { /* ignore */ }
      try {
        const reqPath = path.join(INSTANCE_DIR, "requests", `${requestId}.json`);
        await fsp.unlink(reqPath);
      } catch { /* ignore */ }
      return response;
    } catch {
      // Not ready yet — wait 500ms asynchronously
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  // Timeout
  try {
    const reqPath = path.join(INSTANCE_DIR, "requests", `${requestId}.json`);
    await fsp.unlink(reqPath);
  } catch { /* ignore */ }

  return {
    requestId,
    result: {
      agentId: requestId,
      tier: "t3",
      task: "",
      status: "error",
      output: "",
      finalOutput: "",
      stderr: `Spawn request timed out after ${timeoutMs}ms. The spawned agent may still be running — check /tmg list.`,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    },
  };
}

/**
 * Poll for a response without blocking. Returns the response if ready, null otherwise.
 */
async function pollResponse(requestId: string): Promise<any | null> {
  const responsesDir = path.join(INSTANCE_DIR, "responses");
  const respPath = path.join(responsesDir, `${requestId}.json`);
  try {
    const data = await fsp.readFile(respPath, "utf-8");
    const response = JSON.parse(data);
    try { await fsp.unlink(respPath); } catch { /* ignore */ }
    try {
      const reqPath = path.join(INSTANCE_DIR, "requests", `${requestId}.json`);
      await fsp.unlink(reqPath);
    } catch { /* ignore */ }
    return response;
  } catch {
    return null;
  }
}

// ── File Lock helpers (mirrors file-lock.ts logic for sub-agent process) ──

interface LockInfo {
  lockId: string;
  agentId: string;
  filePath: string;
  operation: "write" | "edit" | "bash";
  timestamp: number;
  cwd: string;
}

function getLocksDir(): string {
  const dir = path.join(INSTANCE_DIR, "locks");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolvePath(filePath: string, cwd: string): string {
  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(cwd, filePath);
}

function acquireFileLock(
  agentId: string,
  filePath: string,
  operation: LockInfo["operation"],
  cwd: string,
): { acquired: boolean; lockId?: string; conflict?: { agentId: string; filePath: string } } {
  const absPath = resolvePath(filePath, cwd);
  const locksDir = getLocksDir();

  // Check existing locks
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(locksDir, { withFileTypes: true }); } catch { return { acquired: false }; }

  const now = Date.now();
  for (const entry of entries) {
    if (!entry.name.endsWith(".json") || entry.name.endsWith(".tmp")) continue;
    try {
      const data = fs.readFileSync(path.join(locksDir, entry.name), "utf-8");
      const lock = JSON.parse(data) as LockInfo;
      // Clean stale (>10min lease)
      if (now - lock.timestamp > 10 * 60_000) {
        try { fs.unlinkSync(path.join(locksDir, entry.name)); } catch { /* ignore */ }
        continue;
      }
      if (lock.filePath === absPath) {
        if (lock.agentId === agentId) {
          return { acquired: true, lockId: lock.lockId };
        }
        return {
          acquired: false,
          conflict: { agentId: lock.agentId, filePath: lock.filePath },
        };
      }
    } catch { /* corrupt */ }
  }

  // Create lock
  const lockId = `lock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const lock: LockInfo = { lockId, agentId, filePath: absPath, operation, timestamp: now, cwd };
  const tmpPath = path.join(locksDir, `${lockId}.json.tmp`);
  const finalPath = path.join(locksDir, `${lockId}.json`);

  try {
    fs.writeFileSync(tmpPath, JSON.stringify(lock), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmpPath, finalPath);
    return { acquired: true, lockId };
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    return { acquired: false };
  }
}

function releaseFileLock(lockId: string): boolean {
  const fPath = path.join(getLocksDir(), `${lockId}.json`);
  try {
    if (fs.existsSync(fPath)) {
      fs.unlinkSync(fPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ── Context tracking helpers ──────────────────────────────

function getNotificationsDir(): string {
  const dir = path.join(INSTANCE_DIR, "notifications");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function trackFileRead(agentId: string, filePath: string, cwd?: string): void {
  const dirs = [getNotificationsDir()];
  try { if (cwd) dirs.push(getWorkspaceNotificationsDir(cwd)); } catch { /* ignore */ }
  const absPath = path.resolve(cwd || process.cwd(), filePath);
  for (const dir of dirs) {
    const registryFile = path.join(dir, `.readreg-${agentId}.json`);
    let files: string[] = [];
    try {
      if (fs.existsSync(registryFile)) files = JSON.parse(fs.readFileSync(registryFile, "utf-8"));
    } catch { /* ignore */ }
    if (!files.includes(absPath)) {
      files.push(absPath);
      if (files.length > 50) files = files.slice(-50);
      try { fs.writeFileSync(registryFile, JSON.stringify(files), { encoding: "utf-8", mode: 0o600 }); } catch { /* ignore */ }
    }
  }
}

/** Broadcast a file change to the shared workspace notification dir. */
function broadcastWorkspaceChange(cwd: string | undefined, agentId: string, filePath: string, operation: string): void {
  if (!cwd) return;
  try {
    const dir = getWorkspaceNotificationsDir(cwd);
    const notif = {
      notificationId: `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      filePath: path.resolve(cwd, filePath),
      modifiedBy: agentId,
      operation,
      timestamp: Date.now(),
      summary: `${agentId} ${operation} ${path.basename(filePath)}`,
    };
    fs.writeFileSync(path.join(dir, `${notif.notificationId}.json`), JSON.stringify(notif), { encoding: "utf-8", mode: 0o600 });
  } catch { /* ignore */ }
}

function getReadFiles(agentId: string, cwd?: string): Set<string> {
  const out = new Set<string>();
  const dirs = [getNotificationsDir()];
  try { if (cwd) dirs.push(getWorkspaceNotificationsDir(cwd)); } catch { /* ignore */ }
  for (const dir of dirs) {
    const registryFile = path.join(dir, `.readreg-${agentId}.json`);
    try {
      if (fs.existsSync(registryFile)) {
        const files = JSON.parse(fs.readFileSync(registryFile, "utf-8")) as string[];
        for (const f of files) out.add(f);
      }
    } catch { /* ignore */ }
  }
  return out;
}

interface ContextAlert {
  alertId: string;
  filePath: string;
  modifiedBy: string;
  timestamp: number;
  message: string;
}

function pollContextAlerts(agentId: string, cwd?: string): ContextAlert[] {
  const alerts: ContextAlert[] = [];
  const dirs = [getNotificationsDir()];
  try { if (cwd) dirs.push(getWorkspaceNotificationsDir(cwd)); } catch { /* ignore */ }
  const watchedFiles = getReadFiles(agentId, cwd);
  if (watchedFiles.size === 0) return [];

  const processedFile = path.join(getNotificationsDir(), `.processed-${agentId}`);
  let processed: string[] = [];
  try {
    if (fs.existsSync(processedFile)) processed = JSON.parse(fs.readFileSync(processedFile, "utf-8"));
  } catch { /* ignore */ }

  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
      const fPath = path.join(dir, entry.name);
      try {
        const notif = JSON.parse(fs.readFileSync(fPath, "utf-8"));
        if (!notif || !notif.notificationId) continue;
        if (notif.modifiedBy === agentId) continue;
        if (processed.includes(notif.notificationId)) continue;
        const absNotifPath = path.resolve(notif.filePath);
        if (!watchedFiles.has(absNotifPath)) continue;
        alerts.push({
          alertId: notif.notificationId,
          filePath: notif.filePath,
          modifiedBy: notif.modifiedBy,
          timestamp: notif.timestamp,
          message: `⚠️ Stale file: \`${path.basename(notif.filePath)}\` changed by \`${notif.modifiedBy}\` (${notif.operation}). Re-read before editing.`,
        });
        processed.push(notif.notificationId);
      } catch { /* corrupt */ }
    }
  }

  if (processed.length > 100) processed = processed.slice(-100);
  try { fs.writeFileSync(processedFile, JSON.stringify(processed), { encoding: "utf-8", mode: 0o600 }); } catch { /* ignore */ }
  return alerts;
}

// ── Registered tools ──────────────────────────────────────

const TierEnum = StringEnum(["active", "t1", "t2", "t3"] as const, {
  description: "Tier. Default active. T3 work, T2 solve, T1 plan.",
});

/** Single spawn task (kept for backward compatibility in arrays) */
const SpawnTaskItem = Type.Object({
  tier: Type.Optional(TierEnum),
  task: Type.String({ description: "Agent task" }),
  cwd: Type.Optional(Type.String({ description: "Agent cwd" })),
});

/** Legacy single-task params (kept for backward compatibility) */
const SpawnParams = Type.Object({
  tier: TierEnum,
  task: Type.String({ description: "Agent task" }),
  cwd: Type.Optional(Type.String({ description: "Agent cwd" })),
});

/** Array-based spawn params (preferred — allows parallel spawning) */
const SpawnBatchParams = Type.Object({
  tasks: Type.Array(SpawnTaskItem, {
    description: "Spawn tasks. Batch for parallelism.",
    minItems: 1,
  }),
  cwd: Type.Optional(Type.String({ description: "Shared cwd" })),
});

const LockOpEnum = StringEnum(["write", "edit", "bash"] as const, {
  description: "Operation type.",
});

const FileLockParams = Type.Object({
  file_path: Type.String({ description: "File path" }),
  operation: LockOpEnum,
});

const FileUnlockParams = Type.Object({
  lock_id: Type.String({ description: "Lock ID" }),
});

const FileReadTrackParams = Type.Object({
  file_path: Type.String({ description: "Read file path" }),
});

// ── Extension entry point ─────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Track files read by this agent for context invalidation
  const myReadFiles = new Set<string>();
  let myAgentId = "subagent"; // Will be overridden via env

  // Parse agent ID from env if available
  myAgentId = process.env.TRIMEGISTO_AGENT_ID || "subagent";

  // ── Control channel (parent -> this agent) ──────────────
  // The parent drops a steer instruction in the mailbox; we poll it and inject
  // it into the LIVE run, so a running agent can be redirected without being
  // killed and respawned (which threw away everything it had already done).
  //
  // Compaction is NOT handled here on purpose: sub-agents are one-shot `pi -p`
  // processes with an ephemeral session, so pi's `ctx.compact()` aborts the run
  // and the process exits before the summarization finishes. The parent instead
  // implements `@<id> compact` as a restart carrying a bounded progress digest.
  const applySteer = (text: string): void => {
    try {
      pi.sendUserMessage(text, { deliverAs: "followUp" });
    } catch {
      try { pi.sendMessage({ customType: "trimegisto-steer", content: text, display: true }, { deliverAs: "followUp", triggerTurn: true }); } catch { /* no session */ }
    }
  };

  /** Consume the parent's control requests. */
  const processControls = (): void => {
    if (!fs.existsSync(INSTANCE_DIR)) return;
    for (const req of drainAgentControls(INSTANCE_DIR, myAgentId)) {
      if (req.kind === "steer" && req.text) applySteer(req.text);
    }
  };

  // ── Tool: trimegisto_spawn ──────────────────────────────

  pi.registerTool({
    name: "trimegisto_spawn",
    label: "Trimegisto Spawn",
    description: "Spawn Trimegisto sub-agents in parallel. Non-blocking. PROACTIVE POLICY: if your assigned task has 2+ independent subtasks/files/checks, call this first with batch {tasks:[...]} before doing serial work. Assign DISJOINT, non-overlapping subtasks; never two agents on the same file/question. Skip only trivial or indivisible work. Default active/t0 = main pi model. Roles: T3 mechanical, T2 reasoning, T1 planning only. Disabled Trimegisto returns error.",
    promptSnippet: "For decomposable work, first call trimegisto_spawn({tasks:[{tier:'active',task:'...'}, ...]}). Assign disjoint, non-overlapping subtasks. Skip only single indivisible tasks.",
    parameters: SpawnBatchParams,

    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      const parentId = myAgentId;

      // Nested spawning is disabled by default (maxSpawnDepth=1). Return a
      // clear, non-retryable instruction instead of a scary "depth exceeded"
      // error so the worker proceeds directly with its own task.
      if (process.env.TRIMEGISTO_ALLOW_SPAWN === "0") {
        return {
          content: [{
            type: "text",
            text: "⛔ Nested spawning is disabled for workers. Do NOT retry this tool: execute your assigned task directly with the regular tools (read/bash/edit/write) and finish with your verdict.",
          }],
          details: { disabled: true },
          isError: true,
        };
      }

      // Normalize: support both batch {tasks: [...]} and legacy single {tier, task}
      let tasks: Array<{ tier: string; task: string; cwd: string }>;
      const defaultCwd = (params as any).cwd || ctx.cwd;

      if ("tasks" in params && Array.isArray((params as any).tasks)) {
        tasks = (params as any).tasks.map((t: any) => ({
          tier: t.tier || "active",
          task: t.task,
          cwd: t.cwd || defaultCwd,
        }));
      } else if ("tier" in params && "task" in params) {
        // Legacy single-task mode
        tasks = [{
          tier: (params as any).tier || "active",
          task: (params as any).task,
          cwd: (params as any).cwd || defaultCwd,
        }];
      } else {
        return {
          content: [{ type: "text", text: "Error: provide either {tasks: [{tier, task}]} (batch) or {tier, task} (single)." }],
          details: {},
          isError: true,
        };
      }

      if (tasks.length === 0) {
        return {
          content: [{ type: "text", text: "Error: No tasks provided." }],
          details: {},
        };
      }

      if (tasks.length > 8) {
        return {
          content: [{ type: "text", text: "Error: Too many tasks (max 8). Split into smaller batches." }],
          details: {},
          isError: true,
        };
      }

      if (!fs.existsSync(INSTANCE_DIR)) {
        return {
          content: [{
            type: "text",
            text: "Error: Trimegisto IPC directory not available. The parent Trimegisto instance may not be running or may be disabled. " +
              "Auto-spawning requires Trimegisto to be enabled (check with /tmg list). " +
              "Instance dir expected at: " + INSTANCE_DIR,
          }],
          details: { ipcDir: INSTANCE_DIR },
          isError: true,
        };
      }

      // Write ALL spawn requests first so they can be processed in parallel
      const requestIds: string[] = [];
      const taskDetailList: any[] = [];
      try {
        for (const task of tasks) {
          const requestId = writeRequest(task.tier, task.task, parentId, task.cwd);
          requestIds.push(requestId);
          taskDetailList.push({
            tier: task.tier,
            task: task.task.slice(0, 80),
            requestId,
          });
        }
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error writing spawn requests: ${err?.message || String(err)}` }],
          details: {},
          isError: true,
        };
      }

      onUpdate?.({
        content: [{ type: "text", text: `⏳ Spawned ${tasks.length} sub-agent(s): ${tasks.map(t => t.tier + "('" + t.task.slice(0, 40) + "')").join(", ")}. Waiting with bounded timeout; do not spawn/poll indefinitely.` }],
        details: { tasks: taskDetailList, status: "waiting" },
      });

      // Wait for ALL responses ASYNCHRONOUSLY (non-blocking — uses async polling, NOT synchronous sleep!)
      const results: any[] = [];
      const errors: string[] = [];
      const startTime = Date.now();
      const PER_REQUEST_TIMEOUT = Number(process.env.TRIMEGISTO_SPAWN_WAIT_MS || 120_000); // bounded wait per request

      try {
        // Wait for all children CONCURRENTLY (not one 180s window after another):
        // the old sequential loop multiplied the wait by the number of children.
        const waited = await Promise.all(requestIds.map(async (requestId) => {
          const elapsed = Date.now() - startTime;
          const remainingTimeout = Math.max(30_000, PER_REQUEST_TIMEOUT - elapsed);
          const response = await waitForResponse(requestId, remainingTimeout);
          return { requestId, response };
        }));
        for (const { requestId, response } of waited) {
          if (!response || !response.result) {
            errors.push(`Request ${requestId}: no response (timeout; the spawned agent may still be running).`);
            continue;
          }
          results.push(response.result);
        }
      } catch (err: any) {
        errors.push(`Spawn wait error: ${err?.message || String(err)}`);
      }

      // Build combined output
      const successCount = results.filter((r: any) => r.status === "done").length;
      const failCount = results.filter((r: any) => r.status === "error" || r.status === "killed").length;
      const timeoutCount = tasks.length - results.length - (errors.length > 0 ? errors.length : 0);

      if (results.length === 0 && errors.length > 0) {
        return {
          content: [{
            type: "text",
            text: `❌ All ${tasks.length} spawn request(s) failed:\n${errors.map((e: string) => `  - ${e}`).join("\n")}\n\nThis may happen if:\n- Trimegisto is disabled (check /tmg enable)\n- Max parallel limit reached for the target tier\n- The spawned agent process crashed\n- IPC directory permissions issue`,
          }],
          details: { errors },
          isError: true,
        };
      }

      let output = `## Spawn Results: ${successCount}/${tasks.length} succeeded`;
      if (failCount > 0) output += `, ${failCount} failed`;
      if (timeoutCount > 0) output += `, ${timeoutCount} timed out`;
      output += "\n\n";

      for (const r of results) {
        const icon = r.status === "done" ? "✓" : r.status === "killed" ? "⊘" : "✗";
        output += `### ${icon} **${r.agentId || "?"}** (${r.tier || "?"}) — ${(r.task || "").slice(0, 60)}\n`;

        if (r.output) {
          output += `\`\`\`\n${r.output.slice(0, 4000).trim()}\n\`\`\`\n`;
        } else if (r.stderr) {
          output += `❌ Error: ${r.stderr.slice(0, 1000)}\n`;
        } else {
          output += `_(no output)_\n`;
        }

        if (r.usage?.turns > 0) {
          output += `\n*${r.usage.turns} turns, ↑${r.usage.input} ↓${r.usage.output} tokens*\n`;
        }
        output += "\n---\n\n";
      }

      for (const err of errors) {
        output += `⚠️ ${err}\n\n`;
      }

      // Return isError only if ALL failed
      const allFailed = successCount === 0 && results.length > 0;

      return {
        content: [{ type: "text", text: output }],
        details: {
          tasks: taskDetailList,
          results,
          errors: errors.length > 0 ? errors : undefined,
        },
        isError: allFailed || undefined,
      };
    },
  });

  // ── Tool: file_lock ────────────────────────────────────

  pi.registerTool({
    name: "file_lock",
    label: "File Lock (Trimegisto)",
    description: "Advisory file lock before write/edit/bash. If locked, wait/retry or choose another file. Unlock when done.",
    promptSnippet: "Before write/edit: file_lock(path,'write')",
    parameters: FileLockParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = acquireFileLock(myAgentId, params.file_path, params.operation, ctx.cwd);

      if (result.acquired) {
        return {
          content: [{
            type: "text",
            text: `✓ Locked \`${params.file_path}\` (lock_id: \`${result.lockId}\`). Unlock when done.`,
          }],
          details: { lockId: result.lockId, filePath: params.file_path, operation: params.operation },
        };
      }

      return {
        content: [{
          type: "text",
          text: `⚠️ Locked: \`${params.file_path}\` by \`${result.conflict?.agentId}\`. Wait/retry or use another file.`,
        }],
        details: { conflict: result.conflict },
        isError: true,
      };
    },
  });

  // ── Tool: file_unlock ──────────────────────────────────

  pi.registerTool({
    name: "file_unlock",
    label: "File Unlock (Trimegisto)",
    description: "Release a file_lock lock.",
    promptSnippet: "After write/edit: file_unlock(lock_id)",
    parameters: FileUnlockParams,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const released = releaseFileLock(params.lock_id);
      return {
        content: [{
          type: "text",
          text: released
            ? `✓ Lock \`${params.lock_id}\` released.`
            : `⚠️ Lock \`${params.lock_id}\` not found or already released.`,
        }],
        details: { released },
      };
    },
  });

  // ── Tool: file_read_track ──────────────────────────────

  pi.registerTool({
    name: "file_read_track",
    label: "Track File Read (Trimegisto)",
    description: "Track read file; alerts if another agent changes it. Re-read on alert.",
    promptSnippet: "After read: file_read_track(path)",
    parameters: FileReadTrackParams,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const absPath = path.resolve(params.file_path);
      myReadFiles.add(absPath);
      trackFileRead(myAgentId, params.file_path, _ctx?.cwd);
      return {
        content: [{
          type: "text",
          text: `✓ Tracking \`${path.basename(params.file_path)}\` for changes.`,
        }],
        details: { tracked: params.file_path, totalTracked: myReadFiles.size },
      };
    },
  });

  // ── Tool: trimegisto_note ───────────────────────────────

  pi.registerTool({
    name: "trimegisto_note",
    label: "Publish Note (Trimegisto)",
    description: "Publish a short fact/finding to the shared context so OTHER agents can reuse it instead of re-deriving it. Use for non-obvious discoveries: file locations, API shapes, gotchas, decisions.",
    promptSnippet: "After a key finding: trimegisto_note(text)",
    parameters: Type.Object({
      text: Type.String({ description: "Fact or finding to share (max 2000 chars)" }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const res = publishNote(INSTANCE_DIR, myAgentId, params.text, process.env.TRIMEGISTO_WORKSPACE_DIR || _ctx?.cwd);
      if (res.ok) {
        return {
          content: [{ type: "text", text: `✓ Note published (${res.noteId}). Other agents will see it in their shared context.` }],
          details: { noteId: res.noteId },
        };
      }
      return {
        content: [{ type: "text", text: `⚠️ Note not published: ${res.error}` }],
        details: {},
        isError: true,
      };
    },
  });

  // ── Tool: trimegisto_claim ──────────────────────────────
  // Structured claim (key -> value) so contradicting decisions by parallel
  // agents are detected instead of silently overwriting each other.
  pi.registerTool({
    name: "trimegisto_claim",
    label: "Publish Claim (Trimegisto)",
    description: "Publish a structured claim (e.g. key 'TST-029.origin' value 'community') so conflicting values from other agents are detected.",
    promptSnippet: "Publish decisive facts: trimegisto_claim(key, value)",
    parameters: Type.Object({
      key: Type.String({ description: "Claim key, e.g. 'TST-029.origin' or 'file:version'" }),
      value: Type.String({ description: "Claim value" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = process.env.TRIMEGISTO_WORKSPACE_DIR || ctx?.cwd || process.cwd();
      const taskId = process.env.TRIMEGISTO_WORKSPACE_TASK_ID || `agent:${myAgentId}`;
      const res = publishWorkspaceClaim(cwd, { taskId, agentId: myAgentId, key: params.key, value: params.value });
      if (!res.ok) return { content: [{ type: "text", text: "⚠️ Claim not published (empty key)." }], details: {}, isError: true };
      if (res.conflicts.length > 0) {
        const c = res.conflicts[0];
        return {
          content: [{ type: "text", text: `⚠️ Claim published but CONFLICT detected for '${c.key}': ${c.a.agentId || c.a.taskId}=${c.a.value} vs ${c.b.agentId || c.b.taskId}=${c.b.value}. Surface this contradiction in your conclusion.` }],
          details: { claimId: res.claim?.id, conflicts: res.conflicts },
          isError: true,
        };
      }
      return { content: [{ type: "text", text: `✓ Claim published: ${params.key} = ${params.value}` }], details: { claimId: res.claim?.id } };
    },
  });

  // ── Workspace coordination hooks (locks, commits, reads/writes) ──
  const myWorkspaceTaskId = () => process.env.TRIMEGISTO_WORKSPACE_TASK_ID || `agent:${myAgentId}`;

  if (typeof pi.on === "function") {
    pi.on("tool_call", async (event: any, ctx: any) => {
      const toolName = String(event?.toolName ?? "").toLowerCase();
      const input = (event?.input ?? {}) as Record<string, any>;
      const cwd = process.env.TRIMEGISTO_WORKSPACE_DIR || ctx?.cwd || process.cwd();
      lastSeenCwd = cwd;
      const taskId = myWorkspaceTaskId();

      if (toolName === "read") {
        const p = input.path ?? input.file_path ?? input.filePath;
        if (typeof p === "string" && p.trim()) trackFileRead(myAgentId, p, cwd);
        return;
      }

      if (toolName === "edit" || toolName === "write") {
        const p = input.path ?? input.file_path ?? input.filePath;
        if (typeof p !== "string" || !p.trim()) return;
        const files = [p];
        const conflict = findReservationConflict(cwd, files, { taskId, agentId: myAgentId, cwd });
        if (conflict) {
          return {
            block: true,
            reason: `⛔ ${conflict.path} está reservado por ${conflict.reservation.agentId || conflict.reservation.taskId}. No lo pises; elige otro fichero o espera.`,
          };
        }
        const res = reserveWorkspaceFiles(cwd, { taskId, agentId: myAgentId, files, cwd });
        if (!res.ok) {
          const r = res.conflict!;
          return { block: true, reason: `⛔ ${r.path} reservado por ${r.reservation.agentId || r.reservation.taskId}.` };
        }
        return;
      }

      if (toolName === "bash" || toolName === "powershell") {
        const cmd = String(input.command ?? "");
        if (!isMutatingBashCommand(cmd)) return;
        // Workers must never sweep in-flight work into git commits; the
        // coordinator commits after reconciliation.
        if (/\bgit\s+(?:[^;&|\n]*\s)?(?:add|commit|push|reset|checkout|restore|merge|rebase|clean)\b/i.test(cmd)) {
          return {
            block: true,
            reason: "⛔ Los workers no pueden ejecutar git add/commit/reset/push: el coordinador único commitea tras la reconciliación. Deja los cambios en el árbol de trabajo.",
          };
        }
        const files = extractBashWritePaths(cmd, cwd);
        const bm = cmd.match(/\bbuild\.py\b[^\n]*--test\s+(TST-\d+)/i);
        if (bm) {
          for (const root of workspaceRootsForCommand(cmd, cwd)) {
            files.push(path.join(root, "tests", `${bm[1]}-*/`));
          }
        }
        if (files.length > 0) {
          const conflict = findReservationConflict(cwd, files, { taskId, agentId: myAgentId, cwd });
          if (conflict) {
            return { block: true, reason: `⛔ El comando escribe ${conflict.path}, reservado por ${conflict.reservation.agentId || conflict.reservation.taskId}.` };
          }
          const res = reserveWorkspaceFiles(cwd, { taskId, agentId: myAgentId, files, cwd });
          if (!res.ok) {
            const r = res.conflict!;
            return { block: true, reason: `⛔ ${r.path} reservado por ${r.reservation.agentId || r.reservation.taskId}.` };
          }
        }
      }
    });

    pi.on("tool_result", async (event: any, ctx: any) => {
      if (event?.isError) return;
      const toolName = String(event?.toolName ?? "").toLowerCase();
      const input = (event?.input ?? {}) as Record<string, any>;
      const cwd = process.env.TRIMEGISTO_WORKSPACE_DIR || ctx?.cwd || process.cwd();
      const taskId = myWorkspaceTaskId();
      let p = "";
      if (toolName === "edit" || toolName === "write") p = String(input.path ?? input.file_path ?? input.filePath ?? "");
      if (!p && (toolName === "bash" || toolName === "powershell")) {
        const paths = extractBashWritePaths(String(input.command ?? ""), cwd);
        p = paths[0] || "";
      }
      if (p) {
        try { recordWorkspaceFileWrite(cwd, { taskId, agentId: myAgentId, path: p, operation: toolName }); } catch { /* ignore */ }
        broadcastWorkspaceChange(cwd, myAgentId, p, toolName);
      }
    });

    // Malformed textual tool calls (local models emitting <tool_call> XML as
    // plain text): steer the agent to retry with a real structured tool call.
    let malformedPending = false;
    let malformedSteers = 0;
    pi.on("message_end", (event: any) => {
      const msg = event?.message;
      if (!msg || msg.role !== "assistant") return;
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const hasRealToolCall = parts.some((c: any) => c && (c.type === "toolCall" || c.type === "tool_use" || c.type === "function_call"));
      const text = parts.filter((c: any) => c && c.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n")
        || (typeof msg.content === "string" ? msg.content : "");
      malformedPending = !hasRealToolCall && looksLikeMalformedToolcall(text);
    });
    pi.on("agent_before_settle", async () => {
      if (!malformedPending || malformedSteers >= 2) return;
      malformedPending = false;
      malformedSteers++;
      return {
        entries: [{
          type: "custom_message",
          customType: "trimegisto-malformed-toolcall",
          content: "Your previous reply contained a malformed textual tool call (<tool_call>/<function=...>) instead of a real tool call. Do NOT print tool-call markup: invoke the actual tool (bash/read/edit/write) with structured arguments, or return a concise final verdict if the task is done.",
          display: false,
        }],
        continue: true,
      };
    });

    pi.on("shutdown", () => {
      try {
        const cwd = process.env.TRIMEGISTO_WORKSPACE_DIR || process.cwd();
        releaseWorkspaceReservations(cwd, { agentId: myAgentId });
      } catch { /* ignore */ }
    });
  }

  // ── Context Polling ────────────────────────────────────

  // Periodically check for context invalidation notifications
  // and inject them as system messages so the agent knows to re-read
  let lastSeenCwd = process.cwd();
  const pollInterval = setInterval(() => {
    try {
      const alerts = pollContextAlerts(myAgentId, lastSeenCwd);
      for (const alert of alerts) {
        pi.sendMessage({
          customType: "trimegisto-alert",
          content: alert.message,
          display: false, // Injected as context, not shown to user
        });
      }
    } catch { /* silent */ }
    // Parent -> agent control messages (steer). Runs while the agent is mid-run
    // so an instruction can land without killing it.
    try { processControls(); } catch { /* silent */ }
  }, 5000);
  // Critical for `pi -p --mode json`: this helper timer must not keep the
  // sub-agent process alive after the print-mode turn has finished. Otherwise
  // the parent never receives `close`, so results are never harvested.
  (pollInterval as any).unref?.();

  // Clean up on extension unload
  if (typeof pi.on === "function") {
    pi.on("shutdown", () => {
      clearInterval(pollInterval);
    });
  }
}
