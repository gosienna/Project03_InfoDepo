import { deleteDriveFile } from './driveDeleteFile.js';
import { patchOwnerIndex } from './ownerIndex.js';
import { isTempDriveId } from './driveRecordKey.js';
import { googleIdOf } from './syncRecords.js';

/** Record the deletion in the index so other devices delete their copy instead of restoring it. */
async function recordDeletion(accessToken, record, { folderId, ownerEmail } = {}) {
  const id = googleIdOf(record);
  if (!id || !folderId) return;
  try {
    await patchOwnerIndex({ accessToken, folderId, ownerEmail, deletes: [id] });
  } catch (err) {
    console.warn('[InfoDepo] could not record deletion in the index:', err.message);
  }
}

const isMarkdownType = (type) =>
  type != null && String(type).trim() === 'text/markdown';

/**
 * Deletes the Drive file for a library item and, for Markdown notes, any embedded images that were uploaded.
 * @param {string} accessToken
 * @param {object} item — merged library row (books / notes / videos)
 * @param {(noteId: number) => Promise<object[]>} [getImagesForNote]
 * @param {{ folderId: string, ownerEmail: string }} indexOptions
 */
export async function deleteDriveFilesForMergedItem(accessToken, item, getImagesForNote, indexOptions) {
  const seen = new Set();
  const queue = [];

  const push = (id) => {
    const s = String(id || '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    queue.push(s);
  };

  if (isMarkdownType(item?.type) && item?.driveFolderId) {
    // Deleting the folder cascades to the .md file and all asset files inside it.
    push(item.driveFolderId);
  } else {
    push(item?.driveFileId);

    // Legacy: notes without a folder — delete the .md file plus any individually-uploaded images.
    if (isMarkdownType(item?.type) && item?.driveId && typeof getImagesForNote === 'function') {
      try {
        const imgs = await getImagesForNote(item.driveId);
        for (const im of imgs || []) if (!isTempDriveId(im?.driveId)) push(im?.driveId);
      } catch (e) {
        console.warn('[InfoDepo] getImagesForNote while deleting from Drive:', e);
      }
    }
  }

  push(item?.coverImageDriveId);

  for (const fileId of queue) {
    await deleteDriveFile(accessToken, fileId);
  }
  await recordDeletion(accessToken, item, indexOptions);
}

/**
 * @param {string} accessToken
 * @param {object} channel
 */
export async function deleteDriveFilesForChannel(accessToken, channel, indexOptions) {
  await deleteDriveFile(accessToken, googleIdOf(channel));
  await recordDeletion(accessToken, channel, indexOptions);
}

/**
 * @param {string} accessToken
 * @param {object} desk
 */
export async function deleteDriveFilesForDesk(accessToken, desk, indexOptions) {
  await deleteDriveFile(accessToken, googleIdOf(desk));
  await recordDeletion(accessToken, desk, indexOptions);
}
