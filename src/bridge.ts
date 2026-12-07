import { resolveLocalAttachment } from './attachment';
import { EventEmitter } from 'events';
import { readManageFeatures, type ManageFeatures } from './manageKaption';
import type { McpClientInfo } from './mcpClient';
import { rpcError } from './toolErrors';
import { MediaSaveStore, mediaSaveOffer } from './mediaSave';
import { UNIFIED_FEATURE } from './unifiedFamily';

export interface SessionInfo {
  phone?: string;
  pushname?: string;
  isBusiness?: boolean;
  browser?: string;
}

export interface ToolCallResult {
  data: unknown;
  source?: {
    sessionId: string;
    phone?: string;
    pushname?: string;
  };
}

/** Shared interface for both hub Bridge and relay RelayBridge. */
export interface ToolBridge {
  readonly connected: boolean;
  readonly session: SessionInfo | null;
  /**
   * mcp.LOCAL_HUB.11 — false only when every connected account reported `features.local_send: false`
   * (MCP_LOCAL_SEND off). No account, or one that sent no `features` (older extensions), counts as available.
   */
  readonly localSendAvailable: boolean;
  /**
   * mcp-manage-kaption.LIST.2 — the manage families each connected account said it may use (one entry per account;
   * an account that said nothing is an empty object).
   */
  readonly manageFeatures: ManageFeatures[];
  /** mcp-manage-kaption.LIST.2 — an account that said this family is on (the most recently active first). */
  sessionWithFeature(key: keyof ManageFeatures): string | undefined;
  /** mcp.LOCAL_HUB.11 — called whenever the connected accounts or their features may have changed. */
  onAccountsChanged(listener: () => void): void;
  /**
   * mcp-local-hub-growth.CLIENT.1 — `client` is the AI app that made the call (sanitized); it rides beside the
   * JSON-RPC request, never inside params, and is left out when unknown.
   */
  callTool(method: string, params: Record<string, unknown>, targetSessionId?: string, client?: McpClientInfo): Promise<ToolCallResult>;
  /** mcp-local-hub-growth.CLIENT.2 — the AI app connected to this process over stdio, once it said (initialize). */
  setMcpClient?(client: McpClientInfo | undefined): void;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  connectionId: string;
  /** unified-mcp.BRIDGE.6 — the socket the request went out on; only its answer settles it. */
  socket: ConnectionToken;
  method: string;
  startedAt: number;
  /** mcp.HUB_FILES.7 — tells a relay client its call is still running. */
  onProgress?: () => void;
}

/** mcp.HUB_FILES.7 — a call kept open by a large-file transfer waits this long after its last message, 15 min in all. */
export const PROGRESS_IDLE_MS = 60_000;
export const PROGRESS_MAX_MS = 15 * 60_000;

type SendFn = (data: string) => void;

/**
 * unified-mcp.BRIDGE.6 — one extension socket. An account that reconnects gets a new token, so the old socket's late
 * close and answers are told apart from the new one's.
 */
export type ConnectionToken = symbol;

/**
 * mcp.LOCAL_HUB.10 — a request that names an account the hub doesn't have. It never falls back to
 * another account: the caller asked for one account's data and must not get another's.
 */
export class UnknownSessionError extends Error {
  readonly code = 'UNKNOWN_SESSION';
  constructor(readonly sessionId: string, readonly connected: string[]) {
    super(`Account ${sessionId} is not connected. Connected accounts: ${connected.length ? connected.join(', ') : 'none'}. Query entity="session" for the current list.`);
    this.name = 'UnknownSessionError';
  }
}

export interface ExtensionFeatures extends ManageFeatures {
  /** mcp.LOCAL_HUB.11 — whether this account may send from this computer (MCP_LOCAL_SEND). */
  local_send?: boolean;
}

interface ExtensionConnection {
  sendFn: SendFn;
  token: ConnectionToken;
  session: SessionInfo | null;
  features: ExtensionFeatures | null;
}

/** mcp.LOCAL_HUB.11 — the send tools stay unless every account said no; unknown counts as yes. */
export function localSendAvailableFor(accounts: Array<{ localSend?: boolean }>): boolean {
  return accounts.length === 0 || accounts.some(a => a.localSend !== false);
}

/**
 * Bridge routes MCP tool calls through WebSocket to the Chrome extension.
 * Uses JSON-RPC 2.0 protocol for communication.
 * Supports multiple extension connections keyed by sessionId.
 */
export class Bridge extends EventEmitter implements ToolBridge {
  private pendingRequests = new Map<string, PendingRequest>();
  private requestCounter = 0;
  // mcp.AUTH.3 — hub keys connections by sessionId, not raw phone number
  private connections = new Map<string, ExtensionConnection>();
  private lastActiveId: string | null = null;
  private readonly REQUEST_TIMEOUT_MS = 30_000;
  /** mcp.HUB_FILES — large files the extension hands over (download_media's save route). */
  readonly mediaSave = new MediaSaveStore();
  /** mcp-local-hub-growth.CLIENT.2 — this hub's own stdio client, told to the extension when it pairs. */
  private _mcpClient: McpClientInfo | undefined;

  get mcpClient(): McpClientInfo | undefined {
    return this._mcpClient;
  }

  setMcpClient(client: McpClientInfo | undefined): void {
    this._mcpClient = client;
  }

  /** Returns true if any extension is connected. */
  get connected(): boolean {
    return this.connections.size > 0;
  }

  /** Returns session info from the first connected extension (backward compat). */
  get session(): SessionInfo | null {
    for (const conn of this.connections.values()) {
      if (conn.session) return conn.session;
    }
    return null;
  }

  /** Returns all connected sessions. */
  get sessions(): Map<string, SessionInfo> {
    const result = new Map<string, SessionInfo>();
    for (const [id, conn] of this.connections) {
      if (conn.session) result.set(id, conn.session);
    }
    return result;
  }

  get localSendAvailable(): boolean {
    return localSendAvailableFor([...this.connections.values()].map(c => ({ localSend: c.features?.local_send })));
  }

  /** mcp.LOCAL_HUB.11 — `features.local_send` of one account, if it said. */
  localSendOf(sessionId: string): boolean | undefined {
    return this.connections.get(sessionId)?.features?.local_send;
  }

  get manageFeatures(): ManageFeatures[] {
    return [...this.connections.values()].map(c => readManageFeatures(c.features));
  }

  /** mcp-manage-kaption.LIST.2 — the manage families one account said (empty when it said nothing). */
  manageFeaturesOf(sessionId: string): ManageFeatures {
    return readManageFeatures(this.connections.get(sessionId)?.features);
  }

  sessionWithFeature(key: keyof ManageFeatures): string | undefined {
    if (this.lastActiveId && this.connections.get(this.lastActiveId)?.features?.[key] === true) return this.lastActiveId;
    for (const [id, conn] of this.connections) if (conn.features?.[key] === true) return id;
    return undefined;
  }

  onAccountsChanged(listener: () => void): void {
    for (const event of ['connected', 'disconnected', 'session', 'features']) this.on(event, listener);
  }

  /**
   * mcp.LOCAL_HUB.11, mcp-manage-kaption.LIST.1 — the handshake's `features`: only booleans of local_send,
   * manage_kaption, business_agent and plans are kept.
   */
  setFeatures(sessionId: string, features: unknown, token?: ConnectionToken): void {
    const conn = this.connections.get(sessionId);
    if (!conn || (token !== undefined && conn.token !== token) || !features || typeof features !== 'object') return;
    const localSend = (features as ExtensionFeatures).local_send;
    conn.features = { ...(typeof localSend === 'boolean' ? { local_send: localSend } : {}), ...readManageFeatures(features) };
    this.emit('features', sessionId);
  }

  setSession(sessionId: string, info: SessionInfo, token?: ConnectionToken): void {
    const conn = this.connections.get(sessionId);
    if (conn && (token === undefined || conn.token === token)) {
      conn.session = info;
      this.lastActiveId = sessionId;
      // mcp.LOCAL_HUB.10 — relay clients learn the account once its handshake names it.
      this.emit('session', sessionId);
    }
  }

  /**
   * Set the WebSocket send function for an extension session.
   */
  setConnection(sessionId: string, sendFn: SendFn): ConnectionToken {
    const token: ConnectionToken = Symbol(sessionId);
    this.connections.set(sessionId, { sendFn, token, session: null, features: null });
    this.lastActiveId = sessionId;
    this.emit('connected');
    return token;
  }

  /**
   * Replace an existing connection (close it cleanly before setting a new one).
   */
  replaceConnection(sessionId: string): void {
    if (this.connections.has(sessionId)) {
      this.connections.delete(sessionId);
    }
  }

  /**
   * Clear the connection for a specific extension session.
   */
  clearConnection(sessionId: string, token?: ConnectionToken): void {
    // unified-mcp.BRIDGE.6 — a replaced socket closing late: settle only what went out on it, keep the new connection.
    const current = this.connections.get(sessionId);
    if (token !== undefined && current && current.token !== token) {
      this.rejectPending((pending) => pending.socket === token);
      return;
    }
    this.connections.delete(sessionId);
    // mcp.HUB_FILES.4 — a transfer whose socket is gone: its partial file is deleted.
    this.mediaSave.dropOwner(sessionId);

    if (this.lastActiveId === sessionId) {
      const remaining = [...this.connections.keys()];
      this.lastActiveId = remaining.length > 0 ? remaining[0] : null;
    }

    // Reject pending requests that were sent through this connection
    this.rejectPending((pending) => pending.connectionId === sessionId);

    if (this.connections.size === 0) {
      this.emit('disconnected');
    } else {
      // mcp.LOCAL_HUB.10 — one account left while others stay: relay clients drop it from their list.
      this.emit('session', sessionId);
    }
  }

  private rejectPending(sentOn: (pending: PendingRequest) => boolean): void {
    for (const [id, pending] of this.pendingRequests) {
      if (sentOn(pending)) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Extension disconnected'));
        this.pendingRequests.delete(id);
      }
    }
  }

  /**
   * Send a tool call to the extension and wait for the response.
   * If targetSessionId is provided, route to that specific extension.
   */
  async callTool(
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
    client?: McpClientInfo,
    onProgress?: () => void,
  ): Promise<ToolCallResult> {
    if (targetSessionId && !this.connections.has(targetSessionId)) {
      throw new UnknownSessionError(targetSessionId, [...this.connections.keys()]);
    }
    const [sessionId, conn] = this.getConnection(targetSessionId);
    if (!conn) {
      throw new Error(
        'Extension not connected. Make sure the KaptionAI Chrome extension is running with Claude and ChatGPT access turned on.'
      );
    }

    if (['send_message', 'manage_scheduled_messages'].includes(method) && params.attachment != null) params = await resolveLocalAttachment(method, params, async metadata => (await this.callTool('create_attachment_upload', metadata, sessionId ?? undefined, client)).data);
    const id = `req_${++this.requestCounter}`;

    const data = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timed out after ${this.REQUEST_TIMEOUT_MS}ms: ${method}`));
      }, this.REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(id, { resolve, reject, timeout, connectionId: sessionId, socket: conn.token, method, startedAt: Date.now(), onProgress });

      const request = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
        // mcp-local-hub-growth.CLIENT.1 — top level, beside params; older extensions ignore it.
        ...(client ? { client } : {}),
        // mcp.HUB_FILES.1 — this hub saves large files to disk (older extensions ignore it).
        ...(method === 'download_media' ? { kaption: { media_save: mediaSaveOffer() } } : {}),
      });

      try {
        conn.sendFn(request);
      } catch (err) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(new Error(`Failed to send request: ${(err as Error).message}`));
      }
    });

    return {
      data,
      source: {
        sessionId,
        phone: conn.session?.phone,
        pushname: conn.session?.pushname,
      },
    };
  }

  /**
   * mcp.HUB_FILES.7 — the extension is still working on call `id` (a media_save message or a call_progress): its
   * timeout restarts, up to 15 minutes from when it was sent, and a relay client is told.
   */
  touch(id: unknown, sessionId?: string): void {
    if (typeof id !== 'string') return;
    const pending = this.pendingRequests.get(id);
    if (!pending || (sessionId && pending.connectionId !== sessionId)) return;
    const left = pending.startedAt + PROGRESS_MAX_MS - Date.now();
    if (left <= 0) return;
    clearTimeout(pending.timeout);
    pending.timeout = setTimeout(() => {
      this.pendingRequests.delete(id);
      pending.reject(new Error(`Request timed out while the file was being saved: ${pending.method}`));
    }, Math.min(PROGRESS_IDLE_MS, left));
    pending.onProgress?.();
  }

  /**
   * mcp.HUB_FILES — one media_save message from extension session `sessionId`: the store writes it, the call it
   * belongs to stays open, and the ack goes back on the same socket.
   */
  handleMediaSave(sessionId: string, params: unknown): void {
    const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    const call = p.op === 'begin' ? p.call : this.mediaSave.callOf(p.transfer);
    const ack = this.mediaSave.handle(sessionId, p);
    this.touch(call, sessionId);
    const conn = this.connections.get(sessionId);
    if (p.op !== 'abort') conn?.sendFn(JSON.stringify({ method: 'media_save_ack', params: ack }));
  }

  /**
   * Handle a JSON-RPC response from the extension
   */
  handleResponse(data: string, token?: ConnectionToken): void {
    let parsed: {
      jsonrpc: string;
      id?: string;
      result?: unknown;
      error?: { code: number; message: string };
    };

    try {
      parsed = JSON.parse(data);
    } catch {
      console.error('[Kaption AI MCP] Failed to parse response:', data);
      return;
    }

    if (!parsed.id) {
      // Notification from extension (no id) - ignore for now
      return;
    }

    const pending = this.pendingRequests.get(parsed.id);
    if (!pending) {
      console.warn('[Kaption AI MCP] Received response for unknown request:', parsed.id);
      return;
    }
    // unified-mcp.BRIDGE.6 — an answer counts only from the socket that got the request.
    if (token !== undefined && pending.socket !== token) {
      console.warn('[Kaption AI MCP] Ignored an answer from another connection:', parsed.id);
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingRequests.delete(parsed.id);

    if (parsed.error) {
      // mcp-local-hub-growth.ERRORS.2 — keep the JSON-RPC code (method-not-found reads as an old Kaption).
      pending.reject(rpcError(parsed.error));
    } else {
      pending.resolve(parsed.result);
    }
  }

  private getConnection(targetSessionId?: string): [string, ExtensionConnection] | [string, null] {
    if (targetSessionId) {
      const conn = this.connections.get(targetSessionId);
      return conn ? [targetSessionId, conn] : ['', null];
    }
    // unified-mcp.BRIDGE.5 — a unified (desktop) session serves untargeted calls only while no extension session is
    // connected: it never takes over a tool an extension is connected to serve. Its own family reaches it by feature.
    const unified = (conn: ExtensionConnection) => conn.features?.[UNIFIED_FEATURE] === true;
    for (const pass of [false, true]) {
      // Prefer the most recently active connection
      if (this.lastActiveId) {
        const conn = this.connections.get(this.lastActiveId);
        if (conn && unified(conn) === pass) return [this.lastActiveId, conn];
      }
      // Fall back to any connection
      for (const [id, conn] of this.connections) {
        if (unified(conn) === pass) return [id, conn];
      }
    }
    return ['', null];
  }
}
