// AgentRing notification channel: the hosted MCP server at https://agentring.io/mcp (Streamable HTTP transport),
// authorized with a bearer key from ORCH_HOME/secrets/agentring.env. Zero dependencies: a minimal JSON-RPC client
// over fetch (initialize -> notifications/initialized -> tools/call), echoing Mcp-Session-Id, accepting JSON or SSE.
//
// Calls: AgentRing's `call` tool has no duration limit and blocks until the call ends. The cap is enforced
// client-side by aborting the request at maxSeconds. Aborting may NOT hang up the phone (accepted operator risk), so
// every call whose request was sent is billed at the full cap, whatever happens next.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Notifier } from './escalation.js';

export const AGENTRING_ENDPOINT = 'https://agentring.io/mcp';
const PROTOCOL = '2025-06-18';
const MESSAGE_TIMEOUT_MS = 30_000;

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;
type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

/** Thrown when the failure happened before tools/call was sent (nothing can have reached the phone). */
class NotSent extends Error {}

/** Pick the JSON-RPC response with `id` out of a JSON body or an SSE stream. */
export function parseRpc(body: string, contentType: string, id: number): { result?: unknown; error?: { code: number; message: string } } {
  const candidates: unknown[] = [];
  if (contentType.includes('text/event-stream')) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) try { candidates.push(JSON.parse(data)); } catch { /* not JSON: ignore */ }
    }
  } else candidates.push(JSON.parse(body));
  for (const c of candidates.flat()) if (c && typeof c === 'object' && (c as { id?: unknown }).id === id) return c as never;
  throw new Error('no JSON-RPC response for the request');
}

async function callTool(fetchImpl: Fetch, endpoint: string, key: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  let session: string | undefined;
  let protocol: string | undefined; // negotiated by initialize; sent on every later request (MCP 2025-06-18)
  let sent = false;
  const post = async (msg: Record<string, unknown>): Promise<unknown> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` };
    if (session) headers['mcp-session-id'] = session;
    if (protocol) headers['mcp-protocol-version'] = protocol;
    const r = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(msg), signal });
    session = r.headers.get('mcp-session-id') ?? session;
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (typeof msg.id !== 'number') return undefined; // a notification: 202, no body
    const res = parseRpc(text, r.headers.get('content-type') ?? '', msg.id);
    if (res.error) throw new Error(`MCP error ${res.error.code}`);
    return res.result;
  };
  try {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'agent-workflow', version: '0.1.2' } } }) as { protocolVersion?: unknown } | undefined;
    protocol = typeof init?.protocolVersion === 'string' && /^[0-9-]{1,20}$/.test(init.protocolVersion) ? init.protocolVersion : PROTOCOL;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    sent = true; // from here on the tool may have run, even if we never see its answer
    return (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })) as ToolResult;
  } catch (e) {
    if (!sent) throw new NotSent(e instanceof SyntaxError ? 'unreadable server response' : (e as Error).message);
    throw e;
  }
}

export class AgentRingNotifier implements Notifier {
  readonly name = 'agentring';
  constructor(private home: string, private fetchImpl: Fetch = fetch as unknown as Fetch, private endpoint = AGENTRING_ENDPOINT) {}

  private key(): string | null {
    try {
      const file = join(this.home, 'secrets', 'agentring.env');
      const st = statSync(file);
      if ((st.mode & 0o077) || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return null; // owner-only, like every secret
      const env = readFileSync(file, 'utf8');
      return /^(?:export\s+)?AGENTRING_API_KEY=["']?([A-Za-z0-9_-]+)["']?\s*$/m.exec(env)?.[1] ?? null;
    } catch { return null; }
  }

  async sendMessage(text: string): Promise<{ ok: boolean; error?: string; uncertain?: boolean }> {
    const key = this.key();
    if (!key) return { ok: false, error: 'AgentRing credential missing, invalid, or not mode 600 (secrets/agentring.env)' };
    if (text.length > 4000) return { ok: false, error: 'AgentRing message exceeds 4000 characters' };
    try {
      const r = await callTool(this.fetchImpl, this.endpoint, key, 'send_message', { text }, AbortSignal.timeout(MESSAGE_TIMEOUT_MS));
      return r?.isError ? { ok: false, error: 'AgentRing rejected the message' } : { ok: true };
    } catch (e) {
      if (e instanceof NotSent) return { ok: false, error: `AgentRing unreachable: ${e.message}` };
      return { ok: false, uncertain: true, error: 'AgentRing delivery could not be confirmed' };
    }
  }

  async placeCall(text: string, maxSeconds: number): Promise<{ ok: boolean; seconds?: number; error?: string; uncertain?: boolean }> {
    const key = this.key();
    if (!key) return { ok: false, error: 'AgentRing credential missing, invalid, or not mode 600 (secrets/agentring.env)' };
    // Hard client-side cap, handshake included. A ref'd timer (not AbortSignal.timeout) so a hung call keeps the
    // process alive until the cap fires.
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(new Error('call cap reached')), Math.max(1, maxSeconds) * 1000);
    const signal = cap.signal;
    const args = { reason: text.slice(0, 160), context: `${text}\nAsk them to open the orchestrator dashboard or run "orchestrator status". Keep the call short.`, caller_name: 'Orchestrator' };
    try {
      const r = await callTool(this.fetchImpl, this.endpoint, key, 'call', args, signal);
      if (r?.isError) return { ok: false, uncertain: true, seconds: maxSeconds, error: 'AgentRing reported a call error; billed at the cap' };
      return { ok: true, seconds: maxSeconds }; // AgentRing reports no duration: bill the cap
    } catch (e) {
      if (e instanceof NotSent) return { ok: false, error: `AgentRing unreachable: ${e.message}` };
      const capped = signal.aborted;
      return { ok: false, uncertain: true, seconds: maxSeconds, error: capped ? `call cut off at the ${maxSeconds}s cap (the phone call may continue); billed at the cap` : 'AgentRing call outcome unknown; billed at the cap' };
    } finally { clearTimeout(timer); }
  }
}
