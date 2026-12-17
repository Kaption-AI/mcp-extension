import { LOCAL_ATTACHMENT_METHODS, resolveLocalAttachment } from './attachment';
import WebSocket from 'ws';
import { Bridge, PROGRESS_IDLE_MS, PROGRESS_MAX_MS, UnknownSessionError } from './bridge';
import type { ToolBridge, ToolCallResult, SessionInfo } from './bridge';
import { createWebSocketServer } from './wsServer';
import { loadOrCreateToken, SessionManager } from './auth';
import { readManageFeatures, type ManageFeatures } from './manageKaption';
import type { McpClientInfo } from './mcpClient';
import { rpcError } from './toolErrors';

interface PendingRequest {
  resolve: (result: ToolCallResult) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  method?: string;
  startedAt?: number;
}

export interface ExtensionInfo {
  sessionId: string;
  phone?: string;
  pushname?: string;
  isBusiness?: boolean;
  browser?: string;
  connected: boolean;
  localSend?: boolean;
  /** mcp-manage-kaption.LIST.2 — as the hub reported it; absent from older hubs (the tools stay hidden). */
  features?: ManageFeatures;
}

/**
 * Relay bridge — connects as a WS client to an existing Kaption AI MCP hub.
 * Provides the same ToolBridge interface so the MCP server works identically.
 *
 * If the hub dies, automatically promotes to hub mode (starts own WS server).
 */
export class RelayBridge implements ToolBridge {
  private ws: WebSocket | null = null;
  private pendingRequests = new Map<string, PendingRequest>();
  private requestCounter = 0;
  private _connected = false;
  private readonly REQUEST_TIMEOUT_MS = 30_000;
  private url = '';
  private _session: SessionInfo | null = null;
  private _extensions: ExtensionInfo[] = [];
  private authToken: string | null = null;
  /** mcp.LOCAL_HUB.11 — as the hub broadcast it; true when it didn't say (older hubs). */
  private _localSendAvailable = true;
  private accountListeners: Array<() => void> = [];
  /** mcp-local-hub-growth.CLIENT.2 — kept so a relay promoted to hub tells the extension its own AI app. */
  private mcpClient: McpClientInfo | undefined;

  /** When promoted to hub, this holds the real bridge. */
  private hubBridge: Bridge | null = null;

  get connected(): boolean {
    if (this.hubBridge) return this.hubBridge.connected;
    return this._connected;
  }

  get session(): SessionInfo | null {
    if (this.hubBridge) return this.hubBridge.session;
    return this._session;
  }

  get extensions(): ExtensionInfo[] {
    return this._extensions;
  }

  get localSendAvailable(): boolean {
    if (this.hubBridge) return this.hubBridge.localSendAvailable;
    return this._localSendAvailable;
  }

  get manageFeatures(): ManageFeatures[] {
    if (this.hubBridge) return this.hubBridge.manageFeatures;
    return this._extensions.map(e => readManageFeatures(e.features));
  }

  phonesSaidFalse(key: keyof ManageFeatures): string[] {
    if (this.hubBridge) return this.hubBridge.phonesSaidFalse(key);
    return this._extensions.filter(e => readManageFeatures(e.features)[key] === false && e.phone).map(e => e.phone as string);
  }

  sessionWithFeature(key: keyof ManageFeatures): string | undefined {
    if (this.hubBridge) return this.hubBridge.sessionWithFeature(key);
    return this._extensions.find(e => readManageFeatures(e.features)[key] === true)?.sessionId;
  }

  setMcpClient(client: McpClientInfo | undefined): void {
    this.mcpClient = client;
    this.hubBridge?.setMcpClient(client);
  }

  onAccountsChanged(listener: () => void): void {
    this.accountListeners.push(listener);
    this.hubBridge?.onAccountsChanged(listener);
  }

  private accountsChanged(params: any): void {
    this._localSendAvailable = params?.localSendAvailable !== false;
    for (const listener of this.accountListeners) listener();
  }

  async connect(url: string, token?: string): Promise<void> {
    this.url = url;
    if (token) this.authToken = token;

    // If no token provided, try to load from file
    if (!this.authToken) {
      this.authToken = await loadOrCreateToken();
    }

    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on('open', () => {
        ws.send(JSON.stringify({
          method: 'relay_connect',
          params: { auth_token: this.authToken },
        }));
      });

      ws.on('message', (data) => {
        let msg: any;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }

        // Auth failure
        if (msg.error?.code === -32403) {
          console.error('[Kaption AI MCP] Relay authentication failed');
          reject(new Error('Authentication failed'));
          return;
        }

        // Relay handshake acknowledgement
        if (msg.method === 'relay_ack') {
          this._connected = msg.params?.extensionConnected ?? false;
          this._extensions = msg.params?.extensions ?? [];
          if (this._extensions.length > 0) {
            const ext = this._extensions[0];
            this._session = { phone: ext.phone, pushname: ext.pushname, isBusiness: ext.isBusiness, browser: ext.browser };
          }
          this.accountsChanged(msg.params);
          console.error(`[Kaption AI MCP] Relay connected (extensions: ${this._extensions.length})`);
          resolve();
          return;
        }

        // Extension status update from hub
        if (msg.method === 'extension_status') {
          this._connected = msg.params?.connected ?? false;
          this._extensions = msg.params?.extensions ?? [];
          if (this._extensions.length > 0) {
            const ext = this._extensions[0];
            this._session = { phone: ext.phone, pushname: ext.pushname, isBusiness: ext.isBusiness, browser: ext.browser };
          } else {
            this._session = null;
          }
          this.accountsChanged(msg.params);
          console.error(`[Kaption AI MCP] Extensions: ${this._extensions.length}`);
          return;
        }

        // mcp.HUB_FILES.7 — the main hub says a call is still running (a large file being saved): wait longer.
        if (msg.method === 'call_progress') {
          this.touch(msg.params?.id);
          return;
        }

        // Response to a tool call
        if (msg.id) {
          const pending = this.pendingRequests.get(msg.id);
          if (!pending) return;
          clearTimeout(pending.timeout);
          this.pendingRequests.delete(msg.id);
          if (msg.error) {
            const unknown = msg.error.data?.code === 'UNKNOWN_SESSION';
            pending.reject(unknown
              ? new UnknownSessionError(String(msg.error.data.sessionId), msg.error.data.connected ?? [])
              // mcp-local-hub-growth.ERRORS.2 — keeps the code the main hub passed on.
              : rpcError(msg.error));
          } else {
            pending.resolve(msg.result);
          }
        }
      });

      ws.on('close', () => {
        this._connected = false;
        for (const [, p] of this.pendingRequests) {
          clearTimeout(p.timeout);
          p.reject(new Error('Hub disconnected'));
        }
        this.pendingRequests.clear();
        this.ws = null;

        // Hub died — try to promote to hub mode
        this.promoteToHub();
      });

      ws.on('error', (err) => {
        if (this.requestCounter === 0) reject(err);
      });
    });
  }

  async callTool(method: string, params: Record<string, unknown>, targetSessionId?: string, client?: McpClientInfo): Promise<ToolCallResult> {
    // If promoted to hub, delegate to the real bridge
    if (this.hubBridge) {
      return this.hubBridge.callTool(method, params, targetSessionId, client);
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected to Kaption AI MCP hub');
    }

    if (LOCAL_ATTACHMENT_METHODS.includes(method) && params.attachment != null) params = await resolveLocalAttachment(method, params, async metadata => {
      const slot = await this.callTool('create_attachment_upload', metadata, targetSessionId, client);
      targetSessionId = slot.source?.sessionId ?? targetSessionId;
      return slot.data;
    });
    const id = `relay_${++this.requestCounter}`;

    // Include target_session so the hub routes to the right extension
    const sendParams = targetSessionId
      ? { ...params, target_session: targetSessionId }
      : params;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request timed out after ${this.REQUEST_TIMEOUT_MS}ms: ${method}`));
      }, this.REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(id, { resolve, reject, timeout, method, startedAt: Date.now() });

      try {
        // mcp-local-hub-growth.CLIENT.1 — this process's AI app rides with the call; the main hub passes it on.
        this.ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: sendParams, ...(client ? { client } : {}) }));
      } catch (err) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(new Error(`Failed to send request: ${(err as Error).message}`));
      }
    });
  }

  /** mcp.HUB_FILES.7 — the main hub is still saving a large file for call `id`: its timeout restarts (15 min in all). */
  touch(id: unknown): void {
    if (typeof id !== 'string') return;
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    const left = (pending.startedAt ?? Date.now()) + PROGRESS_MAX_MS - Date.now();
    if (left <= 0) return;
    clearTimeout(pending.timeout);
    pending.timeout = setTimeout(() => {
      this.pendingRequests.delete(id);
      pending.reject(new Error(`Request timed out while the file was being saved: ${pending.method ?? 'call'}`));
    }, Math.min(PROGRESS_IDLE_MS, left));
  }

  /** mcp.LOCAL_HUB.1 — relay promotes to hub when hub dies */
  private async promoteToHub(): Promise<void> {
    console.error('[Kaption AI MCP] Hub disconnected, promoting to hub mode...');
    try {
      const token = this.authToken ?? await loadOrCreateToken();
      const sessionManager = new SessionManager();
      const bridge = new Bridge();
      await createWebSocketServer(bridge, token, sessionManager);
      bridge.setMcpClient(this.mcpClient);
      this.hubBridge = bridge;
      for (const listener of this.accountListeners) bridge.onAccountsChanged(listener);
      for (const listener of this.accountListeners) listener();
      console.error('[Kaption AI MCP] Promoted to hub mode — waiting for extension to reconnect');
    } catch (err: any) {
      // Another process beat us to it — reconnect as relay
      if (err.code === 'EADDRINUSE') {
        console.error('[Kaption AI MCP] Another instance took over, reconnecting as relay...');
        setTimeout(() => this.connect(this.url).catch(() => {}), 1000);
      } else {
        console.error('[Kaption AI MCP] Failed to promote to hub:', err.message);
      }
    }
  }
}
