---
name: "F-001 One cross-window lock coordinates conversions with every protected and chat writer"
overview: "Conversions hold the protection Web Lock exclusive; every chat writer, credential and remembered-secret write holds it shared, so writers never wait for each other and none is in flight during a conversion. Waiting is bounded at 10 s. Kept."
---

# F-001 One cross-window lock coordinates conversions with every protected and chat writer

No finding profile was found; the general checklist applies.

## Finding

Independent reviews found that a write in one window could interleave with a conversion in another
and leave data wrong:

- a remembered secret written plain on disk, or sealed under a retired key version;
- a credential removed during a conversion and written back by its switch;
- a newer draft replaced by an older one when the initial conversion rewrote unchanged plain chats;
- a background conflict branch written plain, title readable while locked, after chat encryption
  was turned on elsewhere;
- a draft write started before protection landing plain after chat encryption was on, and
  `loadDraft` returning it while locked.

The common cause: writers that decided plain or sealed outside any coordination with conversions.

## Decision: fixed in scope, with an accepted cost

One Web Lock, `chrome-agent-protect` (`src/lib/protect.ts`), held in two modes:

- **Exclusive:** `convert` (set, change, remove, chat encryption on or off). It waits for every
  shared holder in every window to finish, then reads, switches and sweeps with no writer in
  flight.
- **Shared** (`withWriteLock`): every write of a chat or protected record. `saveChat`,
  `renameChat`, `saveDraft`, `branchChat`, `deleteChat` (`chatWrite` in `src/lib/history.ts`),
  remembered vault writes, `saveProvider`, `saveMcpServer`, `removeProvider`, `removeMcpServer`.
  Shared holders never wait for each other, in one window or across windows.
- **Background maintenance:** the listing sweep (leftover removal and conflict resolution) holds
  it shared with `ifAvailable`: skipped, never waiting, while a conversion holds or waits for the
  lock, and retried on the next listing. It reads everything it acts on inside the lock. Sealing
  stray plain chat records (written by an older build) holds it exclusive with `ifAvailable`, so
  it runs only when no writer holds it anywhere and can never put back an older value.

Guarantees, for each chat or protected record:

- A write's form (plain or sealed, key version) is decided inside the lock, so it is the form in
  force when it lands. No write lands in the old form after a switch.
- A conversion writes only records whose form changes. Setting a passphrase with chat encryption
  off rewrites no chat record, so it cannot replace a newer chat, title or draft.
- The conversion's switch, one `set` with the new configuration, alone leaves every record in its
  intended form: anything not already plain-and-meant-plain or sealed under the new version is
  converted in it. The sweep after it only catches writes that raced; an interruption after the
  switch (a failed session write, a closed window) leaves nothing in the wrong form. A failed
  session write is reported from the state that resulted: success when this window's unlock still
  holds (same key), locked after a new key, or a stale unlock left after removal.
- A new passphrase takes the chat-encryption setting in force when it commits, read under the
  exclusive lock, never the one its screen saw when the change began.
- While chat history is sealed and locked, every chat record reads as locked, including one found
  plain: nothing is shown, returned, exported or overwritten, and nothing is removed (deletes
  excepted). Unlocked, a stray plain record reads normally and is sealed in place, unchanged.

Ordering, to avoid deadlocks: the lock is always taken first, then this panel's write queue
(`exclusiveWith` in `src/lib/saves.ts`). Nothing that holds the lock requests it again, nothing in
the queue requests it, and a conversion never joins a panel queue. Web Locks grants requests in
order, so a waiting conversion is not starved by a stream of writes, and writes queued after it
wait for it.

Remaining costs:

- During a conversion, chat saves, drafts, renames, branches, deletes and protected writes in
  every window wait for it, at most 10 s, then fail with "Another window is changing passphrase
  protection. Try again in a moment." Editors keep what was typed; chats and drafts stay in memory
  and show as not saved, with Retry.
- A conversion waits for writes already in flight, at most 10 s; a write that stalls longer (a
  window frozen mid-write) makes it fail unchanged, and Chrome releases the lock if the window
  closes.
- Writes that need no lock (pins, the open-chat pointer, settings, session-only vault entries,
  vault cleanup) never wait. Waiting happens before the panel queue, so a write waiting for the
  lock never holds up this panel's other writes.
- This is the narrow form of the cross-panel lock the storage design dropped for freezing panels.
  It is kept because without it data is lost or left readable.

## Proof

`tests/chats-lock.test.ts`, deterministic gates on the real modules over fake storage:

- a newer draft saved while the initial conversion's `lock:config` write is held survives, the
  switch writes no chat record, and a restart reads the newer draft (fails if the conversion
  rewrites unchanged plain records);
- a conflict branch held mid-sweep while chat encryption is turned on elsewhere: no chat record is
  written plain after the switch, and the branch lists as Locked chat when locked (fails if the
  sweep runs without the lock);
- a draft write held, then a passphrase set and chat encryption turned on: neither switches while
  the draft is in flight, it ends sealed, and after a restart a locked `loadDraft` refuses it
  (fails if chat writes skip the lock without a passphrase);
- a stray plain record is refused while locked, kept, and sealed after unlock (fails if locked
  reads trust plain records);
- a passphrase change prepared with chats off, committed after another panel turned them on,
  keeps them on and sealed, also after a restart (fails if the change uses its own setting);
- turning chat encryption off writes every record plain in the switch: with the session write
  failing, and with every read failing after the switch (fails with the old skip rule, or if the
  session failure is not tolerated);
- a conversion facing a stalled write fails unchanged within its bound, then succeeds.

`tests/protect.test.ts`: a protected write and a draft waiting behind a conversion do not hold up
this panel's other writes, and both land in the new form; plus the earlier remembered-secret,
rotation, removal and switch races. Each fix was mutation-checked.

## Revisit when

A user reports a "Try again in a moment" error in normal use, or panels stall on chat saves.
