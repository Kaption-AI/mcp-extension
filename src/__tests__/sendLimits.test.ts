// mcp-manage-send-limits.FLAG.2 — get_kaption_settings / update_kaption_settings say up front that the sending settings
// wait for the person's Confirm in Kaption, only while some connected account said features.manage_send_limits true;
// otherwise their descriptions are byte-for-byte the canonical ones. A change updates the tools in place
// (tools/list_changed). Spec: kext/features/mcp/mcp-manage-send-limits.feature.yaml in the kaptionai repo.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../bridge';
import { createMcpServer } from '../mcpServer';
import { readManageFeatures } from '../manageKaption';
import { SEND_LIMITS_SENTENCE, SEND_LIMITS_TOOLS, sendLimitsVisible, toolForSendLimits } from '../sendLimits';
import { TOOLS } from '../tools';
import canonical from './fixtures/mcp-manage-tools.json';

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
/** Today's text: the extension's canonical definitions (kaptionai kext/scripts/mcp-manage-tools.json). */
const today = (name: string) => (canonical as Array<{ name: string; description: string }>).find(t => t.name === name)!.description;

describe('mcp-manage-send-limits.FLAG.2 the settings tools mention the Confirm step only for features.manage_send_limits', () => {
  it('mcp-manage-send-limits.FLAG.2 off leaves the canonical tool untouched; on appends the sentence', () => {
    for (const name of SEND_LIMITS_TOOLS) {
      const tool = TOOLS.find(t => t.name === name)!;
      expect(tool.description).toBe(today(name));
      expect(toolForSendLimits(tool, false)).toBe(tool);
      expect(toolForSendLimits(tool, true).description).toBe(today(name) + SEND_LIMITS_SENTENCE);
    }
    const sendMessage = TOOLS.find(t => t.name === 'send_message')!;
    expect(toolForSendLimits(sendMessage, true)).toBe(sendMessage);
    expect(SEND_LIMITS_SENTENCE).toContain('pending_confirmation');
    expect(SEND_LIMITS_SENTENCE).toContain('Never ask the user to bypass this.');
  });

  it('mcp-manage-send-limits.FLAG.2 only a boolean true counts', () => {
    expect(sendLimitsVisible([])).toBe(false);
    expect(sendLimitsVisible([{}, { manage_send_limits: false }])).toBe(false);
    expect(sendLimitsVisible([{ manage_send_limits: false }, { manage_send_limits: true }])).toBe(true);
    expect(readManageFeatures({ manage_send_limits: 'yes' })).toEqual({});
    expect(readManageFeatures({ manage_send_limits: true })).toEqual({ manage_send_limits: true });
  });

  it('mcp-manage-send-limits.FLAG.2 feature absent: today\'s text, byte for byte', async () => {
    const bridge = new Bridge();
    connect(bridge, 'sess_a', { manage_kaption: true });
    const mcp = await listed(bridge);
    for (const name of SEND_LIMITS_TOOLS) expect((await mcp.tool(name)).description).toBe(today(name));
    await mcp.close();
  });

  it('mcp-manage-send-limits.FLAG.2 false: today\'s text; true on one account: the sentence (tools/list_changed); gone again when it leaves', async () => {
    const bridge = new Bridge();
    connect(bridge, 'sess_a', { manage_kaption: true, manage_send_limits: false });
    const mcp = await listed(bridge);
    for (const name of SEND_LIMITS_TOOLS) expect((await mcp.tool(name)).description).toBe(today(name));

    const before = mcp.changed();
    connect(bridge, 'sess_b', { manage_kaption: true, manage_send_limits: true });
    await flush();
    for (const name of SEND_LIMITS_TOOLS) expect((await mcp.tool(name)).description).toBe(today(name) + SEND_LIMITS_SENTENCE);
    expect((await mcp.tool('send_message')).description).not.toContain('pending_confirmation');
    expect(mcp.changed()).toBeGreaterThan(before);

    bridge.clearConnection('sess_b');
    await flush();
    for (const name of SEND_LIMITS_TOOLS) expect((await mcp.tool(name)).description).toBe(today(name));
    await mcp.close();
  });

  it('mcp-manage-send-limits.FLAG.2 a settings tool listed after the account said true already carries the sentence', async () => {
    const bridge = new Bridge();
    const mcp = await listed(bridge);
    expect(await mcp.tool('update_kaption_settings')).toBeUndefined();
    connect(bridge, 'sess_a', { manage_kaption: true, manage_send_limits: true });
    await flush();
    for (const name of SEND_LIMITS_TOOLS) expect((await mcp.tool(name)).description).toBe(today(name) + SEND_LIMITS_SENTENCE);
    await mcp.close();
  });
});
