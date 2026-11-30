// Deterministic quality gates. Results come only from actual command exit codes and captured
// output; nothing an agent writes can turn a failed gate into a pass. Gate commands are
// treated as untrusted (they come from the plan/repository) and run sandboxed without credentials.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../core/ids.js';
import { redact } from '../core/redact.js';
import type { QualityGate } from '../core/types.js';
import { gateEnv, runSandboxed } from '../security/sandbox.js';
import { scanTree } from '../security/secrets.js';
import type { Ctx } from './ctx.js';
import { assertGatesRunnable, gateBackendKind, GateBackendUnavailableError, gatesRanOk, holdGates } from './gate-backend.js';
import { BATCH_MAX_MS, batchBudgetMs, devvmSupportsBatch, prepareVmSource, runVmBatch, runVmCommand } from '../vm/devvm.js';
import { json } from '../core/db.js';

export interface GateResult { name: string; required: boolean; status: 'pass' | 'fail' | 'error'; exitCode: number | null; durationMs: number; excerpt: string; logPath: string; sandbox: string }
export interface GateSummary { passed: boolean; results: GateResult[]; commit: string }

export const BUILTIN_SECRET_GATE = 'secret-scan';

/** Keep the tail of output (where failures usually are) plus the head for context. */
export function excerpt(out: string, max: number): string {
  const clean = redact(out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
  if (clean.length <= max) return clean;
  const head = clean.slice(0, Math.floor(max * 0.25));
  return `${head}\n[... ${clean.length - max} chars omitted ...]\n${clean.slice(-Math.floor(max * 0.75))}`;
}

export async function runGates(ctx: Ctx, opts: { projectId: string; workItemId: string | null; scope: string; cwd: string; commit: string; gates: QualityGate[]; gitDir?: string }): Promise<GateSummary> {
  const results: GateResult[] = [];
  const logDir = join(ctx.paths.gateLogs, opts.projectId, opts.commit.slice(0, 12));
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const home = join(ctx.paths.home, 'gate-home', opts.projectId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // Throws (nothing recorded) when the configured backend cannot run gates now; callers retry later.
  assertGatesRunnable(ctx);
  const vm = gateBackendKind(ctx.cfg) === 'devvm';
  // Never export credentials to a VM: the exact archive is built once and scanned exhaustively before any export.
  const prepared = vm ? await prepareVmSource({ kind: 'git', cwd: opts.cwd, gitDir: opts.gitDir, commit: opts.commit }) : null;
  const blockExport = !!prepared?.hits.length;
  const record = (g: QualityGate, r: { exitCode: number | null; durationMs: number; sandbox: string }, status: GateResult['status'], out: string, started: number) => {
    const logPath = join(logDir, `${g.name.replace(/[^a-z0-9_.-]/gi, '_')}.log`);
    writeFileSync(logPath, redact(out), { mode: 0o600 });
    results.push({ name: g.name, required: g.required, status, exitCode: r.exitCode, durationMs: r.durationMs, excerpt: excerpt(out, ctx.cfg.limits.maxOutputExcerpt), logPath, sandbox: r.sandbox });
    ctx.db.run(
      `INSERT INTO gate_runs(id, project_id, work_item_id, scope, commit_sha, name, command, required, status, exit_code, duration_ms, output_excerpt, log_path, started_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      newId('gate'), opts.projectId, opts.workItemId, opts.scope, opts.commit, g.name, g.command, g.required ? 1 : 0, status, r.exitCode, r.durationMs,
      results.at(-1)!.excerpt, logPath, started,
    );
  };
  // Optional per-project setup (e.g. `npm ci`), run once before the gates.
  const settings = json<{ gateSetup?: unknown }>(ctx.db.get<{ settings: string }>('SELECT settings FROM projects WHERE id=?', opts.projectId)?.settings, {});
  const setup = typeof settings.gateSetup === 'string' && settings.gateSetup.trim() ? settings.gateSetup.trim() : null;
  try {

  const timeouts = opts.gates.map((g) => ({ command: g.command, timeoutSec: Math.max(1, Math.floor(Number(g.timeout_sec ?? 900)) || 900) }));
  const setupStep = setup ? { command: setup, timeoutSec: 1800 } : null;
  if (prepared && opts.gates.length && batchBudgetMs(timeouts, setupStep) <= BATCH_MAX_MS && await batchSupported(ctx.cfg.vm.command!)) {
    // One VM for all of this commit's gates (unpack and setup once), instead of one VM boot per gate.
    const started = ctx.clock.now();
    ctx.events.emit('gates.step', `${opts.scope} gates on ${opts.commit.slice(0, 8)}: ${opts.gates.length} gate(s)${setup ? ' after setup' : ''} in one VM`, { projectId: opts.projectId });
    const b = await runVmBatch(ctx.cfg.vm.command!, prepared, timeouts, setupStep, ctx.cfg.security.gateNetwork, ctx.cfg.vm.gate);
    // The commit's own code can crash its VM. A drop is blamed on the commit only when it repeats for the same scope
    // and commit within 6 h while the host completed another batch in between (the host itself is fine); otherwise it
    // is an outage (hold and retry). Any batch that returns results clears the record.
    const dropKey = `batchdrop:${opts.scope}:${opts.commit}`;
    if (b.lostMidway) {
      const prev = json<{ n?: number; first?: number }>(ctx.db.meta(dropKey), {});
      const now = ctx.clock.now();
      const fresh = !prev.first || now - prev.first > 6 * 3600_000;
      const okSince = Number(ctx.db.meta('batch_ok_at') ?? 0) > (prev.first ?? Infinity);
      const n = fresh ? 1 : (prev.n ?? 1) + 1;
      ctx.db.setMeta(dropKey, JSON.stringify({ n, first: fresh ? now : prev.first }));
      // Four drops are the commit's even if no other batch ran meanwhile (one active commit must not hold forever).
      if (n < 2 || (!okSince && n < 4)) {
        const reason = 'gate batch: the VM connection was lost while the gates ran; retrying';
        holdGates(ctx, reason);
        throw new GateBackendUnavailableError(reason);
      }
      b.spawnError = `the VM connection was lost ${n} times while this commit's gates ran, while other batches completed (the commit may crash its VM, e.g. out of memory)`;
    } else if (!b.unavailable) {
      ctx.db.run('DELETE FROM meta WHERE key=?', dropKey);
      // Only a batch that really ran in a VM shows the host is healthy (not a secret-scan block or a failed devvm call).
      if (b.unpack !== null) ctx.db.setMeta('batch_ok_at', String(ctx.clock.now()));
    }
    if (b.unavailable) {
      const reason = `gate batch: ${b.stderr.trim().split('\n').filter((l) => /devvm|ssh|unavailable/i.test(l)).slice(-2).join(' ') || 'devvm did not run the batch'}`;
      holdGates(ctx, reason);
      throw new GateBackendUnavailableError(reason);
    }
    if (setup && b.setup) writeFileSync(join(logDir, 'gate-setup.log'), redact(`$ ${setup}\n${b.setup.output}${b.setup.timedOut ? '\n[timed out]' : ''}`), { mode: 0o600 });
    const why = b.spawnError ?? (b.unpack !== 0 ? `the VM could not unpack the source (exit ${b.unpack})` : null);
    // A failing setup (e.g. npm ci on a broken lockfile) is the commit's own failure, as on the per-gate path.
    const setupFailed = !why && setup && b.setup && b.setup.exitCode !== 0
      ? `setup \`${setup}\` ${b.setup.timedOut ? 'timed out' : `exited ${b.setup.exitCode}`} (see gate-setup.log): gate not run` : null;
    const per = Math.round(b.durationMs / opts.gates.length);
    opts.gates.forEach((g, i) => {
      const st = b.steps[i];
      if (setupFailed) { record(g, { exitCode: b.setup!.exitCode, durationMs: 0, sandbox: 'devvm' }, 'fail', `$ ${g.command}\n${setupFailed}`, started); return; }
      if (!st || why) { record(g, { exitCode: null, durationMs: 0, sandbox: 'devvm' }, 'error', `$ ${g.command}\n[spawn error] ${why ?? 'the gate did not run'}`, started); return; }
      const out = `$ ${g.command}\n${st.output}${st.timedOut ? '\n[timed out]' : ''}`;
      record(g, { exitCode: st.exitCode, durationMs: per, sandbox: 'devvm' }, st.timedOut ? 'error' : st.exitCode === 0 ? 'pass' : 'fail', out, started);
    });
  } else for (const g of opts.gates) {
    const started = ctx.clock.now();
    ctx.events.emit('gates.step', `${opts.scope} gate ${g.name} started on ${opts.commit.slice(0, 8)}`, { projectId: opts.projectId });
    const timeoutMs = (g.timeout_sec ?? 900) * 1000;
    // One VM (or sandbox) per gate: setup runs in each. Braces keep a '#' or trailing '&' in setup from eating the gate.
    const cmd = setup ? `{ ${setup}\n} && { ${g.command}\n}` : g.command;
    const r = prepared ? await runVmCommand(ctx.cfg.vm.command!, prepared, cmd, ctx.cfg.security.gateNetwork, timeoutMs, ctx.cfg.vm.gate)
      : await runSandboxed(
      ctx.cfg,
      { cwd: opts.cwd, writable: [opts.cwd, home], readOnly: opts.gitDir ? [opts.gitDir] : [], hide: [ctx.paths.home], network: ctx.cfg.security.gateNetwork, readOnlyLast: [join(opts.cwd, '.git')] },
      cmd,
      gateEnv(ctx.cfg, home),
      timeoutMs,
    );
    if (vm && 'unavailable' in r && r.unavailable) {
      // The VM never ran (or lost) the command: this is not a gate result. Wait and retry; never run it here.
      const reason = `${g.name}: ${(r.spawnError ?? r.stderr).trim().split('\n').filter((l) => /devvm|ssh|unavailable/i.test(l)).slice(-2).join(' ') || `devvm exited ${r.exitCode}`}`;
      holdGates(ctx, reason);
      throw new GateBackendUnavailableError(reason);
    }
    const out = `$ ${g.command}\n${r.stdout}\n${r.stderr}${r.timedOut ? '\n[timed out]' : ''}${r.spawnError ? `\n[spawn error] ${r.spawnError}` : ''}`;
    record(g, r, r.spawnError || r.timedOut ? 'error' : r.exitCode === 0 ? 'pass' : 'fail', out, started);
  }
  } finally { prepared?.dispose(); }

  // Built-in, always-required secret scan of the tree (with the VM backend: of exactly what was exported).
  const t0 = Date.now();
  const hits = prepared ? prepared.hits : scanTree(opts.cwd);
  const secretOut = hits.length ? hits.map((h) => `${h.path}:${h.line} ${h.rule} ${h.excerpt}`).join('\n') : 'no secrets detected';
  const secretLog = join(logDir, `${BUILTIN_SECRET_GATE}.log`);
  writeFileSync(secretLog, secretOut, { mode: 0o600 });
  results.push({ name: BUILTIN_SECRET_GATE, required: true, status: hits.length ? 'fail' : 'pass', exitCode: hits.length ? 1 : 0, durationMs: Date.now() - t0, excerpt: secretOut.slice(0, 2000), logPath: secretLog, sandbox: 'builtin' });
  ctx.db.run(
    `INSERT INTO gate_runs(id, project_id, work_item_id, scope, commit_sha, name, command, required, status, exit_code, duration_ms, output_excerpt, log_path, started_at)
     VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?,?)`,
    newId('gate'), opts.projectId, opts.workItemId, opts.scope, opts.commit, BUILTIN_SECRET_GATE, 'builtin:secret-scan', hits.length ? 'fail' : 'pass', hits.length ? 1 : 0,
    Date.now() - t0, secretOut.slice(0, 2000), secretLog, ctx.clock.now(),
  );

  if (vm && !blockExport) gatesRanOk(ctx);
  const passed = results.every((r) => !r.required || r.status === 'pass');
  ctx.events.emit('gates.completed', `${opts.scope} gates on ${opts.commit.slice(0, 8)}: ${passed ? 'PASS' : 'FAIL'} (${results.map((r) => `${r.name}=${r.status}`).join(', ')})`, { projectId: opts.projectId, level: passed ? 'info' : 'warn' });
  return { passed, results, commit: opts.commit };
}

/** Latest recorded results for a commit (evidence for audits and release). */
export function gateEvidence(ctx: Ctx, projectId: string, commit: string): Array<{ name: string; status: string; required: number; exit_code: number | null; command: string }> {
  return ctx.db.all(
    `SELECT g.name, g.status, g.required, g.exit_code, g.command FROM gate_runs g
     WHERE g.project_id=? AND g.commit_sha=? AND g.started_at = (SELECT MAX(started_at) FROM gate_runs x WHERE x.project_id=g.project_id AND x.commit_sha=g.commit_sha AND x.name=g.name)
     ORDER BY g.name`,
    projectId, commit,
  );
}

export function failedGateText(s: GateSummary): string {
  return s.results.filter((r) => r.status !== 'pass' && r.required).map((r) => `### Gate "${r.name}" ${r.status} (exit ${r.exitCode})\n\`\`\`\n${r.excerpt}\n\`\`\``).join('\n\n');
}

let batchCache: { exe: string; ok: boolean; at: number } | null = null;
/** Tests only: forget the cached gate-batch capability (a test swaps the devvm copy). */
export const batchSupportForTests = { reset(): void { batchCache = null; } };
/** Whether the installed devvm has gate-batch (checked once per executable path; older copies keep one VM per gate). */
async function batchSupported(exe: string): Promise<boolean> {
  // Re-checked every 10 minutes, so an upgraded or downgraded devvm is noticed without a restart.
  if (batchCache?.exe !== exe || Date.now() - batchCache.at > 10 * 60_000) batchCache = { exe, ok: await devvmSupportsBatch(exe).catch(() => false), at: Date.now() };
  return batchCache.ok;
}
