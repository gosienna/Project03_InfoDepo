# Drive sync rewrite: summary of changes

Commit `47b9c76`, merged to `main` in December 2026. This page records what changed and why. For how sync works now, see [drive-synchronization.md](drive-synchronization.md).

## Why

With more than 100 items, a sync took 1–3 minutes and sometimes created duplicates. There were two main causes:

- **Repeated work:** every sync downloaded all standalone images, and some covers, again, one file at a time.
- **Matching by filename:** retries, permission errors and same-name files led to extra copies or overwritten items.

## Results

Measured with 150 mixed items against a simulated Drive with 40 ms of delay per request. Times on a real account will differ.

| | Before | After |
|---|---|---|
| First sync | 13.8 s | 1.5 s |
| Sync with no changes | 2.1 s | 0.19 s |
| Requests, no changes | 43 | 2 |
| File downloads, no changes | 40 | 0 |

## What changed

### Speed

- Sync asks Drive what changed since last time (`changes.list`). It lists the whole folder only on the first run, or when the saved position is missing or expired.
- Up to six transfers run at once.
- Changing tags or sharing updates the index only; the file is not uploaded again.
- The library refreshes about once per second during sync, not after every file.

### Duplicates

| Cause | Fix |
|---|---|
| Uploaded images looked missing and got a second, empty tile | All stores are searched by Google file ID |
| Any `403` on update created a new file | Only `404` creates a file again; rate limits are retried and permission errors are reported |
| A lost response followed by a retry created a second file | The file ID is reserved and saved before the upload |
| Cover and note-folder IDs were lost after the first upload | Later steps use the record's new key |
| Desk files carried another device's record key | Device-only fields are removed on upload and download |
| Deleted items came back | Deletions are recorded in the index |
| Peers' items were added to the user's own index | The index holds only the user's own items |
| Two tabs, or Sync and the Upload button, uploaded the same item | Shared locks |

Existing duplicates:

- **In the app:** merged automatically at the start of each owner sync.
- **On Drive:** System Settings → **Find duplicates** moves the selected files to Trash.

### Lost data

- Different files with the same name no longer overwrite each other.
- Desks edited on two devices are merged.
- Edits made during an upload stay pending and are uploaded next.
- A device can no longer drop index entries added by another device.

## Main files

| File | Change |
|---|---|
| `utils/driveClient.js` | New: Drive requests, retries, reserved IDs, parallel transfers, locks |
| `utils/driveChanges.js` | New: finds what changed on Drive |
| `utils/syncRecords.js` | New: shared checks for edited and owned records |
| `utils/ownerSyncWiring.js` | New: connects the database functions to sync |
| `utils/driveDuplicates.js`, `components/DriveDuplicates.js` | New: Find duplicates |
| `utils/driveSync.js`, `utils/libraryDriveSync.js`, `utils/peerSync.js` | Rewritten |
| `utils/ownerIndex.js` | The index is patched instead of rebuilt |
| `hooks/useIndexedDB.js` | Lookup by Drive ID, conditional updates, duplicate merging |
| `components/Library.js`, `components/Desk.js`, `App.js`, `hooks/useDriveTileUpload.js` | Use the new sync functions |

The IndexedDB schema version is still 11.

## Tests

`npm run test:sync:headless` runs 32 scenarios against a simulated Drive; all pass. On the old code, 17 of the first 20 failed. See [testing.md](testing.md).

`npm run test:txt:headless` has one failing check because its Sherlock Holmes sample file is not in `test_documents/`. This is unrelated to the sync work.

## Known limits

- **Not yet tested on a real Google Drive account.** Try a test folder with 100+ items and compare the `[InfoDepo][sync]` lines in the browser console.
- **All devices need the new version.** A device running the old one can still create duplicates.
- **The storage limit can lose data.** When it is reached, the app may clear the contents of items that were never uploaded. This was already the case and is not fixed.
- **Standalone images** upload only from their tile's Upload button, not during sync.
- **Two devices writing the index at the same instant** can still overwrite each other. Missing entries return the next time the device holding the item syncs.
