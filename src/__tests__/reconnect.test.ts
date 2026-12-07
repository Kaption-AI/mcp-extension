/**
 * unified-mcp.BRIDGE.6 (monorepo features/mcp/unified-mcp.feature.yaml) — an account that reconnects: the replaced
 * socket's late close never clears the new connection, and an answer settles a request only when it comes from the
 * socket that got it. Over real sockets, then at the bridge.
 */
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { Bridge } from '../bridge';
import { createWebSocketServer } from '../wsServer';

jest.mock('../updateCheck', () => ({ getUpdateInfo: () => null, getCurrentVersion: () => '0.5.29-test', checkForUpdates: () => {} }));

const TOKEN = 'd'.repeat(64);
const sessions: any = {
  validateSession: async () => ({ id: 'sess_ext' }),
  createSession: async () => ({ id: 'sess_ext', token: 'tok', expiresAt: Date.now() + 3600_000 }),
};
const settle = () => new Promise((r) => setTimeout(r, 50));

/** A fake extension on the account `sess_ext` that answers every request with `answer`. */
async function extension(url: string, answer: string) {
  const ws = new WebSocket(url, { origin: 'chrome-extension://kaption' });
  await new Promise((r) => ws.once('open', r));
  const seen: any[] = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (!msg.id || !msg.method) return;
    seen.push(msg);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { answer } }));
  });
  ws.send(JSON.stringify({ method: 'handshake', params: { auth: { session_id: 'sess_ext', session_token: 'tok' }, session: { phone: '15555550101', pushname: answer } } }));
  await settle();
  return { ws, seen };
}

describe('unified-mcp.BRIDGE.6 reconnect over real sockets', () => {
  let bridge: Bridge;
  let wss: Awaited<ReturnType<typeof createWebSocketServer>>;
  let url: string;

  beforeEach(async () => {
    bridge = new Bridge();
    wss = await createWebSocketServer(bridge, TOKEN, sessions, 0);
    url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(r));
  });

  it('the old socket closing after the account reconnected keeps the new connection', async () => {
    const first = await extension(url, 'first');
    const second = await extension(url, 'second');
    first.ws.close();
    await settle();
    expect(bridge.connected).toBe(true);
    expect(bridge.session?.pushname).toBe('second');
    const r = await bridge.callTool('query', {});
    expect(r.data).toEqual({ answer: 'second' });
    expect(second.seen).toHaveLength(1);
    expect(first.seen).toHaveLength(0);
    second.ws.close();
  });

  it('the new socket closing still disconnects the account', async () => {
    const first = await extension(url, 'first');
    const second = await extension(url, 'second');
    second.ws.close();
    await settle();
    expect(bridge.connected).toBe(false);
    first.ws.close();
  });
});

describe('unified-mcp.BRIDGE.6 at the bridge', () => {
  it('an answer from another socket does not settle the request', async () => {
    const bridge = new Bridge();
    const sent: any[] = [];
    const old = bridge.setConnection('sess_1', jest.fn());
    bridge.replaceConnection('sess_1');
    const current = bridge.setConnection('sess_1', (d) => sent.push(JSON.parse(d)));
    const call = bridge.callTool('query', {});
    await new Promise((r) => setImmediate(r));
    const id = sent[0].id;
    bridge.handleResponse(JSON.stringify({ jsonrpc: '2.0', id, result: { from: 'old' } }), old);
    bridge.handleResponse(JSON.stringify({ jsonrpc: '2.0', id, result: { from: 'current' } }), current);
    await expect(call).resolves.toMatchObject({ data: { from: 'current' } });
  });

  it("the replaced socket's close rejects only the requests sent on it", async () => {
    const bridge = new Bridge();
    const old = bridge.setConnection('sess_1', jest.fn());
    const onOld = bridge.callTool('query', {});
    bridge.replaceConnection('sess_1');
    bridge.setConnection('sess_1', jest.fn());
    const onCurrent = bridge.callTool('query', {});
    bridge.clearConnection('sess_1', old);
    await expect(onOld).rejects.toThrow('Extension disconnected');
    expect(bridge.connected).toBe(true);
    let settled = false;
    onCurrent.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    bridge.clearConnection('sess_1');
    await expect(onCurrent).rejects.toThrow('Extension disconnected');
  });

  it('a late handshake from the replaced socket does not overwrite the account', () => {
    const bridge = new Bridge();
    const old = bridge.setConnection('sess_1', jest.fn());
    bridge.replaceConnection('sess_1');
    const current = bridge.setConnection('sess_1', jest.fn());
    bridge.setSession('sess_1', { phone: '15555550101', pushname: 'current' } as any, current);
    bridge.setSession('sess_1', { phone: '15555550101', pushname: 'old' } as any, old);
    bridge.setFeatures('sess_1', { local_send: false }, old);
    expect(bridge.session?.pushname).toBe('current');
    expect(bridge.localSendAvailable).toBe(true);
  });
});
