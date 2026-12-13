// @ts-check
// tools/web-bundle.cjs — make the signed web-app bundle of a desktop release.
//
//   node tools/web-bundle.cjs keygen <private-key.pem>
//       New Ed25519 signing key. Writes the private key (keep it out of the
//       repository; store it as the GitHub secret WEB_BUNDLE_KEY) and prints
//       the public key for PUBLIC_KEY in web-bundle.cjs.
//
//   node tools/web-bundle.cjs pack <web dir> <version> <out dir>
//       Bundle the web app for release <version>, signed with the PEM key in
//       the environment variable WEB_BUNDLE_KEY, and check the result against
//       the public key the app carries (so a wrong secret fails the release).
//
// See web-bundle.cjs for the format and updates.cjs for how the app uses it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SHELL_API, bundleFileName, packBundle, openBundle } = require('../web-bundle.cjs');

/** Files of web/ the app loads at run time. Keep in step with the `files`
 *  filter for web/ in electron-builder.yml. `*` stays within a folder, `**`
 *  matches any depth. */
const WEB_FILES = [
  'index.html',
  'style.css',
  '*.js',
  '*.svg',
  'pod/*.js',
  'pod/*.html',
  'pkg/*.js',
  'pkg/*.wasm',
  'lib/**',
  'fonts/**',
  'models/**',
  'docs/**',
];

function globToRegExp(glob) {
  const re = glob
    .split('**')
    .map(part => part.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${re}$`);
}

const PATTERNS = WEB_FILES.map(globToRegExp);

/** Relative paths (forward slashes) of every file under dir, sorted. */
function walk(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

function keygen(outFile) {
  if (!outFile) throw new Error('Usage: keygen <private-key.pem>');
  if (fs.existsSync(outFile)) throw new Error(`${outFile} exists already; not overwriting a key`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(outFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(`Private key written to ${outFile}`);
  console.log('Public key (PUBLIC_KEY in web-bundle.cjs):');
  console.log(publicKey.export({ type: 'spki', format: 'pem' }));
}

function pack(webDir, version, outDir) {
  if (!webDir || !version || !outDir) throw new Error('Usage: pack <web dir> <version> <out dir>');
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`Not a version: ${version}`);
  const pem = process.env.WEB_BUNDLE_KEY;
  if (!pem) throw new Error('WEB_BUNDLE_KEY is not set');
  const privateKey = crypto.createPrivateKey(pem);

  const paths = walk(webDir).filter(rel => PATTERNS.some(re => re.test(rel)));
  if (!paths.includes('index.html')) throw new Error(`${webDir} has no index.html`);
  const files = paths.map(rel => ({ path: rel, data: fs.readFileSync(path.join(webDir, rel)) }));
  const bundle = packBundle({ version, shellApi: SHELL_API, files }, privateKey);

  // The app must accept it: verify with the key it carries.
  const check = openBundle(bundle);
  if (check.version !== version || check.files.size !== files.length) throw new Error('Bundle does not read back');

  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, bundleFileName(version, SHELL_API));
  fs.writeFileSync(out, bundle);
  const total = files.reduce((n, f) => n + f.data.length, 0);
  console.log(`${out}: ${files.length} files, ${(total / 1048576).toFixed(1)} MB → ${(bundle.length / 1048576).toFixed(1)} MB, shell API ${SHELL_API}`);
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'keygen') keygen(args[0]);
  else if (cmd === 'pack') pack(args[0], args[1], args[2]);
  else throw new Error('Usage: node tools/web-bundle.cjs keygen <file> | pack <web dir> <version> <out dir>');
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
