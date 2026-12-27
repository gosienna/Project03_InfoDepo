/**
 * Adapts `useIndexedDB` helpers for the sync pipelines: every write is silent so a long sync
 * does not reload the library per file. Shared by Library.js and the sync tests.
 */
export function ownerSyncHelpers(h) {
  const silently = (fn) => (a, b, opts) => fn(a, b, { ...opts, silent: true });
  return {
    onSetDriveId: (driveId, storeName, driveFileId, syncMeta) =>
      h.onSetDriveId(driveId, storeName, driveFileId, { ...syncMeta, silent: true }),
    onSetNoteFolderData: (driveId, folderId, assets) =>
      h.onSetNoteFolderData(driveId, folderId, assets, { silent: true }),
    upsertDriveBook: (driveFile, blob, assets) => h.upsertDriveBook(driveFile, blob, assets, { silent: true }),
    upsertDriveChannel: silently(h.upsertDriveChannel),
    upsertDriveDesk: silently(h.upsertDriveDesk),
    upsertDriveCoverImage: silently(h.upsertDriveCoverImage),
    upsertDriveImage: h.upsertDriveImage,
    upsertDrivePdfAnnotation: h.upsertDrivePdfAnnotation,
    getSyncSnapshot: h.getSyncSnapshot,
    getRecord: h.getRecord,
    patchRecords: h.patchRecords,
    deleteRecord: h.deleteRecord,
    dedupeLocalRecords: h.dedupeLocalRecords,
    getBookByDriveFileId: h.getBookByDriveFileId,
    getPdfAnnotationSidecar: h.getPdfAnnotationSidecar,
    setPdfAnnotationDriveSync: h.setPdfAnnotationDriveSync,
    getAnnotationByDriveId: h.getAnnotationByDriveId,
    /** Reload the library UI; the writes above do not. */
    refresh: h.loadAll,
    ownerEmail: h.ownerEmail,
  };
}
