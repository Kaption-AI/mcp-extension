// mcp-apps-cards.FLAG.1 — the hub's tests never ask the real flags worker; cards tests pass their own CardsFlag.
process.env.KAPTION_CARDS_FLAG = 'off';
// mcp-query-incremental.LIST.4 — nor for MCP_QUERY_INCREMENTAL; its tests pass their own check.
process.env.KAPTION_QUERY_INCREMENTAL_FLAG = 'off';
