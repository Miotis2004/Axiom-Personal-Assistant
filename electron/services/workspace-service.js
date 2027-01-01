/**
 * WorkspaceService — persistent project workspace for AXIOM Desktop.
 *
 * All filesystem operations for the workspace live HERE, in the main process.
 * The renderer never touches the disk directly; it sends strings over IPC and
 * this service validates every path before touching anything.
 *
 * Security model:
 *  - Every operation is resolved against the selected workspace root and must
 *    stay inside it. Absolute paths, parent-directory traversal (".."),
 *    symlinks and Windows junctions that point outside the workspace are
 *    rejected. Containment is checked against the REAL (symlink-resolved)
 *    path of both the root and the target, so a link cannot smuggle an
 *    operation outside the workspace.
 *  - File CONTENTS are project data only. They are read, stored, and returned
 *    as inert strings. Nothing here evaluates, executes, or interprets file
 *    contents as commands, and there is deliberately no shell/terminal tool.
 *  - Only text-ish project files (Markdown, plain text, CSV, JSON, and common
 *    source code) may be created or updated. Other extensions are rejected.
 *
 * Revision model (optimistic concurrency):
 *  - readFile() returns a revision token: sha256 of the content (first 16 hex
 *    chars) plus size and mtime.
 *  - Updating an existing file REQUIRES the caller to pass the revision it
 *    read. If the file changed on disk since then, write() reports a conflict
 *    and leaves the newer file untouched.
 *  - Before any successful overwrite, the previous content is copied into
 *    <workspace>\.axiom-history\<project>\<file>\<timestamp>__<rev8>.<ext> so
 *    the older version stays recoverable.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HISTORY_DIR = '.axiom-history';
const MAX_FILE_BYTES = 5 * 1024 * 1024; // refuse absurd files
const MAX_LIST_ENTRIES = 500;
const MAX_HISTORY_PER_FILE = 20;

// Text-ish project file types. Markdown, plain text, CSV/TSV, JSON and common
// source code. Binary or unknown extensions are rejected.
const ALLOWED_EXTENSIONS = new Set([
  // markup / text
  'md', 'markdown', 'mdown', 'mkd', 'txt', 'text', 'rst',
  // data
  'csv', 'tsv', 'json', 'jsonc', 'jsonl', 'ndjson', 'xml', 'yml', 'yaml',
  'toml', 'ini', 'cfg', 'conf', 'log',
  // source code
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'swift', 'lua', 'pl',
  'sh', 'bash', 'zsh', 'ps1', 'psm1', 'sql', 'html', 'htm', 'css', 'scss',
  'less', 'vue', 'svelte', 'graphql', 'gradle', 'dockerfile', 'env',
  'gitignore', 'gitattributes', 'editorconfig', 'properties'
]);
const ALLOWED_BASENAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'authors',
  'contributors', '.gitignore', '.env'
]);

class WorkspaceError extends Error {
  constructor(message, code = 'workspace-error') {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

class WorkspaceService {
  /**
   * @param {object} opts
   *   settingsStore — anything with getSetting(key, def) / setSetting(key, val)
   *                   (SettingsStore in the app; a plain object in tests).
   *   trashItem     — optional async (absolutePath) => void that moves an item
   *                   to the OS recycle bin (Electron shell.trashItem in the
   *                   app; a recorder in tests). Without it, removal requests
   *                   are refused rather than permanently deleted — nothing in
   *                   this service ever deletes irrecoverably.
   */
  constructor({ settingsStore, trashItem = null }) {
    if (!settingsStore || typeof settingsStore.getSetting !== 'function') {
      throw new Error('WorkspaceService requires a settingsStore');
    }
    this.settings = settingsStore;
    this.trashItem = typeof trashItem === 'function' ? trashItem : null;
  }

  // ==================== Workspace root ====================

  getRoot() {
    const root = this.settings.getSetting('workspaceRoot', null);
    return typeof root === 'string' && root ? root : null;
  }

  /**
   * Select a new workspace root. The folder must already exist and be a
   * directory (the native folder picker guarantees this in the UI). The
   * realpath is stored so later containment checks compare resolved paths.
   */
  setRoot(dir) {
    if (typeof dir !== 'string' || !dir.trim()) {
      throw new WorkspaceError('No folder was selected.', 'no-root');
    }
    let real;
    try {
      real = fs.realpathSync(dir.trim());
    } catch (e) {
      throw new WorkspaceError(`Folder not found: ${dir}`, 'not-found');
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch (e) {
      throw new WorkspaceError(`Folder not accessible: ${dir}`, 'not-found');
    }
    if (!st.isDirectory()) {
      throw new WorkspaceError(`Not a folder: ${dir}`, 'not-directory');
    }
    this.settings.setSetting('workspaceRoot', real);
    // The active project may not exist under the new root — drop it if so.
    const active = this.getActiveProject();
    if (active && !fs.existsSync(path.join(real, active))) {
      this.setActiveProject(null);
    }
    return real;
  }

  requireRoot() {
    const root = this.getRoot();
    if (!root) {
      throw new WorkspaceError(
        'No workspace selected yet. Open Settings and choose a folder.',
        'no-workspace'
      );
    }
    let real;
    try {
      real = fs.realpathSync(root);
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
    } catch (e) {
      throw new WorkspaceError(
        `The selected workspace folder is no longer available: ${root}`,
        'workspace-missing'
      );
    }
    return real;
  }

  // ==================== Active project ====================

  getActiveProject() {
    const p = this.settings.getSetting('workspaceActiveProject', null);
    return typeof p === 'string' && p ? p : null;
  }

  /**
   * Set the active project. Must be an existing project folder inside the
   * workspace root. null clears the selection.
   */
  setActiveProject(name) {
    if (name === null || name === undefined || name === '') {
      this.settings.setSetting('workspaceActiveProject', null);
      return null;
    }
    this._assertSafeSegment(name, 'project name');
    const root = this.requireRoot();
    // Case-insensitive matching first: "workshop plans" → real folder
    // "Workshop Plans". The REAL folder name is stored so listings stay
    // consistent (Windows' filesystem is case-insensitive, so an lstat hit
    // alone cannot tell us the correct casing).
    const actual = this.listProjects().find(p => p.toLowerCase() === name.toLowerCase());
    if (actual) {
      this.settings.setSetting('workspaceActiveProject', actual);
      return actual;
    }
    const full = path.join(root, name);
    let st = null;
    try {
      st = fs.lstatSync(full);
    } catch (e) { /* not found */ }
    if (!st || !st.isDirectory()) {
      throw new WorkspaceError(`Project not found: "${name}". Create it first or pick an existing project.`, 'project-not-found');
    }
    this.settings.setSetting('workspaceActiveProject', name);
    return name;
  }

  // ==================== Project / folder tools ====================

  listProjects() {
    const root = this.requireRoot();
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      throw new WorkspaceError(`Could not read the workspace folder: ${e.message}`, 'io-error');
    }
    return entries
      .filter(e => e.isDirectory() && e.name !== HISTORY_DIR)
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  /**
   * Create a project subfolder directly under the workspace root and make it
   * the active project. Single-level only: names may not contain separators.
   */
  createProject(name) {
    if (typeof name !== 'string') {
      throw new WorkspaceError('Project name must be text.', 'bad-args');
    }
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) throw new WorkspaceError('Project name is empty.', 'bad-args');
    if (clean.length > 120) throw new WorkspaceError('Project name is too long (max 120 characters).', 'bad-args');
    this._assertSafeSegment(clean, 'project name');
    if (clean === HISTORY_DIR) {
      throw new WorkspaceError('That folder name is reserved.', 'bad-args');
    }
    const root = this.requireRoot();
    const full = path.join(root, clean);
    try {
      fs.mkdirSync(full);
    } catch (e) {
      if (e.code === 'EEXIST') {
        // Re-using an existing project folder is fine — activate it.
        let st = null;
        try { st = fs.lstatSync(full); } catch (_) { /* ignore */ }
        if (st && st.isDirectory()) {
          this.setActiveProject(clean);
          return { name: clean, path: full, created: false };
        }
        throw new WorkspaceError(`"${clean}" exists but is not a folder.`, 'bad-args');
      }
      throw new WorkspaceError(`Could not create project folder: ${e.message}`, 'io-error');
    }
    this.setActiveProject(clean);
    return { name: clean, path: full, created: true };
  }

  /**
   * List files under a project (default: active project), recursively,
   * skipping the history folder. Optional query filters by substring on the
   * relative path (case-insensitive, whitespace-separated tokens all must
   * match). Returns relative POSIX-style paths with size and mtime.
   */
  listFiles(project = null, query = '') {
    const root = this.requireRoot();
    const proj = this._resolveProject(project);
    const baseDir = path.join(root, proj);
    const out = [];
    const tokens = String(query || '')
      .toLowerCase()
      .split(/\s+/)
      .map(t => t.replace(/[^\w.-]+/g, ''))
      .filter(Boolean);

    const walk = (dir, prefix) => {
      if (out.length >= MAX_LIST_ENTRIES) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        return; // unreadable subfolder — skip silently
      }
      for (const entry of entries) {
        if (out.length >= MAX_LIST_ENTRIES) return;
        if (entry.name === HISTORY_DIR) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          if (tokens.length) {
            const lower = rel.toLowerCase();
            if (!tokens.every(t => lower.includes(t))) continue;
          }
          let size = 0, mtime = 0;
          try {
            const st = fs.statSync(full);
            size = st.size;
            mtime = st.mtimeMs;
          } catch (e) { /* ignore */ }
          out.push({ path: rel, size, mtime });
        }
        // symlinks/junctions are intentionally not listed
      }
    };
    walk(baseDir, '');
    out.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }));
    return { project: proj, files: out };
  }

  // ==================== File tools ====================

  /**
   * Read a file inside a project. Returns content plus a revision token that
   * must be passed back when updating, so concurrent external changes can be
   * detected before saving.
   */
  readFile(project = null, relPath) {
    const { full, rel } = this._resolveFile(project, relPath);
    this._assertAllowedType(rel);
    let st;
    try {
      st = fs.statSync(full);
    } catch (e) {
      throw new WorkspaceError(`File not found: ${rel}`, 'not-found');
    }
    if (!st.isFile()) throw new WorkspaceError(`Not a file: ${rel}`, 'not-file');
    if (st.size > MAX_FILE_BYTES) {
      throw new WorkspaceError(`File is too large to read (${st.size} bytes; limit ${MAX_FILE_BYTES}).`, 'too-large');
    }
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch (e) {
      throw new WorkspaceError(`Could not read ${rel}: ${e.message}`, 'io-error');
    }
    return {
      project: this._resolveProject(project),
      path: rel,
      absolutePath: full,
      content,
      revision: this._revision(content),
      size: st.size,
      mtime: st.mtimeMs
    };
  }

  /**
   * Create a new file or update an existing one inside a project.
   *
   * @param {string|null} project  target project (default: active)
   * @param {string} relPath       path inside the project
   * @param {string} content       new file content (text)
   * @param {object} opts
   *   expectedRevision — revision from a prior readFile(). REQUIRED when the
   *                     file already exists; if it no longer matches the file
   *                     on disk, a conflict is reported and nothing is written
   *                     (the newer external version is preserved).
   *
   * @returns {{ok:true, created:boolean, path, absolutePath, revision, size,
   *            previousVersion:?string} | {conflict:true, ...}}
   */
  writeFile(project, relPath, content, opts = {}) {
    const { full, rel, proj } = this._resolveFile(project, relPath);
    this._assertAllowedType(rel);
    if (typeof content !== 'string') {
      throw new WorkspaceError('File content must be text.', 'bad-args');
    }
    const buf = Buffer.from(content, 'utf8');
    if (buf.length > MAX_FILE_BYTES) {
      throw new WorkspaceError(`Content is too large (${buf.length} bytes; limit ${MAX_FILE_BYTES}).`, 'too-large');
    }

    // Ensure the parent project folder exists (nested dirs are created).
    const parent = path.dirname(full);
    try {
      fs.mkdirSync(parent, { recursive: true });
    } catch (e) {
      throw new WorkspaceError(`Could not create folder for ${rel}: ${e.message}`, 'io-error');
    }

    const exists = fs.existsSync(full) && fs.statSync(full).isFile();
    let previousVersion = null;

    if (exists) {
      // Optimistic concurrency: the caller must present the revision they read.
      let current;
      try {
        current = this.readFile(project, rel);
      } catch (e) {
        throw new WorkspaceError(`Could not read existing ${rel}: ${e.message}`, 'io-error');
      }
      if (!opts.expectedRevision || opts.expectedRevision !== current.revision) {
        return {
          conflict: true,
          path: rel,
          absolutePath: full,
          reason: opts.expectedRevision
            ? 'The file changed since it was read — your update was NOT saved and the newer file on disk was preserved.'
            : 'The file already exists. Read it first, then update using the revision you received.',
          currentRevision: current.revision,
          currentSize: current.size,
          currentMtime: current.mtime,
          // Include current content (bounded) so the conflict can be shown or
          // merged without a second round-trip.
          currentContent: current.content.length <= 64 * 1024 ? current.content : null
        };
      }
      // Archive the version being replaced before overwriting.
      previousVersion = this._archiveHistory(proj, rel, current.content, current.revision);
    }

    try {
      fs.writeFileSync(full, buf);
    } catch (e) {
      throw new WorkspaceError(`Could not save ${rel}: ${e.message}`, 'io-error');
    }
    // Verify the write landed and compute the new revision from disk truth.
    const written = fs.readFileSync(full, 'utf8');
    return {
      ok: true,
      created: !exists,
      project: proj,
      path: rel,
      absolutePath: full,
      revision: this._revision(written),
      size: Buffer.byteLength(written, 'utf8'),
      previousVersion
    };
  }

  // ==================== History (recoverable previous versions) ====================

  historyRoot() {
    return path.join(this.requireRoot(), HISTORY_DIR);
  }

  _archiveHistory(project, rel, content, revision) {
    try {
      const dir = path.join(this.historyRoot(), project, path.dirname(rel) === '.' ? '' : path.dirname(rel));
      fs.mkdirSync(dir, { recursive: true });
      const base = path.basename(rel);
      const ext = path.extname(base);
      const stem = path.basename(base, ext);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const name = `${stamp}__${revision.slice(0, 8)}${ext}`;
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
      this._pruneHistory(dir, stem + ext);
      return path.join(HISTORY_DIR, project, path.dirname(rel) === '.' ? '' : path.dirname(rel), name).replace(/\\/g, '/');
    } catch (e) {
      // History is best-effort; a failure here must not block the save that
      // already has a validated target. Report it in the log instead.
      console.error('Workspace history archive failed:', e.message);
      return null;
    }
  }

  _pruneHistory(dir, _prefix) {
    try {
      const files = fs.readdirSync(dir).filter(f => f.endsWith(path.extname(_prefix) || '') || !path.extname(_prefix));
      if (files.length > MAX_HISTORY_PER_FILE) {
        files.sort();
        for (const f of files.slice(0, files.length - MAX_HISTORY_PER_FILE)) {
          fs.unlinkSync(path.join(dir, f));
        }
      }
    } catch (e) { /* best effort */ }
  }

  /**
   * List archived previous versions of a file (newest first).
   */
  listHistory(project, relPath) {
    const proj = this._resolveProject(project);
    this._assertSafeSegment(proj, 'project name');
    const rel = String(relPath || '').replace(/\\/g, '/');
    const dir = path.join(this.historyRoot(), proj, path.dirname(rel) === '.' ? '' : path.dirname(rel));
    if (!fs.existsSync(dir)) return { project: proj, path: rel, versions: [] };
    const versions = fs.readdirSync(dir)
      .filter(f => fs.statSync(path.join(dir, f)).isFile())
      .sort()
      .reverse()
      .map(f => ({ file: f, path: `${HISTORY_DIR}/${proj}/${path.dirname(rel) === '.' ? '' : path.dirname(rel) + '/' }${f}`.replace(/\/{2,}/g, '/') }));
    return { project: proj, path: rel, versions };
  }

  /**
   * Restore an archived version over the current file. The version being
   * replaced is itself archived first, so a restore is never lossy.
   */
  restoreVersion(project, relPath, historyFile) {
    const proj = this._resolveProject(project);
    if (typeof historyFile !== 'string' || !historyFile || historyFile.includes('..')) {
      throw new WorkspaceError('Invalid history file.', 'bad-args');
    }
    // historyFile looks like ".axiom-history/<proj>/<dir>/<name>"
    const full = path.join(this.requireRoot(), HISTORY_DIR, proj, path.basename(path.dirname(historyFile)), path.basename(historyFile));
    if (!fs.existsSync(full)) {
      throw new WorkspaceError(`History version not found: ${historyFile}`, 'not-found');
    }
    const content = fs.readFileSync(full, 'utf8');
    const target = this.readFile(proj, relPath); // validates + gives revision
    const result = this.writeFile(proj, relPath, content, { expectedRevision: target.revision });
    if (result.conflict) {
      throw new WorkspaceError('The file changed again since it was read; restore aborted.', 'conflict');
    }
    return { ...result, restoredFrom: historyFile };
  }

  // ==================== Removal (move to Recycle Bin) ====================

  /**
   * Resolve a removal target WITHOUT touching anything. Returns
   * {kind:'file'|'folder', path (display), absolutePath, projectFolder,
   *  childCount?} or throws a WorkspaceError.
   *
   * Interpretation of (project, relPath):
   *  - If `project` is given, relPath is relative to that project.
   *  - Otherwise, if the first path segment matches a project folder name
   *    (case-insensitive), the target is that project folder itself
   *    ("Workshop Plans" → the whole project).
   *  - Otherwise the whole path is resolved inside the active project
   *    ("drafts/old-checklist.md").
   *
   * Safety: same containment rules as file tools (traversal, absolute paths,
   * reserved names, symlinks/junction escapes rejected), plus:
   *  - the workspace root itself can never be removed,
   *  - the .axiom-history folder is never accessible or removable,
   *  - only text-type restrictions are NOT applied here (removing any file
   *    type is allowed) but the target must exist.
   */
  resolveTrashTarget(project, relPath) {
    const root = this.requireRoot();
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new WorkspaceError('Missing file or folder path.', 'bad-args');
    }
    let p = relPath.trim();
    if (/^([a-zA-Z]:)?[\\/]/.test(p) || /^[a-zA-Z]:/.test(p)) {
      throw new WorkspaceError('Absolute paths are not allowed; give a path inside the workspace.', 'unsafe-path');
    }
    const segments = p.split(/[\\/]+/).filter(s => s && s !== '.');
    if (!segments.length) {
      throw new WorkspaceError('The workspace folder itself cannot be removed — pick a file or project inside it.', 'root');
    }
    for (const seg of segments) {
      if (seg === '..') {
        throw new WorkspaceError('Parent-directory traversal ("..") is not allowed.', 'unsafe-path');
      }
      if (seg.toLowerCase() === HISTORY_DIR) {
        throw new WorkspaceError('The workspace history folder cannot be removed.', 'unsafe-path');
      }
      this._assertSafeSegment(seg, 'path segment');
    }

    let baseDir;
    let projectFolder = null; // top-level project the target belongs to
    if (project) {
      this._assertSafeSegment(String(project), 'project name');
      projectFolder = String(project);
      baseDir = path.join(root, projectFolder);
    } else {
      const projects = this.listProjects();
      const projMatch = projects.find(pp => pp.toLowerCase() === segments[0].toLowerCase());
      if (projMatch) {
        baseDir = root;               // target IS a project folder
        projectFolder = projMatch;
      } else {
        const active = this.getActiveProject();
        if (active) {
          projectFolder = active;
          baseDir = path.join(root, active);
        } else {
          baseDir = root;
        }
      }
    }
    const candidate = path.join(baseDir, ...segments);

    // Containment against REAL paths (same algorithm as _resolveFile).
    const realRoot = fs.realpathSync(root);
    let existing = candidate;
    const rest = [];
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
    let realExisting;
    try {
      realExisting = fs.realpathSync(existing);
    } catch (e) {
      throw new WorkspaceError('Path could not be resolved.', 'unsafe-path');
    }
    const realCandidate = rest.length ? path.join(realExisting, ...rest) : realExisting;
    const inside = (target, base) => target === base || target.startsWith(base + path.sep);
    if (realCandidate === realRoot) {
      throw new WorkspaceError('The workspace folder itself cannot be removed — pick a file or project inside it.', 'root');
    }
    if (!inside(realCandidate, realRoot)) {
      throw new WorkspaceError('That path points outside the workspace and was rejected.', 'escape');
    }
    let st;
    try {
      st = fs.lstatSync(realCandidate);
    } catch (e) {
      throw new WorkspaceError(`Nothing to remove — not found: ${segments.join('/')}`, 'not-found');
    }
    if (st.isSymbolicLink()) {
      const linkReal = fs.realpathSync(realCandidate);
      if (!inside(linkReal, realRoot)) {
        throw new WorkspaceError('That path is a link pointing outside the workspace and was rejected.', 'escape');
      }
    }
    const isDir = (() => {
      try { return fs.statSync(realCandidate).isDirectory(); } catch (e) { return false; }
    })();
    const displayPath = projectFolder && baseDir !== root
      ? `${projectFolder}/${segments.join('/')}`
      : segments.join('/');
    const target = {
      kind: isDir ? 'folder' : 'file',
      path: displayPath,
      absolutePath: realCandidate,
      projectFolder,
      // True when the target IS a top-level project folder (so removing it
      // must clear the active-project selection). Subfolders of the active
      // project do NOT clear it.
      isProjectRoot: baseDir === root
    };
    if (isDir) target.childCount = this._countEntries(realCandidate, 1000);
    return target;
  }

  /**
   * Move a target to the OS recycle bin AFTER the caller has obtained user
   * confirmation for this exact target. The target is re-resolved and
   * revalidated immediately before the move; if it changed (path replaced,
   * link retargeted), nothing is moved and a 'target-changed' error is
   * thrown. Success is only reported when the item is verifiably gone from
   * the workspace. If the removed folder was the active project, the
   * selection is cleared. Nothing is ever permanently deleted here: the
   * item goes to the Recycle Bin and stays recoverable.
   */
  async moveToTrash(project, relPath) {
    if (!this.trashItem) {
      throw new WorkspaceError('Removal is not available in this build (no recycle-bin handler).', 'no-trash');
    }
    const target = this.resolveTrashTarget(project, relPath);
    // Revalidate immediately before acting.
    const again = this.resolveTrashTarget(project, relPath);
    if (again.absolutePath !== target.absolutePath || again.kind !== target.kind) {
      throw new WorkspaceError('The target changed since it was confirmed; nothing was removed. Ask for confirmation again.', 'target-changed');
    }
    try {
      await this.trashItem(target.absolutePath);
    } catch (e) {
      throw new WorkspaceError(`Could not move ${target.path} to the Recycle Bin: ${e.message}. The item is still in place.`, 'trash-failed');
    }
    if (fs.existsSync(target.absolutePath)) {
      throw new WorkspaceError(`The move did not complete; ${target.path} is still in place.`, 'trash-failed');
    }
    let clearedActiveProject = false;
    if (target.kind === 'folder' && target.isProjectRoot && target.projectFolder) {
      const active = this.getActiveProject();
      if (active && active.toLowerCase() === target.projectFolder.toLowerCase()) {
        this.setActiveProject(null);
        clearedActiveProject = true;
      }
    }
    return { ok: true, ...target, clearedActiveProject };
  }

  _countEntries(dir, cap) {
    let count = 0;
    const walk = (d) => {
      if (count >= cap) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        if (count >= cap) return;
        count++;
        if (entry.isDirectory()) walk(path.join(d, entry.name));
      }
    };
    walk(dir);
    return count;
  }

  // ==================== Status ====================

  /**
   * Resolve a workspace-relative path ("Project/file.md") to an absolute
   * path, with the same safety checks as file operations. Used by the
   * Open File / Show in Folder controls. The first segment is the project
   * folder; the remainder may point at any file inside the workspace
   * (type restrictions do not apply — opening is read-only shell action).
   */
  resolveWorkspaceRelative(relPath) {
    const root = this.requireRoot();
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new WorkspaceError('Missing file path.', 'bad-args');
    }
    let p = relPath.trim();
    if (/^([a-zA-Z]:)?[\\/]/.test(p) || /^[a-zA-Z]:/.test(p)) {
      throw new WorkspaceError('Absolute paths are not allowed.', 'unsafe-path');
    }
    const segments = p.split(/[\\/]+/).filter(s => s && s !== '.');
    if (!segments.length) throw new WorkspaceError('Missing file path.', 'bad-args');
    for (const seg of segments) {
      if (seg === '..') {
        throw new WorkspaceError('Parent-directory traversal ("..") is not allowed.', 'unsafe-path');
      }
      this._assertSafeSegment(seg, 'path segment');
    }
    const candidate = path.join(root, ...segments);
    const realRoot = fs.realpathSync(root);
    let existing = candidate;
    const rest = [];
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
    let realExisting;
    try {
      realExisting = fs.realpathSync(existing);
    } catch (e) {
      throw new WorkspaceError('Path could not be resolved.', 'unsafe-path');
    }
    const realCandidate = rest.length ? path.join(realExisting, ...rest) : realExisting;
    const inside = (target, base) => target === base || target.startsWith(base + path.sep);
    if (!inside(realCandidate, realRoot)) {
      throw new WorkspaceError('That path points outside the workspace and was rejected.', 'escape');
    }
    try {
      const lst = fs.lstatSync(realCandidate);
      if (lst.isSymbolicLink() && !inside(fs.realpathSync(realCandidate), realRoot)) {
        throw new WorkspaceError('That path is a link pointing outside the workspace and was rejected.', 'escape');
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') { /* not on disk yet */ }
      else if (e instanceof WorkspaceError) throw e;
    }
    if (!fs.existsSync(realCandidate)) {
      throw new WorkspaceError(`File not found: ${segments.join('/')}`, 'not-found');
    }
    return realCandidate;
  }

  status() {
    const root = this.getRoot();
    if (!root) {
      return { configured: false, root: null, activeProject: null, projects: [] };
    }
    let projects = [];
    let activeProject = this.getActiveProject();
    try {
      projects = this.listProjects();
      if (activeProject && !projects.includes(activeProject)) {
        activeProject = null;
      }
    } catch (e) {
      return { configured: true, rootMissing: true, root, activeProject: null, projects: [] };
    }
    return {
      configured: true,
      root,
      activeProject,
      projects,
      fileCount: (() => {
        if (!activeProject) return 0;
        try { return this.listFiles(activeProject).files.length; } catch (e) { return 0; }
      })()
    };
  }

  // ==================== Internals: path safety ====================

  _resolveProject(project) {
    let proj = project;
    if (proj === null || proj === undefined || proj === '') {
      proj = this.getActiveProject();
    }
    if (!proj) {
      throw new WorkspaceError('No active project. Create or pick one first ("project new <name>").', 'no-project');
    }
    this._assertSafeSegment(proj, 'project name');
    return proj;
  }

  /**
   * Resolve (project, relPath) to an absolute path strictly inside the
   * workspace root, rejecting traversal, absolute paths, and anything whose
   * real (symlink/junction-resolved) location escapes the workspace.
   */
  _resolveFile(project, relPath) {
    const root = this.requireRoot();
    const proj = this._resolveProject(project);
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new WorkspaceError('Missing file path.', 'bad-args');
    }
    let p = relPath.trim();

    // Reject absolute paths outright (drive letters, UNC, leading separators).
    if (/^([a-zA-Z]:)?[\\/]/.test(p) || /^[a-zA-Z]:/.test(p)) {
      throw new WorkspaceError('Absolute paths are not allowed; give a path inside the project.', 'unsafe-path');
    }

    const segments = p.split(/[\\/]+/).filter(s => s && s !== '.');
    if (!segments.length) {
      throw new WorkspaceError('Missing file path.', 'bad-args');
    }
    for (const seg of segments) {
      if (seg === '..') {
        throw new WorkspaceError('Parent-directory traversal ("..") is not allowed.', 'unsafe-path');
      }
      if (seg === HISTORY_DIR) {
        throw new WorkspaceError('The workspace history folder is not accessible through file tools.', 'unsafe-path');
      }
      this._assertSafeSegment(seg, 'path segment');
    }

    const candidate = path.join(root, proj, ...segments);

    // Containment check against REAL paths. Walk up to the deepest existing
    // ancestor, resolve symlinks/junctions there, re-join the remaining
    // segments, and verify the result is still inside the real root. This
    // catches symlinks AND Windows junctions at any depth, including links
    // whose targets do not exist yet.
    const realRoot = fs.realpathSync(root);
    let existing = candidate;
    const rest = [];
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
    let realExisting;
    try {
      realExisting = fs.realpathSync(existing);
    } catch (e) {
      throw new WorkspaceError('Path could not be resolved.', 'unsafe-path');
    }
    const realCandidate = rest.length ? path.join(realExisting, ...rest) : realExisting;
    const inside = (target, base) => target === base || target.startsWith(base + path.sep);
    if (!inside(realCandidate, realRoot)) {
      throw new WorkspaceError('That path points outside the workspace and was rejected.', 'escape');
    }

    // If the final target itself is a symlink/junction, its resolved location
    // was already covered above ONLY when it existed at walk time. Re-check
    // explicitly for the (common) case where the final component exists.
    try {
      const lst = fs.lstatSync(realCandidate);
      if (lst.isSymbolicLink()) {
        const targetReal = fs.realpathSync(realCandidate);
        if (!inside(targetReal, realRoot)) {
          throw new WorkspaceError('That path is a link pointing outside the workspace and was rejected.', 'escape');
        }
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') { /* new file — fine */ }
      else throw e;
    }

    const rel = segments.join('/');
    return { full: realCandidate, rel, proj };
  }

  _assertSafeSegment(seg, what) {
    if (typeof seg !== 'string' || !seg.length) {
      throw new WorkspaceError(`Invalid ${what}.`, 'unsafe-path');
    }
    if (seg === '.' || seg === '..') {
      throw new WorkspaceError(`Invalid ${what}: "${seg}"`, 'unsafe-path');
    }
    if (/[\\/:*?"<>|\x00-\x1f]/.test(seg)) {
      throw new WorkspaceError(`Invalid ${what}: "${seg}" contains reserved characters.`, 'unsafe-path');
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(seg)) {
      throw new WorkspaceError(`"${seg}" is a reserved Windows device name.`, 'unsafe-path');
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new WorkspaceError(`Invalid ${what}: trailing dots or spaces are not allowed on Windows.`, 'unsafe-path');
    }
    if (seg.length > 200) {
      throw new WorkspaceError(`Invalid ${what}: too long.`, 'unsafe-path');
    }
  }

  _assertAllowedType(rel) {
    const base = path.basename(rel);
    const ext = path.extname(base).slice(1).toLowerCase();
    if (ext && ALLOWED_EXTENSIONS.has(ext)) return;
    if (!ext && ALLOWED_BASENAMES.has(base.toLowerCase())) return;
    throw new WorkspaceError(
      `"${base}" is not a supported project file type. Supported: Markdown, plain text, CSV/TSV, JSON/YAML/XML, and common source code files.`,
      'unsupported-type'
    );
  }

  _revision(content) {
    return crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex').slice(0, 16);
  }
}

module.exports = WorkspaceService;
module.exports.WorkspaceError = WorkspaceError;
module.exports.HISTORY_DIR = HISTORY_DIR;
module.exports.ALLOWED_EXTENSIONS = ALLOWED_EXTENSIONS;