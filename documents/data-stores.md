# Data stores

Current IndexedDB database: `InfoDepo`, schema version `11`.

## Stores

| Store | Purpose |
|------|---------|
| `books` | EPUB/PDF/TXT and web URL bookmarks (`application/x-url`) |
| `notes` | Markdown notes (with optional inline `assets`) |
| `videos` | YouTube link records (`application/x-youtube`) |
| `images` | standalone images, plus legacy note images (new notes prefer `note.assets`) |
| `channels` | YouTube channel records |
| `desks` | Infinite-canvas layout records |
| `pdfAnnotations` | per-PDF annotation sidecar |

`shares` store was removed in v7.

## Two-field identity: `driveId` + `driveFileId`

All content stores (`books`, `notes`, `videos`, `channels`, `desks`, `images`) use **`driveId` as the IndexedDB keyPath** (no numeric `id`).

| Field | Role |
|-------|------|
| **`driveId`** | Primary key. `local:{store}:{uuid}` until the first upload, then the Google file ID. |
| **`driveFileId`** | Google Drive file id when the row exists on Drive; absent = local-only. Indexed for sync lookup. |

Helpers: [`utils/driveRecordKey.js`](../utils/driveRecordKey.js) — `makeTempDriveId(store)`, `hasDriveCopy(record)`, `deskLayoutKey(driveId)`.

On first upload `setItemDriveId` re-keys the row to the Google ID, repoints desk layouts, and returns the new key as `newDriveId`. Code that keeps working with the record must use that key. Always look records up by `driveFileId`, never by name.

## Common fields (content records)

```js
{
  driveId,            // primary key (local:… or Google file ID)
  driveFileId,        // Google Drive file id (optional)
  name,
  data,               // Blob | null
  type,
  size,
  modifiedTime,
  localModifiedAt,
  lastVisitedAt,
  tags,
  sharedWith,
  ownerEmail,
  coverImage,
  coverImageDriveId,
  // sync state, never uploaded
  metaDirtyAt,        // tags/sharing/cover edited here (null = clean)
  pendingDriveFileId, // ID reserved for an upload that has not finished
  pendingCoverDriveId,
  driveMissing,       // the file was removed directly in Drive
}
```

**Standalone images** (`type.startsWith('image/')`) live in `images`. The Library filter key `'images'` matches them independently of `'books'`.

Additional fields:

- `notes`: `assets[]`, optional `driveFolderId`
- `images`: `noteDriveId` (legacy note images only)
- `channels`: `channelId` (unique index), `handle`, `videos[]`, etc.
- `desks`: `layout`, `connections`, `textItems`, `sections`, etc.

## Desk layout keys and values

Canonical layout key: **`drive:{localDriveId}`** — see [`utils/deskEntryKeys.js`](../utils/deskEntryKeys.js).

Layout values: `{ x, y, driveFileId? }`. The optional `driveFileId` enables cross-device desk resolution when layout JSON is pulled from Drive.

`normalizeDeskLayoutV11` runs on DB upgrade and at desk open to rewrite legacy key shapes (numeric ids, Google-id keys from v10) into the v11 format. `remapDeskLayoutByDriveFileId` resolves pending tiles by matching `value.driveFileId` to local rows.

## Desk sections

`desk.sections` is an array of rounded-rectangle grouping containers rendered on the Desk canvas: `{ id, x, y, width, height, label }`. Unlike `layout`, section-to-item membership is never stored — it's computed live from bounding-box containment against the current `layout`/`textItems` positions, once at the start of a section drag gesture. Sections auto-expand (grow-only, never shrink) to keep containing any item dragged onto or past their edge; manual resize (via on-canvas handles) can shrink them. Merged the same way as `connections`/`textItems`: additively, keyed by `id` (`mergeById` in `utils/deskMerge.js`).

## Key indexes

- `driveFileId` index on all content stores (v11)
- `channelId` unique index on `channels`
- `noteDriveId` index on legacy `images`
- `pdfAnnotations`: keyPath `sidecarKey` = `` `${idbStore}:${itemDriveId}` `` (uses `driveId`, moved when the PDF is re-keyed)

## Readers

Standalone EPUB/PDF tabs use `?driveId=…&store=books` with the row's `driveId`. Lazy download fetches blob via `driveFileId` when `data` is null.

## Schema history

- **v11:** stable local `driveId` + `driveFileId`; v10 Google-id primary keys migrated; desk layout normalization.
- **v10:** `driveId` keyPath on content stores; removed numeric `id`; desk layout migration to `drive:{driveId}`.
- **v9:** desks store repair.
- **v7:** dropped `shares`; added `sharedWith` / `ownerEmail`.

To reset: “Clear All” in settings or clear site data in DevTools.

## Storage quota and LRU eviction

Unchanged from prior versions — eviction nulls `data` but keeps metadata and `driveId`. See [`hooks/useIndexedDB.js`](../hooks/useIndexedDB.js) `evictLeastRecentlyVisited`.
