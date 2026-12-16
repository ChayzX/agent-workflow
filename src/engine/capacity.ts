// Provider availability and usage-limit recovery. Independent state per provider.
// - Usage exhaustion uses provider-reported reset times when available, otherwise bounded backoff.
// - After a reset passes, the provider enters 'recovering': a non-model probe (Codex app-server)
//   or a single canary task (Claude) confirms capacity before full concurrency resumes.
// - Authentication expiry is tracked separately and only cleared by a passing auth check.
import type { Db } from '../core/db.js';
import { json } from '../core/db.js';
import type { Clock } from '../core/clock.js';
import type { Config } from '../core/config.js';
import type { EventLog } from '../core/events.js';
import type { ProviderId, ProviderStatus } from '../core/types.js';
import type { CapacityProbe, ExecFailure, ProviderAdapter, RateLimitObservation } from '../providers/types.js';

export interface ProviderStateRow {
  provider: string;
  status: ProviderStatus;
  limit_kind: string | null;
  reset_at: number | null;
  next_probe_at: number | null;
  backoff_level: number;
  consecutive_failures: number;
  successes: number;
  failures: number;
  windows: string;
  model_limits: string;
  details: string;
  reset_source: string | null;
  updated_at: number;
}

export class CapacityManager {
  constructor(private db: Db, private clock: Clock, private cfg: Config, private events: EventLog) {}

  get(provider: ProviderId): ProviderStateRow {
    let row = this.db.get<ProviderStateRow>('SELECT * FROM provider_state WHERE provider = ?', provider);
    if (!row) {
      this.db.run("INSERT OR IGNORE INTO provider_state(provider, status, updated_at) VALUES (?, 'available', ?)", provider, this.clock.now());
      row = this.db.get<ProviderStateRow>('SELECT * FROM provider_state WHERE provider = ?', provider)!;
    }
    return row;
  }

  all(): ProviderStateRow[] {
    return this.db.all<ProviderStateRow>('SELECT * FROM provider_state ORDER BY provider');
  }

  private set(provider: ProviderId, patch: Partial<ProviderStateRow>, reason: string): void {
    const before = this.get(provider);
    const next = { ...before, ...patch, updated_at: this.clock.now() };
    this.db.run(
      `UPDATE provider_state SET status=?, limit_kind=?, reset_at=?, next_probe_at=?, backoff_level=?, consecutive_failures=?,
         successes=?, failures=?, windows=?, model_limits=?, details=?, reset_source=?, updated_at=? WHERE provider=?`,
      next.status, next.limit_kind, next.reset_at, next.next_probe_at, next.backoff_level, next.consecutive_failures,
      next.successes, next.failures, next.windows, next.model_limits, next.details, next.reset_source, next.updated_at, provider,
    );
    if (before.status !== next.status) {
      this.events.emit('provider.status', `${provider}: ${before.status} → ${next.status} (${reason})`, {
        level: next.status === 'available' ? 'info' : 'warn',
        data: { provider, from: before.status, to: next.status, resetAt: next.reset_at, resetSource: next.reset_source, limitKind: next.limit_kind },
      });
    }
  }

  /** Can a task be dispatched to this provider now? 'canary' means at most one concurrent task. */
  dispatchability(provider: ProviderId, model?: string | null): 'yes' | 'canary' | 'no' {
    const pc = this.cfg.providers[provider];
    if (!pc?.enabled) return 'no';
    const s = this.get(provider);
    if (model && this.modelLimited(provider, model)) return 'no';
    if (s.status !== 'available' && s.status !== 'recovering') return 'no';
    if (this.ceilingBlock(pc, s.windows).over) return 'no';
    return s.status === 'available' ? 'yes' : 'canary';
  }

  /** A window named in the provider's maxUtilization that is at/above its ceiling and has not yet reset: `until` is when the last blocking
   *  window resets. Readings with no reset time are ignored (they could never expire, and nothing refreshes them while dispatch is blocked). */
  private ceilingBlock(pc: { maxUtilization?: Record<string, number> }, windowsJson: string): { over: boolean; until: number | null } {
    if (!pc.maxUtilization) return { over: false, until: null };
    const windows = json<Record<string, { utilization?: number | null; resetsAt?: number | null }>>(windowsJson, {});
    const now = this.clock.now();
    const blocking = Object.entries(pc.maxUtilization).flatMap(([name, ceiling]) => {
      const w = windows[name];
      return w && typeof w.utilization === 'number' && w.utilization >= ceiling && w.resetsAt && w.resetsAt > now ? [w.resetsAt] : [];
    });
    return { over: blocking.length > 0, until: blocking.length ? Math.max(...blocking) : null };
  }

  /** When a parked task should be retried for this provider: its provider-reported reset, or the end of the usage-ceiling window holding it back. */
  resumeAt(provider: ProviderId): number | null {
    const s = this.get(provider);
    const cu = this.ceilingBlock(this.cfg.providers[provider] ?? {}, s.windows).until;
    if (cu === null) return s.reset_at; // no ceiling: exactly the provider-reported reset
    // A past reset_at can linger on a recovering provider; only a future one on a limited provider still holds it.
    const limited = (s.status === 'exhausted' || s.status === 'throttled') && s.reset_at && s.reset_at > this.clock.now() ? s.reset_at : 0;
    return Math.max(cu, limited);
  }

  /** A model string may name an executor and an advisor ("sonnet+opus"): limited when either part is. */
  modelLimited(provider: ProviderId, model: string): boolean {
    const ml = json<Record<string, number>>(this.get(provider).model_limits, {});
    const now = this.clock.now();
    return model.split('+').some((m) => !!ml[m] && ml[m]! > now);
  }

  /** Expected time until this provider can run work again (ms), or null if unknown/never. */
  expectedWaitMs(provider: ProviderId): number | null {
    const s = this.get(provider);
    const cu = this.ceilingBlock(this.cfg.providers[provider] ?? {}, s.windows).until ?? 0;
    if (s.status === 'available' || s.status === 'recovering') return Math.max(0, cu - this.clock.now());
    if ((s.status === 'exhausted' || s.status === 'throttled') && s.reset_at) return Math.max(0, Math.max(s.reset_at, cu) - this.clock.now());
    return null;
  }

  recordSuccess(provider: ProviderId, rateLimits: RateLimitObservation[] = []): void {
    const s = this.get(provider);
    // A run can succeed while the provider reports the window is now spent: count the success, keep the limit.
    if (rateLimits.some((w) => w.status === 'rejected')) {
      this.db.run('UPDATE provider_state SET successes=?, consecutive_failures=0, updated_at=? WHERE provider=?', s.successes + 1, this.clock.now(), provider);
      this.observe(provider, rateLimits);
      return;
    }
    this.set(provider, {
      status: 'available', reset_at: null, limit_kind: null, reset_source: null, next_probe_at: null, backoff_level: 0,
      consecutive_failures: 0, successes: s.successes + 1,
      windows: rateLimits.length ? JSON.stringify(mergeWindows(json(s.windows, {}), rateLimits)) : s.windows,
    }, 'task succeeded');
    this.observe(provider, rateLimits);
  }

  /** Observe provider-reported windows (e.g. Claude rate_limit_event) for proactive throttling. */
  observe(provider: ProviderId, rateLimits: RateLimitObservation[]): void {
    if (!rateLimits.length) return;
    const s = this.get(provider);
    const windows = mergeWindows(json(s.windows, {}), rateLimits);
    const rejected = rateLimits.filter((w) => w.status === 'rejected');
    const nearly = rateLimits.filter((w) => (w.utilization ?? 0) >= this.cfg.recovery.proactiveUtilization && w.resetsAt);
    if (rejected.length) {
      const resetAt = Math.max(...rejected.map((w) => w.resetsAt ?? 0)) || null;
      this.markExhausted(provider, { cls: 'usage_limit', message: 'provider reported rejected rate-limit window', resetAt, resetSource: resetAt ? 'provider' : 'none', limitKind: rejected[0]!.window });
      return;
    }
    const details = json<Record<string, unknown>>(s.details, {});
    details.nearLimit = nearly.length ? nearly.map((w) => ({ window: w.window, utilization: w.utilization, resetsAt: w.resetsAt })) : undefined;
    this.db.run('UPDATE provider_state SET windows=?, details=?, updated_at=? WHERE provider=?', JSON.stringify(windows), JSON.stringify(details), this.clock.now(), provider);
  }

  /** True when the provider reports it is nearly exhausted: dispatch conservatively (one at a time). */
  nearLimit(provider: ProviderId): boolean {
    const d = json<{ nearLimit?: unknown[] }>(this.get(provider).details, {});
    return Array.isArray(d.nearLimit) && d.nearLimit.length > 0;
  }

  recordFailure(provider: ProviderId, f: ExecFailure): void {
    const s = this.get(provider);
    const base = { failures: s.failures + 1, consecutive_failures: s.consecutive_failures + 1 };
    switch (f.cls) {
      case 'usage_limit':
        if (f.limitKind === 'model' && f.model) {
          const ml = json<Record<string, number>>(s.model_limits, {});
          ml[f.model] = f.resetAt ?? this.clock.now() + this.backoffMs(s.backoff_level);
          this.db.run('UPDATE provider_state SET model_limits=?, failures=?, updated_at=? WHERE provider=?', JSON.stringify(ml), base.failures, this.clock.now(), provider);
          this.events.emit('provider.model_limit', `${provider}: model ${f.model} limited until ${new Date(ml[f.model]!).toISOString()}`, { level: 'warn' });
          return;
        }
        // No reset time in the failure: estimate with backoff, but ask a usage-free probe for the real reset right away.
        // A reset parsed from free text is not the provider's word: confirm with a usage-free probe right away.
        this.markExhausted(provider, f, !f.resetAt || f.resetSource !== 'provider');
        return;
      case 'rate_limit': {
        const until = f.resetAt ?? this.clock.now() + 60_000 * Math.min(2 ** s.consecutive_failures, 15);
        this.set(provider, { ...base, status: 'throttled', reset_at: until, reset_source: f.resetAt ? 'provider' : 'backoff', limit_kind: 'short_term' }, 'rate limited');
        return;
      }
      case 'auth':
        this.set(provider, { ...base, status: 'auth_required', reset_at: null, reset_source: null, limit_kind: null, next_probe_at: this.clock.now() + this.cfg.recovery.authCheckMinutes * 60_000, details: JSON.stringify({ ...json(s.details, {}), auth: f.message.slice(0, 300) }) }, 'authentication required');
        return;
      case 'billing_policy':
        this.set(provider, { ...base, status: 'disabled', reset_at: null, reset_source: null, limit_kind: null, details: JSON.stringify({ ...json(s.details, {}), disabledReason: f.message.slice(0, 300) }) }, 'unauthorized billing mode');
        return;
      case 'tool_missing':
        this.set(provider, { ...base, status: 'unavailable', next_probe_at: this.clock.now() + 10 * 60_000 }, 'CLI unavailable');
        return;
      default:
        this.db.run('UPDATE provider_state SET failures=?, consecutive_failures=?, updated_at=? WHERE provider=?', base.failures, base.consecutive_failures, this.clock.now(), provider);
    }
  }

  private markExhausted(provider: ProviderId, f: ExecFailure, probeSoon = false): void {
    const s = this.get(provider);
    const now = this.clock.now();
    const level = f.resetAt ? s.backoff_level : s.backoff_level + 1;
    // Never trust a reset in the past or absurdly far away; clamp to [1 min, 8 days].
    const resetAt = f.resetAt ? Math.min(Math.max(f.resetAt, now + 60_000), now + 8 * 86_400_000) : now + this.backoffMs(s.backoff_level);
    this.set(provider, {
      status: 'exhausted', reset_at: resetAt, reset_source: f.resetAt ? (f.resetSource ?? 'provider') : 'backoff', limit_kind: f.limitKind ?? 'unknown',
      backoff_level: level, failures: s.failures + 1, consecutive_failures: s.consecutive_failures + 1, next_probe_at: resetAt,
      // parsedLimit: the limit came from free text (agent output, logs), not a provider signal; a probe that shows real
      // windows with capacity may clear it early.
      // Not again within 30 min of a probe clearing one: a limit the windows do not show must not flap.
      details: JSON.stringify({ ...json<Record<string, unknown>>(s.details, {}), probeSoon,
        parsedLimit: f.resetSource !== 'provider' && now - Number(json<{ parsedClearedAt?: number }>(s.details, {}).parsedClearedAt ?? 0) > 30 * 60_000 }),
    }, `usage limit (${f.limitKind ?? 'unknown'})`);
  }

  private backoffMs(level: number): number {
    const steps = this.cfg.recovery.backoffMinutes;
    return steps[Math.min(level, steps.length - 1)]! * 60_000;
  }

  /** Canary failed again after recovery: escalate backoff. */
  canaryFailed(provider: ProviderId, f: ExecFailure): void {
    this.markExhausted(provider, f);
  }

  /**
   * Periodic deterministic maintenance — no model calls:
   *  exhausted/throttled + reset passed → recovering (Codex: non-model probe first)
   *  auth_required/unavailable → re-check with CLI status commands
   */
  async tick(adapters: Map<string, ProviderAdapter>): Promise<void> {
    const now = this.clock.now();
    for (const [id, adapter] of adapters) {
      if (!this.cfg.providers[id]?.enabled) continue;
      const s = this.get(id);
      const probeSoon = s.status === 'exhausted' && !!json<{ probeSoon?: boolean }>(s.details, {}).probeSoon && adapter.capabilities().capacityProbe === 'non-model';
      if ((s.status === 'exhausted' || s.status === 'throttled') && s.reset_at && (s.reset_at <= now || probeSoon)) {
        if (adapter.capabilities().capacityProbe === 'non-model') {
          const p = await adapter.probeCapacity().catch(() => null);
          const early = probeSoon && s.reset_at > now;
          const parsedCleared = json<{ parsedLimit?: boolean }>(s.details, {}).parsedLimit && p?.available === true && p.windows.length > 0
            && p.windows.every((w) => w.status !== 'rejected');
          if (early && !parsedCleared && !(p?.available === false && p.resetAt && p.resetAt > now)) {
            // Early probe: only a provider-reported reset replaces the estimate. "Available" right after the provider refused
            // work is not trusted (it would flap), and "limited, no reset" must not escalate the backoff a second time.
            this.db.run('UPDATE provider_state SET details=? WHERE provider=?', JSON.stringify({ ...json(s.details, {}), probeSoon: false }), id);
            continue;
          }
          // After the early-probe guard on purpose: an early "no login" answer waits for the estimated reset like any other.
          if (p?.available === false && probeNotLimit(p)) { this.recordFailure(id, probeNotLimit(p)!); continue; }
          if (p?.available === false) {
            const resetAt = p.resetAt && p.resetAt > now ? p.resetAt : null;
            const kind = p.windows.find((w) => w.status === 'rejected')?.window ?? s.limit_kind ?? 'unknown';
            this.markExhausted(id, { cls: 'usage_limit', message: p.detail ?? 'probe: still limited', resetAt, resetSource: resetAt ? 'provider' : 'none', limitKind: kind });
            continue;
          }
          if (p?.windows.length) this.db.run('UPDATE provider_state SET windows=? WHERE provider=?', JSON.stringify(mergeWindows(json(s.windows, {}), p.windows)), id);
          if (early && parsedCleared) this.db.run('UPDATE provider_state SET details=? WHERE provider=?', JSON.stringify({ ...json(s.details, {}), probeSoon: false, parsedLimit: false, parsedClearedAt: now }), id);
          this.set(id, { status: p?.available ? 'available' : 'recovering', next_probe_at: null }, p?.available ? 'probe confirmed capacity' : 'reset time passed');
        } else {
          this.set(id, { status: 'recovering', next_probe_at: null }, 'reset time passed; canary task allowed');
        }
      } else if (s.status === 'available' && adapter.capabilities().capacityProbe === 'non-model') {
        // Proactive, usage-free capacity check so work is never dispatched into a known-exhausted provider.
        const d = json<{ lastProbeAt?: number }>(s.details, {});
        if (now - (d.lastProbeAt ?? 0) >= this.cfg.recovery.capacityProbeMinutes * 60_000) {
          const p = await adapter.probeCapacity().catch(() => null);
          const fresh = this.get(id);
          this.db.run('UPDATE provider_state SET details=?, windows=? WHERE provider=?', JSON.stringify({ ...json(fresh.details, {}), lastProbeAt: now }),
            p?.windows.length ? JSON.stringify(mergeWindows(json(fresh.windows, {}), p.windows)) : fresh.windows, id);
          if (p?.available === false && fresh.status === 'available' && probeNotLimit(p)) this.recordFailure(id, probeNotLimit(p)!);
          else if (p?.available === false && fresh.status === 'available') {
            const resetAt = p.resetAt && p.resetAt > now ? p.resetAt : null;
            this.markExhausted(id, { cls: 'usage_limit', message: `capacity probe: ${p.detail ?? 'limit reached'}`, resetAt, resetSource: resetAt ? 'provider' : 'none', limitKind: p.windows.find((w) => w.status === 'rejected')?.window ?? 'unknown' });
          }
        }
      } else if ((s.status === 'auth_required' || s.status === 'unavailable') && (s.next_probe_at ?? 0) <= now) {
        const ok = s.status === 'auth_required' ? (await adapter.checkAuth().catch(() => ({ ok: false }))).ok : (await adapter.detect().catch(() => ({ installed: false }))).installed;
        if (ok) this.set(id, { status: 'available', next_probe_at: null, consecutive_failures: 0 }, 'auth/CLI check passed');
        else this.db.run('UPDATE provider_state SET next_probe_at=? WHERE provider=?', now + this.cfg.recovery.authCheckMinutes * 60_000, id);
      }
      // Prune expired model-specific limits.
      const ml = json<Record<string, number>>(s.model_limits, {});
      const pruned = Object.fromEntries(Object.entries(ml).filter(([, t]) => t > now));
      if (Object.keys(pruned).length !== Object.keys(ml).length) this.db.run('UPDATE provider_state SET model_limits=? WHERE provider=?', JSON.stringify(pruned), id);
    }
  }

  /** Earliest time at which some unavailable provider may become available (for sleeping). */
  nextChangeAt(): number | null {
    const times = this.all().flatMap((s) => {
      if (s.status === 'disabled') return [];
      const cu = this.ceilingBlock(this.cfg.providers[s.provider] ?? {}, s.windows).until; // held back by a usage ceiling
      if (s.status === 'available') return [cu];
      return [cu === null ? (s.reset_at ?? s.next_probe_at ?? null) : Math.max(cu, s.reset_at && s.reset_at > this.clock.now() ? s.reset_at : 0)];
    }).filter((t): t is number => !!t);
    return times.length ? Math.min(...times) : null;
  }

  /** Operator: re-enable a provider (e.g. after re-authentication or authorizing billing). */
  reset(provider: ProviderId, reason = 'operator reset'): void {
    this.set(provider, { status: 'available', reset_at: null, next_probe_at: null, backoff_level: 0, consecutive_failures: 0, limit_kind: null, reset_source: null }, reason);
  }
}

/** A probe that refuses for a reason other than quota (no login, unauthorized billing) is not a usage limit. */
function probeNotLimit(p: CapacityProbe): ExecFailure | null {
  if (p.detail === 'auth_required') return { cls: 'auth', message: 'capacity probe: not logged in on this host' };
  if (p.detail?.startsWith('billing_policy')) return { cls: 'billing_policy', message: p.detail };
  return null;
}

function mergeWindows(prev: Record<string, RateLimitObservation>, obs: RateLimitObservation[]): Record<string, RateLimitObservation> {
  const out = { ...prev };
  for (const o of obs) out[o.window] = o;
  return out;
}
