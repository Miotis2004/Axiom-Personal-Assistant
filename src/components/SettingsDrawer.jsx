import React, { useRef, useEffect, useState } from 'react';

/**
 * Settings drawer — currently the Workspace section.
 *
 * The workspace root is chosen with the NATIVE folder picker (main process
 * dialog), persists across restarts (settings store), and can be changed at
 * any time. All path handling happens in the main process; this component
 * only displays status and invokes IPC calls.
 */
function SettingsDrawer({ isOpen, workspace, onClose, onWorkspaceChange }) {
  const drawerRef = useRef(null);
  const [status, setStatus] = useState(null); // {kind:'ok'|'error', text}
  const [busy, setBusy] = useState(false);

  // Keep focus inside the drawer while it is open (same pattern as the
  // other drawers): tabIndex="-1" makes the aside focusable without
  // entering the Tab order.
  useEffect(() => {
    if (isOpen) drawerRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  if (!isOpen) {
    return <aside ref={drawerRef} tabIndex={-1} className="settings-drawer closed" aria-hidden="true" />;
  }

  const chooseFolder = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await window.electronAPI.workspace.chooseFolder();
      if (res.success) {
        onWorkspaceChange(res.workspace);
        setStatus({ kind: 'ok', text: `Workspace set to ${res.workspace.root}` });
      } else if (res.canceled) {
        // User closed the dialog — not an error.
      } else {
        setStatus({ kind: 'error', text: res.error || 'Could not set the workspace folder.' });
      }
    } catch (e) {
      setStatus({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const changeProject = async (name) => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await window.electronAPI.workspace.setActiveProject(name || null);
      if (res.success) {
        onWorkspaceChange(res.workspace);
        setStatus({ kind: 'ok', text: name ? `Active project: ${name}` : 'Project cleared' });
      } else {
        setStatus({ kind: 'error', text: res.error || 'Could not switch project.' });
      }
    } catch (e) {
      setStatus({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const openWorkspace = async () => {
    try {
      const res = await window.electronAPI.workspace.openFolder();
      if (!res.success) setStatus({ kind: 'error', text: res.error || 'Could not open the folder.' });
    } catch (e) {
      setStatus({ kind: 'error', text: e.message });
    }
  };

  const configured = workspace?.configured;
  const rootMissing = workspace?.rootMissing;

  return (
    <aside
      ref={drawerRef}
      tabIndex={-1}
      className="settings-drawer open"
      aria-label="Settings"
    >
      <div className="drawer-header">
        <h3>Settings</h3>
        <button className="close-btn" onClick={onClose} aria-label="Close settings">✕</button>
      </div>

      <div className="drawer-content settings-content">
        <section className="settings-section">
          <h4>Workspace</h4>
          <p className="settings-hint">
            Projects and files live in this folder. You can change it any time —
            existing projects stay where they are.
          </p>

          {configured ? (
            <div className="workspace-root" title={workspace.root}>
              <span className="workspace-root-label">Workspace folder</span>
              <code className={`workspace-root-path ${rootMissing ? 'missing' : ''}`}>
                {workspace.root}
                {rootMissing ? '  (no longer available)' : ''}
              </code>
            </div>
          ) : (
            <p className="workspace-none">No workspace folder selected yet.</p>
          )}

          <div className="workspace-actions">
            <button className="btn" onClick={chooseFolder} disabled={busy}>
              {configured ? 'Change folder…' : 'Choose folder…'}
            </button>
            {configured && !rootMissing && (
              <button className="btn ghost" onClick={openWorkspace} disabled={busy}>
                Open Workspace
              </button>
            )}
          </div>

          {configured && !rootMissing && (
            <div className="workspace-project">
              <label htmlFor="ws-project-select" className="workspace-root-label">
                Active project
              </label>
              <select
                id="ws-project-select"
                className="workspace-project-select"
                value={workspace.activeProject || ''}
                disabled={busy || !workspace.projects?.length}
                onChange={(e) => changeProject(e.target.value)}
              >
                <option value="" disabled>
                  {workspace.projects?.length ? 'Select a project…' : 'No projects yet'}
                </option>
                {(workspace.projects || []).map(p => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              {workspace.activeProject && (
                <span className="workspace-filecount">
                  {workspace.fileCount} file{workspace.fileCount === 1 ? '' : 's'}
                </span>
              )}
            </div>
          )}
        </section>

        {status && (
          <div className={`settings-status settings-status--${status.kind}`} role="status">
            {status.text}
          </div>
        )}
      </div>
    </aside>
  );
}

export default SettingsDrawer;