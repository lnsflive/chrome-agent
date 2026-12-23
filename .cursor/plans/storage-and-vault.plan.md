---
name: "Storage, vault and passphrase lock"
overview: "Stop losing chats when storage fills, add a vault of env values and secrets the model uses by name without seeing them, and an optional passphrase that encrypts secrets at rest."
todos:
  - id: unlimited-storage
    content: "Add unlimitedStorage to public/manifest.json so chrome.storage.local is not capped at about 10 MB."
    status: pending
  - id: save-failure-toast
    content: "Catch failed writes in saveChat, saveDraft and saveSettings and show a toast that names the cause and points to deleting or exporting chats; keep the unsaved chat in memory."
    status: pending
  - id: save-failure-e2e
    content: "E2e: make chrome.storage.local.set reject once and check the toast shows and the chat is still on screen."
    status: pending
  - id: settings-in-sidebar
    content: "Move Settings from the header to the bottom of the sidebar, and split it into sections (Providers, MCP servers, Permissions, Vault, Passphrase, Instructions) so it can grow."
    status: pending
  - id: vault-store
    content: "Add src/lib/vault.ts: named entries {name, kind: env|secret, sites[], remember}; secret values kept like provider keys (local or session) and never returned to the panel UI."
    status: pending
  - id: vault-settings-ui
    content: "Settings > Vault: add, edit, remove entries; secret values write-only (shown as dots); env values visible; allowed sites per entry."
    status: pending
  - id: vault-tool
    content: "Add a vault_keys tool that lists names, kinds and allowed sites, never values, and teach the instructions the {{env:NAME}} and {{vault:NAME}} placeholders."
    status: pending
  - id: vault-substitution
    content: "Resolve placeholders in act_in_tab only inside the page script, after the page and site checks; a secret is allowed into a password field only on its allowed sites."
    status: pending
  - id: vault-redaction
    content: "Keep secret values out of tool results, saved chats, exports and the confirm card (the card shows the placeholder); unit-test that a value never appears in stored messages."
    status: pending
  - id: vault-e2e
    content: "E2e: login page signs in through {{vault:…}} on its allowed site, is refused on another origin, raw text into the password field stays refused, and the value is absent from storage and export."
    status: pending
  - id: lock-crypto
    content: "Add src/lib/lock.ts: PBKDF2 passphrase to an AES-GCM key held in chrome.storage.session; encrypt and decrypt helpers with a per-record IV and a verifier."
    status: pending
  - id: lock-secrets
    content: "When a passphrase is set, encrypt vault secrets, provider API keys and MCP tokens at rest; until unlocked, chats stay readable and sending or MCP calls show an Unlock prompt."
    status: pending
  - id: lock-chats-option
    content: "Optional setting to also encrypt chats, drafts and titles; history shows a locked state until unlocked."
    status: pending
  - id: lock-ui
    content: "Settings > Passphrase: set, change (re-encrypt), remove, and an unlock prompt per Chrome session; warn that a forgotten passphrase cannot be recovered."
    status: pending
  - id: lock-e2e
    content: "E2e and unit: records on disk are ciphertext, a wrong passphrase is refused, a browser restart locks again, change and remove re-encrypt correctly."
    status: pending
  - id: docs-storage-vault
    content: "README: storage, vault and passphrase sections, privacy section rewritten for what encryption does and does not cover; regenerate screenshots."
    status: pending
isProject: true
---

# Storage, vault and passphrase lock

Chats never disappear silently, the agent can sign in and fill environment values without the
model ever seeing a secret, and anyone who wants it can encrypt secrets (and optionally chats) at
rest behind a passphrase.

## Current state

2026-12-23, `main` at `fcd9b27`. Nothing in this plan is built yet. What exists today is in
[reference/product.plan.md](reference/product.plan.md). Next todo: `unlimited-storage`.

## Problem

- Chats, drafts, settings, provider keys and MCP tokens all live in `chrome.storage.local`
  (or `chrome.storage.session` for keys not remembered), as plain JSON in the Chrome profile. The
  storage files can be read with `strings` without Chrome running.
- The manifest has no `unlimitedStorage`, so `chrome.storage.local` is capped at about 10 MB.
  `saveChat` calls in `ChatView.vue` have no error handling: once full, saves fail silently and
  the chat is lost on the next panel open.
- Password, payment and one-time-code fields are refused in every permission mode, so the agent
  cannot sign in on its own.

## Decisions in force

- **Placeholders, not values.** The model writes `{{env:NAME}}` or `{{vault:NAME}}`. The extension
  swaps the value in at the last moment, inside the page script, after the address check. A
  secret's value never reaches the model, history, exports or the confirm card.
- **Env values are not secret.** They may appear in chat, cards and exports. Use them for base URLs,
  test emails and account names.
- **Site lock.** Each secret lists the origins it may be typed into. Anything else is refused with
  a message naming the entry and the origin.
- **Password fields.** Raw text into a password, payment or one-time-code field stays refused in
  every mode. A vault secret may go into a password field only on its allowed sites.
- **Approvals.** Typing a secret follows the permission mode like any other input, with the reason
  "uses a vault secret" added to Auto's pause list.
- **Passphrase is opt-in.** Without one, behaviour is today's. With one: PBKDF2 (high iteration count,
  per-install salt) to an AES-GCM key, held only in `chrome.storage.session`, so closing Chrome locks
  it. No recovery. Level 2 (secrets, API keys, MCP tokens) by default when a passphrase is set;
  chats are a separate checkbox.
- **What encryption does not cover.** It protects at rest and while locked. While unlocked, the
  extension and anything controlling the running browser can use secrets. A page that receives a
  typed value can read it, and the site lock is the guard there.

## Settings layout

Settings leaves the header and becomes the last item at the bottom of the sidebar, so the header
keeps only chat actions. Inside Settings, each area is its own section with a short list on the left
or a stacked list in the narrow panel. The vault and passphrase UI todos build on
`settings-in-sidebar`.

## Acceptance

- A failed save shows a toast, and the chat stays on screen until a later save succeeds.
- With a vault entry for a login page, the agent signs in using the placeholder. The value appears
  nowhere in `chrome.storage.local`, in the export or in the model's request bodies (checked
  against the mock provider's request log).
- With a passphrase set, no secret appears in plaintext in the profile's storage files, and a
  restarted browser asks to unlock before the model can be used.

## Related

- Ideas and follow-ups not yet acted on: [reference/suggestions.plan.md](reference/suggestions.plan.md).
