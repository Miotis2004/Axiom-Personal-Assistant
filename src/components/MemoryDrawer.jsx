import React, { useEffect, useState, useCallback, useRef } from 'react';

const LEVELS = [
  { id: 'all', label: 'All' },
  { id: 'pinned', label: '📌 Pinned' },
  { id: 'user', label: 'User' },
  { id: 'agent', label: 'Agent' }
];

function MemoryDrawer({ isOpen, onClose }) {
  const drawerRef = useRef(null);
  const [entries, setEntries] = useState([]);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState('all');
  const [autoCapture, setAutoCapture] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState('');
  const [status, setStatus] = useState(null); // {kind:'ok'|'error', text}
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    if (!window.electronAPI?.memory) return;
    setLoading(true);
    try {
      const q = query.trim();
      const res = q
        ? await window.electronAPI.memory.search(q, { limit: 50 })
        : await window.electronAPI.memory.list({ limit: 100 });
      if (res.success) {
        setEntries(res.memories || []);
      } else {
        setStatus({ kind: 'error', text: res.error || 'Memory load failed' });
      }
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    if (!isOpen) return;
    reload();
    window.electronAPI?.memory?.getAutoCapture?.().then(res => {
      if (res.success) setAutoCapture(res.enabled);
    });
  }, [isOpen, reload]);

  // Debounced search-as-you-type
  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(reload, 250);
    return () => clearTimeout(t);
  }, [query, isOpen, reload]);

  // Keep focus inside the drawer while it is open (the button that opened it
  // hands focus over here). tabIndex="-1" makes the aside focusable without
  // entering the Tab order.
  useEffect(() => {
    if (isOpen) drawerRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  const act = async (fn, okText) => {
    const res = await fn();
    if (res && res.success) {
      setStatus({ kind: 'ok', text: okText });
      setEditingId(null);
      reload();
    } else {
      setStatus({ kind: 'error', text: (res && res.error) || 'Action failed' });
    }
  };

  const toggleAuto = () => {
    const next = !autoCapture;
    act(() => window.electronAPI.memory.setAutoCapture(next), next ? 'Auto-capture ON' : 'Auto-capture OFF');
    setAutoCapture(next);
  };

  const visible = level === 'all' ? entries : entries.filter(e => e.level === level);

  return (
    <aside ref={drawerRef} tabIndex={-1} className={`memory-drawer ${isOpen ? 'open' : 'closed'}`}>
      <div className="drawer-header">
        <h3>Memory</h3>
        <button className="close-btn" onClick={onClose} aria-label="Close memory panel">✕</button>
      </div>

      <div className="memory-controls">
        <input
          className="memory-search-input"
          type="text"
          placeholder="Search memories…"
          value={query}
          onChange={e => setQuery(e.target.value)}
          aria-label="Search memories"
        />
        <div className="memory-level-filters" role="group" aria-label="Filter by level">
          {LEVELS.map(l => (
            <button
              key={l.id}
              className={`level-filter ${level === l.id ? 'active' : ''}`}
              onClick={() => setLevel(l.id)}
            >
              {l.label}
            </button>
          ))}
        </div>
        <label className="auto-capture-toggle">
          <input type="checkbox" checked={autoCapture} onChange={toggleAuto} />
          Auto-capture agent memories
        </label>
      </div>

      {status && (
        <div className={`memory-status memory-status--${status.kind}`} role="status">
          {status.text}
        </div>
      )}

      <div className="drawer-content memory-list">
        {loading && <p className="empty-state">Loading…</p>}
        {!loading && visible.length === 0 && (
          <p className="empty-state">
            {query ? `No memories match "${query}".` : 'No memories saved yet. Try: “Remember that my spare keys are in the blue drawer.”'}
          </p>
        )}
        {visible.map(entry => (
          <div key={entry.id} className={`memory-entry memory-entry--${entry.level}`}>
            <div className="memory-entry-header">
              <span className="memory-level-badge" title={`Level: ${entry.level}`}>
                {entry.level === 'pinned' ? '📌 pinned' : entry.level === 'user' ? 'user' : 'agent'}
              </span>
              <span className="memory-id">#{entry.id}</span>
              {entry.source && <span className="memory-source">{entry.source}</span>}
              <span className="memory-date">
                {(entry.updated_at || entry.created_at || '').slice(0, 10)}
              </span>
            </div>

            {editingId === entry.id ? (
              <div className="memory-edit">
                <textarea
                  value={editText}
                  onChange={e => setEditText(e.target.value)}
                  rows={2}
                  aria-label="Edit memory text"
                />
                <div className="memory-edit-actions">
                  <button
                    className="btn small"
                    onClick={() => act(() => window.electronAPI.memory.update(entry.id, editText), 'Memory updated')}
                  >
                    Save
                  </button>
                  <button className="btn small ghost" onClick={() => setEditingId(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div className="memory-text">{entry.text}</div>
            )}

            {entry.user_message_ref && (
              <div className="memory-ref" title="User message this memory was grounded in">
                “{entry.user_message_ref}”
              </div>
            )}

            <div className="memory-actions">
              {editingId !== entry.id && (
                <button
                  className="btn small ghost"
                  onClick={() => { setEditingId(entry.id); setEditText(entry.text); }}
                >
                  Edit
                </button>
              )}
              {entry.level === 'pinned' ? (
                <button
                  className="btn small ghost"
                  onClick={() => act(() => window.electronAPI.memory.unpin(entry.id), 'Memory unpinned')}
                >
                  Unpin
                </button>
              ) : (
                <button
                  className="btn small ghost"
                  onClick={() => act(() => window.electronAPI.memory.pin(entry.id), 'Memory pinned')}
                >
                  Pin this memory
                </button>
              )}
              <button
                className="btn small danger"
                onClick={() => act(() => window.electronAPI.memory.remove(entry.id), 'Memory deleted')}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      </div>
    </aside>
  );
}

export default MemoryDrawer;