#!/usr/bin/env node
// vendor-libs.mjs — copy the browser libraries the web app loads at run time
// from node_modules into web/lib/ (git-ignored). Run by build.sh and the CI
// workflows after `npm ci`; the one place that knows these paths.
//
//   marked      Markdown for the in-app docs (an ES module, imported via the
//               import map in index.html).
//   libheif     HEIC/HEIF decoder (web/heic.ts), the Emscripten build from
//               libheif-js. Its loader is a classic script that defines a
//               global `libheif`; workers are modules and can't use
//               importScripts, so it is wrapped into an ES module here. The
//               leading `var process, __dirname, __filename` hides Node's
//               globals so the loader never takes its Node.js path (the same
//               trick as the package's own libheif-bundle.mjs). The .wasm is
//               copied as a file and handed to the loader as `wasmBinary`.
//               LGPL-3.0: the licence travels with it.

import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (...p) => join(root, 'node_modules', ...p);
const lib = join(root, 'web', 'lib');
mkdirSync(lib, { recursive: true });

copyFileSync(mod('marked', 'lib', 'marked.esm.js'), join(lib, 'marked.esm.js'));

const heif = mod('libheif-js', 'libheif-wasm');
const loader = readFileSync(join(heif, 'libheif.js'), 'utf8');
writeFileSync(join(lib, 'libheif.js'),
  '// libheif (LGPL-3.0, see libheif-LICENSE.txt), from the libheif-js package;\n'
  + '// wrapped into an ES module by tools/vendor-libs.mjs.\n'
  + 'var process, __dirname, __filename;\n'
  + loader
  + '\nexport default libheif;\n');
copyFileSync(join(heif, 'libheif.wasm'), join(lib, 'libheif.wasm'));
copyFileSync(join(heif, 'LICENSE'), join(lib, 'libheif-LICENSE.txt'));

console.log('vendor libs copied to web/lib/');
