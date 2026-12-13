// @ts-check
// updates.cjs — keeps the desktop app current with the newest GitHub release.
//
// The builds are unsigned, so the app cannot replace itself (macOS only
// installs updates into signed apps). Most releases change only the web app,
// though, and that can be swapped without touching the app itself:
//
//   - Quick update. A release attaches a signed bundle of its web app
//     (web-bundle.cjs). When the running shell can run it (its SHELL_API is at
//     least the bundle's), the app downloads the bundle (a few MB), checks the
//     signature and keeps it in userData/web-update/. On the next start
//     main.cjs serves the web app from it instead of from the app archive.
//     Help → "Go Back to Version …" removes it again.
//   - Full update. When the release needs a newer shell, or has no bundle, the
//     app offers to open the release page to download the installer, as before.
//
// The check asks the GitHub API for the newest published release tagged
// desktop-v<version> and compares it with the running version (the bundle's,
// when one is running). It runs a few seconds after startup and from
// Help → Check for Updates. A version the user chose to skip is not offered
// again at startup. Development runs (npm run start) never use bundles.

const { app, dialog, net, shell } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { SHELL_API, openBundle, shellApiOfFileName, isNewer } = require('./web-bundle.cjs');

const RELEASES_API = 'https://api.github.com/repos/RMHoppe/Photobook/releases?per_page=20';
const TAG_PREFIX = 'desktop-v';
const STARTUP_DELAY_MS = 5000;
/** Bundles larger than this are not downloaded (the web app is ~5 MB). */
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const USER_AGENT = 'Photobook-desktop';

const STATE_FILE = () => path.join(app.getPath('userData'), 'update-state.json');
const BUNDLE_DIR = () => path.join(app.getPath('userData'), 'web-update');
const BUNDLE_FILE = () => path.join(BUNDLE_DIR(), 'web.pbweb');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    fs.writeFileSync(STATE_FILE(), JSON.stringify(state));
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// The installed web bundle
// ---------------------------------------------------------------------------

/** @type {{ version: string, shellApi: number, files: Map<string, Buffer<ArrayBuffer>> } | null} */
let running = null;

/** Whether this shell should run a bundle of the given version and shell API. */
function usable(version, shellApi) {
  return shellApi <= SHELL_API && isNewer(version, app.getVersion());
}

/**
 * Load the installed bundle, if there is one this app should run, and return
 * it. Called once at startup, before the first page loads. The signature is
 * checked again on every start. A bundle that is broken, or no newer than the
 * app itself (a full update was installed since), is deleted.
 */
function loadWebBundle() {
  running = null;
  if (!app.isPackaged) return null;
  let buf;
  try {
    buf = fs.readFileSync(BUNDLE_FILE());
  } catch {
    return null; // none installed
  }
  try {
    const bundle = openBundle(buf);
    if (usable(bundle.version, bundle.shellApi)) {
      running = bundle;
      console.log(`[update] running web app ${bundle.version} from the installed bundle`);
      return running;
    }
    console.log(`[update] removing bundle ${bundle.version}: not newer than the app or needs a newer shell`);
  } catch (e) {
    console.warn(`[update] removing a bundle that does not load: ${e instanceof Error ? e.message : e}`);
  }
  fs.rmSync(BUNDLE_FILE(), { force: true });
  return null;
}

/** The web app's version: the running bundle's, else the app's own. */
function currentVersion() {
  return running?.version ?? app.getVersion();
}

/** Download, check and install a bundle; resolves to its version. */
async function installBundle(asset, expectedVersion) {
  const res = await net.fetch(asset.url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/octet-stream' } });
  if (!res.ok) throw new Error(`The download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BUNDLE_BYTES) throw new Error('The download is too large');
  const bundle = openBundle(buf); // throws unless signed with our key
  if (bundle.version !== expectedVersion) throw new Error(`The download is version ${bundle.version}, not ${expectedVersion}`);
  if (!usable(bundle.version, bundle.shellApi)) throw new Error('This update needs a newer version of the app');
  // Write next to the old one, then rename: a start never sees half a file.
  await fsp.mkdir(BUNDLE_DIR(), { recursive: true });
  const tmp = `${BUNDLE_FILE()}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, buf);
  await fsp.rename(tmp, BUNDLE_FILE());
  return bundle.version;
}

// ---------------------------------------------------------------------------
// Release lookup
// ---------------------------------------------------------------------------

/**
 * @typedef {{ url: string, size: number, shellApi: number }} BundleAsset
 * @typedef {{ version: string, url: string, bundle: BundleAsset | null }} Release
 */

/** The newest published desktop release, or null. Drafts and pre-releases
 *  are skipped, and so are releases of anything other than the desktop app.
 *  @returns {Promise<Release | null>} */
async function latestRelease() {
  const res = await net.fetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const releases = await res.json();
  /** @type {Release | null} */
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    if (r.draft || r.prerelease || typeof r.tag_name !== 'string' || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (best && !isNewer(version, best.version)) continue;
    /** @type {BundleAsset | null} */
    let bundle = null;
    for (const a of Array.isArray(r.assets) ? r.assets : []) {
      const api = shellApiOfFileName(a?.name);
      if (api !== null && typeof a.browser_download_url === 'string') {
        bundle = { url: a.browser_download_url, size: Number(a.size) || 0, shellApi: api };
      }
    }
    best = { version, url: String(r.html_url), bundle };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Check and dialogs
// ---------------------------------------------------------------------------

/** @type {() => Electron.BrowserWindow | null} */
let getWindow = () => null;
/** Restarts the app (closing the window asks about unsaved changes). */
let restart = () => { app.relaunch(); app.quit(); };

/** @param {{ getWindow: () => Electron.BrowserWindow | null, restart: () => void }} opts */
function initUpdates(opts) {
  getWindow = opts.getWindow;
  restart = opts.restart;
}

/** A message box over the main window (or app-modal without one). */
function ask(/** @type {Electron.MessageBoxOptions} */ opts) {
  const win = getWindow();
  return win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts);
}

function megabytes(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Check for a newer release. `manual` (from the Help menu) also reports
 * "up to date" and failures, and offers versions the user skipped before.
 * @param {boolean} manual
 */
async function checkForUpdates(manual) {
  let release;
  try {
    release = await latestRelease();
  } catch (e) {
    if (manual) {
      void ask({
        type: 'warning',
        message: 'Could not check for updates.',
        detail: `${e instanceof Error ? e.message : String(e)}. Check your internet connection and try again.`,
      });
    }
    return;
  }

  const current = currentVersion();
  if (!release || !isNewer(release.version, current)) {
    if (manual) {
      void ask({
        type: 'info',
        message: 'Photobook is up to date.',
        detail: `You have version ${current}, the newest release.`,
      });
    }
    return;
  }

  const state = readState();
  if (!manual && state.skipped === release.version) return;

  const quick = app.isPackaged && release.bundle !== null
    && release.bundle.shellApi <= SHELL_API && release.bundle.size <= MAX_BUNDLE_BYTES;

  if (!quick) {
    const { response } = await ask({
      type: 'info',
      buttons: ['Download', 'Later', 'Skip This Version'],
      defaultId: 0,
      cancelId: 1,
      message: `Photobook ${release.version} is available.`,
      detail: `You have version ${current}. Download the new version from its release page and install it over this one. Your projects and settings stay as they are.`,
    });
    if (response === 0) void shell.openExternal(release.url);
    if (response === 2) writeState({ ...state, skipped: release.version });
    return;
  }

  const { response } = await ask({
    type: 'info',
    buttons: ['Update', 'Later', 'Skip This Version'],
    defaultId: 0,
    cancelId: 1,
    message: `Photobook ${release.version} is available.`,
    detail: `You have version ${current}. The update downloads ${megabytes(release.bundle.size)} and takes effect when Photobook restarts. Your projects and settings stay as they are.`,
  });
  if (response === 2) writeState({ ...state, skipped: release.version });
  if (response !== 0) return;

  const win = getWindow();
  win?.setProgressBar(2); // indeterminate
  let installed;
  try {
    installed = await installBundle(release.bundle, release.version);
  } catch (e) {
    win?.setProgressBar(-1);
    const { response: r } = await ask({
      type: 'warning',
      buttons: ['Open Download Page', 'Close'],
      defaultId: 0,
      cancelId: 1,
      message: 'The update could not be installed.',
      detail: `${e instanceof Error ? e.message : String(e)}. You can download the full installer from the release page instead.`,
    });
    if (r === 0) void shell.openExternal(release.url);
    return;
  }
  win?.setProgressBar(-1);

  const { response: r } = await ask({
    type: 'info',
    buttons: ['Restart Now', 'Later'],
    defaultId: 0,
    cancelId: 1,
    message: `Photobook ${installed} is ready.`,
    detail: 'Restart Photobook to use it, or keep working: the new version starts the next time you open Photobook.',
  });
  if (r === 0) restart();
}

/** Check once, a few seconds after startup, without bothering the user
 *  unless there is something new. Development runs (npm run start) skip it. */
function scheduleUpdateCheck() {
  if (!app.isPackaged) return;
  setTimeout(() => { void checkForUpdates(false); }, STARTUP_DELAY_MS);
}

/** Help menu: leave the running bundle for the app's own web app. The
 *  bundle's version is then skipped by the startup check. */
async function revertWebBundle() {
  if (!running) return;
  const { response } = await ask({
    type: 'question',
    buttons: ['Go Back and Restart', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `Go back from Photobook ${running.version} to ${app.getVersion()}?`,
    detail: 'Photobook removes the quick update and restarts with the version that was installed with the app. Your projects and settings stay as they are. Help → Check for Updates offers the newer version again.',
  });
  if (response !== 0) return;
  await fsp.rm(BUNDLE_FILE(), { force: true });
  writeState({ ...readState(), skipped: running.version });
  restart();
}

module.exports = {
  initUpdates,
  loadWebBundle,
  currentVersion,
  checkForUpdates,
  scheduleUpdateCheck,
  revertWebBundle,
};
