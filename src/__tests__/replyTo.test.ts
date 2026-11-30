// mcp-reply-to.LIST.1-2 — send_message / manage_scheduled_messages list reply_to (and send_message's sentence about
// replying) only while some connected account said features.reply_to true (MCP_REPLY_TO_MESSAGE on); a change updates
// the tools in place (tools/list_changed). Spec: features/mcp/mcp-reply-to.feature.yaml in the kaptionai repo.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../bridge';
import { createMcpServer } from '../mcpServer';
import { readManageFeatures } from '../manageKaption';
import { REPLY_TO_SENTENCE, REPLY_TO_TOOLS, replyToVisible, toolForListing } from '../replyTo';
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

describe('mcp-reply-to.LIST.1 reply_to follows the accounts\' features.reply_to', () => {
  it('mcp-reply-to.LIST.1 the canonical tools carry reply_to; listing without it drops the parameter and the sentence', () => {
    for (const name of REPLY_TO_TOOLS) {
      const tool = TOOLS.find(t => t.name === name)!;
      expect(Object.keys((tool.inputSchema as any).shape)).toContain('reply_to');
      const hidden = toolForListing(tool, false);
      expect(Object.keys((hidden.inputSchema as any).shape)).not.toContain('reply_to');
      expect(hidden.description).not.toContain('reply_to');
      expect(toolForListing(tool, true)).toBe(tool);
    }
    expect(TOOLS.find(t => t.name === 'send_message')!.description.endsWith(REPLY_TO_SENTENCE)).toBe(true);
    const query = TOOLS.find(t => t.name === 'query')!;
    expect(toolForListing(query, false)).toBe(query);
  });

  it('mcp-reply-to.LIST.1 only a boolean true counts', () => {
    expect(replyToVisible([])).toBe(false);
    expect(replyToVisible([{}, { reply_to: false }])).toBe(false);
    expect(replyToVisible([{ reply_to: false }, { reply_to: true }])).toBe(true);
    expect(readManageFeatures({ reply_to: 'yes' })).toEqual({});
    expect(readManageFeatures({ reply_to: true })).toEqual({ reply_to: true });
  });

  it('mcp-reply-to.LIST.1-2 hidden with no account or one that said no; listed (tools/list_changed) once one says yes; hidden again when it leaves', async () => {
    const bridge = new Bridge();
    const mcp = await listed(bridge);
    expect(props(await mcp.tool('send_message'))).not.toContain('reply_to');
    expect((await mcp.tool('send_message')).description).not.toContain('reply_to');
    expect(props(await mcp.tool('manage_scheduled_messages'))).not.toContain('reply_to');

    connect(bridge, 'sess_a', { local_send: true, reply_to: false });
    await flush();
    expect(props(await mcp.tool('send_message'))).not.toContain('reply_to');

    const before = mcp.changed();
    connect(bridge, 'sess_b', { local_send: true, reply_to: true });
    await flush();
    expect(props(await mcp.tool('send_message'))).toEqual(expect.arrayContaining(['conversation_id', 'message', 'attachment', 'reply_to']));
    expect((await mcp.tool('send_message')).description).toContain('reply_to');
    expect(props(await mcp.tool('manage_scheduled_messages'))).toContain('reply_to');
    expect(mcp.changed()).toBeGreaterThan(before);

    bridge.clearConnection('sess_b');
    await flush();
    expect(props(await mcp.tool('send_message'))).not.toContain('reply_to');
    await mcp.close();
  });
});
