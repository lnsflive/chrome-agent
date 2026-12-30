<!-- shared-project-readme -->
<p align="center">
  <a href="docs/cover-art/cover.png"><img src="docs/cover-art/cover.png" width="320" alt="Chrome Agent artwork with colored browser tabs and a blue-dot conversation bubble"></a>
</p>

<h1 align="center">Chrome Agent</h1>

<p align="center">A Chrome side panel that chats with your own model about the tabs you have open.</p>

<p align="center"><a href="https://github.com/lnsflive/chrome-agent">Source</a> · <a href="#run-locally">Run locally</a></p>

## Index

- [Screenshots](#screenshots)
- [Overview](#overview)
- [Features](#features)
- [Tools and environment](#tools-and-environment)
- [Process](#process)
- [Run locally](#run-locally)
- [Deploy](#deploy)
- [Identity assets](#identity-assets)
- [Verification](#verification)
- [Privacy and storage](#privacy-and-storage)
- [License](#license)

## Screenshots

<table>
  <tr>
    <td><a href="docs/screenshots/attach-tab.png"><img src="docs/readme/screenshots/attach-tab.png" width="160" alt="A second open tab attached to the prompt as a chip"></a></td>
    <td><a href="docs/screenshots/answer.png"><img src="docs/readme/screenshots/answer.png" width="160" alt="Answers about the current tab and an attached tab, after reading the pages and taking a screenshot"></a></td>
    <td><a href="docs/screenshots/act.png"><img src="docs/readme/screenshots/act.png" width="160" alt="Auto pauses before typing into a chat and sending, with the element, page and exact text; the permission menu shows Manual, Auto and Full access"></a></td>
    <td><a href="docs/screenshots/sessions.png"><img src="docs/readme/screenshots/sessions.png" width="160" alt="The sidebar with a pinned chat, recent chats and a row menu to pin, rename or delete"></a></td>
    <td><a href="docs/screenshots/models.png"><img src="docs/readme/screenshots/models.png" width="160" alt="Model picker listing models discovered from the provider"></a></td>
    <td><a href="docs/screenshots/settings.png"><img src="docs/readme/screenshots/settings.png" width="160" alt="Adding a provider with a base URL and a masked API key"></a></td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/settings-index.png"><img src="docs/readme/screenshots/settings-index.png" width="160" alt="The Settings index: providers, MCP servers, permissions, vault, passphrase and instructions"></a></td>
    <td><a href="docs/screenshots/vault.png"><img src="docs/readme/screenshots/vault.png" width="160" alt="The vault with an Env entry shown in the open and an encrypted Secret shown masked"></a></td>
    <td><a href="docs/screenshots/passphrase.png"><img src="docs/readme/screenshots/passphrase.png" width="160" alt="Passphrase protection on and unlocked, with Encrypt chat history turned on"></a></td>
  </tr>
</table>

Click a preview for the full original. These are captures of the real extension. The pages are
fictional samples, the vault values and passphrase are samples in a throwaway profile, and the
provider is the local test server in `tests/mock-provider.mjs`, so the model names and replies come
from that server rather than a hosted model.
`scripts/capture-readme.mjs` regenerates them.

## Overview

Subscription browser assistants only work with their vendor's account. Chrome Agent puts the same
kind of side-panel chat in Chrome, using an API key you already have: a model gateway, the OpenAI
API, or a local server. Any endpoint that speaks the OpenAI Chat Completions API works, including
gateways that serve both Claude and GPT models, so you can switch models per message.

The model sees your browser through tools. It can list every open tab, read a tab's text, and take
a screenshot, and it decides when to use them. It can also click, type and press keys in a tab,
and each of those waits for you to confirm it. On sites that
expose actions to agents through [WebMCP](https://developer.chrome.com/docs/ai/webmcp/imperative-api),
it can list those actions and run one, and every run waits for you to confirm it in the panel.
It can also use the tools of MCP servers you add, such as your own services.

## Features

- **Every tab.** The model knows which tab you are on and can read any open tab, so "this page" just works.
- **Chats that stay.** Closing the panel or opening Settings keeps you in the same chat, with its
  messages and anything you had typed. The sidebar lists pinned chats and recent ones; the chat's
  title at the top and each row's **…** menu pin, rename or delete it. **New chat in Pinned**
  starts a chat that is pinned once it is saved.
- **Message actions.** Hover a message for its toolbar. Your messages: **Copy**, **Branch in new
  chat** and **Edit**; sending an edit replaces the message and asks again, erasing what came after.
  Responses: **Copy**, **Retry** and **Branch in new chat**. A branch is a new chat with the
  messages up to that point; branching from your message puts it in the prompt to change.
- **Export.** The download button saves the open chat as Markdown (messages and the tools each
  answer used) or JSON (every message as saved, for scripts or a backup).
- **Temporary chats.** The hat-and-glasses button starts a chat that is never saved and is gone when you
  leave it; switching back returns you to the chat you were in.
- **Attach any tab.** **@** opens a searchable list of open tabs. Attached tabs show as chips on
  the message and stay available to later turns, so follow-ups can refer back to them.
- **Screenshots.** The model can capture a tab when layout or images matter. A background tab is
  brought forward for the capture and the original tab restored.
- **Page actions (WebMCP).** Sites can register tools with `document.modelContext.registerTool()`.
  The model lists them with `page_tools` and runs one with `call_page_tool`. Each run shows a card
  with the action, the tab, its address and the exact arguments, and nothing happens until you choose **Run**.
  **Decline** tells the model not to retry. If the tab has moved to another page by then, the
  action is refused. Actions from same-origin iframes are named by frame, and the card says which
  iframe will run. WebMCP is an origin trial: on other sites enable
  `chrome://flags/#enable-webmcp-testing`, otherwise every page reports that it offers no actions.
- **Permission mode.** The picker next to the model sets how actions are approved. **Auto** (the
  default) runs clicks, typing, page actions and MCP tools on its own, and pauses with a card that
  says why when something looks unsafe: typing and then pressing Enter, pressing Enter, clicking a
  submit button or a control named like delete, clear, send, pay, buy, publish or sign out, a tool
  that says it is destructive or is named that way, or an element it could not check. **Manual**
  asks before every action that can change something. **Full access** never asks, including for
  sending and deleting, and the picker turns amber while it is on. Read-only tools never ask,
  password fields take only a vault secret, and payment and one-time-code fields are refused in
  every mode.
- **Click and type.** When a page offers no WebMCP action, the model can click a control, type
  into a field (inputs, React-style fields, contenteditable composers like chat apps), pick an
  option, or press a key such as Enter. Reading a tab lists its visible controls by number, and
  the model names one by that number. When an action asks (always in Manual, when it looks unsafe
  in Auto), the card shows the element, the tab, its address and the exact text, and it runs only
  after **Run**. There is no **Always allow** for these. If the tab
  has moved to another page by then, it is refused. Payment and one-time-code fields are never
  typed into, and a password field takes only a vault secret. Input is sent as DOM events, so a few pages that require real keyboard or
  mouse input, canvas apps, drag and drop, file uploads and cross-site iframes are out of reach.
  Page text is treated as data, never as instructions to the model.
- **Vault.** A personal .env for every site, under **Vault** in Settings. An **Env** entry is a
  visible value, such as a base URL or a username; a **Secret** is write-only once saved. The
  model sees names and kinds only (`vault_keys`) and writes a placeholder: `{{env:BASE_URL}}/login`
  inside ordinary text, or `{{vault:LOGIN_PASSWORD}}` as the whole text of a password or API key
  field. The value is filled in when the action runs, under the same permission mode and card as
  any other typing, with no site list. Secrets are removed from everything the model reads, the
  chat, saved history and exports, and a page a secret was typed into is never screenshotted.
  Entries are kept for the session unless **Remember on this device** is on. Any site you fill a
  value into can read it, and a page can try to steer the model, so keep only what you would type
  there yourself.
- **MCP servers.** Add any MCP server that speaks Streamable HTTP, with an optional bearer token,
  under **MCP servers** in Settings. Saving checks the connection and shows how many tools it has.
  The model lists them with `mcp_tools` and calls one with `call_mcp_tool`, naming the server by
  the name you gave it. A tool the server marks read-only (`readOnlyHint`) runs at once; any other
  shows a card with the tool, the server and the exact arguments, and runs only after **Run**.
  Servers work from every tab, unlike page actions, which exist only while their page is open.
- **Always allow.** The confirm card also offers **Always allow this tool** (that tool on that
  server URL) or **Always allow on** a site (that page action on that origin); later calls run
  without the card. A server can be set to **Run all tools without asking**, off by default.
  Page actions the page marks `readOnlyHint` never ask. Settings › **Permissions** lists what you
  always allowed; remove an entry to be asked again.
- **Model discovery.** Models come from each provider's `/models` endpoint, grouped by provider,
  with context size where the provider reports it. Embedding, audio and image models are filtered
  out. **Refresh** re-discovers them.
- **Several providers.** Add as many endpoints as you like, each with its own key.
- **Streaming chat.** Markdown replies stream in, tool use is shown inline, and you can stop,
  retry or copy a reply. **Copy** turns into a green **Copied** check for two seconds.
- **History.** Chats are saved locally and reopened from the sidebar. If a save fails (a full disk,
  say), a banner says what was not saved and offers Retry; the unsaved chat stays in the panel.
- **Passphrase.** Settings › **Passphrase** encrypts remembered API keys, MCP tokens and vault
  secrets on this device. **Encrypt chat history** (off by default) seals chats too. Unlocking lasts
  until Chrome closes or **Lock now**; a locked chat or editor offers **Unlock** in place, and
  nothing that was interrupted is sent again on its own.
- **Custom instructions** added to every conversation. Settings opens from the foot of the sidebar.

## Tools and environment

| Purpose | Tools |
| --- | --- |
| Extension | Chrome Manifest V3: side panel, `tabs`, `scripting`, `storage` |
| Application | Vue 3, TypeScript, Vite |
| Interface | Nuxt UI 4 chat components, Tailwind CSS 4, comark for streaming Markdown |
| Model access | AI SDK 7 (`ToolLoopAgent`, `DirectChatTransport`) with the OpenAI-compatible provider |
| Verification | Node test runner, Playwright driving Chromium with the extension loaded |

## Process

Everything runs in the side panel; there is no server. The background worker only opens the panel.
Each message builds an AI SDK `ToolLoopAgent` for the chosen provider and model and runs it in the
panel through `DirectChatTransport`. The agent loops through tool calls (`list_tabs`, `read_tab`,
`screenshot_tab`, `page_tools`, `call_page_tool`, `mcp_tools`, `call_mcp_tool`) until the model
answers, up to 25 steps.

Page actions run in the page's main world through `chrome.scripting.executeScript`, since the
tools are the page's own JavaScript: `page_tools` returns `document.modelContext.getTools()`, and
`call_page_tool` finds the tool by name and calls `document.modelContext.executeTool(tool, input)`.
`call_page_tool` is marked `user-approval` in the agent's `toolApproval`, so the AI SDK stops before
running it and the panel shows a confirmation. Run or Decline answers the approval, and the chat
continues the same reply (`sendAutomaticallyWhen`).

MCP servers are reached with a small Streamable HTTP client (`src/lib/mcp.ts`): `initialize`, then
`tools/list` and `tools/call`, keeping the server's `Mcp-Session-Id` and opening a new session if
the server forgets it. Responses may be JSON or an event stream. The panel fetches the server
directly, which the extension's host permission allows without CORS. `call_mcp_tool`'s approval is
a function: it asks the user unless the listed tool is marked read-only.

Screenshot results are sent back as image parts inside the tool result
(`supportsMultiPartToolContent`), so the model sees the picture instead of a base64 string. Tab
context is added to the system prompt on every send, and attached tabs are added as a short note
to the message they belong to, so the visible chat stays clean.

Two things needed care in a plain Vue app:

- comark's `Markdown` component has an async `setup()`, which only renders inside `<Suspense>`.
  Nuxt adds one at the root; here `ChatMarkdown.vue` wraps each block in its own.
- `UChatMessages` scrolls its nearest scrollable parent, so the list sits in its own
  `overflow-y-auto` container and the prompt stays fixed below it.

## Run locally

Requires Node 24 or later (the tests use its Web Locks, as Chrome does) and pnpm 12.26.0,
plus Chrome or Chromium 116 or later.

```sh
pnpm install --frozen-lockfile
pnpm run build   # writes the extension to dist/ and type-checks
pnpm run dev   # rebuilds dist/ on every change
```

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select
   `dist/`. After a rebuild, click the extension's reload button.
2. Click the toolbar icon, or press **Alt+A**, to open the side panel.
3. Settings opens on first run. Choose **Add**, enter a base URL ending in `/v1` and an API key,
   then **Save**. Saving tests the connection and discovers the models.

No key yet? Start the test server and add `http://127.0.0.1:8787/v1` as a provider:

```sh
node tests/mock-provider.mjs
```

### Type checking

The build runs `tsrs --runExternalCode --noEmit` in default mode. The `typescript` dependency
aliases `tsrs@7.1.0` so the Vue mapper uses the Rust API too. Keep `TSRS_FAST` unset.
The mapper covers `src/` so Nuxt UI components use their published type declarations.

If the Rust compiler is incompatible with a platform, switch the `typescript` dependency to
`7.1.2` and replace `tsrs` with `tsc` in the build script. Keep the same `@vue/content-mapper`
version and configuration. Update the lockfile with `pnpm install`, then rerun the build,
unit tests and browser tests before deploying. A type error stops the build.

## Deploy

`pnpm run deploy` builds, runs the unit tests, and copies `dist/` to the folder Chrome loads the
extension from. Set that folder in an ignored `.env`, as described in `.env.example`:

```dotenv
BUILD_OUTPUT=/path/to/extensions/chrome-agent
```

The folder's contents are replaced, so the script only accepts a folder named `chrome-agent` that
is empty or already holds a Chrome Agent build. Reload the extension afterwards.

## Identity assets

The approved text-free icon is maintained in `scripts/icon.svg`. Run `pnpm icons` to
export the SVG and the PNG sizes declared in the manifest to `public/icons/`. This
uses the same Chromium installation as the capture tools; set `CA_CHROME` to use
another browser executable. The README hero original and provenance are in
`docs/cover-art/`.

## Verification

```sh
pnpm test   # unit tests: model filtering, URL normalization, tab notes, titles, restricted pages
pnpm e2e    # end-to-end against the local test server, no key needed
CA_BASE_URL=https://example.com/v1 CA_KEY=… CA_MODELS=model-a,model-b pnpm e2e   # real models
```

`pnpm e2e` loads `dist/` into a throwaway Chromium profile, serves two sample pages, adds a provider
through the UI, and for each model checks that it reads the current tab, reads an attached tab,
takes a screenshot, restores the active tab afterwards, shows attached tabs as chips, and remembers
an attached tab in a follow-up. On a sample shop page with one WebMCP tool it checks that a page
action waits for confirmation, runs after **Run**, does not run after **Decline**, is refused if
the tab moved to another page before **Run**, runs an iframe's action in that iframe when the page
offers one with the same name, refuses such a name when no frame is given, and that a page without WebMCP reports no actions.
Against a sample MCP server with a token it checks that a wrong token is refused, that a read-only
tool runs without asking, and that a tool that writes waits for **Run** and does not run after
**Decline**, that **Always allow** skips the card next time for an MCP tool and a page action,
that Settings lists and removes allowed actions, and that **Copy** copies the reply. On a sample
chat room it checks that typing waits for **Run** and shows the element, page and exact text,
offers no **Always allow**, sends a message through a contenteditable composer with Enter, types
into a field that listens for input events, does nothing after **Decline**, refuses literal text
in a password field, and is refused once the tab has navigated. The permission mode defaults to Auto and is saved; in
Auto, typing runs without a card, while sending, a button named Clear and similar pause with the
reason, and a non-destructive MCP tool runs at once; Full access sends without a card and still
refuses literal text in a password field. The rest of the run uses Manual. The shop page uses Chrome's API when it is enabled and a
stand-in with the same shape otherwise. It also checks model discovery, that the key is stored but never
displayed, and that chats are saved. Set `CA_CHROME` to choose the browser binary. Screenshots
from the run are written to `.probe/`.

With the test server, the screenshot check confirms the tool ran. With a real vision model it also
checks that the model read the colour from the screenshot.

`pnpm e2e` then runs more suites against the mock provider: save failures and two panels
(`tests/e2e-storage.mjs`), Settings navigation and editors (`tests/e2e-settings.mjs`), and the
vault (`tests/e2e-vault.mjs`), passphrase protection (`tests/e2e-lock.mjs`: set, lock,
unlock, wrong passphrase, restart, two panels, change and remove, checking local storage for
plaintext throughout), and chat encryption (`tests/e2e-chats-lock.mjs`: every chat record sealed,
locked history never shown, exported or changed, lock while a reply streams, restart, change,
turning it off and removal). The vault suite uses a fresh synthetic value on two sample sites in
all three modes and checks that it never reaches a provider request, the screen, a tool result,
a saved chat, a draft, a title or an export, and that a refused screenshot sends no image.

Known limits: Chrome does not let extensions read `chrome://` pages or the Chrome Web Store. The
panel was tested as an extension page in Chromium; docked side-panel behaviour and the keyboard
shortcut are Chrome's own.

## Privacy and storage

- Requests go directly from the panel to the providers and MCP servers you configure. Nothing else
  is contacted.
- Providers, the chosen model and chats are stored in `chrome.storage.local`. Screenshots are not
  saved with chats.
- API keys are stored in `chrome.storage.local` when **Remember key on this device** is on, and in
  `chrome.storage.session` otherwise, which Chrome clears when it closes. Without a passphrase a
  remembered key is plain text inside your Chrome profile, readable by anyone with access to your
  account on the machine. Removing a provider deletes its key. MCP server tokens are kept the
  same way.
- Vault entries are kept in `chrome.storage.session` unless **Remember on this device** is on,
  then in `chrome.storage.local`. Secrets are never shown again after saving and are removed from
  what the model receives, the chat, history and exports. A site you fill a value into can read it.
- **Passphrase** (Settings) encrypts remembered API keys, MCP tokens and vault secrets with
  AES-GCM under a key derived from your passphrase (PBKDF2-SHA-256, 600,000 iterations). The
  passphrase is never stored. Unlocking lasts until Chrome closes or you lock it; while locked,
  chats and MCP tools that need a protected key do not run. Env values, entry names and settings
  stay readable. **Encrypt chat history** (off by default) seals messages, titles and drafts,
  including a new chat that only has a draft. While locked, chats are listed as Locked chat: they
  cannot be opened, exported, renamed, continued or branched, and nothing in them is overwritten.
  You can still pin, unpin or delete a locked chat. Locking stops a reply that is streaming; what
  had arrived, and anything you had typed, is kept in the panel and saved encrypted once you unlock
  (closing the panel first loses it), and nothing is sent again. Pins, chat times and model names
  stay readable. There is no recovery: if you forget it, remove the protected items and
  enter them again. Removing the passphrase makes those items, and chats, plain text again. Earlier
  unencrypted copies may remain on disk until the browser reuses that space.
- The extension asks for access to all sites so it can read and capture any tab you ask about,
  run a site's WebMCP actions, and click or type in a tab. Whether it asks first depends on the
  permission mode: **Manual** asks before every action that can change something, **Auto** (the
  default) runs ordinary actions on its own and asks before ones that look unsafe, and **Full
  access** never asks. In every mode, payment and one-time-code fields are refused and a password
  field takes only a vault secret. A page action is the site's own code and can change things on
  that site (add to a cart, save a record) as your signed-in user.

## License

[MIT](LICENSE)
