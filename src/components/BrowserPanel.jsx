import React, { useState, useEffect, useRef, useCallback } from 'react';

/**
 * Browser tab — chrome for the sandboxed guest web view that lives in the
 * main process. The page itself is a native WebContentsView positioned over
 * the transparent .browser-mount div below; this component only renders the
 * toolbar and reports the mount's pixel bounds to main.
 *
 * Policy (enforced in main): public HTTPS pages only, no local/private
 * addresses, AXIOM's inference port blocked, no pop-ups, no downloads, no
 * permission prompts. "Summarize this page" extracts bounded readable text
 * and asks the model; the page content is untrusted reference data.
 */
function BrowserPanel({ isOpen, hidden, onClose, onSummarize }) {
  const mountRef = useRef(null);
  const [urlInput, setUrlInput] = useState('');
  const [state, setState] = useState({ open: false, url: '', title: '', canGoBack: false, canGoForward: false, loading: false });
  const [summarizing, setSummarizing] = useState(false);

  // Pull current guest state when the panel opens (the page may still be
  // loaded from a previous open — the session persists).
  useEffect(() => {
    if (!isOpen) return;
    window.electronAPI?.browser?.getState?.().then((res) => {
      if (res && res.success !== false && res.state) {
        setState(res.state);
        if (res.state.url) setUrlInput(res.state.url);
      }
    }).catch(() => {});
    const unsubscribe = window.electronAPI?.onBrowserState?.((s) => {
      setState(s);
      if (s.url) setUrlInput(s.url);
    });
    return () => { if (typeof unsubscribe === 'function') unsubscribe(); };
  }, [isOpen]);

  // Keep the native guest view aligned with the mount div. The view is a
  // sibling of the renderer content, so we hand it exact pixel bounds.
  const reportBounds = useCallback(() => {
    const el = mountRef.current;
    if (!el || !window.electronAPI?.browser) return;
    const r = el.getBoundingClientRect();
    window.electronAPI.browser.setBounds({
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.max(0, Math.round(r.width)),
      height: Math.max(0, Math.round(r.height))
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!isOpen || hidden) {
      // Park the view out of sight; the loaded page is kept (session
      // persists) so reopening is instant. Also parked while the Jobs
      // drawer is open, since the native view would paint over it.
      window.electronAPI?.browser?.setBounds?.({ x: 0, y: 0, width: 0, height: 0 }).catch(() => {});
      return undefined;
    }
    reportBounds();
    const el = mountRef.current;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reportBounds) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener('resize', reportBounds);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', reportBounds);
    };
  }, [isOpen, hidden, reportBounds]);

  const openUrl = async () => {
    const u = urlInput.trim();
    if (!u) return;
    const res = await window.electronAPI.browser.open(u);
    if (res && res.success === false) {
      setState((s) => ({ ...s, blocked: res.error }));
    }
  };

  const nav = async (fn) => {
    await window.electronAPI.browser[fn]();
  };

  const handleSummarize = async () => {
    setSummarizing(true);
    try {
      await onSummarize();
    } finally {
      setSummarizing(false);
    }
  };

  if (!isOpen) return null;

  return (
    <section className="browser-overlay" aria-label="Browser tab">
      <div className="browser-toolbar">
        <button className="browser-nav-btn" onClick={() => nav('back')} disabled={!state.canGoBack} title="Back" aria-label="Back">◀</button>
        <button className="browser-nav-btn" onClick={() => nav('forward')} disabled={!state.canGoForward} title="Forward" aria-label="Forward">▶</button>
        <button className="browser-nav-btn" onClick={() => nav('reload')} title="Reload" aria-label="Reload">⟳</button>
        <input
          className="browser-url"
          type="text"
          value={urlInput}
          spellCheck={false}
          placeholder="https://example.org — public HTTPS pages only"
          aria-label="Address"
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') openUrl(); }}
        />
        <button className="ctrl-btn" onClick={openUrl}>Go</button>
        <button
          className="ctrl-btn browser-summarize-btn"
          onClick={handleSummarize}
          disabled={summarizing || state.loading || !state.open}
          title="Extract this page's readable text and summarize it (source URL included)"
        >
          {summarizing ? 'Summarizing…' : '🪶 Summarize this page'}
        </button>
        <button className="ctrl-btn" onClick={onClose} title="Hide the browser tab (page stays loaded)">✕ Hide</button>
      </div>

      {state.blocked && (
        <div className="browser-notice browser-notice--blocked" role="alert">
          ⛔ {state.blocked}
          <button className="dismiss" onClick={() => setState((s) => ({ ...s, blocked: undefined }))}>✕</button>
        </div>
      )}
      {state.error && !state.blocked && (
        <div className="browser-notice" role="alert">⚠️ {state.error}</div>
      )}
      {state.loading && <div className="browser-notice browser-notice--loading">Loading {state.url || '…'}…</div>}

      <div className="browser-mount" ref={mountRef} aria-label="Web page content">
        {hidden && <div className="browser-mount-note">Browser page hidden while the Jobs panel is open.</div>}
      </div>

      <div className="browser-hint">
        Sandbox: no AXIOM features reachable from the page · pop-ups, downloads and permission prompts blocked ·
        say “Jenna, summarize this page” or use the button above — summaries always cite the source URL.
      </div>
    </section>
  );
}

export default BrowserPanel;