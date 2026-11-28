// Operator notifications and escalation against a fake notifier and a manual clock: 5-minute message, 15-minute
// call for blocking waits, quiet hours (23:00–07:00 America/Chicago; calls not before 07:15), ack, batching,
// daily message cap, monthly call-minute reserve, quota rollover and restarts mid-count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Escalation, FakeNotifier } from '../src/notify/escalation.js';
import { makeHarness, type Harness } from './support/harness.js';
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
    await at(h, esc, chicago(12, 20));
    assert.equal(fake.calls.length, 1);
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
  // Message at 07:05 → the call waits for message + 15 min (07:20), not just 07:15.
  const s2 = setup(chicago(7, 0, 29));
  try {
    approval(s2.h);
    await at(s2.h, s2.esc, chicago(7, 5, 29));
    assert.equal(s2.fake.messages.length, 1);
    await at(s2.h, s2.esc, chicago(7, 16, 29));
    assert.equal(s2.fake.calls.length, 0);
    await at(s2.h, s2.esc, chicago(7, 20, 29));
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
    assert.equal(fake.calls.length, 2, 'the acked wait is not called; the others are');
    assert.ok(!fake.calls.some((c) => c.text.includes('PR #1 ')), 'no call for the acked wait');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='notify.ack'"));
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
    assert.match(fake.messages[0]!, /agent VMs unavailable/);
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
    // First call uses 1 minute (rounded up): 3 - 1 = 2 left = the reserve → the next call is replaced by a message.
    await at(h, fresh, chicago(8, 21));
    assert.equal(fake.calls.length, 1);
    assert.equal(fresh.usage().callMinutesLeft, 2);
    assert.equal(fresh.usage().callsPaused, false);
    approval(h, 2);
    await at(h, fresh, chicago(9, 0));
    await at(h, fresh, chicago(9, 20));
    // 2 left is not below the 2-minute reserve: second call goes out, leaving 1 < reserve.
    assert.equal(fake.calls.length, 2);
    assert.equal(fresh.usage().callsPaused, true);
    approval(h, 3);
    await at(h, fresh, chicago(10, 0)); // message (10th today: cap reached afterwards)
    await at(h, fresh, chicago(10, 20));
    assert.equal(fake.calls.length, 2, 'calls paused below the reserve');
    assert.ok(h.ctx.db.get("SELECT 1 FROM waits WHERE call_status='quota_paused'"));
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
