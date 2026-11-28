// AgentRing channel against a fake MCP server (no network): the JSON-RPC handshake, JSON and SSE answers, the session
// header, sent/failed/uncertain outcomes, the hard client-side call cap, and full-cost billing for uncertain calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentRingNotifier, parseRpc, type Fetch } from '../src/notify/agentring.js';
import { Escalation, type Notifier } from '../src/notify/escalation.js';
import { makeHarness } from './support/harness.js';
import type { SimBehaviour } from '../src/providers/simulated.js';

type Seen = { method: string; headers: Record<string, string>; params?: { name?: string; arguments?: Record<string, unknown> } };
type Tool = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

function home(key = 'ak_test_123'): string {
  const h = mkdtempSync(join(tmpdir(), 'agentring-'));
  mkdirSync(join(h, 'secrets'));
  writeFileSync(join(h, 'secrets', 'agentring.env'), `export AGENTRING_API_KEY=${key}\n`, { mode: 0o600 });
  return h;
}

/** A fake Streamable-HTTP MCP server. `tool` answers tools/call; `sse` answers as an event stream. */
function server(tool: Tool, opts: { sse?: boolean; initStatus?: number } = {}): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f: Fetch = async (_url, init) => {
    const msg = JSON.parse(init.body) as { id?: number; method: string; params?: Seen['params'] };
    seen.push({ method: msg.method, headers: init.headers, params: msg.params });
    const headers = { 'mcp-session-id': 'sess-1', 'content-type': opts.sse ? 'text/event-stream' : 'application/json' };
    if (msg.method === 'initialize' && opts.initStatus) return new Response('nope', { status: opts.initStatus });
    if (msg.id === undefined) return new Response(null, { status: 202, headers: { 'mcp-session-id': 'sess-1' } });
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', serverInfo: { name: 'fake' } } : await tool(msg.params!.name!, msg.params!.arguments!, init.signal);
    const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
    return new Response(opts.sse ? `event: message\ndata: ${body}\n\n` : body, { status: 200, headers });
  };
  return { fetch: f, seen };
}
const ok = async () => ({ content: [{ type: 'text', text: '{"msg_id":"m1"}' }] });

test('agentring: message handshake (JSON and SSE), bearer key, session header echoed, tool arguments', async () => {
  const h = home();
  try {
    for (const sse of [false, true]) {
      const s = server(ok, { sse });
      assert.deepEqual(await new AgentRingNotifier(h, s.fetch).sendMessage('hello'), { ok: true });
      assert.deepEqual(s.seen.map((x) => x.method), ['initialize', 'notifications/initialized', 'tools/call']);
      assert.ok(s.seen.every((x) => x.headers.authorization === 'Bearer ak_test_123'));
      assert.equal(s.seen[0]!.headers['mcp-session-id'], undefined);
      assert.ok(s.seen.slice(1).every((x) => x.headers['mcp-session-id'] === 'sess-1'), 'session id echoed');
      assert.deepEqual(s.seen[2]!.params, { name: 'send_message', arguments: { text: 'hello' } });
    }
    assert.deepEqual(parseRpc('data: {"jsonrpc":"2.0","method":"x"}\n\ndata: {"jsonrpc":"2.0","id":2,"result":7}\n\n', 'text/event-stream', 2), { jsonrpc: '2.0', id: 2, result: 7 });
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('agentring: rejected = failed; unreachable before the tool = failed; lost after sending = uncertain; bad credential = no request', async () => {
  const h = home();
  try {
    const rejected = server(async () => ({ isError: true, content: [] }));
    assert.deepEqual(await new AgentRingNotifier(h, rejected.fetch).sendMessage('x'), { ok: false, error: 'AgentRing rejected the message' });
    const down = server(ok, { initStatus: 503 });
    const r1 = await new AgentRingNotifier(h, down.fetch).sendMessage('x');
    assert.equal(r1.ok, false); assert.equal(r1.uncertain, undefined, 'nothing was sent');
    const lost = server(async () => { throw new Error('socket hang up'); });
    assert.deepEqual(await new AgentRingNotifier(h, lost.fetch).sendMessage('x'), { ok: false, uncertain: true, error: 'AgentRing delivery could not be confirmed' });
    const bad = home('');
    try {
      const s = server(ok);
      assert.equal((await new AgentRingNotifier(bad, s.fetch).sendMessage('x')).ok, false);
      assert.equal((await new AgentRingNotifier(bad, s.fetch).placeCall('x', 45)).ok, false);
      assert.equal(s.seen.length, 0, 'no request without a valid key');
    } finally { rmSync(bad, { recursive: true, force: true }); }
    assert.equal((await new AgentRingNotifier(h, server(ok).fetch).sendMessage('y'.repeat(4001))).ok, false);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('agentring: calls use the call tool, are billed at the cap, and are cut off client-side at maxSeconds', async () => {
  const h = home();
  try {
    const s = server(ok);
    const r = await new AgentRingNotifier(h, s.fetch).placeCall('Orchestrator needs you: PR #1', 45);
    assert.deepEqual(r, { ok: true, seconds: 45 });
    assert.equal(s.seen[2]!.params!.name, 'call');
    assert.match(String(s.seen[2]!.params!.arguments!.reason), /PR #1/);
    // A call that never ends: the request is aborted at the cap and billed in full.
    const hang = server((_n, _a, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason))));
    const t0 = Date.now();
    const cut = await new AgentRingNotifier(h, hang.fetch).placeCall('x', 1);
    const took = Date.now() - t0;
    assert.ok(took >= 900 && took < 5000, `aborted at the cap (${took} ms)`);
    assert.equal(cut.ok, false); assert.equal(cut.uncertain, true); assert.equal(cut.seconds, 1);
    assert.match(cut.error!, /cut off at the 1s cap/);
    const errored = await new AgentRingNotifier(h, server(async () => ({ isError: true, content: [] })).fetch).placeCall('x', 45);
    assert.deepEqual([errored.ok, errored.uncertain, errored.seconds], [false, true, 45]);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

const none: SimBehaviour = () => ({ ok: false, failure: { cls: 'unknown', message: 'no agents' } }) as never;
const chicago = (h: number, m = 0) => Date.UTC(2026, 10, 28, h + 6, m);

test('escalation: an uncertain call is billed at the maximum, marked unknown and never retried; test() respects quotas', async () => {
  const h = makeHarness(none, (c) => { c.notify.backend = 'fake'; });
  try {
    let calls = 0; let messages = 0;
    const uncertain: Notifier = {
      name: 'uncertain',
      async sendMessage() { messages++; return { ok: true }; },
      async placeCall(_t, max) { calls++; return { ok: false, uncertain: true, seconds: max, error: 'cut off' }; },
    };
    const esc = new Escalation(h.ctx, uncertain);
    h.clock.set(chicago(12));
    h.ctx.policy.request('human_review_required', 'PR #1 needs a human review', { requestedBy: 'test', dedup: 't:1' });
    for (const m of [5, 15, 30, 60, 120]) { h.clock.set(chicago(12, m)); await esc.tick(); }
    assert.equal(calls, 1, 'not retried');
    assert.equal(esc.openWaits()[0]!.call_status, 'unknown');
    assert.equal(esc.usage().callMinutesThisMonth, 1, '45 s cap rounded up to one billed minute, not 0');
    // test(): one message and one call, both recorded and counted.
    assert.equal((await esc.test('message')).ok, true);
    assert.equal(messages, 2);
    const t = await esc.test('call');
    assert.equal(t.ok, false); assert.match(t.detail, /call unknown via uncertain, 60s billed/);
    assert.equal(esc.usage().callMinutesThisMonth, 2);
    // 10 minutes a month, 2 reserve, 1 per call: after 7 more minutes are used, a test call is refused.
    const l = esc.local(h.clock.now());
    h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'call', '[]', 'sent', 420, ?, ?)", h.clock.now(), l.day, l.month);
    const refused = await esc.test('call');
    assert.equal(refused.ok, false); assert.match(refused.detail, /^refused/);
    assert.equal(calls, 2, 'the refused test call never reached the channel');
  } finally { h.cleanup(); }
});

test('review#71: in-flight sends count against quotas; a thrown call is uncertain; an uncertain message is not retried', async () => {
  const h = makeHarness(none, (c) => { c.notify.backend = 'fake'; });
  try {
    h.clock.set(chicago(12));
    let calls = 0;
    const fine: Notifier = { name: 'fine', async sendMessage() { return { ok: true }; }, async placeCall() { calls++; return { ok: true, seconds: 10 }; } };
    const esc = new Escalation(h.ctx, fine);
    const l = esc.local(h.clock.now());
    // 420 s used + a 60 s call still in flight ('sending'): 2 minutes left = the reserve, so a call must be refused.
    h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'call', '[]', 'sent', 420, ?, ?)", h.clock.now(), l.day, l.month);
    h.ctx.db.run("INSERT INTO notifications(ts, channel, wait_ids, status, billed_seconds, day, month) VALUES (?, 'call', '[]', 'sending', 60, ?, ?)", h.clock.now(), l.day, l.month);
    const r = await esc.test('call');
    assert.match(r.detail, /^refused/, r.detail);
    assert.equal(calls, 0);
  } finally { h.cleanup(); }
  const h2 = makeHarness(none, (c) => { c.notify.backend = 'fake'; });
  try {
    h2.clock.set(chicago(12));
    let messages = 0; let calls = 0;
    const flaky: Notifier = {
      name: 'flaky',
      async sendMessage() { messages++; return { ok: false, uncertain: true, error: 'lost' }; },
      async placeCall() { calls++; throw new Error('socket closed mid-call'); },
    };
    const esc = new Escalation(h2.ctx, flaky);
    h2.ctx.policy.request('human_review_required', 'PR #2 needs a human review', { requestedBy: 'test', dedup: 't:2' });
    for (const m of [5, 10, 15, 20, 40, 90]) { h2.clock.set(chicago(12, m)); await esc.tick(); }
    const w = esc.openWaits()[0]!;
    assert.equal(messages, 1, 'an unconfirmed message is never retried');
    assert.equal(w.message_status, 'unknown');
    assert.equal(esc.usage().messagesToday, 1, 'and it is counted');
    assert.equal(calls, 1, 'the call still follows (message may have arrived), once');
    assert.equal(w.call_status, 'unknown', 'a throwing channel mid-call is uncertain, not failed');
    assert.equal(esc.usage().callMinutesThisMonth, 1, 'billed at the maximum');
    assert.ok(h2.ctx.db.get("SELECT 1 FROM events WHERE type='notify.call_unknown'"));
    assert.ok(!h2.ctx.db.get("SELECT 1 FROM events WHERE type='notify.call_failed'"));
  } finally { h2.cleanup(); }
});

test('review#71: a hung handshake is cut at the cap and billed 0 (nothing sent); a group-readable key is refused; multi-line SSE', async () => {
  const h = home();
  try {
    const seen: string[] = [];
    const hungInit: Fetch = (_u, init) => { seen.push(JSON.parse(init.body).method); return new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason))); };
    const r = await new AgentRingNotifier(h, hungInit).placeCall('x', 1);
    assert.equal(r.ok, false); assert.equal(r.uncertain, undefined, 'tools/call was never sent');
    assert.deepEqual(seen, ['initialize']);
    // Protocol version from initialize is sent on every later request.
    const s = server(ok);
    await new AgentRingNotifier(h, s.fetch).sendMessage('hi');
    assert.ok(s.seen.slice(1).every((x) => x.headers['mcp-protocol-version'] === '2025-06-18'));
  } finally { rmSync(h, { recursive: true, force: true }); }
  const loose = home();
  try {
    writeFileSync(join(loose, 'secrets', 'agentring.env'), 'export AGENTRING_API_KEY=ak_x\n', { mode: 0o644 });
    chmodSync(join(loose, 'secrets', 'agentring.env'), 0o644);
    const s = server(ok);
    const r = await new AgentRingNotifier(loose, s.fetch).sendMessage('x');
    assert.equal(r.ok, false); assert.match(r.error!, /mode 600/);
    assert.equal(s.seen.length, 0);
  } finally { rmSync(loose, { recursive: true, force: true }); }
  assert.deepEqual(parseRpc('event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":3,"result":1}\n\n', 'text/event-stream', 3), { jsonrpc: '2.0', id: 3, result: 1 });
});
