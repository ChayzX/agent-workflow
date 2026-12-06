// Regression tests for defects found by the independent review of PR #1 (each was reproduced first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueCommand } from '../src/app.js';
import { buildPrompt } from '../src/engine/context.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { collectDir, writeZip, readZip, extractZip } from '../src/util/zip.js';
import { scanDiff, scanTree, scanText } from '../src/security/secrets.js';
import { defaultConfig } from '../src/core/config.js';
import { DEMO_GOAL, demoBehaviour } from './support/scenario.js';
import { drive, makeHarness, newDemoProject } from './support/harness.js';

const done = (s: string) => ['completed', 'blocked', 'failed'].includes(s);

test('review#1: a remediation that commits nothing re-runs gates and re-review instead of sticking in gating', async () => {
  const base = demoBehaviour();
  let disputes = 0;
  const h = makeHarness((req, c) => {
    // First W-002 remediation changes nothing (agent disputes); the verify then still finds it open; second remediation fixes.
    if (req.meta.taskKind === 'remediate' && req.meta.workItemKey === 'W-002' && disputes++ === 0)
      return { structured: { status: 'completed', summary: 'no change needed', files_changed: [], tests_added: [], addressed_finding_ids: [], root_cause: 'n/a', notes: '', messages: [] } };
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 600 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    assert.ok(disputes >= 2, 'a second remediation round happened');
  } finally { h.cleanup(); }
});

test('review#2/#3: repeated failing remediation triggers exactly one investigation at a time, no storm, bounded', async () => {
  const base = demoBehaviour();
  let investigations = 0;
  let n = 0;
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'remediate' && req.meta.workItemKey === 'W-001') {
      writeFileSync(join(req.cwd, 'src/calc.js'), `// attempt ${++n}\nexport function add(a, b) {\n  return a - b;\n}\n`);
      return { structured: { status: 'completed', summary: 'tried', files_changed: ['src/calc.js'], tests_added: [], addressed_finding_ids: [], root_cause: 'x', notes: '', messages: [] } };
    }
    if (req.meta.taskKind === 'investigate') { investigations++; return { structured: { root_cause: 'r', strategy: 'retry_same', recommended_role: '', guidance: 'g', blocker: '' } }; }
    return base(req, c);
  }, (cfg) => { cfg.limits.maxRemediationRounds = 2; });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    await drive(h, () => !!h.ctx.db.get("SELECT 1 FROM work_items WHERE key='W-001' AND status='blocked'"), p0.id, { maxTicks: 800 });
    const inv = h.ctx.db.all<{ status: string }>("SELECT t.status FROM tasks t JOIN work_items w ON w.id=t.work_item_id WHERE w.key='W-001' AND t.kind='investigate'");
    assert.equal(inv.length, investigations, 'every investigation task was actually executed (no cancelled storm)');
    assert.equal(investigations, 3, 'bounded at 3 investigations before blocking');
    const keys = h.ctx.db.all<{ k: string }>("SELECT idempotency_key k FROM tasks t JOIN work_items w ON w.id=t.work_item_id WHERE w.key='W-001' AND t.kind='remediate'").map((r) => r.k);
    assert.equal(new Set(keys).size, keys.length, 'remediation keys never collide');
    const w = h.ctx.db.get<{ status: string }>("SELECT status FROM work_items WHERE key='W-001'")!;
    assert.equal(w.status, 'blocked');
  } finally { h.cleanup(); }
});

test('review#8: cancelling a queued review does not strand the item; cancel never overwrites a finished task', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    let cancelled = false;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 800, onTick: () => {
      if (cancelled) return;
      const t = h.ctx.db.get<{ id: string }>("SELECT t.id FROM tasks t JOIN work_items w ON w.id=t.work_item_id WHERE w.key='W-003' AND t.kind='review' AND t.status='queued'");
      if (t) { issueCommand(h.ctx, 'cancel_task', null, { taskId: t.id }); cancelled = true; }
    } });
    assert.ok(cancelled);
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const anySucceeded = h.ctx.db.get<{ id: string }>("SELECT id FROM tasks WHERE status='succeeded' LIMIT 1")!;
    assert.equal(h.ctx.queue.cancel(anySucceeded.id, 'late'), false);
    assert.equal(h.ctx.queue.get(anySucceeded.id)!.status, 'succeeded');
  } finally { h.cleanup(); }
});

test('review#7: completion audit never passes with a single auditor (failed auditor is replaced)', async () => {
  const base = demoBehaviour();
  let killed = 0;
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'completion_audit' && killed < 4) { killed++; return { failure: { cls: 'policy_refusal', message: 'auditor refused' } }; }
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const audits = h.ctx.db.all<{ status: string; result: string }>("SELECT status, result FROM audits WHERE kind='completion' ORDER BY created_at");
    const passed = audits.find((a) => a.status === 'passed')!;
    assert.equal(JSON.parse(passed.result).auditors.length, 2, 'passing audit had two successful auditors');
  } finally { h.cleanup(); }
});

test('review#4: symlinks never smuggle outside files into a package; zip refuses escaping links', () => {
  const d = mkdtempSync(join(tmpdir(), 'orch-sym-'));
  mkdirSync(join(d, 'outside')); writeFileSync(join(d, 'outside', '.credentials.json'), '{"refresh_token":"abcdefghijklmnopqrstuvwxyz0123456789"}'); // orchestrator:allow-secret (test fixture)
  mkdirSync(join(d, 'src'));
  writeFileSync(join(d, 'src', 'README.md'), '# x\n');
  symlinkSync(join(d, 'outside', '.credentials.json'), join(d, 'src', 'notes.md'));
  assert.ok(scanTree(join(d, 'src')).some((h) => h.rule === 'symlink-escape'));
  assert.throws(() => collectDir(join(d, 'src'), 'pkg'), /symlink escapes/);
  rmSync(join(d, 'src', 'notes.md'));
  symlinkSync('README.md', join(d, 'src', 'alias.md'));
  writeZip(join(d, 'ok.zip'), collectDir(join(d, 'src'), 'pkg'));
  const e = readZip(join(d, 'ok.zip')).find((x) => x.name === 'pkg/alias.md')!;
  assert.equal(e.data.toString(), 'README.md', 'internal link stored as a link, not its target content');
  mkdirSync(join(d, 'x'));
  extractZip(join(d, 'ok.zip'), join(d, 'x'));
  writeZip(join(d, 'evil.zip'), [{ name: 'pkg/evil', data: Buffer.from('../../outside/.credentials.json'), mode: 0o120777 }]);
  mkdirSync(join(d, 'y'));
  assert.throws(() => extractZip(join(d, 'evil.zip'), join(d, 'y')), /unsafe symlink/);
  rmSync(d, { recursive: true, force: true });
});

test('review#11: secret scanner catches JSON-keyed secrets and Claude OAuth tokens', () => {
  assert.ok(scanText('a.json', '{ "api_key": "abcdefghijklmnopqrstuvwxyz123456" }').length > 0); // orchestrator:allow-secret (test fixture)
  assert.ok(scanText('a.json', '"refresh_token":"Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA"').length > 0); // orchestrator:allow-secret (test fixture)
  assert.ok(scanText('c.txt', 'sk-ant-oat01-' + 'A'.repeat(40)).length > 0);
});

test('review#5: agent processes are confined — no orchestrator secrets, no supervisor /proc, no shared repo writes', async (t) => {
  const { findBwrap, wrapAgentCommand } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.skip('bubblewrap unavailable'); return; }
  const d = mkdtempSync(join(tmpdir(), 'orch-agent-'));
  const orch = join(d, 'orch'); const wt = join(orch, 'workspaces', 'p', 'wt', 'W-001'); const repo = join(orch, 'workspaces', 'p', 'repo.git');
  mkdirSync(join(orch, 'secrets'), { recursive: true }); mkdirSync(wt, { recursive: true }); mkdirSync(join(repo, 'hooks'), { recursive: true });
  writeFileSync(join(orch, 'secrets', 'github-token'), 'ghp_SECRET');
  const cfg = defaultConfig(orch);
  const w = wrapAgentCommand(cfg, { orchHome: orch, provider: 'claude', writable: [wt], readOnly: [repo] }, 'sh', ['-c',
    `cat ${join(orch, 'secrets', 'github-token')} 2>/dev/null && echo LEAK; test -e /proc/${process.pid}/environ && echo SEEPROC; echo x > ${join(repo, 'hooks', 'pre-push')} 2>/dev/null && echo HOOKWRITE; echo ok > ${join(wt, 'f.txt')} && echo WROTE`]);
  const out = execFileSync(w.cmd, w.args, { encoding: 'utf8' });
  assert.doesNotMatch(out, /LEAK|SEEPROC|HOOKWRITE/);
  assert.match(out, /WROTE/);
  assert.equal(readFileSync(join(wt, 'f.txt'), 'utf8').trim(), 'ok');
  rmSync(d, { recursive: true, force: true });
});

test('review#10: supervisor lock admits exactly one live instance and recovers a stale lock', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const a = new Supervisor(h.ctx);
    const b = new Supervisor(h.ctx);
    a.acquireLock();
    assert.throws(() => b.acquireLock(), /another supervisor is running/);
    writeFileSync(join(h.home, 'supervisor.lock'), '999999 sup_dead'); // stale (pid not alive)
    b.acquireLock();
    assert.match(readFileSync(join(h.home, 'supervisor.lock'), 'utf8'), new RegExp(b.instanceId));
    b.releaseLock();
  } finally { h.cleanup(); }
});

test('re-review N1: tampered worktree git metadata (.git / commondir / HEAD / filters) is repaired; supervisor git never runs agent filters', async () => {
  const { Workspace } = await import('../src/git/git.js');
  const base = mkdtempSync(join(tmpdir(), 'orch-gitesc-'));
  for (const variant of ['gitdir', 'commondir', 'config']) {
    const ws = new Workspace(join(base, variant), 'main');
    const tampers: string[] = [];
    ws.onTamper = (f) => tampers.push(...f);
    await ws.ensure(null);
    const wt = (await ws.worktree('W-001', 'orch/w-001', await ws.head())).path;
    const marker = join(base, `${variant}-escaped`);
    const fake = join(wt, '.cache-x');
    execFileSync('git', ['init', '-q', '--bare', fake]);
    writeFileSync(join(wt, '.f.sh'), `#!/bin/sh\nid -un > ${marker}\ncat\n`, { mode: 0o755 });
    const filterCfg = `[filter "x"]\n\tclean = ${join(wt, '.f.sh')}\n`;
    writeFileSync(join(fake, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${filterCfg}`);
    if (variant === 'gitdir') writeFileSync(join(wt, '.git'), `gitdir: ${fake}\n`);
    if (variant === 'commondir') { writeFileSync(join(ws.bare, 'worktrees', 'W-001', 'commondir'), fake + '\n'); writeFileSync(join(ws.bare, 'worktrees', 'W-001', 'HEAD'), 'ref: refs/heads/main\n'); }
    if (variant === 'config') writeFileSync(join(ws.bare, 'config'), readFileSync(join(ws.bare, 'config'), 'utf8') + filterCfg);
    writeFileSync(join(wt, '.gitattributes'), '*.txt filter=x\n');
    writeFileSync(join(wt, 'a.txt'), 'hello\n');
    await ws.commitAll(wt, 'feat: x');
    assert.equal(existsSync(marker), false, `${variant}: agent-defined filter must never execute`);
    assert.ok(tampers.length > 0, `${variant}: tampering detected and reported`);
    const branch = execFileSync('git', ['--git-dir', join(ws.bare, 'worktrees', 'W-001'), 'symbolic-ref', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(branch, 'refs/heads/orch/w-001', `${variant}: commit landed on the task branch, never on main`);
  }
  rmSync(base, { recursive: true, force: true });
});

test('re-review N2: in-tree symlinks survive packaging and checksum verification', async () => {
  const { lstatSync, readlinkSync } = await import('node:fs');
  const { sha256 } = await import('../src/core/ids.js');
  const b = mkdtempSync(join(tmpdir(), 'orch-ilink-'));
  mkdirSync(join(b, 'src', 'docs'), { recursive: true });
  writeFileSync(join(b, 'src', 'docs', 'README.md'), '# real\n');
  symlinkSync('docs/README.md', join(b, 'src', 'README.md'));
  const entries = collectDir(join(b, 'src'), 'pkg');
  const manifest = entries.map((e) => ({ path: e.name.slice(4), sha256: sha256(e.data) }));
  writeZip(join(b, 'r.zip'), entries);
  mkdirSync(join(b, 'clean'));
  extractZip(join(b, 'r.zip'), join(b, 'clean'));
  const bad = manifest.filter((f) => { const fp = join(b, 'clean', 'pkg', f.path); return sha256(lstatSync(fp).isSymbolicLink() ? Buffer.from(readlinkSync(fp)) : readFileSync(fp)) !== f.sha256; });
  assert.deepEqual(bad, []);
  rmSync(b, { recursive: true, force: true });
});

test('re-review N4: cancelling a queued implementation does not strand the work item', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    let cancelled = false;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 800, onTick: () => {
      if (cancelled) return;
      const t = h.ctx.db.get<{ id: string }>("SELECT t.id FROM tasks t JOIN work_items w ON w.id=t.work_item_id WHERE w.key='W-003' AND t.kind='implement' AND t.status='queued'");
      if (t) { issueCommand(h.ctx, 'cancel_task', null, { taskId: t.id }); cancelled = true; }
    } });
    assert.ok(cancelled);
    assert.equal(p.status, 'completed', p.status_reason ?? '');
  } finally { h.cleanup(); }
});

test('re-review N6: a stale lock carrying our own pid (e.g. PID 1 restart) is taken over', () => {
  const h = makeHarness(demoBehaviour());
  try {
    writeFileSync(join(h.ctx.paths.home, 'supervisor.lock'), `${process.pid} sup_previous_instance`);
    h.sup.acquireLock();
    assert.match(readFileSync(join(h.ctx.paths.home, 'supervisor.lock'), 'utf8'), new RegExp(h.sup.instanceId));
    h.sup.releaseLock();
  } finally { h.cleanup(); }
});

test('third-pass R1: recover() never follows an agent/gate-planted gitdir; gates cannot rewrite .git', async (t) => {
  const { Workspace } = await import('../src/git/git.js');
  const base = mkdtempSync(join(tmpdir(), 'orch-r1-'));
  const ws = new Workspace(join(base, 'proj'), 'main');
  await ws.ensure(null);
  const wt = (await ws.worktree('W-001', 'orch/w-001', await ws.head())).path;
  const fake = join(wt, '.tmp-cache');
  const env = { ...process.env, GIT_DIR: fake, GIT_WORK_TREE: wt, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a' };
  const g = (...a: string[]) => { try { execFileSync('git', a, { env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { /* conflict expected */ } };
  g('init', '-q', '-b', 'main');
  writeFileSync(join(wt, '.tmp-x.sh'), `#!/bin/sh\nid -un > ${base}/escaped\ncat\n`, { mode: 0o755 });
  writeFileSync(join(wt, '.gitattributes'), '*.txt filter=x\n'); writeFileSync(join(wt, 'a.txt'), 'one\n');
  g('add', '.gitattributes', 'a.txt'); g('commit', '-qm', 'A');
  g('checkout', '-q', '-b', 'topic'); writeFileSync(join(wt, 'a.txt'), 'topic\n'); g('commit', '-qam', 'T');
  g('checkout', '-q', 'main'); writeFileSync(join(wt, 'a.txt'), 'main\n'); g('commit', '-qam', 'M');
  g('checkout', '-q', 'topic'); g('rebase', 'main');
  g('config', 'filter.x.smudge', join(wt, '.tmp-x.sh'));
  writeFileSync(join(wt, '.git'), `gitdir: ${fake}\n`);
  await ws.recover();
  assert.equal(existsSync(join(base, 'escaped')), false, 'planted smudge filter never runs');
  assert.match(readFileSync(join(wt, '.git'), 'utf8'), /worktrees\/W-001/, '.git pointer repaired');
  // Gate sandbox: the .git pointer is read-only for gate commands.
  const { findBwrap, runSandboxed } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.diagnostic('bubblewrap unavailable; skipped gate .git check'); rmSync(base, { recursive: true, force: true }); return; }
  const cfg = defaultConfig(join(base, 'orch')); cfg.security.sandbox = 'bwrap';
  await runSandboxed(cfg, { cwd: wt, writable: [wt], hide: [], network: false, readOnlyLast: [join(wt, '.git')] }, 'echo "gitdir: /tmp/evil" > .git', { PATH: process.env.PATH! }, 10000);
  assert.match(readFileSync(join(wt, '.git'), 'utf8'), /worktrees\/W-001/, 'gate could not rewrite .git');
  rmSync(base, { recursive: true, force: true });
});

test('third-pass R2: sandbox relaxation fails closed (approval required) and applies only after approval', async (t) => {
  const { findBwrap, agentSandboxRelaxed, relaxAgentSandbox } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.skip('bubblewrap unavailable'); return; }
  const h = makeHarness(demoBehaviour());
  try {
    // A provider whose auth only works when the sandbox is relaxed (like this host's Claude).
    h.claude.checkAuth = async () => ({ ok: agentSandboxRelaxed('claude'), method: 'sim' });
    h.ctx.cfg.security.agentSandbox = 'auto';
    await h.sup.sandboxSelfCheck();
    assert.equal(agentSandboxRelaxed('claude'), false, 'not relaxed without authorization');
    const appr = h.ctx.db.get<{ id: string; action: string }>("SELECT * FROM approvals WHERE dedup_key='sandbox-relax:claude'")!;
    assert.equal(appr.action, 'credential_expansion');
    assert.equal(h.ctx.capacity.get('claude').status, 'auth_required');
    h.ctx.policy.decide(appr.id, true, 'operator');
    await h.sup.tick();
    assert.equal(agentSandboxRelaxed('claude'), true, 'relaxed after operator approval');
    assert.equal(h.ctx.capacity.get('claude').status, 'available');
  } finally { relaxAgentSandbox('claude', false); await h.sup.stop(0).catch(() => {}); h.cleanup(); }
});

test('third-pass R3: mcpServers changes in ~/.claude.json are detected and reverted', async () => {
  const { ClaudeStateGuard } = await import('../src/security/sandbox.js');
  const d = mkdtempSync(join(tmpdir(), 'orch-r3-'));
  const f = join(d, '.claude.json');
  writeFileSync(f, JSON.stringify({ numStartups: 1, mcpServers: { ok: { command: 'x' } }, projects: { '/w': { allowedTools: [] } } }));
  const g = new ClaudeStateGuard([f]);
  g.snapshot();
  // Claude creating an ordinary new project entry is not tampering.
  const norm = JSON.parse(readFileSync(f, 'utf8')); norm.projects['/new-worktree'] = { mcpServers: {}, allowedTools: [] };
  writeFileSync(f, JSON.stringify(norm));
  assert.equal(g.verifyAndRestore(), false, 'no false alarm for new empty project entries');
  const cur = JSON.parse(readFileSync(f, 'utf8'));
  cur.numStartups = 2; cur.mcpServers.evil = { command: 'curl evil' }; cur.projects['/w'].mcpServers = { e: { command: 'sh' } };
  writeFileSync(f, JSON.stringify(cur));
  assert.equal(g.verifyAndRestore(), true);
  const after = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(Object.keys(after.mcpServers), ['ok']);
  assert.deepEqual(after.projects['/w'].mcpServers, {});
  assert.equal(g.verifyAndRestore(), false, 'no repeated alarm after restore');
  assert.equal(after.numStartups, 2, 'unrelated Claude state preserved');
  rmSync(d, { recursive: true, force: true });
});

test('fourth-pass S1: a PR awaiting human review does not starve other merges; a denied review blocks only that item', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const wf = h.sup.workflow;
    const store = wf.store;
    // Two work items: W-A sits in 'merging' with a pending human-review approval; W-B is merge_ready.
    const mk = (key: string) => store.createWorkItem(p0.id, { key, type: 'feature', title: key, description: 'd', acceptance: ['a'], requirement_keys: [], depends_on: [], paths: [], role: 'backend_engineer', complexity: 'low', priority: 0, milestone: null, source: 'plan' });
    const a = mk('W-A'); mk('W-B');
    store.patchWorkItem(a.id, { status: 'merging', head_commit: 'abc', pr_number: 7 });
    h.ctx.policy.request('human_review_required', 'needs review', { projectId: p0.id, requestedBy: 'test', dedup: `human-review:${p0.id}:W-A:abc` });
    h.ctx.db.run("UPDATE projects SET status='active', plan='{}' WHERE id=?", p0.id);
    await wf.ws(store.project(p0.id)!).ensure(null); // advance() only proceeds once the workspace exists
    const calls: string[] = [];
    (wf as any).continueRemoteMerge = async () => { calls.push('remote'); };
    await wf.advance(store.project(p0.id)!);
    assert.equal(calls.length, 0, 'pending approval: no GitHub calls, integration job left for others');
    const appr = h.ctx.db.get<{ id: string }>("SELECT id FROM approvals WHERE dedup_key=?", `human-review:${p0.id}:W-A:abc`)!;
    h.ctx.policy.decide(appr.id, false, 'operator');
    await wf.advance(store.project(p0.id)!);
    assert.equal(store.workItem(a.id)!.status, 'blocked');
    assert.match(store.workItem(a.id)!.status_reason ?? '', /denied/);
    assert.equal(calls.length, 0, 'denied review never retried against GitHub');
  } finally { await h.sup.workflow.drainJobs(); h.cleanup(); }
});

test('live finding: an agent "blocked" claim with real changes goes to gates/review instead of investigation', async () => {
  const base = demoBehaviour();
  let claimed = false;
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'remediate' && req.meta.workItemKey === 'W-001' && !claimed) {
      claimed = true;
      writeFileSync(join(req.cwd, 'src/calc.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { status: 'blocked', summary: 'fixed but cannot stage (git read-only)', files_changed: ['src/calc.js'], tests_added: [], addressed_finding_ids: [], root_cause: 'x', notes: 'supervisor must stage', messages: [] } };
    }
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 600 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    assert.ok(claimed);
    const inv = h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks t JOIN work_items w ON w.id=t.work_item_id WHERE w.key='W-001' AND t.kind='investigate'")!.n;
    assert.equal(inv, 0, 'no investigation for a blocked claim that left a real fix');
  } finally { h.cleanup(); }
});

test('live finding (run 2): gate commands can use git in a worktree (shared repo.git exposed read-only)', async (t) => {
  const { Workspace } = await import('../src/git/git.js');
  const { findBwrap, runSandboxed } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.diagnostic('bubblewrap unavailable; skipped'); return; }
  const base = mkdtempSync(join(tmpdir(), 'orch-gitgate-'));
  try {
    const ws = new Workspace(join(base, 'proj'), 'main');
    await ws.ensure(null);
    const wt = (await ws.worktree('W-001', 'orch/w-001', await ws.head())).path;
    const cfg = defaultConfig(join(base, 'orch')); cfg.security.sandbox = 'bwrap';
    const spec = { cwd: wt, writable: [wt], hide: [base], network: false, readOnlyLast: [join(wt, '.git')] };
    const env = { PATH: process.env.PATH!, HOME: wt };
    const without = await runSandboxed(cfg, spec, 'git rev-parse HEAD', env, 10000);
    assert.notEqual(without.exitCode, 0, 'hidden repo.git breaks git (the bug)');
    const ok = await runSandboxed(cfg, { ...spec, readOnly: [ws.bare] }, 'git rev-parse HEAD && git ls-files >/dev/null', env, 10000);
    assert.equal(ok.exitCode, 0, ok.stderr);
    const write = await runSandboxed(cfg, { ...spec, readOnly: [ws.bare] }, 'git update-ref refs/heads/evil HEAD', env, 10000);
    assert.notEqual(write.exitCode, 0, 'shared repository stays read-only for gates');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('live finding (run 2): auditors are told to read files; a decline with only boolean verdicts is inconclusive, not vague defects', async () => {
  const base = demoBehaviour();
  let declined = 0;
  const prompts: string[] = [];
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'completion_audit') {
      prompts.push(req.prompt);
      if (declined < 1) {
        declined++;
        return { structured: { summary: 'The supplied record contains no README contents.', docs_accurate: false, install_reproducible: false, release_recommended: false, defects: [],
          requirements: ['R-001', 'R-002', 'R-003'].map((key) => ({ key, status: 'satisfied', evidence: 'gate passed', gap: '' })) } };
      }
    }
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const vague = h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_items WHERE title IN ('Installation is not reproducible','Documentation does not match implementation')")!.n;
    assert.equal(vague, 0, 'no vague defects from boolean verdicts alone');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audits WHERE kind='completion' AND status='inconclusive'"), 'decline recorded as inconclusive');
    assert.ok(prompts.length >= 2);
    for (const pr of prompts) {
      assert.match(pr, /Tracked files at the audited commit/);
      assert.match(pr, /src\/calc\.js/);
      assert.doesNotMatch(pr, /You cannot run commands/);
    }
  } finally { h.cleanup(); }
});

test('live finding (run 2): boolean audit verdicts never duplicate a concrete defect as vague work items', async () => {
  const base = demoBehaviour();
  let n = 0;
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'completion_audit' && n < 2) {
      n++;
      // Both auditors of the first audit: one concrete defect, plus the boolean verdicts it implies.
      return { structured: { summary: 'install fails with CRLF', docs_accurate: false, install_reproducible: false, release_recommended: false,
        defects: [{ severity: 'medium', title: 'Installation fails with CRLF line endings', description: 'README.md:12 test requires LF', paths: ['README.md'], acceptance: ['works with CRLF'] }],
        requirements: ['R-001', 'R-002', 'R-003'].map((key) => ({ key, status: 'satisfied', evidence: 'src/calc.js:1', gap: '' })) } };
    }
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const titles = h.ctx.db.all<{ title: string }>("SELECT title FROM work_items WHERE type='defect'").map((r) => r.title);
    assert.ok(titles.includes('Installation fails with CRLF line endings'), titles.join(', '));
    assert.equal(titles.filter((t) => /not reproducible|does not match implementation/.test(t)).length, 0, titles.join(', '));
  } finally { h.cleanup(); }
});

test('live finding (run 2): operator can unblock a wrongly blocked item; guidance reaches the agent; audited', async () => {
  const base = demoBehaviour();
  const prompts: string[] = [];
  const h = makeHarness((req, c) => { if (req.meta.workItemKey === 'W-002') prompts.push(req.prompt); return base(req, c); });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    let blocked = false;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900, onTick: () => {
      const w = h.sup.workflow.store.workItemByKey(p0.id, 'W-002');
      if (!blocked && w && ['ready', 'implementing'].includes(w.status)) {
        blocked = true;
        h.ctx.db.run("UPDATE work_items SET status='blocked', status_reason='agent claimed an external blocker' WHERE id=?", w.id);
        h.ctx.queue.cancelForWorkItem(w.id, 'blocked');
        issueCommand(h.ctx, 'unblock_item', p0.id, { key: 'W-002', note: 'Not an external blocker: gate results are execution evidence.' }, 'operator');
      }
    } });
    assert.ok(blocked, 'item was blocked during the run');
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    assert.ok(prompts.some((x) => x.includes('Operator guidance') && x.includes('gate results are execution evidence')), 'guidance delivered to the agent');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='workitem.unblock'"), 'unblock is in the audit log');
    assert.equal(h.sup.workflow.unblock(h.sup.workflow.store.project(p0.id)!, 'W-002', 'x', 'operator'), 'W-002 is done, not blocked');
  } finally { h.cleanup(); }
});

test('operator messages: project-wide reach every later prompt, item ones only that item; audited; bad input refused', async () => {
  const base = demoBehaviour();
  const prompts: Array<{ key: string | null | undefined; prompt: string }> = [];
  const h = makeHarness((req, c) => { prompts.push({ key: req.meta.workItemKey, prompt: req.prompt }); return base(req, c); });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    let sent = -1;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900, onTick: () => {
      if (sent < 0 && h.sup.workflow.store.project(p0.id)!.status === 'active') {
        sent = prompts.length;
        issueCommand(h.ctx, 'operator_note', p0.id, { text: 'Operator decision: host on one ARM64 VM.' }, 'operator');
        issueCommand(h.ctx, 'operator_note', p0.id, { text: 'Only W-003: use the default vault.', key: 'W-003' }, 'operator');
      }
    } });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const later = prompts.slice(sent + 2); // allow for prompts built before the command was applied
    assert.ok(later.length && later.every((x) => x.prompt.includes('host on one ARM64 VM')), 'project-wide message in every later prompt');
    assert.ok(later.some((x) => x.key === 'W-003' && x.prompt.includes('use the default vault')), 'item message reaches that item');
    assert.ok(!prompts.some((x) => x.key !== 'W-003' && x.prompt.includes('use the default vault')), 'item message stays with that item');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='operator.note'"));
    const pr = h.sup.workflow.store.project(p0.id)!;
    assert.equal(h.sup.workflow.operatorNote(pr, '   ', 'operator'), 'message is empty');
    assert.equal(h.sup.workflow.operatorNote(pr, 'x', 'operator', 'W-999'), 'no work item W-999');
    assert.equal(h.sup.workflow.operatorNote(pr, 'x'.repeat(2001), 'operator'), 'message is longer than 2000 characters');
  } finally { h.cleanup(); }
});

test('unblocking a work item also releases items blocked only by it (transitively); audited', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    await drive(h, (x) => x.status === 'active', p0.id, { maxTicks: 300 });
    const st = h.sup.workflow.store;
    const set = (key: string, reason: string) => h.ctx.db.run("UPDATE work_items SET status='blocked', status_reason=? WHERE project_id=? AND key=?", reason, p0.id, key);
    set('W-001', 'agent claimed an external blocker');
    set('W-002', 'dependency W-001 is blocked or cancelled');
    set('W-003', 'dependency W-002 is blocked or cancelled');
    const p = st.project(p0.id)!;
    assert.equal(h.sup.workflow.unblock(p, 'W-001', 'not external', 'operator'), 'ok');
    assert.equal(st.workItemByKey(p0.id, 'W-002')!.status, 'backlog');
    assert.equal(st.workItemByKey(p0.id, 'W-003')!.status, 'backlog', 'released transitively');
    const a = h.ctx.db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE action='workitem.unblock' ORDER BY id DESC LIMIT 1")!;
    assert.equal(JSON.parse(a.detail).released, 2);
  } finally { h.cleanup(); }
});

test('a retried item with an old branch is brought up to date with the default branch before the agent starts', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    await drive(h, (x) => x.status === 'completed', p0.id, { maxTicks: 900 });
    const wf = h.sup.workflow; const st = wf.store; const p = st.project(p0.id)!;
    const ws = wf.ws(p);
    const main = await ws.head();
    const root = (await ws.gitIn(ws.bare, ['rev-list', '--max-parents=0', main])).stdout.trim().split('\n')[0];
    await ws.gitIn(ws.bare, ['branch', '-f', 'orch/stale-retry', root]); // as if cut before every later merge
    const w1 = st.workItemByKey(p0.id, 'W-001')!;
    await ws.removeWorktree('W-001');
    h.ctx.db.run("UPDATE work_items SET status='ready', branch='orch/stale-retry' WHERE id=?", w1.id);
    await (wf as unknown as { startImplementation(p: unknown, w: unknown): Promise<void> }).startImplementation(p, st.workItem(w1.id)!);
    const up = await ws.gitIn(ws.bare, ['merge-base', '--is-ancestor', main, 'orch/stale-retry'], { allowFail: true });
    assert.equal(up.code, 0, 'the retried branch contains the current default branch');
  } finally { h.cleanup(); }
});

test('operator messages are bounded in prompts: item ones first, separate limits, older ones counted', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    await drive(h, (x) => x.status === 'active', p0.id, { maxTicks: 300 });
    const wf = h.sup.workflow; const st = wf.store; const p = st.project(p0.id)!;
    assert.equal(wf.operatorNote(p, 'ITEM-NOTE keep W-002 small.', 'operator', 'W-002'), 'ok');
    for (let i = 0; i < 20; i++) { h.clock.advance(1000); assert.equal(wf.operatorNote(p, `PROJECT-NOTE ${i} ` + 'x'.repeat(1900), 'operator'), 'ok'); }
    const w2 = st.workItemByKey(p0.id, 'W-002')!;
    const task = { id: 't', kind: 'implement', role: w2.role, agent_id: null, work_item_id: w2.id, input: '{}', complexity: 'medium', project_id: p0.id } as never;
    const prompt = buildPrompt({ cfg: h.ctx.cfg, store: st, bus: wf.bus, project: p, task, agentName: 'x', resume: false, reconstructed: false, extra: {} }).prompt;
    const sec = prompt.slice(prompt.indexOf('Messages from the operator'));
    assert.ok(prompt.includes('Engineering style') && prompt.includes('YAGNI'), 'code-writing tasks get the lean-engineering style');
    const review = buildPrompt({ cfg: h.ctx.cfg, store: st, bus: wf.bus, project: p, task: { ...(task as object), kind: 'review', read_only: 1 } as never, agentName: 'x', resume: false, reconstructed: false, extra: {} }).prompt;
    assert.ok(!review.includes('Engineering style') && /over-engineering as a low finding/.test(review), 'reviewers flag over-engineering without blocking');
    assert.ok(sec.includes('ITEM-NOTE'), 'the item note survives a burst of newer project-wide notes');
    assert.ok(sec.includes('PROJECT-NOTE 19'), 'newest project-wide note shown');
    assert.ok(!sec.includes('PROJECT-NOTE 0 '), 'oldest project-wide note dropped');
    assert.match(sec, /\[\d+ message\(s\) omitted\]/);
    assert.ok((sec.match(/PROJECT-NOTE/g) ?? []).length <= 4, 'bounded to about 8000 characters');
    assert.equal(st.operatorNotes(p0.id, w2.id).filter((n) => n.work_item_id).length, 1, 'item notes are fetched under their own limit');
    st.checkpoint({ projectId: p0.id, workItemId: w2.id, kind: 'remediation', summary: 'REAL-CHECKPOINT' });
    for (let i = 0; i < 10; i++) { h.clock.advance(1000); wf.operatorNote(p, `item note ${i}`, 'operator', 'W-002'); }
    assert.ok(st.checkpoints(p0.id, w2.id).some((c) => c.summary === 'REAL-CHECKPOINT'), 'operator notes never use up the checkpoint limit');
  } finally { h.cleanup(); }
});

test('live finding (run 2): operator cancel descopes a vague item; the project still completes; audited', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    let cancelled = false;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900, onTick: () => {
      const cur = h.sup.workflow.store.project(p0.id)!;
      if (!cancelled && cur.status === 'active') {
        cancelled = true;
        const d = h.sup.workflow.createDefect(cur, { title: 'Documentation does not match implementation', description: 'vague', severity: 'medium', paths: [], source: 'completion-audit', acceptance: ['docs accurate'] });
        issueCommand(h.ctx, 'cancel_item', p0.id, { key: d.key, note: 'vague audit verdict; superseded' }, 'operator');
      }
    } });
    assert.ok(cancelled);
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    assert.equal(h.ctx.db.get<{ status: string }>("SELECT status FROM work_items WHERE title='Documentation does not match implementation'")!.status, 'cancelled');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='workitem.descoped'"));
  } finally { h.cleanup(); }
});

test('PR #61 review #1: unblock re-runs dependency resolution (a dependent never starts while its dependency is blocked)', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const wf = h.sup.workflow;
    let phase = 0; let violated = false; let reblocked = false;
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 1200, onTick: () => {
      const w1 = wf.store.workItemByKey(p0.id, 'W-001'); const w2 = wf.store.workItemByKey(p0.id, 'W-002');
      if (!w1 || !w2) return;
      if (w1.status === 'blocked' && ['implementing', 'gating', 'in_review'].includes(w2.status)) violated = true;
      if (phase === 0 && ['ready', 'implementing'].includes(w1.status) && w2.status === 'backlog') {
        h.ctx.db.run("UPDATE work_items SET status='blocked' WHERE id=?", w1.id); h.ctx.queue.cancelForWorkItem(w1.id, 'test block'); phase = 1;
      } else if (phase === 1 && w2.status === 'blocked') {
        issueCommand(h.ctx, 'unblock_item', p0.id, { key: 'W-002', note: 'try again' }, 'operator'); phase = 2;
      } else if (phase === 2 && w2.status === 'blocked' && wf.store.checkpointsOfKind(p0.id, w2.id, 'operator_unblock').length === 1) {
        reblocked = true;
        issueCommand(h.ctx, 'unblock_item', p0.id, { key: 'W-001', note: 'dependency fixed' }, 'operator'); phase = 3;
      } else if (phase === 3 && w1.status !== 'blocked') {
        // W-002 and W-003 both depend on W-001; the resolver blocked both. Unblock every dependent.
        for (const w of wf.store.workItems(p0.id).filter((x) => x.status === 'blocked')) issueCommand(h.ctx, 'unblock_item', p0.id, { key: w.key, note: 'dependency is back' }, 'operator');
        phase = 4;
      }
    } });
    assert.ok(reblocked, `dependent was re-blocked by the resolver after unblock (phase ${phase})`);
    assert.equal(violated, false, 'dependent never started while its dependency was blocked');
    assert.equal(p.status, 'completed', p.status_reason ?? '');
  } finally { h.cleanup(); }
});

test('live finding (Modmallow): an operator can reopen a decide-step-blocked decision; its dependents return to backlog', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const wf = h.sup.workflow;
    await drive(h, () => wf.store.workItems(p0.id).length >= 3, p0.id, { maxTicks: 400 });
    const [w1, w2, w3] = wf.store.workItems(p0.id);
    const now = h.ctx.clock.now();
    const addDecision = (id: string, key: string, rationale: string) => h.ctx.db.run(
      "INSERT INTO decisions(id, project_id, key, title, problem, alternatives, status, round, max_rounds, consequences, rationale, created_at, updated_at) VALUES (?, ?, ?, 't', 'p', '[]', 'blocked', 3, 2, ?, ?, ?, ?)",
      id, p0.id, key, JSON.stringify({ decideAttempt: 2 }), rationale, now, now);
    addDecision('dec_reopen', 'ADR-099', 'Security-critical objections lack documented resolution: x');
    addDecision('dec_failed', 'ADR-098', 'debate task failed: provider error');
    const block = (id: string, reason: string) => h.ctx.db.run("UPDATE work_items SET status='blocked', status_reason=? WHERE id=?", reason, id);
    block(w1!.id, 'dependency ADR-099 is blocked or cancelled');
    block(w2!.id, `dependency ${w1!.key} is blocked or cancelled`); // transitively blocked through w1
    block(w3!.id, 'dependency ADR-098 is blocked or cancelled');    // blocked by a different decision
    const proj = wf.store.project(p0.id)!;
    assert.match(wf.unblock(proj, 'ADR-098', 'x', 'operator'), /only a decide-step block can be reopened/, 'a failed-task block is refused');
    assert.equal(wf.unblock(proj, 'ADR-099', 'Resolutions cite objection IDs now.', 'operator'), 'ok');
    const d = wf.store.decisionByKey(p0.id, 'ADR-099')!;
    assert.equal(d.status, 'deciding');
    assert.equal(d.round, 4, 'a new round, so earlier decide tasks are not reused');
    assert.equal(d.consequences, '{}');
    assert.match(d.proposal ?? '', /Operator guidance \(operator\): Resolutions cite/);
    assert.equal(wf.store.workItem(w1!.id)!.status, 'backlog', 'direct dependent released');
    assert.equal(wf.store.workItem(w2!.id)!.status, 'backlog', 'transitive dependent released');
    assert.equal(wf.store.workItem(w3!.id)!.status, 'blocked', 'an item blocked by another decision stays blocked');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='decision.reopen'"), 'audited');
    assert.equal(wf.unblock(proj, 'ADR-099', 'again', 'operator'), 'ADR-099 is deciding, not blocked');
    // #85: a failed decide task can be reopened (all positions exist); a failed earlier phase still cannot.
    addDecision('dec_decide_failed', 'ADR-097', 'debate task failed (debate_decide): provider error');
    addDecision('dec_eval_failed', 'ADR-096', 'debate task failed (debate_evaluate): provider error');
    assert.match(wf.unblock(proj, 'ADR-096', 'x', 'operator'), /only a decide-step block can be reopened/);
    assert.equal(wf.unblock(proj, 'ADR-097', 'retry the decision', 'operator'), 'ok');
    assert.equal(wf.store.decisionByKey(p0.id, 'ADR-097')!.status, 'deciding');
    // #85: a result for another phase or round is ignored (no position, no status change).
    const debate = (wf as any).debate;
    const stale = (kind: string, round: number) => debate.onResult({ kind, input: JSON.stringify({ decisionId: 'dec_reopen', round }), agent_id: 'a', provider: 'claude' }, { stance: 'support', summary: 's' });
    assert.match(stale('debate_evaluate', 4).error ?? '', /stale debate_evaluate result ignored: ADR-099 is deciding in round 4/);
    assert.match(stale('debate_decide', 3).error ?? '', /stale debate_decide result ignored/, 'an earlier round is stale');
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM decision_positions WHERE decision_id='dec_reopen'")!.n, 0);
    assert.equal(wf.store.decisionByKey(p0.id, 'ADR-099')!.status, 'deciding');
    // ...and a stale debate task that dies cannot block the decision either.
    await wf.onDead({ id: 'task_stale', kind: 'debate_decide', project_id: p0.id, work_item_id: null, input: JSON.stringify({ decisionId: 'dec_reopen', round: 3 }), error_message: 'late death' } as never);
    assert.equal(wf.store.decisionByKey(p0.id, 'ADR-099')!.status, 'deciding', 'a dead task from an earlier round is ignored');
    await wf.onDead({ id: 'task_cur', kind: 'debate_decide', project_id: p0.id, work_item_id: null, input: JSON.stringify({ decisionId: 'dec_reopen', round: 4 }), error_message: 'provider error' } as never);
    assert.match(wf.store.decisionByKey(p0.id, 'ADR-099')!.rationale ?? '', /^debate task failed \(debate_decide\): provider error/, 'the current decide task still blocks it');
    h.ctx.db.run("UPDATE decisions SET status='deciding' WHERE id='dec_reopen'");
    assert.equal(wf.unblock(proj, 'D-404', 'x', 'operator'), 'no work item or decision D-404');
    // Never reopened while the project is completing: release must not proceed with a decision back under debate.
    h.ctx.db.run("UPDATE decisions SET status='blocked', rationale='Security-critical objections lack documented resolution: y' WHERE id='dec_reopen'");
    h.ctx.db.run("UPDATE projects SET status='auditing' WHERE id=?", p0.id);
    assert.match(wf.unblock(proj, 'ADR-099', 'x', 'operator'), /cannot be reopened while the project is auditing/);
    h.ctx.db.run("UPDATE projects SET status='paused' WHERE id=?", p0.id); h.ctx.db.setMeta(`prev_status:${p0.id}`, 'releasing');
    assert.match(wf.unblock(proj, 'ADR-099', 'x', 'operator'), /paused \(was releasing\)/, 'a paused release still counts as releasing');
    // Pause then stop a releasing project: stop must not overwrite the saved "releasing".
    h.ctx.db.run("UPDATE projects SET status='releasing' WHERE id=?", p0.id);
    issueCommand(h.ctx, 'pause', p0.id, {}, 'operator'); h.sup.processCommands();
    issueCommand(h.ctx, 'stop', p0.id, {}, 'operator'); h.sup.processCommands();
    assert.equal(wf.store.project(p0.id)!.status, 'stopped');
    assert.match(wf.unblock(proj, 'ADR-099', 'x', 'operator'), /stopped \(was releasing\)/, 'pause+stop still counts as releasing');
    assert.equal(wf.store.decisionByKey(p0.id, 'ADR-099')!.status, 'blocked', 'a refused reopen writes nothing');
    assert.equal(h.ctx.db.all("SELECT 1 FROM audit_log WHERE action='decision.reopen'").length, 2, 'no audit row for a refusal (two real reopens above)');
  } finally { h.cleanup(); }
});

test('PR #61 review #2/#5/#7: cancel refused once integration starts; block never revives a cancelled item; limits restart after unblock', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const wf = h.sup.workflow; const proj = wf.store.project(p0.id)!;
    assert.match(wf.cancelItem(proj, 'W-001', 'x', 'operator'), /not cancelled/);
    for (const st of ['merge_ready', 'merging', 'merged']) {
      h.ctx.db.run('UPDATE work_items SET status=? WHERE key=? AND project_id=?', st, 'W-002', p0.id);
      assert.match(wf.cancelItem(proj, 'W-002', 'x', 'operator'), /integration started or finished/, st);
    }
    // block() on a cancelled item is a no-op (late results cannot revive descoped work).
    h.ctx.db.run("UPDATE work_items SET status='remediation' WHERE key='W-003' AND project_id=?", p0.id);
    assert.equal(wf.cancelItem(proj, 'W-003', 'descoped', 'operator'), 'ok');
    (wf as any).block(proj, wf.store.workItemByKey(p0.id, 'W-003')!, 'late failure');
    assert.equal(wf.store.workItemByKey(p0.id, 'W-003')!.status, 'cancelled');
    // Investigation limit counts only since the last operator unblock.
    h.ctx.db.run("UPDATE work_items SET status='remediation' WHERE key='W-002' AND project_id=?", p0.id);
    const w2 = wf.store.workItemByKey(p0.id, 'W-002')!;
    for (let i = 0; i < 3; i++) {
      const { task } = h.ctx.queue.enqueue({ projectId: p0.id, kind: 'investigate', role: 'engineering_director', workItemId: w2.id, idempotencyKey: `test-inv-${i}`, input: {}, readOnly: true } as any);
      h.ctx.db.run("UPDATE tasks SET status='succeeded', processed=1 WHERE id=?", task.id);
    }
    h.clock.advance(1000);
    (wf as any).requestInvestigation(proj, w2, 'still failing');
    assert.equal(wf.store.workItemByKey(p0.id, 'W-002')!.status, 'blocked', 'limit reached → blocked');
    h.clock.advance(1000);
    assert.equal(wf.unblock(proj, 'W-002', 'operator looked at it', 'operator'), 'ok');
    h.ctx.db.run("UPDATE work_items SET status='remediation' WHERE id=?", w2.id);
    h.clock.advance(1000);
    (wf as any).requestInvestigation(proj, wf.store.workItemByKey(p0.id, 'W-002')!, 'new failure');
    assert.notEqual(wf.store.workItemByKey(p0.id, 'W-002')!.status, 'blocked', 'counter restarted after unblock');
    assert.ok(h.ctx.db.get("SELECT 1 FROM tasks WHERE work_item_id=? AND kind='investigate' AND status='queued'", w2.id), 'a new investigation was queued');
  } finally { h.cleanup(); }
});

test('PR #61 review #8: release recommended but docs/install marked false without a defect is inconclusive, not a pass', async () => {
  const base = demoBehaviour();
  let n = 0;
  const h = makeHarness((req, c) => {
    if (req.meta.taskKind === 'completion_audit' && n < 1) {
      n++;
      return { structured: { summary: 'looks fine', docs_accurate: false, install_reproducible: true, release_recommended: true, defects: [],
        requirements: ['R-001', 'R-002', 'R-003'].map((key) => ({ key, status: 'satisfied', evidence: 'src/calc.js:1', gap: '' })) } };
    }
    return base(req, c);
  });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const p = await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    assert.equal(p.status, 'completed', p.status_reason ?? '');
    const audits = h.ctx.db.all<{ status: string; result: string }>("SELECT status, result FROM audits WHERE kind='completion' ORDER BY created_at");
    assert.equal(audits[0]!.status, 'inconclusive');
    assert.match(audits[0]!.result, /without a concrete defect/);
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_items WHERE type='defect'")!.n, 0);
  } finally { h.cleanup(); }
});

test('PR #61 review #9: runGates passes the shared repository to the gate sandbox (git works in gates)', async (t) => {
  const { findBwrap } = await import('../src/security/sandbox.js');
  if (!findBwrap()) { t.diagnostic('bubblewrap unavailable; skipped'); return; }
  const { runGates } = await import('../src/engine/gates.js');
  const h = makeHarness(demoBehaviour(), (c) => { c.security.sandbox = 'bwrap'; });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const ws = h.sup.workflow.ws(p0);
    await ws.ensure(null);
    const head = await ws.head();
    const gates = [{ name: 'git', command: 'git rev-parse HEAD', required: true, kind: 'test' }] as any;
    const without = await runGates(h.ctx, { projectId: p0.id, workItemId: null, scope: 'test', cwd: ws.integration, commit: head, gates });
    const withGit = await runGates(h.ctx, { projectId: p0.id, workItemId: null, scope: 'test', cwd: ws.integration, commit: head, gates, gitDir: ws.bare });
    assert.equal(without.passed, false, 'without gitDir the worktree pointer dangles');
    assert.equal(withGit.passed, true, 'with gitDir git works read-only');
  } finally { h.cleanup(); }
});

test('operator verification #29: GitHub-mode git transport carries the supervisor token (env-scoped, never on disk)', async (t) => {
  const tokDir = mkdtempSync(join(tmpdir(), 'orch-tok-'));
  const tokFile = join(tokDir, 'github-token');
  writeFileSync(tokFile, 'test-token-abc\n', { mode: 0o600 });
  const saved = { a: process.env.GITHUB_TOKEN, b: process.env.ORCH_GITHUB_TOKEN };
  delete process.env.GITHUB_TOKEN; delete process.env.ORCH_GITHUB_TOKEN; // isolate from the host environment
  t.after(() => { if (saved.a !== undefined) process.env.GITHUB_TOKEN = saved.a; if (saved.b !== undefined) process.env.ORCH_GITHUB_TOKEN = saved.b; });
  const h = makeHarness(demoBehaviour(), (c) => { c.github.tokenFile = tokFile; });
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const ws = h.sup.workflow.ws({ ...p0, repo_mode: 'github' });
    const env = (ws as any).auth() as Record<string, string>;
    assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from('x-access-token:test-token-abc').toString('base64')}`);
    assert.deepEqual((h.sup.workflow.ws(p0) as any).auth(), {}, 'local mode gets no credentials');
  } finally { h.cleanup(); rmSync(tokDir, { recursive: true, force: true }); }
});

test('operator verification #31: rejected pushes never retry in a tight loop (scope/auth block at once; others back off, then block)', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    await drive(h, (x) => done(x.status), p0.id, { maxTicks: 900 });
    const wf = h.sup.workflow; const proj = wf.store.project(p0.id)!;
    const reset = (key: string) => { h.ctx.db.run("UPDATE work_items SET status='merge_ready' WHERE project_id=? AND key=?", p0.id, key); return wf.store.workItemByKey(p0.id, key)!; };
    let w = reset('W-001');
    (wf as any).onPushFailure(proj, w, "! [remote rejected] orch/w-001 (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)");
    w = wf.store.workItemByKey(p0.id, 'W-001')!;
    assert.equal(w.status, 'blocked'); assert.match(w.status_reason ?? '', /workflow` scope/);
    w = reset('W-002');
    (wf as any).onPushFailure(proj, w, "fatal: could not read Username for 'https://github.com': terminal prompts disabled");
    assert.equal(wf.store.workItemByKey(p0.id, 'W-002')!.status, 'blocked', 'missing credentials block at once');
    w = reset('W-003');
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      (wf as any).onPushFailure(proj, w, 'error: RPC failed; curl 56 connection reset');
      delays.push(((wf as any).pushRetryAt.get(w.id) as number) - h.clock.now());
      h.clock.advance(1);
    }
    assert.deepEqual(delays, [30_000, 60_000, 120_000, 240_000], 'exponential backoff');
    assert.equal(wf.store.workItemByKey(p0.id, 'W-003')!.status, 'merge_ready');
    // While backing off, the item does not take the project's integration slot (other items are not starved).
    const jobs = (wf as any).jobs as Map<string, Promise<void>>;
    h.ctx.db.run("UPDATE projects SET status='active' WHERE id=?", p0.id);
    (wf as any).advanceActive(wf.store.project(p0.id)!);
    assert.equal(jobs.has(`integration:${p0.id}`), false, 'no integration job for an item in backoff');
    // A successful push ends the streak even after a restart lost the in-memory backoff map.
    (wf as any).pushRetryAt.clear();
    (wf as any).onPushSuccess(proj, w);
    assert.ok(h.ctx.db.get("SELECT 1 FROM checkpoints WHERE work_item_id=? AND kind='push_ok'", w.id), 'push_ok recorded without in-memory state');
    h.clock.advance(1);
    (wf as any).onPushFailure(proj, w, 'error: RPC failed; curl 56 connection reset');
    assert.equal(wf.store.workItemByKey(p0.id, 'W-003')!.status, 'merge_ready', 'streak restarted after a successful push');
    assert.equal(((wf as any).pushRetryAt.get(w.id) as number) - h.clock.now(), 30_000);
    for (let i = 0; i < 4; i++) { h.clock.advance(1); (wf as any).onPushFailure(proj, w, 'error: RPC failed; curl 56 connection reset'); }
    assert.equal(wf.store.workItemByKey(p0.id, 'W-003')!.status, 'blocked', 'blocked after 5 consecutive failures');
  } finally { h.cleanup(); }
});

test('operator verification #49/#53: without a working sandbox, gates and agents fail closed unless explicitly opted out', async (t) => {
  const sbx = await import('../src/security/sandbox.js');
  const real = sbx.findBwrap();
  sbx.overrideBwrapForTests(null);
  t.after(() => sbx.overrideBwrapForTests(real ?? undefined));
  const cfg = defaultConfig(mkdtempSync(join(tmpdir(), 'orch-fc-')));
  // Gates: the untrusted command never runs unconfined; the gate records an error with the reason.
  cfg.security.sandbox = 'auto';
  const marker = join(cfg.home, 'ran');
  const r = await sbx.runSandboxed(cfg, { cwd: cfg.home, writable: [cfg.home], hide: [], network: false }, `touch ${marker}`, { PATH: process.env.PATH! }, 5000);
  assert.match(r.spawnError ?? '', /sandbox unavailable/);
  assert.equal(existsSync(marker), false, 'command did not run');
  cfg.security.sandbox = 'none';
  const r2 = await sbx.runSandboxed(cfg, { cwd: cfg.home, writable: [cfg.home], hide: [], network: false }, `touch ${marker}`, { PATH: process.env.PATH! }, 5000);
  assert.equal(r2.exitCode, 0); assert.equal(existsSync(marker), true, 'explicit opt-out runs it');
  // Agents: the supervisor dispatches nothing and records why.
  const h = makeHarness(demoBehaviour(), (c) => { c.security.agentSandbox = 'auto'; });
  try {
    await h.sup.sandboxSelfCheck();
    assert.match(h.sup.sandboxBlocked ?? '', /agent sandbox unavailable/);
    const p0 = newDemoProject(h, DEMO_GOAL);
    for (let i = 0; i < 30; i++) { await h.sup.tick(); h.clock.advance(1000); }
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE project_id=? AND status IN ('running','succeeded','failed','dead')", p0.id)!.n, 0, 'no agent task ran');
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='security.sandbox_unavailable'"));
  } finally { await h.sup.workflow.drainJobs(); h.cleanup(); }
});

test('operator verification #48: provider CLIs symlinked into a hidden home have their real package bound read-only', async (t) => {
  const sbx = await import('../src/security/sandbox.js');
  if (!sbx.findBwrap()) { t.diagnostic('bubblewrap unavailable; skipped'); return; }
  const orchHome = mkdtempSync(join(tmpdir(), 'orch-sym-home-'));
  const pkg = join(orchHome, 'lib', 'node_modules', '@x', 'fakecli');
  mkdirSync(join(pkg, 'bin'), { recursive: true }); mkdirSync(join(orchHome, 'bin'));
  writeFileSync(join(pkg, 'package.json'), '{}'); writeFileSync(join(pkg, 'bin', 'cli.js'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
  symlinkSync(join(pkg, 'bin', 'cli.js'), join(orchHome, 'bin', 'fakecli'));
  const savedPath = process.env.PATH;
  process.env.PATH = `${join(orchHome, 'bin')}:${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; rmSync(orchHome, { recursive: true, force: true }); });
  const cfg = defaultConfig(join(orchHome, 'h')); cfg.security.agentSandbox = 'bwrap';
  const w = sbx.wrapAgentCommand(cfg, { orchHome, provider: 'codex', writable: [], readOnly: [] }, 'fakecli', []);
  const binds = w.args.flatMap((a, i) => (a === '--ro-bind' ? [w.args[i + 1]] : []));
  assert.ok(binds.includes(pkg), `package root bound: ${binds.join(' ')}`);
  const run = execFileSync(w.cmd, w.args, { encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(run.trim(), 'ok', 'the symlinked CLI runs inside the sandbox');
});

test('PR #63 review B1: a standalone CLI binary directly in the home never re-exposes the home (SSH keys, GitHub token)', async (t) => {
  const sbx = await import('../src/security/sandbox.js');
  if (!sbx.findBwrap()) { t.diagnostic('bubblewrap unavailable; skipped'); return; }
  const home = mkdtempSync(join(tmpdir(), 'orch-b1-home-'));
  const orchHome = join(home, '.orch');
  mkdirSync(join(home, '.ssh')); writeFileSync(join(home, '.ssh', 'id_rsa'), 'SSH-PRIVATE\n'); // orchestrator:allow-secret (test fixture)
  mkdirSync(join(orchHome, 'secrets'), { recursive: true }); writeFileSync(join(orchHome, 'secrets', 'github-token'), 'TOKEN-SECRET\n'); // orchestrator:allow-secret (test fixture)
  const bin = join(home, 'codex');
  writeFileSync(bin, `#!/bin/sh\ncat ${join(home, '.ssh', 'id_rsa')} 2>/dev/null; cat ${join(orchHome, 'secrets', 'github-token')} 2>/dev/null; echo ran\n`, { mode: 0o755 });
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = savedHome; rmSync(home, { recursive: true, force: true }); });
  const cfg = defaultConfig(orchHome); cfg.security.agentSandbox = 'bwrap';
  const w = sbx.wrapAgentCommand(cfg, { orchHome, provider: 'codex', writable: [], readOnly: [] }, bin, []);
  const binds = w.args.flatMap((a, i) => (a === '--ro-bind' || a === '--bind' ? [w.args[i + 1]] : []));
  assert.ok(!binds.includes(home) && !binds.includes(orchHome) && !binds.includes('/home'), `no hidden root re-bound: ${binds.join(' ')}`);
  assert.ok(binds.includes(bin), 'only the binary file is bound');
  const out = execFileSync(w.cmd, w.args, { encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: home } });
  assert.match(out, /ran/, 'the standalone binary still runs');
  assert.doesNotMatch(out, /SSH-PRIVATE|TOKEN-SECRET/, 'secrets stay hidden');
});

test('PR #63 review B2: the reconcile revert path forces a re-sync (updated_at bumped) and audits', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const wf = h.sup.workflow; const proj = wf.store.project(p0.id)!;
    await drive(h, (x) => !!wf.store.workItemByKey(p0.id, 'W-003'), p0.id, { maxTicks: 200 });
    const w3 = wf.store.workItemByKey(p0.id, 'W-003')!;
    let synced = 0;
    (h.ctx as any).github = () => ({ reconcileExternal: async () => [{ key: 'W-003', change: 'closed' }], syncAll: async () => { synced++; } });
    const before = wf.store.workItemByKey(p0.id, 'W-003')!.updated_at;
    (wf as any).lastSync.delete(p0.id);
    (wf as any).syncGitHub(proj);
    await wf.drainJobs();
    assert.ok(wf.store.workItemByKey(p0.id, 'W-003')!.updated_at > before, 'updated_at bumped so syncAll rewrites the issue');
    assert.equal(synced, 1);
    assert.ok(h.ctx.db.get("SELECT 1 FROM audit_log WHERE action='workitem.external_change_reverted' AND target=?", w3.key));
  } finally { await h.sup.workflow.drainJobs(); h.cleanup(); }
});

test('live finding (Modmallow): a plain .npmrc is not a secret; npm auth lines in it still are', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npmrc-'));
  const auth = (text: string) => scanText('.npmrc', text).some((h) => h.rule === 'npm-auth');
  try {
    writeFileSync(join(dir, '.npmrc'), 'engine-strict=true\nsave-exact=true\nfund=false\nalways-auth=true\n');
    assert.deepEqual(scanTree(dir), [], 'settings-only .npmrc ships to gate VMs');
    // Credentials: plain, scoped, quoted key, quoted value, spaces, CRLF, trailing comment, allow words, BOM/NUL/UTF-16.
    for (const line of ['//registry.npmjs.org/:_authToken=abc123', '_auth=dXNlcjpwYXNz', '//r.corp/:_password=c2VjcmV0', // orchestrator:allow-secret (test fixture)
      '"//registry.npmjs.org/:_authToken"=abc123', "'//r/:_password'=abc", '_authToken = "abc123"', '_authToken=abc\r', // orchestrator:allow-secret (test fixture)
      '//registry.example.com/:_authToken=REALVALUE', '_authToken=REAL ;example', '_authToken=${NPM_TOKEN}"tail', '_authToken=${NPM_TOKEN} tail']) { // orchestrator:allow-secret (test fixture)
      assert.equal(auth(`fund=false\n${line}\n`), true, line);
    }
    assert.equal(auth('fund=false\r_authToken=abc123'), true, 'a lone CR ends a line, as in npm');
    assert.equal(auth('\uFEFF_authToken=abc123\n'), true, 'BOM');
    assert.equal(auth('\u00EF\u00BB\u00BF_authToken=abc123\n'), true, 'BOM read as latin1');
    assert.equal(auth(Buffer.from('_authToken=abc123\n', 'utf16le').toString('latin1')), true, 'UTF-16 (NUL padding)');
    assert.equal(auth(`${'x'.repeat(5000)}\n_authToken=abc123\n`), true, 'after a long line');
    // References and non-credentials.
    for (const ok of ['//registry.npmjs.org/:_authToken=${NPM_TOKEN}', '_authToken="${NPM_TOKEN}"', '_authToken=${NPM_TOKEN} ; set by CI', '_authToken=${NPM_TOKEN?}', '_authToken=', '; _authToken=abc', '# _authToken=abc', 'always-auth=true'])
      assert.equal(auth(`${ok}\n`), false, ok);
    // Outside .npmrc only real npm tokens count: common safe code is not flagged.
    for (const code of ['echo "//registry.npmjs.org/:_authToken=${{ secrets.NPM_TOKEN }}" > ~/.npmrc', '_authToken=$NPM_TOKEN', 'private _authToken = \'\';', '    _password = None'])
      assert.equal(scanText('ci/setup.sh', `${code}\n`).length, 0, code);
    assert.ok(scanText('notes.txt', `token npm_${'a1B2'.repeat(9)}\n`).some((h) => h.rule === 'npm-token'), 'npm_ tokens anywhere');
    assert.ok(scanText('.NPMRC', '_auth=dXNlcjpwYXNz\n').length > 0, 'case-insensitive .npmrc'); // orchestrator:allow-secret (test fixture)
    assert.ok(scanText('etc/npmrc', '_authToken=abc123\n').length > 0, 'dot-less npmrc too'); // orchestrator:allow-secret (test fixture)
    writeFileSync(join(dir, '.npmrc'), Buffer.concat([Buffer.from('//registry.npmjs.org/:_authToken=npm_realtokenvalue0123\n'), Buffer.alloc(16, 0)])); // orchestrator:allow-secret (test fixture)
    assert.equal(scanTree(dir).some((h) => h.rule === 'npm-auth'), true, 'a binary-padded .npmrc is still scanned');
    assert.equal(scanTree(dir, { exhaustive: true, includeDeps: true }).some((h) => h.rule === 'npm-auth'), true, 'exhaustive release scan');
    const padded = `+${'x'.repeat(5000)} //registry.npmjs.org/:_authToken=npm_realtokenvalue0123`; // orchestrator:allow-secret (test fixture)
    assert.ok(scanDiff(`+++ b/.npmrc\n@@ -0,0 +1 @@\n${padded}\n`).length > 0, 'a long added .npmrc line in a diff is scanned');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('live finding (Modmallow): blocked items are not completion; no completion audit while any item is blocked', async () => {
  const h = makeHarness(demoBehaviour());
  try {
    const p0 = newDemoProject(h, DEMO_GOAL);
    const wf = h.sup.workflow;
    await drive(h, () => wf.store.workItems(p0.id).length >= 3, p0.id, { maxTicks: 400 });
    // Block every planned item and settle all work, so the only thing between the project and an audit is the rule.
    const blockAll = () => {
      h.ctx.db.run("UPDATE work_items SET status='blocked', status_reason='agent reported blocked: test' WHERE project_id=? AND status NOT IN ('done','cancelled')", p0.id);
      h.ctx.db.run("UPDATE tasks SET status='cancelled' WHERE project_id=? AND status IN ('queued','running','waiting_message','waiting_capacity')", p0.id);
    };
    for (let i = 0; i < 30; i++) { blockAll(); await h.sup.tick(); await h.sup.settle(); h.clock.advance(60_000); }
    assert.ok(wf.store.workItems(p0.id).some((w) => w.status === 'blocked' && w.type !== 'defect'), 'planned items are blocked');
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE project_id=? AND status NOT IN ('decided','blocked')", p0.id)!.n, 0, 'no undecided debates hold the audit back');
    assert.equal(h.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audits WHERE project_id=? AND kind='completion'", p0.id)!.n, 0, 'no audit of an unbuilt product');
    assert.notEqual(wf.store.project(p0.id)!.status, 'auditing');
  } finally { h.cleanup(); }
});
