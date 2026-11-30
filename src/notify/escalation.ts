// Operator notifications and escalation. Anything that waits on the operator is a "wait". A wait gets at most one
// phone message (after notify.messageAfterMin) and, if it is blocking, at most one short call (after
// notify.callAfterMin), unless it is answered first: the approval is decided, the item/project is unblocked or
// cancelled, the backend recovers, or the operator acknowledges it (`orchestrator ack <id>` or the dashboard).
// Quiet hours hold messages until they end and calls until notify.callNotBefore. Message and call-minute quotas are
// tracked durably per calendar day / month (in notify.timezone). Timers and usage live in SQLite: a restart neither
// loses nor duplicates them. The delivery channel is a Notifier (AgentRing, none, or a fake in tests).
import type { Ctx } from '../engine/ctx.js';
import { CAPACITY_WAIT } from '../vm/devvm.js';

export interface Notifier {
  readonly name: string;
  /** `uncertain`: the send may have reached the phone; counted as sent and never retried. */
  sendMessage(text: string): Promise<{ ok: boolean; error?: string; uncertain?: boolean }>;
  /** Place a short call. Returns the billed duration in seconds when the channel reports it. `uncertain`: the call
   *  may have rung; it is billed at the maximum cost and never retried. */
  placeCall(text: string, maxSeconds: number): Promise<{ ok: boolean; seconds?: number; error?: string; uncertain?: boolean }>;
}

/** Channel used until agentring is configured: nothing is delivered, everything is recorded as not sent. */
export class NullNotifier implements Notifier {
  readonly name = 'none';
  async sendMessage(): Promise<{ ok: boolean; error?: string }> { return { ok: false, error: 'no notification channel configured (notify.backend)' }; }
  async placeCall(): Promise<{ ok: boolean; error?: string }> { return { ok: false, error: 'no notification channel configured (notify.backend)' }; }
}

/** Test double that records what would have reached the phone. */
export class FakeNotifier implements Notifier {
  readonly name = 'fake';
  messages: string[] = [];
  calls: Array<{ text: string; maxSeconds: number }> = [];
  fail = false;
  callSeconds = 20;
  async sendMessage(text: string) { if (this.fail) return { ok: false, error: 'fake failure' }; this.messages.push(text); return { ok: true }; }
  async placeCall(text: string, maxSeconds: number) { if (this.fail) return { ok: false, error: 'fake failure' }; this.calls.push({ text, maxSeconds }); return { ok: true, seconds: Math.min(this.callSeconds, maxSeconds) }; }
}

export type WaitKind = 'approval' | 'item_blocked' | 'project_blocked' | 'project_done' | 'backend';
export interface WaitRow {
  id: string; kind: WaitKind; ref: string; project_id: string | null; blocking: number; call_eligible: number; title: string;
  opened_at: number; resolved_at: number | null; resolved_how: string | null; acked_at: number | null; acked_by: string | null;
  message_at: number | null; message_status: string | null; message_attempts: number; suppressed_day: string | null; call_paused_month: string | null; call_at: number | null; call_status: string | null;
}

interface LocalTime { y: number; mo: number; d: number; h: number; mi: number; day: string; month: string }

export class Escalation {
  private busy: Promise<void> | null = null;
  constructor(private ctx: Ctx, private notifier: Notifier) {}

  private get cfg() { return this.ctx.cfg.notify; }

  // ------------------------------------------------------------ time
  local(ts: number): LocalTime {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: this.cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ts)).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
    const t = { y: Number(parts.year), mo: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), mi: Number(parts.minute) };
    return { ...t, day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}` };
  }
  private static hm(s: string): number { const [h, m] = s.split(':').map(Number); return h! * 60 + m!; }
  /** Inside quiet hours (which may wrap midnight)? */
  quiet(ts: number): boolean {
    const l = this.local(ts); const now = l.h * 60 + l.mi;
    const a = Escalation.hm(this.cfg.quietStart), b = Escalation.hm(this.cfg.quietEnd);
    return a === b ? false : a < b ? now >= a && now < b : now >= a || now < b;
  }
  /** Calls wait for quiet hours to end and then until notify.callNotBefore (e.g. 07:15). */
  callWindowClosed(ts: number): boolean {
    if (this.quiet(ts)) return true;
    const l = this.local(ts); const now = l.h * 60 + l.mi;
    const end = Escalation.hm(this.cfg.quietEnd), from = Escalation.hm(this.cfg.callNotBefore);
    return end <= from ? now >= end && now < from : false;
  }

  // ------------------------------------------------------------ quota
  usage(now = this.ctx.clock.now()): { messagesToday: number; messagesPerDay: number; callMinutesThisMonth: number; callMinutesPerMonth: number; callMinutesLeft: number; callsPaused: boolean } {
    const l = this.local(now);
    const msgs = this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE channel='message' AND status IN ('sending','sent','unknown') AND day=?", l.day)!.n;
    const secs = this.ctx.db.get<{ s: number | null }>("SELECT SUM(billed_seconds) AS s FROM notifications WHERE channel='call' AND status IN ('sending','sent','unknown') AND month=?", l.month)!.s ?? 0;
    const used = secs / 60;
    const left = Math.max(0, this.cfg.callMinutesPerMonth - used);
    return { messagesToday: msgs, messagesPerDay: this.cfg.messagesPerDay, callMinutesThisMonth: Math.round(used * 100) / 100, callMinutesPerMonth: this.cfg.callMinutesPerMonth, callMinutesLeft: Math.round(left * 100) / 100, callsPaused: left - this.callCostMin() < this.cfg.callReserveMin };
  }

  // ------------------------------------------------------------ waits
  private open(kind: WaitKind, ref: string, title: string, opts: { projectId?: string | null; blocking: boolean; callEligible: boolean; openedAt?: number }): void {
    const now = this.ctx.clock.now();
    const id = `wait_${kind}_${ref}`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 80);
    const t = title.slice(0, 300);
    const prev = this.ctx.db.get<WaitRow>('SELECT * FROM waits WHERE kind=? AND ref=?', kind, ref);
    if (!prev) {
      this.ctx.db.run('INSERT INTO waits(id, kind, ref, project_id, blocking, call_eligible, title, opened_at) VALUES (?,?,?,?,?,?,?,?)',
        id, kind, ref, opts.projectId ?? null, opts.blocking ? 1 : 0, opts.callEligible ? 1 : 0, t, opts.openedAt ?? now);
      this.ctx.events.emit('notify.wait_opened', `waiting on the operator: ${t}`, { projectId: opts.projectId ?? undefined, data: { wait: id } });
    } else if (prev.resolved_at) {
      // The same thing waiting again (e.g. re-blocked) is a new wait with fresh timers.
      this.ctx.db.run('UPDATE waits SET resolved_at=NULL, resolved_how=NULL, acked_at=NULL, acked_by=NULL, message_at=NULL, message_status=NULL, message_attempts=0, suppressed_day=NULL, call_paused_month=NULL, call_at=NULL, call_status=NULL, opened_at=?, title=? WHERE id=?', now, t, prev.id);
      this.ctx.events.emit('notify.wait_opened', `waiting on the operator again: ${t}`, { projectId: opts.projectId ?? undefined, data: { wait: prev.id } });
    } else if (prev.title !== t) {
      this.ctx.db.run('UPDATE waits SET title=? WHERE id=?', t, prev.id); // no event: same wait, new wording
    }
  }

  private resolve(w: WaitRow, how: string): void {
    if (this.ctx.db.run('UPDATE waits SET resolved_at=?, resolved_how=? WHERE id=? AND resolved_at IS NULL', this.ctx.clock.now(), how, w.id).changes) {
      this.ctx.events.audit('supervisor', 'notify.wait_resolved', { projectId: w.project_id, target: w.id, detail: { how } });
    }
  }

  /** Derive the set of open waits from durable state. Idempotent; cheap (indexed reads). */
  scan(): void {
    const db = this.ctx.db;
    for (const a of db.all<{ id: string; action: string; reason: string; project_id: string | null; created_at: number }>("SELECT id, action, reason, project_id, created_at FROM approvals WHERE status='pending'"))
      this.open('approval', a.id, `approval ${a.action}: ${a.reason}`, { projectId: a.project_id, blocking: true, callEligible: true, openedAt: a.created_at });
    for (const w of db.all<{ id: string; key: string; title: string; project_id: string; status_reason: string | null }>("SELECT id, key, title, project_id, status_reason FROM work_items WHERE status='blocked'")) {
      // An item blocked only behind another blocked work item is not a separate wait: that item's own wait covers it.
      // A blocked decision, a cancelled or an unknown dependency has no wait of its own, so the dependent item still waits.
      const dep = /^dependency (\S+) is blocked or cancelled$/.exec(w.status_reason ?? '')?.[1];
      if (dep && !db.get('SELECT 1 FROM decisions WHERE project_id=? AND key=?', w.project_id, dep)
        && db.get("SELECT 1 FROM work_items WHERE project_id=? AND key=? AND status='blocked'", w.project_id, dep)) continue;
      this.open('item_blocked', w.id, `${w.key} blocked: ${w.status_reason ?? w.title}`, { projectId: w.project_id, blocking: true, callEligible: true });
    }
    for (const p of db.all<{ id: string; name: string; status: string; status_reason: string | null }>("SELECT id, name, status, status_reason FROM projects WHERE status IN ('blocked','completed','stopped','failed')")) {
      if (p.status === 'blocked') this.open('project_blocked', p.id, `project ${p.name} blocked: ${p.status_reason ?? ''}`, { projectId: p.id, blocking: true, callEligible: true });
      else this.open('project_done', `${p.id}:${p.status}`, `project ${p.name} ${p.status}${p.status_reason ? `: ${p.status_reason}` : ''}; start the next step when ready`, { projectId: p.id, blocking: false, callEligible: false });
    }
    // Backend outages: the latest event of each pair decides.
    for (const [down, up, what] of [
      ['vm.unavailable', 'vm.available', 'agent VMs unavailable'], ['gates.backend_unavailable', 'gates.backend_available', 'gate VMs unavailable'],
      ['security.sandbox_unavailable', 'security.sandbox_ok', 'agent sandbox unavailable'], ['security.vm_backend_unavailable', 'security.vm_backend_ok', 'VM backend unusable'],
    ] as const) {
      const ev = db.get<{ id: number; type: string; message: string }>('SELECT id, type, message FROM events WHERE type IN (?, ?) ORDER BY id DESC LIMIT 1', down, up);
      // A full host (memory, vCPU or slot budget) frees itself as VMs finish: wait, but never page the operator for it.
      if (ev?.type === down && !CAPACITY_WAIT.test(ev.message)) this.open('backend', down, `${what}: ${ev.message}`, { blocking: true, callEligible: false });
    }
    // Resolve what is no longer waiting.
    for (const w of db.all<WaitRow>('SELECT * FROM waits WHERE resolved_at IS NULL')) {
      if (w.kind === 'approval') {
        const a = db.get<{ status: string }>('SELECT status FROM approvals WHERE id=?', w.ref);
        if (a?.status !== 'pending') this.resolve(w, `approval ${a?.status ?? 'gone'}`);
      } else if (w.kind === 'item_blocked') {
        const i = db.get<{ status: string }>('SELECT status FROM work_items WHERE id=?', w.ref);
        if (i?.status !== 'blocked') this.resolve(w, i?.status === 'cancelled' ? 'cancelled' : 'unblocked');
      } else if (w.kind === 'project_blocked') {
        const p = db.get<{ status: string }>('SELECT status FROM projects WHERE id=?', w.ref);
        if (p?.status !== 'blocked') this.resolve(w, `project ${p?.status ?? 'gone'}`);
      } else if (w.kind === 'project_done') {
        const [pid, st] = w.ref.split(':');
        const p = db.get<{ status: string }>('SELECT status FROM projects WHERE id=?', pid!);
        if (p?.status !== st) this.resolve(w, `project ${p?.status ?? 'gone'}`);
      } else if (w.kind === 'backend') {
        const pair: Record<string, string> = { 'vm.unavailable': 'vm.available', 'gates.backend_unavailable': 'gates.backend_available', 'security.sandbox_unavailable': 'security.sandbox_ok', 'security.vm_backend_unavailable': 'security.vm_backend_ok' };
        const ev = db.get<{ type: string }>('SELECT type FROM events WHERE type IN (?, ?) ORDER BY id DESC LIMIT 1', w.ref, pair[w.ref] ?? w.ref);
        if (ev?.type !== w.ref) this.resolve(w, 'recovered');
      }
    }
  }

  /** Operator acknowledgement: stops escalation for that wait only (the underlying state is unchanged). */
  ack(id: string, by: string): 'ok' | 'not found' | 'already answered' {
    const w = this.ctx.db.get<WaitRow>('SELECT * FROM waits WHERE id=?', id);
    if (!w) return 'not found';
    if (w.resolved_at || w.acked_at) return 'already answered';
    this.ctx.db.run('UPDATE waits SET acked_at=?, acked_by=? WHERE id=?', this.ctx.clock.now(), by, id);
    this.ctx.events.audit(by, 'notify.ack', { projectId: w.project_id, target: id });
    return 'ok';
  }

  openWaits(): WaitRow[] { return this.ctx.db.all<WaitRow>('SELECT * FROM waits WHERE resolved_at IS NULL ORDER BY opened_at'); }

  // ------------------------------------------------------------ delivery
  /** Startup: a send that was in flight when the process died is counted as sent (at most once, never twice). */
  recover(): void {
    const n = this.ctx.db.run("UPDATE notifications SET status='unknown', detail='process stopped while sending; counted as sent' WHERE status='sending'").changes;
    this.ctx.db.run("UPDATE waits SET message_status='unknown' WHERE message_status='sending'");
    this.ctx.db.run("UPDATE waits SET call_status='unknown' WHERE call_status='sending'");
    if (n) this.ctx.events.emit('notify.recovered', `${n} notification(s) were in flight at the last stop; counted as sent, not repeated`, { level: 'warn' });
  }

  /** Called every tick: single-flight, so a slow channel never blocks the supervisor or double-sends. */
  tick(): Promise<void> {
    if (this.busy) return this.busy;
    this.busy = (async () => { this.scan(); await this.deliver(); })().catch((e) => {
      this.ctx.log.warn('notification delivery failed', { error: (e as Error).message });
    }).finally(() => { this.busy = null; });
    return this.busy;
  }

  private record(channel: 'message' | 'call', waits: string[], status: string, detail: string, billedSeconds = 0): number {
    const now = this.ctx.clock.now(); const l = this.local(now);
    const r = this.ctx.db.run('INSERT INTO notifications(ts, channel, wait_ids, status, detail, billed_seconds, day, month) VALUES (?,?,?,?,?,?,?,?)', now, channel, JSON.stringify(waits), status, detail.slice(0, 1000), billedSeconds, l.day, l.month);
    return r.lastInsertRowid;
  }

  /** Minutes one call can cost at most (billing rounds up). */
  private callCostMin(): number { return Math.ceil(this.cfg.maxCallSeconds / this.cfg.callRoundSec) * this.cfg.callRoundSec / 60; }

  private async deliver(): Promise<void> {
    if (this.cfg.backend === 'none') return; // waits are still tracked and shown; nothing can be delivered
    const now = this.ctx.clock.now();
    const today = this.local(now).day;
    const open = this.ctx.db.all<WaitRow>('SELECT * FROM waits WHERE resolved_at IS NULL AND acked_at IS NULL ORDER BY blocking DESC, opened_at');
    // ---- messages (batched: everything due right now goes into one message)
    // A backend outage (VM host asleep, slow boots) usually heals by itself: only a lasting one reaches the phone.
    // A misconfigured backend (security.vm_backend_unavailable) never heals by itself: it keeps the normal delay.
    const after = (w: WaitRow) => (w.kind === 'backend' && w.ref !== 'security.vm_backend_unavailable'
      ? Math.max(this.cfg.messageAfterMin, this.cfg.backendMessageAfterMin) : this.cfg.messageAfterMin);
    const due = open.filter((w) => now >= w.opened_at + after(w) * 60_000 && (w.message_status === null
      // A failed send is retried every messageAfterMin, 3 attempts in all.
      || (w.message_status === 'failed' && w.message_attempts < 3 && (w.message_at ?? 0) + this.cfg.messageAfterMin * 60_000 <= now)
      // Held back by the daily cap: tried again on a later day.
      || (w.message_status === 'suppressed_quota' && w.suppressed_day !== today)));
    if (due.length && !this.quiet(now)) {
      const u = this.usage(now);
      const soft = Math.floor(this.cfg.messagesPerDay * this.cfg.messageSoftCapPct / 100);
      let send = due;
      if (u.messagesToday >= this.cfg.messagesPerDay) send = [];
      else if (u.messagesToday >= soft) send = due.filter((w) => w.blocking); // close to the cap: only what blocks work
      const skipped = due.filter((w) => !send.includes(w));
      for (const w of skipped) this.ctx.db.run("UPDATE waits SET message_status='suppressed_quota', suppressed_day=? WHERE id=?", today, w.id);
      if (skipped.length) this.record('message', skipped.map((w) => w.id), 'suppressed', `daily message quota: ${u.messagesToday}/${this.cfg.messagesPerDay} used`);
      if (send.length) await this.sendMessage(send, this.composeMessage(send));
    }
    // ---- calls: blocking waits only; one call covers everything due now; quiet hours and quota respected
    const month = this.local(now).month;
    // A wait whose call was paused for quota becomes callable again in a later month.
    const callable = this.ctx.db.all<WaitRow>(`SELECT * FROM waits WHERE resolved_at IS NULL AND acked_at IS NULL AND call_eligible=1 AND blocking=1
      AND (call_status IS NULL OR (call_status='quota_paused' AND COALESCE(call_paused_month, '') != '${month.replace(/[^0-9-]/g, '')}'))
      AND (message_status IN ('sent','unknown','suppressed_quota') OR (message_status='failed' AND message_attempts >= 3)) ORDER BY opened_at`).filter((w) => {
      let earliest = w.opened_at + this.cfg.callAfterMin * 60_000;
      // A message held by quiet hours (or retried) went out late: the call still waits minCallGapMin after it.
      const held = w.message_at !== null && w.message_at > w.opened_at + this.cfg.messageAfterMin * 60_000 + 60_000;
      if (held) earliest = Math.max(earliest, w.message_at! + this.cfg.minCallGapMin * 60_000);
      return now >= earliest;
    });
    if (!callable.length || this.callWindowClosed(now)) return;
    const u = this.usage(now);
    if (u.callMinutesLeft - this.callCostMin() < this.cfg.callReserveMin) {
      const fresh = callable.filter((w) => w.call_status !== 'quota_paused'); // already told about this month's pause
      for (const w of callable) this.ctx.db.run("UPDATE waits SET call_status='quota_paused', call_paused_month=? WHERE id=?", month, w.id);
      if (fresh.length && this.usage(now).messagesToday < this.cfg.messagesPerDay) {
        const list = fresh.slice(0, 5).map((w) => `${w.title.slice(0, 120)} [ack: orchestrator ack ${w.id}]`).join('\n');
        await this.sendMessage(fresh, `[orchestrator] still waiting on you; calls are paused for quota (${u.callMinutesLeft} of ${u.callMinutesPerMonth} call-minutes left this month, reserve ${this.cfg.callReserveMin}):\n${list}`, true);
      }
      return;
    }
    await this.call(callable);
  }

  private async safely<T extends { ok: boolean; error?: string }>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { return { ok: false, error: `channel error: ${(e as Error).message}` } as T; }
  }

  /** A channel that throws mid-call may already have rung the phone: treat it as uncertain (billed at the maximum). */
  private async safelyCall(text: string): Promise<{ ok: boolean; seconds?: number; error?: string; uncertain?: boolean }> {
    try { return await this.notifier.placeCall(text, this.cfg.maxCallSeconds); } catch (e) { return { ok: false, uncertain: true, error: `channel error: ${(e as Error).message}` }; }
  }

  composeMessage(ws: WaitRow[]): string {
    const lines = ws.slice(0, 8).map((w, i) => `${i + 1}) ${w.title.slice(0, 160)} [ack: orchestrator ack ${w.id}]`);
    if (ws.length > 8) lines.push(`…and ${ws.length - 8} more (orchestrator status)`);
    return `[orchestrator] ${ws.length} thing(s) need you:\n${lines.join('\n')}`;
  }

  private async sendMessage(ws: WaitRow[], text: string, followUp = false): Promise<void> {
    const ids = ws.map((w) => w.id);
    // Mark first (durable), then send: a crash in between counts as sent rather than sending twice.
    const nid = this.record('message', ids, 'sending', followUp ? 'calls paused for quota' : `${ids.length} wait(s)`);
    // message_at is set with 'sending', so a send recovered as 'unknown' still has its time (held-message rule).
    if (!followUp) for (const id of ids) this.ctx.db.run("UPDATE waits SET message_status='sending', message_at=? WHERE id=?", this.ctx.clock.now(), id);
    const r = await this.safely(() => this.notifier.sendMessage(text));
    const now = this.ctx.clock.now();
    const status = r.ok ? 'sent' : r.uncertain ? 'unknown' : 'failed';
    this.ctx.db.run('UPDATE notifications SET status=?, detail=COALESCE(?, detail) WHERE id=?', status, r.error ?? null, nid);
    if (!followUp) {
      for (const id of ids) this.ctx.db.run('UPDATE waits SET message_status=?, message_at=?, message_attempts=message_attempts+1 WHERE id=?', status, now, id);
      if (!r.ok && !r.uncertain) for (const w of this.ctx.db.all<WaitRow>(`SELECT * FROM waits WHERE id IN (${ids.map(() => '?').join(',')}) AND message_attempts >= 3`, ...ids)) {
        this.ctx.events.emit('notify.escalation_failed', `could not message the operator after 3 attempts${w.call_eligible && w.blocking ? '; escalating to a call' : ''}: ${w.title.slice(0, 160)}`, { level: 'error', data: { wait: w.id } });
        this.ctx.events.audit('supervisor', 'notify.escalation_failed', { projectId: w.project_id, target: w.id });
      }
    }
    this.ctx.events.emit(r.ok ? 'notify.message_sent' : r.uncertain ? 'notify.message_unknown' : 'notify.message_failed', `${r.ok ? 'message sent' : r.uncertain ? 'message delivery unconfirmed (counted, not retried)' : 'message FAILED'} via ${this.notifier.name}: ${ids.length} wait(s)${r.error ? ` (${r.error})` : ''}`, { level: r.ok ? 'info' : 'warn', data: { waits: ids } });
    this.ctx.events.audit('supervisor', 'notify.message', { detail: { waits: ids, ok: r.ok, channel: this.notifier.name } });
  }

  /** Operator-requested channel check: one message or one short call, recorded and counted against the quotas like
   *  any other notification. A call is refused when it would breach the monthly reserve. */
  async test(kind: 'message' | 'call'): Promise<{ ok: boolean; detail: string }> {
    const now = this.ctx.clock.now(); const u = this.usage(now);
    if (kind === 'message') {
      if (u.messagesToday >= this.cfg.messagesPerDay) return { ok: false, detail: `refused: daily message quota used (${u.messagesToday}/${this.cfg.messagesPerDay})` };
      const nid = this.record('message', [], 'sending', 'operator test message');
      const r = await this.safely(() => this.notifier.sendMessage('[orchestrator] Test message: notifications from the control plane reach this phone. No action needed.'));
      const status = r.ok ? 'sent' : r.uncertain ? 'unknown' : 'failed';
      this.ctx.db.run('UPDATE notifications SET status=?, detail=COALESCE(?, detail) WHERE id=?', status, r.error ?? null, nid);
      this.ctx.events.audit('cli', 'notify.test_message', { detail: { status, channel: this.notifier.name } });
      return { ok: r.ok, detail: `message ${status} via ${this.notifier.name}${r.error ? ` (${r.error})` : ''}` };
    }
    if (u.callMinutesLeft - this.callCostMin() < this.cfg.callReserveMin) return { ok: false, detail: `refused: ${u.callMinutesLeft} call-minutes left, a call costs up to ${this.callCostMin()}, reserve ${this.cfg.callReserveMin}` };
    const maxBilled = this.callCostMin() * 60;
    const nid = this.record('call', [], 'sending', 'operator test call', maxBilled);
    const r = await this.safelyCall('Orchestrator test call: notifications work. No action needed; you can hang up.');
    const reported = Math.min(r.seconds ?? this.cfg.maxCallSeconds, this.cfg.maxCallSeconds);
    const seconds = r.ok ? Math.ceil(reported / this.cfg.callRoundSec) * this.cfg.callRoundSec : r.uncertain ? maxBilled : 0;
    const status = r.ok ? 'sent' : r.uncertain ? 'unknown' : 'failed';
    this.ctx.db.run('UPDATE notifications SET status=?, billed_seconds=?, detail=COALESCE(?, detail) WHERE id=?', status, seconds, r.error ?? null, nid);
    this.ctx.events.audit('cli', 'notify.test_call', { detail: { status, seconds, channel: this.notifier.name } });
    return { ok: r.ok, detail: `call ${status} via ${this.notifier.name}, ${seconds}s billed${r.error ? ` (${r.error})` : ''}` };
  }

  /** One short call covers every blocking wait due now. */
  private async call(ws: WaitRow[]): Promise<void> {
    const ids = ws.map((w) => w.id);
    const text = ws.length === 1 ? `Orchestrator needs you: ${ws[0]!.title.slice(0, 120)}` : `Orchestrator needs you: ${ws.length} things are waiting, first: ${ws[0]!.title.slice(0, 80)}`;
    const maxBilled = this.callCostMin() * 60;
    // Recorded at the maximum cost first: a crash mid-call still counts what the call could have used.
    const nid = this.record('call', ids, 'sending', `call for ${ids.length} wait(s)`, maxBilled);
    for (const id of ids) this.ctx.db.run("UPDATE waits SET call_status='sending' WHERE id=?", id);
    const r = await this.safelyCall(text);
    const reported = Math.min(r.seconds ?? this.cfg.maxCallSeconds, this.cfg.maxCallSeconds);
    // A call that may have rung (cut off at the cap, or an unknown outcome) costs the maximum, never 0.
    const seconds = r.ok ? Math.ceil(reported / this.cfg.callRoundSec) * this.cfg.callRoundSec : r.uncertain ? maxBilled : 0;
    const status = r.ok ? 'sent' : r.uncertain ? 'unknown' : 'failed';
    this.ctx.db.run('UPDATE notifications SET status=?, billed_seconds=?, detail=COALESCE(?, detail) WHERE id=?', status, seconds, r.error ?? null, nid);
    for (const id of ids) this.ctx.db.run('UPDATE waits SET call_status=?, call_at=? WHERE id=?', status, this.ctx.clock.now(), id);
    this.ctx.events.emit(r.ok ? 'notify.call_placed' : r.uncertain ? 'notify.call_unknown' : 'notify.call_failed', `${r.ok ? `call placed (${seconds}s billed)` : r.uncertain ? `call outcome unknown (${seconds}s billed, not retried)` : 'call FAILED'} via ${this.notifier.name}: ${ids.length} wait(s)${r.error ? ` (${r.error})` : ''}`, { level: r.ok ? 'info' : 'warn', data: { waits: ids } });
    this.ctx.events.audit('supervisor', 'notify.call', { detail: { waits: ids, ok: r.ok, seconds } });
  }
}
