import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'http';
import { Bridge, ConnectionToken, UnknownSessionError } from './bridge';
import { validateToken, SessionManager } from './auth';
import type { ManageFeatures } from './manageKaption';
import { sanitizeClient } from './mcpClient';
import { getCurrentVersion } from './updateCheck';

/**
 * mcp-local-hub-growth.CLIENT.2 — what the hub tells the extension about itself in pairing_request, auth_success
 * and pairing_complete: its version and the AI app connected to it (when that app has said). Older extensions
 * ignore unknown params.
 */
function hubParams(bridge: Bridge): { hub_version: string; client?: { name: string; version: string } } {
  const client = bridge.mcpClient;
  return { hub_version: getCurrentVersion(), ...(client ? { client } : {}) };
}

import { WS_PORT } from './ports';
const CONNECTION_TIMEOUT_MS = 10_000;
const PAIRING_TIMEOUT_MS = 30_000;

/**
 * mcp.LOCAL_HUB.2 — origin restriction blocks CSRF from http(s):// origins
 * Verify the origin header to block CSRF from web pages.
 * Allow: no origin (Node.js clients), chrome-extension://, moz-extension://
 * Block: http://, https://
 */
function verifyClient(info: { origin: string; req: IncomingMessage }): boolean {
  const origin = info.origin;
  if (!origin) return true; // Node.js clients (relay, wscat)
  if (origin.startsWith('chrome-extension://')) return true;
  if (origin.startsWith('moz-extension://')) return true;
  console.error(`[Kaption AI MCP] Rejected connection from origin: ${origin}`);
  return false;
}

export interface ExtensionInfo {
  sessionId: string;
  phone?: string;
  pushname?: string;
  isBusiness?: boolean;
  browser?: string;
  connected: boolean;
  /** mcp.LOCAL_HUB.11 — MCP_LOCAL_SEND as this account reported it; absent when it didn't say. */
  localSend?: boolean;
  /** mcp-manage-kaption.LIST.2 — the manage families this account said (relay clients list the tools from these). */
  features?: ManageFeatures;
}

/**
 * Creates a WebSocket server on localhost:7865 that accepts connections
 * from the KaptionAI Chrome extension AND from relay MCP bridge clients.
 *
 * Security layers:
 * 1. Origin check — blocks CSRF from web pages
 * 2. Token file — blocks unauthorized relay clients
 * 3. Pairing flow — extension shows Allow/Deny popup
 */
export function createWebSocketServer(
  bridge: Bridge,
  authToken: string,
  sessionManager: SessionManager,
  port: number = WS_PORT,
): Promise<WebSocketServer> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({
      port,
      host: '127.0.0.1',
      verifyClient,
    });

    const relayClients = new Set<WebSocket>();

    const getExtensionList = (): ExtensionInfo[] => {
      const extensions: ExtensionInfo[] = [];
      for (const [sessionId, info] of bridge.sessions) {
        extensions.push({
          sessionId,
          phone: info.phone,
          pushname: info.pushname,
          isBusiness: info.isBusiness,
          browser: info.browser,
          connected: true,
          localSend: bridge.localSendOf(sessionId),
          features: bridge.manageFeaturesOf(sessionId),
        });
      }
      return extensions;
    };

    // mcp.LOCAL_HUB.7 — broadcast extension_status deltas to relay clients
    const broadcastExtensionStatus = () => {
      const extensions = getExtensionList();
      const msg = JSON.stringify({
        method: 'extension_status',
        params: { connected: bridge.connected, extensions, localSendAvailable: bridge.localSendAvailable },
      });
      for (const client of relayClients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(msg);
        }
      }
    };

    bridge.on('connected', () => broadcastExtensionStatus());
    bridge.on('disconnected', () => broadcastExtensionStatus());
    // mcp.LOCAL_HUB.10 — 'connected' fires before the handshake names the account, so the list it
    // broadcasts is still missing it; send it again once the account is known.
    bridge.on('session', () => broadcastExtensionStatus());
    // mcp.LOCAL_HUB.11, mcp-manage-kaption.LIST.2 — relay clients hide or show the send and manage tools with the hub.
    bridge.on('features', () => broadcastExtensionStatus());

    wss.on('connection', (ws) => {
      // Connection timeout: close if no first message within 10s
      const connectionTimeout = setTimeout(() => {
        console.error('[Kaption AI MCP] Connection timeout — no first message');
        ws.close(4000, 'Connection timeout');
      }, CONNECTION_TIMEOUT_MS);

      ws.once('message', (firstData) => {
        clearTimeout(connectionTimeout);

        let msg: any;
        try {
          msg = JSON.parse(firstData.toString());
        } catch {
          ws.close(4001, 'Invalid JSON');
          return;
        }

        if (msg.method === 'relay_connect') {
          handleRelayConnect(ws, msg, bridge, authToken, relayClients, getExtensionList);
        } else if (msg.method === 'handshake') {
          handleExtensionHandshake(ws, msg, bridge, sessionManager);
        } else {
          ws.close(4002, 'Unknown first message');
        }
      });
    });

    // mcp.HUB_FILES.5 — old saved files go at start and every hour.
    bridge.mediaSave.startSweeping();
    wss.on('close', () => bridge.mediaSave.stop());

    wss.once('listening', () => {
      console.error(`[Kaption AI MCP] WebSocket server listening on ws://127.0.0.1:${port}`);
      resolve(wss);
    });

    wss.once('error', (err: NodeJS.ErrnoException) => {
      reject(err);
    });
  });
}

/**
 * Handle relay client connection with token authentication.
 */
function handleRelayConnect(
  ws: WebSocket,
  msg: any,
  bridge: Bridge,
  authToken: string,
  relayClients: Set<WebSocket>,
  getExtensionList: () => ExtensionInfo[],
) {
  const providedToken = msg.params?.auth_token;
  if (!providedToken || !validateToken(providedToken, authToken)) {
    console.error('[Kaption AI MCP] Relay auth failed — invalid token');
    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32403, message: 'Authentication failed' },
    }));
    ws.close(4003, 'Authentication failed');
    return;
  }

  console.error('[Kaption AI MCP] Relay client authenticated');
  relayClients.add(ws);

  // Acknowledge with current extension status
  ws.send(JSON.stringify({
    method: 'relay_ack',
    params: {
      extensionConnected: bridge.connected,
      extensions: getExtensionList(),
      localSendAvailable: bridge.localSendAvailable,
    },
  }));

  ws.on('message', (data) => {
    let parsed: any;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }

    // Forward tool calls through the bridge to the extension
    if (parsed.id && parsed.method) {
      const targetSession = parsed.params?.target_session;
      // mcp-local-hub-growth.CLIENT.1 — the second hub's own AI app, not this hub's, goes on to the extension.
      // mcp.HUB_FILES.7 — a relay client's wait is extended while the extension saves a large file.
      const progress = () => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method: 'call_progress', params: { id: parsed.id } }));
      };
      bridge.callTool(parsed.method, parsed.params || {}, targetSession, sanitizeClient(parsed.client), progress)
        .then((result) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
          }
        })
        .catch((error) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: {
                // mcp-local-hub-growth.ERRORS.2 — the extension's code (e.g. method not found) reaches the relay.
                code: typeof error.code === 'number' ? error.code : -32603,
                message: error.message,
                // mcp.LOCAL_HUB.10 — relays rebuild the unknown-account error from this.
                ...(error instanceof UnknownSessionError
                  ? { data: { code: error.code, sessionId: error.sessionId, connected: error.connected } }
                  : {}),
              },
            }));
          }
        });
    }
  });

  ws.on('close', () => {
    console.error('[Kaption AI MCP] Relay client disconnected');
    relayClients.delete(ws);
  });

  ws.on('error', (err) => {
    console.error('[Kaption AI MCP] Relay client error:', err.message);
  });
}

/**
 * Handle extension handshake — validate existing session or start pairing flow.
 */
async function handleExtensionHandshake(
  ws: WebSocket,
  msg: any,
  bridge: Bridge,
  sessionManager: SessionManager,
) {
  const sessionToken = msg.params?.auth?.session_token;
  const sessionId = msg.params?.auth?.session_id;

  // Try to validate existing session
  if (sessionToken && sessionId) {
    const session = await sessionManager.validateSession(sessionId, sessionToken);
    if (session) {
      console.error(`[Kaption AI MCP] Extension re-authenticated (session: ${sessionId})`);
      ws.send(JSON.stringify({
        method: 'auth_success',
        params: { session_id: sessionId, ...hubParams(bridge) },
      }));
      setupExtension(ws, bridge, msg, sessionId);
      return;
    }
    console.error('[Kaption AI MCP] Extension session invalid/expired — starting pairing');
  }

  // No valid session — start pairing flow
  startPairingFlow(ws, msg, bridge, sessionManager);
}

/**
 * mcp.LOCAL_HUB.4 — pairing flow
 * Pairing flow: ask extension to show Allow/Deny popup.
 */
function startPairingFlow(
  ws: WebSocket,
  handshakeMsg: any,
  bridge: Bridge,
  sessionManager: SessionManager,
) {
  console.error('[Kaption AI MCP] Sending pairing request to extension');

  ws.send(JSON.stringify({
    method: 'pairing_request',
    params: { hub_name: 'Kaption AI MCP', ...hubParams(bridge) },
  }));

  const pairingTimeout = setTimeout(() => {
    console.error('[Kaption AI MCP] Pairing timeout — no response from extension');
    ws.close(4004, 'Pairing timeout');
  }, PAIRING_TIMEOUT_MS);

  // Listen for pairing_response
  const onMessage = async (data: any) => {
    let parsed: any;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (parsed.method !== 'pairing_response') return;

    clearTimeout(pairingTimeout);
    ws.removeListener('message', onMessage);

    if (!parsed.params?.approved) {
      console.error('[Kaption AI MCP] Pairing denied by user');
      ws.close(4005, 'Pairing denied');
      return;
    }

    console.error('[Kaption AI MCP] Pairing approved — creating session');

    const phone = handshakeMsg.params?.session?.phone;
    const pushname = handshakeMsg.params?.session?.pushname;

    const session = await sessionManager.createSession('extension', { phone, pushname });

    ws.send(JSON.stringify({
      method: 'pairing_complete',
      params: {
        session_id: session.id,
        session_token: session.token,
        expires_at: new Date(session.expiresAt).getTime(),
        ...hubParams(bridge),
      },
    }));

    setupExtension(ws, bridge, handshakeMsg, session.id);
  };

  ws.on('message', onMessage);

  ws.on('close', () => {
    clearTimeout(pairingTimeout);
    ws.removeListener('message', onMessage);
  });
}

function handleExtensionMessage(bridge: Bridge, msg: any, sessionId: string, token: ConnectionToken): void {
  // mcp.HUB_FILES — a large file in chunks (download_media's save route), and the calls it keeps open.
  if (msg?.method === 'media_save') {
    bridge.handleMediaSave(sessionId, msg.params);
    return;
  }
  if (msg?.type === 'call_progress') {
    bridge.touch(msg.id, sessionId);
    return;
  }
  // mcp.LOCAL_HUB.11 — before the session, so the 'session' broadcast already carries it.
  if (msg.method === 'handshake' && msg.params?.features) {
    bridge.setFeatures(sessionId, msg.params.features, token);
  }
  // Capture session info from handshake
  if (msg.method === 'handshake' && msg.params?.session) {
    bridge.setSession(sessionId, msg.params.session, token);
    console.error(`[Kaption AI MCP] Session: ${msg.params.session.pushname || 'Unknown'} (${msg.params.session.phone})`);
  }
  // Forward to bridge for response routing
  bridge.handleResponse(JSON.stringify(msg), token);
}

function setupExtension(
  ws: WebSocket,
  bridge: Bridge,
  firstMessage: any,
  sessionId: string,
) {
  console.error(`[Kaption AI MCP] Extension connected (session: ${sessionId})`);

  // Close any existing connection for this session
  bridge.replaceConnection(sessionId);

  const token = bridge.setConnection(sessionId, (data: string) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(data);
    }
  });

  // Process the first message (handshake — extract session info)
  handleExtensionMessage(bridge, firstMessage, sessionId, token);

  ws.on('message', (data) => {
    let msg: any;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    handleExtensionMessage(bridge, msg, sessionId, token);
  });

  ws.on('close', () => {
    console.error(`[Kaption AI MCP] Extension disconnected (session: ${sessionId})`);
    bridge.clearConnection(sessionId, token);
  });

  ws.on('error', (err) => {
    console.error('[Kaption AI MCP] WebSocket error:', err.message);
  });
}
