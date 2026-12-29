**English** | [简体中文](./README_CN.md)

# RP-Hub Multi-Tenant Backend (`server/`)

Zero-dependency Node.js 22+ backend powered by native **`node:sqlite` (WAL mode)**, replacing the legacy whole-snapshot sync server with fine-grained multi-tenant persistence, encrypted credential storage, streaming proxies, and per-user isolated Google Antigravity ACP runtimes.

---

## Module Layout

| Path | Responsibility |
| --- | --- |
| `server/index.js` | HTTP server assembly, auth boundary, SSE `/v1/events`, per-user ACP dispatch, graceful shutdown |
| `server/config.js` | Env configuration, `CORS_ORIGINS`, `TRUST_PROXY` (`X-Forwarded-For` / `X-Forwarded-Proto`), auto-generated `.secret.key` |
| `server/security/crypto.js` | `scrypt` password hashing, HS256 JWT, **AES-256-GCM** secret encryption, masked key summaries |
| `server/db/database.js` | SQLite WAL connection & multi-tenant schema DDL |
| `server/db/users-repo.js` | Users, sessions, single-use invite codes, system options, audit logs |
| `server/db/data-repo.js` | Strictly `user_id`-scoped CRUD for settings, characters (auto-extracting base64 avatars), branches, messages, memories, collections, media files, image cache, token usage, and legacy migration |
| `server/acp/acp-pool.js` | Per-user isolated `AcpRuntimeBridge` process pool (`<DATA_DIR>/users/<uid>/acp-home`) with idle eviction & permission gating |
| `server/services/event-bus.js` | Per-user SSE real-time multi-device broadcast hub (`X-Accel-Buffering: no`) |
| `server/services/auto-backup.js`, `auto-backup-worker.js` | Schedule daily backups and run SQLite snapshots and file rotation in a worker. Shutdown waits for a running backup to finish. |
| `server/routes/auth-admin.js` | Bootstrap, register, login/logout, password change, session revocation, admin user/invite management |
| `server/routes/llm-proxy.js` | Server-side decrypted API key proxy with zero-buffer SSE streaming pass-through |
| `server/routes/data-routes.js` | Business CRUD, authenticated media delivery, Tag lookup proxy, legacy migration |

---

## API Overview

The character list, each character's branch list, and each branch's chat and memories have separate revisions. Read the resource and send its `revision` as the `If-Match` header on writes and deletes. The session endpoint returns `branchRevision`, `revision` and `memoryRevision` for the branch list, chat and memories respectively. A missing header means revision 0. On 409, preserve local edits and reconcile them with a fresh read. Upgrade the frontend and server together and reload open tabs.

Character PUT, POST and DELETE use the list revision. PUT updates only supplied cards, so an empty list is a no-op. Use the individual DELETE endpoint to remove a card. After an upgrade, each account's first `GET /v1/characters?mode=summary` builds any missing summaries and may take longer for large libraries. Subsequent reads use a separate summary table and a cache keyed by account and revision.

### Public Endpoints
- `GET /v1/health` — Liveness & multi-tenant mode check
- `GET /v1/auth/bootstrap` — Check whether first admin setup is required & public registration status
- `POST /v1/auth/register` — First account becomes `admin` (`acpEnabled=true`); subsequent accounts require open registration or a valid invite code
- `POST /v1/auth/login` — Authenticates and sets `HttpOnly; SameSite=Lax` cookie (`Secure` when HTTPS / `X-Forwarded-Proto: https`)

### Authenticated Endpoints (All Scoped to `req.user.id`)
- `GET /v1/auth/me`, `POST /v1/auth/logout`, `POST /v1/auth/password`, `DELETE /v1/auth/sessions/:id`
- `GET|PUT /v1/settings` — Optimistic locking (`If-Match`), AES-256-GCM secret storage, masked responses only
- `GET|PUT|POST /v1/characters`, `DELETE /v1/characters/:uuid`
- `GET|PUT|DELETE /v1/scoped/:name/:scopeId` (`chat` / `classic_memories` / `branches`). Append `?mode=revision` to GET for just the revision.
- `GET /v1/character-session/:uuid?limit=60` returns the latest 60 messages and `chatPage`. While `hasMore` is true, request `GET /v1/scoped/chat/:scopeId?beforeSeq=<oldestSeq>&limit=120` with the previous page's cursor. Verify the total, cursor and all three revisions before combining pages. Keep partial history read-only. Omit the limit to read the complete session.
- `PATCH /v1/scoped/classic_memories/:scopeId` uses the memory revision in `If-Match` and the chat patch format with `baseLength` and `changes`. Offsets refer to the last read order. Include `expectedChatRevision` to check the chat revision too. The response reports the number of memory rows modified or deleted in `written`.
- `PATCH /v1/scoped/branches/:uuid` takes the branch list revision in `If-Match`. Send the updated branch state in `data` and the deleted branch's `id`, `chatRevision` and `memoryRevision` in `removal`. Updating the list and deleting the branch's chat and memories share a transaction. Any version conflict rolls back all three changes.
- `PATCH /v1/scoped/chat/:scopeId` uses the branch revision in `If-Match`. An append looks like `{"baseLength":2,"changes":[{"start":2,"remove":0,"items":[{"role":"user","content":"hello"}]}]}`. Supply non-overlapping ranges in ascending order using zero-based offsets into the original chat. At most one range may change length. Empty `items` deletes the selected rows. Revision and length are checked in the same transaction and conflicts return 409.
- `GET /v1/character-session/:uuid` optionally accepts `chatScope`, `chatRevision` and `chatLength` together. A matching checkpoint or one available revision of changes yields `chatDelta`. Apply its ranges from last to first. A different branch, missing delta or omitted parameters stream the full `chat` in the same JSON format. With a matching `memoryRevision` for this branch, `memoriesUnchanged: true` replaces the memory array.
- `GET|PUT /v1/collections/:key` (`worldinfo`, `global_worldinfo`, `regex`, `global_regex`, `global_ui_templates`, `active_tools`, `chargen`)
- `GET|PUT /v1/image-cache`, `GET|PATCH /v1/usage`. GET returns the latest 1,000 entries and a `generation`. PATCH takes `expectedUserId`, `generation` and a `data` array. IDs are unique per account and support delayed quota updates. Clear with `clear: true` and an empty array. Stale writes return 409. Legacy PUT merges nonempty lists only until the first clear.
- `POST /v1/files/images`, `GET /v1/files/stats`, `GET /v1/files/:id` (ownership enforced)
- `POST /v1/proxy/chat/completions`, `POST /v1/proxy/models`, `POST /v1/proxy/embeddings` (encrypted-key streaming relay)
- `GET /v1/events` — Real-time SSE sync stream per `user_id`
- `/v1/acp/*` — Per-user isolated native Google Antigravity ACP runtime (requires `user.acp_enabled = 1`)
- `GET /v1/migration/legacy-status`, `POST /v1/migration/import-server-state` (admin), `POST /v1/migration/import-client-payload`

### Admin Endpoints (`role === 'admin'`)
- `GET|POST /v1/admin/users`, `PATCH /v1/admin/users/:id`, `POST /v1/admin/users/:id/reset-password`
- `PATCH /v1/admin/system` (`{ allowRegistration }`)
- `POST /v1/admin/invites`, `DELETE /v1/admin/invites/:code`

---

## Running Standalone

```bash
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js
```

Run tests:

```bash
node tools/test-server-multitenant.mjs
```
