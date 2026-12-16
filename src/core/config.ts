// Configuration: sensible defaults merged with $ORCH_HOME/config.json.
// Operators never define individual agents, workflows or GitHub field IDs here.
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isIP } from 'node:net';
import type { ProviderId, Complexity } from './types.js';

export interface ProviderConfig {
  enabled: boolean;
  command: string;
  maxConcurrent: number;
  /** Stop dispatching to this provider while any named window is at or above its fraction (e.g. {"five_hour":0.7,"seven_day":0.8}), leaving the rest
   *  of the plan for interactive use. Windows that have already reset are ignored. Unset: no ceiling. */
  maxUtilization?: Record<string, number>;
  /** Claude: start agents without user-level settings, plugins, hooks and skills (default on; false restores them). */
  leanContext?: boolean;
  /** Resume the provider's saved session on retry. Off → a fresh run seeded from checkpoints (much cheaper for long sessions). */
  resume?: boolean;
  timeoutSec: number;
  models: Record<Complexity, string | null> & { escalation?: string | null }; // null → provider default; escalation: last resort only
  effort: Record<Complexity, string | null>;     // claude --effort / codex model_reasoning_effort
  envPassthrough: string[];                       // extra env var names agents may see
  allowApiKeyBilling: boolean;                    // must be explicitly authorized
  maxTurns?: number;
  extraArgs?: string[];
  scenario?: string;                              // simulated provider scenario file
  nativeRetryWaitMs?: number;                     // claude: CLAUDE_CODE_RETRY_WATCHDOG max usage-limit wait
  networkAccess?: boolean;                        // codex: allow network inside workspace-write sandbox
}

export interface Config {
  home: string;
  supervisor: {
    tickMs: number; leaseMs: number; heartbeatMs: number; maxConcurrentAgents: number; maxPerProject: number;
    shutdownGraceMs: number; stallMs: number; minFreeDiskMb: number;
  };
  providers: Record<string, ProviderConfig>;
  routing: { crossProviderReview: boolean; failoverAfterMinutes: number; preferOrder: ProviderId[] };
  recovery: {
    backoffMinutes: number[]; authCheckMinutes: number; capacityProbeMinutes: number; proactiveUtilization: number;
    transientBackoffSec: number[];
  };
  limits: {
    maxPromptChars: number; maxDiffChars: number; maxOutputExcerpt: number; maxDebateRounds: number;
    maxReviewCycles: number; maxMessagesPerTask: number; maxMessageDepth: number; maxRemediationRounds: number;
    maxTaskAttempts: number; maxResultChars: number;
  };
  github: {
    apiUrl: string; graphqlUrl: string; uploadsUrl: string; tokenFile: string | null; allowCreateRepo: boolean;
    allowCreateProject: boolean; allowPublishRelease: boolean; mergeMethod: 'merge' | 'squash' | 'rebase';
    checksTimeoutMin: number; requireChecks: boolean;
  };
  security: {
    allowedRepos: string[]; sandbox: 'auto' | 'bwrap' | 'none'; agentSandbox?: 'auto' | 'bwrap' | 'none'; agentSandboxRelaxFor?: string[]; gateNetwork: boolean;
    /** Where quality-gate and release-verification commands run: bubblewrap here ('local') or throwaway VMs ('devvm'). */
    gateBackend?: 'local' | 'devvm';
    /** Where agent sessions run: confined here ('local') or in throwaway VMs on the gaming PC ('devvm'). */
    agentBackend?: 'local' | 'devvm';
    approvalRequiredFor: string[]; protectedPathGlobs: string[];
  };
  vm: {
    command: string | null;          // absolute path to the trusted devvm executable (deploy/devvm/devvm)
    unavailableRetryMin: number;     // while the VM host is asleep/paused/full, gates wait this long between attempts
    gate: { cpus: number; ramMib: number; diskGib: number };
    /** Implementer VM (one per work item, kept until merge/cancel/block). TTL is renewed while in use. */
    agent: { cpus: number; ramMib: number; diskGib: number; ttlMinutes: number; renewBeforeMin: number };
    /** Per-project VM for read-only tasks (reviews, audits, planning); never shared with an implementer. */
    review: { cpus: number; ramMib: number; diskGib: number };
    warmPool: number;                // spare VMs kept booted while some project has runnable work
    maxLeases: number;               // concurrent agent VMs (the host's own admission limits still apply)
    /** Read-only text tasks run on the control plane with no tools (adapters that support it), not in a VM. Opt-in. */
    localTextTasks: string[];
    egressProxy: string | null;      // http://127.0.0.1:3128 — the proxy as guests see it (their SSH tunnel) and as the controller reaches it
    codexAuthWriteBack: boolean;     // keep Codex's refreshed auth.json from a VM (operator decision; default off)
  };
  egress: {
    listen: string; port: number;    // the allowlist proxy on the control plane (orchestrator egress-proxy)
    allowHosts: string[];            // exact host names, or ".suffix" for a domain and its subdomains
    denyHosts: string[];             // always refused (e.g. Pantry Bot), checked before the allowlist
    denyAddresses: string[];         // IPs/CIDRs refused after DNS, whatever the name (e.g. the operator's Oracle host)
    open: boolean;                   // operator decision: any host/IP/port incl. LAN; only denyHosts/denyAddresses refuse
    allowPorts: number[];
    allowClients: string[];          // source addresses allowed to use the proxy (127.0.0.1: the guests' tunnels); empty = any
    cacheDir: string | null;         // cache for plain-HTTP Debian package downloads (null = <home>/egress-cache)
    cacheMaxMb: number;
  };
  /** Operator notifications. 'agentring' delivers to the operator's phone (messages and capped calls). */
  notify: {
    backend: 'none' | 'fake' | 'agentring';
    timezone: string; quietStart: string; quietEnd: string; callNotBefore: string;
    messageAfterMin: number; callAfterMin: number; minCallGapMin: number;
    backendMessageAfterMin: number; // VM-host outages message only after lasting this long (they usually self-heal)
    messagesPerDay: number; messageSoftCapPct: number;
    callMinutesPerMonth: number; callReserveMin: number; maxCallSeconds: number; callRoundSec: number;
  };
  dashboard: { host: string; port: number; tokenHash: string | null; sessionHours: number; trustProxy?: boolean };
  logging: { level: 'debug' | 'info' | 'warn' | 'error'; maxBytes: number; keep: number };
}

export function defaultHome(): string {
  return resolve(process.env.ORCH_HOME ?? join(homedir(), '.orchestrator'));
}

const baseProvider = (command: string): ProviderConfig => ({
  enabled: true,
  command,
  maxConcurrent: 1,
  timeoutSec: 45 * 60,
  models: { low: null, medium: null, high: null },
  effort: { low: 'low', medium: 'medium', high: 'high' },
  envPassthrough: [],
  allowApiKeyBilling: false,
});

/** Task kinds that need no workspace or tools, and so may run on the control plane (vm.localTextTasks). */
// `answer` is excluded: its prompt asks the agent to inspect the repository, which a tool-less run cannot do.
export const LOCAL_TEXT_KINDS = ['plan', 'debate_propose', 'debate_evaluate', 'debate_rebut', 'debate_final', 'debate_decide'];

export function defaultConfig(home = defaultHome()): Config {
  return {
    home,
    supervisor: {
      tickMs: 2000, leaseMs: 120_000, heartbeatMs: 20_000, maxConcurrentAgents: 2, maxPerProject: 2,
      shutdownGraceMs: 30_000, stallMs: 20 * 60_000, minFreeDiskMb: 1024,
    },
    providers: {
      claude: { ...baseProvider('claude'), models: { low: 'haiku', medium: 'sonnet', high: 'opus' }, maxTurns: 120, nativeRetryWaitMs: 10 * 60_000 },
      codex: { ...baseProvider('codex') },
      gemini: { ...baseProvider('agy'), enabled: false },
      // Claude models through the same Antigravity plan: billed to its separate third-party quota, so it adds capacity beyond
      // the Claude and Gemini limits. The effort level is part of the model name, so --effort is not sent.
      'agy-claude': { ...baseProvider('agy'), enabled: false, models: { low: 'claude-sonnet-5-5-low', medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' }, effort: { low: null, medium: null, high: null } },
      simulated: { ...baseProvider('simulated'), enabled: false },
    },
    routing: { crossProviderReview: true, failoverAfterMinutes: 30, preferOrder: ['codex', 'claude'] },
    recovery: {
      backoffMinutes: [15, 30, 60, 120, 240, 360], authCheckMinutes: 10, capacityProbeMinutes: 15,
      proactiveUtilization: 0.97, transientBackoffSec: [30, 120, 600, 1800],
    },
    limits: {
      maxPromptChars: 60_000, maxDiffChars: 40_000, maxOutputExcerpt: 6_000, maxDebateRounds: 2, maxReviewCycles: 3,
      maxMessagesPerTask: 6, maxMessageDepth: 3, maxRemediationRounds: 4, maxTaskAttempts: 4, maxResultChars: 200_000,
    },
    github: {
      apiUrl: 'https://api.github.com', graphqlUrl: 'https://api.github.com/graphql', uploadsUrl: 'https://uploads.github.com',
      tokenFile: null, allowCreateRepo: false, allowCreateProject: true, allowPublishRelease: false, mergeMethod: 'squash',
      checksTimeoutMin: 60, requireChecks: true,
    },
    security: {
      allowedRepos: [], sandbox: 'auto', agentSandbox: 'auto', gateNetwork: false,
      approvalRequiredFor: ['production_deploy', 'destructive_operation', 'protected_infrastructure', 'unrelated_repository',
        'credential_expansion', 'additional_spending', 'public_publication', 'security_policy_change'],
      protectedPathGlobs: ['.github/workflows/**', '**/.env', '**/*.pem', '**/id_rsa*'],
      gateBackend: 'local',
    },
    vm: {
      command: null, unavailableRetryMin: 5, gate: { cpus: 2, ramMib: 2048, diskGib: 12 },
      agent: { cpus: 4, ramMib: 8192, diskGib: 32, ttlMinutes: 240, renewBeforeMin: 45 },
      review: { cpus: 2, ramMib: 4096, diskGib: 24 },
      warmPool: 1, maxLeases: 4, localTextTasks: [], egressProxy: null, codexAuthWriteBack: false,
    },
    egress: {
      listen: '127.0.0.1', port: 3128, // guests reach it only through the controller's SSH tunnel
      allowHosts: [
        // Provider APIs and sign-in (Claude Code, Codex)
        'api.anthropic.com', 'statsig.anthropic.com', 'chatgpt.com', '.chatgpt.com', 'api.openai.com', 'auth.openai.com',
        // Package registries
        'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'deb.debian.org', 'security.debian.org',
        // Node.js release tarballs: `devvm image-build` installs Node 22 with `n` (Debian 13 ships Node 20, Claude Code needs 22)
        'nodejs.org',
      ],
      denyHosts: [], denyAddresses: [], open: false, allowPorts: [443, 80], allowClients: [], cacheDir: null, cacheMaxMb: 4096,
    },
    notify: {
      backend: 'none', timezone: 'America/Chicago', quietStart: '23:00', quietEnd: '07:00', callNotBefore: '07:15',
      messageAfterMin: 5, backendMessageAfterMin: 30, callAfterMin: 15, minCallGapMin: 15, messagesPerDay: 100, messageSoftCapPct: 80,
      callMinutesPerMonth: 10, callReserveMin: 2, maxCallSeconds: 45, callRoundSec: 60,
    },
    dashboard: { host: '127.0.0.1', port: 7420, tokenHash: null, sessionHours: 12 },
    logging: { level: 'info', maxBytes: 10 * 1024 * 1024, keep: 5 },
  };
}

function deepMerge<T>(base: T, over: unknown): T {
  if (over === undefined || over === null) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over as T;
  if (typeof over !== 'object' || Array.isArray(over)) return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export function configPath(home: string): string {
  return join(home, 'config.json');
}

export function loadConfig(home = defaultHome()): Config {
  const base = defaultConfig(home);
  const p = configPath(home);
  if (!existsSync(p)) return base;
  const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<Config>;
  const cfg = deepMerge(base, { ...raw, home });
  for (const [name, pc] of Object.entries(cfg.providers)) {
    if (!(name in base.providers)) cfg.providers[name] = deepMerge(baseProvider(pc.command ?? name), pc);
  }
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: Config): void {
  const errs: string[] = [];
  const pos = (v: number, n: string) => { if (!(Number.isFinite(v) && v > 0)) errs.push(`${n} must be > 0`); };
  pos(cfg.supervisor.tickMs, 'supervisor.tickMs');
  pos(cfg.supervisor.leaseMs, 'supervisor.leaseMs');
  pos(cfg.supervisor.maxConcurrentAgents, 'supervisor.maxConcurrentAgents');
  if (cfg.supervisor.heartbeatMs * 2 > cfg.supervisor.leaseMs) errs.push('supervisor.heartbeatMs must be < leaseMs/2');
  for (const [id, pc] of Object.entries(cfg.providers)) for (const [w, v] of Object.entries(pc.maxUtilization ?? {})) if (!(typeof v === 'number' && v > 0 && v <= 1)) errs.push(`providers.${id}.maxUtilization.${w} must be a fraction in (0, 1]`);
  for (const [id, pc] of Object.entries(cfg.providers)) if (pc.resume !== undefined && typeof pc.resume !== 'boolean') errs.push(`providers.${id}.resume must be true or false`);
  if (cfg.limits.maxDebateRounds > 4) errs.push('limits.maxDebateRounds must be <= 4');
  for (const [id, pc] of Object.entries(cfg.providers)) {
    const e = pc?.models?.escalation;
    if (e !== undefined && e !== null && !(typeof e === 'string' && e.trim())) errs.push(`providers.${id}.models.escalation must be a model name or null`);
  }
  if (!/^(127\.0\.0\.1|localhost|::1)$/.test(cfg.dashboard.host) && !cfg.dashboard.tokenHash)
    errs.push('dashboard bound to non-loopback host requires an access token (run: orchestrator setup)');
  for (const [n, p] of Object.entries(cfg.providers)) {
    if (p.maxConcurrent < 0) errs.push(`providers.${n}.maxConcurrent must be >= 0`);
  }
  if ('devVmGateCommand' in (cfg.security as Record<string, unknown>))
    errs.push('security.devVmGateCommand was replaced: set security.gateBackend to "devvm" and vm.command to the devvm path');
  const gb = cfg.security.gateBackend ?? 'local';
  if (gb !== 'local' && gb !== 'devvm') errs.push('security.gateBackend must be "local" or "devvm"');
  if (gb === 'devvm' && !(typeof cfg.vm.command === 'string' && cfg.vm.command.startsWith('/')))
    errs.push('security.gateBackend "devvm" requires vm.command (absolute path to the devvm executable)');
  pos(cfg.vm.unavailableRetryMin, 'vm.unavailableRetryMin');
  const ab = cfg.security.agentBackend ?? 'local';
  if (ab !== 'local' && ab !== 'devvm') errs.push('security.agentBackend must be "local" or "devvm"');
  if (ab === 'devvm') {
    if (!(typeof cfg.vm.command === 'string' && cfg.vm.command.startsWith('/'))) errs.push('security.agentBackend "devvm" requires vm.command');
    if (!/^http:\/\/[A-Za-z0-9.-]+:\d+\/?$/.test(cfg.vm.egressProxy ?? '')) errs.push('security.agentBackend "devvm" requires vm.egressProxy (http://<control-plane-address>:<port>)');
    if (cfg.vm.agent.ttlMinutes < 30 || cfg.vm.agent.ttlMinutes > 480) errs.push('vm.agent.ttlMinutes must be within 30..480');
    if (cfg.vm.agent.renewBeforeMin >= cfg.vm.agent.ttlMinutes) errs.push('vm.agent.renewBeforeMin must be < vm.agent.ttlMinutes');
  }
  if (!Number.isInteger(cfg.vm.warmPool) || cfg.vm.warmPool < 0) errs.push('vm.warmPool must be an integer >= 0');
  pos(cfg.vm.maxLeases, 'vm.maxLeases');
  // Host patterns: "*" (allow lists only), exact names, or ".suffix". Anything else would silently never match.
  const hostPattern = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
  for (const h of cfg.egress.allowHosts ?? []) if (h !== '*' && !hostPattern.test(h)) errs.push(`egress.allowHosts: not "*", a host name or ".suffix": ${h}`);
  for (const h of cfg.egress.denyHosts ?? []) if (!hostPattern.test(h)) errs.push(`egress.denyHosts: not a host name or ".suffix": ${h}`);
  if (cfg.egress.open !== undefined && typeof cfg.egress.open !== 'boolean') errs.push('egress.open must be true or false');
  for (const d of cfg.egress.denyAddresses ?? []) {
    const parts = String(d).split('/');
    const [ip, bits] = parts;
    const fam = isIP(ip ?? '');
    if (parts.length > 2 || !fam || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= (fam === 4 ? 32 : 128)))) errs.push(`egress.denyAddresses: not an IP or CIDR: ${d}`);
  }
  const lt = cfg.vm.localTextTasks ?? [];
  if (!Array.isArray(lt) || lt.some((k) => !LOCAL_TEXT_KINDS.includes(k))) errs.push(`vm.localTextTasks may only list: ${LOCAL_TEXT_KINDS.join(', ')}`);
  const n = cfg.notify;
  if (!['none', 'fake', 'agentring'].includes(n.backend)) errs.push('notify.backend must be "none", "agentring" (or "fake" for tests)');
  try { new Intl.DateTimeFormat('en-US', { timeZone: n.timezone }); } catch { errs.push(`notify.timezone ${n.timezone} is not a valid IANA time zone`); }
  for (const k of ['quietStart', 'quietEnd', 'callNotBefore'] as const) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(n[k])) errs.push(`notify.${k} must be HH:MM`);
  for (const k of ['messageAfterMin', 'backendMessageAfterMin', 'callAfterMin', 'messagesPerDay', 'callMinutesPerMonth', 'maxCallSeconds', 'callRoundSec'] as const) pos(n[k], `notify.${k}`);
  if (n.callAfterMin < n.messageAfterMin) errs.push('notify.callAfterMin must be >= notify.messageAfterMin');
  if (!(n.messageSoftCapPct > 0 && n.messageSoftCapPct <= 100)) errs.push('notify.messageSoftCapPct must be in 1..100');
  if (n.callReserveMin < 0 || n.minCallGapMin < 0) errs.push('notify.callReserveMin and notify.minCallGapMin must be >= 0');
  // Lease sizes: sane bounds here; the Windows worker enforces its own configured per-lease ranges (host.json).
  for (const [n, z] of Object.entries({ gate: cfg.vm.gate, agent: cfg.vm.agent, review: cfg.vm.review })) {
    if (!(Number.isInteger(z.cpus) && z.cpus >= 1 && z.cpus <= 32)) errs.push(`vm.${n}.cpus must be an integer in 1..32`);
    if (!(Number.isInteger(z.ramMib) && z.ramMib >= 1024 && z.ramMib <= 65536)) errs.push(`vm.${n}.ramMib must be an integer in 1024..65536`);
    if (!(Number.isInteger(z.diskGib) && z.diskGib >= 8 && z.diskGib <= 512)) errs.push(`vm.${n}.diskGib must be an integer in 8..512`);
  }
  if (errs.length) throw new Error('Invalid configuration:\n - ' + errs.join('\n - '));
}

/** Persist only operator-relevant overrides; never writes secrets. */
export function saveConfig(cfg: Config): void {
  mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
  const { home: _home, ...rest } = cfg;
  const p = configPath(cfg.home);
  writeFileSync(p, JSON.stringify(rest, null, 2) + '\n', { mode: 0o600 });
  chmodSync(p, 0o600);
}

export interface Paths {
  home: string; db: string; logs: string; workspaces: string; releases: string; backups: string; secrets: string; transcripts: string; gateLogs: string;
}
export function paths(cfg: Config): Paths {
  const h = cfg.home;
  return {
    home: h,
    db: join(h, 'data', 'orchestrator.db'),
    logs: join(h, 'logs'),
    workspaces: join(h, 'workspaces'),
    releases: join(h, 'releases'),
    backups: join(h, 'backups'),
    secrets: join(h, 'secrets'),
    transcripts: join(h, 'transcripts'),
    gateLogs: join(h, 'gate-logs'),
  };
}
