// Preload script — exposes only specific main-process functions to the
// dashboard renderer, via contextBridge. The renderer never gets raw
// Node.js access (contextIsolation: true in main.js).

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('docufast', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  getStats: () => ipcRenderer.invoke('get-stats'),
  verifyKey: (key) => ipcRenderer.invoke('verify-key', key),
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  getAssetUrl: (name) => ipcRenderer.invoke('get-asset-url', name),
  retryJob: (code, reprint) => ipcRenderer.invoke('retry-job', code, !!reprint),
  paperReady: (code) => ipcRenderer.invoke('paper-ready', code),
  turned: (code) => ipcRenderer.invoke('turned', code),
  jobFinished: (code) => ipcRenderer.invoke('job-finished', code),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  getPrinterInfo: (name) => ipcRenderer.invoke('get-printer-info', name),
  previewSettings: (draft) => ipcRenderer.invoke('preview-settings', draft),
  detectSumatra: () => ipcRenderer.invoke('detect-sumatra'),
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),
  getLogTail: (n) => ipcRenderer.invoke('get-log-tail', n),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  reconnect: (target) => ipcRenderer.invoke('reconnect', target),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  setPaused: (p) => ipcRenderer.invoke('set-paused', p),
  testPrint: (which) => ipcRenderer.invoke('test-print', which),
  systemChecks: () => ipcRenderer.invoke('system-checks'),
  installPdfEngine: () => ipcRenderer.invoke('install-pdf-engine'),
  scanFind: () => ipcRenderer.invoke('scan-find'),
  shopResume: () => ipcRenderer.invoke('shop-resume'),
  scanPage: (opts) => ipcRenderer.invoke('scan-page', { color: !!(opts && opts.color !== false), dpi: Number(opts && opts.dpi) || 300, source: opts && opts.source === 'feeder' ? 'feeder' : 'glass' }),

  // Account (email sign-in, registration, subscription)
  requestCode: (email) => ipcRenderer.invoke('acct-request-code', email),
  verifyCode: (email, code) => ipcRenderer.invoke('acct-verify', email, code),
  getPlans: () => ipcRenderer.invoke('acct-plans'),
  me: () => ipcRenderer.invoke('acct-me'),
  accountInfo: () => ipcRenderer.invoke('acct-info'),
  subscribe: (form) => ipcRenderer.invoke('acct-subscribe', form),
  finishSignIn: () => ipcRenderer.invoke('acct-finish'),
  openSubscribe: () => ipcRenderer.invoke('acct-open-subscribe'),
  markStep: (n) => ipcRenderer.invoke('mark-step', n),
  signOut: () => ipcRenderer.invoke('acct-logout'),

  // Listen for live stats pushed from the main process
  onStatsUpdate: (cb) => ipcRenderer.on('stats-update', (_, data) => cb(data)),
  onNavigate: (cb) => ipcRenderer.on('navigate', (_, tab) => cb(tab)),
});
