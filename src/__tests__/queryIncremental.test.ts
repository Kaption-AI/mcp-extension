// mcp-query-incremental.LIST.1-3 — query lists ids, the next_after wording and the incremental-sync recipe only while
// some connected account said features.query_incremental true (MCP_QUERY_INCREMENTAL on); a change updates query in
// place (tools/list_changed). Spec: kext/features/mcp/mcp-query-incremental.feature.yaml in the kaptionai repo.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../bridge';
import { createMcpServer } from '../mcpServer';
import { readManageFeatures } from '../manageKaption';
import {
  QUERY_AFTER_BEFORE,
  QUERY_AFTER_INCREMENTAL,
  QUERY_INCREMENTAL_BLOCK,
  queryForListing,
  queryIncrementalVisible,
} from '../queryIncremental';
import { TOOLS } from '../tools';

jest.mock('../updateCheck', () => ({ getUpdateInfo: () => null, getCurrentVersion: () => '0.0.0-test', checkForUpdates: () => {} }));

function connect(bridge: Bridge, sessionId: string, features?: unknown): void {
  bridge.setConnection(sessionId, () => {});
  if (features !== undefined) bridge.setFeatures(sessionId, features);
  bridge.setSession(sessionId, { phone: sessionId, pushname: sessionId });
}

async function listed(bridge: Bridge) {
  const server = createMcpServer(bridge);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  let changed = 0;
  await server.connect(serverT);
  await client.connect(clientT);
  client.setNotificationHandler(
    (await import('@modelcontextprotocol/sdk/types.js')).ToolListChangedNotificationSchema,
    async () => { changed++; },
  );
  const tool = async (name: string) => (await client.listTools()).tools.find(t => t.name === name)!;
  return { tool, changed: () => changed, close: () => client.close() };
}

const flush = () => new Promise(r => setTimeout(r, 20));
const props = (tool: any) => Object.keys(tool.inputSchema.properties ?? {});
const query = TOOLS.find(t => t.name === 'query')!;

describe('mcp-query-incremental.LIST.1 query follows the accounts\' features.query_incremental', () => {
  it('mcp-query-incremental.LIST.1 the canonical query carries ids, the cursor wording and the recipe; hidden it is as before', () => {
    const shape = (query.inputSchema as any).shape;
    expect(Object.keys(shape)).toContain('ids');
    expect(shape.after.description).toBe(QUERY_AFTER_INCREMENTAL);
    expect(query.description).toContain(QUERY_INCREMENTAL_BLOCK);
    const hidden = queryForListing(query, false);
    const hiddenShape = (hidden.inputSchema as any).shape;
    expect(Object.keys(hiddenShape)).not.toContain('ids');
    expect(hiddenShape.after.description).toBe(QUERY_AFTER_BEFORE);
    expect(Object.keys(hiddenShape)).toEqual(Object.keys(shape).filter(k => k !== 'ids'));
    expect(hidden.description).not.toContain('next_after');
    expect(hidden.description).toContain('  entity="messages" is a global text search across conversations.\n\nAudio transcriptions:');
    expect(queryForListing(query, true)).toBe(query);
    const send = TOOLS.find(t => t.name === 'send_message')!;
    expect(queryForListing(send, false)).toBe(send);
  });

  it('mcp-query-incremental.LIST.1 only a boolean true counts', () => {
    expect(queryIncrementalVisible([])).toBe(false);
    expect(queryIncrementalVisible([{}, { query_incremental: false }])).toBe(false);
    expect(queryIncrementalVisible([{ query_incremental: false }, { query_incremental: true }])).toBe(true);
    expect(readManageFeatures({ query_incremental: 'yes' })).toEqual({});
    expect(readManageFeatures({ query_incremental: true })).toEqual({ query_incremental: true });
  });

  it('mcp-query-incremental.LIST.3 the canonical schema takes ids (1-100 chat ids) and a next_after cursor in after', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `1555000${i}@c.us`);
    expect(query.inputSchema.safeParse({ entity: 'messages', ids, after: '1765011600|false_1@c.us_ABC' }).success).toBe(true);
    expect(query.inputSchema.safeParse({ entity: 'messages', ids: [...ids, 'x@c.us'] }).success).toBe(false);
    expect(query.inputSchema.safeParse({ entity: 'messages', ids: [] }).success).toBe(false);
  });

  it('mcp-query-incremental.LIST.1-2 hidden with no account or one that said no; listed (tools/list_changed) once one says yes; hidden again when it leaves', async () => {
    const bridge = new Bridge();
    const mcp = await listed(bridge);
    expect(props(await mcp.tool('query'))).not.toContain('ids');
    expect((await mcp.tool('query')).description).not.toContain('next_after');

    connect(bridge, 'sess_a', { local_send: true, query_incremental: false });
    await flush();
    expect(props(await mcp.tool('query'))).not.toContain('ids');

    const before = mcp.changed();
    connect(bridge, 'sess_b', { local_send: true, query_incremental: true });
    await flush();
    const q = await mcp.tool('query');
    expect(props(q)).toEqual(expect.arrayContaining(['query', 'entity', 'after', 'ids']));
    expect(q.description).toContain('next_after');
    expect((q.inputSchema as any).properties.after.description).toBe(QUERY_AFTER_INCREMENTAL);
    expect(mcp.changed()).toBeGreaterThan(before);

    bridge.clearConnection('sess_b');
    await flush();
    expect(props(await mcp.tool('query'))).not.toContain('ids');
    await mcp.close();
  });
});

describe('mcp-query-incremental.LIST.4 an account that said false while its flag is on is listed by the flags worker', () => {
  async function listedWith(bridge: Bridge, onFor: (phone: string) => Promise<boolean>) {
    const server = createMcpServer(bridge, { queryIncrementalFlag: { onFor } });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await server.connect(serverT);
    await client.connect(clientT);
    const tool = async () => (await client.listTools()).tools.find(t => t.name === 'query')!;
    return { tool, close: () => client.close() };
  }

  it('mcp-query-incremental.LIST.4 said false + flag on for its phone: ids listed; flag off: hidden', async () => {
    const asked: string[] = [];
    const bridge = new Bridge();
    const mcp = await listedWith(bridge, async (phone) => { asked.push(phone); return phone === '17374202658'; });
    connect(bridge, 'sess_x', { local_send: true, query_incremental: false });
    bridge.setSession('sess_x', { phone: '17374202658', pushname: 'o' });
    await flush();
    expect(props(await mcp.tool())).toContain('ids');
    expect((await mcp.tool()).description).toContain('next_after');
    expect(asked).toContain('17374202658');
    bridge.clearConnection('sess_x');
    await flush();
    expect(props(await mcp.tool())).not.toContain('ids');
    connect(bridge, 'sess_y', { local_send: true, query_incremental: false });
    bridge.setSession('sess_y', { phone: '15555550100', pushname: 'p' });
    await flush();
    expect(props(await mcp.tool())).not.toContain('ids');
    await mcp.close();
  });

  it('mcp-query-incremental.LIST.4 an account that never sent the key (a client without the code) is never asked', async () => {
    const asked: string[] = [];
    const bridge = new Bridge();
    const mcp = await listedWith(bridge, async (phone) => { asked.push(phone); return true; });
    connect(bridge, 'sess_old', { local_send: true });
    bridge.setSession('sess_old', { phone: '17374202658', pushname: 'o' });
    await flush();
    expect(props(await mcp.tool())).not.toContain('ids');
    expect(asked).toEqual([]);
    await mcp.close();
  });
});

it('mcp-query-incremental.LIST.4 the hub keeps boolean feature keys it does not know (relay clients newer than the hub)', () => {
  const bridge = new Bridge();
  connect(bridge, 'sess_f', { local_send: true, future_key: true, odd: 'x' });
  const features = (bridge as any).connections.get('sess_f').features;
  expect(features.future_key).toBe(true);
  expect(features.odd).toBeUndefined();
});
