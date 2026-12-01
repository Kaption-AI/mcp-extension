/**
 * The hub's local ports. 7865 (WebSocket: extensions and relay hubs) and 7866 (HTTP API) unless KAPTION_HUB_PORT /
 * KAPTION_HUB_HTTP_PORT say otherwise. mcp.LARGE_MEDIA.8 — the override exists for end-to-end runs: a test hub on
 * its own ports never displaces the hub the machine's real apps use (a dev extension built with KAPTION_DEV_HUB_PORT
 * connects to it).
 */
export const WS_PORT = Number(process.env.KAPTION_HUB_PORT) || 7865;
export const HTTP_PORT = Number(process.env.KAPTION_HUB_HTTP_PORT) || 7866;
export const WS_URL = `ws://127.0.0.1:${WS_PORT}`;
