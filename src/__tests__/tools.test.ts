import { z } from 'zod';
import { TOOLS, TOOL_ROUTES, getToolByName, getToolsForMCP, routeToolCall } from '../tools';

describe('tools', () => {
  describe('TOOLS array', () => {
    it('should contain all 50 tools', () => {
      expect(TOOLS).toHaveLength(50);
    });

    it('should have unique tool names', () => {
      const names = TOOLS.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
    });

    const expectedTools = [
      'query',
      'summarize_conversation',
      'manage_labels',
      'manage_notes',
      'download_media',
      'manage_chat',
      'manage_reminders',
      'send_message',
      'manage_scheduled_messages',
      'manage_lists',
      'list_contacts',
      'get_contact',
      'get_contact_groups',
      'list_groups',
      'get_group',
      'export_contacts',
      'get_api_info',
      'get_analytics',
      'call_recordings',
      'list_reminders',
      'get_reminder',
      'list_scheduled_messages',
      'get_scheduled_message',
      'list_chat_lists',
      'get_chat_list',
      'get_contact_note',
    ];

    it.each(expectedTools)('should include tool: %s', (name) => {
      expect(TOOLS.find((t) => t.name === name)).toBeDefined();
    });

    it('should have descriptions for all tools', () => {
      for (const tool of TOOLS) {
        expect(tool.description).toBeTruthy();
        expect(typeof tool.description).toBe('string');
      }
    });

    it('should have zod schemas for all tools', () => {
      for (const tool of TOOLS) {
        expect(tool.inputSchema).toBeDefined();
        expect(tool.inputSchema instanceof z.ZodType).toBe(true);
      }
    });
  });

  describe('getToolByName', () => {
    it('should find existing tool', () => {
      const tool = getToolByName('query');
      expect(tool).toBeDefined();
      expect(tool!.name).toBe('query');
    });

    it('should find all tools by name', () => {
      for (const tool of TOOLS) {
        expect(getToolByName(tool.name)).toBe(tool);
      }
    });

    it('should return undefined for unknown tool', () => {
      expect(getToolByName('nonexistent')).toBeUndefined();
    });

    it('should return undefined for empty string', () => {
      expect(getToolByName('')).toBeUndefined();
    });
  });

  describe('getToolsForMCP', () => {
    it('should return JSON Schema format for all tools', () => {
      const mcpTools = getToolsForMCP();
      expect(mcpTools).toHaveLength(50);

      for (const tool of mcpTools) {
        expect(tool.name).toBeTruthy();
        expect(tool.description).toBeTruthy();
        expect(tool.inputSchema).toBeDefined();
        expect(tool.inputSchema.type).toBe('object');
      }
    });

    it('gives every tool its title in annotations.title (Connectors Directory)', () => {
      for (const tool of getToolsForMCP()) {
        expect(tool.annotations?.title).toBeTruthy();
        expect(tool.annotations?.title).toBe(tool.title);
      }
    });

    it('should have properties object for all tools', () => {
      const mcpTools = getToolsForMCP();
      for (const tool of mcpTools) {
        expect(tool.inputSchema.properties).toBeDefined();
        expect(typeof tool.inputSchema.properties).toBe('object');
      }
    });
  });

  describe('get_analytics schema (advanced-analytics.MCP)', () => {
    const schema = getToolByName('get_analytics')!.inputSchema;
    const description = getToolByName('get_analytics')!.description;
    const sections = ['community_activity', 'channel_posts', 'post_detail', 'community_changes', 'message_reads'];

    it('advanced-analytics.MCP.5 — lists community_activity and the new sections in the enum and the description', () => {
      for (const section of sections) {
        expect(schema.safeParse({ section }).success).toBe(true);
        expect(description).toContain(`  ${section} `);
      }
    });

    it('advanced-analytics.MCP.1 — channel_posts takes sort views|reactions|forwards|date', () => {
      for (const sort of ['views', 'reactions', 'forwards', 'date']) {
        expect(schema.safeParse({ section: 'channel_posts', chat_id: '120363000000000001@newsletter', sort }).success).toBe(true);
      }
      expect(schema.safeParse({ section: 'channel_posts', sort: 'likes' }).success).toBe(false);
    });

    it('advanced-analytics.MCP.2 — post_detail takes chat_id + post_id as strings', () => {
      expect(schema.safeParse({ section: 'post_detail', chat_id: '120363000000000001@newsletter', post_id: '123' }).success).toBe(true);
      expect(schema.safeParse({ section: 'post_detail', post_id: 123 }).success).toBe(false);
    });
  });

  describe('query tool schema', () => {
    let schema: Record<string, any>;

    beforeAll(() => {
      schema = getToolsForMCP().find((t) => t.name === 'query')!.inputSchema;
    });

    it('should not require any fields', () => {
      expect(schema.required).toBeUndefined();
    });

    it('should have query param as string', () => {
      expect(schema.properties.query.type).toBe('string');
    });

    it('should have id param as string', () => {
      expect(schema.properties.id.type).toBe('string');
    });

    it('should have limit param as number with default', () => {
      expect(schema.properties.limit.type).toBe('number');
      expect(schema.properties.limit.default).toBe(25);
    });

    it('should have unread param as boolean', () => {
      expect(schema.properties.unread.type).toBe('boolean');
    });

    it('should have entity enum with all entity types', () => {
      const entityEnum = schema.properties.entity.enum;
      expect(entityEnum).toContain('conversations');
      expect(entityEnum).toContain('contacts');
      expect(entityEnum).toContain('messages');
      expect(entityEnum).toContain('transcriptions');
      expect(entityEnum).toContain('labels');
      expect(entityEnum).toContain('communities');
      expect(entityEnum).toContain('session');
    });

    it('should have label param as string', () => {
      expect(schema.properties.label.type).toBe('string');
    });

    it('should have community param as string', () => {
      expect(schema.properties.community.type).toBe('string');
    });

    it('should have exclude_archived param as boolean (parity with cloud relay)', () => {
      expect(schema.properties.exclude_archived.type).toBe('boolean');
    });

    it('should have exclude_muted param as boolean (parity with cloud relay)', () => {
      expect(schema.properties.exclude_muted.type).toBe('boolean');
    });

    it('should validate valid query params', () => {
      const tool = getToolByName('query')!;
      const result = tool.inputSchema.safeParse({ query: 'hello', limit: 10, unread: true });
      expect(result.success).toBe(true);
    });

    it('should validate empty params', () => {
      const tool = getToolByName('query')!;
      const result = tool.inputSchema.safeParse({});
      expect(result.success).toBe(true);
    });

    it('should reject invalid limit', () => {
      const tool = getToolByName('query')!;
      const result = tool.inputSchema.safeParse({ limit: 9999 });
      expect(result.success).toBe(false);
    });

    it('should reject invalid entity', () => {
      const tool = getToolByName('query')!;
      const result = tool.inputSchema.safeParse({ entity: 'invalid' });
      expect(result.success).toBe(false);
    });
  });

  describe('summarize_conversation tool schema', () => {
    it('should require conversation_id', () => {
      const schema = getToolsForMCP().find((t) => t.name === 'summarize_conversation')!.inputSchema;
      expect(schema.required).toContain('conversation_id');
    });

    it('should validate valid params', () => {
      const tool = getToolByName('summarize_conversation')!;
      const result = tool.inputSchema.safeParse({ conversation_id: '123@c.us' });
      expect(result.success).toBe(true);
    });

    it('should reject missing conversation_id', () => {
      const tool = getToolByName('summarize_conversation')!;
      const result = tool.inputSchema.safeParse({});
      expect(result.success).toBe(false);
    });
  });

  describe('manage_labels tool schema', () => {
    let schema: Record<string, any>;

    beforeAll(() => {
      schema = getToolsForMCP().find((t) => t.name === 'manage_labels')!.inputSchema;
    });

    it('should require action', () => {
      expect(schema.required).toContain('action');
    });

    it('should have action enum with all actions', () => {
      expect(schema.properties.action.enum).toEqual(['add', 'remove', 'create', 'delete']);
    });

    it('should have optional label_name, label_id, conversation_id', () => {
      expect(schema.properties.label_name).toBeDefined();
      expect(schema.properties.label_id).toBeDefined();
      expect(schema.properties.conversation_id).toBeDefined();
      expect(schema.required).not.toContain('label_name');
    });

    it('should validate add action with all params', () => {
      const tool = getToolByName('manage_labels')!;
      const result = tool.inputSchema.safeParse({
        action: 'add',
        label_name: 'Important',
        conversation_id: '123@c.us',
      });
      expect(result.success).toBe(true);
    });

    it('should validate create action', () => {
      const tool = getToolByName('manage_labels')!;
      const result = tool.inputSchema.safeParse({ action: 'create', label_name: 'New' });
      expect(result.success).toBe(true);
    });

    it('should reject invalid action', () => {
      const tool = getToolByName('manage_labels')!;
      const result = tool.inputSchema.safeParse({ action: 'invalid' });
      expect(result.success).toBe(false);
    });

    it('should reject missing action', () => {
      const tool = getToolByName('manage_labels')!;
      const result = tool.inputSchema.safeParse({ label_name: 'Test' });
      expect(result.success).toBe(false);
    });
  });

  describe('manage_notes tool schema', () => {
    let schema: Record<string, any>;

    beforeAll(() => {
      schema = getToolsForMCP().find((t) => t.name === 'manage_notes')!.inputSchema;
    });

    it('should require action and contact_id', () => {
      expect(schema.required).toContain('action');
      expect(schema.required).toContain('contact_id');
    });

    // mcp.TOOLS.19 — write-only; reading a note is get_contact_note
    it('should have action enum with set only', () => {
      expect(schema.properties.action.enum).toEqual(['set']);
    });

    it('should require the note', () => {
      expect(schema.required).toContain('note');
    });

    it('should refuse the get action', () => {
      const tool = getToolByName('manage_notes')!;
      const result = tool.inputSchema.safeParse({ action: 'get', contact_id: '123@c.us' });
      expect(result.success).toBe(false);
    });

    it('should validate set action with note', () => {
      const tool = getToolByName('manage_notes')!;
      const result = tool.inputSchema.safeParse({
        action: 'set',
        contact_id: '123@c.us',
        note: 'Important client',
      });
      expect(result.success).toBe(true);
    });

    it('should reject missing contact_id', () => {
      const tool = getToolByName('manage_notes')!;
      const result = tool.inputSchema.safeParse({ action: 'get' });
      expect(result.success).toBe(false);
    });
  });

  describe('download_media tool schema', () => {
    it('should require message_id and conversation_id', () => {
      const schema = getToolsForMCP().find((t) => t.name === 'download_media')!.inputSchema;
      expect(schema.required).toContain('message_id');
      expect(schema.required).toContain('conversation_id');
    });

    it('should validate valid params', () => {
      const tool = getToolByName('download_media')!;
      const result = tool.inputSchema.safeParse({
        message_id: 'true_123@c.us_3EB0ABC',
        conversation_id: '123@c.us',
      });
      expect(result.success).toBe(true);
    });

    it('should accept optional target_session', () => {
      const tool = getToolByName('download_media')!;
      const result = tool.inputSchema.safeParse({
        message_id: 'true_123@c.us_3EB0ABC',
        conversation_id: '123@c.us',
        target_session: 'sess_abc123',
      });
      expect(result.success).toBe(true);
    });

    it('should reject missing message_id', () => {
      const tool = getToolByName('download_media')!;
      const result = tool.inputSchema.safeParse({ conversation_id: '123@c.us' });
      expect(result.success).toBe(false);
    });

    it('should reject missing conversation_id', () => {
      const tool = getToolByName('download_media')!;
      const result = tool.inputSchema.safeParse({ message_id: 'abc' });
      expect(result.success).toBe(false);
    });
  });

  describe('zodToJsonSchema conversion', () => {
    it('should handle all zod types used in tools', () => {
      const mcpTools = getToolsForMCP();
      for (const tool of mcpTools) {
        const props = tool.inputSchema.properties as Record<string, any>;
        for (const [key, prop] of Object.entries(props)) {
          // Properties use either `type` (simple) or `oneOf` (union); kaption_settings.value takes any JSON value
          const hasType = prop.type !== undefined;
          const hasOneOf = prop.oneOf !== undefined;
          const anyValue = tool.name === 'update_kaption_settings' && key === 'value';
          expect(hasType || hasOneOf || anyValue).toBe(true);
          if (hasType) {
            expect(['string', 'number', 'integer', 'boolean', 'object', 'array'].includes(prop.type)).toBe(true);
          }
        }
      }
    });

    it('should include descriptions on schema properties', () => {
      const mcpTools = getToolsForMCP();
      const query = mcpTools.find((t) => t.name === 'query')!;
      const props = query.inputSchema.properties as Record<string, any>;

      // All query props should have descriptions
      for (const [key, prop] of Object.entries(props)) {
        expect(prop.description || prop.enum).toBeDefined();
      }
    });
  });

  // kext mcp.TOOLS.13 — two modes: bot (Kaption's number, default) and local (the user's own number, from this computer)
  describe('manage_scheduled_messages tool schema', () => {
    const tool = getToolByName('manage_scheduled_messages')!;
    const parse = (input: Record<string, unknown>) => tool.inputSchema.safeParse(input);

    it('takes mode "bot" or "local", optional (the bot stays the default)', () => {
      expect(parse({ action: 'delete', id: 'm' }).success).toBe(true);
      expect(parse({ action: 'delete', id: 'm', mode: 'bot' }).success).toBe(true);
      expect(parse({ action: 'delete', id: 'm', mode: 'local' }).success).toBe(true);
      expect(parse({ action: 'delete', id: 'm', mode: 'cloud' }).success).toBe(false);
      const parsed = parse({ action: 'create', mode: 'local', message: 'Hi', datetime: '2026-10-01T09:00:00Z', conversation_id: '120363000000000000@g.us' });
      expect(parsed.success && parsed.data).toMatchObject({ mode: 'local', conversation_id: '120363000000000000@g.us' });
    });

    it('writes only (mcp.TOOLS.19): create, update, delete, cancel, remove and send_now', () => {
      for (const action of ['create', 'update', 'delete', 'cancel', 'remove', 'send_now']) {
        expect(parse({ action }).success).toBe(true);
      }
      for (const action of ['list', 'get']) expect(parse({ action }).success).toBe(false);
      expect(parse({ action: 'consent' }).success).toBe(false);
    });

    it('has no way to turn the local mode on (no consent parameter survives parsing)', () => {
      const parsed = parse({ action: 'create', mode: 'local', accept: true, consent: true });
      expect(parsed.success && parsed.data).not.toHaveProperty('accept');
      expect(parsed.success && parsed.data).not.toHaveProperty('consent');
    });

    it('says who sends in each mode, that groups need local mode, and that local is text only', () => {
      expect(tool.description).toMatch(/bot \(default\) - sent from Kaption's WhatsApp number/);
      expect(tool.description).toMatch(/sent from the user's own WhatsApp number, as them, while this computer and WhatsApp are open/);
      expect(tool.description).toMatch(/safe limits automatically/);
      expect(tool.description).toMatch(/The only mode that can send to groups/);
      expect(tool.description).toMatch(/one image, document, audio or video attachment/);
      expect(tool.description).toMatch(/an assistant cannot turn it on/);
    });

    it('stays a destructive, open-world write tool', () => {
      expect(tool.annotations).toEqual({ title: 'Manage scheduled messages', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    });

    it('describes mode in the JSON Schema', () => {
      const json = getToolsForMCP().find((t) => t.name === 'manage_scheduled_messages')!;
      const props = json.inputSchema.properties as Record<string, any>;
      expect(props.mode.enum).toEqual(['bot', 'local']);
      expect(props.mode.description).toMatch(/Kaption's WhatsApp number/);
      expect(props.action.enum).toContain('send_now');
      expect((json.inputSchema.required as string[])).toEqual(['action']);
    });
  });

  describe('call_recordings', () => {
    const tool = getToolByName('call_recordings')!;

    it('reads only: list, get and search', () => {
      expect(tool.annotations).toEqual({ title: 'Read call recordings', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool.inputSchema.safeParse({ action: 'list' }).success).toBe(true);
      expect(tool.inputSchema.safeParse({ action: 'delete' }).success).toBe(false);
    });

    it('filters by conversation and dates, caps the limit at 100', () => {
      const ok = tool.inputSchema.safeParse({ action: 'search', search: 'budget', conversation_id: '5491157390064@c.us', date_from: '2026-09-01', limit: 100 });
      expect(ok.success).toBe(true);
      expect(tool.inputSchema.safeParse({ action: 'list', limit: 101 }).success).toBe(false);
    });
  });
});


describe('mcp-local-send schemas', () => {
  const file = { name: 'file.pdf', mime: 'application/pdf', size: 3, dataB64: 'YWJj' };
  const send = TOOLS.find(t => t.name === 'send_message')!;
  const schedule = TOOLS.find(t => t.name === 'manage_scheduled_messages')!;
  it('mcp-local-send.SEND.2 accepts an attachment-only group send and preserves session routing', () => {
    const input = { conversation_id: '120363000000000001@g.us', attachment: file, target_session: 'synthetic' };
    expect(send.inputSchema.parse(input)).toEqual(input);
  });
  it('mcp-local-send.MEDIA.1 rejects oversized uploads and path filenames', () => {
    for (const patch of [{ size: 8388609 }, { name: '../file.pdf' }]) {
      expect(send.inputSchema.safeParse({ conversation_id: '15555550100@c.us', attachment: { ...file, ...patch } }).success).toBe(false);
    }
  });
  it('accepts attachment removal and local scheduling', () => {
    expect(schedule.inputSchema.parse({ action: 'update', mode: 'local', id: 'synthetic', attachment: null })).toMatchObject({ attachment: null, mode: 'local' });
  });
  it('marks sending as a non-idempotent write', () => {
    expect(send.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  });

  // mcp.TOOLS.19 — reads and writes are separate tools; the reads reach the extension as manage_* calls.
  describe('read-only tools', () => {
    it('route to the manage_* method and action every Kaption version answers', () => {
      expect(routeToolCall('list_reminders', { filter: 'all' })).toEqual({ method: 'manage_reminders', params: { filter: 'all', action: 'list' } });
      expect(routeToolCall('get_scheduled_message', { id: 'm', mode: 'local' })).toEqual({ method: 'manage_scheduled_messages', params: { id: 'm', mode: 'local', action: 'get' } });
      expect(routeToolCall('list_chat_lists', {})).toEqual({ method: 'manage_lists', params: { action: 'list' } });
      expect(routeToolCall('get_contact_note', { contact_id: 'a@c.us' })).toEqual({ method: 'manage_notes', params: { contact_id: 'a@c.us', action: 'get' } });
      expect(routeToolCall('query', { entity: 'session' })).toEqual({ method: 'query', params: { entity: 'session' } });
    });

    it('every tool has a title and both safety hints', () => {
      for (const tool of getToolsForMCP()) {
        expect(tool.title).toBeTruthy();
        expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
        expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
      }
    });

    it('every routed tool is read-only', () => {
      for (const name of Object.keys(TOOL_ROUTES)) {
        expect(getToolByName(name)!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
    });
  });
});
