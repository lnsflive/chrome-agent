---
name: "Storage layout and save recovery"
overview: "How chats, settings and credentials are stored one key per record so panels write concurrently without a lock, how save failures are shown and recovered, and how that was verified."
---

# Storage layout and save recovery

## Layout

One key per record. A write sets or removes only the keys of the change it makes, so two panels
never read-modify-write the same key. `src/lib/store.ts` holds the layout and migration.

| Key | Holds |
| --- | --- |
| `meta:<id>` | `{ rev, base, updatedAt, model, title }`: pointer to the current revision, automatic title |
| `chat:<id>:<rev>` | `{ base, messages }`: immutable revision; `base` is the revision it was written on |
| `title:<id>`, `pin:<id>`, `draft:<id>` | a user's rename, pinned, typed but unsent |
| `deleted:<id>` | tombstone, authoritative on every read |
| `openChat`, `pendingPin` | chat to reopen; pin for a chat started in Pinned |
| `pref:<field>` | `providerId`, `model`, `systemPrompt`, `permissionMode` |
| `provider:<id>`, `mcp:<id>`, `allow:<key>` | one provider, MCP server or Always allow |
| `cred:<id>` | key or token: local storage when remembered, session storage otherwise, never both |
| `models:<id>` | model list cache |
| `layout` | `2` once migrated |

## Decisions

- **Per-record keys, not a lock.** A Web Lock shared by all panels serialized writes, but one
  stalled page froze every other panel's saves (observed in the e2e). Per-record keys make
  concurrent writes safe without coordination, so each panel stays responsive.
- **Per-panel queue.** Each panel's writes run in order (`exclusive` in `src/lib/saves.ts`), so
  this panel's late retry cannot overwrite its own newer edit. It does not coordinate panels; the
  layout does.
- **Immutable revisions, resolved on listing.** Saves never delete. Two panels can write on top of
  the same revision before either sees the other's; the pointer names one. When chats are listed,
  revisions on the line to the current one are removed, and any other revision is moved into its
  own chat titled "… · from another window". No saved conversation is dropped.
- **Authoritative tombstones.** Deletion writes `deleted:<id>` first, then removes the chat's keys.
  Every read (list, load, draft, open chat) honours it, so a save that raced the delete or a
  cleanup that failed cannot bring the chat back; the next listing removes leftovers. A delete that
  fails writes no tombstone, so the chat can still be saved. Saves also check the tombstone, which
  avoids writing to a deleted chat but is not what keeps it deleted.
- **Persistent banner, not a toast.** `SaveFailures.vue` lists every failing record by what the
  user recognises, with Retry and, for a full disk, Export. It stays over chat and Settings until
  each record's latest write succeeds, and never quotes the error text. Capacity is detected from
  quota and no-space messages only.
- **Not saved rows.** A chat whose save fails stays in memory and is listed in the sidebar marked
  Not saved, so switching away does not strand it. Closing the panel loses it, and the banner says so.
- **Fresh credential ids.** Saving a provider or MCP server writes its key under a new id first,
  then the item pointing at it, then removes the old item's key. A failure at any step leaves the
  old endpoint paired with its old key; a failed cleanup leaves only an orphan key.
- **Save on state change.** The question is saved when it appears in the SDK's messages (a watch
  on user messages), not when `sendMessage()` is called: the SDK awaits file preparation, and for
  edits clears its queue, before adding the message. The reply is saved again on finish.
- **Editors own their retries.** A provider or MCP editor stays open after a failed save, and its
  Save is the retry; the banner does not replay the older edit. Leaving the editor drops the notice.
  Custom instructions are edited as a local draft so a failed save never empties the box.
- **Settings reloads queue behind the panel's writes.** A storage change from this panel or
  another reloads settings through the same per-panel queue. Run outside it, a reload could read
  storage halfway through a save (key written, item not yet) and the next save, which writes the
  difference against memory, would delete the item it never saw. Saving copies settings as JSON:
  items kept from the reactive list are proxies that `structuredClone` rejects.
- **Migration is idempotent.** Legacy records map to fixed keys, the copy never overwrites an
  existing key, legacy keys are removed after the copy, and the marker is written last, so an
  interrupted or failed cleanup is redone on the next start and concurrent starts agree. Automatic
  titles carry over in `meta`; only renames become `title:` keys. Session credentials stay in
  session storage.
- **Chrome 116.** `getKeys()` is used where present (Chrome 130+); otherwise keys are read with
  `get(null)`. The manifest minimum stays 116.

## Verification

Run against the build of this change on 2026-12-23.

- `pnpm test`: 33 pass, including 21 in `tests/storage.test.ts` over an in-memory `chrome.storage`
  (`tests/fake-chrome.ts`) with simulated panels (`tests/panels.ts`) and gated operations: both
  two-panel interleavings on one revision, stale retry, in-flight save racing a delete, tombstone
  with failed cleanup, failed delete, overlapping rename and pin, overlapping settings, local and
  session credential write and cleanup failures, credential area switch, and migration (populated,
  failed cleanup, interrupted copy with newer writes, concurrent start, no `getKeys`).
- Each reported defect was reintroduced in turn and its test failed: sibling revision dropped,
  marker written before cleanup, automatic title lost, no `getKeys` fallback, tombstone ignored on
  load.
- `node tests/e2e-storage.mjs`: 39 pass in the real extension: sustained and one-shot failures,
  question saved while the reply streams, edited question saved before its reply, failed first save
  recovered on finish, temporary chat never saved, draft recovery by chat id in the prompt and in a
  new panel, provider, MCP (session token) and instructions editors keeping edits, two panels with
  overlapping settings, rename, same-chat conflict and in-flight delete, and a failed delete (since
  2026-12-29 never retried: it keeps the chat, explains itself, and is deleted again from the menu).
- `pnpm e2e`: 78 pass.
