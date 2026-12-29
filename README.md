<h1 align="center">RP-Hub</h1>

<p align="center">
  <strong>Self-hosted AI roleplay and storytelling</strong><br>
  Import a character card, explore alternate openings and pick up the story on any device.
</p>

<p align="center">
  <strong>English</strong> &nbsp; / &nbsp; <a href="./README_CN.md">简体中文</a>
  <br>
  <a href="#quick-start">Quick start</a> &nbsp; · &nbsp; <a href="#characters-and-chats">Characters and chats</a> &nbsp; · &nbsp; <a href="#reference">Reference</a>
</p>

| Feature | What you can do |
| :--- | :--- |
| **Story branches** | Import SillyTavern PNG or JSON cards, add lore in worldbooks and track character state with MVU on each branch. |
| **Images and voice** | Generate images with NovelAI Gateway, NovelAI API, Forge / A1111 or ComfyUI. Read replies aloud with MiniMax, NovelAI, GPT-SoVITS-V2 or MiMo. |
| **Models and usage** | Stream through the server proxy or connect [Google Antigravity ACP](./docs/ANTIGRAVITY-ACP.md) in Docker or through a desktop bridge. Review usage by chat, model and date. |
| **Shared hosting** | Each account has its own chats, media and ACP login. Admins can issue invitations, reset passwords and manage sessions. |

The Node.js server stores data in SQLite (WAL) and syncs devices through SSE. The frontend bundles its assets locally. Remote models still require a connection to the provider.

## Quick start

For a new installation, run these commands on a host with Docker Compose.

```bash
git clone https://github.com/WLGH01/rp.git
cd rp
cp .env.example .env
docker compose up -d
```

1. **Create the admin account.** Open [localhost:18080](http://localhost:18080). On another device, replace `localhost` with the host IP. The first account becomes the super admin. Public registration then closes by default.
2. **Start a chat.** Configure a model provider in settings, import a character card and choose an opening.
3. **Invite others.** Under **Settings → Advanced Settings → Super Admin Panel**, create accounts or issue single-use invitations valid for 72 hours.

> [!IMPORTANT]
> **Before upgrading**, back up the entire `./data` directory and `.env`. If you use the generated key, keep `/data/.secret.key` and leave `APP_SECRET_KEY` empty. Changing the key makes saved credentials unreadable. Reload open tabs after upgrading.

<details>
<summary><strong>Other options · Docker Run, Unraid and local development</strong></summary>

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

For Unraid, use the [container template](./docker/unraid/my-RP-Hub.xml).

#### Local development · Node.js 22+

```bash
# Terminal 1: Start the multi-tenant backend server
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js

# Terminal 2: Start static frontend server with /api proxy
SYNC_PORT=8791 node tools/serve.mjs 8788
```

Open `http://127.0.0.1:8788/`.

#### Frontend build and offline cache

The generated CSS and offline manifest are checked in. After editing pages, styles, scripts or precached assets, run `node tools/build-frontend.mjs` and ship the updated `assets/css/*utilities.css` and `sw.js` with the source. The build uses the vendored Tailwind compiler and needs no package install. Use complete utility class names so the build can discover them.

Run `node tools/build-frontend.mjs --check` to detect stale outputs. Run `node tools/test-frontend-browser.mjs` to test offline reload and lazy panels in an isolated browser profile. Set `CHROME_PATH` to select a Chromium executable. The first PWA install precaches panel files in the background. Updates reuse unchanged files.

Run `node tools/test-release.mjs` locally for the Docker release checks and offline regression suite. GitHub Actions requires passing results on Node.js 22.20 and 24 before building and publishing images. Manual cleanup-only runs skip testing and building.

</details>

## Google AI Studio

Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey). Select **Google AI Studio (Gemini)** in settings, enter the key and save. Refresh the model list and select a Gemini text chat model. The built-in endpoint needs no extra `/v1` suffix or Antigravity ACP sign-in.

## Characters and chats

**Switch openings** by tapping the character name in the chat header and choosing an opening under 切换开局. Before the first reply, the arrows below the greeting also work. Each opening retains its own variable edits. Once the conversation has continued, confirming a new opening creates a separate branch. Use the branch list to return to the original chat.

**Edit variables.** Import a SillyTavern PNG or JSON card and start a chat. Open **工具 → 酒馆助手 → 变量管理 → 最新楼层 · MVU** to inspect `stat_data`. Saving replaces the latest message's variables. Later messages build on that snapshot. The card's initial values stay intact.

**Review usage.** Choose all requests, chat, memory or variable analysis at the top. On the next row, switch views on the left and filter by chat, model or time on the right. Open the overview for totals and cache hits, or expand an individual call in the request log.

**Tools** run on demand. Each tool has its own switch. The legacy force setting is ignored.

<details>
<summary><strong>MVU syntax and panel troubleshooting</strong></summary>

| Location | Supported syntax |
| --- | --- |
| Character worldbook | A JSON or YAML object in an entry named with `[InitVar]`. Disabled entries also initialize state. Initialization entries stay out of the prompt. |
| Assistant replies | `_.set`, `_.add` and `_.delete` statements inside `<UpdateVariable>`, or a nested `<JSONPatch>` array with operations such as `add`, `replace`, `remove` and `delta`. Updates follow the active branch in message order. |
| Worldbooks, presets and replies | `<%= getvar('stat_data.player.hp') %>`, `<%= variables.stat_data.player.hp %>`, `{{get_message_variable::stat_data.player.hp}}` and simple `if / else` conditions. |
| RP-Hub UI templates | Use `{{stat_data.player.hp}}` for the corresponding message. Variables defined in the template take precedence. |
| HTML panels | Use `Mvu.getMvuData({type:'message', message_id:getCurrentMessageId()}).stat_data`. An unmatched `<StatusPlaceHolderImpl/>` displays a collapsible state panel. |

Use `{{format_message_variable::stat_data}}` in a worldbook to insert formatted JSON. Opening selectors can switch greetings with `getChatMessages(0)` and `setChatMessage`. Panels can subscribe to `Mvu.events.VARIABLE_UPDATE_ENDED`. The character script list identifies built-in MVU handling and skipped external Zod validation.

**If a panel is blank**, refresh the latest message's variables. If `stat_data` is missing, check the initial entry and reply updates. Otherwise check the variable path, character regex rules and TavernHelper iframe injection. Support covers a subset of the [MVU API](https://github.com/N0VI028/JS-Slash-Runner/blob/main/%40types/iframe/exported.mvu.d.ts) and [EJS templates](https://github.com/zonde306/ST-Prompt-Template). Cards that require arbitrary JavaScript, full Lodash, external modules or Zod validation may need changes. Only run scripts from trusted cards.

</details>

## Novel libraries and usage

Novels stay in this browser. Each server address and account has its own library, separate from local mode. Libraries do not sync between devices. Use separate browser profiles on shared computers because local storage is unencrypted.

Legacy libraries have no account metadata. If all the books are yours, open the [standalone novel page](./novel/index.html) on the original site and browser. Under 数据操作, choose 导出旧版书库备份. Sign in to the intended account in the main app and select 导入旧版书库备份 in the novel editor. The original library stays intact. Each import appends copies.

The server keeps the latest 1,000 usage records per account. Refresh other open tabs after clearing history. Update the frontend and server together.

## Image generation styles

Open **设置 → 生图设置 → 画面设置** and select **批量管理** next to **生图风格**. Choose **保存全部** to save all changes, or **保存全部并使用此风格** to also switch to the style you're editing.

- **Edit presets.** Expand a card to change its name, artist tags and negative prompt. Built-in styles are shared across models and can be reset to their defaults. Select multiple cards to replace their negative prompts together. An empty replacement clears them. Only custom presets can be deleted.
- **Reorder styles.** Drag the ⠿ handle or expand a card and use **上移** or **下移**. The dropdown follows the saved order for each model group. Clear the search field before reordering.
- **Add reference images.** Use **添加参考图** to select multiple files, or drag them from Windows File Explorer onto a style card. JPG, PNG and WebP files up to 20 MB each are supported. Select a thumbnail and choose **设为封面** to make it the cover.
- **View originals.** Settings shows up to four thumbnails, with the cover first. Tap a thumbnail to load the original, then swipe on mobile or use the left and right arrow keys on desktop. Older versions saved only thumbnails. Reupload those images to view them at full resolution.

Reference images are for visual comparison only. RP-Hub does not send them to the model during image generation. Saving a preset stores originals separately in your account's media archive or in the current browser when offline. Removing a reference from a preset leaves its archived original intact.

## Image history and pending uploads

In Advanced Settings, the image history limit applies to both the server index and the browser's on-demand cache of image records. The default is 20,000 entries. The server uses the limit saved for your account. Saving a lower limit evicts the least recently used records first.

In server mode, the browser requests a version number before generating an image so that differences between device clocks cannot cause older images to replace newer ones. Update the frontend and server together and reload open tabs after upgrading. If an image lookup fails, retrying the lookup only checks for existing images. You can choose to generate an image if the lookup confirms it is missing.

In server mode, the browser keeps downloaded images in IndexedDB for the current account until both the file and its index entry are saved. Network failures trigger retries after 10, 30 and 120 seconds. If you reach your quota, free up space or increase the quota, then retry the upload in the image history settings. Retrying does not generate another image. Check for pending uploads before clearing browser data.

## Reference

[Server and API](./server/README.md) · [ACP setup](./docs/ANTIGRAVITY-ACP.md) · [Legacy sync](./sync-server/README.md) · [Environment template](./.env.example)

<details>
<summary><strong>Data and keys</strong></summary>

| Path | Purpose |
| --- | --- |
| `/data/rphub.db` | SQLite WAL database (users, sessions, encrypted settings, characters, chats, branches, memories, usage, audit logs) |
| `/data/users/<user_id>/avatars/` | Per-user extracted character avatars (authenticated access only) |
| `/data/users/<user_id>/images/` | Per-user archived generated images (SHA-256 deduplicated, authenticated access only) |
| `/data/users/<user_id>/acp-home/` | Per-user isolated official `agy` configuration & login state (never shared across accounts) |
| `/data/.secret.key` | Auto-generated master secret (`0600`) when `APP_SECRET_KEY` is not set in environment |

</details>

<details>
<summary><strong>Environment variables</strong></summary>

See [.env.example](./.env.example) for the full list:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Backend listen port and host |
| `DATA_DIR` | `/data` | Unified persistent data directory |
| `APP_SECRET_KEY` | Auto-generated in `DATA_DIR` | Master key for JWT signing & AES-256-GCM secret encryption |
| `ALLOW_REGISTRATION` | `false` | Public self-registration after initial admin setup |
| `SESSION_TTL_DAYS` | `30` | Login session lifetime in days |
| `DEFAULT_STORAGE_QUOTA_MB` | `0` | Media quota in MB for new accounts. Zero means unlimited. Admins can view usage and remaining space and edit each quota in the account list. |
| `CORS_ORIGINS` | *(empty — same-origin)* | Comma-separated allowed CORS origins |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-For` and `X-Forwarded-Proto` headers |
| `ACP_BINARY` | `/usr/local/bin/agy` | Path to official Google Antigravity CLI |

On the first upgrade with a zero default, accounts set to exactly 1024 MB become unlimited. Other quotas stay unchanged. To keep the old limit, set `DEFAULT_STORAGE_QUOTA_MB=1024` before upgrading. Admins can change any account's quota afterward. Disk capacity and single-file limits still apply.

</details>

<details>
<summary><strong>Self-check and regression tests</strong></summary>

```bash
node tools/verify-offline.mjs          # Verify zero remote CDN references
node tools/test-server-multitenant.mjs # Multi-tenant auth, IDOR, AES-256-GCM, SSE, proxy & migration
node tools/test-acp-provider.mjs       # Native Antigravity ACP provider & desktop bridge
node tools/test-image-pipeline.mjs     # Image pipelines, presets & tag rules
node tools/test-image-archive.mjs      # Task cleanup, cache limits and upload recovery
node tools/test-chat-model-slots.mjs   # Model slots, presets and ACP switching
node tools/test-chat-presets.mjs       # Chat preset sets & SillyTavern preset import
node tools/test-tavern-helper.mjs      # TavernHelper API
node tools/test-mvu.mjs                # Initial state, message replay, EJS and panels
node tools/test-usage-quota.mjs        # Usage and quotas
node tools/test-reasoning-effort.mjs   # Reasoning effort pass-through
node tools/test-tts-voice.mjs          # TTS markup & synthesis contracts
```

</details>

## License

CC BY-NC 4.0 — see [LICENSE](./LICENSE). Based on upstream [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub).
