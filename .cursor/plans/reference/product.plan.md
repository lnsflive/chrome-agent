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
- Password, payment and one-time-code fields are refused in every mode.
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
  mode) and Instructions. First run without a provider opens Providers with Add.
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

## Storage

- One key per record in `chrome.storage.local` (`src/lib/store.ts`): chat pointers and immutable
  revisions, title, pin, draft and tombstone per chat; each setting, provider, MCP server and
  Always allow; credentials in local storage when remembered and session storage otherwise.
  Legacy installs are migrated once, restart-safe.
- Panels write concurrently without a lock; each queues its own writes (`src/lib/saves.ts`). A
  conversation two panels both changed is kept as a "from another window" chat. Deleted chats stay
  deleted in every panel.
- Failed writes show in a persistent banner with Retry; unsaved chats stay in memory and are
  listed as Not saved. `unlimitedStorage` removes the 10 MB cap. Screenshots are stripped before
  saving. Minimum Chrome 116 (a fallback covers `getKeys`). Details:
  [../storage-and-vault/storage.plan.md](../storage-and-vault/storage.plan.md).

## Verification and deploy

- `pnpm test` (unit, including storage over an in-memory `chrome.storage`), `pnpm e2e`
  (Playwright, mock provider, sample pages) and `node tests/e2e-storage.mjs` (save failures and
  two panels in the real UI).
- `node scripts/capture-readme.mjs` after `pnpm build` regenerates README screenshots.
- Deploy: see the README's Deploy section. The repository is public: no internal hosts, LAN
  addresses or local paths in it.
