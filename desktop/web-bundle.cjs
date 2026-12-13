// @ts-check
// web-bundle.cjs — the web-app update bundle: format, signing, verification.
//
// A desktop release attaches, next to the installers, a signed bundle of the
// web app (web/: HTML, JS, WASM, fonts, docs, the face model). An installed
// app whose shell (main process, preload, Electron) can run that web app
// downloads only the bundle and serves it instead of the copy inside the app
// archive; see updates.cjs. The main process and the release script
// (tools/web-bundle.cjs) share this file, so it must not require electron.
//
// File layout (`.pbweb`):
//   MAGIC (8 bytes) | Ed25519 signature (64 bytes) | gzip(payload)
//   payload = header length (uint32 BE) | header JSON | file bytes, concatenated
//   header  = { format: 1, version, shellApi, files: [{ path, offset, size }] }
// The signature covers the gzip bytes, so the version and shell API in the
// header are signed too. The private key exists only as the release secret
// WEB_BUNDLE_KEY; the app checks against PUBLIC_KEY below.

const crypto = require('node:crypto');
const zlib = require('node:zlib');

/**
 * What this shell offers the web app. A bundle names the shell API it was
 * built for and runs only on shells with at least that number; older apps
 * install that release in full instead. Bump it when
 *   - the preload API or an IPC handler the web app calls changes (bump
 *     `version` in preload.cjs too, which web/desktop.ts can read), or
 *   - main.cjs, preload.cjs, updates.cjs or the Electron version change in a
 *     way every user should get (a fix in the shell itself).
 */
const SHELL_API = 1;

/** Ed25519 key that signs the bundles (the private half is WEB_BUNDLE_KEY). */
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXeonaGE3QNDmfN+AT24RbFp+EI3NoouPqD5ttC6ZuqE=
-----END PUBLIC KEY-----
`;

const MAGIC = Buffer.from('PBWEB01\n', 'latin1');
const SIG_LEN = 64;
const FORMAT = 1;
/** Upper bound for the unpacked web app (a guard against a malformed file). */
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Release asset name of a bundle; the shell API is in the name so the app
 *  can tell before downloading whether the bundle suits it. */
function bundleFileName(version, shellApi) {
  return `Photobook-${version}-web-shell${shellApi}.pbweb`;
}

/** The shell API a release asset name declares, or null for other assets.
 *  Only a hint: the signed header decides. */
function shellApiOfFileName(name) {
  const m = /-web-shell(\d+)\.pbweb$/.exec(String(name));
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Build a signed bundle.
 * @param {{ version: string, shellApi: number, files: { path: string, data: Buffer }[] }} content
 * @param {crypto.KeyLike} privateKey
 */
function packBundle({ version, shellApi, files }, privateKey) {
  let offset = 0;
  const entries = files.map((f) => {
    const e = { path: f.path, offset, size: f.data.length };
    offset += f.data.length;
    return e;
  });
  const header = Buffer.from(JSON.stringify({ format: FORMAT, version, shellApi, files: entries }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const body = zlib.gzipSync(Buffer.concat([len, header, ...files.map(f => f.data)]), { level: 9 });
  const signature = crypto.sign(null, body, privateKey);
  return Buffer.concat([MAGIC, signature, body]);
}

/** A relative path inside the web app: forward slashes, no `..`, not absolute. */
function isSafePath(p) {
  return typeof p === 'string' && p.length > 0 && p.length < 512
    && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0')
    && p.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/**
 * Check a bundle's signature and unpack it into memory.
 * Throws when the file is not a bundle, the signature does not match the key
 * or the content is malformed.
 * @param {Buffer} buf
 * @param {crypto.KeyLike} [publicKey]
 * @returns {{ version: string, shellApi: number, files: Map<string, Buffer<ArrayBuffer>> }}
 */
function openBundle(buf, publicKey = PUBLIC_KEY) {
  if (buf.length < MAGIC.length + SIG_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Not a Photobook web bundle');
  }
  const signature = buf.subarray(MAGIC.length, MAGIC.length + SIG_LEN);
  const body = buf.subarray(MAGIC.length + SIG_LEN);
  if (!crypto.verify(null, body, publicKey, signature)) throw new Error('The bundle signature is not valid');

  const raw = zlib.gunzipSync(body, { maxOutputLength: MAX_UNPACKED_BYTES });
  if (raw.length < 4) throw new Error('Bundle too short');
  const headerLen = raw.readUInt32BE(0);
  if (4 + headerLen > raw.length) throw new Error('Bundle header out of range');
  const header = JSON.parse(raw.subarray(4, 4 + headerLen).toString('utf8'));
  if (header?.format !== FORMAT) throw new Error(`Unknown bundle format ${header?.format}`);
  if (typeof header.version !== 'string' || !/^\d+\.\d+\.\d+/.test(header.version)) throw new Error('Bundle has no version');
  if (!Number.isInteger(header.shellApi)) throw new Error('Bundle has no shell API');
  if (!Array.isArray(header.files)) throw new Error('Bundle has no file list');

  const base = 4 + headerLen;
  /** @type {Map<string, Buffer<ArrayBuffer>>} */
  const files = new Map();
  for (const e of header.files) {
    if (!isSafePath(e?.path) || !Number.isInteger(e.offset) || !Number.isInteger(e.size)
      || e.offset < 0 || e.size < 0 || base + e.offset + e.size > raw.length) {
      throw new Error('Bundle file entry out of range');
    }
    files.set(e.path, raw.subarray(base + e.offset, base + e.offset + e.size));
  }
  if (!files.has('index.html')) throw new Error('Bundle has no index.html');
  return { version: header.version, shellApi: header.shellApi, files };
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

module.exports = {
  SHELL_API,
  PUBLIC_KEY,
  bundleFileName,
  shellApiOfFileName,
  packBundle,
  openBundle,
  isNewer,
};
