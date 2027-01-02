/**
 * Trimegisto - Workspace coordination registry
 *
 * The old task registry was per-process, in-memory, 5-minute TTL and prose-only.
 * That let a long-lived session spawn the same task in batch 11 and again in
 * batch 12, let two parallel pi sessions edit the same EX manifest, and let
 * queued tasks collide with running ones.
 *
 * This module is the shared, workspace-scoped source of truth:
 *   - keyed by the repository/workspace root (not by pi PID), so separate pi
 *     sessions and nested sub-agents see the same tasks and file reservations;
 *   - persists tasks with structured targets (EX-XXX, file paths) and state
 *     (queued / running / done / error / killed);
 *   - persists file reservations with a lease and owner PID (cross-batch);
 *   - records claims (key -> value) and file writes so contradictions and
 *     overwrites become visible instead of silent.
 *
 * All filesystem operations are best-effort from the callers' point of view:
 * helpers never throw on corrupt state (they reset to a clean registry).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type WorkspaceTaskStatus =
  | "queued" | "running" | "done" | "error" | "killed" | "verify_failed";

export interface WorkspaceTask {
  id: string;
  key: string;
  task: string;
  targetIds: string[];
  writes: string[];
  tier: string;
  status: WorkspaceTaskStatus;
  agentId?: string;
  pid?: number;
  parentId?: string;
  batchId?: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  leaseUntil?: number;
  verify?: string;
  verifyFailed?: boolean;
  verdict?: string;
}

export interface WorkspaceReservation {
  path: string;
  taskId: string;
  agentId?: string;
  pid?: number;
  since: number;
  leaseUntil: number;
}

export interface WorkspaceClaim {
  id: string;
  taskId: string;
  agentId?: string;
  key: string;
  value: string;
  ts: number;
}

export interface WorkspaceConflict {
  id: string;
  type: "claim" | "file";
  key: string;
  a: { taskId: string; agentId?: string; value: string };
  b: { taskId: string; agentId?: string; value: string };
  ts: number;
}

export interface WorkspaceFileWrite {
  path: string;
  taskId: string;
  agentId?: string;
  operation: string;
  ts: number;
}

export interface WorkspaceState {
  version: 1;
  workspace: string;
  root: string;
  updatedAt: number;
  tasks: WorkspaceTask[];
  reservations: WorkspaceReservation[];
  claims: WorkspaceClaim[];
  conflicts: WorkspaceConflict[];
  fileWrites: WorkspaceFileWrite[];
}

const DEFAULT_LEASE_MS = 10 * 60_000;
const TASK_RETENTION_MS = 24 * 60 * 60_000;
const DONE_DEDUPE_WINDOW_MS = 6 * 60 * 60_000;

let baseDirOverride: string | null = null;

/** Test hook: point the registry at a temp directory. Pass null to restore. */
export function setWorkspaceBaseDir(dir: string | null): void {
  baseDirOverride = dir;
}

function agentBaseDir(): string {
  if (baseDirOverride) return baseDirOverride;
  return process.env.PI_CODING_AGENT_DIR
    ? path.join(process.env.PI_CODING_AGENT_DIR, "trimegisto")
    : path.join(os.homedir(), ".pi", "agent", "trimegisto");
}

/** Walk up from cwd to find the enclosing git repo root; fall back to cwd. */
export function findWorkspaceRoot(cwd: string): string {
  let cur = path.resolve(cwd || process.cwd());
  try {
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch { /* ignore */ }
  return path.resolve(cwd || process.cwd());
}

function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function workspaceKeyOf(cwd: string): string {
  const root = findWorkspaceRoot(cwd);
  return `${path.basename(root).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "ws"}-${hashString(root)}`;
}

export function getWorkspaceDir(cwd: string): string {
  const ws = workspaceKeyOf(cwd);
  return path.join(agentBaseDir(), "workspaces", ws);
}

/** Shared notes read/write dir for context sharing across sessions in this repo. */
export function getWorkspaceNotesDir(cwd: string): string {
  const dir = path.join(getWorkspaceDir(cwd), "notes");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

export function getWorkspaceNotificationsDir(cwd: string): string {
  const dir = path.join(getWorkspaceDir(cwd), "notifications");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

function registryPath(cwd: string): string {
  const dir = getWorkspaceDir(cwd);
  return path.join(dir, "registry.json");
}

function emptyState(cwd: string): WorkspaceState {
  const root = findWorkspaceRoot(cwd);
  return {
    version: 1,
    workspace: workspaceKeyOf(cwd),
    root,
    updatedAt: Date.now(),
    tasks: [],
    reservations: [],
    claims: [],
    conflicts: [],
    fileWrites: [],
  };
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isFinite(pid)) return true; // unknown owner: keep until lease expires
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function taskIsActive(t: WorkspaceTask, now: number): boolean {
  if (t.status === "queued" || t.status === "running") return true;
  return false;
}

function pruneState(state: WorkspaceState, now: number = Date.now()): void {
  state.tasks = state.tasks.filter((t) => {
    const deadOwner = !pidAlive(t.pid);
    if ((t.status === "queued" || t.status === "running") && deadOwner) {
      t.status = "killed";
      t.completedAt = now;
      t.updatedAt = now;
    }
    const old = t.completedAt !== undefined && now - t.completedAt > TASK_RETENTION_MS;
    return !old;
  });
  state.reservations = state.reservations.filter((r) => r.leaseUntil > now && pidAlive(r.pid));
  // Expire active tasks whose lease was not renewed (heartbeat stops when the
  // owning extension reloads/exits, even if the OS pid is still alive).
  for (const t of state.tasks) {
    if ((t.status === "queued" || t.status === "running") && t.leaseUntil !== undefined && t.leaseUntil <= now) {
      t.status = "killed";
      t.completedAt = now;
      t.updatedAt = now;
      state.reservations = state.reservations.filter(r => r.taskId !== t.id);
    }
  }
  state.fileWrites = state.fileWrites.filter((w) => now - w.ts <= TASK_RETENTION_MS);
  if (state.conflicts.length > 200) state.conflicts = state.conflicts.slice(-200);
  if (state.claims.length > 500) state.claims = state.claims.slice(-500);
  if (state.fileWrites.length > 1000) state.fileWrites = state.fileWrites.slice(-1000);
}

function readState(cwd: string): WorkspaceState {
  const p = registryPath(cwd);
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as WorkspaceState;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.tasks)) return emptyState(cwd);
    if (!Array.isArray(raw.reservations)) raw.reservations = [];
    if (!Array.isArray(raw.claims)) raw.claims = [];
    if (!Array.isArray(raw.conflicts)) raw.conflicts = [];
    if (!Array.isArray(raw.fileWrites)) raw.fileWrites = [];
    return raw;
  } catch {
    return emptyState(cwd);
  }
}

function writeState(cwd: string, state: WorkspaceState): void {
  state.updatedAt = Date.now();
  const p = registryPath(cwd);
  const dir = path.dirname(p);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** Simple cross-process mutex around registry updates (stale lock cleaned). */
function withRegistryLock<T>(cwd: string, fn: (state: WorkspaceState) => T): T {
  const dir = getWorkspaceDir(cwd);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const lock = path.join(dir, "registry.lock");
  const deadline = Date.now() + 5000;
  let fd: number | null = null;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      break;
    } catch {
      // stale lock > 10s or dead owner -> remove
      try {
        const st = fs.statSync(lock);
        const info = JSON.parse(fs.readFileSync(lock, "utf-8"));
        if (Date.now() - st.mtimeMs > 10_000 || !pidAlive(info?.pid)) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch { /* ignore */ }
      // tiny sync backoff (no async API in this sync module)
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) { /* spin */ }
    }
  }
  try {
    const state = readState(cwd);
    pruneState(state);
    const result = fn(state);
    writeState(cwd, state);
    return result;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

// ── Pure structured target extraction ───────────────────────

/** Canonical EX ids: EX-069-math-math-500 -> EX-069. */
export function extractTargetIds(task: string): string[] {
  const ids = new Set<string>();
  const re = /\b([A-Z]{2,8})[-_](\d{1,4})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(task ?? ""))) !== null) {
    ids.add(`${m[1].toUpperCase()}-${String(Number(m[2])).padStart(3, "0")}`);
  }
  return [...ids].sort();
}

const PATH_TOKEN_RE = /(?:^|[\s`"'(),;:])((?:(?:\.{0,2}\/)?[\w.@*+-]+\/)*[\w.@*+-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|jsonl|ya?ml|md|mdx|txt|csv|toml|sh|html|css|svg|png|jpg|jpeg|webp|pdf))(?=$|[\s`"'(),;:.!?])/gi;

function isExistingDirectory(rawPath: string, cwd?: string): boolean {
  try {
    const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd || process.cwd(), rawPath);
    return fs.statSync(abs).isDirectory();
  } catch { return false; }
}

function looksLikeRangeToken(raw: string): boolean {
  // "solutions/01.py..08.py" or "foo..bar" is prose shorthand, not a file.
  return /\.\.[^./\\]/.test(raw) && !raw.startsWith("../");
}

export function extractWritePaths(text: string, cwd?: string): string[] {
  const out = new Set<string>();
  const s = String(text ?? "");
  let m: RegExpExecArray | null;
  PATH_TOKEN_RE.lastIndex = 0;
  while ((m = PATH_TOKEN_RE.exec(s)) !== null) {
    const raw = m[1].replace(/[.,;:]+$/, "");
    if (!raw || /^https?:/i.test(raw)) continue;
    if (looksLikeRangeToken(raw)) continue;
    if (isExistingDirectory(raw, cwd)) continue;
    out.add(raw);
  }
  return [...out].sort();
}

/** Detect an explicit repo path in a task ("repo /path", "repositorio /path"). */
export function extractRepoPathFromTask(task: string): string | undefined {
  const text = String(task ?? "");
  const isRepoRoot = (p: string): boolean => {
    try {
      const abs = path.resolve(p);
      if (!fs.statSync(abs).isDirectory()) return false;
      return fs.existsSync(path.join(abs, ".git")) || fs.existsSync(path.join(abs, "scripts", "build.py"));
    } catch { return false; }
  };
  // 1) explicit "repo /path" hint
  const re = /\b(?:repo|repository|repositorio)\s*:?\s*\(?["'`]?([^\s)"'`]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].replace(/[.,;:]+$/, "");
    if (raw && path.isAbsolute(raw) && isRepoRoot(raw)) return path.resolve(raw);
  }
  // 2) any absolute existing repo root mentioned in prose ("in /path/repo ...")
  const absRe = /(?:^|[\s("'`])(\/[^\s)"'`,;]+)/g;
  while ((m = absRe.exec(text)) !== null) {
    const raw = m[1].replace(/[.,;:]+$/, "");
    if (raw && isRepoRoot(raw)) return path.resolve(raw);
  }
  return undefined;
}

/**
 * Task-derived write paths: only paths that actually look like task output
 * (tests/... or EX globs), never repo roots, read-only scripts/build.py or
 * mention-only docs. Used when the coordinator omitted the `writes` field.
 */
export function inferTaskWritePaths(task: string, cwd?: string): string[] {
  const paths = extractWritePaths(task, cwd);
  const repoRoot = extractRepoPathFromTask(task);
  return paths.filter((p) => {
    const abs = path.isAbsolute(p) ? p : path.resolve(cwd || process.cwd(), p);
    if (repoRoot && abs === repoRoot) return false;
    if (isExistingDirectory(p, cwd)) return false;
    if (/\/scripts\/|\/node_modules\//.test(abs)) return false;
    if (/(?:^|\/)(?:README\.md|package\.json|package-lock\.json)$/i.test(abs)) return false;
    // Keep EX-target outputs (relative or absolute inside tests/EX-*).
    return /(?:^|\/)tests\//i.test(p) || /^tests\//i.test(p);
  });
}

/** Quote/paren-aware split of a shell command on top-level separators. */
function splitShellSegments(cmd: string): string[] {
  const s = String(cmd ?? "");
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote && s[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < s.length) { cur += ch + s[++i]; continue; }
    if (ch === "&" && s[i + 1] === "&") { out.push(cur); cur = ""; i++; continue; }
    if (ch === "|" && s[i + 1] === "|") { out.push(cur); cur = ""; i++; continue; }
    if (ch === ";" || ch === "\n" || ch === "|") { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}

function unquoteToken(tok: string): string {
  let t = String(tok ?? "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) t = t.slice(1, -1);
  return t.replace(/[.,;:]+$/, "");
}

/**
 * Extract files that a shell command actually WRITES (redirects, tee, sed -i,
 * cp/mv destinations, touch/mkdir). Deliberately does NOT treat every path
 * token as a write: `cd repo && grep foo tests/x` is read-only.
 */
export function extractBashWritePaths(command: string, cwd: string): string[] {
  const out = new Set<string>();
  let base = path.resolve(cwd || process.cwd());
  const add = (raw: string) => {
    const clean = unquoteToken(raw);
    if (!clean || clean === "/dev/null" || clean.startsWith("&")) return;
    if (/^https?:/i.test(clean)) return;
    if (looksLikeRangeToken(clean)) return;
    const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(base, clean);
    if (isExistingDirectory(abs)) return;
    out.add(abs);
  };
  // Inline interpreter scripts (python - <<'PY' / python -c / node -e) can
  // write files without any shell redirect (`open(p,'w')`, write_text,
  // yaml.safe_dump, json.dump, writeFileSync). Scan the script for path-like
  // arguments; otherwise the principal can bulk-edit manifests owned by a
  // running agent through a heredoc and bypass reservations.
  const inlineWrite = /\b(?:python[23]?|node)\b[\s\S]*?(?:<<|\s-[ce]\b)/.test(command)
    && /\b(?:open\s*\([^)]*['"][wax]|write_text\s*\(|writeFile(?:Sync)?\s*\(|safe_dump\s*\(|yaml\.dump\s*\(|json\.dump\s*\()/.test(command);
  if (inlineWrite) {
    // Resolve relative script paths against the last `cd` target (without
    // mutating the base used by the segment loop below).
    let scanBase = base;
    for (const seg of splitShellSegments(command)) {
      const cdMatch = seg.match(/^cd\s+(.+)$/);
      if (!cdMatch) continue;
      const raw = unquoteToken(cdMatch[1].split(/\s+/)[0]);
      if (raw) scanBase = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(scanBase, raw);
    }
    let m: RegExpExecArray | null;
    PATH_TOKEN_RE.lastIndex = 0;
    while ((m = PATH_TOKEN_RE.exec(command)) !== null) {
      const raw = m[1].replace(/[.,;:]+$/, "");
      if (!raw || /^https?:/i.test(raw)) continue;
      
      const clean = unquoteToken(raw);
      if (!clean) continue;
      const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(scanBase, clean);
      if (isExistingDirectory(abs)) continue;
      out.add(abs);
    }
  }
  for (const seg of splitShellSegments(command)) {
    // cd changes the base for following segments
    const cdMatch = seg.match(/^cd\s+(.+)$/);
    if (cdMatch) {
      const raw = unquoteToken(cdMatch[1].split(/\s+/)[0]);
      if (raw) base = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
      continue;
    }
    // redirections > / >> (ignore >&, 2>&1, /dev/null)
    let rest = seg;
    const redirRe = /(?:^|[\s\d])>>?\s*([^\s;&|]+)/g;
    let rm: RegExpExecArray | null;
    while ((rm = redirRe.exec(seg)) !== null) add(rm[1]);
    rest = seg.replace(redirRe, " ");
    // tee [ -a ] files
    if (/\btee\b/.test(rest)) {
      const m = rest.match(/\btee\b(.*)$/);
      if (m) for (const tok of m[1].split(/\s+/)) if (tok && !tok.startsWith("-")) add(tok);
    }
    // sed -i / perl -i (the file arguments after the script)
    if (/\bsed\b[^|;&]*\s-i\b/.test(rest) || /\bperl\b[^|;&]*\s-i\b/.test(rest)) {
      const toks = rest.split(/\s+/);
      for (let i = 1; i < toks.length; i++) {
        const t = unquoteToken(toks[i]);
        if (!t || t.startsWith("-") || t.includes("/") === false && !/\./.test(t)) continue;
        if (t.startsWith("-i")) continue;
        add(t);
      }
    }
    // cp/mv/install destination (last arg); touch/mkdir/rm operands
    const tok = rest.match(/^\s*(?:sudo\s+)?(cp|mv|install|touch|mkdir|rm)\b(.*)$/);
    if (tok) {
      const args = tok[2].split(/\s+/).map(unquoteToken).filter(t => t && !t.startsWith("-"));
      if (tok[1] === "cp" || tok[1] === "mv" || tok[1] === "install") {
        if (args.length >= 2) add(args[args.length - 1]);
      } else if (tok[1] === "touch" || tok[1] === "mkdir" || tok[1] === "rm") {
        for (const a of args) add(a);
      }
    }
  }
  return [...out].sort();
}

/** Workspace roots touched by a shell command (cwd + cd targets + absolute paths). */
export function workspaceRootsForCommand(command: string, cwd: string): string[] {
  const roots = new Set<string>();
  let base = path.resolve(cwd || process.cwd());
  roots.add(findWorkspaceRoot(base));
  for (const seg of splitShellSegments(command)) {
    const cd = seg.match(/^cd\s+(.+)$/);
    if (cd) {
      const raw = unquoteToken(cd[1].split(/\s+/)[0]);
      if (raw) {
        base = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
        roots.add(findWorkspaceRoot(base));
      }
      continue;
    }
    for (const m of seg.matchAll(/\/[^\s"'`;&|]+/g)) {
      const p = unquoteToken(m[0]);
      if (!p || p === "/dev/null") continue;
      try {
        const root = findWorkspaceRoot(p);
        if (root) roots.add(root);
      } catch { /* ignore */ }
    }
  }
  return [...roots];
}

function normalizeTextForDedupe(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function wordsOf(text: string): Set<string> {
  return new Set(normalizeTextForDedupe(text).split(" ").filter(w => w.length >= 3 && !["the","and","for","with","from","into","this","that","task","file","write","complete","update","replace"].includes(w)));
}

function wordJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Stable key for a task: structured targets first, then explicit paths, then text. */
export function taskKey(task: string, targetIds?: string[], writes?: string[]): string {
  const ids = (targetIds && targetIds.length ? targetIds : extractTargetIds(task)).slice().sort();
  if (ids.length > 0) return `t:${ids.join(",")}`;
  const paths = (writes && writes.length ? writes : extractWritePaths(task)).map(p => p.toLowerCase()).sort();
  if (paths.length > 0) return `w:${paths.join(",")}`;
  return `x:${normalizeTextForDedupe(task).slice(0, 240)}`;
}

/**
 * Structured duplicate decision. Same EX target => duplicate; disjoint EX
 * targets => never duplicate (so "EX-001 template" vs "EX-002 template" do
 * not collapse); otherwise compare explicit paths or text similarity.
 */
export function tasksAreStructuredDuplicates(a: Pick<WorkspaceTask, "task" | "targetIds" | "writes">, b: Pick<WorkspaceTask, "task" | "targetIds" | "writes">): { duplicate: boolean; reason?: string; similarity?: number } {
  const ai = (a.targetIds || []).map(x => x.toUpperCase()).sort();
  const bi = (b.targetIds || []).map(x => x.toUpperCase()).sort();
  if (ai.length > 0 && bi.length > 0) {
    const shared = ai.filter(x => bi.includes(x));
    if (shared.length > 0) return { duplicate: true, reason: `same target ${shared.join(",")}`, similarity: 1 };
    return { duplicate: false };
  }
  const aw = (a.writes || []).map(x => x.toLowerCase()).sort();
  const bw = (b.writes || []).map(x => x.toLowerCase()).sort();
  if (aw.length > 0 && bw.length > 0) {
    const shared = aw.filter(x => bw.includes(x));
    if (shared.length > 0) return { duplicate: true, reason: `same write path ${shared[0]}`, similarity: 1 };
  }
  const normA = normalizeTextForDedupe(a.task);
  const normB = normalizeTextForDedupe(b.task);
  if (normA && normA === normB) return { duplicate: true, reason: "identical task text", similarity: 1 };
  const sim = wordJaccard(wordsOf(a.task), wordsOf(b.task));
  if (sim >= 0.82) return { duplicate: true, reason: "near-identical task text", similarity: sim };
  return { duplicate: false, similarity: sim };
}

// ── Public registry API ─────────────────────────────────────

export interface RegisterTaskInput {
  task: string;
  tier?: string;
  agentId?: string;
  parentId?: string;
  batchId?: string;
  cwd?: string;
  writes?: string[];
  verify?: string;
  status?: WorkspaceTaskStatus;
  leaseMs?: number;
  /** Skip duplicate detection (diversity/sequential/retry of failed work). */
  allowDuplicate?: boolean;
  /** Existing task ids that must not count as duplicates (e.g. the parent task). */
  excludeTaskIds?: string[];
}

export interface RegisterTaskResult {
  task: WorkspaceTask;
  duplicate?: { existing: WorkspaceTask; reason: string; similarity?: number };
}

export function registerWorkspaceTask(cwd: string, input: RegisterTaskInput): RegisterTaskResult {
  const taskCwd = path.resolve(input.cwd || cwd || process.cwd());
  const targetIds = extractTargetIds(input.task);
  const inferredWrites = input.writes && input.writes.length ? input.writes : extractWritePaths(input.task);
  const key = taskKey(input.task, targetIds, inferredWrites);
  const now = Date.now();
  return withRegistryLock(taskCwd, (state) => {
    if (!input.allowDuplicate) {
      for (const existing of state.tasks) {
        if (input.excludeTaskIds && input.excludeTaskIds.includes(existing.id)) continue;
        const active = taskIsActive(existing, now);
        const recentDone = existing.status === "done" && !existing.verifyFailed &&
          (existing.completedAt ?? existing.updatedAt) > now - DONE_DEDUPE_WINDOW_MS;
        if (!active && !recentDone) continue;
        if (existing.key === key) {
          return { task: existing, duplicate: { existing, reason: "same structured key", similarity: 1 } };
        }
        const dup = tasksAreStructuredDuplicates(
          { task: existing.task, targetIds: existing.targetIds, writes: existing.writes },
          { task: input.task, targetIds, writes: inferredWrites },
        );
        if (dup.duplicate) {
          return { task: existing, duplicate: { existing, reason: dup.reason || "duplicate", similarity: dup.similarity } };
        }
      }
    }
    const entry: WorkspaceTask = {
      id: `ws-${now}-${Math.random().toString(36).slice(2, 8)}`,
      key,
      task: String(input.task ?? ""),
      targetIds,
      writes: inferredWrites,
      tier: input.tier || "active",
      status: input.status || "queued",
      agentId: input.agentId,
      pid: process.pid,
      parentId: input.parentId,
      batchId: input.batchId,
      cwd: taskCwd,
      createdAt: now,
      updatedAt: now,
      leaseUntil: now + (input.leaseMs ?? DEFAULT_LEASE_MS),
      verify: input.verify,
    };
    state.tasks.push(entry);
    return { task: entry };
  });
}

export function findWorkspaceDuplicate(cwd: string, input: Pick<RegisterTaskInput, "task" | "writes" | "cwd"> & { excludeTaskId?: string; excludeTaskIds?: string[] }): { existing: WorkspaceTask; reason: string; similarity?: number } | null {
  const taskCwd = path.resolve(input.cwd || cwd || process.cwd());
  const targetIds = extractTargetIds(input.task);
  const writes = input.writes && input.writes.length ? input.writes : extractWritePaths(input.task);
  const key = taskKey(input.task, targetIds, writes);
  const now = Date.now();
  const state = readState(taskCwd);
  pruneState(state, now);
  for (const existing of state.tasks) {
    if (input.excludeTaskId && existing.id === input.excludeTaskId) continue;
    if (input.excludeTaskIds && input.excludeTaskIds.includes(existing.id)) continue;
    const active = taskIsActive(existing, now);
    const recentDone = existing.status === "done" && !existing.verifyFailed &&
      (existing.completedAt ?? existing.updatedAt) > now - DONE_DEDUPE_WINDOW_MS;
    if (!active && !recentDone) continue;
    if (existing.key === key) return { existing, reason: "same structured key", similarity: 1 };
    const dup = tasksAreStructuredDuplicates(
      { task: existing.task, targetIds: existing.targetIds, writes: existing.writes },
      { task: input.task, targetIds, writes },
    );
    if (dup.duplicate) return { existing, reason: dup.reason || "duplicate", similarity: dup.similarity };
  }
  return null;
}

export function updateWorkspaceTask(cwd: string, id: string, patch: Partial<WorkspaceTask>): WorkspaceTask | null {
  return withRegistryLock(path.resolve(cwd || process.cwd()), (state) => {
    const t = state.tasks.find(x => x.id === id || (patch.agentId && x.agentId === patch.agentId));
    if (!t) return null;
    Object.assign(t, patch, { updatedAt: Date.now() });
    if ((t.status === "done" || t.status === "error" || t.status === "killed" || t.status === "verify_failed") && !t.completedAt) {
      t.completedAt = Date.now();
    }
    if (t.status === "done" && !t.verifyFailed) {
      // keep reservation release to caller
    }
    return t;
  });
}

export function completeWorkspaceTask(cwd: string, id: string, status: WorkspaceTaskStatus, extra: Partial<WorkspaceTask> = {}): WorkspaceTask | null {
  const res = withRegistryLock(path.resolve(cwd || process.cwd()), (state) => {
    const t = state.tasks.find(x => x.id === id) || (extra.agentId ? state.tasks.find(x => x.agentId === extra.agentId) : undefined);
    if (!t) return null;
    t.status = status;
    t.completedAt = Date.now();
    t.updatedAt = Date.now();
    Object.assign(t, extra, { updatedAt: Date.now(), completedAt: t.completedAt });
    if (status === "done" || status === "verify_failed" || status === "error" || status === "killed") {
      // release this task's file reservations on terminal status
      state.reservations = state.reservations.filter(r => r.taskId !== t.id);
    }
    return t;
  });
  return res;
}

export function linkWorkspaceTaskAgent(cwd: string, id: string, agentId: string, pid: number = process.pid): WorkspaceTask | null {
  return updateWorkspaceTask(cwd, id, { agentId, pid, status: "running", leaseUntil: Date.now() + DEFAULT_LEASE_MS });
}

export function listWorkspaceTasks(cwd: string, opts: { activeOnly?: boolean } = {}): WorkspaceTask[] {
  const state = readState(path.resolve(cwd || process.cwd()));
  const now = Date.now();
  pruneState(state, now);
  return opts.activeOnly ? state.tasks.filter(t => taskIsActive(t, now)) : state.tasks.slice();
}

// ── File reservations ───────────────────────────────────────

export function normalizeReservationPath(filePath: string, cwd: string): string {
  const raw = String(filePath ?? "").trim();
  if (!raw) return "";
  if (raw.includes("*")) {
    const base = raw.split("*")[0].replace(/\/+$/, "");
    const abs = path.isAbsolute(base) ? path.resolve(base) : path.resolve(cwd, base || ".");
    return abs.replace(/\/+$/, "") + "/*";
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

function pathsConflict(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const aStar = a.endsWith("/*");
  const bStar = b.endsWith("/*");
  if (aStar && !bStar) {
    const prefix = a.slice(0, -1); // keep trailing slash
    return b.startsWith(prefix);
  }
  if (bStar && !aStar) {
    const prefix = b.slice(0, -1);
    return a.startsWith(prefix);
  }
  if (aStar && bStar) {
    const ap = a.slice(0, -1), bp = b.slice(0, -1);
    return ap.startsWith(bp) || bp.startsWith(ap);
  }
  return false;
}

export interface ReservedFileConflict {
  path: string;
  reservation: WorkspaceReservation;
}

export function findReservationConflict(cwd: string, files: string[], opts: { taskId?: string; agentId?: string; cwd?: string } = {}): ReservedFileConflict | null {
  const base = path.resolve(opts.cwd || cwd || process.cwd());
  const normalized = files.map(f => normalizeReservationPath(f, base)).filter(Boolean);
  if (normalized.length === 0) return null;
  // Check the base workspace AND the enclosing git root of each target file:
  // the main session cwd may be a parent directory while agents edit a nested
  // repository (e.g. repo/tests/repo).
  const roots = new Set<string>([opts.cwd || cwd || process.cwd()]);
  for (const f of normalized) {
    if (f.endsWith("/*")) continue;
    roots.add(findWorkspaceRoot(path.dirname(f)));
  }
  const now = Date.now();
  for (const root of roots) {
    const state = readState(root);
    pruneState(state, now);
    for (const r of state.reservations) {
      if (opts.taskId && r.taskId === opts.taskId) continue;
      if (opts.agentId && r.agentId === opts.agentId) continue;
      for (const f of normalized) {
        if (pathsConflict(f, r.path)) return { path: f, reservation: r };
      }
    }
  }
  return null;
}

export function reserveWorkspaceFiles(cwd: string, input: {
  taskId: string;
  agentId?: string;
  files: string[];
  leaseMs?: number;
  cwd?: string;
}): { ok: boolean; conflict?: ReservedFileConflict; reserved: string[] } {
  const wsCwd = path.resolve(cwd || process.cwd());
  const base = path.resolve(input.cwd || wsCwd);
  const files = input.files.map(f => normalizeReservationPath(f, base)).filter(Boolean);
  if (files.length === 0) return { ok: true, reserved: [] };
  return withRegistryLock(wsCwd, (state) => {
    const now = Date.now();
    for (const r of state.reservations) {
      if (r.taskId === input.taskId) continue;
      if (input.agentId && r.agentId === input.agentId) continue;
      for (const f of files) {
        if (pathsConflict(f, r.path)) return { ok: false, conflict: { path: f, reservation: r }, reserved: [] };
      }
    }
    const lease = input.leaseMs ?? DEFAULT_LEASE_MS;
    for (const f of files) {
      const existing = state.reservations.find(r => r.path === f && r.taskId === input.taskId);
      if (existing) {
        existing.leaseUntil = now + lease;
        existing.pid = process.pid;
        if (input.agentId) existing.agentId = input.agentId;
      } else {
        state.reservations.push({ path: f, taskId: input.taskId, agentId: input.agentId, pid: process.pid, since: now, leaseUntil: now + lease });
      }
    }
    return { ok: true, reserved: files };
  });
}

export function renewWorkspaceLease(cwd: string, match: { taskId?: string; agentId?: string }, leaseMs: number = DEFAULT_LEASE_MS): number {
  return withRegistryLock(path.resolve(cwd || process.cwd()), (state) => {
    const now = Date.now();
    let n = 0;
    for (const r of state.reservations) {
      if ((match.taskId && r.taskId === match.taskId) || (match.agentId && r.agentId === match.agentId)) {
        r.leaseUntil = now + leaseMs; n++;
      }
    }
    for (const t of state.tasks) {
      if ((match.taskId && t.id === match.taskId) || (match.agentId && t.agentId === match.agentId)) {
        t.leaseUntil = now + leaseMs; n++;
      }
    }
    return n;
  });
}

export function releaseWorkspaceReservations(cwd: string, match: { taskId?: string; agentId?: string }): number {
  return withRegistryLock(path.resolve(cwd || process.cwd()), (state) => {
    const before = state.reservations.length;
    state.reservations = state.reservations.filter(r => {
      if (match.taskId && r.taskId === match.taskId) return false;
      if (match.agentId && r.agentId === match.agentId) return false;
      return true;
    });
    return before - state.reservations.length;
  });
}

export function getWorkspaceReservations(cwd: string): WorkspaceReservation[] {
  const state = readState(path.resolve(cwd || process.cwd()));
  pruneState(state, Date.now());
  return state.reservations.slice();
}

// ── Claims / contradictions and file overwrites ─────────────

function normalizeClaimKey(key: string): string {
  return String(key ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeClaimValue(value: string): string {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function publishWorkspaceClaim(cwd: string, input: { taskId: string; agentId?: string; key: string; value: string }): { ok: boolean; claim?: WorkspaceClaim; conflicts: WorkspaceConflict[] } {
  const wsCwd = path.resolve(cwd || process.cwd());
  return withRegistryLock(wsCwd, (state) => {
    const key = normalizeClaimKey(input.key);
    if (!key) return { ok: false, conflicts: [] };
    const value = normalizeClaimValue(input.value);
    const claim: WorkspaceClaim = {
      id: `claim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      taskId: input.taskId,
      agentId: input.agentId,
      key,
      value,
      ts: Date.now(),
    };
    const conflicts: WorkspaceConflict[] = [];
    for (const prev of state.claims) {
      if (prev.key !== key) continue;
      if (prev.taskId === input.taskId && prev.agentId === input.agentId) continue;
      if (prev.value === value) continue;
      const c: WorkspaceConflict = {
        id: `conf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: "claim",
        key,
        a: { taskId: prev.taskId, agentId: prev.agentId, value: prev.value },
        b: { taskId: input.taskId, agentId: input.agentId, value },
        ts: Date.now(),
      };
      state.conflicts.push(c);
      conflicts.push(c);
    }
    // replace own prior claim for same key/task/agent to avoid self-duplication
    state.claims = state.claims.filter(c => !(c.key === key && c.taskId === input.taskId && c.agentId === input.agentId));
    state.claims.push(claim);
    return { ok: true, claim, conflicts };
  });
}

export function recordWorkspaceFileWrite(cwd: string, input: { taskId: string; agentId?: string; path: string; operation?: string }): WorkspaceConflict[] {
  let wsCwd = path.resolve(cwd || process.cwd());
  const p = normalizeReservationPath(input.path, wsCwd);
  if (!p) return [];
  if (!p.endsWith("/*")) {
    try { if (fs.statSync(p).isDirectory()) return []; } catch { /* file may not exist yet */ }
  }
  if (!p.endsWith("/*")) {
    const fileRoot = findWorkspaceRoot(path.dirname(p));
    if (fileRoot && fileRoot !== wsCwd) wsCwd = fileRoot;
  }
  return withRegistryLock(wsCwd, (state) => {
    const conflicts: WorkspaceConflict[] = [];
    for (const prev of state.fileWrites) {
      if (prev.path !== p) continue;
      if (prev.taskId === input.taskId && prev.agentId === input.agentId) continue;
      const c: WorkspaceConflict = {
        id: `conf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: "file",
        key: p,
        a: { taskId: prev.taskId, agentId: prev.agentId, value: prev.operation },
        b: { taskId: input.taskId, agentId: input.agentId, value: input.operation || "write" },
        ts: Date.now(),
      };
      // avoid duplicate conflict entry for the same pair/path within this batch
      const dup = state.conflicts.some(x => x.type === "file" && x.key === p && ((x.a.taskId === c.a.taskId && x.b.taskId === c.b.taskId) || (x.a.taskId === c.b.taskId && x.b.taskId === c.a.taskId)));
      if (!dup) {
        state.conflicts.push(c);
        conflicts.push(c);
      }
    }
    state.fileWrites.push({ path: p, taskId: input.taskId, agentId: input.agentId, operation: input.operation || "write", ts: Date.now() });
    if (state.fileWrites.length > 1000) state.fileWrites = state.fileWrites.slice(-1000);
    return conflicts;
  });
}

export function getWorkspaceConflicts(cwd: string, taskIds?: string[]): WorkspaceConflict[] {
  const state = readState(path.resolve(cwd || process.cwd()));
  pruneState(state, Date.now());
  if (!taskIds || taskIds.length === 0) return state.conflicts.slice();
  const ids = new Set(taskIds);
  return state.conflicts.filter(c => ids.has(c.a.taskId) || ids.has(c.b.taskId));
}

export function getWorkspaceState(cwd: string): WorkspaceState {
  const state = readState(path.resolve(cwd || process.cwd()));
  pruneState(state, Date.now());
  return state;
}

/**
 * On session_start/reload, mark active tasks and reservations owned by this
 * same OS pid as stale: the previous extension instance is gone, so nobody
 * will renew their lease, and with the same pid the dead-owner check cannot
 * see them. Scans every workspace under the shared base directory.
 */
export function cleanupWorkspaceForRestartedPid(pid: number): number {
  let cleaned = 0;
  const root = path.join(agentBaseDir(), "workspaces");
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const regPath = path.join(root, entry.name, "registry.json");
    try {
      const state = JSON.parse(fs.readFileSync(regPath, "utf-8")) as WorkspaceState;
      if (!state || !Array.isArray(state.tasks)) continue;
      let changed = false;
      const now = Date.now();
      const staleIds = new Set<string>();
      for (const t of state.tasks) {
        if (t.pid === pid && (t.status === "queued" || t.status === "running")) {
          t.status = "killed";
          t.completedAt = now;
          t.updatedAt = now;
          staleIds.add(t.id);
          cleaned++;
          changed = true;
        }
      }
      const beforeRes = state.reservations?.length ?? 0;
      if (Array.isArray(state.reservations)) {
        state.reservations = state.reservations.filter(r => !(r.pid === pid || staleIds.has(r.taskId)));
      }
      if ((state.reservations?.length ?? 0) !== beforeRes) changed = true;
      // Drop false legacy conflicts against directories.
      if (Array.isArray(state.conflicts)) {
        const kept = state.conflicts.filter(c => {
          if (c.type !== "file") return true;
          try {
            const abs = path.isAbsolute(c.key) ? c.key : path.resolve(state.root || process.cwd(), c.key);
            return !fs.statSync(abs).isDirectory();
          } catch { return true; }
        });
        if (kept.length !== state.conflicts.length) { state.conflicts = kept; changed = true; }
      }
      if (changed) {
        state.updatedAt = now;
        const tmp = `${regPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, regPath);
      }
    } catch { /* skip corrupt workspace */ }
  }
  return cleaned;
}

export function clearWorkspaceRegistry(cwd: string): void {
  try { fs.rmSync(getWorkspaceDir(cwd), { recursive: true, force: true }); } catch { /* ignore */ }
}
