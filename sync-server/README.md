**English** | [简体中文](./README_CN.md)

# Legacy Sync Server & Shared ACP Core (`sync-server/`)

> **Note**: RP-Hub's primary Docker/self-hosted deployment has been upgraded to the **multi-tenant C/S server** in [../server/README.md](../server/README.md).
>
> This directory is retained for two purposes:
> 1. **Shared ACP Protocol Core**: `acp-runtime.js`, `acp-http-handler.js`, and `acp-message-adapter.js` are directly reused by both the new multi-tenant server (`server/acp/acp-pool.js`) and the standalone desktop bridge (`tools/acp-bridge.mjs`).
> 2. **Backward Compatibility**: `server.js`, `json-scan.js`, `base64-stream.js`, and `stream-store.js` preserve legacy single-user `state.json` streaming sync compatibility and test coverage (`tools/test-sync-state.mjs`).

## Migrating from Legacy `sync-server` to `server/`

1. Keep your existing `/data` volume (which contains `state.json` and `images/`).
2. Deploy the new multi-tenant `server/` container and register your first **Super Admin** account.
3. Open **Settings → Advanced Settings → Legacy Data Migration** and click **Import Server `state.json`** to losslessly migrate all characters, avatars, chats, memories, presets, and encrypted API keys into SQLite.
