# Drive synchronization

InfoDepo synchronization is based on owner folders plus item-level sharing metadata (`sharedWith`).

## Principles

1. **A file is identified by its Google file ID, never by its name.** Two files called `Untitled.md` are two items.
2. **Drive reports what changed.** After the first sync only `changes.list` is asked; the folder is not listed again.
3. **The index is patched, never rebuilt.** A device can only touch entries it changed, so it cannot drop another device's entries.
4. **Unsaved local edits win.** They survive remote updates, remote deletions and edits made during an upload.

## Code map

| File | Role |
|------|------|
| `utils/libraryDriveSync.js` | `runOwnerSyncPipeline`, `runViewerDeskSyncPipeline`: order of steps, deletions, desk merges, trace line |
| `utils/driveSync.js` | `classifyChanges` (pure) and the upload/download steps |
| `utils/driveChanges.js` | what changed on Drive: `changes.list` cursor or full folder listing |
| `utils/driveClient.js` | every Drive request: retry/backoff, reserved IDs, 6-worker pool, locks, counters |
| `utils/ownerIndex.js` | `loadOwnIndex`, `patchOwnerIndex`, `buildIndexEntry`; `fetchOwnerIndex` for peers |
| `utils/peerSync.js` | shared content: download and prune |
| `utils/syncRecords.js` | pure helpers: dirty checks, ownership, fields that never leave the device |
| `utils/ownerSyncWiring.js` | `ownerSyncHelpers(db)`: the `useIndexedDB` functions the pipeline needs, in silent mode |
| `utils/driveDuplicates.js` | find duplicate files on Drive and move selected ones to Trash |
| `components/Library.js` | runs syncs (startup, Sync button, per-desk debounce) and shows progress |
| `App.js` | builds `syncHelpers`; Header **Sync** calls the function registered by `Library` (`syncFnRef`) |

---

## Owner pipeline

`runOwnerSyncPipeline` runs in one tab at a time (Web Lock `infodepo:sync`). A second tab returns `{ busy: true }`.

1. **Merge local duplicates.** `dedupeLocalRecords` joins rows that point at the same Drive file, keeps the one with data, merges tags and sharing, and repoints desk layouts.
2. **Ask what changed.** Loads the index and, in parallel, `fetchRemoteState`. After a *full* listing, index entries whose file is not in the folder are looked up one by one: missing files are treated as removed, and files owned by someone else leave the index. The user's own files in another folder are left alone.
3. **Apply deletions**, then copy tags and sharing from the index to rows without local metadata edits.
4. **Classify** (`classifyChanges`, no I/O): `toBackup`, `toPull`, `toMerge` (desks changed on both sides), `toIndex`, `drops`.
5. **Upload**: merge conflicting desks, upload items and channels, then desks (their layouts refer to the new file IDs), then annotations and covers.
6. **Patch the index** once with everything that changed. Records stop being pending only after this succeeds.
7. **Download** changed items, covers, and files placed in the folder by hand.
8. **Save the cursor**, only if nothing failed to download. Otherwise the next sync sees the same changes again.
9. **Peers** (`syncSharedFromPeers`), if `config.json` is available.

Each run logs one line, for example `[InfoDepo][sync] owner sync: 190ms, 2 requests, ↓12KB ↑0KB (changes …, upload …)`.

Standalone images (`images` store) are uploaded only by their tile's Upload button. Sync downloads them but does not upload them.

### The change cursor

Stored in `localStorage` as `infodepo_sync_cursor:{email}:{folderId}`. A full listing happens when there is no cursor, the cursor has expired, or no local row has a Drive copy (the database was cleared).

### Uploads that cannot duplicate

A new file gets its ID **before** it is created: an ID is reserved with `files.generateIds`, saved on the row (`pendingDriveFileId`), then used in the create request. If the response is lost and the upload is retried, Drive answers `409` and the upload becomes an update.

| Response | Action |
|---|---|
| `404` on update | the file is gone: create it again |
| `403` rate limit, `429`, `5xx` | wait and retry (respects `Retry-After`) |
| `403` permission | reported as failed; never creates a copy |

The first upload **changes the row's `driveId`** from `local:…` to the Google ID (see [data-stores.md](data-stores.md)). `onSetDriveId` returns the new key as `newDriveId`; every later write must use it.

A per-item lock (`item:{driveId}`) is shared by Sync, the tile Upload button and desk auto-backup.

### The index file

```json
{
  "updatedAt": "…",
  "ownerEmail": "owner@example.com",
  "items": [{ "driveId": "<google id>", "name": "…", "type": "…", "modifiedTime": "…",
              "sharedWith": [], "tags": [], "size": 0, "coverImageDriveId": "…", "driveFolderId": "…" }],
  "deleted": [{ "driveId": "<google id>", "deletedAt": "…" }]
}
```

`patchOwnerIndex({ upserts, deletes, drops })` reads the live index, applies the change and writes it back under a lock. If the index cannot be read it throws, so an outage never replaces a good index with an empty one. The lock covers tabs of one browser; two devices writing in the same instant can still overwrite each other. Missing entries are added back by the next sync of the device that holds the item.

### Deletions

| Deleted | Other devices |
|---|---|
| In the app | A tombstone in `deleted` removes the row, unless it has unsaved edits |
| Directly in Drive | Rows without data are removed. Rows holding data are kept and flagged `driveMissing`, and are not uploaded again unless edited |

---

## Dirty detection

| Field | Meaning |
|-------|---------|
| `localModifiedAt > modifiedTime` | content was edited here and must be uploaded (items, channels) |
| `dirty` | the same for desks |
| `metaDirtyAt` | tags, sharing or cover changed here: patch the index, do **not** upload the file. `null` = clean; missing = row from before this field existed |

`modifiedTime` is always the Drive revision this device last saw. State is cleared only if the row has not changed since the upload began, so an edit made meanwhile stays pending.

---

## Desk backup and sync

Desk records are serialized as `<name>.desk.json` with `_type: 'infodepo-desk'` marker:

```json
{
  "_type": "infodepo-desk",
  "name": "My Desk",
  "layout": { "notes:3": { "x": 120, "y": 80 } },
  "connections": [],
  "tags": [],
  "sharedWith": [],
  "ownerEmail": "user@example.com"
}
```

Fields that describe one device's copy (`driveId`, `dirty`, `baseSnapshot`, timestamps, …) are removed on upload **and** download by `stripLocalFields`.

### Per-edit auto-upload (debounced)

Every user edit on the Desk canvas calls one of three commit functions (`commitLayout`, `commitConnections`, `commitTextItems`). Each commit:

1. Writes the change to IDB (`setDeskLayout` / `setDeskConnections` / `setDeskTextItems`), bumping `localModifiedAt`.
2. Calls `onDeskModified(desk.id)` → `itemBackupFnRef.current(id, 'desks')` in App.js → `triggerDeskBackup(id)` in Library.js.
3. A **3-second debounce** per desk ID resets on each call. Only after 3 s of inactivity on that desk does the upload fire.
4. At fire time, the latest desk is read from `desksRef.current` (a ref kept in sync with the `desks` prop), so rapid edits collapse to a single upload of the final state.
5. `backupSingleDesk` uploads the file (update, or create with a reserved ID).
6. `patchOwnerIndex` updates the desk's index entry, and only then is the desk marked clean.

The per-edit path is guarded: only `master` / `editor` roles trigger it; viewers never upload via this path.

**No-op guard:** the drag-bar/text/connection-handle `pointerUp` handlers in `Desk.js` (`onHandlePointerUp`, `onTextHandlePointerUp`, `endDragLineHandle`) only call the commit function when the dragged position(s) actually differ from the drag-start snapshot. A plain click-to-select (`pointerdown` immediately followed by `pointerup`, or a drag that snaps back to its starting grid cell) reaches the same handler but is skipped — it does not bump `localModifiedAt`, mark the desk dirty, push undo history, or queue a Drive upload. Only genuine repositioning does.

**Cancelling a pending auto-backup:** a desk tile showing the amber "pending" sync status (`components/DataTile.js`'s `syncStatusRow`, added by `getDriveSyncStatus`) has a **Cancel** link next to it, shown for editors on desk tiles only. It calls `cancelDeskBackup(deskId)` in `Library.js`, which clears the 3-second debounce timer if the upload hasn't fired yet, or aborts the in-flight `fetch` via `AbortController` if it has (the signal is threaded through `backupSingleDesk` → `driveSaveFile` in `utils/driveClient.js`). This only defers the automatic per-edit push — the desk stays `dirty` and is still picked up by the next manual **Sync** or full pipeline run; it does not revert the edit or mark the record clean.

**Manually resolving a pending desk:** the same pending indicator also shows a **Sync now** link (editors only). It calls `syncDeskNow(deskId)` in `Library.js`, which cancels any scheduled/in-flight auto-backup for that desk (so the two paths never race) and immediately runs `runDeskBackupNow(deskId)` — the same upload-and-index-update logic the 3-second debounce eventually runs, just triggered right away instead of waiting. `deskSyncNowIds` (a `Set` of desk driveIds) drives an in-flight "Syncing…" state on the button while the push is running. This is the only way to force-resolve a dirty desk on demand without waiting for the debounce or running a full library Sync — items/channels already have this via their per-tile Upload button (`onUpload` in `useDriveTileUpload.js`), which re-PATCHes the record and clears its dirty state the same way.

### Conflicts

A desk edited here and on another device goes to `toMerge`: the remote file is downloaded and 3-way merged (`utils/deskMerge.js`, using `baseSnapshot`), and the result is uploaded in the same sync. `upsertDriveDesk` never replaces a dirty desk, whatever mode it is called with.

---

## Initial desk sync gate

When the app first loads and auto-selects the most-recently-visited desk, a targeted Drive pull is performed **before the Desk component renders**, preventing a stale local copy from being accidentally edited before reconciliation:

1. `currentDesk` is set in state (invisible to user — `initialDeskSyncing = true` shows a loading spinner instead).
2. `initialDeskSyncFnRef.current(desk)` is called (registered from Library.js via `onRegisterInitialDeskSync`).
3. Library fetches `GET /drive/v3/files/{driveId}?fields=modifiedTime`. If Drive is newer, downloads the desk JSON and calls `upsertDriveDesk`.
4. On completion (or any error), `initialDeskSyncing = false` — the Desk renders with fresh data.

This gate fires **only once** per page load (`firstDeskDisplayedRef.current` flag). Subsequent desk switches are not gated. Desks with no `driveId` (local-only) and offline/no-credential cases skip the sync immediately and clear the spinner.

---

## Lazy book loading

Binary book files (EPUB, PDF, TXT — anything with a non-JSON, non-Markdown MIME type) are synced in **metadata-only mode** during both owner pull and peer sync. The blob is not downloaded at sync time; only Drive metadata (name, driveId, mimeType, size, modifiedTime) is stored with `data: null`.

**On click**, `App.js`'s `openItem` handler detects `data === null && driveId` and downloads the blob in the library tab before opening the reader tab. This keeps the user on the library page during the download so the progress overlay on the DataTile is visible.

**Visual indicator**: `DataTile` renders a cloud-download icon on tiles with `data === null && driveId`. During download, the icon is replaced by a progress overlay driven by `itemDownloadProgress` — a per-blobKey progress map passed from `App.js` to both `Library` and `Desk`.

**Exceptions — always downloaded eagerly:**
- `application/json` (must be parsed to detect type)
- `text/markdown` notes (small text files)
- Cover image sidecars (needed for tile thumbnails)
- PDF annotation sidecars (small JSON)

---

Files already downloaded are refreshed during sync only up to 10 MB; larger ones are fetched again when opened.

---

## Viewer shared-content sync

`syncSharedFromPeers` runs for viewers on load and on Sync, and as the last step of the owner pipeline:

1. List peers in `config.users` that have a `folderId` and fetch their `_infodepo_index.json` in parallel.
2. Keep entries where `sharedWith` contains the signed-in email.
3. Remove local rows owned by that peer that are no longer shared. This happens only if the peer's index was read successfully.
4. Download entries that are new or newer (books as metadata only) and their covers.

Peers' items are never written to the user's own index.

---

## Viewer desk sync

`runViewerDeskSyncPipeline` uploads and downloads only the desks the viewer created, in the viewer's own folder (set by the master in Manage Users). It uses the same classification, merge and index code as the owner pipeline and never lists the folder.

---

## Cover images

**Filename:** `${item.name}.infodepo-cover.${ext}`. Covers are matched by `coverImageDriveId`, not by filename. A replaced cover is uploaded as a new file and the old one is moved to Trash (`replacedCoverDriveId`).

---

## Cleaning up duplicates

- **Local rows:** step 1 of every owner sync.
- **Files on Drive:** System Settings → **Find duplicates** lists files with the same name and checksum, plus covers no item uses. Selected files go to Drive's Trash after confirmation; nothing is deleted permanently.

---

## Sync progress display

Both owner and viewer syncs show a unified `X / N` counter in the Library's in-body banner while `isSyncing` is true. The Header Sync button keeps a fixed "Syncing..." label with a spinning sync icon; the current progress string appears only on hover via the button's `title` tooltip.

The `finally` block in `Library.js` is the only place that clears the message, via `setSyncProgress('')`.

---

## Rendering during sync

The helpers from `ownerSyncHelpers` write silently. The pipeline reports finished batches through `onBatchComplete`, limited to about one library refresh per second.

---

## ACL + index refresh on sharing updates

When the owner changes an item's `sharedWith` — from either Library tiles or Desk tiles — the full three-step flow runs:

1. Local `setItemSharedWith` (IDB write)
2. Targeted ACL reconcile (`applySharedWithToDriveFiles`)
3. Index patch for that item (`patchOwnerIndex`) so viewers can discover changes immediately

`handleSetSharedWith` in `Library.js` implements this flow. The Desk component receives it through a ref registration pattern (`setSharedWithFnRef` in `App.js`, registered via `onRegisterSetSharedWith`), identical to how `syncFnRef` and `itemBackupFnRef` are wired. This ensures Desk tiles never bypass ACL reconcile or the index patch.

When a desk's `sharedWith` is updated, newly added emails are also propagated to every item in the desk layout that already has a `driveId`. Removal does **not** revoke item-level access (items may be independently shared elsewhere).

---

## Related docs

- [sharing-mechanism.md](sharing-mechanism.md)
- [google-drive-integration.md](google-drive-integration.md)
- [data-stores.md](data-stores.md)
