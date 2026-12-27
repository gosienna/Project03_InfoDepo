import React, { useState } from 'react';
import { findDriveDuplicates, trashDriveDuplicates } from '../utils/driveDuplicates.js';
import { getDriveTokenForScope } from '../utils/driveOAuthImplicitFlowToken.js';
import { OWNER_DRIVE_SCOPE } from '../utils/driveScopes.js';
import { formatBytes } from '../utils/fileUtils.js';

/** System Settings section: list duplicate files on Drive and move the selected ones to the trash. */
export const DriveDuplicates = ({ syncHelpers, folderId, ownerEmail, disabled }) => {
  const [files, setFiles] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const run = async (work) => {
    setBusy(true);
    setMessage('');
    try {
      await work({ ...syncHelpers, folderId, ownerEmail, accessToken: await getDriveTokenForScope(OWNER_DRIVE_SCOPE) });
    } catch (err) {
      setMessage(err?.message || 'Could not reach Google Drive.');
    } finally {
      setBusy(false);
    }
  };

  const scan = () => run(async (io) => {
    const found = await findDriveDuplicates(io);
    setFiles(found);
    // Copies that are also library items may be intentional, so they start unselected.
    setSelected(new Set(found.filter((f) => !f.inLibrary).map((f) => f.id)));
    if (!found.length) setMessage('No duplicates found.');
  });

  const trash = () => run(async (io) => {
    const chosen = files.filter((f) => selected.has(f.id));
    if (!window.confirm(`Move ${chosen.length} file${chosen.length === 1 ? '' : 's'} to the Google Drive trash? You can restore them from there for 30 days.`)) return;
    const { trashed, failed } = await trashDriveDuplicates(chosen, io);
    syncHelpers.refresh();
    setFiles(null);
    setMessage(`Moved ${trashed} to trash${failed ? `, ${failed} failed` : ''}.`);
  });

  const toggle = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const button = 'px-3 py-1.5 rounded-lg bg-theme-500 hover:bg-theme-600 text-buttontext text-sm font-medium disabled:opacity-50';
  return React.createElement(
    'div',
    { className: 'space-y-2' },
    React.createElement('p', { className: 'text-xs font-semibold text-gray-500 uppercase tracking-wider' }, 'Duplicates on Drive'),
    React.createElement(
      'div',
      { className: 'bg-theme-100 rounded-xl px-4 py-3 space-y-3' },
      React.createElement('p', { className: 'text-xs text-theme-500' }, 'Finds identical copies and unused cover images in your Drive folder. Nothing is moved until you confirm.'),
      files?.length > 0 && React.createElement(
        'ul',
        { className: 'max-h-48 overflow-y-auto space-y-1' },
        files.map((f) => React.createElement(
          'li',
          { key: f.id },
          React.createElement(
            'label',
            { className: 'flex items-start gap-2 text-sm text-theme-900' },
            React.createElement('input', { type: 'checkbox', className: 'mt-1', checked: selected.has(f.id), disabled: busy, onChange: () => toggle(f.id) }),
            React.createElement(
              'span',
              { className: 'min-w-0' },
              React.createElement('span', { className: 'block truncate' }, f.name),
              React.createElement('span', { className: 'block text-xs text-theme-500' },
                `${f.reason} · ${formatBytes(f.size)}${f.inLibrary ? ' · also shown in your library' : ''}`)
            )
          )
        ))
      ),
      message && React.createElement('p', { className: 'text-sm text-theme-700', role: 'status' }, message),
      React.createElement(
        'div',
        { className: 'flex gap-2' },
        React.createElement('button', { type: 'button', className: button, disabled: busy || disabled, onClick: scan }, busy ? 'Working…' : 'Find duplicates'),
        files?.length > 0 && React.createElement('button', { type: 'button', className: button, disabled: busy || disabled || !selected.size, onClick: trash }, `Move ${selected.size} to trash`)
      )
    )
  );
};
