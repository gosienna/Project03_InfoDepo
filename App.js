
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Header } from './components/Header.js';
import { Library } from './components/Library.js';
import { GoogleLoginGate } from './components/GoogleLoginGate.js';
import { DriveFolderGate } from './components/DriveFolderGate.js';
import { Reader } from './components/Reader.js';
import { YoutubeChannelViewer } from './components/YoutubeChannelViewer.js';
import { Explorer } from './components/Explorer.js';
import { Desk } from './components/Desk.js';
import { itemEntryKey, channelEntryKey } from './utils/deskEntryKeys.js';
import { hasDriveCopy } from './utils/driveRecordKey.js';
import { useIndexedDB } from './hooks/useIndexedDB.js';
import { libraryItemKey } from './utils/libraryItemKey.js';
import { needsGoogleSignIn } from './utils/driveOAuthGateCheck.js';
import { getDriveCredentials, hasGoogleApiKeyOrProxy } from './utils/driveCredentials.js';
import { getDriveFolderId } from './utils/driveFolderStorage.js';
import { DeleteContentModal } from './components/DeleteContentModal.js';
import { getOwnerDriveAccessToken } from './utils/driveAccessToken.js';
import { deleteDriveFilesForChannel, deleteDriveFilesForDesk, deleteDriveFilesForMergedItem } from './utils/deleteLibraryContentOnDrive.js';
import { useUnloadGuard } from './hooks/useUnloadGuard.js';

async function fetchWithProgress(url, headers, fallbackSize, onProgress) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`Download failed: ${r.status} ${r.statusText}`);
  const contentType = r.headers.get('content-type') || 'application/octet-stream';
  // Safari/iOS may return a null body for cross-origin CORS responses; fall back to arrayBuffer.
  if (!r.body || typeof r.body.getReader !== 'function') {
    const buffer = await r.arrayBuffer();
    onProgress(buffer.byteLength, buffer.byteLength);
    return new Blob([buffer], { type: contentType });
  }
  const contentLength = parseInt(r.headers.get('content-length') || '0') || fallbackSize || 0;
  const reader = r.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, contentLength);
  }
  return new Blob(chunks, { type: contentType });
}
import { fetchUserConfig, resolveUserType } from './utils/userConfig.js';
import { listAllUserEmails } from './utils/userConfig.js';
import { clearAllStoredAccessTokens } from './utils/driveOAuthStorage.js';
import { fetchGoogleUserEmail } from './utils/googleUser.js';
import { fetchNewChannelVideos } from './utils/youtubeApi.js';
import { NewNoteModal } from './components/NewNoteModal.js';
import { NewYoutubeModal } from './components/NewYoutubeModal.js';
import { NewChannelModal } from './components/NewChannelModal.js';
import { NewUrlModal } from './components/NewUrlModal.js';
import { ImageEditor } from './components/ImageEditor.js';

const App = () => {
  const {
    items, channels, desks, addItem, updateItem, deleteItem, clearAll, isInitialized,
    setNoteCoverImage,
    addImage, getImagesForNote, getAllImages,
    getImageByDriveId, getImageByName, upsertDriveImage, getNotes,
    setItemDriveId, setNoteFolderData,
    addChannel, deleteChannel, updateChannel,
    getChannelByDriveId, getChannelByDriveFileId, upsertDriveChannel,
    getBookByDriveId, getBookByDriveFileId, getBookByName, upsertDriveBook, updateBookBlob,
    deleteItemByDriveId, deleteChannelByDriveId, getLocalRecordsByOwnerEmail,
    addDesk, deleteDesk, setDeskLayout, setDeskConnections, setDeskTextItems, setDeskSections, migrateDeskLayout,
    getDeskByDriveId, getDeskByDriveFileId, upsertDriveDesk, clearDeskDirty,
    setRecordTags,
    setItemSharedWith,
    mergeItemSharedWithByDriveId,
    mergeChannelSharedWithByDriveId,
    mergeDeskSharedWithByDriveId,
    deleteDeskByDriveId,
    renameItem,
    setItemReadingPosition,
    getAnnotationByDriveId,
    getPdfAnnotationSidecar,
    putPdfAnnotationsForItem,
    setPdfAnnotationDriveSync,
    upsertDrivePdfAnnotation,
    setCoverImageDriveSync,
    upsertDriveCoverImage,
    getMergedLibraryItems,
    loadItems,
    loadChannels,
    loadAll,
    dataReady,
    touchItemVisit,
    getTotalStorageUsed,
    checkAndEvict,
  } = useIndexedDB();
  const [googleUserEmail, setGoogleUserEmail] = useState(null);
  // 'loading' | 'master' | 'editor' | 'viewer' | 'unauthorized'
  const [userType, setUserType] = useState('loading');
  const [userConfig, setUserConfig] = useState(null);
  const [currentVideo, setCurrentVideo] = useState(null);
  const [currentChannel, setCurrentChannel] = useState(null);
  const [currentDesk, setCurrentDesk] = useState(null);
  const [view, setView] = useState('library');
  const [mode, setMode] = useState('desk'); // 'library' | 'desk' | 'explorer'
  /** Step 1 gate: Google sign-in (all users). True when credentials configured but no valid token. */
  const [loginGateActive, setLoginGateActive] = useState(() => needsGoogleSignIn());
  /** Step 2 gate: Drive folder setup (MASTER/EDITOR only). True until folder ID is saved. */
  const [driveFolderReady, setDriveFolderReady] = useState(() => !!getDriveFolderId().trim());
  const [pendingChannelDelete, setPendingChannelDelete] = useState(null);
  const [pendingDeskDelete, setPendingDeskDelete] = useState(null);
  const [pendingItemDelete, setPendingItemDelete] = useState(null);
  const [isSystemSettingsOpen, setIsSystemSettingsOpen] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState('');
  const syncFnRef = useRef(null);
  const itemBackupFnRef = useRef(null);
  const initialDeskSyncFnRef = useRef(null);
  const deskLayoutSyncFnRef = useRef(null);
  const setSharedWithFnRef = useRef(null);
  const firstDeskDisplayedRef = useRef(false);
  const [initialDeskSyncing, setInitialDeskSyncing] = useState(false);
  const [isNewNoteOpen, setIsNewNoteOpen] = useState(false);
  const [isYoutubeOpen, setIsYoutubeOpen] = useState(false);
  const [isChannelOpen, setIsChannelOpen] = useState(false);
  const [isUrlOpen, setIsUrlOpen] = useState(false);
  const [editingImageItem, setEditingImageItem] = useState(null);
  const [editingImageSrc, setEditingImageSrc] = useState('');
  const [itemDownloadProgress, setItemDownloadProgress] = useState({});
  // Ref holds live progress — mutated directly on every chunk, no React batching involved.
  // A requestAnimationFrame loop commits the ref to state at ~60fps.
  const progressRef = useRef({});
  const progressRafRef = useRef(null);
  const fileInputRef = useRef(null);
  const imageInputRef = useRef(null);

  useUnloadGuard({ isSyncing, items, channels, desks });

  const startProgressRaf = useCallback(() => {
    if (progressRafRef.current !== null) return;
    const tick = () => {
      setItemDownloadProgress({ ...progressRef.current });
      if (Object.keys(progressRef.current).length > 0) {
        progressRafRef.current = requestAnimationFrame(tick);
      } else {
        progressRafRef.current = null;
      }
    };
    progressRafRef.current = requestAnimationFrame(tick);
  }, []);

  const recheckDriveOAuthGate = useCallback(() => {
    setLoginGateActive(needsGoogleSignIn());
  }, []);

  const handleLoginSuccess = useCallback((email) => {
    if (email) setGoogleUserEmail(email);
    setLoginGateActive(false);
  }, []);

  const handleDriveFolderSuccess = useCallback(() => {
    setDriveFolderReady(true);
  }, []);

  // When credentials are not configured (no VITE_CLIENT_ID), skip all gates → full editor access.
  useEffect(() => {
    if (!needsGoogleSignIn() && !getDriveCredentials().clientId?.trim()) {
      setUserType('editor');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // When gate is skipped because a cached token exists, fetch email from the stored token.
  useEffect(() => {
    if (loginGateActive || googleUserEmail) return;
    if (!getDriveCredentials().clientId?.trim()) return; // no credentials → already handled above
    let cancelled = false;
    getOwnerDriveAccessToken()
      .then((token) => fetchGoogleUserEmail(token))
      .then((email) => { if (!cancelled && email) setGoogleUserEmail(email); })
      .catch(() => { if (!cancelled) setUserType('editor'); });
    return () => { cancelled = true; };
  }, [loginGateActive]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!googleUserEmail) return;
    const masterEmail = (import.meta.env.VITE_MASTER || '').trim().toLowerCase();
    const isMasterUser = googleUserEmail.trim().toLowerCase() === masterEmail;
    if (!import.meta.env.VITE_CONFIG) {
      setUserType(isMasterUser ? 'master' : 'editor');
      return;
    }
    setUserType(isMasterUser ? 'master' : 'loading');
    let cancelled = false;
    getOwnerDriveAccessToken()
      .then((token) => fetchUserConfig(token))
      .then((config) => {
        if (!cancelled) {
          setUserConfig(config);
          if (!isMasterUser) {
            const type = resolveUserType(googleUserEmail, config);
            setUserType(type ?? 'unauthorized');
          } else {
            setUserType('master');
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          if (isMasterUser) setUserType('master');
          else setUserType('unauthorized');
        }
      });
    return () => { cancelled = true; };
  }, [googleUserEmail]);

  useEffect(() => {
    if (userType === 'viewer' && mode === 'explorer') setMode('library');
  }, [userType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep currentChannel in sync with IndexedDB (so video list updates after a refresh).
  useEffect(() => {
    if (!currentChannel) return;
    const updated = channels.find((c) => c.driveId === currentChannel.driveId);
    if (updated) setCurrentChannel(updated);
  }, [channels]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep currentDesk in sync with IndexedDB (layout saves update the desks array).
  useEffect(() => {
    if (!currentDesk) return;
    const updated = desks.find((d) => d.driveId === currentDesk.driveId);
    if (updated) setCurrentDesk(updated);
    else setCurrentDesk(null);
  }, [desks]); // eslint-disable-line react-hooks/exhaustive-deps

  // When switching to desk mode, auto-select the most-recently-visited desk.
  // On the very first display, gate rendering until a targeted Drive pull resolves
  // so that a stale local copy cannot be accidentally edited before reconciliation.
  useEffect(() => {
    if (mode === 'desk' && !currentDesk && desks.length > 0) {
      const timeOf = (d) => new Date(d.lastVisitedAt ?? d.localModifiedAt ?? d.modifiedTime ?? 0).getTime();
      const mostRecent = desks.reduce((best, d) => timeOf(d) > timeOf(best) ? d : best, desks[0]);
      setCurrentDesk(mostRecent);

      if (!firstDeskDisplayedRef.current && mostRecent.driveId && initialDeskSyncFnRef.current) {
        firstDeskDisplayedRef.current = true;
        setInitialDeskSyncing(true);
        initialDeskSyncFnRef.current(mostRecent).finally(() => setInitialDeskSyncing(false));
      } else {
        firstDeskDisplayedRef.current = true;
      }
    }
  }, [mode, desks]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update lastVisitedAt when user opens an item.
  useEffect(() => {
    if (!currentVideo) return;
    touchItemVisit(currentVideo.driveId, currentVideo.idbStore);
  }, [currentVideo?.driveId, currentVideo?.idbStore]); // eslint-disable-line react-hooks/exhaustive-deps

  // Run LRU eviction check once after initial data load.
  useEffect(() => {
    if (dataReady) checkAndEvict();
  }, [dataReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Handle ?open={driveId}&store={idbStore} URL parameter — used by "Link to Item" markdown links.
  // Fires once when data is ready; for EPUB/PDF it redirects to the dedicated reader page in the
  // same tab (we're already in a new tab from clicking the link).
  const openFromUrlHandledRef = useRef(false);
  useEffect(() => {
    if (!dataReady || openFromUrlHandledRef.current) return;
    const params     = new URLSearchParams(window.location.search);
    const openDriveId = params.get('open');
    const openStore   = params.get('store');
    if (!openDriveId) return;
    openFromUrlHandledRef.current = true;
    window.history.replaceState({}, '', window.location.pathname);
    const item = items.find(i => i.driveId === openDriveId);
    if (!item) return;
    const ext  = (item.name || '').split('.').pop().toLowerCase();
    const mime = item.type || '';
    const isEpub = ['epub','mobi','azw','azw3'].includes(ext) ||
      ['application/epub+zip','application/x-mobipocket-ebook',
       'application/vnd.amazon.ebook','application/vnd.amazon.mobi8-ebook'].includes(mime);
    const isPdf  = ext === 'pdf' || mime === 'application/pdf';
    const isUrlItem = ext === 'url' || mime === 'application/x-url';
    if (isEpub) { window.location.href = `/reader.html?driveId=${encodeURIComponent(openDriveId)}&store=${encodeURIComponent(openStore || item.idbStore || 'books')}`; return; }
    if (isPdf)  { window.location.href = `/pdf-reader.html?driveId=${encodeURIComponent(openDriveId)}&store=${encodeURIComponent(openStore || item.idbStore || 'books')}`; return; }
    if (isUrlItem) {
      if (item.data) {
        item.data.text().then((text) => {
          try { const { url } = JSON.parse(text); if (url) window.location.replace(url); } catch {}
        }).catch(() => {});
      }
      return;
    }
    setCurrentVideo(item);
    setView('reader');
  }, [dataReady, items]); // eslint-disable-line react-hooks/exhaustive-deps

  // On startup, silently check every channel for new videos and update IndexedDB.
  useEffect(() => {
    if (!isInitialized || !channels.length) return;
    if (!hasGoogleApiKeyOrProxy(getDriveCredentials())) return;

    const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
    const now = Date.now();

    channels.forEach((ch) => {
      const lastRefreshed = ch.lastRefreshedAt ? new Date(ch.lastRefreshedAt).getTime() : 0;
      if (now - lastRefreshed < REFRESH_INTERVAL_MS) return;

      fetchNewChannelVideos(ch)
        .then((newVideos) => {
          if (!newVideos.length) {
            // No new videos — still update lastRefreshedAt so we don't recheck for an hour.
            updateChannel(ch.driveId, { lastRefreshedAt: new Date() });
            return;
          }
          const merged = [...newVideos, ...(ch.videos || [])];
          updateChannel(ch.driveId, { videos: merged, lastRefreshedAt: new Date() });
        })
        .catch((err) => {
          console.warn(`[InfoDepo] Channel refresh failed for "${ch.name}":`, err);
        });
    });
  }, [isInitialized]); // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh items when the tab regains focus so blob downloads that happened in
  // reader tabs (lazy loading) are reflected and the cloud icon clears.
  useEffect(() => {
    const handleVisibility = () => { if (!document.hidden) loadItems('tab-focus'); };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [loadItems]);


  const startProgress = (blobKey, size) => {
    progressRef.current[blobKey] = { loaded: 0, total: size || 0 };
    setItemDownloadProgress({ ...progressRef.current });
    startProgressRaf();
  };
  const updateProgress = (blobKey, loaded, total) => {
    progressRef.current[blobKey] = { loaded, total };
  };
  const clearProgress = (blobKey) => {
    delete progressRef.current[blobKey];
    setItemDownloadProgress({ ...progressRef.current });
  };

  const openItem = async (video) => {
    const ext = video.name?.split('.').pop()?.toLowerCase() ?? '';
    const mime = video.type || '';
    const blobKey = video.driveId;

    // URL items open in a new tab — never sent to Reader.
    const isUrl = ext === 'url' || mime === 'application/x-url';
    if (isUrl) {
      const openFromBlob = (blob) => {
        blob.text().then((text) => {
          try {
            const { url } = JSON.parse(text);
            if (url) window.open(url, '_blank');
          } catch {}
        }).catch(() => {});
      };
      if (video.data) {
        openFromBlob(video.data);
      } else if (hasDriveCopy(video)) {
        getOwnerDriveAccessToken()
          .then((token) => fetchWithProgress(
            `https://www.googleapis.com/drive/v3/files/${video.driveFileId}?alt=media`,
            { Authorization: `Bearer ${token}` },
            video.size || 0,
            () => {},
          ))
          .then((blob) => { if (blob) openFromBlob(blob); })
          .catch((err) => console.warn('[InfoDepo][openItem] url drive fetch failed:', err?.message));
      }
      return;
    }

    // EPUB/MOBI/AZW files open in a dedicated tab (reader.html).
    // Strategy for lazy blobs (data == null):
    //   1. await getOwnerDriveAccessToken() — fast (microtask if cached, or GIS refresh).
    //      This ensures a fresh token is written to localStorage before the reader tab opens,
    //      so the reader tab's own download fallback can use it.
    //   2. window.open() — called BEFORE the blob download (a slow network request).
    //      On Safari, user-activation is preserved through microtask-only awaits but lost
    //      after fetch/stream ops, so the window must open before the download starts.
    //   3. Blob download runs fire-and-forget to show tile progress and pre-populate IDB.
    const isEpub = ['epub', 'mobi', 'azw', 'azw3'].includes(ext)
      || ['application/epub+zip', 'application/x-mobipocket-ebook',
          'application/vnd.amazon.ebook', 'application/vnd.amazon.mobi8-ebook'].includes(mime);
    if (isEpub && video.driveId) {
      console.log('[InfoDepo][openItem] epub/mobi', { driveId: video.driveId, store: video.idbStore, hasData: !!video.data });
      if (!video.data && hasDriveCopy(video)) {
        startProgress(blobKey, video.size);
        let fetchToken = null;
        try {
          fetchToken = await getOwnerDriveAccessToken();
          console.log('[InfoDepo][openItem] epub token ready, opening reader tab');
        } catch (tokenErr) {
          console.warn('[InfoDepo][openItem] epub token error:', tokenErr?.message);
          clearProgress(blobKey);
        }
        window.open(`/reader.html?driveId=${encodeURIComponent(video.driveId)}&store=${encodeURIComponent(video.idbStore || 'books')}`, '_blank');
        if (fetchToken) {
          (async () => {
            try {
              const blob = await fetchWithProgress(
                `https://www.googleapis.com/drive/v3/files/${video.driveFileId}?alt=media`,
                { Authorization: `Bearer ${fetchToken}` },
                video.size || 0,
                (loaded, total) => updateProgress(blobKey, loaded, total),
              );
              if (blob) {
                await updateBookBlob(video.driveId, blob, video.idbStore || 'books');
                console.log('[InfoDepo][openItem] epub pre-download done:', video.name);
              }
            } catch (dlErr) {
              console.warn('[InfoDepo][openItem] epub background download failed:', dlErr?.message);
            } finally {
              clearProgress(blobKey);
            }
          })();
        }
      } else {
        console.log('[InfoDepo][openItem] epub has local data, opening reader tab directly');
        window.open(`/reader.html?driveId=${encodeURIComponent(video.driveId)}&store=${encodeURIComponent(video.idbStore || 'books')}`, '_blank');
      }
      return;
    }

    // PDFs open in a dedicated tab (pdf-reader.html) — same token-first, open-before-download pattern.
    const isPdf = ext === 'pdf' || mime === 'application/pdf';
    if (isPdf && video.driveId) {
      console.log('[InfoDepo][openItem] pdf', { driveId: video.driveId, store: video.idbStore, hasData: !!video.data });
      if (!video.data && hasDriveCopy(video)) {
        startProgress(blobKey, video.size);
        let fetchToken = null;
        try {
          fetchToken = await getOwnerDriveAccessToken();
          console.log('[InfoDepo][openItem] pdf token ready, opening reader tab');
        } catch (tokenErr) {
          console.warn('[InfoDepo][openItem] pdf token error:', tokenErr?.message);
          clearProgress(blobKey);
        }
        window.open(`/pdf-reader.html?driveId=${encodeURIComponent(video.driveId)}&store=${encodeURIComponent(video.idbStore || 'books')}`, '_blank');
        if (fetchToken) {
          (async () => {
            try {
              const blob = await fetchWithProgress(
                `https://www.googleapis.com/drive/v3/files/${video.driveFileId}?alt=media`,
                { Authorization: `Bearer ${fetchToken}` },
                video.size || 0,
                (loaded, total) => updateProgress(blobKey, loaded, total),
              );
              if (blob) {
                await updateBookBlob(video.driveId, blob, video.idbStore || 'books');
                console.log('[InfoDepo][openItem] pdf pre-download done:', video.name);
              }
            } catch (dlErr) {
              console.warn('[InfoDepo][openItem] pdf background download failed:', dlErr?.message);
            } finally {
              clearProgress(blobKey);
            }
          })();
        }
      } else {
        console.log('[InfoDepo][openItem] pdf has local data, opening reader tab directly');
        window.open(`/pdf-reader.html?driveId=${encodeURIComponent(video.driveId)}&store=${encodeURIComponent(video.idbStore || 'books')}`, '_blank');
      }
      return;
    }

    // For non-tab types (TXT, MD, YouTube, images), download blob on demand.
    console.log('[InfoDepo][openItem] non-tab item', { ext, mime, driveId: video.driveId, hasData: !!video.data });
    if (!video.data && hasDriveCopy(video)) {
      startProgress(blobKey, video.size);
      try {
        const token = await getOwnerDriveAccessToken();
        console.log('[InfoDepo][openItem] non-tab token ready, downloading blob');
        const blob = await fetchWithProgress(
          `https://www.googleapis.com/drive/v3/files/${video.driveFileId}?alt=media`,
          { Authorization: `Bearer ${token}` },
          video.size || 0,
          (loaded, total) => updateProgress(blobKey, loaded, total),
        );
        if (blob) {
          await updateBookBlob(video.driveId, blob, video.idbStore || 'books');
          video = { ...video, data: blob };
          console.log('[InfoDepo][openItem] non-tab blob ready:', video.name);
        } else {
          console.warn('[InfoDepo][openItem] non-tab fetchWithProgress returned null blob');
        }
      } catch (err) {
        console.warn('[InfoDepo][openItem] non-tab download failed:', err?.message);
      } finally {
        clearProgress(blobKey);
      }
    }

    const isImage = mime.startsWith('image/')
      || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif'].includes(ext);
    if (isImage && video.data instanceof Blob) {
      if (editingImageSrc) URL.revokeObjectURL(editingImageSrc);
      const blobUrl = URL.createObjectURL(video.data);
      setEditingImageItem(video);
      setEditingImageSrc(blobUrl);
      return;
    }
    setCurrentVideo(video);
    setView('reader');
  };

  const closeImageEditor = useCallback(() => {
    if (editingImageSrc) URL.revokeObjectURL(editingImageSrc);
    setEditingImageSrc('');
    setEditingImageItem(null);
  }, [editingImageSrc]);

  const handleSelectVideo = (video) => {
    openItem(video);
  };

  const handleBackToLibrary = () => {
    setCurrentVideo(null);
    setCurrentChannel(null);
    setView('library');
  };

  const handleSelectChannel = (channel) => {
    setCurrentChannel(channel);
    setView('channel');
  };

  const handleSelectDesk = (desk) => {
    setCurrentDesk(desk);
    setMode('desk');
    setView('library');
    touchItemVisit(desk.driveId, 'desks');
  };

  const isEditor = userType === 'master' || userType === 'editor';
  const normalizedUserEmail = String(googleUserEmail || '').trim().toLowerCase();
  // Desks with ownerEmail set to another user were shared from the owner;
  // viewers must not mutate them. Empty ownerEmail means viewer-created desk.
  const currentDeskReadOnly = userType === 'viewer' && !!(
    currentDesk?.ownerEmail &&
    String(currentDesk.ownerEmail).trim().toLowerCase() !== normalizedUserEmail
  );
  const shareableUserEmails = useMemo(() => {
    const all = listAllUserEmails(userConfig).map((email) => String(email || '').trim().toLowerCase()).filter(Boolean);
    if (!all.length) return [];
    return all.filter((email) => email !== normalizedUserEmail);
  }, [userConfig, normalizedUserEmail]);

  const canEditShareForRecord = useCallback((record) => {
    if (!isEditor || !record) return false;
    const owner = String(record.ownerEmail || '').trim().toLowerCase();
    if (!owner) return true;
    return owner === normalizedUserEmail;
  }, [isEditor, normalizedUserEmail]);

  const promotingSetItemDriveId = useCallback(async (localDriveId, storeName, driveFileId, syncMeta) => {
    const result = await setItemDriveId(localDriveId, storeName, driveFileId, syncMeta);
    if (result?.promoted) {
      const { oldDriveId, newDriveId } = result;
      if (currentVideo && currentVideo.driveId === oldDriveId) {
        setCurrentVideo((prev) => prev?.driveId === oldDriveId ? { ...prev, driveId: newDriveId, driveFileId } : prev);
      }
      if (currentChannel && currentChannel.driveId === oldDriveId) {
        setCurrentChannel((prev) => prev?.driveId === oldDriveId ? { ...prev, driveId: newDriveId, driveFileId } : prev);
      }
      if (currentDesk && currentDesk.driveId === oldDriveId) {
        setCurrentDesk((prev) => prev?.driveId === oldDriveId ? { ...prev, driveId: newDriveId, driveFileId } : prev);
      }
    }
    return result;
  }, [setItemDriveId, currentVideo, currentChannel, currentDesk]);

  const handleAddDesk = async (name) => {
    const driveId = await addDesk(name, googleUserEmail);
    const newDesk = { driveId, name, layout: {}, connections: [] };
    setCurrentDesk(newDesk);
    setMode('desk');
    setView('library');
  };

  const handleCreateDeskForLayout = async (name) => {
    return await addDesk(name, googleUserEmail);
  };

  const inferStore = (name, type) => {
    const n = (name || '').toLowerCase();
    const mime = typeof type === 'string' ? type.trim().toLowerCase() : '';
    if (n.endsWith('.youtube') || mime === 'application/x-youtube') return 'videos';
    if (/\.(md|markdown|mdown|mkd)$/i.test(n) || mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/md') return 'notes';
    if (mime.startsWith('image/')) return 'images';
    return 'books';
  };

  const addToDeskIfActive = useCallback((store, driveId) => {
    if (mode !== 'desk' || !currentDesk || !driveId) return;
    const key = store === 'channel'
      ? channelEntryKey({ driveId })
      : itemEntryKey({ driveId, idbStore: store });
    const currentLayout = currentDesk.layout || {};
    const count = Object.keys(currentLayout).length;
    const newLayout = { ...currentLayout, [key]: { x: 60 + (count * 20) % 200, y: 60 + (count * 20) % 100 } };
    setDeskLayout(currentDesk.driveId, newLayout);
  }, [mode, currentDesk, setDeskLayout]);

  // In library mode a freshly added item can land on a later page (or be hidden by
  // an active search/filter). Put its name into the Library search bar so it shows.
  const [librarySearchRequest, setLibrarySearchRequest] = useState(null);
  const revealInLibrary = useCallback((name) => {
    const q = String(name || '').trim();
    if (mode !== 'library' || !q) return;
    setLibrarySearchRequest({ query: q, nonce: Date.now() });
  }, [mode]);

  const handleFileChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const driveId = await addItem(file.name, file.type, file, googleUserEmail);
    addToDeskIfActive(inferStore(file.name, file.type), driveId);
    revealInLibrary(file.name);
    e.target.value = '';
  };

  const handleImageFileChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const driveId = await addItem(file.name, file.type, file, googleUserEmail);
    addToDeskIfActive(inferStore(file.name, file.type), driveId);
    revealInLibrary(file.name);
    e.target.value = '';
  };

  const driveCreds = getDriveCredentials();
  const driveFolderId = getDriveFolderId();
  const hasDriveLibrarySetup = !!(
    driveCreds.clientId &&
    hasGoogleApiKeyOrProxy(driveCreds) &&
    String(driveFolderId || '').trim()
  );
  const canManualSync = (
    ((userType === 'master' || userType === 'editor') && hasDriveLibrarySetup) ||
    userType === 'viewer'
  );

  const recordHasDriveCopy = (rec) => hasDriveCopy(rec);

  const handleRequestDeleteChannel = (channel) => {
    if (!recordHasDriveCopy(channel) || !hasDriveLibrarySetup) {
      if (window.confirm(`Remove channel "${channel.name}" from your library?`)) {
        deleteChannel(channel.driveId);
        handleBackToLibrary();
      }
      return;
    }
    setPendingChannelDelete(channel);
  };

  const handleRequestDeleteItem = (video) => {
    if (!video || !video.driveId) return;
    if (!recordHasDriveCopy(video) || !hasDriveLibrarySetup) {
      if (window.confirm(`Are you sure you want to delete "${video.name}"?`)) {
        deleteItem(video.driveId, video.type);
      }
      return;
    }
    setPendingItemDelete(video);
  };

  const closeItemDeleteModal = () => setPendingItemDelete(null);

  const runItemDeleteLocal = async () => {
    if (!pendingItemDelete) return;
    try {
      await deleteItem(pendingItemDelete.driveId, pendingItemDelete.type);
      closeItemDeleteModal();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not remove item.');
    }
  };

  const runItemDeleteWithDrive = async () => {
    if (!pendingItemDelete) return;
    try {
      const token = await getOwnerDriveAccessToken();
      await deleteDriveFilesForMergedItem(token, pendingItemDelete, getImagesForNote);
      await deleteItem(pendingItemDelete.driveId, pendingItemDelete.type);
      closeItemDeleteModal();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not delete on Google Drive or remove locally.');
    }
  };

  const handleRequestDeleteDesk = (desk) => {
    if (!desk || !desk.driveId) return;
    const label = desk.name || 'Untitled Desk';
    if (!recordHasDriveCopy(desk) || !hasDriveLibrarySetup) {
      if (window.confirm(`Remove desk "${label}"?`)) {
        deleteDesk(desk.driveId);
      }
      return;
    }
    setPendingDeskDelete(desk);
  };

  const closeChannelDeleteModal = () => setPendingChannelDelete(null);
  const closeDeskDeleteModal = () => setPendingDeskDelete(null);

  const runChannelDeleteLocal = async () => {
    if (!pendingChannelDelete) return;
    try {
      await deleteChannel(pendingChannelDelete.driveId);
      closeChannelDeleteModal();
      handleBackToLibrary();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not remove channel.');
    }
  };

  const runChannelDeleteWithDrive = async () => {
    if (!pendingChannelDelete) return;
    try {
      const token = await getOwnerDriveAccessToken();
      await deleteDriveFilesForChannel(token, pendingChannelDelete);
      await deleteChannel(pendingChannelDelete.driveId);
      closeChannelDeleteModal();
      handleBackToLibrary();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not delete on Google Drive or remove locally.');
    }
  };

  const runDeskDeleteLocal = async () => {
    if (!pendingDeskDelete) return;
    try {
      await deleteDesk(pendingDeskDelete.driveId);
      closeDeskDeleteModal();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not remove desk.');
    }
  };

  const runDeskDeleteWithDrive = async () => {
    if (!pendingDeskDelete) return;
    try {
      const token = await getOwnerDriveAccessToken();
      await deleteDriveFilesForDesk(token, pendingDeskDelete);
      await deleteDesk(pendingDeskDelete.driveId);
      closeDeskDeleteModal();
    } catch (e) {
      console.error(e);
      window.alert(e?.message || 'Could not delete on Google Drive or remove locally.');
    }
  };

  if (!isInitialized || !dataReady) {
    return React.createElement(
      "div",
      { className: "flex items-center justify-center h-screen bg-theme-100 text-theme-900 font-sans" },
      React.createElement(
        "div",
        { className: "flex flex-col items-center gap-4" },
        React.createElement("div", { className: "animate-spin rounded-full h-12 w-12 border-b-2 border-theme-500" }),
        React.createElement("p", { className: "text-theme-700" }, "Initializing…")
      )
    );
  }

  // Gate 1: Google sign-in (all users, before role is known)
  if (loginGateActive) {
    return React.createElement(GoogleLoginGate, { onSuccess: handleLoginSuccess });
  }

  // Gate 2: Drive folder setup (MASTER/EDITOR only, after role is resolved)
  const isEditorOrMaster = userType === 'master' || userType === 'editor';
  if (isEditorOrMaster && !driveFolderReady) {
    return React.createElement(DriveFolderGate, { onSuccess: handleDriveFolderSuccess, userEmail: googleUserEmail, config: userConfig });
  }

  if (userType === 'unauthorized') {
    return React.createElement(
      'div',
      { className: 'min-h-screen bg-theme-100 flex items-center justify-center font-sans' },
      React.createElement(
        'div',
        { className: 'text-center px-6' },
        React.createElement(
          'svg',
          { xmlns: 'http://www.w3.org/2000/svg', className: 'h-16 w-16 text-red-600 mx-auto mb-4', fill: 'none', viewBox: '0 0 24 24', stroke: 'currentColor' },
          React.createElement('path', { strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 1.5, d: 'M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z' })
        ),
        React.createElement('p', { className: 'text-xl font-semibold text-red-700 mb-2' }, 'Access Denied'),
        React.createElement(
          'p',
          { className: 'text-theme-700 text-sm mb-6' },
          googleUserEmail,
          ' is not authorized to use this app.'
        ),
        React.createElement(
          'button',
          {
            className: 'text-theme-600 hover:underline text-sm',
            onClick: () => { clearAllStoredAccessTokens(); window.location.reload(); },
          },
          'Sign in with a different account'
        )
      )
    );
  }

  if (userType === 'loading' && googleUserEmail) {
    return React.createElement(
      'div',
      { className: 'flex items-center justify-center h-screen bg-theme-100 text-theme-900 font-sans' },
      React.createElement(
        'div',
        { className: 'flex flex-col items-center gap-4' },
        React.createElement('div', { className: 'animate-spin rounded-full h-12 w-12 border-b-2 border-theme-500' }),
        React.createElement('p', { className: 'text-theme-700' }, 'Checking access…')
      )
    );
  }

  return React.createElement(
    "div",
    { className: "min-h-screen bg-theme-100 text-theme-900 font-sans flex flex-col" },
    React.createElement(Header, {
      onBack: view !== 'library' ? handleBackToLibrary : undefined,
      userEmail: googleUserEmail,
      mode,
      onModeChange: setMode,
      showModeToggle: view === 'library',
      userType,
      onSystemSettings: isEditorOrMaster ? () => setIsSystemSettingsOpen(true) : undefined,
      onSync: canManualSync ? () => syncFnRef.current?.() : undefined,
      isSyncing,
      syncProgress,
    }),
    React.createElement('input', {
      ref: fileInputRef,
      type: 'file',
      accept: '.epub,.mobi,.azw,.azw3,.pdf,.txt,.md,application/epub+zip,application/x-mobipocket-ebook,application/vnd.amazon.ebook,application/pdf,text/plain,text/markdown',
      onChange: handleFileChange,
      className: 'hidden',
    }),
    React.createElement('input', {
      ref: imageInputRef,
      type: 'file',
      accept: 'image/*',
      onChange: handleImageFileChange,
      className: 'hidden',
    }),
    isNewNoteOpen && React.createElement(NewNoteModal, {
      onSave: async (name, type, data) => { const id = await addItem(name, type, data, googleUserEmail); addToDeskIfActive('notes', id); revealInLibrary(name); },
      onClose: () => setIsNewNoteOpen(false),
    }),
    isYoutubeOpen && React.createElement(NewYoutubeModal, {
      onSave: async (name, type, data) => { const id = await addItem(name, type, data, googleUserEmail); addToDeskIfActive('videos', id); revealInLibrary(name); },
      onClose: () => setIsYoutubeOpen(false),
    }),
    isChannelOpen && React.createElement(NewChannelModal, {
      onSave: async (channelData) => { const id = await addChannel({ ...channelData, ownerEmail: normalizedUserEmail }); addToDeskIfActive('channel', id); revealInLibrary(channelData.name || channelData.handle); },
      onClose: () => setIsChannelOpen(false),
    }),
    isUrlOpen && React.createElement(NewUrlModal, {
      onSave: async (name, type, data) => { const id = await addItem(name, type, data, googleUserEmail); addToDeskIfActive('books', id); revealInLibrary(name); },
      onClose: () => setIsUrlOpen(false),
    }),
    React.createElement(
      "main",
      { className: "flex-grow flex flex-col min-h-0" },

      // Library: always mounted so sync stays registered; hidden when another view is active
      React.createElement(
        "div",
        {
          className: mode === 'library' && view === 'library'
            ? 'flex-grow flex flex-col min-h-0 p-4 sm:p-6 md:p-8'
            : 'hidden',
        },
        React.createElement(Library, {
          items,
          channels,
          desks,
          onSelectItem: handleSelectVideo,
          onSelectChannel: handleSelectChannel,
          onSelectDesk: handleSelectDesk,
          onAddDesk: handleAddDesk,
          onRequestDeleteDesk: handleRequestDeleteDesk,
          onAddItem: addItem,
          onSetNoteCoverImage: setNoteCoverImage,
          onDeleteItem: deleteItem,
          onClearLibrary: clearAll,
          onSetDriveId: promotingSetItemDriveId,
          onSetNoteFolderData: setNoteFolderData,
          onGetAllImages: getAllImages,
          getImagesForNote,
          onAddChannel: addChannel,
          onDeleteChannel: deleteChannel,
          getChannelByDriveId,
          getChannelByDriveFileId,
          upsertDriveChannel,
          getDeskByDriveId,
          getDeskByDriveFileId,
          upsertDriveDesk,
          getBookByDriveId,
          getBookByDriveFileId,
          getBookByName,
          upsertDriveBook,
          deleteItemByDriveId,
          deleteChannelByDriveId,
          getLocalRecordsByOwnerEmail,
          getImageByDriveId,
          getImageByName,
          upsertDriveImage,
          getNotes,
          getAnnotationByDriveId,
          getPdfAnnotationSidecar,
          setPdfAnnotationDriveSync,
          upsertDrivePdfAnnotation,
          setRecordTags,
          setItemSharedWith,
          mergeItemSharedWithByDriveId,
          mergeChannelSharedWithByDriveId,
          mergeDeskSharedWithByDriveId,
          deleteDeskByDriveId,
          clearDeskDirty,
          renameItem,
          getMergedLibraryItems,
          getTotalStorageUsed,
          onGoogleUserEmail: setGoogleUserEmail,
          onDriveCredentialsChanged: recheckDriveOAuthGate,
          loadItems,
          loadChannels,
          loadAll,
          userType,
          userConfig,
          googleUserEmail,
          isSystemSettingsOpen,
          setIsSystemSettingsOpen,
          onOpenNewNote: () => setIsNewNoteOpen(true),
          onOpenYoutube: () => setIsYoutubeOpen(true),
          onOpenChannel: () => setIsChannelOpen(true),
          onOpenFile: () => fileInputRef.current?.click(),
          onOpenUrl: () => setIsUrlOpen(true),
          onOpenImage: () => imageInputRef.current?.click(),
          setCoverImageDriveSync,
          upsertDriveCoverImage,
          isSyncing,
          setIsSyncing,
          syncProgress,
          setSyncProgress,
          onRegisterSync: (fn) => { syncFnRef.current = fn; },
          onRegisterItemBackup: (fn) => { itemBackupFnRef.current = fn; },
          onRegisterInitialDeskSync: (fn) => { initialDeskSyncFnRef.current = fn; },
          onRegisterDeskLayoutSync: (fn) => { deskLayoutSyncFnRef.current = fn; },
          onRegisterSetSharedWith: (fn) => { setSharedWithFnRef.current = fn; },
          itemDownloadProgress,
          searchRequest: librarySearchRequest,
        })
      ),

      // Explorer
      mode === 'explorer' && React.createElement(Explorer, {
        addItem: (name, type, data) => addItem(name, type, data, googleUserEmail),
        addImage,
        onSaved: () => setMode('library'),
      }),

      // Desk
      mode === 'desk' && view === 'library' && (
        initialDeskSyncing
          ? React.createElement(
              'div',
              { className: 'flex flex-col items-center justify-center h-full gap-3 text-theme-700' },
              React.createElement('div', { className: 'w-6 h-6 border-2 border-gray-400 border-t-transparent rounded-full animate-spin' }),
              React.createElement('span', { className: 'text-sm' }, 'Syncing desk…')
            )
          : currentDesk
          ? React.createElement(Desk, {
              desk: currentDesk,
              items,
              channels,
              desks,
              googleUserEmail,
              onSelectItem: handleSelectVideo,
              onSelectChannel: handleSelectChannel,
              onSelectDesk: handleSelectDesk,
              onUpdateLayout: currentDeskReadOnly ? undefined : setDeskLayout,
              onMigrateDeskLayout: currentDeskReadOnly ? undefined : migrateDeskLayout,
              onUpdateConnections: currentDeskReadOnly ? undefined : setDeskConnections,
              onUpdateTextItems: currentDeskReadOnly ? undefined : setDeskTextItems,
              onUpdateSections: currentDeskReadOnly ? undefined : setDeskSections,
              onDeskModified: currentDeskReadOnly ? undefined : (id) => itemBackupFnRef.current?.(id, 'desks'),
              onRenameDesk: currentDeskReadOnly ? undefined : (id, name) => renameItem(id, 'desks', name),
              onSetTags: isEditor ? (rec, storeName, tags) => setRecordTags(rec.driveId, storeName, tags) : undefined,
              onSetSharedWith: (rec, storeName, emails) =>
                setSharedWithFnRef.current
                  ? setSharedWithFnRef.current(rec, storeName, emails)
                  : setItemSharedWith(rec.driveId, storeName, emails),
              canShareRecord: canEditShareForRecord,
              shareableEmails: shareableUserEmails,
              onRenameItem: isEditor ? (rec, storeName, name) => renameItem(rec.driveId, storeName, name) : undefined,
              onRenameChannel: isEditor ? (rec, storeName, name) => renameItem(rec.driveId, storeName, name) : undefined,
              onSetNoteCoverImage: isEditor ? (v, file) => setNoteCoverImage(v.driveId, file, v.idbStore || 'books') : undefined,
              libraryImages: items.filter((i) => String(i.type || '').startsWith('image/')),
              readOnly: currentDeskReadOnly,
              role: userType,
              onOpenNewNote: isEditor ? () => setIsNewNoteOpen(true) : undefined,
              onOpenYoutube: isEditor ? () => setIsYoutubeOpen(true) : undefined,
              onOpenChannel: isEditor ? () => setIsChannelOpen(true) : undefined,
              onOpenFile: isEditor ? () => fileInputRef.current?.click() : undefined,
              onOpenImage: isEditor ? () => imageInputRef.current?.click() : undefined,
              onOpenUrl: isEditor ? () => setIsUrlOpen(true) : undefined,
              onSetItemDriveId: isEditor ? promotingSetItemDriveId : undefined,
              getBookByDriveId,
              onRequestDeleteItem: isEditor ? handleRequestDeleteItem : undefined,
              onRequestDeleteChannel: isEditor ? handleRequestDeleteChannel : undefined,
              onCreateDesk: isEditor ? handleCreateDeskForLayout : undefined,
              onPullMissingLayoutRefs: deskLayoutSyncFnRef.current
                ? (d) => deskLayoutSyncFnRef.current(d)
                : undefined,
              itemDownloadProgress,
            })
          : React.createElement(
              'div',
              { className: 'flex flex-col items-center justify-center h-full gap-4' },
              React.createElement('p', { className: 'text-theme-700 text-lg' }, 'No desk selected.'),
              React.createElement(
                'button',
                {
                  onClick: () => handleAddDesk('New Desk'),
                  className: 'bg-theme-500 hover:bg-theme-600 text-buttontext font-semibold py-2 px-6 rounded-xl transition-all',
                },
                'Create First Desk'
              )
            )
      ),

      // Channel viewer
      view === 'channel' && currentChannel && React.createElement(YoutubeChannelViewer, {
        channel: currentChannel,
        onBack: handleBackToLibrary,
        onSelectItem: handleSelectVideo,
        onDeleteChannel: deleteChannel,
        onRequestDeleteChannel: handleRequestDeleteChannel,
        onUpdateChannel: updateChannel,
        readOnly: false,
      }),

      // Reader
      view === 'reader' && currentVideo && React.createElement(Reader, {
        key: libraryItemKey(currentVideo),
        video: currentVideo,
        onUpdateItem: updateItem,
        onSaveReadingPosition: setItemReadingPosition,
        getPdfAnnotationSidecar,
        putPdfAnnotationsForItem,
        onAddImage: addImage,
        onGetImages: getImagesForNote,
        onGetAllItems: () => Promise.resolve(items),
        onOpenItem: openItem,
        readOnly: false,
        onSelectChannel: handleSelectChannel,
        onAddChannel: addChannel,
        onRename: renameItem,
      }),

      // Fallback
      view !== 'library' && view !== 'channel' && view !== 'reader' && mode !== 'explorer' && mode !== 'desk' &&
        React.createElement(
          "div",
          { className: "flex flex-col items-center justify-center h-64 p-4" },
          React.createElement("p", { className: "text-theme-700" }, "No item selected."),
          React.createElement(
            "button",
            { onClick: handleBackToLibrary, className: "mt-4 text-theme-600 hover:underline" },
            "Return to Library"
          )
        )
    ),
    pendingChannelDelete &&
      React.createElement(DeleteContentModal, {
        title: 'Remove channel',
        name: pendingChannelDelete.name || pendingChannelDelete.handle || 'Channel',
        hasDriveCopy: true,
        canDeleteFromDrive: hasDriveLibrarySetup,
        onRemoveLocal: runChannelDeleteLocal,
        onRemoveFromDrive: runChannelDeleteWithDrive,
        onClose: closeChannelDeleteModal,
      }),
    pendingDeskDelete &&
      React.createElement(DeleteContentModal, {
        title: 'Remove desk',
        name: pendingDeskDelete.name || 'Untitled Desk',
        hasDriveCopy: recordHasDriveCopy(pendingDeskDelete),
        canDeleteFromDrive: hasDriveLibrarySetup,
        onRemoveLocal: runDeskDeleteLocal,
        onRemoveFromDrive: runDeskDeleteWithDrive,
        onClose: closeDeskDeleteModal,
      }),
    pendingItemDelete &&
      React.createElement(DeleteContentModal, {
        title: 'Remove item',
        name: pendingItemDelete.name || 'Item',
        hasDriveCopy: recordHasDriveCopy(pendingItemDelete),
        canDeleteFromDrive: hasDriveLibrarySetup,
        onRemoveLocal: runItemDeleteLocal,
        onRemoveFromDrive: runItemDeleteWithDrive,
        onClose: closeItemDeleteModal,
      }),
    editingImageItem && React.createElement(ImageEditor, {
      src: editingImageSrc,
      filename: editingImageItem.name || 'image.png',
      onSave: async (blob) => {
        try {
          await updateItem(editingImageItem.driveId, blob, 'image/png');
        } catch (err) {
          console.error('ImageEditor save failed:', err);
          window.alert(err?.message || 'Could not save image.');
          return;
        }
        closeImageEditor();
      },
      onClose: closeImageEditor,
    })
  );
};

export default App;
