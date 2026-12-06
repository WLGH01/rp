**English** | [简体中文](./ANTIGRAVITY-ACP_CN.md)

# Native Google Antigravity ACP Integration Guide

This guide explains how **RP-Hub** natively integrates the official **Google Antigravity ACP Runtime** as an independent Provider — with **no third-party ACP-to-OpenAI API gateway**, full **2026 Terms of Service compliance**, and **per-user multi-tenant isolation**.

---

## 1. Architecture & Compliance Guarantees

```text
RP-Hub Frontend (assets/js/acp-provider.js)
    │  Native /api/v1/acp/* control & SSE event stream (Authenticated)
    ▼
RP-Hub Multi-Tenant Server (server/acp/acp-pool.js → per-user AcpRuntimeBridge)
    │  Standard ACP JSON-RPC 2.0 over stdio (isolated HOME per user_id)
    ▼
Official Google Antigravity ACP Runtime (agy acp --stdio --agent acp-text-agent --disable-telemetry)
```

### Compliance Boundaries (Aligned with Google Antigravity 2026 ToS)
1. **Unmodified Official Runtime**: Directly invokes official `agy acp --stdio` installed via Google's official installer with SHA-512 verification. No binary tampering or User-Agent spoofing.
2. **Zero OAuth Token Extraction**: Never reads, extracts, caches, or logs Google OAuth tokens. All authentication uses official ACP `authenticate` / `logout` / `agy acp --login`.
3. **No Raw Model Proxy / OpenAI Wrapper**: Exposes only RP-Hub's internal `/v1/acp/*` interactive routes — never exposes `/v1/chat/completions` for ACP.
4. **Strict Per-User Multi-Tenant Isolation (No Subscription Sharing)**: Each authorized user receives a completely isolated runtime process and `$HOME` directory (`/data/users/<user_id>/acp-home`). Users must sign in with their own Google account; accounts never share a subscription.
5. **Interactive RP Safety Guardrails**: Automatically rejects all `session/request_permission`, filesystem, and terminal requests (`cancelled`) so RP prompts can never trigger an autonomous local agent loop. Background auxiliary tasks (memory summary, tag lookup, UI template, TTS helper) are blocked on ACP by default unless explicitly opted in.
6. **Quota Query Transparency**: Native ACP does not expose subscription remaining quota; displayed 5h/weekly quota bars come from the unmodified official CLI `agy usage --json` with a 60-second server-side TTL cache and no background polling.

---

## 2. Two Connection Modes (Switchable in Settings)

### Mode 1: Container Built-in / Local Server Mode (Default)
- The Docker image (`ghcr.io/wlgh01/rp:latest`) bundles the official `agy` CLI (`linux_amd64_musl` / `linux_arm64_musl`) at build time.
- **Permission Control**: The first Super Admin has built-in ACP enabled by default; admins can grant or revoke built-in ACP per account in **Settings → Advanced Settings → Super Admin Panel**.
- **In-Browser Headless Login (No SSH Required on Unraid/Docker)**:
  1. Open **Settings → API Connection → Google Antigravity ACP** → choose **Mode 1**.
  2. Click **Login to Google Antigravity** (or **Authorization Code Login**). When no local desktop browser exists, RP-Hub automatically launches official `agy acp --login` and displays a 2-step guide right inside the page:
     - **Step 1**: Open the official Google sign-in link in your browser and approve access.
     - **Step 2**: Paste the displayed authorization code (or callback URL) back into the input box and click **Submit**. Official `agy` completes the login inside your isolated user directory (`/data/users/<user_id>/acp-home/.gemini`).

### Mode 2: Desktop LAN Bridge (Reuse Windows / macOS / Linux `agy`)
If you already have `agy` installed and signed in on your desktop computer:
1. Run the standalone bridge on your desktop (Node.js 20+, zero npm dependencies):
   - **Windows**: Double-click `tools/start-acp-bridge.bat` or run `node tools/acp-bridge.mjs`
   - **macOS / Linux**: `node tools/acp-bridge.mjs`
   - Unless `--token` or `--unsafe-no-token` is provided, the bridge always generates a strong random access token (`RPH-ACP-...`) even on loopback (`127.0.0.1`) to prevent browser-based cross-origin quota abuse.
2. In RP-Hub **Settings → Google Antigravity ACP**, switch to **Mode 2 (Desktop LAN Bridge)**, enter the printed LAN URL (e.g. `http://192.168.1.50:8791/v1/acp`) and access token, then click **Refresh Status** and **Refresh Available Models**.

---

## 3. Daily Usage & Session Continuity
- **Long Context & Prompt Caching**: Consecutive RP turns on the same character + story branch automatically reuse the active ACP `sessionId` and send only incremental deltas.
- **Automatic Divergence Recovery**: Editing history, deleting messages, regenerating, switching branches, or changing system prompts automatically closes the old session and starts a clean session with full context.
- **Streaming & Stop Generation**: Streams both `agent_thought_chunk` (native reasoning) and `agent_message_chunk` (prose); clicking Stop immediately sends native `session/cancel`.

---

## 4. Verification Tests

```bash
node tools/test-acp-provider.mjs
node tools/test-server-multitenant.mjs
```
