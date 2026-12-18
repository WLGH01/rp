**English** | [简体中文](./README_CN.md)

# RP-Hub (Multi-Tenant Server Edition)

> A self-hosted, offline-first, SillyTavern-inspired AI roleplay chat platform — refactored into a **multi-tenant Client/Server architecture** with zero-dependency **SQLite (WAL)** persistence, **per-user data isolation**, **AES-256-GCM encrypted API credentials**, **real-time multi-device SSE sync**, and native **Google Antigravity ACP** integration.
>
> Based on upstream [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub) (synced through `2.0.3`), heavily extended for self-hosted Docker / Unraid deployments.

---

## Key Features

| Area | Highlights |
| --- | --- |
| **C/S Server Architecture** | Replaces fragile whole-snapshot browser sync with a dedicated zero-dependency Node.js 22 backend ([server/](./server/README.md)) backed by **SQLite WAL** (`/data/rphub.db`) and **SSE real-time multi-device sync** (`/api/v1/events`). |
| **Multi-Tenant Accounts & Security** | First registered account automatically becomes **Super Admin**; public registration closes automatically afterwards (`ALLOW_REGISTRATION=false`). Supports admin user creation, single-use invite codes, account enable/disable, password resets, active session management, and strict `user_id` isolation across every database query and file route (anti-IDOR). |
| **Encrypted Credentials & Streaming Proxy** | Third-party API keys are encrypted at rest with **AES-256-GCM** (`APP_SECRET_KEY`). API responses only expose masked status (e.g., `sk-••••1234`), while `/api/v1/proxy/*` handles zero-buffer SSE streaming pass-through on the server side. |
| **Native Google Antigravity ACP** | Independent provider connecting directly to the official unmodified `agy acp --stdio` runtime — **no OpenAI wrapper, no OAuth token scraping**. Strictly isolated per `user_id` (`/data/users/<uid>/acp-home`) to prevent subscription sharing; supports both container built-in mode (with in-UI headless authorization code flow) and desktop LAN bridge (`tools/acp-bridge.mjs`). See [docs/ANTIGRAVITY-ACP.md](./docs/ANTIGRAVITY-ACP.md). |
| **Zero-CDN Offline Frontend** | All frontend assets are vendored locally in `assets/vendor/` (`node tools/verify-offline.mjs`). |
| **Four Image Engines & TTS** | Supports NovelAI Gateway, NovelAI Official API, Stable Diffusion (Forge/A1111), ComfyUI, plus MiniMax / NovelAI / GPT-SoVITS-V2 / MiMo TTS. |
| **Lossless Legacy Migration** | One-click migration for legacy `state.json` (admin) or browser IndexedDB snapshots, automatically extracting base64 avatars to files and encrypting existing API keys. |

---

## Character cards, variables and usage

**Switch openings** by tapping the character name in the chat header and choosing an opening under 切换开局. Before the first reply, the arrows below the greeting also work. Each opening retains its own variable edits. Once the conversation has continued, confirming a new opening creates a separate branch. Use the branch list to return to the original chat.

Import a SillyTavern PNG or JSON card and start a chat. Open **工具 → 酒馆助手 → 变量管理 → 最新楼层 · MVU** to inspect `stat_data`. Saving replaces the latest message's variables. Later messages build on that snapshot. The card's initial values stay intact.

| Location | Supported syntax |
| --- | --- |
| Character worldbook | A JSON or YAML object in an entry named with `[InitVar]`. Disabled entries also initialize state. Initialization entries stay out of the prompt. |
| Assistant replies | `_.set`, `_.add` and `_.delete` statements inside `<UpdateVariable>`, or a nested `<JSONPatch>` array with operations such as `add`, `replace`, `remove` and `delta`. Updates follow the active branch in message order. |
| Worldbooks, presets and replies | `<%= getvar('stat_data.player.hp') %>`, `<%= variables.stat_data.player.hp %>`, `{{get_message_variable::stat_data.player.hp}}` and simple `if / else` conditions. |
| RP-Hub UI templates | Use `{{stat_data.player.hp}}` for the corresponding message. Variables defined in the template take precedence. |
| HTML panels | Use `Mvu.getMvuData({type:'message', message_id:getCurrentMessageId()}).stat_data`. An unmatched `<StatusPlaceHolderImpl/>` displays a collapsible state panel. |

Use `{{format_message_variable::stat_data}}` in a worldbook to insert formatted JSON. Opening selectors can switch greetings with `getChatMessages(0)` and `setChatMessage`. Panels can subscribe to `Mvu.events.VARIABLE_UPDATE_ENDED`. The character script list identifies built-in MVU handling and skipped external Zod validation.

**If a panel is blank**, refresh the latest message's variables. If `stat_data` is missing, check the initial entry and reply updates. Otherwise check the variable path, character regex rules and TavernHelper iframe injection. Support covers a subset of the [MVU API](https://github.com/N0VI028/JS-Slash-Runner/blob/main/%40types/iframe/exported.mvu.d.ts) and [EJS templates](https://github.com/zonde306/ST-Prompt-Template). Cards that require arbitrary JavaScript, full Lodash, external modules or Zod validation may need changes. Only run scripts from trusted cards.

- **Tools** run on demand. The previous force setting is ignored. Individual switches remain available.
- **Usage** supports chat, model and time filters. The overview shows totals, requests and cache hits. Expand ACP for cache and quota details, or open the request log for individual calls.
- **Startup and mobile navigation** now overlap server detection with page compilation. Docker's Nginx revalidates unchanged HTML, JS and CSS. The mobile menu uses an opaque panel and skips staggered item animations.

## Quick Start (Docker Compose)

> Back up the data volume before upgrading. Compose now passes `APP_SECRET_KEY` from `.env`. If the instance used the generated `/data/.secret.key`, keep the file and leave the variable empty. Changing the key prevents decryption of stored credentials. Reload all open tabs after upgrading both the server and client.

1. Copy `.env.example` and review settings (recommended to set a 64-char hex `APP_SECRET_KEY`):

```bash
cp .env.example .env
```

2. Start with Docker Compose:

```bash
docker compose up -d
```

3. Open `http://<host-ip>:18080` in your browser and create the **first Super Admin account**.
   - Public registration is automatically closed once the admin account exists.
   - To add more users, open **Settings → Advanced Settings → Super Admin Panel** to create accounts directly, generate 72h invite codes, or toggle public registration.

### Single-Command Docker Run

```bash
docker run -d \
  --name rp-hub \
  -p 18080:80 \
  -v /path/to/rp-hub/data:/data \
  -e TZ=Asia/Shanghai \
  -e ALLOW_REGISTRATION=false \
  -e TRUST_PROXY=true \
  --restart unless-stopped \
  ghcr.io/wlgh01/rp:latest
```

### Local Development (No Docker)

Requires **Node.js 22+**:

```bash
# Terminal 1: Start the multi-tenant backend server
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js

# Terminal 2: Start static frontend server with /api proxy
SYNC_PORT=8791 node tools/serve.mjs 8788
```

Open `http://127.0.0.1:8788/`.

---

## Persistent Volume Layout (`/data`)

All mutable data is centralized inside `DATA_DIR` (default `/data`):

| Path | Purpose |
| --- | --- |
| `/data/rphub.db` | SQLite WAL database (users, sessions, encrypted settings, characters, chats, branches, memories, usage, audit logs) |
| `/data/users/<user_id>/avatars/` | Per-user extracted character avatars (authenticated access only) |
| `/data/users/<user_id>/images/` | Per-user archived generated images (SHA-256 deduplicated, authenticated access only) |
| `/data/users/<user_id>/acp-home/` | Per-user isolated official `agy` configuration & login state (never shared across accounts) |
| `/data/.secret.key` | Auto-generated master secret (`0600`) when `APP_SECRET_KEY` is not set in environment |

---

## Environment Variables

See [.env.example](./.env.example) for the full list:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Backend listen port and host |
| `DATA_DIR` | `/data` | Unified persistent data directory |
| `APP_SECRET_KEY` | Auto-generated in `DATA_DIR` | Master key for JWT signing & AES-256-GCM secret encryption |
| `ALLOW_REGISTRATION` | `false` | Public self-registration after initial admin setup |
| `SESSION_TTL_DAYS` | `30` | Login session lifetime in days |
| `DEFAULT_STORAGE_QUOTA_MB` | `1024` | Per-user media storage quota (MB) |
| `CORS_ORIGINS` | *(empty — same-origin)* | Comma-separated allowed CORS origins |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-For` and `X-Forwarded-Proto` headers |
| `ACP_BINARY` | `/usr/local/bin/agy` | Path to official Google Antigravity CLI |

---

## Documentation Index

- **Backend & API Reference**: [server/README.md](./server/README.md) | [server/README_CN.md](./server/README_CN.md)
- **Google Antigravity ACP Guide**: [docs/ANTIGRAVITY-ACP.md](./docs/ANTIGRAVITY-ACP.md) | [docs/ANTIGRAVITY-ACP_CN.md](./docs/ANTIGRAVITY-ACP_CN.md)
- **Legacy Sync / Shared ACP Modules**: [sync-server/README.md](./sync-server/README.md) | [sync-server/README_CN.md](./sync-server/README_CN.md)

---

## Self-Check & Regression Tests

```bash
node tools/verify-offline.mjs          # Verify zero remote CDN references
node tools/test-server-multitenant.mjs # Multi-tenant auth, IDOR, AES-256-GCM, SSE, proxy & migration
node tools/test-acp-provider.mjs       # Native Antigravity ACP provider & desktop bridge
node tools/test-image-pipeline.mjs     # Image pipelines, presets & tag rules
node tools/test-chat-presets.mjs       # Chat preset sets & SillyTavern preset import
node tools/test-tavern-helper.mjs      # TavernHelper API
node tools/test-mvu.mjs                # Initial state, message replay, EJS and panels
node tools/test-usage-quota.mjs        # Usage and quotas
node tools/test-reasoning-effort.mjs   # Reasoning effort pass-through
node tools/test-tts-voice.mjs          # TTS markup & synthesis contracts
```

## License

CC BY-NC 4.0 — see [LICENSE](./LICENSE). Based on upstream [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub).
