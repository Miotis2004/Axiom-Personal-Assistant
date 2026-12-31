const path = require('path');
const fs = require('fs');

/**
 * MemoryStore — three-level persistent memory backed by SQLite + FTS5.
 *
 * Levels:
 *   - "pinned" : explicitly pinned facts; always loaded at startup and
 *                injected into every model request (within a char budget).
 *   - "user"   : user-requested memories ("Remember that ..."); retrieved
 *                on demand via search; take priority over agent memories.
 *   - "agent"  : agent-proposed memories from auto-capture; grounded in a
 *                quoted user message; only a user may promote them to pinned.
 *
 * All database access happens here (main process only). The renderer talks
 * to this store through IPC.
 */
class MemoryStore {
  /**
   * @param {object} options
   * @param {string} options.dbPath  Absolute path to the SQLite file.
   */
  constructor({ dbPath }) {
    this.dbPath = dbPath;
    this.db = null;
    // Cached copy of pinned facts used for prompt injection; invalidated on
    // any write so "forgetting" removes cached copies too.
    this._pinnedCache = null;
  }

  init() {
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL CHECK (level IN ('pinned','user','agent')),
        text TEXT NOT NULL,
        source TEXT,
        user_message_ref TEXT,
        prev_level TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        text,
        content='memories',
        content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `);
    // Migrations for databases created before a column existed.
    this._ensureColumn('memories', 'prev_level', 'TEXT');
    this._ensureColumn('memories', 'user_message_ref', 'TEXT');
  }

  _ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  // ---------------------------------------------------------------- writing

  /**
   * Insert a memory. Returns the created row, or {duplicate:true, existing}
   * when an identical (normalized) entry already exists at a non-pinned or
   * same level, in which case nothing is written.
   */
  add({ level, text, source = null, userMessageRef = null }) {
    if (!['pinned', 'user', 'agent'].includes(level)) {
      throw new Error(`Invalid memory level: ${level}`);
    }
    const clean = String(text || '').trim();
    if (!clean) throw new Error('Memory text is empty');

    const existing = this._findByNormalizedText(clean);
    if (existing && (existing.level === level || level === 'agent')) {
      return { duplicate: true, existing };
    }

    const now = new Date().toISOString();
    const info = this.db
      .prepare(`INSERT INTO memories (level, text, source, user_message_ref, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .run(level, clean, source, userMessageRef, now, now);
    this._invalidateCache();
    return this.getById(info.lastInsertRowid);
  }

  /** Exact (normalized) text lookup, for pin-by-statement dedupe. */
  findByText(text) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    return this._findByNormalizedText(clean);
  }

  update(id, text) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('Memory text is empty');
    const row = this.getById(id);
    if (!row) return null;
    this.db
      .prepare(`UPDATE memories SET text = ?, updated_at = ? WHERE id = ?`)
      .run(clean, new Date().toISOString(), id);
    this._invalidateCache();
    return this.getById(id);
  }

  delete(id) {
    const row = this.getById(id);
    if (!row) return false;
    this.db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
    this._invalidateCache();
    return true;
  }

  /** Pin a memory; remembers the previous level so unpin can restore it. */
  pin(id) {
    const row = this.getById(id);
    if (!row) return null;
    if (row.level === 'pinned') return row;
    this.db
      .prepare(`UPDATE memories SET level = 'pinned', prev_level = ?, updated_at = ? WHERE id = ?`)
      .run(row.level, new Date().toISOString(), id);
    this._invalidateCache();
    return this.getById(id);
  }

  /** Unpin a memory, restoring its previous level (defaults to "user"). */
  unpin(id) {
    const row = this.getById(id);
    if (!row) return null;
    if (row.level !== 'pinned') return row;
    const restore = row.prev_level && row.prev_level !== 'pinned' ? row.prev_level : 'user';
    this.db
      .prepare(`UPDATE memories SET level = ?, prev_level = NULL, updated_at = ? WHERE id = ?`)
      .run(restore, new Date().toISOString(), id);
    this._invalidateCache();
    return this.getById(id);
  }

  /** Most recently created memory — target for "pin this memory". */
  getLatest() {
    const row = this.db
      .prepare(`SELECT * FROM memories ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get();
    return row || null;
  }

  // ---------------------------------------------------------------- reading

  getById(id) {
    return this.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(Number(id)) || null;
  }

  list({ level = null, limit = 200 } = {}) {
    if (level) {
      return this.db
        .prepare(`SELECT * FROM memories WHERE level = ? ORDER BY updated_at DESC LIMIT ?`)
        .all(level, limit);
    }
    return this.db.prepare(`SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?`).all(limit);
  }

  /**
   * Full-text search using FTS5 bm25 ranking.
   * @param {string} query natural-language keywords
   * @param {object} opts {levels:[...], limit}
   */
  search(query, { levels = null, limit = 10 } = {}) {
    const q = this._toFtsQuery(String(query || '').trim());
    if (!q) return [];
    let rows;
    try {
      rows = this.db
        .prepare(`
          SELECT m.*, bm25(memories_fts) AS rank
          FROM memories_fts f
          JOIN memories m ON m.id = f.rowid
          WHERE memories_fts MATCH ?
          ORDER BY rank
          LIMIT 200
        `)
        .all(q);
    } catch {
      // Malformed FTS syntax (quotes etc.) — fall back to LIKE.
      rows = this.db
        .prepare(`SELECT * FROM memories WHERE text LIKE ? ORDER BY updated_at DESC LIMIT 50`)
        .all(`%${String(query).trim()}%`);
    }
    if (levels && levels.length) {
      rows = rows.filter(r => levels.includes(r.level));
    }
    return rows.slice(0, limit);
  }

  /** All pinned memories, newest first (used at startup and per-request). */
  getPinned(limit = 20) {
    return this.db
      .prepare(`SELECT * FROM memories WHERE level = 'pinned' ORDER BY updated_at DESC LIMIT ?`)
      .all(limit);
  }

  /** Cached pinned-facts block for prompt injection; invalidated on writes. */
  getPinnedCached() {
    if (this._pinnedCache === null) {
      this._pinnedCache = this.getPinned();
    }
    return this._pinnedCache;
  }

  count() {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get().n;
  }

  // ------------------------------------------------------------- settings

  getAutoCapture() {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'auto_capture'`).get();
    return row ? row.value === 'true' : false;
  }

  setAutoCapture(enabled) {
    this.db
      .prepare(`INSERT INTO meta (key, value) VALUES ('auto_capture', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(enabled ? 'true' : 'false');
    return this.getAutoCapture();
  }

  // -------------------------------------------------------------- helpers

  _findByNormalizedText(text) {
    const norm = this._normalize(text);
    const rows = this.db.prepare(`SELECT * FROM memories`).all();
    return rows.find(r => this._normalize(r.text) === norm) || null;
  }

  _normalize(text) {
    return String(text).toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
  }

  /** Convert a natural query into a safe FTS5 MATCH expression. */
  _toFtsQuery(query) {
    const tokens = query
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length >= 2 && !STOPWORDS.has(t));
    if (!tokens.length) {
      // Every word was a stopword; keep raw alphanumerics instead of failing.
      const raw = query.replace(/[^\w\s]/g, ' ').split(/\s+/).filter(Boolean);
      return raw.length ? raw.map(t => `"${t}"`).join(' OR ') : null;
    }
    return tokens.map(t => `"${t}"`).join(' OR ');
  }

  _invalidateCache() {
    this._pinnedCache = null;
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does',
  'did', 'you', 'your', 'i', 'my', 'me', 'we', 'our', 'about', 'that', 'this',
  'these', 'those', 'what', 'where', 'when', 'how', 'who', 'why', 'remember',
  'know', 'ask', 'asked', 'tell', 'told', 'of', 'to', 'in', 'on', 'at', 'for',
  'and', 'or', 'but', 'so', 'if', 'then', 'than', 'with', 'it', 'its', 'have',
  'has', 'had', 'can', 'could', 'would', 'should', 'will', 'just', 'please',
  'axiom', 'now', 'still', 'also', 'there', 'here'
]);

module.exports = MemoryStore;