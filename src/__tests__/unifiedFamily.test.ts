// unified-mcp.BRIDGE.3, 5 — the unified family (query's network and account) is listed only while a session said
// features.desktop_mcp_native true, a change updates query in place, and a call that uses the family goes to that
// session while every other call routes as before. Spec: features/mcp/unified-mcp.feature.yaml in the kaptionai repo.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../bridge';
import { createMcpServer } from '../mcpServer';
import { UNIFIED_QUERY_LINE, toolForUnified, unifiedVisible, usesUnifiedFamily } from '../unifiedFamily';
import { TOOLS } from '../tools';

jest.mock('../updateCheck', () => ({ getUpdateInfo: () => null, getCurrentVersion: () => '0.0.0-test', checkForUpdates: () => {} }));

/** A session that answers every request with its own id and what it received. */
function connect(bridge: Bridge, sessionId: string, features?: unknown): void {
  bridge.setConnection(sessionId, (data) => {
    const request = JSON.parse(data);
    setImmediate(() => bridge.handleResponse(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { served_by: sessionId, params: request.params } })));
  });
  if (features !== undefined) bridge.setFeatures(sessionId, features);
  bridge.setSession(sessionId, { phone: sessionId, pushname: sessionId });
}

async function client(bridge: Bridge) {
  const server = createMcpServer(bridge);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '1' });
  let changed = 0;
  await server.connect(serverT);
  await c.connect(clientT);
  c.setNotificationHandler(
    (await import('@modelcontextprotocol/sdk/types.js')).ToolListChangedNotificationSchema,
    async () => { changed++; },
  );
  const tools = async () => (await c.listTools()).tools;
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await c.callTool({ name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  return { tools, call, changed: () => changed, close: () => c.close() };
}

const flush = () => new Promise(r => setTimeout(r, 20));
const query = TOOLS.find(t => t.name === 'query')!;

describe('unified-mcp.BRIDGE.3 the family is listed only while a session says desktop_mcp_native', () => {
  it('off, every tool is listed exactly as without the family', async () => {
    const plain = new Bridge();
    connect(plain, 'ext', { manage_kaption: true });
    const other = new Bridge();
    connect(other, 'ext', { manage_kaption: true, desktop_mcp_native: false });
    const a = await client(plain);
    const b = await client(other);
    expect(await b.tools()).toEqual(await a.tools());
    const q = (await a.tools()).find(t => t.name === 'query')!;
    expect(Object.keys(q.inputSchema.properties ?? {})).not.toContain('network');
    expect(q.description).not.toContain(UNIFIED_QUERY_LINE.trim());
    await a.close();
    await b.close();
  });

  it('on, query gains optional network and account and the line; nothing else changes', async () => {
    const off = new Bridge();
    connect(off, 'ext');
    const on = new Bridge();
    connect(on, 'ext');
    connect(on, 'desk', { desktop_mcp_native: true });
    const a = await client(off);
    const b = await client(on);
    const before = await a.tools();
    const after = await b.tools();
    expect(after.map(t => t.name)).toEqual(before.map(t => t.name));
    for (const t of after) {
      const was = before.find(x => x.name === t.name)!;
      if (t.name !== 'query') expect(t).toEqual(was);
    }
    const q = after.find(t => t.name === 'query')!;
    const props: any = q.inputSchema.properties;
    expect(props.network.type).toBe('string');
    expect(props.account.type).toBe('string');
    expect(q.inputSchema.required ?? []).not.toContain('network');
    expect(q.description).toBe(`${before.find(t => t.name === 'query')!.description}${UNIFIED_QUERY_LINE}`);
    await a.close();
    await b.close();
  });

  it('a unified session connecting or leaving updates query in place (tools/list_changed)', async () => {
    const bridge = new Bridge();
    connect(bridge, 'ext');
    const c = await client(bridge);
    connect(bridge, 'desk', { desktop_mcp_native: true });
    await flush();
    expect(c.changed()).toBeGreaterThan(0);
    expect(Object.keys((await c.tools()).find(t => t.name === 'query')!.inputSchema.properties ?? {})).toContain('network');
    bridge.clearConnection('desk');
    await flush();
    expect(Object.keys((await c.tools()).find(t => t.name === 'query')!.inputSchema.properties ?? {})).not.toContain('network');
    await c.close();
  });

  it('helpers: visible only on a true boolean; other tools untouched; family calls are query with network or account', () => {
    expect(unifiedVisible([])).toBe(false);
    expect(unifiedVisible([{}, { desktop_mcp_native: false }])).toBe(false);
    expect(unifiedVisible([{}, { desktop_mcp_native: true }])).toBe(true);
    expect(toolForUnified(query, false)).toBe(query);
    const send = TOOLS.find(t => t.name === 'send_message')!;
    expect(toolForUnified(send, true)).toBe(send);
    expect(usesUnifiedFamily('query', { network: 'telegram' })).toBe(true);
    expect(usesUnifiedFamily('query', { account: 'tg:1' })).toBe(true);
    expect(usesUnifiedFamily('query', { entity: 'messages' })).toBe(false);
    expect(usesUnifiedFamily('list_groups', { network: 'telegram' })).toBe(false);
  });
});

describe('unified-mcp.BRIDGE.5 routing between the extension session and the desktop session', () => {
  it('a family call goes to the unified session even when the extension connected last', async () => {
    const bridge = new Bridge();
    connect(bridge, 'desk', { desktop_mcp_native: true });
    connect(bridge, 'ext');
    const c = await client(bridge);
    const r = await c.call('query', { query: 'invoice', network: 'telegram' });
    expect(r.served_by).toBe('desk');
    expect(r.params.network).toBe('telegram');
    await c.close();
  });

  it('every other call routes as before: target_session, else the most recent session', async () => {
    const bridge = new Bridge();
    connect(bridge, 'desk', { desktop_mcp_native: true });
    connect(bridge, 'ext');
    const c = await client(bridge);
    expect((await c.call('query', { query: 'invoice' })).served_by).toBe('ext');
    expect((await c.call('list_groups', {})).served_by).toBe('ext');
    expect((await c.call('query', { query: 'invoice', target_session: 'desk' })).served_by).toBe('desk');
    expect((await c.call('query', { query: 'invoice', network: 'telegram', target_session: 'ext' })).served_by).toBe('ext');
    await c.close();
  });

  it('a desktop that connected last never takes over: untargeted calls stay with the extension until it leaves', async () => {
    const bridge = new Bridge();
    connect(bridge, 'ext');
    connect(bridge, 'desk', { desktop_mcp_native: true });
    const c = await client(bridge);
    expect((await c.call('query', { query: 'invoice' })).served_by).toBe('ext');
    expect((await c.call('list_groups', {})).served_by).toBe('ext');
    expect((await c.call('query', { query: 'invoice', account: 'acct-1' })).served_by).toBe('desk');
    bridge.clearConnection('ext');
    expect((await c.call('list_groups', {})).served_by).toBe('desk');
    await c.close();
  });

  it('only the desktop: it answers everything it lists', async () => {
    const bridge = new Bridge();
    connect(bridge, 'desk', { desktop_mcp_native: true });
    const c = await client(bridge);
    expect((await c.call('query', { query: 'invoice' })).served_by).toBe('desk');
    expect((await c.call('query', { network: 'whatsapp' })).served_by).toBe('desk');
    await c.close();
  });
});
