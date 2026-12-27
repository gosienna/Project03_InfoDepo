import { useCallback, useEffect, useRef, useState } from 'react';
import { getDriveCredentials } from '../utils/driveCredentials.js';
import { getDriveFolderId } from '../utils/driveFolderStorage.js';
import { removeStoredAccessToken } from '../utils/driveOAuthStorage.js';
import {
  getDriveTokenForScope,
  resetDriveImplicitUploadToken,
} from '../utils/driveOAuthImplicitFlowToken.js';
import { OWNER_DRIVE_SCOPE } from '../utils/driveScopes.js';
import { uploadRecordNow } from '../utils/driveSync.js';
import { libraryItemKey } from '../utils/libraryItemKey.js';

export const channelUploadKey = (ch) => `channel-${ch?.driveId}`;

// Module-level counter so the beforeunload guard survives component unmounts.
// The fetch + setItemDriveId continue running after a view change; this ensures
// the browser still prompts the user if they try to close the tab mid-upload.
let activeUploads = 0;

function onBeforeUnload(e) {
  if (activeUploads > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
}
window.addEventListener('beforeunload', onBeforeUnload);

/**
 * Per-tile Upload button for library items and channels, with status.
 * Used by Library and Desk so canvas tiles match grid upload behavior.
 */
export function useDriveTileUpload({ syncHelpers, scheduleShareAclReconcile }) {
  const [uploadStatuses, setUploadStatuses] = useState({});
  const credentials = getDriveCredentials();
  const driveFolderId = getDriveFolderId();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    resetDriveImplicitUploadToken();
  }, [credentials.clientId]);

  const setStatus = useCallback((key, status) => {
    if (mountedRef.current) {
      setUploadStatuses((prev) => ({ ...prev, [key]: status }));
    }
  }, []);

  const upload = useCallback(async (record, storeName, uKey) => {
    setStatus(uKey, 'uploading');
    activeUploads++;
    try {
      const accessToken = await getDriveTokenForScope(OWNER_DRIVE_SCOPE);
      await uploadRecordNow(record, storeName, { ...syncHelpers, accessToken, folderId: driveFolderId });
      syncHelpers.refresh();
      setStatus(uKey, 'success');
      scheduleShareAclReconcile?.();
    } catch (err) {
      console.error('Upload failed:', err.message);
      if (err.status === 401) {
        resetDriveImplicitUploadToken();
        removeStoredAccessToken(credentials.clientId, OWNER_DRIVE_SCOPE);
      }
      setStatus(uKey, 'error');
    } finally {
      activeUploads--;
    }
  }, [credentials.clientId, driveFolderId, scheduleShareAclReconcile, setStatus, syncHelpers]);

  const handleUpload = useCallback(
    (item) => upload(item, item.idbStore || 'books', libraryItemKey(item)),
    [upload],
  );
  const handleChannelUpload = useCallback(
    (ch) => upload(ch, 'channels', channelUploadKey(ch)),
    [upload],
  );

  return {
    uploadStatuses,
    handleUpload,
    handleChannelUpload,
  };
}
