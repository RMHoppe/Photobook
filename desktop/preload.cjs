// @ts-check
// preload.cjs — the small API the web app sees as window.photobookDesktop.
//
// Runs in the sandboxed renderer with context isolation, so the page gets
// only these functions, never ipcRenderer or Node. Each call maps to one IPC
// handler in main.cjs, which checks paths and file types again. The shape is
// mirrored by the DesktopApi interface in web/desktop.ts.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('photobookDesktop', {
  version: 3,
  platform: process.platform,

  /** Absolute path of a File dropped from the OS ('' when it has none). */
  pathForFile: (file) => {
    try {
      const p = webUtils.getPathForFile(file);
      return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
    } catch {
      return '';
    }
  },

  openProjectDialog: () => ipcRenderer.invoke('dialog:open-project'),
  saveProjectDialog: (suggestedName) => ipcRenderer.invoke('dialog:save-project', String(suggestedName ?? '')),
  openFolderDialog: () => ipcRenderer.invoke('dialog:open-folder'),

  listDir: (path) => ipcRenderer.invoke('fs:list-dir', String(path)),
  stat: (paths) => ipcRenderer.invoke('fs:stat', Array.from(paths, String)),
  isDirectory: (path) => ipcRenderer.invoke('fs:is-dir', String(path)),
  writeProject: (path, text) => ipcRenderer.invoke('fs:write-project', String(path), String(text)),
  backupProject: (path) => ipcRenderer.invoke('fs:backup-project', String(path)),
  readProjectBackup: (path) => ipcRenderer.invoke('fs:read-project-backup', String(path)),
  packageFolderDialog: (suggestedName) => ipcRenderer.invoke('dialog:package-folder', String(suggestedName ?? '')),
  writePackageFile: (dir, rel, bytes) =>
    ipcRenderer.invoke('fs:write-package-file', String(dir), String(rel), new Uint8Array(bytes)),

  showItemInFolder: (path) => ipcRenderer.invoke('shell:show-item', String(path)),

  setDocument: (info) => ipcRenderer.invoke('window:set-document', {
    path: String(info?.path ?? ''),
    edited: !!info?.edited,
  }),

  /** Menu commands (open, save, save-as, …). Returns an unsubscribe function. */
  onMenuCommand: (cb) => {
    const listener = (_event, command) => cb(String(command));
    ipcRenderer.on('menu-command', listener);
    return () => ipcRenderer.removeListener('menu-command', listener);
  },

  /** Project files opened from the OS. Files that arrived before the page
   *  listened are delivered straight away. */
  onOpenFile: (cb) => {
    ipcRenderer.on('open-file', (_event, path) => cb(String(path)));
    void ipcRenderer.invoke('app:take-open-files').then((paths) => {
      for (const p of paths) cb(String(p));
    });
  },
});
