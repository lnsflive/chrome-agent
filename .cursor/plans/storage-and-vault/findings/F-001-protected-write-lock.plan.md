---
name: "F-001 Remembered-secret writes share one cross-panel lock"
overview: "Remembered-secret writes and credential changes take the conversion's Web Lock before the panel queue; unrelated saves never wait for it, and a protected write can wait up to 10 s for another window. Kept."
---

# F-001 Remembered-secret writes share one cross-panel lock

No finding profile was found; the general checklist applies.

## Finding

An independent review of the passphrase work found that a save in one panel could race a
conversion in another and leave a remembered secret in plaintext on disk (or sealed under a
retired key version) if the saving window closed between its write and its after-check. A
credential removed during a conversion could also be written back by the conversion's switch.

## Decision: fixed in scope, with an accepted cost

Remembered-secret writes and credential changes run under the same Web Lock as `convert`
(`withProtectLock` in `src/lib/protect.ts`), so a write lands wholly before a conversion reads or
after it has switched. Chrome releases the lock when a window closes.

What takes the lock: `saveEntry` when the entry is remembered (the write step only), and
`saveProvider`, `saveMcpServer`, `removeProvider`, `removeMcpServer` (their whole operation, which
writes or removes `cred:` keys). Nothing else does: chats, drafts, titles, pins, settings,
session-only vault entries and vault cleanup never wait for it.

Order: the lock is taken first, and only then does the operation join this panel's write queue
(`exclusiveWith` in `src/lib/saves.ts`). Waiting for the lock happens outside the queue, so a draft
or chat save queued meanwhile runs at once instead of waiting behind it (a second review
reproduced that wait when the lock was taken inside the queue). Vault cleanup after a save runs
as its own queued step without the lock: records are immutable and re-read, and a value a
conversion writes back has no metadata, which its sweep removes.

Remaining costs:

- A protected write in one window waits while another window holds the lock (a conversion, or
  another protected write), at most 10 s, then fails with "Another window is changing passphrase
  protection. Try again in a moment." Its editor keeps what was typed.
- While a protected operation is in this panel's queue, writes queued after it in the same panel
  wait for it, as with any queued write; its turn holds the lock only for its own short write.
- This is the narrow form of the cross-panel lock the storage design dropped for freezing panels.
  It is kept because without it plaintext can be left on disk with protection on.

## Proof

`tests/protect.test.ts`: a protected write waiting for the lock does not hold up this panel's
draft and chat saves (fails if the lock is taken inside the queue); a remembered save in progress when a conversion starts; a write sealed
under the old version during a change; a credential removed while a conversion runs; a save
started while a conversion switches. Removing the lock from the vault write or from `dropKey`
fails one of them (mutation-checked).

## Revisit when

A user reports a "Try again in a moment" error in normal use, or panels stall on protected writes.
