// Operator notifications and escalation against a fake notifier and a manual clock: 5-minute message, 15-minute
// call for blocking waits, quiet hours (23:00–07:00 America/Chicago; calls not before 07:15), ack, batching,
// daily message cap, monthly call-minute reserve, quota rollover and restarts mid-count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Escalation, FakeNotifier } from '../src/notify/escalation.js';
import { makeHarness, newDemoProject, type Harness } from './support/harness.js';
import { Store } from '../src/engine/store.js';
import type { SimBehaviour } from '../src/providers/simulated.js';

const none: SimBehaviour = () => ({ ok: false, failure: { cls: 'unknown', message: 'no agents' } }) as never;
// 2026-11-28 is CST (UTC-6): local noon = 18:00 UTC.
const chicago = (h: number, m = 0, day = 28, month = 11) => Date.UTC(2026, month - 1, day, h + 6, m);
const MIN = 60_000;

function setup(at: number, tweak: Parameters<typeof makeHarness>[1] = () => {}): { h: Harness; fake: FakeNotifier; esc: Escalation } {
  const h = makeHarness(none, (c) => { c.notify.backend = 'fake'; tweak(c); });
  h.clock.set(at);
  const fake = new FakeNotifier();
  return { h, fake, esc: new Escalation(h.ctx, fake) };
}
const approval = (h: Harness, n = 1) => h.ctx.policy.request('human_review_required', `PR #${n} needs a human review`, { requestedBy: 'test', dedup: `t:${n}` });
async function at(h: Harness, esc: Escalation, ms: number): Promise<void> { h.clock.set(ms); await esc.tick(); }

test('escalation: message after 5 min, one short call after 15 min, nothing more; answering stops it', async () => {
  const { h, fake, esc } = setup(chicago(12));
  try {
    const a = approval(h);
    await at(h, esc, chicago(12, 4));
    assert.equal(fake.messages.length, 0, 'not before 5 minutes');
    await at(h, esc, chicago(12, 5));
    assert.equal(fake.messages.length, 1);
    assert.match(fake.messages[0]!, /PR #1 needs a human review/);
    assert.match(fake.messages[0]!, /orchestrator ack wait_approval_/);
    await at(h, esc, chicago(12, 14));
    assert.equal(fake.calls.length, 0, 'not before 15 minutes');
    await at(h, esc, chicago(12, 15));
    assert.equal(fake.calls.length, 1, 'the call goes out at exactly 15 minutes');
    assert.ok(fake.calls[0]!.maxSeconds <= 45 && fake.calls[0]!.text.length < 160, 'calls are short');
    for (let m = 21; m < 120; m += 7) await at(h, esc, chicago(12, m));
    assert.equal(fake.messages.length, 1, 'at most one message per wait');
    assert.equal(fake.calls.length, 1, 'at most one call per wait');
    // A second wait answered before its message: nothing is sent.
    const b = approval(h, 2);
    await at(h, esc, chicago(14, 0));
    h.ctx.policy.decide(b.id, true, 'operator');
    await at(h, esc, chicago(14, 10));
    assert.equal(fake.messages.length, 1);
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE ref=? AND resolved_how='approval approved'", b.id));
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='notify.call'"), 'notifications are audited');
    void a;
  } finally { h.cleanup(); }
});

test('escalation: quiet hours hold messages until 07:00 and calls until 07:15 (>= 15 min after the message)', async () => {
  const { h, fake, esc } = setup(chicago(22, 58));
  try {
    approval(h);
    for (let t = chicago(23, 3); t < chicago(7, 0, 29); t += 20 * MIN) await at(h, esc, t);
    assert.equal(fake.messages.length + fake.calls.length, 0, 'nothing during quiet hours');
    await at(h, esc, chicago(7, 0, 29));
    assert.equal(fake.messages.length, 1, 'held message goes out at 07:00');
    await at(h, esc, chicago(7, 10, 29));
    assert.equal(fake.calls.length, 0, 'no call before 07:15');
    await at(h, esc, chicago(7, 15, 29));
    assert.equal(fake.calls.length, 1, 'call at 07:15: 15 minutes after the message');
  } finally { h.cleanup(); }
  // A held message at 07:00 with calls allowed from 07:05: the call still waits 15 minutes after that message.
  const s2 = setup(chicago(6, 30, 29), (c) => { c.notify.callNotBefore = '07:05'; });
  try {
    approval(s2.h);
    await at(s2.h, s2.esc, chicago(7, 0, 29));
    assert.equal(s2.fake.messages.length, 1);
    await at(s2.h, s2.esc, chicago(7, 10, 29));
    assert.equal(s2.fake.calls.length, 0, 'not sooner than 15 minutes after a held message');
    await at(s2.h, s2.esc, chicago(7, 15, 29));
    assert.equal(s2.fake.calls.length, 1);
  } finally { s2.h.cleanup(); }
});

test('escalation: an ack stops escalation for that wait only; batching puts simultaneous waits in one message', async () => {
  const { h, fake, esc } = setup(chicago(10));
  try {
    approval(h, 1); approval(h, 2); approval(h, 3);
    await at(h, esc, chicago(10, 6));
    assert.equal(fake.messages.length, 1, 'three waits, one message');
    assert.match(fake.messages[0]!, /3 thing\(s\) need you/);
    const first = esc.openWaits()[0]!;
    assert.equal(esc.ack(first.id, 'cli'), 'ok');
    assert.equal(esc.ack(first.id, 'cli'), 'already answered');
    await at(h, esc, chicago(10, 30));
    assert.equal(fake.calls.length, 1, 'one call covers every wait due at the same time');
    assert.match(fake.calls[0]!.text, /2 things are waiting/, 'the acked wait is not part of it');
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE id=? AND call_status IS NULL", first.id));
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='notify.ack'"));
  } finally { h.cleanup(); }
});

test('live finding: a flapping VM-host outage (slow boots) pages only once it lasts backendMessageAfterMin', async () => {
  const { h, fake, esc } = setup(chicago(9));
  try {
    h.ctx.events.emit('gates.backend_unavailable', 'quality gates are waiting for the VM backend: Guest did not finish cloud-init before the SSH deadline', { level: 'warn' });
    await at(h, esc, chicago(9, 0)); await at(h, esc, chicago(9, 10));
    assert.equal(fake.messages.length, 0, 'not after the normal 5 minutes');
    h.ctx.events.emit('gates.backend_available', 'back', { level: 'info' }); // healed by itself
    await at(h, esc, chicago(9, 12));
    h.ctx.events.emit('gates.backend_unavailable', 'quality gates are waiting for the VM backend: Guest did not finish cloud-init before the SSH deadline', { level: 'warn' });
    await at(h, esc, chicago(9, 13)); await at(h, esc, chicago(9, 30));
    assert.equal(fake.messages.length, 0, 'a new short outage is not a page either');
    await at(h, esc, chicago(9, 44));
    assert.equal(fake.messages.length, 1, 'an outage lasting 30 minutes is reported');
  } finally { h.cleanup(); }
});

test('live finding: a full VM host (memory, slot, VM count) waits but never pages the operator; real outages still do', async () => {
  const { h, fake, esc } = setup(chicago(9));
  try {
    for (const msg of ['could not provision a VM: Lease x devvm: Aggregate ram_mib limit reached', 'devvm: unavailable: Host RAM reserve would be breached',
      'No SSH port is available', 'Concurrent VM limit reached']) {
      h.ctx.events.emit('vm.unavailable', `agent work is waiting for the VM host: ${msg}`, { level: 'warn' });
      h.ctx.events.emit('gates.backend_unavailable', `quality gates are waiting for the VM backend: ${msg}`, { level: 'warn' });
      await at(h, esc, chicago(9, 0)); await at(h, esc, chicago(9, 10));
      assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM waits WHERE kind='backend' AND resolved_at IS NULL")!.n, 0, msg);
    }
    assert.equal(fake.messages.length, 0, 'no text for a busy host');
    h.ctx.events.emit('vm.unavailable', 'agent work is waiting for the VM host: Host disk reserve would be breached', { level: 'warn' });
    await at(h, esc, chicago(9, 20));
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM waits WHERE kind='backend' AND resolved_at IS NULL")!.n, 1, 'disk full still needs the operator');
    // Through the real hold path: busy first, then the host really fails, must still reach the operator.
    const { holdGates } = await import('../src/engine/gate-backend.js');
    holdGates(h.ctx, 'devvm: unavailable: Aggregate ram_mib limit reached');
    await at(h, esc, chicago(9, 30));
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM waits WHERE ref='gates.backend_unavailable' AND resolved_at IS NULL")!.n, 0, 'busy: no wait');
    holdGates(h.ctx, 'devvm: unavailable: Guest did not finish cloud-init before the SSH deadline');
    await at(h, esc, chicago(9, 40));
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM waits WHERE ref='gates.backend_unavailable' AND resolved_at IS NULL")!.n, 1, 'a real failure after busy escalates');
  } finally { h.cleanup(); }
});

test('escalation: informational waits (project completed) get a message, never a call; backend outages are reported and resolve', async () => {
  const { h, fake, esc } = setup(chicago(9));
  try {
    h.ctx.db.run("INSERT INTO projects(id, name, goal_text, goal_sha256, status, repo_mode, repo_source, workspace_dir, settings, created_at, updated_at) VALUES ('prj_t', 'demo', 'g', 's', 'completed', 'local', 'x', '/tmp/x', '{}', 0, 0)");
    h.ctx.events.emit('vm.unavailable', 'agent work is waiting for the VM host: PC asleep', { level: 'warn' });
    await at(h, esc, chicago(9, 0)); // first seen now
    await at(h, esc, chicago(9, 6));
    assert.equal(fake.messages.length, 1);
    assert.match(fake.messages[0]!, /project demo completed/);
    assert.doesNotMatch(fake.messages[0]!, /agent VMs unavailable/, 'a backend outage waits backendMessageAfterMin');
    await at(h, esc, chicago(9, 31));
    assert.equal(fake.messages.length, 2);
    assert.match(fake.messages[1]!, /agent VMs unavailable/);
    await at(h, esc, chicago(10, 0));
    assert.equal(fake.calls.length, 0, 'neither is call-eligible');
    h.ctx.events.emit('vm.available', 'back', { level: 'info' });
    await at(h, esc, chicago(10, 1));
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE kind='backend' AND resolved_how='recovered'"));
  } finally { h.cleanup(); }
});

test('quotas: daily message cap (soft cap sends only blocking), monthly call reserve pauses calls with a message, rollover, restart mid-count', async () => {
  const { h, fake, esc } = setup(chicago(8), (c) => { c.notify.messagesPerDay = 10; c.notify.messageSoftCapPct = 80; c.notify.callMinutesPerMonth = 3; c.notify.callReserveMin = 2; });
  try {
    // 8 messages already sent today (restart mid-count: the usage lives in SQLite, not memory).
    const l = esc.local(h.clock.now());
    for (let i = 0; i < 8; i++) h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'message', '[]', 'sent', 0, ?, ?)", h.clock.now(), l.day, l.month);
    const fresh = new Escalation(h.ctx, fake);
    assert.equal(fresh.usage().messagesToday, 8);
    h.ctx.db.run("INSERT INTO projects(id, name, goal_text, goal_sha256, status, repo_mode, repo_source, workspace_dir, settings, created_at, updated_at) VALUES ('prj_q', 'quiet', 'g', 's', 'completed', 'local', 'x', '/tmp/x', '{}', 0, 0)");
    approval(h, 1);
    await at(h, fresh, chicago(8, 0));
    await at(h, fresh, chicago(8, 6));
    assert.equal(fake.messages.length, 1);
    assert.doesNotMatch(fake.messages[0]!, /project quiet/, 'near the cap only blocking waits are sent');
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE kind='project_done' AND message_status='suppressed_quota'"));
    // With 3 call-minutes, a 2-minute reserve and calls costing at most 1 minute: one call fits (3-1 >= 2), then calls pause.
    await at(h, fresh, chicago(8, 21));
    assert.equal(fake.calls.length, 1);
    assert.equal(fresh.usage().callMinutesLeft, 2);
    assert.equal(fresh.usage().callsPaused, true);
    approval(h, 2); approval(h, 3);
    await at(h, fresh, chicago(9, 0)); // 10th message of the day (cap reached), both waits in it
    await at(h, fresh, chicago(9, 20));
    assert.equal(fake.calls.length, 1, 'calls paused at the reserve');
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM waits WHERE call_status='quota_paused'")!.n, 2);
    assert.equal(fresh.usage().messagesToday, 10, 'the cap is never exceeded (the pause notice was suppressed at the cap)');
    // Rollover: a new day resets messages; a new month resets call-minutes.
    assert.equal(fresh.usage(chicago(9, 0, 29)).messagesToday, 0);
    assert.equal(fresh.usage(chicago(9, 0, 1, 12)).callMinutesLeft, 3);
    // A send in flight at a crash is counted once and never repeated.
    h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'call', '[]', 'sending', 60, ?, ?)", h.clock.now(), l.day, l.month);
    new Escalation(h.ctx, fake).recover();
    assert.ok(h.ctx.db.get("SELECT 1 FROM notifications WHERE status='unknown'"));
  } finally { h.cleanup(); }
});

test('escalation: timers are durable across a restart (no duplicate message), and the supervisor wires ack', async () => {
  const { h, fake, esc } = setup(chicago(12));
  try {
    approval(h);
    await at(h, esc, chicago(12, 6));
    assert.equal(fake.messages.length, 1);
    const again = new Escalation(h.ctx, fake); // restart
    again.recover();
    await at(h, again, chicago(12, 8));
    assert.equal(fake.messages.length, 1, 'no duplicate after restart');
    const w = again.openWaits()[0]!;
    h.ctx.db.run("INSERT INTO commands(project_id, command, args, issued_by, status, created_at) VALUES (NULL, 'ack', ?, 'cli', 'pending', ?)", JSON.stringify({ id: w.id }), h.clock.now());
    h.sup.processCommands();
    assert.ok(h.ctx.db.get('SELECT 1 FROM waits WHERE id=? AND acked_by=?', w.id, 'cli'));
  } finally { h.cleanup(); }
});

test('review#67: no event flood; a throwing channel; suppression retried next day; exhausted retries still call; one batched pause notice; cost-aware reserve; crash mid-call billed', async () => {
  // 1. Ticking does not re-announce an open wait.
  const a = setup(chicago(12));
  try {
    approval(a.h);
    for (let i = 0; i < 10; i++) await at(a.h, a.esc, chicago(12, 0) + i * 2000);
    assert.equal(a.h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type='notify.wait_opened'")!.n, 1);
  } finally { a.h.cleanup(); }
  // 3 + 5. A channel that throws is a failed send; after 3 failures a blocking wait escalates to a call anyway.
  const b = setup(chicago(12));
  try {
    let throwMsgs = true;
    const orig = b.fake.sendMessage.bind(b.fake);
    b.fake.sendMessage = async (t: string) => { if (throwMsgs) throw new Error('network down'); return orig(t); };
    approval(b.h);
    for (let m = 5; m <= 40; m += 5) await at(b.h, b.esc, chicago(12, m));
    const w = b.esc.openWaits()[0]!;
    assert.equal(w.message_status, 'failed');
    assert.equal(w.message_attempts, 3);
    assert.ok(b.h.ctx.db.get("SELECT 1 FROM events WHERE type='notify.escalation_failed'"));
    assert.equal(b.fake.calls.length, 1, 'escalated to a call despite the failed messages');
    throwMsgs = false;
  } finally { b.h.cleanup(); }
  // 4. A wait held back by the daily cap is messaged on a later day.
  const c = setup(chicago(20), (cfg) => { cfg.notify.messagesPerDay = 2; });
  try {
    const l = c.esc.local(c.h.clock.now());
    for (let i = 0; i < 2; i++) c.h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'message', '[]', 'sent', 0, ?, ?)", c.h.clock.now(), l.day, l.month);
    c.h.ctx.events.emit('vm.unavailable', 'PC asleep', { level: 'warn' });
    await at(c.h, c.esc, chicago(20, 0));
    await at(c.h, c.esc, chicago(20, 10));
    assert.equal(c.fake.messages.length, 0);
    await at(c.h, c.esc, chicago(7, 0, 29));
    assert.equal(c.fake.messages.length, 1, 'retried the next day');
  } finally { c.h.cleanup(); }
  // 6 + 9. One batched pause notice; the reserve accounts for the next call's cost; billed seconds are clamped.
  const d = setup(chicago(10), (cfg) => { cfg.notify.callMinutesPerMonth = 3; cfg.notify.callReserveMin = 0; cfg.notify.maxCallSeconds = 120; });
  try {
    d.fake.callSeconds = 999; // a channel that over-reports
    for (let i = 1; i <= 4; i++) approval(d.h, i);
    await at(d.h, d.esc, chicago(10, 5));
    await at(d.h, d.esc, chicago(10, 15));
    assert.equal(d.fake.calls.length, 1);
    assert.equal(d.esc.usage().callMinutesThisMonth, 2, 'billed at most maxCallSeconds (rounded up)');
    approval(d.h, 5); approval(d.h, 6);
    await at(d.h, d.esc, chicago(11, 0));
    await at(d.h, d.esc, chicago(11, 15));
    assert.equal(d.fake.calls.length, 1, '1 minute left cannot fit a 2-minute call: paused, never over the cap');
    const pauses = d.fake.messages.filter((m) => /calls are paused/.test(m));
    assert.equal(pauses.length, 1, 'one batched pause notice');
    assert.match(pauses[0]!, /PR #5 [\s\S]*PR #6 /);
  } finally { d.h.cleanup(); }
  // 10. A crash mid-call counts the call at its maximum cost.
  const e = setup(chicago(12));
  try {
    let resolveCall: () => void = () => {};
    e.fake.placeCall = () => new Promise((r) => { resolveCall = () => r({ ok: true, seconds: 10 }); });
    approval(e.h);
    await at(e.h, e.esc, chicago(12, 5));
    e.h.clock.set(chicago(12, 15));
    void e.esc.tick();
    await new Promise((r) => setTimeout(r, 20));
    new Escalation(e.h.ctx, e.fake).recover(); // the process "died" while the call was in flight
    assert.equal(e.esc.usage().callMinutesThisMonth, 1, 'counted at the 45 s maximum, rounded to a minute');
    resolveCall();
  } finally { e.h.cleanup(); }
});

test('review#67 r2: a call paused for quota is placed after the month rolls over', async () => {
  const { h, fake, esc } = setup(chicago(10, 0, 30), (c) => { c.notify.callMinutesPerMonth = 2; c.notify.callReserveMin = 2; });
  try {
    approval(h);
    await at(h, esc, chicago(10, 5, 30));
    await at(h, esc, chicago(10, 15, 30));
    assert.equal(fake.calls.length, 0);
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE call_status='quota_paused'"));
    await at(h, esc, chicago(10, 20, 30));
    assert.equal(fake.messages.filter((m) => /calls are paused/.test(m)).length, 1, 'one pause notice per month');
    // December: a fresh call-minute budget (2 - 1 is still under the reserve, so raise the budget the way an operator would).
    h.ctx.cfg.notify.callMinutesPerMonth = 10;
    await at(h, esc, chicago(9, 0, 1, 12));
    assert.equal(fake.calls.length, 1, 'called in the new month');
  } finally { h.cleanup(); }
});

test('escalation: items blocked only behind a blocked item are not separate waits', async () => {
  const { h, fake, esc } = setup(chicago(12));
  try {
    const p = newDemoProject(h, '# Goal\nBuild a small command-line tool that prints a greeting. It must have tests and a README describing usage.');
    const store = new Store(h.ctx.db, h.ctx.clock);
    const mk = (key: string) => store.createWorkItem(p.id, { key, type: 'feature', title: key, description: 'd', acceptance: ['a'], requirement_keys: [], depends_on: [], paths: [], role: 'backend_engineer', complexity: 'low', priority: 1, milestone: null, source: 'test' });
    const root = mk('W-901'); const child = mk('W-902');
    store.transition(root.id, [root.status], 'blocked', {}, 'agent reported blocked: needs the operator');
    store.transition(child.id, [child.status], 'blocked', {}, 'dependency W-901 is blocked or cancelled');
    // Behind a blocked decision (which has no wait of its own) the item still waits.
    h.ctx.db.run("INSERT INTO decisions(id, project_id, key, title, problem, status, created_at, updated_at) VALUES ('dec_t', ?, 'D-777', 't', 'p', 'blocked', 0, 0)", p.id);
    const viaDecision = mk('W-903');
    store.transition(viaDecision.id, [viaDecision.status], 'blocked', {}, 'dependency D-777 is blocked or cancelled');
    await at(h, esc, chicago(12, 6));
    const waits = h.ctx.db.all<{ title: string }>("SELECT title FROM waits WHERE kind='item_blocked' ORDER BY title").map((r) => r.title.slice(0, 5));
    assert.deepEqual(waits, ['W-901', 'W-903'], 'the root block and the decision-blocked item wait; the cascaded child does not');
    await at(h, esc, chicago(12, 12));
    assert.doesNotMatch(fake.messages.join('\n'), /W-902/);
  } finally { h.cleanup(); }
});
