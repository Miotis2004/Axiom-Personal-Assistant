/**
 * BrowserService — the AXIOM Browser tab.
 *
 * Hosts public web pages in an ISOLATED guest web contents view:
 *   - separate session partition (no shared cookies/storage with the app),
 *   - no preload script, no AXIOM IPC bridge, no Node integration,
 *     context isolation + sandbox ON,
 *   - only public HTTPS destinations (see url-policy.js): the configured
 *     inference port, loopback, private and link-local addresses are all
 *     refused — synchronously for literals, and via DNS resolution for
 *     hostnames that might resolve to private addresses,
 *   - pop-ups denied, permission requests denied, downloads blocked.
 *
 * Page content is treated as UNTRUSTED REFERENCE DATA everywhere it is
 * used: the summarizer receives it wrapped and labeled, and the guest view
 * has no path back into AXIOM features (no tools, no file access, no
 * memory writes).
 */

'use strict';

const { WebContentsView, session, shell } = require('electron');
const dns = require('dns').promises;
const { classifyUrl, isPrivateIpLiteral, isPrivateIPv4, isPrivateIPv6 } = require('./url-policy');

const EXTRACT_CHAR_LIMIT = 12000; // bounded readable-text extraction

const GUEST_SCRIPT = `
(() => {
  try {
    const text = (document.body && document.body.innerText) ? document.body.innerText : '';
    return JSON.stringify({
      title: document.title || '',
      url: location.href,
      text: text.slice(0, ${EXTRACT_CHAR_LIMIT})
    });
  } catch (e) {
    return JSON.stringify({ title: '', url: location.href, text: '' });
  }
})()
`;

class BrowserService {
  /**
   * @param {object} opts
   * @param {import('electron').BrowserWindow} opts.mainWindow
   * @param {number[]} [opts.blockedPorts]  ports that must never be browsed
   * @param {function} [opts.onState]       (state) => void, pushed to renderer
   */
  constructor({ mainWindow, blockedPorts = [], onState = null }) {
    this.mainWindow = mainWindow;
    this.blockedPorts = blockedPorts;
    this.onState = onState;
    this.view = null;
    this.guestSession = session.fromPartition('persist:axiom-browser');
    this._hardenSession();
    this.state = {
      open: false, url: '', title: '', canGoBack: false, canGoForward: false,
      loading: false, blocked: null, error: null
    };
  }

  // ==================== session hardening ====================

  _hardenSession() {
    const ses = this.guestSession;
    // No permission prompts ever (camera, geolocation, notifications...).
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    // Block downloads outright.
    ses.on('will-download', (event) => {
      event.preventDefault();
      this._push({ blocked: 'download-blocked' });
    });
    // New windows / pop-ups / target=_blank are denied at the view level too
    // (see _createGuest), but deny at the session level as a backstop.
    ses.on('web-contents-created', (_event, contents) => {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    });
  }

  // ==================== URL policy ====================

  _classify(rawUrl) {
    return classifyUrl(rawUrl, { blockedPorts: this.blockedPorts });
  }

  /**
   * Async guard: synchronous policy first, then DNS-resolve non-literal
   * hostnames and refuse anything that resolves to a private address
   * (protects against DNS rebinding to 127.0.0.1 / RFC1918 space).
   */
  async _resolveAndCheck(rawUrl) {
    const verdict = this._classify(rawUrl);
    if (!verdict.ok) return verdict;
    let host;
    try { host = new URL(verdict.url).hostname.toLowerCase(); } catch { return verdict; }
    if (isPrivateIpLiteral(host)) return verdict; // already covered, but safe
    try {
      const records = await dns.lookup(host, { all: true });
      for (const r of records) {
        const addr = r.address;
        const isPriv = addr.includes(':') ? isPrivateIPv6(addr) : isPrivateIPv4(addr);
        if (isPriv) return { ok: false, reason: 'resolves-to-private-address' };
      }
    } catch (_) {
      // DNS failure: let the page load attempt surface the error normally.
    }
    return verdict;
  }

  // ==================== guest view ====================

  _createGuest() {
    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:axiom-browser',
        preload: undefined,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // No AXIOM APIs exist in this world; the guest also gets no
        // spellcheck/history extras that could reach back into the app.
        enableWebSQL: false,
        navigateOnDragDrop: false
      }
    });
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' })); // pop-ups / _blank

    wc.on('did-start-loading', () => this._push({ loading: true, error: null }));
    wc.on('did-stop-loading', () => this._push({ loading: false }));
    wc.on('page-title-updated', (_e, title) => this._push({ title: title || '' }));
    wc.on('did-navigate', (_e, url) => this._afterNavigate(url));
    wc.on('did-navigate-in-page', (_e, url) => this._afterNavigate(url));
    wc.on('did-fail-load', (_e, code, desc, url) => {
      if (code === -3) return; // aborted by our own redirect logic
      this._push({ error: `Page failed to load (${desc || code}).` });
    });

    // Every main-frame navigation goes through the policy. We prevent the
    // default navigation, verify (including DNS), then load explicitly —
    // this closes the window a redirect could otherwise slip through.
    wc.on('will-navigate', (event, url) => {
      event.preventDefault();
      void (async () => {
        const verdict = await this._resolveAndCheck(url);
        if (!verdict.ok) {
          this._push({ blocked: verdict.reason });
          return;
        }
        wc.loadURL(verdict.url);
      })();
    });

    // Sub-frame navigations: same policy, deny-only (never redirect).
    wc.on('will-frame-navigate', (event, url) => {
      const verdict = this._classify(url);
      if (!verdict.ok) {
        event.preventDefault();
        this._push({ blocked: `frame blocked: ${verdict.reason}` });
      }
    });

    return view;
  }

  _afterNavigate(url) {
    const wc = this.view ? this.view.webContents : null;
    this._push({
      url: url || (wc ? wc.getURL() : ''),
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false
    });
  }

  _push(patch) {
    this.state = { ...this.state, ...patch };
    if (this.onState) this.onState(this.state);
  }

  // ==================== public API ====================

  isOpen() { return !!this.view; }

  getState() { return this.state; }

  /**
   * Open (or re-target) the browser tab to a URL.
   * @returns {Promise<{ok: boolean, reason?: string, state?: object}>}
   */
  async open(rawUrl) {
    const verdict = await this._resolveAndCheck(rawUrl);
    if (!verdict.ok) {
      this._push({ blocked: verdict.reason, open: false });
      return { ok: false, reason: verdict.reason };
    }
    if (!this.view) {
      this.view = this._createGuest();
      this.mainWindow.contentView.addChildView(this.view);
    }
    this._push({ open: true, blocked: null, url: verdict.url });
    // Bounds are owned by the renderer (it knows the layout); until it
    // sends set-bounds the view sits offscreen at zero size.
    this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    this.view.webContents.loadURL(verdict.url);
    return { ok: true, state: this.state };
  }

  back() {
    if (!this.view) return { ok: false, reason: 'no-page' };
    const nav = this.view.webContents.navigationHistory;
    if (nav.canGoBack()) { nav.goBack(); return { ok: true }; }
    return { ok: false, reason: 'nothing-to-go-back-to' };
  }

  forward() {
    if (!this.view) return { ok: false, reason: 'no-page' };
    const nav = this.view.webContents.navigationHistory;
    if (nav.canGoForward()) { nav.goForward(); return { ok: true }; }
    return { ok: false, reason: 'nothing-to-go-forward-to' };
  }

  reload() {
    if (!this.view) return { ok: false, reason: 'no-page' };
    this.view.webContents.reload();
    return { ok: true };
  }

  close() {
    if (!this.view) return { ok: false };
    this.mainWindow.contentView.removeChildView(this.view);
    this.view.webContents.close();
    this.view = null;
    this.state = {
      open: false, url: '', title: '', canGoBack: false, canGoForward: false,
      loading: false, blocked: null, error: null
    };
    if (this.onState) this.onState(this.state);
    return { ok: true };
  }

  setBounds(bounds) {
    if (!this.view || !bounds) return;
    const { x, y, width, height } = bounds;
    if ([x, y, width, height].some((n) => typeof n !== 'number' || !Number.isFinite(n))) return;
    this.view.setBounds({
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      width: Math.max(0, Math.round(width)),
      height: Math.max(0, Math.round(height))
    });
  }

  /**
   * Bounded readable-text extraction from the current page. Returns
   * {title, url, text} — callers MUST treat every field as untrusted.
   */
  async extract() {
    if (!this.view) return { ok: false, reason: 'no-page' };
    try {
      const raw = await this.view.webContents.executeJavaScript(GUEST_SCRIPT);
      const data = JSON.parse(raw);
      return {
        ok: true,
        title: String(data.title || '').slice(0, 300),
        url: String(data.url || ''),
        text: String(data.text || '').slice(0, EXTRACT_CHAR_LIMIT)
      };
    } catch (e) {
      return { ok: false, reason: `extract-failed: ${e.message}` };
    }
  }

  /** Open an external HTTPS link in the OS browser (used by Scholar action). */
  openExternal(url) {
    const verdict = this._classify(url);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    void shell.openExternal(verdict.url);
    return { ok: true };
  }

  /**
   * Self-audit used by the acceptance hook: proves from INSIDE the guest
   * that the AXIOM bridge, Node and Electron globals are absent, and reports
   * the isolation configuration the view was created with.
   */
  async auditGuest() {
    if (!this.view) return { ok: false, reason: 'no-page' };
    const wc = this.view.webContents;
    let probe;
    try {
      probe = await wc.executeJavaScript(
        'JSON.stringify({' +
        'electronApi: typeof window.electronAPI,' +
        'require: typeof window.require,' +
        'process: typeof process,' +
        'protocol: window.location.protocol' +
        '})'
      );
    } catch (e) {
      return { ok: false, reason: `probe-failed: ${e.message}` };
    }
    let parsed = {};
    try { parsed = JSON.parse(probe); } catch (_) { /* keep defaults */ }
    return {
      ok: true,
      guest: {
        electronApi: parsed.electronApi,   // expect 'undefined'
        require: parsed.require,           // expect 'undefined'
        process: parsed.process,           // expect 'undefined'
        protocol: parsed.protocol          // expect 'https:'
      },
      configured: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: false,
        partition: 'persist:axiom-browser',
        windowOpen: 'deny',
        downloads: 'blocked',
        permissions: 'denied'
      }
    };
  }

  destroy() {
    this.close();
  }
}

module.exports = BrowserService;
module.exports.EXTRACT_CHAR_LIMIT = EXTRACT_CHAR_LIMIT;