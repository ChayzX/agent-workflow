// Gemini adapter: runs Google's Antigravity CLI (`agy`) headless. The prompt goes on stdin (with no TTY and no -p,
// agy reads it from there), `--output-format json` prints one result envelope, and `--json-schema` fills
// `structured_output`. `agy usage --json` reports the remaining plan quota without model use. Authentication is the
// operator's own Google sign-in (~/.gemini/antigravity-cli/antigravity-oauth-token).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Clock } from '../core/clock.js';
import type { ProviderConfig } from '../core/config.js';
import { classifyText } from './classify.js';
import { runProcess, runQuick } from './process.js';
import type {
  AuthResult, CapacityProbe, DetectResult, ExecRequest, ExecResult, ProviderAdapter, ProviderCapabilities, RateLimitObservation,
} from './types.js';

/** stderr notice when a tool was auto-denied in headless mode: the run still exits 0, usually with no answer. */
const SOFT_DENY = /auto-denied|cannot prompt for/i;

export class GeminiAdapter implements ProviderAdapter {
  constructor(private cfg: ProviderConfig, private clock: Clock, private baseEnv: Record<string, string>, private quickWrap: (cmd: string, args: string[]) => { cmd: string; args: string[] } = (cmd, args) => ({ cmd, args }),
    /** Provider id and quota bucket prefix: 'gemini'/'gemini-' for Gemini models, 'agy-claude'/'3p-' for Claude models billed to the plan's separate third-party quota. */
    readonly id = 'gemini', private quotaPrefix = 'gemini-') {}

  private quick(args: string[]) { const w = this.quickWrap(this.cfg.command, args); return runQuick(w.cmd, w.args, this.baseEnv); }

  capabilities(): ProviderCapabilities {
    return {
      nonInteractive: true, structuredOutput: 'json-schema', streamingEvents: false, sessionIds: false, resume: false,
      modelSelection: true, reasoningSelection: true, workdirIsolation: true, sandboxModes: ['read-only', 'workspace-write'],
      cancellation: true, authValidation: true, usageLimitDetection: 'message-parse', capacityProbe: 'non-model',
      usageReporting: 'tokens',
    };
  }

  async detect(): Promise<DetectResult> {
    const r = await this.quick(['--version']);
    if (r.spawnError || r.exitCode !== 0) return { installed: false, error: r.spawnError ?? r.stderr.slice(0, 300) };
    return { installed: true, version: r.stdout.trim() };
  }

  /** `agy usage --json` needs a working sign-in and costs no model usage: it doubles as the auth check. */
  private async usage(): Promise<{ ok: boolean; env: GeminiEnvelope | null; detail: string }> {
    const r = await this.quick(['usage', '--json']);
    if (r.spawnError) return { ok: false, env: null, detail: r.spawnError };
    const env = parseEnvelope(r.stdout);
    if (env?.status === 'SUCCESS') return { ok: true, env, detail: 'signed in' };
    return { ok: false, env, detail: (env?.error || r.stderr || r.stdout).trim().split('\n')[0]!.slice(0, 300) || `exit ${r.exitCode}` };
  }

  async checkAuth(): Promise<AuthResult> {
    const u = await this.usage();
    if (u.ok) return { ok: true, method: 'google', detail: u.detail };
    return { ok: false, detail: `${u.detail} (sign in with an interactive \`agy\` as the service user)` };
  }

  async probeCapacity(): Promise<CapacityProbe | null> {
    const u = await this.usage();
    if (!u.ok) return { available: false, windows: [], detail: classifyText(u.detail, this.clock.now()).cls === 'auth' ? 'auth_required' : `probe failed: ${u.detail}` };
    return interpretGeminiUsage(u.env!, this.quotaPrefix);
  }

  buildArgs(req: ExecRequest, schemaPath: string | null): string[] {
    // agy has no read-only mode that still lets the agent run commands (`--mode plan` denies them and the run ends
    // with no answer). Read-only tasks therefore run with all tools only where writes cannot matter: a VM review
    // directory that is re-synced before every read-only task, or a bubblewrap read-only mount.
    // ponytail: refused here (tool_missing parks Gemini for a while) rather than skipped by the router; only reachable
    // with the local backend and agentSandbox="none". Teach the router about sandboxModes if that setup is used.
    if (req.mode === 'read-only' && !req.osReadOnly && !req.disposableWorkdir) throw new Error('read-only tasks need a disposable or read-only working directory for Gemini');
    if (req.mode === 'none') throw new Error('Gemini cannot run tool-less tasks');
    const args = ['--output-format', 'json', '--dangerously-skip-permissions', '--disable-slash-commands'];
    if (schemaPath) args.push('--json-schema', schemaPath);
    if (req.model) args.push('--model', req.model);
    if (req.effort) args.push('--effort', req.effort);
    if (this.cfg.extraArgs?.length) args.push(...this.cfg.extraArgs);
    return args;
  }

  async execute(req: ExecRequest): Promise<ExecResult> {
    const fail = (cls: 'tool_missing' | 'billing_policy', message: string): ExecResult =>
      ({ ok: false, sessionId: null, structured: null, text: '', rateLimits: [], exitCode: null, durationMs: 0, failure: { cls, message } });
    const tmp = mkdtempSync(join(tmpdir(), 'orch-gemini-'));
    const schemaPath = req.outputSchema ? join(tmp, 'schema.json') : null;
    if (schemaPath) writeFileSync(schemaPath, JSON.stringify(req.outputSchema));
    const env = { ...req.env };
    if (!this.cfg.allowApiKeyBilling) { delete env.GEMINI_API_KEY; delete env.GOOGLE_API_KEY; }
    try {
      let built: string[];
      try { built = this.buildArgs(req, schemaPath); } catch (e) { return fail('tool_missing', (e as Error).message); }
      const w = req.wrap ? req.wrap(this.cfg.command, built, [tmp], env) : { cmd: this.cfg.command, args: built };
      const run = await runProcess(w.cmd, w.args, {
        cwd: req.cwd, env: ('env' in w && w.env) || env, stdin: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal, onSpawn: req.onSpawn,
        transcriptPath: req.transcriptPath,
      });
      const envl = parseEnvelope(run.stdout);
      const u = envl?.usage;
      const base: Omit<ExecResult, 'ok'> = {
        sessionId: null, structured: null, text: envl?.response ?? '', rateLimits: [], exitCode: run.exitCode, durationMs: run.durationMs,
        usage: u ? { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cachedTokens: u.cache_read_tokens, model: req.model ?? null } : undefined,
      };
      if (run.spawnError) return { ...base, ok: false, failure: { cls: 'tool_missing', message: run.spawnError } };
      if (run.timedOut) return { ...base, ok: false, failure: { cls: 'timeout', message: `timed out after ${req.timeoutMs}ms` } };
      if (run.aborted) return { ...base, ok: false, failure: { cls: 'interrupted', message: 'cancelled' } };
      if (envl?.status !== 'SUCCESS' || run.exitCode !== 0) {
        const msg = envl?.error || run.stderr.slice(-2000) || `exit ${run.exitCode}`;
        const failure = classifyText(msg, this.clock.now());
        if (failure.cls === 'unknown' && run.signal) { failure.cls = 'killed'; failure.message = `terminated by ${run.signal}`; }
        if (failure.cls === 'usage_limit') base.rateLimits.push({ window: failure.limitKind ?? 'unknown', status: 'rejected', resetsAt: failure.resetAt ?? null });
        return { ...base, ok: false, failure };
      }
      if (req.outputSchema) {
        if (envl.structured_output == null) {
          const denied = SOFT_DENY.test(run.stderr) ? `: ${run.stderr.trim().split('\n').pop()!.slice(0, 300)}` : '';
          return { ...base, ok: false, failure: { cls: 'invalid_output', message: `no structured output${denied}` } };
        }
        base.structured = envl.structured_output;
      } else if (!base.text.trim() && SOFT_DENY.test(run.stderr)) {
        return { ...base, ok: false, failure: { cls: 'invalid_output', message: run.stderr.trim().split('\n').pop()!.slice(0, 300) } };
      }
      return { ...base, ok: true };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

interface GeminiBucket { id?: string; window?: string; remaining_fraction?: number; reset_time?: string }
export interface GeminiEnvelope {
  status?: string; response?: string; error?: string; structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number };
  command?: { data?: { groups?: Array<{ name?: string; buckets?: GeminiBucket[] }> } };
}

/** The envelope is the JSON object on stdout; diagnostics go to stderr. Tolerate stray lines before it. */
export function parseEnvelope(stdout: string): GeminiEnvelope | null {
  const t = stdout.trim();
  for (let i = t.indexOf('{'); i >= 0; i = t.indexOf('\n{', i + 1) + 1 || -1) {
    try { return JSON.parse(t.slice(i)); } catch { /* try the next line that starts an object */ }
  }
  return null;
}

export function interpretGeminiUsage(env: GeminiEnvelope, prefix = 'gemini-'): CapacityProbe {
  const windows: RateLimitObservation[] = [];
  for (const g of env.command?.data?.groups ?? []) {
    for (const b of g.buckets ?? []) {
      // One agy plan has separate quota groups ("gemini-*" for Gemini models, "3p-*" for Claude/GPT) that reuse the same window
      // names. Each provider reads only its own group, or one group's figures would overwrite the other's.
      if (b.id && !b.id.startsWith(prefix)) continue;
      if (typeof b.remaining_fraction !== 'number') continue;
      const used = 1 - b.remaining_fraction;
      const t = b.reset_time ? Date.parse(b.reset_time) : NaN;
      windows.push({
        window: b.window ?? b.id ?? 'unknown', utilization: used, resetsAt: Number.isFinite(t) ? t : null,
        status: b.remaining_fraction <= 0 ? 'rejected' : used >= 0.9 ? 'warning' : 'allowed',
      });
    }
  }
  const rejected = windows.filter((w) => w.status === 'rejected');
  if (!windows.length) return { available: null, windows, detail: 'no quota buckets reported' };
  return { available: !rejected.length, windows, resetAt: rejected.length ? Math.max(...rejected.map((w) => w.resetsAt ?? 0)) || null : null };
}
