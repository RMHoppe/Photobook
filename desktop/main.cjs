// @ts-check
// main.cjs — Electron main process of the Photobook desktop app.
//
// The web app in web/ runs unchanged in a sandboxed window. This process
//   - serves web/ over the privileged app://photobook/ scheme (module workers,
//     WASM fetches and IndexedDB need a real origin, which file:// lacks),
//   - serves photos and project files by absolute path under
//     app://photobook/@file/<encoded path> (image and project extensions only),
//   - answers the preload's IPC calls (native dialogs, folder listings,
//     project writes),
//   - routes downloads (PDF, CEWE ZIP) through a native save dialog,
//   - opens .photobook files from Finder or Explorer, keeps one instance,
//     remembers the window bounds and builds the native menu.

const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, screen, session, shell, nativeTheme } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { initUpdates, loadWebBundle, checkForUpdates, scheduleUpdateCheck, revertWebBundle } = require('./updates.cjs');

const SCHEME = 'app';
const ORIGIN = `${SCHEME}://photobook`;
/** URL path prefix under which files are served by absolute path. */
const FILE_ROUTE = '/@file/';

/** Packaged builds carry web/ inside the app archive; `npm run start` serves
 *  the repository's web/ build directly. A newer web app installed as a quick
 *  update (updates.cjs) is served from memory instead; see `webBundle`. */
const WEB_ROOT = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..', 'web');

/** Files of the installed web bundle, loaded once at startup (null = serve
 *  WEB_ROOT). The whole page set comes from one source for the session. */
/** @type {Map<string, Buffer<ArrayBuffer>> | null} */
let webBundle = null;

/** Photo formats the web app reads (web/constants.ts IMAGE_EXTS). */
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif', '.cr2', '.cr3']);
/** Project files. A `.json` project is only accepted once the user picked it
 *  in a dialog or opened it from the OS (see `grantedProjects`). */
const PROJECT_EXT = '.photobook';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.photobook': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.cr2': 'image/x-canon-cr2',
  '.cr3': 'image/x-canon-cr3',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
};

// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
}]);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Paths cross the IPC boundary with forward slashes on every platform (the
 *  web app splits image ids on "/"); turn one back into a native path. */
function nativePath(p) {
  return path.normalize(process.platform === 'win32' ? p.replace(/\//g, '\\') : p);
}

/** The form the renderer sees: absolute, forward slashes. */
function webPath(p) {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

const ext = (p) => path.extname(p).toLowerCase();

/** Project files picked in a dialog or opened from the OS this session. */
const grantedProjects = new Set();

function isProjectPath(p) {
  return ext(p) === PROJECT_EXT || (ext(p) === '.json' && grantedProjects.has(p));
}

/** Absolute path the renderer may read: photos and project files. */
function readablePath(webP) {
  if (typeof webP !== 'string' || webP.length === 0) return null;
  const p = nativePath(webP);
  if (!path.isAbsolute(p)) return null;
  return IMAGE_EXTS.has(ext(p)) || isProjectPath(p) ? p : null;
}

// ---------------------------------------------------------------------------
// app:// protocol
// ---------------------------------------------------------------------------

/** Content-Security-Policy for the app's pages. Inline scripts (the import
 *  map and the boot script in index.html) are allowed by their hashes. The
 *  icon font comes from jsDelivr, as in the browser build. */
function contentSecurityPolicy(html) {
  const hashes = [];
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    // The HTML parser turns CRLF/CR into LF before the browser hashes an inline
    // script, so hash the same text (a CRLF checkout would otherwise block it).
    const source = m[1].replace(/\r\n?/g, '\n');
    hashes.push(`'sha256-${crypto.createHash('sha256').update(source).digest('base64')}'`);
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "font-src 'self' data: https://cdn.jsdelivr.net",
    "img-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/** Serve one of the app's own files from WEB_ROOT. */
async function serveAppFile(pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  if (rel.endsWith('/')) rel += 'index.html';
  /** @type {Buffer<ArrayBuffer> | undefined} */
  let data;
  if (webBundle) {
    data = webBundle.get(rel.replace(/^\/+/, ''));
    if (!data) return new Response('Not found', { status: 404 });
  } else {
    const file = path.join(WEB_ROOT, rel);
    const inside = path.relative(WEB_ROOT, file);
    if (inside.startsWith('..') || path.isAbsolute(inside)) return new Response('Not found', { status: 404 });
    try {
      data = await fsp.readFile(file);
    } catch {
      return new Response('Not found', { status: 404 });
    }
  }
  const type = MIME[ext(rel)] ?? 'application/octet-stream';
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache' };
  if (ext(rel) === '.html') headers['Content-Security-Policy'] = contentSecurityPolicy(data.toString('utf8'));
  return new Response(data, { headers });
}

/** Serve a photo or project file by absolute path, streamed from disk. */
async function serveLocalFile(encoded) {
  let p;
  try {
    p = readablePath(decodeURIComponent(encoded));
  } catch {
    p = null;
  }
  if (!p) return new Response('Forbidden', { status: 403 });
  try {
    const st = await fsp.stat(p);
    if (!st.isFile()) return new Response('Not found', { status: 404 });
    const body = /** @type {ReadableStream} */ (Readable.toWeb(fs.createReadStream(p)));
    return new Response(body, {
      headers: {
        'Content-Type': MIME[ext(p)] ?? 'application/octet-stream',
        'Content-Length': String(st.size),
        'Last-Modified': st.mtime.toUTCString(),
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

function registerAppProtocol() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.host !== 'photobook') return new Response('Not found', { status: 404 });
    if (url.pathname.startsWith(FILE_ROUTE)) return serveLocalFile(url.pathname.slice(FILE_ROUTE.length));
    return serveAppFile(url.pathname);
  });
}

// ---------------------------------------------------------------------------
// IPC (the preload's window.photobookDesktop)
// ---------------------------------------------------------------------------

/** Only the app's own pages may call in. */
function fromApp(event) {
  const url = event.senderFrame?.url ?? '';
  return url.startsWith(`${ORIGIN}/`);
}

/** @param {string} channel @param {(event: Electron.IpcMainInvokeEvent, ...args: any[]) => any} fn */
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromApp(event)) throw new Error('Not allowed');
    return fn(event, ...args);
  });
}

/** The folder the last project dialog showed, for the next one. */
let lastProjectDir = '';
/** The folder the last download was saved in. */
let lastExportDir = '';
/** Project package folders created by `dialog:package-folder` this session:
 *  the only folders `fs:write-package-file` writes into. */
const grantedPackageDirs = new Set();

function registerIpc() {
  handle('dialog:open-project', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    /** @type {Electron.OpenDialogOptions} */
    const opts = {
      title: 'Open project',
      defaultPath: lastProjectDir || app.getPath('documents'),
      properties: ['openFile'],
      filters: [
        { name: 'Photobook project', extensions: ['photobook'] },
        { name: 'Photobook project (JSON)', extensions: ['json'] },
      ],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    const p = res.filePaths[0];
    grantedProjects.add(p);
    lastProjectDir = path.dirname(p);
    return webPath(p);
  });

  handle('dialog:save-project', async (event, suggestedName) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const name = String(suggestedName || 'project.photobook');
    /** @type {Electron.SaveDialogOptions} */
    const opts = {
      title: 'Save project',
      defaultPath: path.join(lastProjectDir || app.getPath('documents'), name),
      filters: [{ name: 'Photobook project', extensions: ['photobook'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    let p = res.filePath;
    if (ext(p) !== PROJECT_EXT && ext(p) !== '.json') p += PROJECT_EXT;
    grantedProjects.add(p);
    lastProjectDir = path.dirname(p);
    return webPath(p);
  });

  handle('dialog:open-folder', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    /** @type {Electron.OpenDialogOptions} */
    const opts = {
      title: 'Open image folder',
      defaultPath: app.getPath('pictures'),
      properties: ['openDirectory'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    return webPath(res.filePaths[0]);
  });

  // Sub-folders and photos of a folder (hidden entries skipped).
  handle('fs:list-dir', async (_event, dir) => {
    const p = nativePath(String(dir));
    if (!path.isAbsolute(p)) throw new Error('Not an absolute path');
    const entries = await fsp.readdir(p, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        const st = await fsp.stat(path.join(p, e.name)).catch(() => null);
        isDir = !!st?.isDirectory();
        isFile = !!st?.isFile();
      }
      if (isDir) out.push({ name: e.name, kind: 'directory' });
      else if (isFile && IMAGE_EXTS.has(ext(e.name))) out.push({ name: e.name, kind: 'file' });
    }
    return out;
  });

  // Size and modification time of photos or project files (null = missing).
  handle('fs:stat', async (_event, paths) => {
    if (!Array.isArray(paths)) return [];
    return Promise.all(paths.map(async (webP) => {
      const p = readablePath(webP);
      if (!p) return null;
      const st = await fsp.stat(p).catch(() => null);
      return st?.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    }));
  });

  // Folders exist? (A project's remembered image folder.)
  handle('fs:is-dir', async (_event, dir) => {
    const p = nativePath(String(dir));
    if (!path.isAbsolute(p)) return false;
    const st = await fsp.stat(p).catch(() => null);
    return !!st?.isDirectory();
  });

  // Write a project file: a temporary file next to it, then a rename, so an
  // interrupted write leaves the old file intact.
  handle('fs:write-project', async (_event, webP, text) => {
    const p = nativePath(String(webP));
    if (!path.isAbsolute(p) || !isProjectPath(p)) throw new Error('Only project files can be written');
    if (typeof text !== 'string') throw new Error('Project text expected');
    const tmp = `${p}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, text, 'utf8');
    try {
      await fsp.rename(tmp, p);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    return true;
  });

  // The project file as it was before this session first wrote it, copied
  // to "<file>.bak" next to it ("Revert to Last Opened"; rename it to
  // .photobook to open it). False when there is no file to copy yet.
  handle('fs:backup-project', async (_event, webP) => {
    const p = nativePath(String(webP));
    if (!path.isAbsolute(p) || !isProjectPath(p)) throw new Error('Only project files can be backed up');
    const tmp = `${p}.bak.${process.pid}.tmp`;
    try {
      await fsp.copyFile(p, tmp);
    } catch {
      return false;
    }
    try {
      await fsp.rename(tmp, `${p}.bak`);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    return true;
  });

  // The backup of a project file (see fs:backup-project), or null.
  handle('fs:read-project-backup', async (_event, webP) => {
    const p = nativePath(String(webP));
    if (!path.isAbsolute(p) || !isProjectPath(p)) return null;
    return fsp.readFile(`${p}.bak`, 'utf8').catch(() => null);
  });

  // Project package: a save dialog for the folder, which is created here (a
  // free name next to an existing folder or file of that name).
  handle('dialog:package-folder', async (event, suggestedName) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const name = String(suggestedName || 'Photobook').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
    /** @type {Electron.SaveDialogOptions} */
    const opts = {
      title: 'Export project package',
      buttonLabel: 'Export',
      defaultPath: path.join(lastExportDir || app.getPath('documents'), name),
      properties: ['createDirectory'],
    };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    const want = res.filePath;
    let p = want;
    for (let i = 2; await fsp.stat(p).then(() => true, () => false); i++) p = `${want} ${i}`;
    await fsp.mkdir(p, { recursive: true });
    grantedPackageDirs.add(p);
    lastExportDir = path.dirname(p);
    return webPath(p);
  });

  // One file of a project package: `<name>.photobook` or `photos/<name>.jpg`,
  // never over an existing file.
  handle('fs:write-package-file', async (_event, webDir, rel, bytes) => {
    const dir = nativePath(String(webDir));
    if (!grantedPackageDirs.has(dir)) throw new Error('Not a package folder');
    const r = String(rel);
    if (!/^(photos\/)?[^/\\]+$/.test(r)) throw new Error('Bad package path');
    const p = path.join(dir, nativePath(r));
    if (path.dirname(p) !== dir && path.dirname(p) !== path.join(dir, 'photos')) throw new Error('Bad package path');
    if (ext(p) !== '.jpg' && ext(p) !== PROJECT_EXT) throw new Error('Only photos and the project file');
    if (!(bytes instanceof Uint8Array)) throw new Error('Bytes expected');
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, bytes, { flag: 'wx' });
    return true;
  });

  // Show a photo or project file selected in Finder / Explorer (false: gone).
  handle('shell:show-item', async (_event, webP) => {
    const p = readablePath(webP);
    if (!p) throw new Error('Only photos and project files can be shown');
    const st = await fsp.stat(p).catch(() => null);
    if (!st?.isFile()) return false;
    shell.showItemInFolder(p);
    return true;
  });

  // Project files the OS asked us to open before the page was listening.
  handle('app:take-open-files', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) readyWindows.add(win.id);
    const files = pendingOpenFiles.splice(0);
    return files.map(webPath);
  });

  handle('window:set-document', (event, info) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || process.platform !== 'darwin') return;
    const p = info && typeof info.path === 'string' ? nativePath(info.path) : '';
    win.setRepresentedFilename(p && path.isAbsolute(p) ? p : '');
    win.setDocumentEdited(!!info?.edited);
  });
}

// ---------------------------------------------------------------------------
// Opening project files from the OS
// ---------------------------------------------------------------------------

/** Project files waiting for the page (launch by double-click). */
const pendingOpenFiles = [];
/** Windows whose page has asked for pending files, so it listens now. */
const readyWindows = new Set();

/** @type {BrowserWindow | null} */
let mainWindow = null;

/** Set while a restart waits for the main window to close: undoes the wait
 *  when the user keeps the window open (unsaved changes). */
/** @type {(() => void) | null} */
let cancelRestart = null;

/** Restart the app (after a quick update). Closing the window first lets the
 *  page ask about unsaved changes; if the user stays, nothing restarts. */
function restartApp() {
  const relaunch = () => { cancelRestart = null; app.relaunch(); app.quit(); };
  const win = mainWindow;
  if (!win || win.isDestroyed()) { relaunch(); return; }
  cancelRestart?.();
  win.once('closed', relaunch);
  cancelRestart = () => { win.removeListener('closed', relaunch); cancelRestart = null; };
  win.close();
}

function projectArg(argv) {
  return argv.slice(1).find(a => !a.startsWith('-') && [PROJECT_EXT, '.json'].includes(ext(a)) && fs.existsSync(a)) ?? null;
}

function openProjectFile(p) {
  const abs = path.resolve(p);
  grantedProjects.add(abs);
  if (mainWindow && !mainWindow.isDestroyed() && readyWindows.has(mainWindow.id)) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('open-file', webPath(abs));
  } else {
    pendingOpenFiles.push(abs);
    if (app.isReady() && (!mainWindow || mainWindow.isDestroyed())) createWindow();
  }
}

// macOS delivers double-clicked files through open-file, possibly before ready.
app.on('open-file', (event, p) => {
  event.preventDefault();
  openProjectFile(p);
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');

function readWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
    if (!(s.width > 0 && s.height > 0)) return null;
    // Only reuse a position that is still on a connected display.
    if (typeof s.x === 'number' && typeof s.y === 'number') {
      const area = screen.getDisplayMatching({ x: s.x, y: s.y, width: s.width, height: s.height }).workArea;
      const visible = s.x < area.x + area.width && s.x + s.width > area.x
        && s.y < area.y + area.height && s.y + s.height > area.y;
      if (!visible) { delete s.x; delete s.y; }
    }
    return s;
  } catch {
    return null;
  }
}

function writeWindowState(win) {
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(STATE_FILE(), JSON.stringify({ ...b, maximized: win.isMaximized(), fullScreen: win.isFullScreen() }));
  } catch {
    /* best effort */
  }
}

/** Secure defaults for every page of the app. */
const WEB_PREFERENCES = {
  preload: path.join(__dirname, 'preload.cjs'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  spellcheck: false,
};

function createWindow() {
  const state = readWindowState();
  const win = new BrowserWindow({
    title: 'Photobook',
    width: state?.width ?? 1440,
    height: state?.height ?? 900,
    x: state?.x,
    y: state?.y,
    // The editor needs a desktop-sized window (index.html loads the mobile
    // test runner below 1024 px).
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#1e1e1e',
    show: false,
    icon: process.platform === 'linux' ? path.join(__dirname, 'build', 'icon.png') : undefined,
    webPreferences: WEB_PREFERENCES,
  });
  mainWindow = win;
  if (state?.maximized) win.maximize();
  if (state?.fullScreen) win.setFullScreen(true);
  win.once('ready-to-show', () => win.show());

  let saveTimer;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => writeWindowState(win), 500); };
  win.on('resize', saveSoon);
  win.on('move', saveSoon);
  win.on('close', () => { clearTimeout(saveTimer); writeWindowState(win); });
  win.on('closed', () => {
    readyWindows.delete(win.id);
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.on('did-start-loading', () => readyWindows.delete(win.id));

  // The page warns before closing with changes not saved to a file
  // (beforeunload). Electron would silently keep the window open, so ask.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Close Without Saving', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'This book has changes that are not saved to a project file.',
      detail: 'Close the window anyway? The last state stays available as “Restore session” on the start screen.',
    });
    if (choice === 0) event.preventDefault(); // ignore beforeunload and close
    else cancelRestart?.();
  });

  void win.loadURL(`${ORIGIN}/index.html`);
  return win;
}

// ---------------------------------------------------------------------------
// Navigation, pop-ups, permissions, downloads
// ---------------------------------------------------------------------------

function isAppUrl(url) {
  return url.startsWith(`${ORIGIN}/`);
}

function openExternally(url) {
  if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
}

app.on('web-contents-created', (_event, contents) => {
  // Stay on the app: links to other sites open in the system browser.
  contents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openExternally(url);
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // window.open: app pages (the simulated checkout) open in a child window
  // with the same restrictions; everything else goes to the system browser.
  contents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { width: 900, height: 700, webPreferences: WEB_PREFERENCES },
      };
    }
    openExternally(url);
    return { action: 'deny' };
  });
});

/** Permissions the app uses: local fonts for text, persistent storage for the
 *  autosave, clipboard writes, full screen for the preview. */
const ALLOWED_PERMISSIONS = new Set(['local-fonts', 'persistent-storage', 'clipboard-sanitized-write', 'fullscreen']);

function configureSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    callback(isAppUrl(wc.getURL()) && ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => {
    return origin.startsWith(ORIGIN) && ALLOWED_PERMISSIONS.has(permission);
  });

  // Downloads (PDF export, CEWE project, layout export) go through a native
  // save dialog; Electron shows it because no save path is set here.
  ses.on('will-download', (_event, item) => {
    const name = item.getFilename();
    const e = ext(name).slice(1);
    /** @type {Record<string, string>} */
    const kinds = { pdf: 'PDF document', zip: 'ZIP archive', json: 'JSON file', photobook: 'Photobook project' };
    item.setSaveDialogOptions({
      title: 'Save',
      defaultPath: path.join(lastExportDir || app.getPath('documents'), name),
      filters: e ? [{ name: kinds[e] ?? e.toUpperCase(), extensions: [e] }] : [],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    item.once('done', (_e, state) => {
      if (state === 'completed') lastExportDir = path.dirname(item.getSavePath());
    });
  });
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

/** Ask the page to run one of its actions (see web/desktop.ts). */
function sendCommand(command) {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
  win?.webContents.send('menu-command', command);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [];
  if (isMac) template.push({ role: 'appMenu' });
  template.push({
    label: 'File',
    submenu: [
      { label: 'New Book', click: () => sendCommand('new') },
      { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => sendCommand('open') },
      { type: 'separator' },
      // The page handles Ctrl/Cmd+S itself; the accelerators are only shown.
      { label: 'Save', accelerator: 'CmdOrCtrl+S', registerAccelerator: false, click: () => sendCommand('save') },
      { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', registerAccelerator: false, click: () => sendCommand('save-as') },
      { label: 'Revert to Last Opened…', click: () => sendCommand('revert') },
      { type: 'separator' },
      { label: 'Open Image Folder…', click: () => sendCommand('open-folder') },
      { label: 'Export…', accelerator: 'CmdOrCtrl+E', click: () => sendCommand('export') },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' },
    ],
  });
  template.push({
    label: 'Edit',
    submenu: [
      // Undo/Redo act on the book, or on the text field being edited.
      { label: 'Undo', accelerator: 'CmdOrCtrl+Z', registerAccelerator: false, click: () => sendCommand('undo') },
      { label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', registerAccelerator: false, click: () => sendCommand('redo') },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  });
  template.push({
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });
  template.push({ role: 'windowMenu' });
  template.push({
    role: 'help',
    submenu: [
      { label: 'Photobook Documentation', click: () => sendCommand('docs') },
      { type: 'separator' },
      { label: 'Check for Updates…', click: () => { void checkForUpdates(true); } },
      // Only while a quick update is running: back to the app's own web app.
      ...(webBundle
        ? [{ label: `Go Back to Version ${app.getVersion()}…`, click: () => { void revertWebBundle(); } }]
        : []),
    ],
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName('Photobook');

  // Windows and Linux pass a double-clicked file on the command line, to the
  // first instance at launch or to the running one through second-instance.
  const first = projectArg(process.argv);
  if (first) pendingOpenFiles.push(path.resolve(first));
  app.on('second-instance', (_event, argv) => {
    const p = projectArg(argv);
    if (p) openProjectFile(p);
    else if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  for (const p of pendingOpenFiles) grantedProjects.add(p);

  app.whenReady().then(() => {
    // The editor is dark-only; match the menu bar and native dialogs to it.
    nativeTheme.themeSource = 'dark';
    webBundle = loadWebBundle()?.files ?? null;
    initUpdates({ getWindow: () => mainWindow, restart: restartApp });
    registerAppProtocol();
    registerIpc();
    configureSession();
    buildMenu();
    createWindow();
    scheduleUpdateCheck();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
