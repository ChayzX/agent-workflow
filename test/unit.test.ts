// Unit and contract tests. Provider parsing is tested against REAL captured CLI output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyText, parseClockTime, parseRelativeDuration, classifyCodexErrorInfo } from '../src/providers/classify.js';
import { ClaudeAdapter, parseClaudeRateLimit } from '../src/providers/claude.js';
import { CodexAdapter, interpretCodexRateLimits, strictSchema, extractJson } from '../src/providers/codex.js';
import { GeminiAdapter, interpretGeminiUsage, parseEnvelope } from '../src/providers/gemini.js';
import { checkGeminiToken } from '../src/vm/pool.js';
import { ManualClock } from '../src/core/clock.js';
import { defaultConfig, validateConfig } from '../src/core/config.js';
import { Db } from '../src/core/db.js';
import { TaskQueue } from '../src/engine/queue.js';
import { redact } from '../src/core/redact.js';
import { scanDiff, scanText, isForbiddenFile } from '../src/security/secrets.js';
import { globToRegExp } from '../src/security/policy.js';
import { agentEnv } from '../src/security/sandbox.js';
import { writeZip, readZip, extractZip } from '../src/util/zip.js';
import { validate } from '../src/util/validate.js';
import { validatePlan } from '../src/engine/workflow.js';
import { renderSections, sectionSizes } from '../src/engine/context.js';
import { SCHEMAS } from '../src/engine/schemas.js';
import { demoPlan } from './support/scenario.js';
import { EventLog } from '../src/core/events.js';
import { Router } from '../src/engine/router.js';

const FIX = join(process.cwd(), 'test', 'fixtures');
const tmp = () => mkdtempSync(join(tmpdir(), 'orch-unit-'));

function fakeCli(dir: string, name: string, script: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${script}\n`);
  chmodSync(p, 0o755);
  return p;
}

test('classify: real Codex usage-limit message → usage_limit with parsed local reset time', () => {
  const line = readFileSync(join(FIX, 'codex-exec-usage-limit.jsonl'), 'utf8').split('\n').map((l) => l && JSON.parse(l)).find((e) => e?.type === 'turn.failed');
  const now = new Date(2026, 10, 27, 4, 11, 0).getTime();
  const f = classifyText(line.error.message, now);
  assert.equal(f.cls, 'usage_limit');
  assert.equal(new Date(f.resetAt!).getHours(), 7);
  assert.equal(new Date(f.resetAt!).getMinutes(), 8);
  assert.ok(f.resetAt! > now);
});

test('classify: Codex refresh-token reuse (live, 2026-12-07) → auth, not a task failure', () => {
  const live = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  assert.equal(classifyText(live, Date.now()).cls, 'auth');
});

test('classify: real Codex 401 → auth (not usage)', () => {
  const ev = readFileSync(join(FIX, 'codex-exec-unauthenticated.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'turn.failed');
  assert.equal(classifyText(ev.error.message, Date.now()).cls, 'auth');
});

test('classify: Claude limit phrasings, durations, clock times and Codex error codes', () => {
  const now = new Date(2026, 10, 27, 10, 0, 0).getTime();
  const a = classifyText("You've hit your session limit · resets 3:45pm", now);
  assert.equal(a.cls, 'usage_limit'); assert.equal(a.limitKind, 'five_hour'); assert.equal(new Date(a.resetAt!).getHours(), 15);
  const b = classifyText("You've hit your weekly limit · resets Mon 12:00am", now);
  assert.equal(b.limitKind, 'seven_day'); assert.equal(new Date(b.resetAt!).getDay(), 1);
  const c = classifyText("You've hit your Opus limit · resets 3pm", now);
  assert.equal(c.limitKind, 'model'); assert.equal(c.model, 'opus');
  assert.equal(classifyText('Claude AI usage limit reached|1795763284', now).resetAt, 1795763284000);
  assert.equal(parseRelativeDuration('try again in 2 days 3 hours'), (2 * 24 + 3) * 3600_000);
  assert.equal(new Date(parseClockTime('try again at Dec 3rd, 2026 4:05 PM', now)!).getDate(), 3);
  assert.equal(classifyText('429 Too Many Requests', now).cls, 'rate_limit');
  assert.equal(classifyText('overloaded_error 529', now).cls, 'transient');
  assert.equal(classifyText('prompt is too long', now).cls, 'context_overflow');
  assert.equal(classifyCodexErrorInfo('usageLimitExceeded'), 'usage_limit');
  assert.equal(classifyCodexErrorInfo({ responseStreamDisconnected: { httpStatusCode: 502 } }), 'transient');
});

test('codex app-server: real rate-limit snapshot → unavailable with provider reset time', () => {
  const r = JSON.parse(readFileSync(join(FIX, 'codex-app-server-ratelimits.json'), 'utf8')).response;
  const p = interpretCodexRateLimits(r);
  assert.equal(p.available, false);
  assert.equal(p.resetAt, 1795763284000);
  assert.equal(p.windows.find((w) => w.window.startsWith('secondary'))!.status, 'allowed');
});

test('claude adapter parses real stream-json success output (fake CLI replaying captured fixture)', async () => {
  const d = tmp();
  const bin = fakeCli(d, 'claude', `cat >/dev/null; cat ${join(FIX, 'claude-stream-success.jsonl')}`);
  const cfg = defaultConfig(d);
  const a = new ClaudeAdapter({ ...cfg.providers.claude!, command: bin }, new ManualClock(), {});
  const enforced = a.buildArgs({ prompt: '', cwd: '/w', mode: 'read-only', osReadOnly: true, timeoutMs: 1, env: {}, meta: { taskId: 't', taskKind: 'review', role: 'r', projectId: 'p', attempt: 1 } }, 's');
  const allowed = enforced.slice(enforced.indexOf('--allowedTools') + 1, enforced.indexOf('--disallowedTools'));
  assert.ok(allowed.includes('Bash') && !allowed.includes('Edit') && !allowed.includes('Write'), 'OS-enforced read-only review may run commands but never edit');
  assert.ok(enforced.includes('Bash(git push:*)'), 'always-deny list still applies');
  const r = await a.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, outputSchema: { type: 'object' }, meta: { taskId: 't', taskKind: 'answer', role: 'x', projectId: 'p', attempt: 1 } });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, '5228d4c8-bd75-4d69-b50b-db9aff523182');
  assert.equal(r.authSource, 'none');
  assert.ok(r.usage!.outputTokens! > 0);
  assert.ok(r.rateLimits.some((w) => w.window === 'seven_day' && w.utilization === 0.64 && w.resetsAt === 1796086800000));
  rmSync(d, { recursive: true, force: true });
});

test('claude adapter: API-key auth source is refused unless billing is authorized; rejected rate limit → usage_limit', async () => {
  const d = tmp();
  const bin = fakeCli(d, 'claude', `cat >/dev/null; echo '{"type":"system","subtype":"init","session_id":"s1","apiKeySource":"ANTHROPIC_API_KEY"}'; sleep 5`);
  const cfg = defaultConfig(d);
  const a = new ClaudeAdapter({ ...cfg.providers.claude!, command: bin }, new ManualClock(), {});
  const r = await a.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta: { taskId: 't', taskKind: 'answer', role: 'x', projectId: 'p', attempt: 1 } });
  assert.equal(r.failure?.cls, 'billing_policy');
  const bin2 = fakeCli(d, 'claude2', `cat >/dev/null; echo '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1795756200,"rateLimitType":"five_hour"},"session_id":"s2"}'; echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"limit","session_id":"s2"}'; exit 1`);
  const b = new ClaudeAdapter({ ...cfg.providers.claude!, command: bin2 }, new ManualClock(), {});
  const r2 = await b.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta: { taskId: 't', taskKind: 'answer', role: 'x', projectId: 'p', attempt: 1 } });
  assert.equal(r2.failure?.cls, 'usage_limit');
  assert.equal(r2.failure?.resetAt, 1795756200000);
  assert.equal(r2.failure?.resetSource, 'provider');
  assert.equal(parseClaudeRateLimit({ status: 'allowed_warning', utilization: 0.9, rateLimitType: 'seven_day' })[0]!.status, 'warning');
  rmSync(d, { recursive: true, force: true });
});

test('codex adapter: real usage-limit JSONL via fake CLI → usage_limit; args include resume + schema; killed process classified', async () => {
  const d = tmp();
  const bin = fakeCli(d, 'codex', `cat >/dev/null; cat ${join(FIX, 'codex-exec-usage-limit.jsonl')}; exit 1`);
  const cfg = defaultConfig(d);
  const a = new CodexAdapter({ ...cfg.providers.codex!, command: bin }, new ManualClock(new Date(2026, 10, 27, 4, 11).getTime()), {});
  const r = await a.execute({ prompt: 'x', cwd: d, mode: 'workspace-write', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta: { taskId: 't', taskKind: 'implement', role: 'x', projectId: 'p', attempt: 1 } });
  assert.equal(r.failure?.cls, 'usage_limit');
  assert.equal(r.sessionId, '01a21b33-46a9-7742-8eda-396a825239a0');
  const args = a.buildArgs({ prompt: '', cwd: '/w', mode: 'read-only', timeoutMs: 1, env: {}, resumeSessionId: 'abc', model: 'm', effort: 'low', meta: { taskId: 't', taskKind: 'review', role: 'r', projectId: 'p', attempt: 1 } }, '/s.json', '/o.txt');
  assert.deepEqual(args.slice(-3), ['resume', 'abc', '-']);
  assert.ok(args.includes('--output-schema') && args.includes('read-only'));
  const slow = fakeCli(d, 'codex-slow', `if [ "$1" = login ]; then echo "Logged in using ChatGPT"; exit 0; fi; cat >/dev/null; echo '{"type":"thread.started","thread_id":"t9"}'; sleep 30`);
  const s = new CodexAdapter({ ...cfg.providers.codex!, command: slow }, new ManualClock(), {});
  const ac = new AbortController();
  const pr = s.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 20000, env: { PATH: process.env.PATH! }, signal: ac.signal, meta: { taskId: 't', taskKind: 'review', role: 'x', projectId: 'p', attempt: 1 } });
  setTimeout(() => ac.abort(), 300);
  const rs = await pr;
  assert.equal(rs.failure?.cls, 'interrupted');
  assert.equal(rs.sessionId, 't9', 'session id preserved for resume');
  rmSync(d, { recursive: true, force: true });
});

test('codex strict schema: additionalProperties=false and all properties required', () => {
  const s = strictSchema(SCHEMAS.review) as any;
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.required.sort(), Object.keys(s.properties).sort());
  assert.equal(s.properties.findings.items.additionalProperties, false);
  assert.equal(extractJson('Here:\n```json\n{"a":1}\n```'), '{"a":1}');
});

test('queue: idempotent enqueue, single winner claim, lease fencing', () => {
  const db = new Db(':memory:');
  const clock = new ManualClock();
  db.run("INSERT INTO projects(id,name,goal_text,goal_sha256,status,repo_mode,repo_source,workspace_dir,settings,created_at,updated_at) VALUES ('p','n','g','h','active','local','','/x','{}',0,0)");
  const q = new TaskQueue(db, clock);
  const a = q.enqueue({ projectId: 'p', kind: 'implement', role: 'r', idempotencyKey: 'k1', input: {} });
  const b = q.enqueue({ projectId: 'p', kind: 'implement', role: 'r', idempotencyKey: 'k1', input: {} });
  assert.equal(a.task.id, b.task.id); assert.equal(b.created, false);
  assert.ok(q.claim(a.task.id, 'w1', 'codex', 1000));
  assert.equal(q.claim(a.task.id, 'w2', 'claude', 1000), null, 'second claim loses');
  assert.equal(q.succeed(a.task.id, 'w2', {}), false, 'non-owner cannot complete');
  clock.advance(2000);
  assert.equal(q.expiredLeases().length, 1);
  assert.ok(q.recoverOrphan(a.task.id, 'w1'));
  assert.equal(q.get(a.task.id)!.attempts, 0, 'recovery does not burn retry budget');
  db.close();
});

test('db: goal baseline immutable; audit log append-only and hash-chained', () => {
  const db = new Db(':memory:');
  db.run("INSERT INTO projects(id,name,goal_text,goal_sha256,status,repo_mode,repo_source,workspace_dir,settings,created_at,updated_at) VALUES ('p','n','g','h','active','local','','/x','{}',0,0)");
  assert.throws(() => db.run("UPDATE projects SET goal_text='changed' WHERE id='p'"), /immutable/);
  const ev = new EventLog(db, new ManualClock());
  ev.audit('op', 'a1'); ev.audit('op', 'a2');
  assert.equal(ev.verifyAuditChain().ok, true);
  assert.throws(() => db.run("UPDATE audit_log SET action='x'"), /append-only/);
  assert.throws(() => db.run('DELETE FROM audit_log'), /append-only/);
  db.close();
});

test('security: redaction, secret scanning, forbidden files, env scrubbing', () => {
  assert.doesNotMatch(redact('token ghp_' + 'a'.repeat(36)), /a{36}/);
  assert.doesNotMatch(redact('Authorization: Bearer sk-ant-api03-' + 'x'.repeat(40)), /x{40}/);
  assert.equal(scanText('f', `const k = "${'AKIA' + 'ABCDEFGHIJKLMNOP'}";`).length, 1);
  assert.equal(scanText('f', 'aws example AKIAIOSFODNN7EXAMPLE').length, 0, 'documented examples allowed');
  assert.equal(scanDiff(`+++ b/.env\n@@ -0,0 +1 @@\n+X=1\n`)[0]!.rule, 'forbidden-file');
  assert.ok(isForbiddenFile('deploy/key.pem') && !isForbiddenFile('.env.example'));
  const cfg = defaultConfig('/tmp/x');
  const env = agentEnv(cfg, 'claude', {}, { PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'ghp_x', ANTHROPIC_API_KEY: 'k', AWS_SECRET_ACCESS_KEY: 's', HTTPS_PROXY: 'p' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'HTTPS_PROXY', 'PATH']);
  cfg.providers.claude!.allowApiKeyBilling = true;
  assert.ok('ANTHROPIC_API_KEY' in agentEnv(cfg, 'claude', {}, { ANTHROPIC_API_KEY: 'k' }));
  assert.ok(globToRegExp('.github/workflows/**').test('.github/workflows/ci.yml'));
  assert.ok(globToRegExp('**/*.pem').test('a/b/c.pem'));
});

test('config: non-loopback dashboard requires a token; heartbeat < lease/2', () => {
  const c = defaultConfig('/tmp/x');
  c.dashboard.host = '0.0.0.0';
  assert.throws(() => validateConfig(c), /access token/);
  const c2 = defaultConfig('/tmp/x');
  c2.supervisor.heartbeatMs = c2.supervisor.leaseMs;
  assert.throws(() => validateConfig(c2), /heartbeat/);
});

test('zip: round trip, CRC verified, zip-slip rejected, deterministic output', () => {
  const d = tmp();
  const entries = [{ name: 'p/a.txt', data: Buffer.from('hello') }, { name: 'p/b/c.bin', data: Buffer.alloc(5000, 7) }];
  writeZip(join(d, 'x.zip'), entries);
  writeZip(join(d, 'y.zip'), [...entries].reverse());
  assert.deepEqual(readFileSync(join(d, 'x.zip')), readFileSync(join(d, 'y.zip')));
  assert.equal(readZip(join(d, 'x.zip')).find((e) => e.name === 'p/a.txt')!.data.toString(), 'hello');
  mkdirSync(join(d, 'out'));
  assert.deepEqual(extractZip(join(d, 'x.zip'), join(d, 'out')).sort(), ['p/a.txt', 'p/b/c.bin']);
  writeZip(join(d, 'evil.zip'), [{ name: '../escape.txt', data: Buffer.from('x') }]);
  assert.throws(() => extractZip(join(d, 'evil.zip'), join(d, 'out')), /unsafe path/);
  rmSync(d, { recursive: true, force: true });
});

test('plan validation: accepts demo plan; rejects cycles, unknown deps, uncovered mandatory requirements', () => {
  assert.deepEqual(validatePlan(demoPlan()), []);
  const bad = demoPlan() as any;
  bad.work_items[0].depends_on = ['W-002'];
  assert.ok(validatePlan(bad).some((e) => e.includes('cycle')));
  const bad2 = demoPlan() as any;
  bad2.work_items[1].depends_on = ['W-999'];
  assert.ok(validatePlan(bad2).some((e) => e.includes('unknown key W-999')));
  const bad3 = demoPlan() as any;
  bad3.work_items = bad3.work_items.filter((w: any) => w.key !== 'W-003');
  assert.ok(validatePlan(bad3).some((e) => e.includes('R-003')));
  assert.deepEqual(validate(SCHEMAS.plan, demoPlan()), []);
  assert.ok(validate(SCHEMAS.review, { verdict: 'maybe' }).length > 0);
});

test('context budget: low-priority sections trimmed first; priority-0 sections preserved', () => {
  const out = renderSections([
    { title: 'Policies', body: 'MUST KEEP', priority: 0 },
    { title: 'Diff', body: 'x'.repeat(50_000), priority: 1 },
    { title: 'Inbox', body: 'y'.repeat(50_000), priority: 3 },
  ], 20_000);
  assert.ok(out.length <= 20_500);
  assert.ok(out.includes('MUST KEEP'));
});

test('sandbox (bubblewrap): gate commands cannot read credentials, write outside the worktree, or reach the network', async (t) => {
  const { findBwrap, runSandboxed } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.skip('bubblewrap unavailable'); return; }
  const d = tmp();
  const wt = join(d, 'wt'); mkdirSync(wt);
  const secretDir = join(d, 'orch-home'); mkdirSync(secretDir);
  writeFileSync(join(secretDir, 'secret.txt'), 'TOPSECRET');
  const cfg = defaultConfig(secretDir);
  cfg.security.sandbox = 'bwrap';
  const spec = { cwd: wt, writable: [wt], hide: [secretDir], network: false };
  const env = { PATH: process.env.PATH!, HOME: wt };
  const ok = await runSandboxed(cfg, spec, 'echo hi > inside.txt && cat inside.txt', env, 10000);
  assert.equal(ok.exitCode, 0); assert.match(ok.stdout, /hi/); assert.equal(ok.sandbox, 'bwrap');
  const read = await runSandboxed(cfg, spec, `cat ${join(secretDir, 'secret.txt')}`, env, 10000);
  assert.notEqual(read.exitCode, 0); assert.doesNotMatch(read.stdout, /TOPSECRET/);
  const home = await runSandboxed(cfg, spec, 'ls ~/.codex/auth.json /root/.codex/auth.json 2>&1; test ! -e /root/.codex/auth.json', env, 10000);
  assert.equal(home.exitCode, 0, 'real home directory is hidden');
  await runSandboxed(cfg, spec, `echo x > ${join(d, 'escape.txt')}; echo y > /etc/orch-escape 2>/dev/null; echo z > ${join(secretDir, 'planted.txt')}`, env, 10000);
  assert.equal(existsSync(join(d, 'escape.txt')), false, 'write outside worktree never reaches the host');
  assert.equal(existsSync('/etc/orch-escape'), false);
  assert.equal(existsSync(join(secretDir, 'planted.txt')), false);
  const net = await runSandboxed(cfg, spec, `node -e "require('net').connect(443,'1.1.1.1').on('error',()=>process.exit(3)).on('connect',()=>process.exit(0))"`, env, 15000);
  assert.notEqual(net.exitCode, 0, 'no network');
  rmSync(d, { recursive: true, force: true });
});

test('capacity: success that reports a rejected window keeps the provider exhausted (no flap); stale reset clamps to ≥1 min', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  const db = new Db(':memory:');
  const clock = new ManualClock(Date.UTC(2026, 10, 27, 5, 10, 13));
  const cap = new CapacityManager(db, clock, defaultConfig('/tmp/x'), new EventLog(db, clock));
  cap.recordSuccess('claude', [{ window: 'five_hour', status: 'rejected', resetsAt: Date.UTC(2026, 10, 27, 5, 10, 0) }]);
  const s = cap.get('claude');
  assert.equal(s.status, 'exhausted');
  assert.equal(s.reset_at, clock.now() + 60_000, 'reset in the past is clamped to now + 1 min');
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type='provider.status'")!.n, 1, 'single transition, no flap');
  clock.advance(61_000);
  await cap.tick(new Map());
  db.close();
});

test('codex billing guard: API-key login is refused at execution time unless billing is authorized', async () => {
  const d = tmp();
  const bin = fakeCli(d, 'codex', 'if [ "$1" = login ]; then echo "Logged in using an API key - sk-proj-***"; exit 0; fi; cat >/dev/null; prev=""; for a in "$@"; do if [ "$prev" = "-o" ]; then echo "{}" > "$a"; fi; prev="$a"; done; echo \'{"type":"thread.started","thread_id":"t1"}\'; echo \'{"type":"turn.completed","usage":{}}\'');
  const cfg = defaultConfig(d);
  const meta = { taskId: 't', taskKind: 'review' as const, role: 'x', projectId: 'p', attempt: 1 };
  const a = new CodexAdapter({ ...cfg.providers.codex!, command: bin }, new ManualClock(), { PATH: process.env.PATH! });
  const r = await a.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta });
  assert.equal(r.failure?.cls, 'billing_policy');
  const b = new CodexAdapter({ ...cfg.providers.codex!, command: bin, allowApiKeyBilling: true }, new ManualClock(), { PATH: process.env.PATH! });
  const r2 = await b.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta });
  assert.notEqual(r2.failure?.cls, 'billing_policy', 'authorized billing proceeds');
  rmSync(d, { recursive: true, force: true });
});

test('a killed provider run reports the signal, not the opaque event stream', async () => {
  const d = tmp();
  const bin = fakeCli(d, 'claude', `cat >/dev/null; echo '{"type":"system","subtype":"init","session_id":"s1","apiKeySource":"none"}'; echo '{"type":"assistant","signature":"FllKi8a3jEjWwIl8PJ0IgwI7fNnpxnYl8xxNGRaj"}'; kill -TERM $$`);
  const cfg = defaultConfig(d);
  const a = new ClaudeAdapter({ ...cfg.providers.claude!, command: bin }, new ManualClock(), {});
  const r = await a.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta: { taskId: 't', taskKind: 'answer', role: 'x', projectId: 'p', attempt: 1 } });
  assert.equal(r.failure?.cls, 'killed');
  assert.match(r.failure!.message, /^terminated by SIGTERM/);
  assert.doesNotMatch(r.failure!.message, /FllKi8a/);
  rmSync(d, { recursive: true, force: true });
});

test('systemd units keep settings that break bubblewrap out (operator verification #49/#53)', () => {
  const directives = (f: string) => readFileSync(join(process.cwd(), 'deploy', 'systemd', f), 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const user = directives('orchestrator-user.service');
  const sys = directives('orchestrator.service');
  assert.doesNotMatch(user, /^PrivateTmp=/m, 'PrivateTmp in a user unit prevents bubblewrap namespaces');
  assert.doesNotMatch(sys, /^ProtectKernelTunables=/m, 'breaks the /proc mount of every sandbox');
  assert.doesNotMatch(sys, /^ProtectKernelLogs=/m, 'breaks the /proc mount of every sandbox');
  assert.match(sys, /^NoNewPrivileges=yes$/m);
  assert.match(sys, /^ProtectSystem=strict$/m);
});

test('capacity (operator verification): a usage limit without a reset time is corrected by an immediate usage-free probe; an early "available" is not trusted', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  const db = new Db(':memory:');
  const clock = new ManualClock(Date.UTC(2026, 10, 27, 23, 30, 0));
  const cap = new CapacityManager(db, clock, defaultConfig('/tmp/x'), new EventLog(db, clock));
  const providerReset = Date.UTC(2026, 10, 28, 2, 32, 39);
  let answer: any = { available: false, resetAt: providerReset, windows: [{ window: 'primary_300m', status: 'rejected', resetsAt: providerReset }] };
  let probes = 0;
  const adapter: any = { capabilities: () => ({ capacityProbe: 'non-model' }), probeCapacity: async () => { probes++; return answer; } };
  cap.recordFailure('codex', { cls: 'usage_limit', message: 'You have hit your usage limit.' });
  assert.equal(cap.get('codex').reset_source, 'backoff', 'estimated first');
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(probes, 1, 'probed at once, not after the backoff');
  assert.equal(cap.get('codex').reset_at, providerReset);
  assert.equal(cap.get('codex').reset_source, 'provider');
  assert.equal(cap.get('codex').limit_kind, 'primary_300m');
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(probes, 1, 'no repeated early probes once the provider reset is known');
  // Early probe that claims capacity right after a refusal: keep the estimate, do not flap.
  cap.recordFailure('claude', { cls: 'usage_limit', message: 'limit' });
  answer = { available: true, resetAt: null, windows: [] };
  await cap.tick(new Map([['claude', adapter]]));
  assert.equal(cap.get('claude').status, 'exhausted');
  await cap.tick(new Map([['claude', adapter]]));
  assert.equal(probes, 2, 'one early probe only');
  // A limit read from free text with a parsed reset is checked at once, and real windows with capacity clear it.
  cap.recordFailure('codex', { cls: 'usage_limit', message: 'try again at 3:45 AM', resetAt: clock.now() + 6 * 3600_000, resetSource: 'parsed', limitKind: 'unknown' });
  answer = { available: true, resetAt: null, windows: [{ window: 'primary_300m', status: 'allowed', utilization: 0 }] };
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(cap.get('codex').status, 'available', 'parsed limit cleared by a probe showing real capacity');
  // The same text limit again soon after: not cleared early a second time (no flapping).
  cap.recordFailure('codex', { cls: 'usage_limit', message: 'try again at 3:45 AM', resetAt: clock.now() + 6 * 3600_000, resetSource: 'parsed', limitKind: 'unknown' });
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(cap.get('codex').status, 'exhausted', 'a recurring text limit waits for its reset');
  db.close();
});

test('claude adapter: rate_limit_event JSON or agent text about limits is not a provider limit', async () => {
  const d = tmp();
  const cfg = defaultConfig(d);
  const ev = `echo '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795756200,"rateLimitType":"five_hour"},"session_id":"s"}'`;
  const run = async (script: string) => {
    const a = new ClaudeAdapter({ ...cfg.providers.claude!, command: fakeCli(d, 'c' + Math.random().toString(36).slice(2), script) }, new ManualClock(), {});
    return a.execute({ prompt: 'x', cwd: d, mode: 'read-only', timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta: { taskId: 't', taskKind: 'answer', role: 'x', projectId: 'p', attempt: 1 } });
  };
  const crashed = await run(`cat >/dev/null; ${ev}; exit 1`);
  assert.notEqual(crashed.failure?.cls, 'rate_limit', 'event-stream JSON is not classified');
  const prose = await run(`cat >/dev/null; ${ev}; echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Twitch rate limit handling: usage limit reached in tests","session_id":"s"}'; exit 1`);
  assert.equal(prose.failure?.cls, 'unknown', 'agent text with allowed events is not a limit');
  rmSync(d, { recursive: true, force: true });
});

test('capacity: a probe that finds no login marks auth_required, not a usage limit, and recovers on login', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  const db = new Db(':memory:');
  const clock = new ManualClock(Date.UTC(2026, 10, 28, 4, 0, 0));
  const cfg = defaultConfig('/tmp/x');
  const cap = new CapacityManager(db, clock, cfg, new EventLog(db, clock));
  let loggedIn = false;
  const adapter: any = {
    capabilities: () => ({ capacityProbe: 'non-model' }),
    probeCapacity: async () => ({ available: false, resetAt: null, windows: [], detail: 'auth_required' }),
    checkAuth: async () => ({ ok: loggedIn }),
  };
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(cap.get('codex').status, 'auth_required');
  loggedIn = true;
  clock.advance(cfg.recovery.authCheckMinutes * 60_000);
  await cap.tick(new Map([['codex', adapter]]));
  assert.equal(cap.get('codex').status, 'available');
  db.close();
});

test('capacity: at the reset time, a no-login probe clears the usage-limit fields; a billing refusal disables', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  for (const [detail, status] of [['auth_required', 'auth_required'], ['billing_policy: API key auth not authorized', 'disabled']] as const) {
    const db = new Db(':memory:');
    const clock = new ManualClock(Date.UTC(2026, 10, 28, 5, 0, 0));
    const cap = new CapacityManager(db, clock, defaultConfig('/tmp/x'), new EventLog(db, clock));
    const adapter: any = { capabilities: () => ({ capacityProbe: 'non-model' }), probeCapacity: async () => ({ available: false, resetAt: null, windows: [], detail }) };
    cap.recordFailure('codex', { cls: 'usage_limit', message: 'limit', resetAt: clock.now() + 60_000, resetSource: 'provider', limitKind: 'five_hour' });
    clock.advance(2 * 60_000);
    await cap.tick(new Map([['codex', adapter]]));
    const s = cap.get('codex');
    assert.equal(s.status, status, detail);
    assert.equal(s.reset_at, null, `${detail}: no stale reset time`);
    assert.equal(s.limit_kind, null, `${detail}: no stale limit kind`);
    db.close();
  }
});

test('capacity (PR #63 review N5): an early probe answering "limited" without a reset keeps the estimate (no double backoff)', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  const db = new Db(':memory:');
  const clock = new ManualClock(Date.UTC(2026, 10, 27, 23, 30, 0));
  const cap = new CapacityManager(db, clock, defaultConfig('/tmp/x'), new EventLog(db, clock));
  const adapter: any = { capabilities: () => ({ capacityProbe: 'non-model' }), probeCapacity: async () => ({ available: false, resetAt: null, windows: [], detail: 'limit reached' }) };
  cap.recordFailure('codex', { cls: 'usage_limit', message: 'limit' });
  const est = cap.get('codex');
  await cap.tick(new Map([['codex', adapter]]));
  const after = cap.get('codex');
  assert.equal(after.reset_at, est.reset_at, 'estimate unchanged');
  assert.equal(after.backoff_level, est.backoff_level, 'backoff not escalated twice');
  db.close();
});

test('debate: security resolutions match by cited objection ID, not only by quoted text', async () => {
  const { unresolvedAfter, objectionId } = await import('../src/engine/debate.js');
  const sec = ['Keep ingress trust and session separation as release gates.', 'Browser-bound OAuth state addresses callback correlation.'];
  // Live case (Modmallow D-004): the owner paraphrased every objection, so the text match failed.
  const paraphrased = [{ objection: 'Creator and staff sessions could cross trust boundaries', resolution: 'Separate __Host- cookies per origin.' },
    { objection: 'Public sign-in could permit OAuth request forgery', resolution: 'State bound to the browser session.' }];
  assert.deepEqual(unresolvedAfter(sec, paraphrased), sec);
  assert.deepEqual(unresolvedAfter(sec, paraphrased.map((r, i) => ({ ...r, objection: `${objectionId(i)}: ${r.objection}` }))), []);
  assert.deepEqual(unresolvedAfter(sec, [{ objection: 'S1', resolution: '  ' }, { objection: sec[1], resolution: 'quoted' }]), [sec[0]], 'blank resolution does not count; quoted text still does');
  assert.deepEqual(unresolvedAfter(sec, [{ objection: '', resolution: 'resolves nothing' }]), sec, 'an empty citation resolves nothing');
  assert.deepEqual(unresolvedAfter(Array.from({ length: 10 }, (_, i) => `o${i}`).slice(0, 1), [{ objection: 'S10', resolution: 'x' }]), ['o0'], 'S10 is not S1');
  assert.deepEqual(unresolvedAfter(sec, [{ objection: 'S1 S2 all addressed', resolution: 'fine' }]), [sec[1]], 'one resolution resolves one objection');
  assert.deepEqual(unresolvedAfter(sec, [{ objection: 'see S2', resolution: 'fine' }]), sec, 'the ID must lead the citation');
  assert.deepEqual(unresolvedAfter(sec, [{ objection: 'Keep', resolution: 'fine' }]), sec, 'short text citations do not match');
  assert.deepEqual(unresolvedAfter([sec[0], sec[0]], [{ objection: sec[0], resolution: 'once' }]), [sec[0]], 'one quoted resolution covers one objection');
  assert.deepEqual(unresolvedAfter(['XSS'], [{ objection: 'This long citation mentions XSS somewhere', resolution: 'x' }]), ['XSS'], 'short objections need an ID');
  const { withObjections } = await import('../src/engine/debate.js');
  assert.deepEqual(withObjections(sec, [{ objection: 'S2: OAuth', resolution: 'r' }])[0], { objection: 'S2: OAuth', resolution: 'r', objection_id: 'S2', objection_text: sec[1] });
});

test('local text tasks (#89): claude mode none disables every tool; only opted-in read-only kinds with a token run locally', async () => {
  const { runsLocalWithoutTools } = await import('../src/engine/supervisor.js');
  const cfg = defaultConfig('/tmp/x');
  const a = new ClaudeAdapter({ ...cfg.providers.claude!, command: 'claude' }, new ManualClock(), {});
  assert.equal(a.capabilities().toolless, true);
  const { toollessVersionOk } = await import('../src/providers/claude.js');
  assert.equal(toollessVersionOk('2.1.332 (Claude Code)'), true);
  assert.equal(toollessVersionOk('2.1.400'), true);
  for (const v of ['2.1.331', '2.2.0', '3.0.0', '1.9.999', '', 'garbage']) assert.equal(toollessVersionOk(v), false, v);
  const args = a.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'none', timeoutMs: 1000, env: {} } as any, 'sid');
  const t = args.indexOf('--tools');
  assert.ok(t > 0 && args[t + 1] === '', '--tools "" disables built-in tools');
  assert.ok(args.includes('--strict-mcp-config') && !args.includes('--mcp-config'), 'no MCP servers');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('--allowedTools'), 'nothing is allowed back in');
  const withExtra = new ClaudeAdapter({ ...cfg.providers.claude!, command: 'claude', extraArgs: ['--tools', 'Bash'] }, new ManualClock(), {});
  assert.ok(!withExtra.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'none', timeoutMs: 1000, env: {} } as any, 'sid').includes('Bash'), 'extraArgs never apply to mode none');
  assert.ok(withExtra.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'read-only', timeoutMs: 1000, env: {} } as any, 'sid').includes('--tools'), 'other modes keep extraArgs');
  // Opt-in, read-only, tool-less adapter and a usable token: all four are required.
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'debate_evaluate', read_only: 1 } as any, true, true), false, 'off by default');
  cfg.vm.localTextTasks = ['debate_evaluate'];
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'debate_evaluate', read_only: 1 } as any, true, true), true);
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'debate_evaluate', read_only: 0 } as any, true, true), false, 'never a writing task');
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'debate_evaluate', read_only: 1 } as any, false, true), false, 'adapter not verified tool-less (codex)');
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'debate_evaluate', read_only: 1 } as any, true, false), false, 'missing or loose token');
  assert.equal(runsLocalWithoutTools(cfg, { kind: 'implement', read_only: 1 } as any, true, true), false, 'unlisted kind');
  for (const bad of ['implement', 'answer']) {
    cfg.vm.localTextTasks = [bad];
    assert.throws(() => validateConfig(cfg), /vm.localTextTasks may only list/, bad);
  }
});

test('router: routine remediation and non-security fix verification use the medium tier; security and later rounds keep theirs', () => {
  const r = new Router(defaultConfig(), new Map(), null as never, null as never);
  const c = (kind: string, role: string, input: object, complexity = 'high') => r.effectiveComplexity({ kind, role, input: JSON.stringify(input), complexity } as never);
  assert.equal(c('remediate', 'backend_engineer', { round: 1, security: false }), 'medium');
  assert.equal(c('remediate', 'backend_engineer', { round: 2, security: false }), 'high');
  assert.equal(c('remediate', 'backend_engineer', { round: 1, security: true }), 'high', 'security findings keep their tier');
  assert.equal(c('remediate', 'backend_engineer', { round: 1 }), 'high', 'tasks queued before the flag existed keep their tier');
  assert.equal(c('verify_fix', 'code_reviewer', { security: false }), 'medium');
  assert.equal(c('verify_fix', 'code_reviewer', { security: true }), 'high');
  assert.equal(c('verify_fix', 'security_engineer', { security: false }), 'high');
  assert.equal(c('implement', 'backend_engineer', {}), 'high');
  assert.equal(c('security_review', 'security_engineer', {}, 'low'), 'high');
  assert.equal(c('remediate', 'backend_engineer', { round: 1, security: false }, 'low'), 'low');
  // Per-kind policy: strategic and security work is high, debate rounds medium, implementation and review follow the item.
  assert.equal(c('investigate', 'software_architect', {}, 'medium'), 'high');
  assert.equal(c('plan', 'engineering_director', {}, 'low'), 'high');
  assert.equal(c('debate_propose', 'software_architect', {}), 'medium');
  assert.equal(c('debate_decide', 'engineering_director', {}, 'medium'), 'high');
  assert.equal(c('debate_evaluate', 'security_engineer', {}, 'medium'), 'high', 'security positions stay high');
  assert.equal(c('review', 'code_reviewer', {}, 'medium'), 'medium');
  assert.equal(c('implement', 'backend_engineer', {}, 'low'), 'low');
  assert.equal(c('answer', 'backend_engineer', {}, 'high'), 'medium');
  // A lowered task falls back up to the high tier, never down to the low one.
  const limited = new Set<string>();
  const cap = { modelLimited: (_p: string, m: string) => limited.has(m) };
  const r2 = new Router(defaultConfig(), new Map(), cap as never, null as never);
  const pick = (t: object) => (r2 as unknown as { pickModel(p: string, c: string, t: object): { model: string } | null }).pickModel('claude', r2.effectiveComplexity(t as never), t);
  const vt = { kind: 'verify_fix', role: 'code_reviewer', input: JSON.stringify({ security: false }), complexity: 'high' };
  assert.equal(pick(vt)?.model, 'sonnet');
  limited.add('sonnet'); assert.equal(pick(vt)?.model, 'opus');
  limited.add('opus'); assert.equal(pick(vt), null, 'never haiku');
  limited.clear(); limited.add('sonnet');
  const dt = { kind: 'debate_propose', role: 'software_architect', input: '{}', complexity: 'high' };
  assert.deepEqual(pick(dt), { model: 'opus', effort: 'high' }, 'medium falls back up with the effort of the tier it runs on');
  limited.add('opus'); assert.equal(pick(dt), null, 'a medium task waits rather than drop to the low tier');
});

test('router: the escalation model is a last resort only (re-implementation after investigation)', () => {
  const cfg = defaultConfig();
  cfg.providers.codex!.models = { low: 'small', medium: 'std', high: 'std', escalation: 'big' };
  const limited = new Set<string>();
  const r = new Router(cfg, new Map(), { modelLimited: (_p: string, m: string) => limited.has(m) } as never, null as never);
  const pick = (t: object) => (r as unknown as { pickModel(p: string, c: string, t: object): { model: string } | null }).pickModel('codex', r.effectiveComplexity(t as never), t)?.model;
  const t = (kind: string, input: object, complexity = 'high') => ({ kind, role: 'backend_engineer', input: JSON.stringify({ security: false, ...input }), complexity });
  assert.equal(pick(t('implement', {})), 'std', 'regular high work never uses it');
  assert.equal(pick(t('investigate', {})), 'std');
  assert.equal(pick(t('implement', { escalated: true })), 'big', 'rework after investigation');
  assert.equal(pick(t('remediate', { round: 4 })), 'std', 'remediation rounds (also conflict and CI fixes) never escalate');
  assert.equal(pick(t('implement', { escalated: true }, 'medium')), 'std', 'only from the high tier');
  limited.add('big'); assert.equal(pick(t('implement', { escalated: true })), 'std', 'falls back to the high tier when limited');
  const bad = defaultConfig(); (bad.providers.codex!.models as Record<string, unknown>).escalation = 5;
  assert.throws(() => validateConfig(bad), /models.escalation must be a model name/);
  const claude = new Router(defaultConfig(), new Map(), { modelLimited: () => false } as never, null as never);
  assert.equal((claude as unknown as { pickModel(p: string, c: string, t: object): { model: string } | null }).pickModel('claude', 'high', t('implement', { escalated: true }))?.model, 'opus', 'no escalation model: high tier');
});

test('gemini adapter: stdin prompt, schema output, soft-deny, eligibility and quota failures, usage probe', async () => {
  const d = tmp();
  const cfg = defaultConfig(d);
  assert.equal(cfg.providers.gemini?.enabled, false);
  const meta = { taskId: 't', taskKind: 'review' as const, role: 'r', projectId: 'p', attempt: 1 };
  const run = (script: string, mode: 'read-only' | 'workspace-write' = 'workspace-write', extra = {}) => {
    const a = new GeminiAdapter({ ...cfg.providers.gemini!, command: fakeCli(d, `agy${Math.random()}`, script) }, new ManualClock(), {});
    return a.execute({ prompt: 'PROMPT', cwd: d, mode, timeoutMs: 10000, env: { PATH: process.env.PATH! }, meta, ...extra });
  };
  // The prompt arrives on stdin and the schema is passed by path.
  const ok = await run(`p=$(cat); s=""; while [ $# -gt 0 ]; do [ "$1" = --json-schema ] && s=$(cat "$2"); shift; done; [ "$p" = PROMPT ] && [ -n "$s" ] || exit 9; echo '{"status":"SUCCESS","response":"r","structured_output":{"answer":42},"usage":{"input_tokens":5,"output_tokens":2}}'`,
    'read-only', { outputSchema: { type: 'object' }, disposableWorkdir: true });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.structured, { answer: 42 });
  assert.equal(ok.usage?.inputTokens, 5);
  // Read-only work needs a working directory whose writes cannot matter.
  assert.equal((await run('exit 0', 'read-only')).failure?.cls, 'tool_missing');
  // A tool auto-denied in headless mode exits 0 with no answer: that is not a success.
  const denied = await run(`cat >/dev/null; echo 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.' >&2; echo '{"status":"SUCCESS","response":""}'`);
  assert.equal(denied.failure?.cls, 'invalid_output');
  const elig = await run(`cat >/dev/null; echo '{"status":"ERROR","response":"","error":"Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue."}'; exit 1`);
  assert.equal(elig.failure?.cls, 'auth');
  const quota = await run(`cat >/dev/null; echo '{"status":"ERROR","response":"","error":"Individual quota reached. Resets in 3 hours."}'; exit 1`);
  assert.equal(quota.failure?.cls, 'usage_limit');
  assert.equal(quota.rateLimits[0]?.status, 'rejected');
  const usage = (remaining: number) => interpretGeminiUsage({ status: 'SUCCESS', command: { data: { groups: [{ buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: remaining, reset_time: '2026-12-15T09:37:52Z' }] }] } } });
  assert.equal(usage(0.99).available, true);
  const out = usage(0);
  assert.equal(out.available, false);
  assert.equal(out.resetAt, Date.parse('2026-12-15T09:37:52Z'));
  const mixed = interpretGeminiUsage({ status: 'SUCCESS', command: { data: { groups: [
    { buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.62 }] },
    { buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0 }] },
  ] } } });
  assert.equal(mixed.available, true);
  assert.deepEqual(mixed.windows.map((w) => Math.round((w.utilization ?? 0) * 100)), [38]);
  // The Claude-via-Antigravity provider reads the other group: Gemini's exhausted bucket must not park it, nor its figures leak in.
  const both = { status: 'SUCCESS', command: { data: { groups: [
    { buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0 }] },
    { buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9 }] },
  ] } } };
  assert.equal(interpretGeminiUsage(both).available, false);
  const third = interpretGeminiUsage(both, '3p-');
  assert.equal(third.available, true);
  assert.deepEqual(third.windows.map((w) => Math.round((w.utilization ?? 0) * 100)), [10]);
  checkGeminiToken('{"token":{"refresh_token":"r"}}', 'f');
  assert.equal(parseEnvelope('note {x}\n{"status":"SUCCESS"}')?.status, 'SUCCESS');
  assert.throws(() => checkGeminiToken('{"api_key":"k"}', 'f'), /no Google OAuth refresh token/);
});

test('prompt section sizes: labels come from a fixed list only, never from work-item, diff or message text', () => {
  const out = sectionSizes([
    { title: 'Task: independent code review of W-014 — Deployment token hunter2hunter2', priority: 0, body: 'x'.repeat(300) },
    { title: 'Related work item Deploy-Token', priority: 3, body: 'z'.repeat(50) },
    { title: 'Deployment token hunter2hunter2', priority: 2, body: 'w'.repeat(70) },
    { title: 'Diff under review (base…head)', priority: 1, body: '## Deployment token: hunter2hunter2\n' + 'y'.repeat(900) },
  ]);
  assert.deepEqual(out.map((x) => x.label), ['Diff under review', 'Task', 'other', 'Related work item']);
  assert.ok(out.every((x) => !/hunter2|Deploy-Token/.test(x.label)));
  assert.equal(out[0]!.chars > 900, true);
});

test('capacity: a maxUtilization ceiling stops dispatch until the window resets, and a stale reading never blocks', async () => {
  const { CapacityManager } = await import('../src/engine/capacity.js');
  const db = new Db(':memory:');
  const clock = new ManualClock(Date.UTC(2026, 11, 16, 12, 0, 0));
  const cfg = defaultConfig('/tmp/x');
  cfg.providers.claude!.maxUtilization = { five_hour: 0.7 };
  const cap = new CapacityManager(db, clock, cfg, new EventLog(db, clock));
  assert.equal(cap.dispatchability('claude'), 'yes');
  const resetsAt = clock.now() + 3 * 3600_000;
  cap.observe('claude', [{ window: 'five_hour', status: 'allowed', utilization: 0.69, resetsAt }]);
  assert.equal(cap.dispatchability('claude'), 'yes');
  cap.observe('claude', [{ window: 'five_hour', status: 'allowed', utilization: 0.72, resetsAt }]);
  assert.equal(cap.dispatchability('claude'), 'no', 'at the ceiling: leave the rest for interactive use');
  cap.observe('claude', [{ window: 'seven_day', status: 'allowed', utilization: 0.99, resetsAt: resetsAt + 86400_000 }]);
  assert.equal(cap.dispatchability('claude'), 'no', 'only named windows count, but five_hour still does');
  assert.equal(cap.expectedWaitMs('claude'), resetsAt - clock.now(), 'a ceiling counts as a wait until the window resets, so pinned tasks can fail over');
  assert.equal(cap.nextChangeAt(), resetsAt, 'the scheduler knows when the ceiling lifts');
  assert.equal(cap.resumeAt('claude'), resetsAt, 'a pinned task parks until the ceiling lifts instead of being re-routed every tick');
  clock.advance(3 * 3600_000 + 1);
  assert.equal(cap.dispatchability('claude'), 'yes', 'the window has reset: its old reading is ignored');
  assert.equal(cap.expectedWaitMs('claude'), 0);
  cap.observe('claude', [{ window: 'five_hour', status: 'allowed', utilization: 0.95, resetsAt: null }]);
  assert.equal(cap.dispatchability('claude'), 'yes', 'a reading with no reset time can never expire, so it is ignored');
  // a stale reset_at left over from an earlier limit must not become the wake time while a ceiling holds the provider
  const t0 = clock.now();
  cap.observe('claude', [{ window: 'five_hour', status: 'allowed', utilization: 0.9, resetsAt: t0 + 3600_000 }]);
  db.run("UPDATE provider_state SET status='recovering', reset_at=? WHERE provider=?", t0 - 1000, 'claude');
  assert.equal(cap.resumeAt('claude'), t0 + 3600_000);
  assert.equal(cap.nextChangeAt(), t0 + 3600_000);
  assert.equal(cap.expectedWaitMs('claude'), 3600_000);
  db.run("UPDATE provider_state SET status='available', reset_at=NULL, windows='{}' WHERE provider=?", 'claude');
  db.run('UPDATE provider_state SET model_limits=? WHERE provider=?', JSON.stringify({ sonnet: clock.now() + 1000 }), 'claude');
  assert.equal(cap.modelLimited('claude', 'sonnet+opus'), true, 'a limited executor limits the pair');
  assert.equal(cap.modelLimited('claude', 'opus'), false);
  assert.equal(cap.dispatchability('claude', 'sonnet+opus'), 'no');
  db.close();
});

test('claude adapter: "sonnet+opus" runs Sonnet with an Opus advisor, never in tool-less mode', () => {
  const a = new ClaudeAdapter({ ...defaultConfig('/tmp/x').providers.claude! } as any, new ManualClock(0), {});
  const args = a.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'write', model: 'sonnet+opus', timeoutMs: 1000, env: {} } as any, 'sid');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.equal(args[args.indexOf('--settings') + 1], '{"advisorModel":"opus"}');
  const none = a.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'none', model: 'sonnet+opus', timeoutMs: 1000, env: {} } as any, 'sid');
  assert.ok(!none.includes('--settings'));
  const plain = a.buildArgs({ prompt: 'x', cwd: '/tmp', mode: 'write', model: 'opus', timeoutMs: 1000, env: {} } as any, 'sid');
  assert.ok(!plain.includes('--settings') && plain[plain.indexOf('--model') + 1] === 'opus');
});

test('claude adapter: agents start lean (project settings only, no skills) unless leanContext is false', () => {
  const base = { ...defaultConfig('/tmp/x').providers.claude! } as any;
  const req: any = { prompt: 'x', cwd: '/tmp', mode: 'write', timeoutMs: 1000, env: {} };
  const lean = new ClaudeAdapter(base, new ManualClock(0), {}).buildArgs(req, 'sid');
  assert.equal(lean[lean.indexOf('--setting-sources') + 1], 'project,local');
  assert.ok(lean.includes('--disable-slash-commands'));
  const full = new ClaudeAdapter({ ...base, leanContext: false }, new ManualClock(0), {}).buildArgs(req, 'sid');
  assert.ok(!full.includes('--setting-sources') && !full.includes('--disable-slash-commands'));
  const none = new ClaudeAdapter(base, new ManualClock(0), {}).buildArgs({ ...req, mode: 'none' }, 'sid');
  assert.equal(none.filter((a) => a === '--disable-slash-commands').length, 1);
});

