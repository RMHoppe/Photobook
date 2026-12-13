#!/usr/bin/env node
// Guards the "single sources" listed in CLAUDE.md: each rule names a pattern
// that may only appear in the files that own the concept. A hit elsewhere
// means a concept is being re-implemented; use the owner instead, or, if the
// new site is a genuine exception, add it to that rule's `allow` list with a
// reason. Comment lines are ignored. Run by `npm run check`.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');

const rules = [
  {
    name: 'WASM JSON results are parsed only in wasm-bridge.ts',
    dir: 'web', ext: '.ts', pattern: /JSON\.parse\(/,
    allow: [
      'web/wasm-bridge.ts',
      // Non-WASM data: storage, drag data, project files, test list.
      'web/persist.ts', 'web/layout-library.ts', 'web/image-drop.ts',
      'web/project-io.ts', 'web/pod/mock-provider.ts', 'web/mobile.ts',
    ],
    hint: 'add a typed wrapper to wasm-bridge.ts and its shape to types.ts',
  },
  {
    name: 'Downloads go through downloadBlob',
    dir: 'web', ext: '.ts', pattern: /\.download\s*=/,
    allow: ['web/utils.ts'],
    hint: 'use downloadBlob(blob, name) from utils.ts',
  },
  {
    name: 'Cancellation uses CancelledError',
    dir: 'web', ext: '.ts', pattern: /['"`]Export cancelled['"`]/,
    allow: ['web/utils.ts'],
    hint: 'throw new CancelledError() and test with isCancelled(err)',
  },
  {
    name: 'Folders are picked with pickFolder',
    dir: 'web', ext: '.ts', pattern: /showDirectoryPicker\s*\(|webkitdirectory/,
    allow: ['web/utils.ts', 'web/desktop.ts'],
    hint: 'use pickFolder() from utils.ts',
  },
  {
    name: 'Image file names are tested with isImageName',
    dir: 'web', ext: '.ts', pattern: /IMAGE_EXTS\.|type\.startsWith\(['"]image\//,
    allow: ['web/constants.ts'],
    hint: 'use isImageName(name) from constants.ts',
  },
  {
    name: 'Workers are started through worker-client.ts',
    dir: 'web', ext: '.ts', pattern: /new Worker\(/,
    allow: [
      'web/worker-client.ts',
      // Export pipeline: seq-scheduled pool and terminate-on-cancel, not RPC.
      'web/export.ts', 'web/export-worker.ts',
    ],
    hint: 'use workerClient(url, label) from worker-client.ts',
  },
  {
    name: 'WorkerCtx is declared once',
    dir: 'web', ext: '.ts', pattern: /(interface|type)\s+WorkerCtx\b/,
    allow: ['web/worker-client.ts'],
    hint: "import type { WorkerCtx } from './worker-client.js'",
  },
  {
    name: 'The endpaper layout window comes from Rust',
    dir: 'web', ext: '.ts', pattern: /endpaper_side/,
    allow: [
      'web/types.ts',
      // Grey "Not printed" overlay and footer thumbnails, not geometry.
      'web/canvas.ts', 'web/footer.ts',
    ],
    hint: 'use layout_x_mm/layout_w_mm or CanvasRenderer.layoutWindow(info)',
  },
  {
    name: 'Confirm dialogs are built by confirmDialog',
    dir: 'web', ext: '.ts', pattern: /className\s*=\s*['"`]confirm-dialog['"`]/,
    allow: ['web/utils.ts'],
    hint: 'use confirmDialog(message, buttons) from utils.ts',
  },
  {
    name: 'Rectangles are layout::Rect',
    dir: 'crates/photobook-core/src', ext: '.rs', pattern: /struct\s+\w*(Rect|Box)\s*[{<]/,
    allow: [
      'crates/photobook-core/src/layout.rs',
      // CropRect: integer pixel crop (u32 left/top/width/height), not an f32 rect.
      'crates/photobook-core/src/pdf.rs',
    ],
    hint: 'use layout::Rect (a type alias if the unit differs) and add methods there',
  },
  {
    name: 'Rect helpers live on Rect',
    dir: 'crates/photobook-core/src', ext: '.rs', pattern: /fn\s+(intersect|union|contains)_rects?\b|fn\s+rect_(intersect|union|right|bottom)\b/,
    allow: [],
    hint: 'add a method to layout::Rect',
  },
  {
    name: 'Hex colours are parsed by utils::parse_hex_color',
    dir: 'crates/photobook-core/src', ext: '.rs', pattern: /fn\s+(parse_hex\w*|parse_rgb\w*|hex_to_\w+)\s*\(/,
    allow: ['crates/photobook-core/src/utils.rs'],
    hint: 'call utils::parse_hex_color and choose the fallback at the call site',
  },
];

const skipDirs = new Set(['pkg', 'test-pkg', 'node_modules', 'fonts', 'models', 'docs']);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!skipDirs.has(name)) yield* walk(p);
    } else {
      yield p;
    }
  }
}

const isComment = (line) => /^\s*(\/\/|\/?\*)/.test(line);

let failures = 0;
const fileCache = new Map();
for (const rule of rules) {
  for (const abs of walk(join(root, rule.dir))) {
    if (!abs.endsWith(rule.ext) || abs.endsWith('.d.ts')) continue;
    const rel = relative(root, abs).split(sep).join('/');
    if (rule.allow.includes(rel)) continue;
    if (!fileCache.has(abs)) fileCache.set(abs, readFileSync(abs, 'utf8').split('\n'));
    fileCache.get(abs).forEach((line, i) => {
      if (isComment(line) || !rule.pattern.test(line)) return;
      if (failures === 0) console.error('Single-source check failed (see CLAUDE.md, "Single sources"):');
      failures++;
      console.error(`  ${rel}:${i + 1}  ${rule.name}. Instead, ${rule.hint}.`);
    });
  }
}
process.exit(failures ? 1 : 0);
