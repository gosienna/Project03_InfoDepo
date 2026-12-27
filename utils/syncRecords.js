/** Pure helpers describing a record's sync state. No I/O. */

export function timeMs(t) {
  if (t == null || t === '') return null;
  const ms = t instanceof Date ? t.getTime() : new Date(t).getTime();
  return Number.isNaN(ms) ? null : ms;
}

export const googleIdOf = (record) => String(record?.driveFileId || '').trim();

export const normalizeEmails = (list) =>
  [...new Set((Array.isArray(list) ? list : []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))].sort();

export const sameList = (a, b) => {
  const x = [...(a || [])].sort();
  const y = [...(b || [])].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** Rows with no owner predate `ownerEmail` and belong to the signed-in user. */
export function isOwnRecord(record, myEmail) {
  const owner = String(record?.ownerEmail || '').trim().toLowerCase();
  const me = String(myEmail || '').trim().toLowerCase();
  return !owner || !me || owner === me;
}

/** True when the file content has local edits Drive does not have. Tags/shares are tracked by `metaDirtyAt`. */
export function isContentDirty(record) {
  if (typeof record?.dirty === 'boolean') return record.dirty; // desks
  const lm = timeMs(record?.localModifiedAt);
  const mt = timeMs(record?.modifiedTime);
  return lm != null && (mt == null || lm > mt);
}

/**
 * Timestamp for a local edit. Always later than the last known Drive revision, so an edit
 * is still seen as dirty when this computer's clock runs behind Google's.
 */
export function editTime(record) {
  return new Date(Math.max(Date.now(), (timeMs(record?.modifiedTime) ?? 0) + 1));
}

/** Fields that describe one device's copy. They must not travel inside desk/channel files. */
const LOCAL_ONLY_FIELDS = [
  'id', 'driveId', 'driveFileId', 'pendingDriveFileId', 'driveMissing', 'idbStore',
  'dirty', 'metaDirtyAt', 'baseSnapshot', 'modifiedTime', 'localModifiedAt', 'lastVisitedAt',
  'readingPosition', 'coverImage', 'coverImageDriveId', 'pendingCoverDriveId', 'replacedCoverDriveId',
];

export function stripLocalFields(record) {
  const out = { ...record };
  for (const f of LOCAL_ONLY_FIELDS) delete out[f];
  delete out._type;
  return out;
}
