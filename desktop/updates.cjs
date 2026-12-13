// @ts-check
// updates.cjs — tells the user when a newer desktop release is on GitHub.
//
// The builds are unsigned, so the app cannot replace itself (macOS only
// installs updates into signed apps). Instead it asks the GitHub API for the
// newest published release tagged desktop-v<version> and, when that is newer
// than the running app, offers to open its download page. The check runs a
// few seconds after startup and from Help → Check for Updates. A version the
// user chose to skip is not offered again at startup.

const { app, dialog, net, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const RELEASES_API = 'https://api.github.com/repos/RMHoppe/Photobook/releases?per_page=20';
const TAG_PREFIX = 'desktop-v';
const STARTUP_DELAY_MS = 5000;

const STATE_FILE = () => path.join(app.getPath('userData'), 'update-state.json');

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

/** Version numbers as [major, minor, patch]; anything after a '-' is ignored. */
function parseVersion(v) {
  const parts = String(v).split('-')[0].split('.').map(n => parseInt(n, 10));
  return [0, 1, 2].map(i => (Number.isFinite(parts[i]) ? parts[i] : 0));
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** The newest published desktop release, or null. Drafts and pre-releases
 *  are skipped, and so are releases of anything other than the desktop app. */
async function latestRelease() {
  const res = await net.fetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Photobook-desktop' },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const releases = await res.json();
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    if (r.draft || r.prerelease || typeof r.tag_name !== 'string' || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (!best || isNewer(version, best.version)) best = { version, url: String(r.html_url) };
  }
  return best;
}

/**
 * Check for a newer release. `manual` (from the Help menu) also reports
 * "up to date" and failures, and offers versions the user skipped before.
 * @param {() => Electron.BrowserWindow | null} getWindow
 * @param {boolean} manual
 */
async function checkForUpdates(getWindow, manual) {
  let release;
  try {
    release = await latestRelease();
  } catch (e) {
    if (manual) {
      void dialog.showMessageBox(/** @type {any} */ (getWindow()), {
        type: 'warning',
        message: 'Could not check for updates.',
        detail: `${e instanceof Error ? e.message : String(e)}. Check your internet connection and try again.`,
      });
    }
    return;
  }

  const current = app.getVersion();
  if (!release || !isNewer(release.version, current)) {
    if (manual) {
      void dialog.showMessageBox(/** @type {any} */ (getWindow()), {
        type: 'info',
        message: 'Photobook is up to date.',
        detail: `You have version ${current}, the newest release.`,
      });
    }
    return;
  }

  const state = readState();
  if (!manual && state.skipped === release.version) return;

  const { response } = await dialog.showMessageBox(/** @type {any} */ (getWindow()), {
    type: 'info',
    buttons: ['Download', 'Later', 'Skip This Version'],
    defaultId: 0,
    cancelId: 1,
    message: `Photobook ${release.version} is available.`,
    detail: `You have version ${current}. Download the new version from its release page and install it over this one. Your projects and settings stay as they are.`,
  });
  if (response === 0) void shell.openExternal(release.url);
  if (response === 2) writeState({ ...state, skipped: release.version });
}

/** Check once, a few seconds after startup, without bothering the user
 *  unless there is something new. Development runs (npm run start) skip it. */
function scheduleUpdateCheck(getWindow) {
  if (!app.isPackaged) return;
  setTimeout(() => { void checkForUpdates(getWindow, false); }, STARTUP_DELAY_MS);
}

module.exports = { checkForUpdates, scheduleUpdateCheck, isNewer };
