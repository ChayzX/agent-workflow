// Allowlist egress proxy for agent VMs, run on the control plane (`orchestrator egress-proxy`). Guests can reach
// nothing but this proxy (an isolated host-only pool network, deploy/devvm/Set-PoolNetwork.ps1, plus an SSH reverse
// tunnel from the controller: deploy/devvm/devvm); the proxy
// in turn reaches only allowlisted host names, and never a private, loopback, link-local or otherwise internal
// address, even when an allowlisted name resolves to one (no LAN, router, control-plane services or Pantry Bot).
//
// - HTTPS: CONNECT host:443 is tunnelled to the address the proxy resolved and checked (no DNS rebinding).
// - HTTP: absolute-URI requests (Debian mirrors) are forwarded; package files (.deb) are cached on disk.
// - Every decision is appended to a JSONL log.
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BlockList, connect, isIP, type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';

export interface EgressPolicy {
  allowHosts: string[]; denyHosts: string[]; allowPorts: number[]; allowClients: string[];
  /** IPs or CIDRs refused after DNS whatever name led there (e.g. the operator's own servers). */
  denyAddresses?: string[];
  /**
   * Open mode (operator decision): any host name or IP literal, any port, internal addresses included. Only denyHosts
   * and denyAddresses still refuse.
   */
  open?: boolean;
}

/** A BlockList of denyAddresses entries ("1.2.3.4", "1.2.3.0/24", "2001:db8::1", "2001:db8::/32"); throws on a bad entry. */
export function addressBlockList(entries: string[]): BlockList {
  const b = new BlockList();
  for (const raw of entries) {
    const parts = raw.trim().split('/');
    if (parts.length > 2) throw new Error(`egress.denyAddresses: not an IP or CIDR: ${raw}`);
    const [ip, bits] = parts;
    const family = isIP(ip ?? '') === 6 ? 'ipv6' : isIP(ip ?? '') === 4 ? 'ipv4' : null;
    if (!family) throw new Error(`egress.denyAddresses: not an IP or CIDR: ${raw}`);
    if (bits === undefined) b.addAddress(ip!, family);
    else {
      const n = Number(bits);
      if (!Number.isInteger(n) || n < 0 || n > (family === 'ipv4' ? 32 : 128)) throw new Error(`egress.denyAddresses: bad prefix: ${raw}`);
      b.addSubnet(ip!, n, family);
    }
  }
  return b;
}

/** Whether an address is in the deny list (IPv4-mapped IPv6 is checked as IPv4 too). */
export function addressDenied(list: BlockList, addr: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) return list.check(mapped[1]!, 'ipv4');
  return list.check(addr, isIP(addr) === 6 ? 'ipv6' : 'ipv4');
}
export interface EgressOptions extends EgressPolicy {
  listen: string; port: number; logFile: string | null; cacheDir: string | null; cacheMaxMb: number;
  /** Tests only: resolver override and permission to reach loopback test servers. */
  resolve?: (host: string) => Promise<string[]>;
  allowLoopbackForTests?: boolean;
}

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeHost(h: string): string {
  return h.trim().toLowerCase().replace(/\.$/, '');
}

function matches(host: string, pattern: string): boolean {
  const p = normalizeHost(pattern);
  return p.startsWith('.') ? host === p.slice(1) || host.endsWith(p) : host === p;
}

/** Name-level decision (before DNS). */
export function hostDecision(policy: EgressPolicy, rawHost: string, port: number): { ok: true } | { ok: false; reason: string } {
  const host = normalizeHost(rawHost);
  // Every mode: a port outside 1-65535 would make net.connect throw inside the CONNECT handler.
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'invalid port' };
  const literal = isIP(host) || isIP(host.replace(/^\[|\]$/g, ''));
  if (policy.open) {
    // Open mode: only the deny lists apply (an IP literal is checked against denyAddresses after "resolution").
    if (!literal && !HOST_RE.test(host)) return { ok: false, reason: 'invalid host name' };
    if (!literal && policy.denyHosts.some((d) => matches(host, d))) return { ok: false, reason: 'host is on the deny list' };
    return { ok: true };
  }
  if (literal) return { ok: false, reason: 'IP literals are not allowed; use an allowlisted host name' };
  if (!HOST_RE.test(host)) return { ok: false, reason: 'invalid host name' };
  if (!policy.allowPorts.includes(port)) return { ok: false, reason: `port ${port} is not allowed` };
  if (policy.denyHosts.some((d) => matches(host, d))) return { ok: false, reason: 'host is on the deny list' };
  // "*" allows any public host name; IP literals, ports, the deny lists and the internal-address check still apply.
  if (!policy.allowHosts.some((a) => a === '*' || matches(host, a))) return { ok: false, reason: 'host is not on the allowlist' };
  return { ok: true };
}

function v4(addr: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(addr);
  return m ? m.slice(1).map(Number) : null;
}

/** True for any address that is not plainly public unicast (RFC 1918, CGNAT, loopback, link-local, ULA, ...). */
export function isInternalAddress(addr: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  const a = v4(mapped ? mapped[1]! : addr);
  if (a) {
    const [x, y] = a as [number, number, number, number];
    return x === 0 || x === 10 || x === 127 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31)
      || (x === 192 && y === 168) || (x === 192 && y === 0) || (x === 198 && (y === 18 || y === 19)) || x >= 224;
  }
  const s = addr.toLowerCase();
  if (s === '::' || s === '::1') return true;
  // ULA, link/site-local (fe80::/10, fec0::/10), multicast, NAT64, documentation, IPv4-mapped, IPv4-compatible (::/96,
  // and the rest of ::/8) and 6to4 (2002::/16 embeds a v4 address).
  return /^(fc|fd|fe[89ab]|fe[cdef]|ff)/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2001:db8') || s.startsWith('::ffff:')
    || /^::[0-9a-f.]/.test(s) || /^0{0,4}:/.test(s) || s.startsWith('2002:');
}

/** Refused even in open mode: loopback and IPv6 transition forms that carry an IPv4 address (deny lists cannot see
 * the embedded v4): every NAT64 placement under 64:ff9b::/32, 6to4, Teredo (2001::/32). A BlockList parses every textual form, so non-canonical literals (0:0:0:0:0:0:0:1) match too. */
const OPEN_REFUSED = (() => {
  const b = new BlockList();
  b.addSubnet('127.0.0.0', 8, 'ipv4'); b.addSubnet('0.0.0.0', 8, 'ipv4'); // also matches their ::ffff: forms
  for (const [net, bits] of [['::', 128], ['::1', 128], ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 32], ['2002::', 16], ['2001::', 32]] as const) b.addSubnet(net, bits, 'ipv6');
  return b;
})();
export function openModeRefused(addr: string): boolean {
  const s = addr.replace(/^\[|\]$/g, '');
  const fam = isIP(s);
  if (!fam) return true; // not an address at all: refuse
  return OPEN_REFUSED.check(s, fam === 6 ? 'ipv6' : 'ipv4');
}

export class EgressProxy {
  private server: Server | null = null;
  readonly stats = { allowed: 0, denied: 0, cacheHits: 0 };
  private denied: BlockList;
  constructor(private opts: EgressOptions) {
    this.denied = addressBlockList(opts.denyAddresses ?? []);
    // Every subnet this host is on counts as internal, including global IPv6 /64s that isInternalAddress cannot know.
    // Open mode allows internal addresses by decision, so the LAN is not added there.
    if (!opts.open) for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) {
      if (i.internal) continue; // loopback: already internal (and test servers run there)
      const [ip, bits] = i.cidr?.split('/') ?? [];
      if (ip && bits) this.denied.addSubnet(ip, Number(bits), i.family === 'IPv6' ? 'ipv6' : 'ipv4');
    }
  }

  private log(entry: Record<string, unknown>): void {
    if (!this.opts.logFile) return;
    try { appendFileSync(this.opts.logFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }); } catch { /* logging must not break traffic */ }
  }

  private clientAllowed(addr: string | undefined): boolean {
    if (!this.opts.allowClients.length) return true;
    const a = (addr ?? '').replace(/^::ffff:/, '');
    return this.opts.allowClients.includes(a);
  }

  /** Resolve and pick a public address; refuse if any resolved address is internal. */
  private async target(host: string): Promise<{ ok: true; addr: string } | { ok: false; reason: string }> {
    let addrs: string[];
    const bare = host.replace(/^\[|\]$/g, '');
    try { addrs = isIP(bare) ? [bare] : this.opts.resolve ? await this.opts.resolve(host) : (await lookup(host, { all: true, verbatim: true })).map((x) => x.address); }
    catch { return { ok: false, reason: 'name does not resolve' }; }
    if (!addrs.length) return { ok: false, reason: 'name does not resolve' };
    // Open mode still refuses loopback (local relays could reach a denied host) and v6 forms that embed a v4 address
    // (NAT64, 6to4, IPv4-compatible, SIIT), whose v4 the deny list cannot see.
    const internal = this.opts.open ? addrs.filter((a) => openModeRefused(a)) : addrs.filter((a) => isInternalAddress(a) && !(this.opts.allowLoopbackForTests && (a === '127.0.0.1' || a === '::1')));
    if (internal.length) return { ok: false, reason: `resolves to an internal address (${internal[0]})` };
    // Any denied address refuses the name: a resolver could otherwise rotate to it on a retry.
    const blocked = addrs.find((a) => addressDenied(this.denied, a));
    if (blocked) return { ok: false, reason: `resolves to a denied address (${blocked})` };
    return { ok: true, addr: addrs[0]! };
  }

  private async decide(client: string | undefined, host: string, port: number): Promise<{ ok: true; addr: string } | { ok: false; reason: string }> {
    if (!this.clientAllowed(client)) return { ok: false, reason: `client ${client} is not allowed to use this proxy` };
    const d = hostDecision(this.opts, host, port);
    if (!d.ok) return d;
    return this.target(normalizeHost(host));
  }

  private deny(kind: string, client: string | undefined, host: string, port: number, reason: string): void {
    this.stats.denied++;
    this.log({ decision: 'deny', kind, client, host, port, reason });
  }

  start(): Promise<{ port: number }> {
    // A handler error ends that one connection, never the proxy process.
    const server = createServer((req, res) => {
      this.onRequest(req, res).catch((e: Error) => { this.log({ decision: 'error', kind: 'http', error: e.message }); try { if (!res.headersSent) res.writeHead(502); res.end(); } catch { /* gone */ } });
    });
    server.on('connect', (req: IncomingMessage, sock: Socket, head: Buffer) => {
      this.onConnect(req, sock, head).catch((e: Error) => { this.log({ decision: 'error', kind: 'connect', error: e.message }); sock.destroy(); });
    });
    server.on('clientError', (_e, sock) => sock.destroy());
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, this.opts.listen, () => resolve({ port: (server.address() as { port: number }).port }));
    });
  }

  stop(): Promise<void> {
    return new Promise((r) => { if (!this.server) return r(); this.server.close(() => r()); this.server.closeAllConnections?.(); });
  }

  private async onConnect(req: IncomingMessage, sock: Socket, head: Buffer): Promise<void> {
    const client = req.socket.remoteAddress;
    const m = /^([^:\s]+):(\d{1,5})$/.exec(req.url ?? '');
    sock.on('error', () => sock.destroy());
    if (!m) { this.deny('connect', client, req.url ?? '', 0, 'malformed CONNECT target'); sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const host = m[1]!; const port = Number(m[2]);
    const d = await this.decide(client, host, port);
    if (!d.ok) { this.deny('connect', client, host, port, d.reason); sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\negress refused: ${d.reason}\n`); return; }
    const upstream = connect(port, d.addr);
    upstream.on('error', () => { sock.destroy(); });
    upstream.on('connect', () => {
      this.stats.allowed++;
      this.log({ decision: 'allow', kind: 'connect', client, host, port, addr: d.addr });
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(sock); sock.pipe(upstream);
    });
    sock.on('close', () => upstream.destroy());
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const client = req.socket.remoteAddress;
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { res.writeHead(400).end('absolute URL required\n'); return; }
    // A GET/HEAD with a body could smuggle a second request to the upstream (e.g. another Host on a shared CDN).
    const bodied = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
    if (bodied) { this.deny('http', client, '', 0, 'request body on GET/HEAD refused'); res.writeHead(400).end('request body not allowed\n'); return; }
    if (url.protocol !== 'http:' || (req.method !== 'GET' && req.method !== 'HEAD')) { this.deny('http', client, url.hostname, 0, 'only GET/HEAD over plain HTTP are proxied; use CONNECT for HTTPS'); res.writeHead(403).end('egress refused\n'); return; }
    const port = Number(url.port || 80);
    const d = await this.decide(client, url.hostname, port);
    if (!d.ok) { this.deny('http', client, url.hostname, port, d.reason); res.writeHead(403, { 'Content-Type': 'text/plain' }).end(`egress refused: ${d.reason}\n`); return; }
    // Only hosts allowlisted by name (never via "*") may fill the control plane's disk cache.
    const cacheable = req.method === 'GET' && !!this.opts.cacheDir && /\.(deb|udeb)$/.test(url.pathname)
      && this.opts.allowHosts.some((a) => a !== '*' && matches(normalizeHost(url.hostname), a));
    const key = cacheable ? join(this.opts.cacheDir!, createHash('sha256').update(url.href).digest('hex')) : null;
    if (key && existsSync(key)) {
      this.stats.cacheHits++; this.stats.allowed++;
      this.log({ decision: 'allow', kind: 'http-cache', client, host: url.hostname, path: url.pathname });
      res.writeHead(200, { 'Content-Type': 'application/vnd.debian.binary-package', 'Content-Length': statSync(key).size });
      createReadStream(key).pipe(res);
      return;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !/^(proxy-|connection$|keep-alive$|te$|trailer$|upgrade$|transfer-encoding$)/i.test(k)) headers[k] = v;
    headers.host = url.host;
    headers.connection = 'close'; // one request per upstream connection
    const up = httpRequest({ host: d.addr, port, method: req.method, path: url.pathname + url.search, headers, agent: false }, (ur) => {
      this.stats.allowed++;
      this.log({ decision: 'allow', kind: 'http', client, host: url.hostname, path: url.pathname, status: ur.statusCode });
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      if (key && ur.statusCode === 200) {
        mkdirSync(this.opts.cacheDir!, { recursive: true, mode: 0o700 });
        const tmp = `${key}.${randomBytes(4).toString('hex')}.part`;
        const file = createWriteStream(tmp, { mode: 0o600 });
        // A download larger than the whole cache is never kept (and cannot fill the disk while it streams).
        let bytes = 0;
        const cap = this.opts.cacheMaxMb * 1024 * 1024;
        ur.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > cap && !file.destroyed) { ur.unpipe(file); file.destroy(); try { unlinkSync(tmp); } catch { /* gone */ } }
        });
        ur.pipe(file);
        ur.on('end', () => { if (!file.destroyed) file.end(() => { try { renameSync(tmp, key); this.evict(); } catch { /* ignore */ } }); });
        ur.on('error', () => { file.destroy(); try { unlinkSync(tmp); } catch { /* gone */ } });
      }
      ur.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end('upstream error\n'); else res.destroy(); });
    up.end(); // never forward a request body
  }

  /** Keep the cache under cacheMaxMb by removing the least recently written files. */
  private evict(): void {
    const dir = this.opts.cacheDir!;
    const files = readdirSync(dir).filter((f) => /^[0-9a-f]{64}$/.test(f)).map((f) => ({ f, s: statSync(join(dir, f)) })).sort((a, b) => a.s.mtimeMs - b.s.mtimeMs);
    let total = files.reduce((n, x) => n + x.s.size, 0);
    for (const x of files) {
      if (total <= this.opts.cacheMaxMb * 1024 * 1024) break;
      try { unlinkSync(join(dir, x.f)); total -= x.s.size; } catch { /* raced */ }
    }
  }
}
