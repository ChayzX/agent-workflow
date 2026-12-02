// Provider routing: required capability, complexity, availability, observed reliability,
// workload, model availability, operator preference and cross-provider review preference.
import type { Config } from '../core/config.js';
import { json } from '../core/db.js';
import type { Complexity, ProviderId, TaskRow } from '../core/types.js';
import type { ProviderAdapter } from '../providers/types.js';
import type { CapacityManager } from './capacity.js';
import type { TaskQueue } from './queue.js';

export type RouteDecision =
  | { provider: ProviderId; model: string | null; effort: string | null; resume: boolean; note?: string }
  | { wait: string; until?: number | null };

/**
 * Model tier for each task kind. Each provider maps tiers to its own models (config providers.<id>.models), so this
 * table says what kind of thinking a task needs, not which model runs it.
 * - a tier: always that tier, whatever the item's complexity.
 * - 'item': the complexity stored on the task (the work item's, or a deliberate escalation such as after investigation).
 * - 'routine': the stored complexity capped at medium, unless it is security work or a late remediation round.
 */
const TIER: Record<TaskRow['kind'], Complexity | 'item' | 'routine'> = {
  plan: 'high', debate_decide: 'high', investigate: 'high', completion_audit: 'high', security_review: 'high',
  debate_propose: 'medium', debate_evaluate: 'medium', debate_rebut: 'medium', debate_final: 'medium',
  integration_audit: 'medium', answer: 'medium',
  implement: 'item', review: 'item',
  remediate: 'routine', verify_fix: 'routine',
};

export class Router {
  constructor(private cfg: Config, private adapters: Map<string, ProviderAdapter>, private capacity: CapacityManager, private queue: TaskQueue) {}

  effectiveComplexity(t: TaskRow): Complexity {
    const rule = TIER[t.kind] ?? 'item';
    if (rule === 'item') return t.complexity;
    if (rule === 'routine') return t.complexity === 'high' && this.routine(t) ? 'medium' : t.complexity;
    // A security engineer's debate positions can block a decision on security grounds: keep them on the high tier.
    if (t.kind.startsWith('debate_') && t.role === 'security_engineer') return 'high';
    return rule;
  }

  /** Routine follow-ups: the first remediation round (round 2+ keeps the item's tier) and fix verification, unless the
   *  item or an open finding is security work (input.security; tasks without the flag keep their tier). */
  private routine(t: TaskRow): boolean {
    const input = json<{ round?: number; security?: boolean }>(t.input, {});
    if (input.security !== false || t.role === 'security_engineer') return false;
    return (t.kind === 'remediate' && Number(input.round ?? 0) < 2) || t.kind === 'verify_fix';
  }

  /** Last-resort work: re-implementation after a root-cause investigation, or a third or later remediation round. */
  private escalated(t: TaskRow): boolean {
    const input = json<{ round?: number; escalated?: boolean }>(t.input, {});
    return input.escalated === true || (t.kind === 'remediate' && Number(input.round ?? 0) >= 3);
  }

  private slotFree(p: ProviderId): boolean {
    const pc = this.cfg.providers[p];
    if (!pc) return false;
    const running = this.queue.runningCount({ provider: p });
    const d = this.capacity.dispatchability(p);
    if (d === 'no') return false;
    const limit = d === 'canary' || this.capacity.nearLimit(p) ? 1 : pc.maxConcurrent;
    return running < limit;
  }

  /** Choose a model for the complexity tier, downgrading only when the task is not security-critical. */
  private pickModel(p: ProviderId, c: Complexity, t: TaskRow): { model: string | null; effort: string | null } | null {
    const pc = this.cfg.providers[p]!;
    // The escalation model (if configured) is a last resort: only for work that already failed on the high tier.
    const esc = pc.models.escalation;
    if (esc && c === 'high' && this.escalated(t) && !this.capacity.modelLimited(p, esc)) return { model: esc, effort: pc.effort.high };
    // A model-limited tier falls back upward only (a medium task never drops to the low tier), and the task takes the
    // effort of the tier it actually runs on. High-tier and security reviews never change tier.
    const tiers: Complexity[] = c === 'low' ? ['low', 'medium'] : c === 'medium' ? ['medium', 'high'] : ['high'];
    for (const tier of t.kind === 'security_review' ? [c] : tiers) {
      const m = pc.models[tier];
      if (!m || !this.capacity.modelLimited(p, m)) return { model: m, effort: pc.effort[tier] };
    }
    return null;
  }

  route(t: TaskRow, preference: ProviderId[] = this.cfg.routing.preferOrder): RouteDecision {
    const enabled = [...this.adapters.keys()].filter((p) => this.cfg.providers[p]?.enabled);
    if (!enabled.length) return { wait: 'no providers enabled' };
    const complexity = this.effectiveComplexity(t);
    const excluded = new Set(json<string[]>(t.exclude_providers, []));

    // Session continuity: a pinned task resumes natively on its provider unless failover is justified.
    if (t.provider_pinned && enabled.includes(t.provider_pinned)) {
      const p = t.provider_pinned;
      const mm = this.pickModel(p, complexity, t);
      if (this.slotFree(p) && mm) return { provider: p, ...mm, resume: !!t.session_id && t.session_provider === p };
      const wait = this.capacity.expectedWaitMs(p);
      const others = enabled.filter((o) => o !== p && this.capacity.dispatchability(o) !== 'no');
      const failoverMs = this.cfg.routing.failoverAfterMinutes * 60_000;
      if (wait !== null && wait <= failoverMs) return { wait: `waiting ${Math.round(wait / 60000)}m for ${p} (session continuity)`, until: this.capacity.get(p).reset_at };
      if (!others.length) return { wait: `pinned provider ${p} unavailable; no alternative`, until: this.capacity.get(p).reset_at };
      // fall through: failover with context reconstruction from checkpoints (resume=false)
    }

    type Cand = { p: ProviderId; score: number; mm: { model: string | null; effort: string | null } };
    const cands: Cand[] = [];
    for (const p of enabled) {
      if (!this.slotFree(p)) continue;
      const mm = this.pickModel(p, complexity, t);
      if (!mm) continue;
      const s = this.capacity.get(p);
      const reliability = (s.successes + 1) / (s.successes + s.failures + 2);
      const pc = this.cfg.providers[p]!;
      const load = this.queue.runningCount({ provider: p }) / Math.max(1, pc.maxConcurrent);
      const prefIdx = preference.indexOf(p);
      const pref = prefIdx < 0 ? 0 : (preference.length - prefIdx) * 0.05;
      let score = reliability - load * 0.5 + pref;
      if (excluded.has(p)) score -= 10; // cross-provider review preference
      cands.push({ p, score, mm });
    }
    if (!cands.length) {
      // Busy (slots full on an available provider) → stay queued; only park until a reset when no provider can run.
      const anyUsable = enabled.some((p) => this.capacity.dispatchability(p) !== 'no');
      if (anyUsable) return { wait: 'all usable providers are busy' };
      return { wait: 'no provider capacity available', until: this.capacity.nextChangeAt() };
    }
    cands.sort((a, b) => b.score - a.score);
    const best = cands[0]!;
    if (excluded.has(best.p)) {
      // Only excluded providers have a free slot. Wait briefly for the preferred one when it is merely busy
      // or about to reset; otherwise proceed (agent-level independence is still enforced).
      const preferred = enabled.filter((p) => !excluded.has(p));
      const soon = preferred.some((p) => {
        const w = this.capacity.expectedWaitMs(p);
        return w !== null && w <= this.cfg.routing.failoverAfterMinutes * 60_000;
      });
      if (soon) return { wait: 'waiting for cross-provider reviewer capacity' };
      return { provider: best.p, ...best.mm, resume: false, note: 'same provider as excluded (cross-provider unavailable)' };
    }
    const resume = !!t.session_id && t.session_provider === best.p;
    return { provider: best.p, ...best.mm, resume, note: t.provider_pinned && t.provider_pinned !== best.p ? `failover from ${t.provider_pinned}` : undefined };
  }
}
