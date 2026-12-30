---
name: "What Chrome Agent does today"
overview: "The delivered features, the rules each one follows and where they live in the code, as the baseline every plan builds on."
---

# What Chrome Agent does today

A Chrome side-panel chat over the user's own OpenAI-compatible provider. The model reads and acts on
the user's tabs through tools. Stack: Vue 3, Nuxt UI 4, AI SDK 7 (`ToolLoopAgent`,
`DirectChatTransport`), MV3 extension, Playwright e2e against `tests/mock-provider.mjs`.

## Contents

- [Reading the browser](#reading-the-browser)
- [Acting on pages](#acting-on-pages)
- [Permission modes](#permission-modes)
- [Page actions and MCP servers](#page-actions-and-mcp-servers)
- [Chats and sessions](#chats-and-sessions)
- [Settings](#settings)
- [Vault](#vault)
- [Passphrase](#passphrase)
- [Storage](#storage)
- [Verification and deploy](#verification-and-deploy)

## Reading the browser

- Tools `list_tabs`, `read_tab`, `screenshot_tab` (`src/lib/tabs.ts`). The model knows the active tab
  from the instructions, so there is no current-tab chip.
- **@** attaches tabs as chips on a message. They are noted on that message for later turns.
- `read_tab` also returns a numbered list of visible controls (`listElements` in `src/lib/input.ts`).

## Acting on pages

- `act_in_tab` clicks, types, picks a select option, or presses an allowed key on a numbered element
  (`src/lib/input.ts`). It is bound to the tab id and the page address it was read from, and
  refused if the tab has navigated.
- Typing uses the native value setter plus `input`/`change` events (React-style fields), and
  `execCommand('insertText')` for contenteditable composers.
- Payment and one-time-code fields are refused in every mode. Password fields take only a vault
  Secret (see [Vault](#vault)).
- Input is DOM events, not trusted input. Out of reach: pages that require `isTrusted`, canvas,
  drag and drop, file upload, cross-origin iframes. `chrome.debugger` is the fallback and was left
  out for its banner.
- Page text is data, never instructions (stated in the model's instructions).
- The confirm card names the element as the page describes it, and retries the lookup for a few
  seconds while a page rebuilds the element.

## Permission modes

The picker next to the model (`src/components/PermissionPicker.vue`) is stored as
`settings.permissionMode`, synced across panels. Logic lives in `src/lib/agent.ts`
(`inputApproval`, `pageApproval`, `mcpApproval`), and risk rules in `src/lib/permissions.ts`.

- **Auto** (default): runs on its own, pauses with the reason for Enter or send, submit buttons,
  risky-named controls (delete, clear, send, pay, buy, publish, sign out…), tools marked
  `destructiveHint` or with risky names, and elements it could not check.
- **Manual:** every action that can change something waits for Run.
- **Full access:** nothing waits. Shown in the warning colour.
- Read-only tools never ask. "Always allow" applies to page actions (per origin) and MCP tools
  (per server URL), not to page input.

## Page actions and MCP servers

- WebMCP: `page_tools` and `call_page_tool` (`src/lib/webmcp.ts`). Frame-aware, and bound to the
  page address.
- MCP servers over Streamable HTTP with an optional bearer token: `mcp_tools` and `call_mcp_tool`
  (`src/lib/mcp.ts`).

## Chats and sessions

- Chats persist across panel close and Settings. The last open chat and per-chat drafts are restored.
- Header: New chat, Toggle sidebar, centred title menu (Pin, Rename, Delete), temporary chat
  toggle (hat-glasses icon, highlighted when on), Export (Markdown or JSON).
- Sidebar: Pinned (with "New chat in Pinned") and Recents, each row with rename and actions, and a
  fixed Settings footer.

## Settings

- Opens from the sidebar footer onto an index: Providers, MCP servers, Permissions (shows the
  mode), Vault (shows the entry count), Passphrase (Off, Locked or On) and Instructions. First run without a provider opens Providers with Add.
- Back goes editor → section → index → chat; Escape closes a menu or dialog first, then goes
  Back. Focus returns to the row that opened the screen, or to the sidebar toggle.
- Editors keep a local draft: Cancel discards, Back on a changed form asks Keep editing or
  Discard, a failed test or save keeps the editor open with an inline error. Removal is
  confirmed by name. Instructions save explicitly.
- Permissions is the composer's mode setting with each mode explained, plus Always allowed
  entries with their site or server and a revoke button.
- The chat stays mounted under Settings: replies keep streaming, drafts and temporary chats stay.
- Temporary chats are never saved, and leaving one returns to the chat that was open before.
- Message toolbar, always visible icons with tooltips. Your messages: Copy, Branch in new chat,
  Edit (resend, erasing what follows). Responses: Copy, Retry, Branch.
- The scroll-to-end button sits above the prompt box. The prompt refits on open
  (`ResizeObserver`).

## Vault

A personal .env for every site, in all three permission modes, with no site list and no extra
approval (`src/lib/vault.ts`, `src/lib/redact.ts`, Settings → Vault).

- Entries are named `[A-Za-z_][A-Za-z0-9_]*`, kind Env (visible, reusable, listed with its value)
  or Secret (write-only: the editor shows a mask and Replace). Session only by default; Remember
  keeps one in local storage, unencrypted until a passphrase exists. Each save writes an immutable
  record, `vault:<id>:<rev>` metadata and `vaultval:<id>:<rev>` value in one storage call in one
  area, then removes only older records, so a delayed cleanup never removes a newer save. The
  newest complete record is current. A move to session only that cannot remove the remembered
  record is withdrawn and reported ("still remembered"); if the withdrawal also fails, the row
  warns that an older copy is on this device. Removal reports a failed cleanup.
- `vault_keys` returns names, kinds and placeholders only. In `act_in_tab` text, `{{vault:NAME}}`
  is a Secret and must be the whole text; `{{env:NAME}}` can sit inside text; both expand once,
  in trusted extension code, at execution. Missing, duplicate and wrong-kind entries are refused
  on the card (Run disabled, with the reason) and again before the fill. An entry changed after
  the action was approved is refused. A Secret goes into a password field or a plain
  input/textarea only.
- Redaction: every tool result and error, outgoing provider messages and instructions, the live
  conversation (sent, edited, branched and streaming messages), saved chats, titles, drafts and
  both exports. Plain, JSON-escaped and URL-encoded forms are masked as `[secret removed]`.
  Replaced and removed secrets stay masked for the session. An address that held a secret becomes
  `https://redacted.invalid/page/<uuid>`, mapped back to the exact address by trusted code, so
  navigation checks still compare the real page.
- Fields holding a typed Secret are listed without a value. A document a Secret was typed into is
  recorded by document id before the fill and never captured; nothing is typed if that cannot be
  recorded. The chat's Markdown keeps the mask and placeholders literal.

## Passphrase

Optional encryption of remembered provider keys, MCP tokens and vault Secret values
(`src/lib/lock.ts`, `src/lib/protect.ts`, `src/lib/unlock.ts`, Settings → Passphrase).

- PBKDF2-SHA-256 (600,000 iterations, random salt per passphrase) derives an AES-GCM-256 key.
  Each record is sealed with a fresh IV and its storage key, format and key version as
  authenticated data. An encrypted verifier tells a wrong passphrase apart. The passphrase is
  never stored; the unlocked key sits in session storage, shared by panels, until Chrome closes
  or Lock now.
- Set, change and remove convert in one storage call after removing every copy nothing uses
  (older vault revisions, orphan values, remembered copies behind session-only entries), then
  sweep for saves that raced the switch. Unreadable records stop a conversion unchanged.
- Locked: rows say Locked or Encrypted · Locked, editors explain, chats and MCP calls that need a
  protected key fail before any request, typing a remembered Secret is refused, and new
  remembered secrets cannot be saved. Session-only entries and credentials work as before.
- Env values, names and settings stay readable. Encrypt chat history (Settings → Passphrase, off
  by default) also seals revisions, renamed titles and drafts whole and the automatic title in
  each pointer; revision ids, times, model and pins stay readable for listing. While locked the
  sidebar lists Locked chat (Pin, Unpin and Delete only), opening one shows an Unlock screen in
  place of the chat (no prompt, no export), and every content write is refused, so nothing is
  overwritten. Locking closes any open saved-kind chat, including a new one with only a draft:
  the typed text and a stopped reply stay in memory (not shown in the save banner), the chat
  reopens on unlock, or when the passphrase is removed in another window, with them, and they
  are saved, never resent. Unlock replays only saves the lock deferred; other failed saves keep
  the banner's Retry. A failed delete is never retried, by Retry or after unlock: it removes
  nothing (the tombstone is written first; once it is, the delete has succeeded and key cleanup is
  best-effort), keeps the chat, its draft and pending saves, and a
  toast says to delete it again from its menu. Locked chats can still be deleted on purpose. Text
  restored into a prompt is not saved back, so a panel that opens a chat never writes an older
  draft over a newer one. A passphrase change keeps
  the chat setting in force when it commits; open Passphrase screens follow the switch.

## Storage

- One key per record in `chrome.storage.local` (`src/lib/store.ts`): chat pointers and immutable
  revisions, title, pin, draft and tombstone per chat; each setting, provider, MCP server and
  Always allow; credentials in local storage when remembered and session storage otherwise.
  Legacy installs are migrated once, restart-safe.
- Panels write concurrently; each queues its own writes (`src/lib/saves.ts`). Chat writes, the
  background sweep and protected writes hold one cross-window lock shared, which only a passphrase
  conversion holds exclusive, so writers never wait for each other and wait at most 10 s for a
  conversion ([F-001](../archive/storage-and-vault/findings/F-001-protected-write-lock.plan.md)). A
  conversation two panels both changed is kept as a "from another window" chat. Deleted chats stay
  deleted in every panel.
- Failed writes show in a persistent banner with Retry; unsaved chats stay in memory and are
  listed as Not saved. `unlimitedStorage` removes the 10 MB cap. Screenshots are stripped before
  saving. Minimum Chrome 116 (a fallback covers `getKeys`). Details:
  [../archive/storage-and-vault/storage.plan.md](../archive/storage-and-vault/storage.plan.md).

## Verification and deploy

- `pnpm run build` bundles with Vite and checks types with default-mode `tsrs`.
  The Vue mapper uses the same compiler through the `typescript` alias. The README
  describes the explicit TypeScript 7.1.2 fallback for compatibility issues.

- `pnpm test` (unit, including storage, vault, passphrase and chat encryption over an in-memory
  `chrome.storage` with deterministic gates), `pnpm e2e` (Playwright, mock provider, sample pages;
  it chains `tests/e2e-storage.mjs` for save failures and two panels, `tests/e2e-settings.mjs` for
  Settings, `tests/e2e-vault.mjs` for the vault with a synthetic marker on two origins,
  `tests/e2e-lock.mjs` for passphrase protection and `tests/e2e-chats-lock.mjs` for chat
  encryption).
- `node scripts/capture-readme.mjs` after `pnpm build` regenerates README screenshots, including
  Settings, the vault and the passphrase screen with sample values.
- Deploy: see the README's Deploy section. The repository is public: no internal hosts, LAN
  addresses or local paths in it.
