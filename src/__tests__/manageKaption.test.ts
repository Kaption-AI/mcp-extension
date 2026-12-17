// mcp-manage-kaption.LIST.1-2, HELP.3, PROMPTS.2, UI.1-3 — the five "manage Kaption" tools on the local hub: listed
// only while a connected account said its family is on (unknown = hidden), forwarded to the extension, the guides and
// prompts as MCP resources and prompts, and the plans UI resource. fixtures/mcp-manage-tools.json is a copy of the
// extension's kext/scripts/mcp-manage-tools.json (the canonical definitions).
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Bridge } from '../bridge';
import { RelayBridge } from '../relayBridge';
import { createMcpServer } from '../mcpServer';
import { MANAGE_KAPTION_TOOLS, parseAnswer, readManageFeatures, visibleManageTools } from '../manageKaption';
import { PLANS_UI_HTML, PLANS_UI_MIME_TYPE } from '../plansUi';
import { TOOLS, getToolsForMCP } from '../tools';
import canonical from './fixtures/mcp-manage-tools.json';
import channelsCanonical from './fixtures/mcp-channels-communities-tools.json';
import exportChatCanonical from './fixtures/mcp-export-chat-tools.json';
import linksCanonical from './fixtures/mcp-links-tools.json';
import groupAdminCanonical from './fixtures/mcp-group-admin-tools.json';

jest.mock('../updateCheck', () => ({ getUpdateInfo: () => null, getCurrentVersion: () => '0.0.0-test', checkForUpdates: () => {} }));

const flush = () => new Promise(r => setTimeout(r, 20));

const PLANS_ANSWER = {
  currency: 'USD',
  periods: ['yearly', 'quarterly', 'monthly'],
  default_period: 'yearly',
  methods: ['card'],
  labels: { title: 'Plans', per_month: '/ month', periods: { yearly: 'Yearly', quarterly: 'Every 3 months', monthly: 'Monthly' }, pay_note: 'You pay on the checkout page.' },
  plans: [
    { id: 'pro', name: 'Pro', state: 'recommended', badge: 'Recommended', prices: { yearly: { per_month: 'US$ 5.99', total: 'US$ 71.88 a year' } }, trial: null, highlights_label: 'Everything in Free, plus', highlights: ['a'], features: ['b'], button: 'Subscribe', checkout: true, alipay: false, note: null },
  ],
  message: 'Here are the plans.',
};

/** A fake extension behind one hub account: answers kaption_help and kaption_plans like the account core. */
function fakeExtension(bridge: Bridge, sessionId: string, features?: unknown, opts: { fail?: boolean } = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  bridge.setConnection(sessionId, (raw: string) => {
    if (opts.fail) throw new Error('socket closed');
    const req = JSON.parse(raw);
    calls.push({ method: req.method, params: req.params });
    let result: unknown = { ok: true, account: sessionId };
    if (req.method === 'kaption_help') {
      if (req.params.action === 'list') result = { topics: [{ id: 'pricing', title: 'Plans and prices', summary: 'What each plan costs' }, { id: 'connect', title: 'Connect Claude', summary: 'How to add Kaption' }], count: 2 };
      if (req.params.action === 'read') result = req.params.topic === 'pricing' ? { id: 'pricing', title: 'Plans and prices', text: '# Plans\n\nPro is…' } : undefined;
      if (req.params.action === 'prompts') result = { language: 'en', prompts: [{ id: 'summarize-day', group: 'daily', title: 'Summarize my day', text: 'Summarize what happened in my chats today.' }] };
      if (result === undefined) {
        setImmediate(() => bridge.handleResponse(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'unknown topic' } })));
        return;
      }
    }
    if (req.method === 'kaption_plans' || req.method === 'create_kaption_checkout_link') {
      result = req.method === 'create_kaption_checkout_link'
        ? JSON.stringify({ plan: req.params.plan, period: req.params.period, method: 'card', url: 'https://kaptionai.com/pay?x', message: 'Open the link' })
        : PLANS_ANSWER;
    }
    setImmediate(() => bridge.handleResponse(JSON.stringify({ jsonrpc: '2.0', id: req.id, result })));
  });
  if (features !== undefined) bridge.setFeatures(sessionId, features);
  bridge.setSession(sessionId, { phone: sessionId, pushname: sessionId });
  return calls;
}

async function connectClient(bridge: Bridge | RelayBridge) {
  const server = createMcpServer(bridge);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  const changed = { tools: 0, resources: 0, prompts: 0 };
  await server.connect(serverT);
  await client.connect(clientT);
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed.tools++; });
  client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => { changed.resources++; });
  client.setNotificationHandler(PromptListChangedNotificationSchema, async () => { changed.prompts++; });
  const names = async () => (await client.listTools()).tools.map(t => t.name);
  const manage = async () => (await names()).filter(n => MANAGE_KAPTION_TOOLS.includes(n));
  return { client, names, manage, changed };
}

describe('mcp-manage-kaption.LIST.2 definitions', () => {
  it('are the canonical ones, verbatim, after every other tool', async () => {
    // The status tools (scheduled-status.MCP), then the channels and communities tools, then export_chat
    // (chat-export.MCP), then the Kaption Links tools (kaption-links.MCP), then manage_groups (mcp-group-admin.TOOLS),
    // follow the manage block.
    const names = TOOLS.map(t => t.name);
    const tail = channelsCanonical.length + exportChatCanonical.length + linksCanonical.length + groupAdminCanonical.length + 2;
    expect(names.slice(-tail, -tail + 2)).toEqual(['manage_status', 'list_status_posts']);
    expect(names.slice(-canonical.length - tail, -tail)).toEqual(canonical.map(t => t.name));
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_owner', { manage_kaption: true, business_agent: true, plans: true });
    const { client } = await connectClient(bridge);
    const listed = (await client.listTools()).tools;
    for (const want of canonical as any[]) {
      const got = listed.find(t => t.name === want.name)!;
      expect(got.description).toBe(want.description);
      expect(got.annotations).toEqual(want.annotations);
      expect(got._meta).toEqual(want._meta);
      const props = { ...(got.inputSchema.properties as Record<string, any>) };
      // mcp.LOCAL_HUB.4 — the hubs add target_session (routing only, never sent to the extension).
      expect(props.target_session?.type).toBe('string');
      delete props.target_session;
      expect(Object.keys(props)).toEqual(Object.keys(want.inputSchema.properties));
      for (const [key, p] of Object.entries<any>(want.inputSchema.properties)) {
        expect(props[key].description).toBe(p.description);
        expect(props[key].type).toBe(p.type);
        expect(props[key].enum).toEqual(p.enum);
        if (p.items) expect(props[key].items).toMatchObject(p.items);
      }
      expect((got.inputSchema.required ?? []).slice().sort()).toEqual((want.inputSchema.required ?? []).slice().sort());
    }
    await client.close();
  });
});

describe('mcp-manage-kaption.LIST.2 visibility follows the connected accounts\' features', () => {
  it('some account true shows; no account, no features or no key hides', () => {
    expect([...visibleManageTools([])]).toEqual([]);
    expect([...visibleManageTools([{}, undefined, null])]).toEqual([]);
    expect([...visibleManageTools([{ manage_kaption: false }, { manage_kaption: true }])]).toEqual(['get_kaption_settings', 'update_kaption_settings', 'reconnect_kaption_connection', 'kaption_help', 'report_bug']);
    expect([...visibleManageTools([{ business_agent: true }])]).toEqual(['get_business_agent', 'manage_business_agent']);
    expect([...visibleManageTools([{ plans: true }])]).toEqual(['kaption_plans', 'create_kaption_checkout_link']);
    expect(readManageFeatures({ manage_kaption: 'yes', plans: 1, business_agent: true, other: true })).toEqual({ business_agent: true });
    // scheduled-status.MCP — the status tools follow their own key.
    expect([...visibleManageTools([{ scheduled_status: true }])]).toEqual(['manage_status', 'list_status_posts']);
    expect([...visibleManageTools([{ manage_kaption: true, business_agent: true, plans: true }])]).not.toContain('manage_status');
    expect(readManageFeatures({ scheduled_status: true })).toEqual({ scheduled_status: true });
    expect(readManageFeatures({ scheduled_status: 'true' })).toEqual({});
  });

  it('hidden until an account says true; list_changed on every change', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    expect(await mcp.manage()).toEqual([]);

    fakeExtension(bridge, 'sess_old'); // an older extension: no features
    await flush();
    expect(await mcp.manage()).toEqual([]);
    expect(await mcp.names()).toContain('query');

    fakeExtension(bridge, 'sess_junk', { local_send: true, manage_kaption: 'true' });
    await flush();
    expect(await mcp.manage()).toEqual([]);

    const before = mcp.changed.tools;
    fakeExtension(bridge, 'sess_a', { local_send: true, manage_kaption: true });
    await flush();
    expect(await mcp.manage()).toEqual(['get_kaption_settings', 'update_kaption_settings', 'reconnect_kaption_connection', 'kaption_help', 'report_bug']);
    expect(mcp.changed.tools).toBeGreaterThan(before);
    expect(mcp.changed.resources).toBeGreaterThan(0);
    expect(mcp.changed.prompts).toBeGreaterThan(0);

    fakeExtension(bridge, 'sess_b', { business_agent: true, plans: true });
    await flush();
    expect(await mcp.manage()).toEqual(['get_kaption_settings', 'update_kaption_settings', 'reconnect_kaption_connection', 'kaption_help', 'report_bug', 'get_business_agent', 'manage_business_agent', 'kaption_plans', 'create_kaption_checkout_link']);

    // The same account handshaking again with the family off hides it.
    bridge.setFeatures('sess_b', { business_agent: false, plans: true });
    await flush();
    expect(await mcp.manage()).not.toContain('get_business_agent');

    const beforeLeave = mcp.changed.tools;
    bridge.clearConnection('sess_a');
    await flush();
    expect(await mcp.manage()).toEqual(['kaption_plans', 'create_kaption_checkout_link']);
    expect(mcp.changed.tools).toBeGreaterThan(beforeLeave);
    bridge.clearConnection('sess_b');
    await flush();
    expect(await mcp.manage()).toEqual([]);
    await mcp.client.close();
  });

  it('a call to a hidden tool answers the usual unknown-tool error and never reaches the extension', async () => {
    const bridge = new Bridge();
    const calls = fakeExtension(bridge, 'sess_a', { local_send: true });
    const mcp = await connectClient(bridge);
    const hidden: any = await mcp.client.callTool({ name: 'get_kaption_settings', arguments: {} });
    const unknown: any = await mcp.client.callTool({ name: 'no_such_tool', arguments: {} });
    expect(hidden.isError).toBe(true);
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/Tool no_such_tool not found/);
    expect(hidden.content[0].text).toBe(unknown.content[0].text.replace('no_such_tool', 'get_kaption_settings'));
    expect(calls).toEqual([]);
    await mcp.client.close();
  });

  it('a visible tool is forwarded like any other, to an account that said its family is on', async () => {
    const bridge = new Bridge();
    const owner = fakeExtension(bridge, 'sess_owner', { manage_kaption: true });
    const other = fakeExtension(bridge, 'sess_other', { manage_kaption: false }); // most recently active
    const mcp = await connectClient(bridge);
    const res: any = await mcp.client.callTool({ name: 'update_kaption_settings', arguments: { id: 'transcription.automatic', value: false } });
    expect(res.isError).toBeFalsy();
    expect(owner).toEqual([{ method: 'update_kaption_settings', params: { id: 'transcription.automatic', value: false } }]);
    expect(other).toEqual([]);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ ok: true, account: 'sess_owner', _source: { sessionId: 'sess_owner' } });
    await mcp.client.close();
  });

  it('a relay client follows the features the hub reports per account; an older hub reports none', async () => {
    const relay = new RelayBridge();
    const mcp = await connectClient(relay);
    (relay as any)._extensions = [{ sessionId: 's1', connected: true, features: { plans: true } }];
    (relay as any).accountsChanged({ connected: true });
    await flush();
    expect(await mcp.manage()).toEqual(['kaption_plans', 'create_kaption_checkout_link']);
    expect(relay.sessionWithFeature('plans')).toBe('s1');
    (relay as any)._extensions = [{ sessionId: 's1', connected: true }];
    (relay as any).accountsChanged({ connected: true });
    await flush();
    expect(await mcp.manage()).toEqual([]);
    await mcp.client.close();
  });
});

describe('mcp-manage-kaption.UI.2 kaption_plans results', () => {
  it('carry the parsed answer as structuredContent next to the text', async () => {
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_a', { plans: true });
    const mcp = await connectClient(bridge);
    const list: any = await mcp.client.callTool({ name: 'kaption_plans', arguments: {} });
    expect(list.structuredContent).toEqual(PLANS_ANSWER);
    expect(JSON.parse(list.content[0].text)).toMatchObject({ plans: PLANS_ANSWER.plans });
    // A JSON string answer is parsed too.
    const checkout: any = await mcp.client.callTool({ name: 'create_kaption_checkout_link', arguments: { plan: 'pro', period: 'monthly' } });
    expect(checkout.structuredContent).toEqual({ plan: 'pro', period: 'monthly', method: 'card', url: 'https://kaptionai.com/pay?x', message: 'Open the link' });
    // Other tools keep their plain result.
    fakeExtension(bridge, 'sess_b', { manage_kaption: true });
    await flush();
    const help: any = await mcp.client.callTool({ name: 'kaption_help', arguments: { action: 'list' } });
    expect(help.structuredContent).toBeUndefined();
    await mcp.client.close();
  });

  it('parseAnswer reads objects, JSON strings and MCP text results', () => {
    expect(parseAnswer({ a: 1 })).toEqual({ a: 1 });
    expect(parseAnswer('{"a":1}')).toEqual({ a: 1 });
    expect(parseAnswer({ content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(parseAnswer('plain')).toBe('plain');
  });
});

describe('mcp-manage-kaption.HELP.3, PROMPTS.2, UI.1 resources and prompts', () => {
  it('declares resources and prompts', async () => {
    const mcp = await connectClient(new Bridge());
    expect(mcp.client.getServerCapabilities()).toMatchObject({ resources: { listChanged: true }, prompts: { listChanged: true } });
    await mcp.client.close();
  });

  it('lists nothing while kaption_help and kaption_plans are hidden', async () => {
    const bridge = new Bridge();
    const calls = fakeExtension(bridge, 'sess_a', { local_send: true });
    const mcp = await connectClient(bridge);
    expect((await mcp.client.listResources()).resources).toEqual([]);
    expect((await mcp.client.listPrompts()).prompts).toEqual([]);
    expect((await mcp.client.listResourceTemplates()).resourceTemplates).toEqual([]);
    await expect(mcp.client.readResource({ uri: 'kaption://guide/pricing' })).rejects.toThrow(/not found/);
    await expect(mcp.client.getPrompt({ name: 'summarize-day' })).rejects.toThrow(/not found/);
    expect(calls).toEqual([]);
    await mcp.client.close();
  });

  it('lists one resource per guide and reads it through kaption_help', async () => {
    const bridge = new Bridge();
    const calls = fakeExtension(bridge, 'sess_a', { manage_kaption: true });
    const mcp = await connectClient(bridge);
    expect((await mcp.client.listResources()).resources).toEqual([
      { uri: 'kaption://guide/pricing', name: 'pricing', title: 'Plans and prices', description: 'What each plan costs', mimeType: 'text/markdown' },
      { uri: 'kaption://guide/connect', name: 'connect', title: 'Connect Claude', description: 'How to add Kaption', mimeType: 'text/markdown' },
    ]);
    expect((await mcp.client.listResourceTemplates()).resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: 'kaption://guide/{id}', mimeType: 'text/markdown' }),
    ]);
    const read = await mcp.client.readResource({ uri: 'kaption://guide/pricing' });
    expect(read.contents).toEqual([{ uri: 'kaption://guide/pricing', mimeType: 'text/markdown', text: '# Plans\n\nPro is…' }]);
    await expect(mcp.client.readResource({ uri: 'kaption://guide/nope' })).rejects.toThrow(/unknown topic/);
    expect(calls.map(c => c.params)).toEqual([{ action: 'list' }, { action: 'read', topic: 'pricing' }, { action: 'read', topic: 'nope' }]);
    await mcp.client.close();
  });

  it('lists the prompts and answers one as a user message', async () => {
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_a', { manage_kaption: true });
    const mcp = await connectClient(bridge);
    expect((await mcp.client.listPrompts()).prompts).toEqual([{ name: 'summarize-day', title: 'Summarize my day', description: 'Summarize my day' }]);
    const prompt = await mcp.client.getPrompt({ name: 'summarize-day' });
    expect(prompt.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Summarize what happened in my chats today.' } }]);
    await expect(mcp.client.getPrompt({ name: 'nope' })).rejects.toThrow(/Prompt nope not found/);
    await mcp.client.close();
  });

  it('answers empty lists when the extension cannot be reached', async () => {
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_a', { manage_kaption: true }, { fail: true });
    const mcp = await connectClient(bridge);
    expect((await mcp.client.listResources()).resources).toEqual([]);
    expect((await mcp.client.listPrompts()).prompts).toEqual([]);
    await mcp.client.close();
  });

  it('serves the plans UI with the MCP Apps mime type while kaption_plans is listed; the page holds no prices', async () => {
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_a', { plans: true });
    const mcp = await connectClient(bridge);
    expect((await mcp.client.listResources()).resources).toEqual([
      expect.objectContaining({ uri: 'ui://kaption/plans.html', mimeType: 'text/html;profile=mcp-app' }),
    ]);
    const read: any = await mcp.client.readResource({ uri: 'ui://kaption/plans.html' });
    expect(read.contents[0]).toMatchObject({ uri: 'ui://kaption/plans.html', mimeType: PLANS_UI_MIME_TYPE, text: PLANS_UI_HTML });
    expect(PLANS_UI_HTML).not.toMatch(/US\$|R\$|€|\$ ?\d/);
    expect(PLANS_UI_HTML).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import|https?:\/\//);
    expect(PLANS_UI_HTML).not.toContain('action: "checkout"');
    expect(PLANS_UI_HTML).toContain('callTool("create_kaption_checkout_link"');
    expect(PLANS_UI_HTML).toContain('ui/open-link');
    expect(PLANS_UI_HTML).toContain('openai.callTool');
    expect(PLANS_UI_HTML).toContain('prefers-color-scheme: dark');
    await mcp.client.close();
  });
});

describe('mcp-manage-kaption.LIST.1 over the hub\'s WebSocket', () => {
  it('keeps the handshake\'s manage features and reports them to relay clients', async () => {
    jest.resetModules();
    const { createWebSocketServer } = require('../wsServer');
    const { Bridge: HubBridge } = require('../bridge');
    const { SessionManager } = require('../auth');
    const sessions = new SessionManager();
    const session = { id: 'sess_ext', token: 't'.repeat(64) };
    jest.spyOn(sessions, 'validateSession').mockResolvedValue(session as any);
    const bridge = new HubBridge();
    const token = 'r'.repeat(64);
    const wss = await createWebSocketServer(bridge, token, sessions, 0);
    const port = (wss.address() as AddressInfo).port;
    const relay = new WebSocket(`ws://127.0.0.1:${port}`);
    const relayMsgs: any[] = [];
    relay.on('message', d => relayMsgs.push(JSON.parse(String(d))));
    await new Promise(r => relay.on('open', r));
    relay.send(JSON.stringify({ method: 'relay_connect', params: { auth_token: token } }));
    await flush();

    const ext = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'chrome-extension://abc' });
    await new Promise(r => ext.on('open', r));
    ext.send(JSON.stringify({ jsonrpc: '2.0', method: 'handshake', params: {
      auth: { session_token: session.token, session_id: session.id },
      session: { phone: '1', pushname: 'x' },
      features: { local_send: true, manage_kaption: true, business_agent: false, plans: true },
    } }));
    await new Promise(r => setTimeout(r, 150));
    expect(bridge.manageFeatures).toEqual([{ manage_kaption: true, business_agent: false, plans: true }]);
    expect(bridge.localSendAvailable).toBe(true);
    const last = relayMsgs.filter(m => m.method === 'extension_status').pop();
    expect(last.params.extensions[0]).toMatchObject({ localSend: true, features: { manage_kaption: true, business_agent: false, plans: true } });
    ext.close(); relay.close();
    await flush();
    await new Promise(r => wss.close(r));
  });
});

describe('scheduled-status.MCP the status tools on the hub', () => {
  it('hidden for an older extension (no scheduled_status) and when it is false; listed when true', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    fakeExtension(bridge, 'sess_old', { local_send: true, manage_kaption: true });
    fakeExtension(bridge, 'sess_off', { scheduled_status: false });
    await flush();
    expect(await mcp.names()).not.toContain('manage_status');
    expect(await mcp.names()).not.toContain('list_status_posts');
    fakeExtension(bridge, 'sess_owner', { scheduled_status: true });
    await flush();
    const tools = (await mcp.client.listTools()).tools;
    const manage = tools.find(t => t.name === 'manage_status')!;
    const list = tools.find(t => t.name === 'list_status_posts')!;
    expect((manage.inputSchema.properties as any).action.enum).toEqual(['schedule', 'cancel']);
    expect(manage.annotations).toEqual({ title: 'Schedule a WhatsApp status', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(list.annotations).toEqual({ title: 'List status posts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(manage.description).not.toMatch(/post_now/);
    await mcp.client.close();
  });

  it('forwards to the account that said scheduled_status; list goes as manage_status list; post_now is refused', async () => {
    const bridge = new Bridge();
    const owner = fakeExtension(bridge, 'sess_owner', { scheduled_status: true });
    const other = fakeExtension(bridge, 'sess_other', { manage_kaption: true }); // most recently active
    const mcp = await connectClient(bridge);
    const listed: any = await mcp.client.callTool({ name: 'list_status_posts', arguments: { filter: 'all' } });
    expect(listed.isError).toBeFalsy();
    const cancelled: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'cancel', id: 's1' } });
    expect(cancelled.isError).toBeFalsy();
    const now: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'post_now', text: 'Hi' } });
    expect(now.isError).toBe(true);
    expect(owner).toEqual([
      { method: 'manage_status', params: { filter: 'all', action: 'list' } },
      { method: 'manage_status', params: { action: 'cancel', id: 's1' } },
    ]);
    expect(other).toEqual([]);
    await mcp.client.close();
  });

  it('scheduled-status.MCP.9 a photo by upload ref goes to the extension as { ref }; inline still works; other files are refused here', async () => {
    const bridge = new Bridge();
    const owner = fakeExtension(bridge, 'sess_owner', { scheduled_status: true });
    const mcp = await connectClient(bridge);
    const manage = (await mcp.client.listTools()).tools.find(t => t.name === 'manage_status')!;
    expect(manage.description).toMatch(/create_attachment_upload.*PUT the raw file bytes.*attachment: \{ ref: attachmentRef \}/s);
    expect(manage.description!.indexOf('{ ref')).toBeLessThan(manage.description!.indexOf('{ name, mime, dataB64 }'));
    const attachment = (manage.inputSchema.properties as any).attachment;
    expect((attachment.oneOf ?? attachment.anyOf)[0].required).toEqual(['ref']);
    const ref = 'a'.repeat(64);
    const datetime = '2026-12-01T09:00:00Z';
    const byRef: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'schedule', datetime, attachment: { ref }, caption: 'Menu' } });
    expect(byRef.isError).toBeFalsy();
    const inline: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'schedule', datetime, attachment: { name: 'menu.png', mime: 'image/png', dataB64: 'YWJj' } } });
    expect(inline.isError).toBeFalsy();
    for (const bad of [{ name: 'menu.gif', mime: 'image/gif', dataB64: 'YWJj' }, { ref: 'short' }, { ref, name: 'menu.png' }, { path: '/tmp/menu.png' }]) {
      const res: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'schedule', datetime, attachment: bad } });
      expect(res.isError).toBe(true);
    }
    expect(owner).toEqual([
      { method: 'manage_status', params: { action: 'schedule', datetime, attachment: { ref }, caption: 'Menu' } },
      { method: 'manage_status', params: { action: 'schedule', datetime, attachment: { name: 'menu.png', mime: 'image/png', dataB64: 'YWJj' } } },
    ]);
    await mcp.client.close();
  });

  it('a hidden status tool never reaches the extension', async () => {
    const bridge = new Bridge();
    const calls = fakeExtension(bridge, 'sess_a', { manage_kaption: true });
    const mcp = await connectClient(bridge);
    const res: any = await mcp.client.callTool({ name: 'manage_status', arguments: { action: 'cancel', id: 's1' } });
    expect(res.isError).toBe(true);
    expect(calls).toEqual([]);
    await mcp.client.close();
  });
});

// Without the hub's additionalProperties: false (every tool's object schemas carry it) and the SDK's $schema, recursively.
function withoutClosedObjects(v: any): any {
  if (Array.isArray(v)) return v.map(withoutClosedObjects);
  if (!v || typeof v !== 'object') return v;
  const out: any = {};
  for (const [k, x] of Object.entries(v)) {
    if ((k === 'additionalProperties' && x === false) || k === '$schema') continue;
    out[k === 'anyOf' ? 'oneOf' : k] = withoutClosedObjects(x); // the SDK lists a union as anyOf
  }
  return out;
}

const CHANNEL_TOOLS = ['manage_channels', 'manage_communities', 'list_channels', 'get_channel', 'list_scheduled_channel_posts', 'list_communities', 'get_community', 'get_community_digest'];

describe('whatsapp-channels-communities.HUB the channels and communities tools on the hub', () => {
  it('HUB.2 are the pinned definitions, verbatim (name, title, description, input schema, annotations), last', async () => {
    expect(TOOLS.map(t => t.name).filter(n => CHANNEL_TOOLS.includes(n))).toEqual(channelsCanonical.map(t => t.name));
    // getToolsForMCP() is the form kext's generate-webmcp-tools.mjs reads.
    const exported = getToolsForMCP();
    for (const want of channelsCanonical as any[]) {
      const got = exported.find(t => t.name === want.name)!;
      expect({ ...got, inputSchema: withoutClosedObjects(got.inputSchema) }).toEqual(want);
    }
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_owner', { channels_communities: true });
    const mcp = await connectClient(bridge);
    const listed = (await mcp.client.listTools()).tools;
    for (const want of channelsCanonical as any[]) {
      const got = listed.find(t => t.name === want.name)!;
      expect(got.title).toBe(want.title);
      expect(got.description).toBe(want.description);
      expect(got.annotations).toEqual(want.annotations);
      expect(withoutClosedObjects(got.inputSchema)).toEqual(want.inputSchema);
    }
    await mcp.client.close();
  });

  it('HUB.1 the key: only channels_communities true shows them', () => {
    expect([...visibleManageTools([{ channels_communities: true }])]).toEqual(CHANNEL_TOOLS);
    expect([...visibleManageTools([{ manage_kaption: true, business_agent: true, plans: true, scheduled_status: true }])].filter(n => CHANNEL_TOOLS.includes(n))).toEqual([]);
    expect(readManageFeatures({ channels_communities: true, local_send: true })).toEqual({ channels_communities: true });
    expect(readManageFeatures({ channels_communities: 'true' })).toEqual({});
  });

  it('HUB.1 hidden for an older extension (no key) and when it is false; listed when one account says true', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    fakeExtension(bridge, 'sess_old', { local_send: true, manage_kaption: true, scheduled_status: true });
    fakeExtension(bridge, 'sess_off', { channels_communities: false });
    await flush();
    const before = await mcp.names();
    for (const name of CHANNEL_TOOLS) expect(before).not.toContain(name);
    const changes = mcp.changed.tools;
    fakeExtension(bridge, 'sess_owner', { channels_communities: true });
    await flush();
    const after = await mcp.names();
    for (const name of CHANNEL_TOOLS) expect(after).toContain(name);
    expect(mcp.changed.tools).toBeGreaterThan(changes);
    await mcp.client.close();
  });

  it('MCP_ROUTES.3, MCP_ROUTES.4 reads go to the account that said so as manage_* list / get; writes forwarded as is', async () => {
    const bridge = new Bridge();
    const owner = fakeExtension(bridge, 'sess_owner', { channels_communities: true });
    const other = fakeExtension(bridge, 'sess_other', { manage_kaption: true }); // most recently active
    const mcp = await connectClient(bridge);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['list_channels', {}],
      ['get_channel', { id: '120363000000000001@newsletter' }],
      ['list_communities', {}],
      ['get_community', { id: '120363000000000002@g.us' }],
      ['manage_channels', { action: 'schedule', id: '120363000000000001@newsletter', posts: [{ text: 'Mon', datetime: '2026-11-16T09:00:00-03:00' }] }],
      ['manage_channels', { action: 'cross_post', text: 'Closed', targets: ['120363000000000001@newsletter', { id: '120363000000000002@g.us', text: 'Closed Friday' }] }],
      ['list_scheduled_channel_posts', { filter: 'all' }],
      ['get_community_digest', { id: '120363000000000002@g.us', since: '2026-11-08T00:00:00-03:00' }],
      ['manage_communities', { action: 'announce', id: '120363000000000002@g.us', text: 'Meeting at 9' }],
    ];
    for (const [name, args] of calls) {
      const res: any = await mcp.client.callTool({ name, arguments: args });
      expect(res.isError).toBeFalsy();
    }
    expect(owner).toEqual([
      { method: 'manage_channels', params: { action: 'list' } },
      { method: 'manage_channels', params: { id: '120363000000000001@newsletter', action: 'get' } },
      { method: 'manage_communities', params: { action: 'list' } },
      { method: 'manage_communities', params: { id: '120363000000000002@g.us', action: 'get' } },
      { method: 'manage_channels', params: calls[4][1] },
      { method: 'manage_channels', params: calls[5][1] },
      { method: 'manage_channels', params: { filter: 'all', action: 'scheduled' } },
      { method: 'manage_communities', params: { id: '120363000000000002@g.us', since: '2026-11-08T00:00:00-03:00', action: 'digest' } },
      { method: 'manage_communities', params: calls[8][1] },
    ]);
    expect(other).toEqual([]);
    await mcp.client.close();
  });

  it('refuses unknown actions and more than 14 posts / 10 targets / 20 groups before the extension', async () => {
    const bridge = new Bridge();
    const owner = fakeExtension(bridge, 'sess_owner', { channels_communities: true });
    const mcp = await connectClient(bridge);
    const post = { text: 'x', datetime: '2026-11-16T09:00:00-03:00' };
    for (const [name, args] of [
      ['manage_channels', { action: 'delete', id: 'a@newsletter' }],
      ['manage_channels', { action: 'schedule', id: 'a@newsletter', posts: Array(15).fill(post) }],
      ['manage_channels', { action: 'cross_post', text: 'x', targets: Array(11).fill('a@newsletter') }],
      ['manage_communities', { action: 'add_groups', id: 'c@g.us', group_ids: Array(21).fill('g@g.us') }],
      ['get_channel', {}],
      // mcp.TOOLS.19 — the manage tools take no read action any more.
      ['manage_channels', { action: 'scheduled' }],
      ['manage_channels', { action: 'list' }],
      ['manage_communities', { action: 'digest', id: 'c@g.us' }],
      ['get_community_digest', {}],
      ['list_scheduled_channel_posts', { filter: 'later' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res: any = await mcp.client.callTool({ name, arguments: args });
      expect(res.isError).toBe(true);
    }
    expect(owner).toEqual([]);
    await mcp.client.close();
  });

  it('a hidden channel tool never reaches the extension', async () => {
    const bridge = new Bridge();
    const calls = fakeExtension(bridge, 'sess_a', { manage_kaption: true, scheduled_status: true });
    const mcp = await connectClient(bridge);
    const res: any = await mcp.client.callTool({ name: 'list_channels', arguments: {} });
    expect(res.isError).toBe(true);
    expect(calls).toEqual([]);
    await mcp.client.close();
  });
});

describe('chat-export.MCP export_chat on the hub', () => {
  it('chat-export.MCP.2, MCP.4 — is the pinned kaptionai definition, verbatim (read-only), before the Links tools', async () => {
    expect(TOOLS[TOOLS.length - 1 - linksCanonical.length - groupAdminCanonical.length].name).toBe('export_chat');
    const want = (exportChatCanonical as any[])[0];
    const got = getToolsForMCP().find(t => t.name === 'export_chat')!;
    expect({ ...got, inputSchema: withoutClosedObjects(got.inputSchema) }).toEqual(want);
    expect(got.annotations?.readOnlyHint).toBe(true);
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_owner', { export_chat: true });
    const mcp = await connectClient(bridge);
    const listed = (await mcp.client.listTools()).tools.find(t => t.name === 'export_chat')!;
    expect(listed.title).toBe(want.title);
    expect(listed.description).toBe(want.description);
    expect(listed.annotations).toEqual(want.annotations);
    expect(withoutClosedObjects(listed.inputSchema)).toEqual(want.inputSchema);
    await mcp.client.close();
  });

  it('chat-export.MCP.6 — the key: only export_chat true shows it', () => {
    expect([...visibleManageTools([{ export_chat: true }])]).toEqual(['export_chat']);
    expect([...visibleManageTools([{ manage_kaption: true, channels_communities: true }])]).not.toContain('export_chat');
    expect(readManageFeatures({ export_chat: true, local_send: true })).toEqual({ export_chat: true });
    expect(readManageFeatures({ export_chat: 'true' })).toEqual({});
  });

  it('chat-export.MCP.6 — hidden for an older extension; appears with list_changed; called on the account that said so', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    const old = fakeExtension(bridge, 'sess_old', { local_send: true, manage_kaption: true, channels_communities: true });
    await flush();
    expect(await mcp.names()).not.toContain('export_chat');
    const hidden: any = await mcp.client.callTool({ name: 'export_chat', arguments: { chat_id: '15555550101@c.us' } });
    expect(hidden.isError).toBe(true);
    const changes = mcp.changed.tools;
    const owner = fakeExtension(bridge, 'sess_owner', { export_chat: true });
    await flush();
    expect(await mcp.names()).toContain('export_chat');
    expect(mcp.changed.tools).toBeGreaterThan(changes);
    const fresh = fakeExtension(bridge, 'sess_other', { manage_kaption: true }); // most recently active
    const res: any = await mcp.client.callTool({ name: 'export_chat', arguments: { chat_id: '15555550101@c.us', format: 'csv', last_n: 100 } });
    expect(res.isError).toBeFalsy();
    expect(owner).toEqual([{ method: 'export_chat', params: { chat_id: '15555550101@c.us', format: 'csv', last_n: 100 } }]);
    expect(old).toEqual([]);
    expect(fresh).toEqual([]);
    const bad: any = await mcp.client.callTool({ name: 'export_chat', arguments: { chat_id: '1@c.us', media: ['gif'] } });
    expect(bad.isError).toBe(true);
    expect(owner).toHaveLength(1);
    await mcp.client.close();
  });
});

const LINK_TOOLS = ['create_tracked_links', 'list_tracked_links', 'get_link_clicks'];

describe('kaption-links.MCP the Kaption Links tools on the hub', () => {
  it('kaption-links.MCP.10 — are the pinned kaptionai definitions, verbatim (name, title, description, input schema, annotations), before manage_groups', async () => {
    expect(TOOLS.slice(-LINK_TOOLS.length - groupAdminCanonical.length, -groupAdminCanonical.length).map(t => t.name)).toEqual(linksCanonical.map(t => t.name));
    expect(LINK_TOOLS).toEqual(linksCanonical.map(t => t.name));
    // getToolsForMCP() is the form kext's generate-webmcp-tools.mjs reads: exactly the pinned file.
    const exported = getToolsForMCP();
    for (const want of linksCanonical as any[]) {
      expect(exported.find(t => t.name === want.name)).toEqual(want);
    }
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_owner', { kaption_links: true });
    const mcp = await connectClient(bridge);
    const listed = (await mcp.client.listTools()).tools;
    for (const want of linksCanonical as any[]) {
      const got = listed.find(t => t.name === want.name)!;
      expect(got.title).toBe(want.title);
      expect(got.description).toBe(want.description);
      expect(got.annotations).toEqual(want.annotations);
      expect(withoutClosedObjects(got.inputSchema)).toEqual(withoutClosedObjects(want.inputSchema));
    }
    await mcp.client.close();
  });

  it('kaption-links.MCP.1-3 — create writes (not destructive, open world); list and clicks only read', () => {
    const byName = Object.fromEntries(getToolsForMCP().map(t => [t.name, t]));
    expect(byName.create_tracked_links.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(byName.list_tracked_links.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get_link_clicks.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('kaption-links.MCP.10 — the key: only kaption_links true shows them', () => {
    expect([...visibleManageTools([{ kaption_links: true }])]).toEqual(LINK_TOOLS);
    expect([...visibleManageTools([{ kaption_links: false, manage_kaption: true, export_chat: true }])]).not.toEqual(expect.arrayContaining(['create_tracked_links']));
    for (const name of LINK_TOOLS) {
      expect([...visibleManageTools([{ manage_kaption: true, business_agent: true, plans: true, channels_communities: true, export_chat: true }])]).not.toContain(name);
      expect([...visibleManageTools([{ kaption_links: false }])]).not.toContain(name);
    }
    expect(readManageFeatures({ kaption_links: true, local_send: true })).toEqual({ kaption_links: true });
    expect(readManageFeatures({ kaption_links: false })).toEqual({ kaption_links: false });
    expect(readManageFeatures({ kaption_links: 'true' })).toEqual({});
  });

  it('kaption-links.MCP.10 — hidden when false or absent (older extension); appears with list_changed; forwarded unchanged to the account that said so', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    const old = fakeExtension(bridge, 'sess_old', { local_send: true, manage_kaption: true, export_chat: true });
    const off = fakeExtension(bridge, 'sess_off', { kaption_links: false });
    await flush();
    const before = await mcp.names();
    for (const name of LINK_TOOLS) expect(before).not.toContain(name);
    const hidden: any = await mcp.client.callTool({ name: 'list_tracked_links', arguments: {} });
    expect(hidden.isError).toBe(true);
    const changes = mcp.changed.tools;
    const owner = fakeExtension(bridge, 'sess_owner', { kaption_links: true });
    await flush();
    const after = await mcp.names();
    for (const name of LINK_TOOLS) expect(after).toContain(name);
    expect(mcp.changed.tools).toBeGreaterThan(changes);
    const fresh = fakeExtension(bridge, 'sess_other', { manage_kaption: true }); // most recently active
    const createArgs = { links: [{ url: 'https://shop.example.com/sale', title: 'Black Friday sale', post_id: 'weekly-menu-48', chat_id: '120363000000000001@newsletter' }] };
    const listArgs = { q: 'sale', limit: 10, cursor: 'c_1' };
    const clicksArgs = { link: 'https://go.kaptionai.com/Ab12Cd3', granularity: 'hour', from: '2026-11-20', to: '2026-11-21' };
    for (const [name, args] of [['create_tracked_links', createArgs], ['list_tracked_links', listArgs], ['get_link_clicks', clicksArgs], ['get_link_clicks', {}]] as const) {
      const res: any = await mcp.client.callTool({ name, arguments: args as any });
      expect(res.isError).toBeFalsy();
    }
    expect(owner).toEqual([
      { method: 'create_tracked_links', params: createArgs },
      { method: 'list_tracked_links', params: listArgs },
      { method: 'get_link_clicks', params: clicksArgs },
      { method: 'get_link_clicks', params: {} },
    ]);
    expect(old).toEqual([]);
    expect(off).toEqual([]);
    expect(fresh).toEqual([]);
    // The pinned schema is enforced before forwarding: 0 or 21 links, a limit over 100, an unknown granularity.
    for (const [name, args] of [
      ['create_tracked_links', { links: [] }],
      ['create_tracked_links', { links: Array.from({ length: 21 }, (_, i) => ({ url: `https://example.com/${i}` })) }],
      ['list_tracked_links', { limit: 101 }],
      ['get_link_clicks', { granularity: 'week' }],
    ] as const) {
      const bad: any = await mcp.client.callTool({ name, arguments: args as any });
      expect(bad.isError).toBe(true);
    }
    expect(owner).toHaveLength(4);
    await mcp.client.close();
  });
});

describe('mcp-group-admin manage_groups and extended manage_communities on the hub', () => {
  it('mcp-group-admin.TOOLS.1-5 — manage_groups is the pinned definition verbatim (last) and matches listTools()', async () => {
    expect(TOOLS.slice(-groupAdminCanonical.length).map(t => t.name)).toEqual(['manage_groups']);
    const want = (groupAdminCanonical as any[])[0];
    const got = getToolsForMCP().find(t => t.name === 'manage_groups')!;
    expect(got).toEqual(want);
    expect(got.annotations).toEqual({
      title: 'Manage WhatsApp groups',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    const bridge = new Bridge();
    fakeExtension(bridge, 'sess_owner', { group_admin: true });
    const mcp = await connectClient(bridge);
    const listed = (await mcp.client.listTools()).tools.find(t => t.name === 'manage_groups')!;
    expect(listed.title).toBe(want.title);
    expect(listed.description).toBe(want.description);
    expect(listed.annotations).toEqual(want.annotations);
    expect(withoutClosedObjects(listed.inputSchema)).toEqual(withoutClosedObjects(want.inputSchema));
    await mcp.client.close();
  });

  it('mcp-group-admin.FLAG.3 — group_admin shows manage_groups and manage_communities; existing channels_communities behavior is preserved when group_admin is absent/false', () => {
    expect([...visibleManageTools([{ group_admin: true }])]).toEqual(['manage_communities', 'manage_groups']);
    expect([...visibleManageTools([{ group_admin: false }])]).toEqual([]);
    expect([...visibleManageTools([{ channels_communities: true }])]).toEqual(CHANNEL_TOOLS);
    expect([...visibleManageTools([{ channels_communities: true, group_admin: false }])]).toEqual(CHANNEL_TOOLS);
    expect([...visibleManageTools([{ channels_communities: true, group_admin: true }])]).toEqual([...CHANNEL_TOOLS, 'manage_groups']);
    expect([...visibleManageTools([{ manage_kaption: true, business_agent: true, plans: true, scheduled_status: true, export_chat: true, kaption_links: true }])]).not.toContain('manage_groups');
    expect(readManageFeatures({ group_admin: true, local_send: true })).toEqual({ group_admin: true });
    expect(readManageFeatures({ group_admin: false })).toEqual({ group_admin: false });
    expect(readManageFeatures({ group_admin: 'true' })).toEqual({});
  });

  it('mcp-group-admin.FLAG.3 — hidden when absent/false; appears with list_changed when true; routes to the account with group_admin', async () => {
    const bridge = new Bridge();
    const mcp = await connectClient(bridge);
    const old = fakeExtension(bridge, 'sess_old', { local_send: true, manage_kaption: true });
    const off = fakeExtension(bridge, 'sess_off', { group_admin: false });
    await flush();
    expect(await mcp.names()).not.toContain('manage_groups');
    expect(await mcp.names()).not.toContain('manage_communities');
    const hidden: any = await mcp.client.callTool({ name: 'manage_groups', arguments: { action: 'list_join_requests', id: '120363000000000001@g.us' } });
    expect(hidden.isError).toBe(true);

    const changes = mcp.changed.tools;
    const owner = fakeExtension(bridge, 'sess_owner', { group_admin: true });
    await flush();
    const after = await mcp.names();
    expect(after).toContain('manage_groups');
    expect(after).toContain('manage_communities');
    expect(after).not.toContain('manage_channels');
    expect(mcp.changed.tools).toBeGreaterThan(changes);

    // Another account with only channels_communities becomes most recently active; group_admin calls still route to owner.
    const chOwner = fakeExtension(bridge, 'sess_ch', { channels_communities: true });
    await flush();

    const ref = 'a'.repeat(64);
    const groupCalls: Array<Record<string, unknown>> = [
      { action: 'create', name: 'Test group', members: ['15555550101@c.us'] },
      { action: 'add_members', id: '120363000000000001@g.us', members: ['15555550101@c.us'] },
      { action: 'remove_members', id: '120363000000000001@g.us', members: ['15555550101@c.us'], confirmation_token: 'tok_1' },
      { action: 'promote', id: '120363000000000001@g.us', members: ['15555550101@c.us'] },
      { action: 'demote', id: '120363000000000001@g.us', members: ['15555550101@c.us'] },
      { action: 'list_join_requests', id: '120363000000000001@g.us' },
      { action: 'approve_join_requests', id: '120363000000000001@g.us', members: ['15555550101@c.us'] },
      { action: 'reject_join_requests', id: '120363000000000001@g.us', members: ['15555550101@c.us'] },
      { action: 'set_name', id: '120363000000000001@g.us', name: 'Renamed' },
      { action: 'set_description', id: '120363000000000001@g.us', description: '' },
      { action: 'set_photo', id: '120363000000000001@g.us', attachment: { ref } },
      { action: 'set_photo', id: '120363000000000001@g.us', attachment: { name: 'icon.png', mime: 'image/png', size: 3, dataB64: 'YWJj' } },
      { action: 'set_photo', id: '120363000000000001@g.us', remove: true },
      { action: 'set_settings', id: '120363000000000001@g.us', send: 'admins', edit_info: 'admins', approval_mode: true, disappearing: '7d' },
      { action: 'get_invite_link', id: '120363000000000001@g.us' },
      { action: 'reset_invite_link', id: '120363000000000001@g.us', confirmation_token: 'tok_2' },
      { action: 'leave', id: '120363000000000001@g.us', confirmation_token: 'tok_3' },
    ];
    for (const args of groupCalls) {
      const res: any = await mcp.client.callTool({ name: 'manage_groups', arguments: args });
      expect(res.isError).toBeFalsy();
    }
    expect(owner).toHaveLength(groupCalls.length);
    expect(chOwner).toEqual([]);
    expect(old).toEqual([]);
    expect(off).toEqual([]);

    // Community admin actions prefer the group_admin account; announce prefers channels_communities.
    const commAdminRes: any = await mcp.client.callTool({
      name: 'manage_communities',
      arguments: { action: 'deactivate', id: '120363000000000002@g.us', confirmation_token: 'tok_4' },
    });
    expect(commAdminRes.isError).toBeFalsy();
    expect(owner).toHaveLength(groupCalls.length + 1);
    expect(owner[owner.length - 1]).toEqual({
      method: 'manage_communities',
      params: { action: 'deactivate', id: '120363000000000002@g.us', confirmation_token: 'tok_4' },
    });

    const announceRes: any = await mcp.client.callTool({
      name: 'manage_communities',
      arguments: { action: 'announce', id: '120363000000000002@g.us', text: 'Hello' },
    });
    expect(announceRes.isError).toBeFalsy();
    expect(chOwner).toEqual([{ method: 'manage_communities', params: { action: 'announce', id: '120363000000000002@g.us', text: 'Hello' } }]);

    // Schema validation refuses invalid actions, >50 members, invalid settings, invalid MIME/URL attachments, empty/oversized names.
    for (const [name, args] of [
      ['manage_groups', { action: 'delete', id: '120363000000000001@g.us' }],
      ['manage_groups', { action: 'promote', id: '120363000000000001@g.us', members: Array(51).fill('15555550101@c.us') }],
      ['manage_groups', { action: 'set_name', id: '120363000000000001@g.us', name: '' }],
      ['manage_groups', { action: 'set_name', id: '120363000000000001@g.us', name: 'x'.repeat(101) }],
      ['manage_groups', { action: 'set_description', id: '120363000000000001@g.us', description: 'x'.repeat(2049) }],
      ['manage_groups', { action: 'set_settings', id: '120363000000000001@g.us', disappearing: '30d' }],
      ['manage_groups', { action: 'set_settings', id: '120363000000000001@g.us', send: 'nobody' }],
      ['manage_groups', { action: 'set_photo', id: '120363000000000001@g.us', attachment: { url: 'https://example.com/a.jpg' } }],
      ['manage_groups', { action: 'set_photo', id: '120363000000000001@g.us', attachment: { name: 'a.gif', mime: 'image/gif', size: 3, dataB64: 'YWJj' } }],
      ['manage_groups', { action: 'set_photo', id: '120363000000000001@g.us', attachment: { ref, path: '/tmp/a.png' } }],
      ['manage_communities', { action: 'promote', id: '120363000000000002@g.us', members: Array(51).fill('15555550101@c.us') }],
      ['manage_communities', { action: 'set_photo', id: '120363000000000002@g.us', attachment: { url: 'https://example.com/a.jpg' } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const bad: any = await mcp.client.callTool({ name, arguments: args });
      expect(bad.isError).toBe(true);
    }
    expect(owner).toHaveLength(groupCalls.length + 1);
    expect(chOwner).toHaveLength(1);
    await mcp.client.close();
  });

  it('mcp-group-admin.FLAG.3 — handshake features.group_admin flows over WebSocket to bridge and relay clients', async () => {
    jest.resetModules();
    const { createWebSocketServer } = require('../wsServer');
    const { Bridge: HubBridge } = require('../bridge');
    const { SessionManager } = require('../auth');
    const sessions = new SessionManager();
    const session = { id: 'sess_ga', token: 't'.repeat(64) };
    jest.spyOn(sessions, 'validateSession').mockResolvedValue(session as any);
    const bridge = new HubBridge();
    const token = 'r'.repeat(64);
    const wss = await createWebSocketServer(bridge, token, sessions, 0);
    const port = (wss.address() as AddressInfo).port;
    const relay = new WebSocket(`ws://127.0.0.1:${port}`);
    const relayMsgs: any[] = [];
    relay.on('message', d => relayMsgs.push(JSON.parse(String(d))));
    await new Promise(r => relay.on('open', r));
    relay.send(JSON.stringify({ method: 'relay_connect', params: { auth_token: token } }));
    await flush();

    const ext = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'chrome-extension://abc' });
    await new Promise(r => ext.on('open', r));
    ext.send(JSON.stringify({ jsonrpc: '2.0', method: 'handshake', params: {
      auth: { session_token: session.token, session_id: session.id },
      session: { phone: '17373427172', pushname: 'owner-test' },
      features: { local_send: true, group_admin: true },
    } }));
    await new Promise(r => setTimeout(r, 150));
    expect(bridge.manageFeatures).toEqual([{ group_admin: true }]);
    const last = relayMsgs.filter(m => m.method === 'extension_status').pop();
    expect(last.params.extensions[0]).toMatchObject({ features: { group_admin: true } });
    ext.close(); relay.close();
    await flush();
    await new Promise(r => wss.close(r));
  });
});
