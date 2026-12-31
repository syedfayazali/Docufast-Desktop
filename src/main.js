// DocuFast India — Desktop Print Agent
// Main process: manages the system tray, spawns the background print loop,
// and serves the dashboard window. Runs silently on Windows startup.

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, Notification, powerMonitor, powerSaveBlocker, session, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const os = require('os');
const url = require('url');
const { checkPrinter, stuckAfterSend } = require('./printerHealth');

// The packaged app's package.json "name" is "docufast-agent" (the raw npm
// name), which is what Electron would otherwise use to build the settings
// folder path (%APPDATA%\docufast-agent\), NOT the friendly "DocuFast Agent"
// name shown everywhere else. Pinning it explicitly — before Store reads
// app.getPath('userData') below — makes the config path predictable, which
// matters for support and for any provisioning script that pre-fills it.
app.setName('DocuFast Agent');

// Cloud URL is baked in at build time — shops never need to enter this.
// To update it, change this constant and rebuild the .exe.
const pcReady = require('./pcReady');
const CLOUD_URL = 'https://print.docufastindia.com'; // Oracle (Hyderabad) via Cloudflare; was docufast-nu.vercel.app

// Live wake-up connection (Supabase Realtime). The anon key is public by
// design: it can only read/send the empty shop wake-up pings allowed by the
// database policies; all real data still goes through the authenticated API.
const SUPABASE_URL = 'https://chqennbbwkyhmemfubtj.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNocWVubmJid2t5aG1lbWZ1YnRqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMxNjY3NDAsImV4cCI6MjEwODc0Mjc0MH0.SDpg_abhMEO4lNmeOUguSFteEt3kecDu-7SxdfwbKSU';
const PUSH_FALLBACK_POLL_MS = 20000; // safety poll while the live connection is healthy (a missed wake-up costs at most ~20s)

const Store = require('electron-store');
const store = new Store({
  schema: {
    agentKey:    { type: 'string', default: '' },
    sumatraPath: { type: 'string', default: 'C:\\Users\\ADMIN\\AppData\\Local\\SumatraPDF\\SumatraPDF.exe' },
    printerName: { type: 'string', default: '' },
    // PC Pro: a printer for each kind of order. Empty = use the main printer above.
    printerBw:    { type: 'string', default: '' },   // black & white prints
    printerColor: { type: 'string', default: '' },   // colour prints
    printerPhoto: { type: 'string', default: '' },   // passport photo sheets and photo collages
    autoLaunch:  { type: 'boolean', default: true },
    pollMs:      { type: 'number', default: 10000 },
    setupDone:   { type: 'boolean', default: false },
    // Paper size forced on every print job (see buildPrintSettings). A4 is
    // the standard in India. Not shown in the UI on purpose — shops should
    // never need to touch it; set to '' in config.json to disable forcing.
    paperSize:   { type: 'string', default: 'auto' },   // auto | A3 | A4 | A5 | letter | legal
    // Safe mode: send only the copy count + fit-to-page, nothing the driver could misread.
    safePrint:   { type: 'boolean', default: false },
    // Photos/scans are printed through Windows' own print path (Chromium),
    // which sizes the page correctly on every driver; SumatraPDF is kept for PDFs.
    imageEngine: { type: 'string', default: 'windows' }, // windows | sumatra
    scaling:     { type: 'string', default: 'fit' },    // fit | shrink | noscale
    orientation: { type: 'string', default: 'auto' },   // auto | portrait | landscape
    colorPolicy: { type: 'string', default: 'follow' }, // follow (what customer chose) | bw | color
    duplexPolicy:{ type: 'string', default: 'follow' }, // follow | never
    duplexEdge:  { type: 'string', default: 'long' },   // long | short
    trayBin:     { type: 'number', default: 0 },        // 0 = printer default tray
    printTimeoutSec: { type: 'number', default: 90 },
    livePush:    { type: 'boolean', default: true },    // instant wake-up when a customer pays
    paused:      { type: 'boolean', default: false },   // stop picking up new jobs (paper out, etc.)
    notifications: { type: 'boolean', default: true },
    printedCodes: { type: 'array', default: [] },       // last jobs printed here (guards against re-printing)
    // Cached once and reused for the lifetime of this install — see
    // getMachineId() below. Not something a person ever sets manually.
    machineId:   { type: 'string', default: '' },
    session:     { type: 'string', default: '' },       // signed-in session token (bound to this computer)
    accountEmail:{ type: 'string', default: '' },
    testPrinted: { type: 'boolean', default: false },
    posterOpened:{ type: 'boolean', default: false },
    trayNoticeShown: { type: 'boolean', default: false },
    lastAutoInstall: { type: 'object', default: {} },  // { version, at } of the last automatic update attempt
  },
});

// The shop's sign-in token and print key are kept encrypted with Windows' own protection (DPAPI,
// through Electron safeStorage): copying config.json to another PC or user gives nothing usable.
// Older plain values still read, and are encrypted the next time the app starts.
const SECRET_KEYS = new Set(['session', 'agentKey']);
const rawGet = store.get.bind(store), rawSet = store.set.bind(store);
function canSeal() { try { return app.isReady() && safeStorage.isEncryptionAvailable(); } catch { return false; } }
function seal(v) {
  if (!v || typeof v !== 'string' || v.startsWith('enc:') || !canSeal()) return v;
  try { return 'enc:' + safeStorage.encryptString(v).toString('base64'); } catch { return v; }
}
function unseal(v) {
  if (typeof v !== 'string' || !v.startsWith('enc:')) return v;
  try { return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')); } catch { return ''; }
}
store.get = (k, d) => { const v = rawGet(k, d); return SECRET_KEYS.has(k) ? unseal(v) : v; };
store.set = (k, v) => (typeof k === 'string' && SECRET_KEYS.has(k) ? rawSet(k, seal(v)) : rawSet(k, v));
function sealStoredSecrets() { for (const k of SECRET_KEYS) { const v = rawGet(k); if (v && !String(v).startsWith('enc:')) rawSet(k, seal(v)); } }

const isDev = process.argv.includes('--dev');

// A stable ID for THIS computer, used so the cloud can enforce one shop key
// = one computer (see /api/agent/heartbeat and /api/agent/pending on the
// backend). Reads Windows' own per-install MachineGuid — the same value
// changes only on an OS reinstall, never on reboot/update, and needs no
// extra npm dependency. Resolved once and cached in the store so normal
// polling never has to shell out to PowerShell for it.
async function getMachineId() {
  const cached = store.get('machineId');
  if (cached) return cached;

  let id;
  try {
    const { spawn } = require('child_process');
    id = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Cryptography" -Name MachineGuid).MachineGuid'
      ], { windowsHide: true });
      let out = '';
      child.stdout.on('data', d => (out += d));
      child.on('error', reject);
      child.on('close', code => {
        const val = out.trim();
        if (code === 0 && val) resolve(val);
        else reject(new Error(`MachineGuid read failed (exit ${code})`));
      });
    });
  } catch (err) {
    // Fallback: a random UUID generated once and persisted. Not tied to
    // Windows itself, but still stable across restarts of this app, which
    // is what actually matters for duplicate-key detection.
    console.log('Could not read Windows MachineGuid, using a generated one instead:', err.message);
    id = require('crypto').randomUUID();
  }

  store.set('machineId', id);
  return id;
}

let machineId = ''; // resolved once in app.whenReady(), reused everywhere below

// electron-builder's `extraResources` config copies assets/ to
// resources/assets/ — OUTSIDE the app.asar archive. path.join(__dirname,
// '..', 'assets', ...) points INSIDE the asar instead, where these files
// don't actually exist once packaged, which nativeImage/BrowserWindow load
// as silently empty/missing rather than throwing. This resolves to the
// right place in both the packaged app and `npm start`/`npm run dev`.
function assetPath(...segments) {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '..', 'assets');
  return path.join(base, ...segments);
}

let tray = null;
let dashboardWindow = null;
let agentRunning = false;
let updateReady = false;   // an update has downloaded and is waiting to install
let updateVersion = null;
let pollTimer = null;
let heartbeatTimer = null;
let watchdogTimer = null;

// node-fetch v3 silently IGNORES the `timeout` option (it was removed in v3), so every
// "timeout: 20000" in this file did nothing: one stalled request on a flaky Wi-Fi/router
// could hang forever and freeze the order loop while everything still looked green.
// This wrapper turns `timeout` into a real deadline (it also covers reading the body).
let nodeFetchFn = null;
const DEFAULT_TIMEOUT_MS = 30000;
async function getFetch() {
  if (!nodeFetchFn) nodeFetchFn = (await import('node-fetch')).default;
  return (url, opts = {}) => {
    const { timeout, signal, ...rest } = opts;
    const deadline = AbortSignal.timeout(timeout || DEFAULT_TIMEOUT_MS);
    return nodeFetchFn(url, { ...rest, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  };
}
let shopDataTimer = null;
let printerId = null;

// ---- Stats (in-memory, reset on restart) ----
const stats = {
  jobsToday: 0,
  revenueToday: 0,
  pending: 0,
  connected: false,
  lastPoll: null,
  recentJobs: [], // last 50 jobs with timestamps
  shopName: null,
  shopSlug: null,
  duplicateKey: false,     // true if this shop key is already active on another PC
  duplicateMessage: '',
  paused: false,
  push: 'off',            // off | connecting | connected | down
  pushReason: '',         // why live push is down (from socket probe)
  update: { state: 'idle', version: null, percent: 0, transferred: 0, total: 0, speed: 0, error: '' }, // idle|checking|downloading|ready|installing|error
  printer: { state: 'unknown', label: 'Checking…', detail: '', queued: 0, stuck: 0, checkedAt: null }, // ready | offline | error | unknown
};

// ---- App lifecycle ----
stats.paused = store.get('paused');
// Launched by Windows at login: stay quietly in the tray. Launched by the user: open the app window.
const launchedHidden = process.argv.includes('--hidden');
const loginItem = () => app.setLoginItemSettings({ openAtLogin: store.get('autoLaunch'), args: ['--hidden'] });
loginItem();
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => { if (authWindow && !authWindow.isDestroyed()) { authWindow.show(); authWindow.focus(); } else openDashboard(); });
app.whenReady().then(() => { sealStoredSecrets(); return init(); });
app.on('window-all-closed', e => e.preventDefault()); // stay alive even if window closed

// Closing the dashboard only hides it (printing goes on in the background). But when the app
// itself is quitting (tray "Quit", installing an update, Windows shutting down) the window must
// really close, or the quit is cancelled and the update never installs.
let appQuitting = false;
app.on('before-quit', () => { appQuitting = true; });

async function init() {
  createTray();
  machineId = await getMachineId();

  // The PC must not go to sleep while the shop is open, or customers' prints would wait until
  // someone wakes it. (The screen may still turn off; only system sleep is blocked.)
  try { powerSaveBlocker.start('prevent-app-suspension'); } catch (e) { console.error('sleep blocker failed:', e.message); }
  // Customer files are only ever in the temp folder while printing. Anything left from a crash
  // or power cut is removed now, and again every few hours.
  sweepTempFiles(0);
  setTimeout(monitorPrinter, 3000); setInterval(monitorPrinter, 15000);
  if (process.platform === 'win32') setTimeout(() => ensurePdfEngine('startup').catch(() => {}), 8000);   // a PC with no PDF engine fixes itself
  setInterval(() => sweepTempFiles(30 * 60 * 1000), 3 * 60 * 60 * 1000);

  // After sleep, the poll/heartbeat setIntervals don't fire while the PC is
  // asleep, and Windows doesn't "catch up" missed ticks on wake — the agent
  // would otherwise just sit there until whatever the next naturally-timed
  // tick happens to be. Forcing an immediate check on wake means jobs get
  // picked up right away instead of waiting on a stale schedule.
  // (powerMonitor can only be used after 'ready', hence registering it here
  // in init() rather than at module top-level.)
  powerMonitor.on('resume', () => {
    if (!agentRunning) return;
    pollOnce();
    heartbeat();
    fetchShopData();
  });
  // Windows fires 'unlock-screen' on wake-from-sleep separately from
  // 'resume' in some configurations (fast startup / hybrid sleep) — cover
  // both rather than assume only one fires.
  powerMonitor.on('unlock-screen', () => {
    if (!agentRunning) return;
    pollOnce();
    heartbeat();
  });

  // Show 1-field setup screen if this is a fresh install (no API key yet)
  installSessionHeaders();
  bootAccount().catch(e => { console.error('boot failed:', e.message); openAuthWindow(); });
  setInterval(() => { if (store.get('session')) refreshAccount().catch(() => {}); }, 30 * 60 * 1000);

  setupAutoUpdate();
}

function sweepTempFiles(minAgeMs) {
  try {
    const dir = os.tmpdir();
    for (const f of fs.readdirSync(dir)) {
      if (!/^docufast-/.test(f)) continue;
      const full = path.join(dir, f);
      try { const st = fs.statSync(full); if (st.isFile() && Date.now() - st.mtimeMs >= minAgeMs) fs.unlinkSync(full); } catch { /* in use or gone */ }
    }
  } catch { /* temp folder unreadable: nothing to sweep */ }
}

// Every fix so far has meant physically visiting each shop with a pendrive
// to reinstall — this makes new builds reach shops on their own. Updates
// download in the background and install automatically the next time the
// app quits and relaunches (which happens naturally at each Windows
// restart) — a shop never has to do anything. autoUpdater with an NSIS
// target and no admin-elevation requirement (see the requestedExecutionLevel
// fix from earlier) installs silently without a UAC prompt or SmartScreen
// interrupting an unattended background update.
// Install a downloaded update: stop everything, let the windows really close, then run the
// installer silently and reopen. If the app is somehow still running 25s later, say so.
function installDownloadedUpdate(source) {
  appQuitting = true;
  logPrint(`UPDATE installing (${source})`);
  try { if (pollTimer) clearInterval(pollTimer); if (watchdogTimer) clearInterval(watchdogTimer); } catch {}
  setTimeout(() => {
    try {
      BrowserWindow.getAllWindows().forEach(w => { try { w.removeAllListeners('close'); } catch {} });
      autoUpdater.quitAndInstall(true, true); // silent install, then reopen
    } catch (e) {
      appQuitting = false;
      logPrint(`UPDATE ERROR installing: ${e.message}`);
      stats.update = { ...stats.update, state: 'error', error: e.message }; broadcastStats();
    }
  }, 500);
  setTimeout(() => {
    appQuitting = false;
    logPrint('UPDATE ERROR: the app did not close to install the update');
    stats.update = { ...stats.update, state: 'ready', error: '' }; broadcastStats();
    try { new Notification({ title: 'DocuFast — Update not installed yet', body: 'Please restart the computer, or quit DocuFast from the tray and open it again.', icon: assetPath('icon.ico') }).show(); } catch {}
  }, 25000).unref?.();
}

function setupAutoUpdate() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  const setUpd = (patch) => { stats.update = { ...stats.update, ...patch }; broadcastStats(); };
  autoUpdater.on('checking-for-update', () => { if (stats.update.state !== 'downloading' && stats.update.state !== 'ready') setUpd({ state: 'checking', error: '' }); });
  autoUpdater.on('update-available', (info) => { logPrint(`UPDATE v${info.version} found, downloading`); setUpd({ state: 'downloading', version: info.version, percent: 0, transferred: 0, total: 0, speed: 0, error: '' }); });
  autoUpdater.on('update-not-available', () => { if (stats.update.state !== 'ready') setUpd({ state: 'idle', error: '' }); });
  autoUpdater.on('download-progress', (p) => setUpd({ state: 'downloading', percent: Math.round(p.percent || 0), transferred: p.transferred || 0, total: p.total || 0, speed: p.bytesPerSecond || 0 }));

  autoUpdater.on('update-downloaded', (info) => {
    updateReady = true;
    updateVersion = info.version;
    logPrint(`UPDATE v${info.version} downloaded`);
    setUpd({ state: 'ready', version: info.version, percent: 100 });
    updateTrayMenu();
    installUpdateWhenIdle(info.version);
  });

  autoUpdater.on('error', (err) => {
    // Never interrupts printing, but is now shown in the app and written to the print log so a
    // failing update can be diagnosed instead of silently doing nothing.
    console.error('Auto-update failed:', err.message);
    logPrint(`UPDATE ERROR: ${String(err.message).split('\n')[0].slice(0, 300)}`);
    setUpd({ state: 'error', error: String(err.message).split('\n')[0].slice(0, 200) });
  });

  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 20 * 1000); // shortly after start
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 60 * 60 * 1000); // then every hour
}

// As soon as a new version has finished downloading it is installed and the app reopens by
// itself, with no installer window and no clicks. It never interrupts a print: it waits until
// the printer loop is idle. If an install ever fails, the same version is not retried for 6 hours
// so the app can never get stuck restarting in a loop.
let installWaiting = false;
function installUpdateWhenIdle(version) {
  if (installWaiting) return;
  const last = store.get('lastAutoInstall') || {};
  if (last.version === version && Date.now() - last.at < 6 * 3600 * 1000) {
    new Notification({ title: 'DocuFast — Update ready', body: `Version ${version} is downloaded. Use "Restart & update" in the tray menu to finish.`, icon: assetPath('icon.ico') }).show();
    return;
  }
  installWaiting = true;
  const tryNow = () => {
    if (isPolling) return setTimeout(tryNow, 10 * 1000); // a print is in progress: wait
    store.set('lastAutoInstall', { version, at: Date.now() });
    stats.update = { ...stats.update, state: 'installing' }; broadcastStats();
    new Notification({ title: 'DocuFast is updating', body: `Installing version ${version}. DocuFast will reopen in a few seconds.`, icon: assetPath('icon.ico') }).show();
    setTimeout(() => installDownloadedUpdate('automatic, printer idle'), 3000);
  };
  tryNow();
}

// ---- Account: sign in with an emailed code, register, subscribe ----
// The session is tied to this computer. Once signed in, the shop's printer key is fetched
// automatically; nobody copies keys or PINs by hand.
let authWindow = null;

async function cloudFetch(pathname, opts = {}) {
  const fetch = (await getFetch());
  const headers = { 'Content-Type': 'application/json', 'x-machine-id': machineId, ...(opts.headers || {}) };
  const t = store.get('session');
  if (t) headers.Authorization = 'Bearer ' + t;
  const res = await fetch(CLOUD_URL + pathname, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, timeout: 20000 });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

// The embedded shop page (Shop & plan tab) is already signed in: the app adds the session to its requests.
function installSessionHeaders() {
  const ses = session.defaultSession, filter = { urls: [CLOUD_URL + '/*'] };
  ses.webRequest.onBeforeSendHeaders(filter, (d, cb) => {
    const t = store.get('session');
    if (t) { d.requestHeaders['Authorization'] = 'Bearer ' + t; d.requestHeaders['x-machine-id'] = machineId; }
    cb({ requestHeaders: d.requestHeaders });
  });
  ses.webRequest.onHeadersReceived(filter, (d, cb) => {
    const h = { ...d.responseHeaders };
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'x-frame-options') delete h[k];
    cb({ responseHeaders: h });
  });
}

function applyAccount(me) {
  stats.account = { email: me.user.email, name: me.user.name || '', shop: me.shop ? { acctType: me.shop.acctType || null, name: me.shop.name, slug: me.shop.slug, planName: me.shop.planName, billing: me.shop.billing, maxPrinters: me.shop.maxPrinters, active: me.shop.active } : null };
  if (me.shop) {
    if (store.get('agentKey') !== me.shop.agentKey) { printerId = null; stats.duplicateKey = false; duplicateKeyNotified = false; }
    store.set('agentKey', me.shop.agentKey); store.set('setupDone', true);
    stats.shopName = me.shop.name; stats.shopSlug = me.shop.slug;
  }
  broadcastStats();
}

async function refreshAccount() {
  const r = await cloudFetch('/api/app/me');
  if (r.status === 200) { applyAccount(r.data); return r; }
  if (r.status === 401) await signOutLocal();
  return r;
}

async function bootAccount() {
  if (store.get('session')) {
    let r = null;
    try { r = await cloudFetch('/api/app/me'); } catch { /* offline */ }
    if (r && r.status === 200) {
      applyAccount(r.data);
      if (r.data.shop) { startAgent(); if (!launchedHidden) openDashboard(); return; }
      openDashboard(); return;            // signed in, no shop yet: let them explore; subscribing is asked when they set up
    }
    if (r && r.status === 401) store.set('session', '');
    else if (store.get('agentKey')) { startAgent(); if (!launchedHidden) openDashboard(); return; }      // offline: keep printing with what we have
  }
  // Shops installed before sign-in existed keep printing with their key.
  if (store.get('setupDone') && store.get('agentKey')) { startAgent(); if (!launchedHidden) openDashboard(); return; }
  openDashboard();     // brand-new install: open the app itself and show the setup steps
}

async function signOutLocal() {
  try { await cloudFetch('/api/app/logout', { method: 'POST', body: {} }); } catch {}
  store.set('session', ''); store.set('accountEmail', ''); store.set('agentKey', ''); store.set('setupDone', false);
  stats.account = null; stats.connected = false; stats.shopName = null;
  if (agentRunning) { clearInterval(pollTimer); clearInterval(heartbeatTimer); clearInterval(shopDataTimer); clearInterval(watchdogTimer); agentRunning = false; try { if (pushHandle) pushHandle.stop(); } catch {} pushHandle = null; stats.push = 'off'; }
  if (dashboardWindow && !dashboardWindow.isDestroyed()) { dashboardWindow.removeAllListeners('close'); dashboardWindow.destroy(); dashboardWindow = null; }
  updateTrayMenu(); openDashboard();
}

function openAuthWindow(step, parent) {
  if (authWindow && !authWindow.isDestroyed()) { authWindow.show(); authWindow.focus(); return; }
  authWindow = new BrowserWindow({
    width: 940, height: 660, resizable: false, maximizable: false, title: 'DocuFast India', icon: assetPath('icon.ico'),
    backgroundColor: '#0A2E6E', autoHideMenuBar: true, parent: parent || undefined, modal: !!parent,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  authWindow.setMenuBarVisibility(false);
  authWindow.loadFile(path.join(__dirname, '..', 'dashboard', 'auth.html'), { query: { step: step || 'signin' } });
  authWindow.on('closed', () => { authWindow = null; });
}

ipcMain.handle('acct-request-code', async (_, email) => {
  try { const r = await cloudFetch('/api/app/auth/request', { method: 'POST', body: { email } }); return { ok: r.ok, error: r.data.error }; }
  catch (e) { return { ok: false, error: 'No internet connection. Please check and try again.' }; }
});
ipcMain.handle('acct-verify', async (_, email, code) => {
  try {
    const r = await cloudFetch('/api/app/auth/verify', { method: 'POST', body: { email, code, machineId, machineName: os.hostname() }, headers: {} });
    if (!r.ok) return { ok: false, error: r.data.error || 'Could not verify the code.' };
    store.set('session', r.data.token); store.set('accountEmail', r.data.email);
    return { ok: true, hasShop: r.data.hasShop, email: r.data.email };
  } catch { return { ok: false, error: 'No internet connection. Please check and try again.' }; }
});
ipcMain.handle('acct-plans', async () => {
  try { const r = await cloudFetch('/api/software/plans'); return r.data; } catch { return null; }
});
ipcMain.handle('acct-me', async () => { try { const r = await cloudFetch('/api/app/me'); if (r.status === 200) applyAccount(r.data); return { status: r.status, ...r.data }; } catch { return { status: 0 }; } });
ipcMain.handle('acct-info', () => stats.account || null);

// Registers the shop and opens Razorpay in a secure window; resolves when the window closes.
ipcMain.handle('acct-subscribe', async (_, form) => {
  let r;
  try { r = await cloudFetch('/api/app/register', { method: 'POST', body: form }); } catch { return { ok: false, error: 'No internet connection. Please check and try again.' }; }
  if (!r.ok) return { ok: false, error: r.data.error || 'Could not start the subscription.' };
  const d = r.data;
  const q = new URLSearchParams({ key: d.razorpayKeyId, sub: d.subscriptionId, desc: d.description, name: d.prefill.name, email: d.prefill.email, phone: d.prefill.contact });
  await new Promise(resolve => {
    const w = new BrowserWindow({
      width: 520, height: 720, title: 'DocuFast — Subscribe', icon: assetPath('icon.ico'), parent: authWindow || undefined, modal: !!authWindow,
      autoHideMenuBar: true, backgroundColor: '#0A2E6E', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    w.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https:\/\/(.*\.)?razorpay\.com\//.test(u)) return { action: 'allow' }; return { action: 'deny' }; });
    let paid = false;
    w.webContents.on('page-title-updated', (_e, t) => { if (t === 'DF_PAID') { paid = true; setTimeout(() => !w.isDestroyed() && w.close(), 1500); } });
    w.on('closed', resolve);
    w.loadURL(`${CLOUD_URL}/app-pay.html?${q}`);
  });
  // The shop is created the moment Razorpay confirms; wait for it.
  for (let i = 0; i < 25; i++) {
    try { const me = await cloudFetch('/api/app/me'); if (me.status === 200 && me.data.shop) { applyAccount(me.data); return { ok: true }; } } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
  return { ok: false, error: 'We did not see the payment finish. If you were charged, wait a minute and reopen the app, or contact DocuFast support.' };
});
ipcMain.handle('acct-finish', async () => {
  const me = await cloudFetch('/api/app/me');
  if (me.status !== 200) return { ok: false };
  applyAccount(me.data); if (me.data.shop) startAgent();
  const w = authWindow; authWindow = null; if (w && !w.isDestroyed()) { w.removeAllListeners('closed'); w.close(); }
  openDashboard();
  if (dashboardWindow && !dashboardWindow.isDestroyed()) dashboardWindow.webContents.reload();   // pick up the new account state
  return { ok: true, hasShop: !!me.data.shop };
});
ipcMain.handle('acct-open-subscribe', () => { openAuthWindow(store.get('session') ? 'register' : 'signin', dashboardWindow && !dashboardWindow.isDestroyed() ? dashboardWindow : undefined); });
ipcMain.handle('mark-step', (_, name) => { if (name === 'poster') store.set('posterOpened', true); });
ipcMain.handle('acct-logout', () => signOutLocal());

// ---- System Tray ----
function createTray() {
  const iconPath = assetPath('tray-icon.png');
  let icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();

  // A corrupt or unreadable icon file decodes to an empty image without
  // throwing, which is exactly what made the tray icon invisible before —
  // fall back to the app icon rather than fail silently again.
  if (icon.isEmpty()) {
    const fallbackPath = assetPath('icon.ico');
    if (fs.existsSync(fallbackPath)) icon = nativeImage.createFromPath(fallbackPath);
  }

  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip('DocuFast India');
  updateTrayMenu();
  tray.on('double-click', () => openDashboard());
}

function updateTrayMenu() {
  const connected = stats.connected;
  const statusLabel = stats.duplicateKey ? '⚠ Duplicate key' : (store.get('paused') ? '⏸ Paused' : (connected ? `● Connected` : `○ Disconnected`));
  const statusSub = stats.duplicateKey
    ? 'Active on another PC — stopped'
    : (connected ? `Polling every ${store.get('pollMs') / 1000}s` : 'Check settings');

  const menu = Menu.buildFromTemplate([
    { label: 'DocuFast Agent', enabled: false },
    { type: 'separator' },
    { label: statusLabel, enabled: false },
    { label: statusSub, enabled: false },
    { type: 'separator' },
    { label: `Printer: ${stats.printer.state === 'ready' ? '● Ready' : stats.printer.state === 'unknown' ? '○ Unknown' : '⚠ ' + stats.printer.label}`, enabled: false },
    { label: `Jobs today: ${stats.jobsToday}`, enabled: false },
    { label: `Revenue: ₹${(stats.revenueToday / 100).toFixed(2)}`, enabled: false },
    { label: `Pending: ${stats.pending}`, enabled: false },
    { type: 'separator' },
    { label: store.get('paused') ? '▶ Resume printing' : '⏸ Pause printing', click: () => { store.set('paused', !store.get('paused')); stats.paused = store.get('paused'); updateTrayMenu(); broadcastStats(); if (!stats.paused) pollOnce(); } },
    { label: 'Open dashboard', click: () => openDashboard() },
    { label: 'Settings', click: () => openDashboard('setup') },
    { label: 'Safe print mode (use if a printer prints a small block)', type: 'checkbox', checked: !!store.get('safePrint'), click: (mi) => { store.set('safePrint', mi.checked); } },
    ...(stats.push === 'down' && stats.pushReason ? [{ label: `Reason: ${stats.pushReason.slice(0, 80)}`, enabled: false }] : []),
    { label: `Live connection: ${stats.push === 'connected' ? 'on (instant printing)' : stats.push === 'off' ? 'off' : stats.push === 'connecting' ? 'connecting…' : 'down, checking every ' + Math.round(store.get('pollMs') / 1000) + 's'}`, enabled: false },
    { label: 'Open print log folder', click: () => { fs.mkdirSync(getLogDir(), { recursive: true }); shell.openPath(getLogDir()); } },
    { type: 'separator' },
    ...(updateReady ? [
      { label: `⬇ Restart & update to v${updateVersion}`, click: () => { stats.update = { ...stats.update, state: 'installing' }; broadcastStats(); installDownloadedUpdate('tray menu'); } },
      { type: 'separator' },
    ] : []),
    { label: 'Quit DocuFast Agent', click: () => { app.quit(); } },
  ]);

  tray.setContextMenu(menu);
  tray.setToolTip(stats.duplicateKey
    ? 'DocuFast Agent — Duplicate key, stopped'
    : `DocuFast Agent — ${connected ? 'Connected' : 'Disconnected'}`);
}

// ---- Dashboard Window ----
function openDashboard(tab = 'dashboard') {
  if (dashboardWindow && !dashboardWindow.isDestroyed()) {
    dashboardWindow.show();
    dashboardWindow.focus();
    dashboardWindow.webContents.send('navigate', tab);
    return;
  }

  dashboardWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#F3F5FA',
    title: 'DocuFast',
    icon: assetPath('icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
    autoHideMenuBar: true,
  });

  dashboardWindow.loadFile(path.join(__dirname, '..', 'dashboard', 'index.html'));
  dashboardWindow.once('ready-to-show', () => {
    dashboardWindow.show();
    if (tab !== 'dashboard') {
      dashboardWindow.webContents.send('navigate', tab);
    }
  });
  dashboardWindow.on('close', e => {
    if (appQuitting) return; // quitting for real (Quit, update, shutdown): let it close
    e.preventDefault();
    dashboardWindow.hide(); // hide instead of close — agent keeps running
    if (!store.get('trayNoticeShown') && store.get('agentKey')) {
      store.set('trayNoticeShown', true);
      new Notification({ title: 'DocuFast is still running', body: 'It keeps printing in the background. Open it again from the system tray (bottom-right) or the desktop shortcut.', icon: assetPath('icon.ico') }).show();
    }
  });

  if (isDev) dashboardWindow.webContents.openDevTools();
}

// ---- IPC handlers (dashboard ↔ main process) ----
ipcMain.handle('get-config', () => ({ ...store.store, agentKey: store.get('agentKey'), printerRouting, session: undefined, signedIn: !!store.get('session'), printedCodes: undefined, cloudUrl: CLOUD_URL, publicUrl: 'https://print.docufastindia.com', computerName: os.hostname(), appVersion: app.getVersion(), logDir: getLogDir() }));
const SETTABLE = {
  agentKey: 'string', sumatraPath: 'string', printerName: 'string', autoLaunch: 'boolean',
  printerBw: 'string', printerColor: 'string', printerPhoto: 'string',
  pollMs: 'number', livePush: 'boolean', imageEngine: 'string', paperSize: 'string', safePrint: 'boolean', scaling: 'string',
  orientation: 'string', colorPolicy: 'string', duplexPolicy: 'string', duplexEdge: 'string',
  trayBin: 'number', printTimeoutSec: 'number', paused: 'boolean', notifications: 'boolean',
};
const ALLOWED = {
  imageEngine: ['windows', 'sumatra'],
  paperSize: ['auto', 'A3', 'A4', 'A5', 'letter', 'legal'],
  scaling: ['fit', 'shrink', 'noscale'],
  orientation: ['auto', 'portrait', 'landscape'],
  colorPolicy: ['follow', 'bw', 'color'],
  duplexPolicy: ['follow', 'never'],
  duplexEdge: ['long', 'short'],
};
ipcMain.handle('save-config', (_, config) => {
  const oldKey = store.get('agentKey');
  for (const [k, v] of Object.entries(config || {})) {
    if (!SETTABLE[k] || typeof v !== SETTABLE[k]) continue; // never saves cloudUrl or unknown keys
    if (ALLOWED[k] && !ALLOWED[k].includes(v)) continue;
    if (k === 'sumatraPath' && v && !/sumatrapdf[^\\/]*\.exe$/i.test(v)) continue; // only the PDF printer program, never another .exe
    if (k === 'pollMs') store.set(k, Math.max(3000, Math.min(60000, v)));
    else if (k === 'trayBin') store.set(k, Math.max(0, Math.min(99, Math.round(v))));
    else if (k === 'printTimeoutSec') store.set(k, Math.max(20, Math.min(600, Math.round(v))));
    else store.set(k, v);
  }
  loginItem();
  printerInfoCache.clear(); // printer may have changed
  if (store.get('agentKey')) {
    store.set('setupDone', true);
    if (store.get('agentKey') !== oldKey) { printerId = null; stats.duplicateKey = false; duplicateKeyNotified = false; }
    startAgent();
  }
  updateTrayMenu();
  broadcastStats();
  return { ok: true };
});
ipcMain.handle('get-stats', () => ({ ...stats }));
// Only normal web links: never file:, smb: or program links.
ipcMain.handle('open-url', (_, link) => (/^https:\/\//i.test(String(link)) ? shell.openExternal(String(link)) : false));

// The dashboard/setup HTML load from inside app.asar, but assets/ only
// exists at resources/assets/ (see assetPath() above) — a relative
// "../assets/logo.png" from inside the asar can't reach it. Renderers ask
// for a proper file:// URL instead of guessing a relative path.
ipcMain.handle('get-asset-url', (_, name) => {
  const p = assetPath(name);
  return fs.existsSync(p) ? url.pathToFileURL(p).href : '';
});

// Retry a failed job — same endpoint the web admin dashboard uses.
// Must run here (main process), not the renderer, for the same CORS reason
// as verify-key above.
const PAPER_NAME = { bond: 'BOND', legal: 'LEGAL size', a3: 'A3' };
// Both sides by hand: the fronts are out and the stack is back in the tray. Print the back sides now.
ipcMain.handle('turned', async (_, code) => {
  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/admin/jobs/${encodeURIComponent(String(code))}/turned`, { method: 'POST', headers: { 'x-agent-key': store.get('agentKey') } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: d.error || 'Could not start printing' };
    logPrint(`TURNED ${code}: sheets turned, back sides printing`);
    pollOnce();
    return { ok: true };
  } catch (e) { return { ok: false, error: `Could not reach the server — ${e.message}` }; }
});
// The shop loaded glossy photo paper: let this glossy order print now.
const glossyNotified = new Set();
ipcMain.handle('paper-ready', async (_, code) => {
  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/admin/jobs/${encodeURIComponent(String(code))}/paper-ready`, { method: 'POST', headers: { 'x-agent-key': store.get('agentKey') } });
    if (!res.ok) { const d = await res.json().catch(() => ({})); return { ok: false, error: d?.error || `Could not start printing (${res.status})` }; }
    logPrint(`PAPER ${code}: shop loaded the order's paper, printing now`);
    pollOnce();
    return { ok: true };
  } catch (e) { return { ok: false, error: `Could not reach the server — ${e.message}` }; }
});

// Binding / lamination done: the order is ready and the customer is told.
ipcMain.handle('job-finished', async (_, code) => {
  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/admin/jobs/${encodeURIComponent(String(code))}/finished`, { method: 'POST', headers: { 'x-agent-key': store.get('agentKey') } });
    if (!res.ok) { const d = await res.json().catch(() => ({})); return { ok: false, error: d?.error || `Could not mark it ready (${res.status})` }; }
    logPrint(`FINISHED ${code}: binding / lamination done, customer told`);
    stats.toFinish = (stats.toFinish || []).filter(j => j.code !== code);
    pollOnce();
    return { ok: true };
  } catch (e) { return { ok: false, error: `Could not reach the server — ${e.message}` }; }
});

ipcMain.handle('retry-job', async (_, code, reprint = false) => {
  const agentKey = store.get('agentKey');
  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/admin/jobs/${encodeURIComponent(code)}/retry${reprint ? '?reprint=1' : ''}`, {
      method: 'POST',
      headers: { 'x-agent-key': agentKey },
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      return { ok: false, error: d?.error || `Retry failed (${res.status})` };
    }
    if (reprint) {
      // Allow this PC to print the code again (see printedCodes guard).
      store.set('printedCodes', (store.get('printedCodes') || []).filter(c => c !== code));
    }
    fetchShopData(); // pull the updated status right away instead of waiting up to 30s
    pollOnce();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Could not reach the server — ${e.message}` };
  }
});

// List printers Windows knows about, so Settings can offer a dropdown
// instead of asking the shop to type an exact printer name.
ipcMain.handle('get-printers', async (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const printers = await win.webContents.getPrintersAsync();
    return printers.map(p => ({ name: p.name, isDefault: !!p.isDefault }));
  } catch (e) {
    return [];
  }
});

// ---- Printing tools used by the Settings screen ----
ipcMain.handle('get-printer-info', async (_, name) => {
  const info = await queryPrinterInfo(name || '');
  return info;
});
ipcMain.handle('preview-settings', async (_, draft) => {
  // Shows exactly what would be sent to SumatraPDF for the DRAFT values in
  // the form (not yet saved), for a colour+duplex job.
  const prev = {};
  for (const k of Object.keys(draft || {})) if (SETTABLE[k]) { prev[k] = store.get(k); store.set(k, draft[k]); }
  try {
    const bw = await buildPrintSettings({ printerName: draft.printerName ?? store.get('printerName'), copies: 1, colorMode: 'bw', duplex: false });
    const col = await buildPrintSettings({ printerName: draft.printerName ?? store.get('printerName'), copies: 2, colorMode: 'color', duplex: true });
    return { bw: bw.settings, color: col.settings, notes: [...new Set([...bw.notes, ...col.notes])] };
  } finally {
    for (const [k, v] of Object.entries(prev)) store.set(k, v);
  }
});
ipcMain.handle('detect-sumatra', () => resolveSumatraPath());

// ---- PC readiness checklist ----
let installingPdf = false;
async function ensurePdfEngine(reason) {
  if (resolveSumatraPath() || installingPdf) return { ok: !!resolveSumatraPath() };
  installingPdf = true;
  logPrint(`PDF engine missing (${reason}): installing SumatraPDF ${pcReady.SUMATRA_VERSION}`);
  try {
    const r = await pcReady.installSumatra(app.getPath('userData'));
    if (r.ok) { store.set('sumatraPath', r.path); logPrint(`PDF engine installed at ${r.path} (sha256 ${r.sha256})`); }
    else logPrint('PDF engine install failed: ' + r.error);
    return r;
  } finally { installingPdf = false; broadcastStats(); }
}
ipcMain.handle('install-pdf-engine', () => ensurePdfEngine('user asked'));
ipcMain.handle('system-checks', async () => {
  const pr = stats.printer || {};
  const pdfPath = resolveSumatraPath();
  const checks = [
    pcReady.windowsCheck(),
    await pcReady.internetCheck(CLOUD_URL),
    { id: 'key', label: 'Shop linked', state: store.get('agentKey') ? (stats.duplicateKey ? 'bad' : 'ok') : 'bad',
      detail: !store.get('agentKey') ? 'No shop key yet. Start your free trial or paste your key in Settings.' : stats.duplicateKey ? (stats.duplicateMessage || 'This shop key is in use on another PC.') : (stats.shopName || 'Linked') },
    { id: 'printer', label: 'Printer', state: pr.state === 'ready' ? 'ok' : (pr.state === 'offline' || pr.state === 'error') ? 'bad' : 'warn',
      detail: pr.state === 'ready' ? (store.get('printerName') || 'Windows default printer') + ' is ready' : (pr.detail || pr.label || 'Checking the printer…'), action: 'recheck' },
    pdfPath ? { id: 'pdf', label: 'PDF printing engine', state: 'ok', detail: /resources/i.test(pdfPath) ? 'Built in' : 'Installed' }
            : { id: 'pdf', label: 'PDF printing engine', state: installingPdf ? 'warn' : 'bad', detail: installingPdf ? 'Installing…' : 'Missing. Orders cannot print silently until this is installed.', action: installingPdf ? null : 'install-pdf' },
    await pcReady.wordCheck(),
    { id: 'test', label: 'Test page', state: store.get('testPrinted') ? 'ok' : 'warn', detail: store.get('testPrinted') ? 'A test page has been printed' : 'Print one test page to check paper size and margins.', action: store.get('testPrinted') ? null : 'test-print' },
  ];
  return { checks, ready: checks.filter(c => c.id !== 'word' && c.id !== 'test').every(c => c.state === 'ok'), checkedAt: Date.now() };
});
ipcMain.handle('open-log-folder', () => { fs.mkdirSync(getLogDir(), { recursive: true }); return shell.openPath(getLogDir()); });
ipcMain.handle('get-log-tail', (_, lines = 40) => {
  try {
    const t = fs.readFileSync(path.join(getLogDir(), 'print.log'), 'utf8').trim().split('\n');
    return t.slice(-Math.max(5, Math.min(200, lines))).join('\n');
  } catch { return '(no print log yet)'; }
});
// "Reconnect" / "Check again" buttons in the app: re-test the server link, the live link and the printer now.
ipcMain.handle('reconnect', async (_, target) => {
  const all = !target || target === 'all';
  try {
    if (all || target === 'live') startPushConnection();
    if (all || target === 'server') { await Promise.allSettled([heartbeat(), pollOnce(), fetchShopData()]); }
    if (all || target === 'printer') { setPrinterHealth(await checkPrinter(store.get('printerName'))); }
  } catch (e) { logPrint(`reconnect(${target}) failed: ${e.message}`); }
  updateTrayMenu(); broadcastStats();
  return { ok: true, stats: { connected: stats.connected, push: stats.push, printer: stats.printer } };
});
ipcMain.handle('install-update', () => {
  if (!updateReady) return { ok: false, message: 'No downloaded update to install yet.' };
  stats.update = { ...stats.update, state: 'installing' }; broadcastStats();
  installDownloadedUpdate('Install now button');
  return { ok: true };
});
ipcMain.handle('check-updates', async () => {
  if (!app.isPackaged) return { ok: false, message: 'Updates only work in the installed app.' };
  try {
    const r = await autoUpdater.checkForUpdates();
    const v = r?.updateInfo?.version;
    if (v && v !== app.getVersion()) return { ok: true, message: `Version ${v} found. Watch the progress bar at the top.` };
    return { ok: true, message: `You're up to date (v${app.getVersion()}).` };
  } catch (e) { return { ok: false, message: `Could not check: ${e.message}` }; }
});
ipcMain.handle('set-paused', (_, paused) => {
  store.set('paused', !!paused);
  stats.paused = !!paused;
  updateTrayMenu();
  broadcastStats();
  if (!paused) pollOnce();
  return { ok: true };
});
// Scanning for customers: asked by the shop portal in the Shop tab, or by DF Shop on a phone (through the
// server, see handleScanRequest). The scanner that worked is remembered.
const scanner = require('./scanner');
// The scanner this PC has, told to the server with the heartbeat so phones can use it. Looked up every 10 min.
let scanInfo = null, scanInfoAt = 0;
async function scannerInfo() {
  if (process.platform !== 'win32') return null;
  if (Date.now() - scanInfoAt < 10 * 60 * 1000) return scanInfo;
  scanInfoAt = Date.now();
  try {
    const r = await scanner.findScanners();
    scanInfo = r.ok ? { name: r.name, feeder: !!r.feeder } : null;
    if (r.ok && !store.get('scannerId')) store.set('scannerId', r.id);
  } catch { scanInfo = null; }
  return scanInfo;
}
// A phone asked this PC to scan (glass: one page, feeder: the whole tray). Pages go straight into the
// customer's scan; then the phone is told it is done (or why not). One at a time.
let scanBusy = false;
async function handleScanRequest(r) {
  if (scanBusy || !r || !/^S[A-Z0-9]{5}$/.test(String(r.code || '')) || !/^[a-f0-9]{12}$/.test(String(r.id || ''))) return;
  scanBusy = true;
  const fetch = (await getFetch());
  const headers = { 'x-agent-key': store.get('agentKey'), 'x-machine-id': machineId };
  const done = (ok, error) => fetch(`${CLOUD_URL}/api/admin/scans/${r.code}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pc-done', id: r.id, ok, error }), timeout: 20000 }).catch(() => {});
  try {
    logPrint(`Scan ${r.code}: scanning from the ${r.source === 'feeder' ? 'document feeder' : 'glass'} for a phone`);
    const res = await scanner.scanPage({ source: r.source, color: r.color !== false, dpi: r.dpi }, store.get('scannerId') || '');
    if (!res.ok) { logPrint(`Scan ${r.code}: ${res.error}`); await done(false, res.error); return; }
    for (const b64 of res.jpegs || [res.jpeg]) {
      const up = await fetch(`${CLOUD_URL}/api/admin/scans/${r.code}/pages`, { method: 'POST', headers: { ...headers, 'Content-Type': 'image/jpeg' }, body: Buffer.from(b64, 'base64'), timeout: 60000 });
      if (!up.ok) { const d = await up.json().catch(() => ({})); await done(false, d.error || 'Could not send a page.'); return; }
    }
    logPrint(`Scan ${r.code}: ${(res.jpegs || [1]).length} page(s) sent to the customer`);
    await done(true);
  } catch (e) { await done(false, e.message || 'The scan did not work.'); }
  finally { scanBusy = false; }
}
ipcMain.handle('scan-find', async () => {
  const r = await scanner.findScanners();
  if (r.ok) { store.set('scannerId', r.id); scanInfo = { name: r.name, feeder: !!r.feeder }; scanInfoAt = Date.now(); }
  return r.ok ? { ok: true, name: r.name, feeder: !!r.feeder } : r;
});
// Resume new orders after a pause set in DF Shop (same as tapping Resume there).
ipcMain.handle('shop-resume', async () => {
  try {
    const fetch = await getFetch();
    const r = await fetch(`${CLOUD_URL}/api/admin/settings`, { method: 'PATCH', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'x-agent-key': store.get('agentKey'), 'x-machine-id': machineId }, body: JSON.stringify({ pause: 0 }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: d.error || 'Could not resume. Please try again.' };
    stats.shopState = d.status ? { state: d.status.state, label: d.status.label, pausedUntil: d.status.pausedUntil } : null;
    broadcastStats();
    return { ok: true };
  } catch (e) { return { ok: false, error: 'No internet. Please try again.' }; }
});

ipcMain.handle('scan-page', async (_, opts) => {
  let r = await scanner.scanPage(opts || {}, store.get('scannerId') || '');
  if (!r.ok && /not connected/i.test(r.error || '') && store.get('scannerId')) { store.delete('scannerId'); r = await scanner.scanPage(opts || {}, ''); }
  return r;
});

ipcMain.handle('test-print', async (_, which) => {
  // which: undefined = main printer, or 'bw' | 'color' | 'photo' (PC Pro printers)
  const key = { bw: 'printerBw', color: 'printerColor', photo: 'printerPhoto' }[which];
  const printerName = (key && store.get(key)) || store.get('printerName');
  const file = path.join(os.tmpdir(), `docufast-testpage-${Date.now()}.pdf`);
  try {
    const info = await queryPrinterInfo(printerName);
    fs.writeFileSync(file, makeTestPdf([
      'DocuFast India - test page',
      `Printer: ${info.name || printerName || '(Windows default)'}`,
      `Driver: ${info.driver || 'unknown'}`,
      `Paper: ${store.get('paperSize')}   Scaling: ${store.get('scaling')}   Safe mode: ${store.get('safePrint') ? 'on' : 'off'}`,
      `Printed: ${new Date().toLocaleString()}`,
      '',
      'CHECK: the border should be close to all 4 page edges,',
      'the small square below should measure 25.4 mm (1 inch) each side,',
      'and the diagonals should reach all four corners.',
    ]));
    if (!store.get('agentKey')) return { ok: false, error: 'Start your free trial to set up printing.' };
    const settings = await printFile(file, 1, 'bw', false, false, printerName);
    store.set('testPrinted', true);
    return { ok: true, settings };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    setTimeout(() => fs.unlink(file, () => {}), 30000);
  }
});

// Minimal single-page A4 PDF built by hand so a test print needs no
// download and no PDF library. Contents are chosen to expose the exact
// failure we saw ("tiny block in a corner"): a near-edge border, corner
// diagonals and a 1-inch reference square show scaling/paper problems at a glance.
function makeTestPdf(lines) {
  const esc = t => String(t).replace(/[\\()]/g, m => '\\' + m).replace(/[^\x20-\x7e]/g, '?');
  let content = '1 w\n24 24 547 794 re S\n24 24 m 571 818 l S\n24 818 m 571 24 l S\n';
  content += '72 560 72 72 re S\n';
  content += 'BT /F1 18 Tf 50 770 Td (' + esc(lines[0]) + ') Tj ET\n';
  let y = 740;
  for (const l of lines.slice(1)) { content += 'BT /F1 10 Tf 50 ' + y + ' Td (' + esc(l) + ') Tj ET\n'; y -= 16; }
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(content) + ' >>\nstream\n' + content + 'endstream',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
  const xref = Buffer.byteLength(out);
  out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
  offsets.forEach(o => { out += String(o).padStart(10, '0') + ' 00000 n \n'; });
  out += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  return Buffer.from(out, 'latin1');
}

// Verify a shop key against the cloud.
// This MUST run in the main process: the setup window is loaded from file://,
// so a fetch() from the renderer is sent with Origin: null and blocked by CORS,
// which surfaces to the user as the generic "Failed to fetch". node-fetch here
// is a plain server-side request with no CORS involved.
//
// Goes through the heartbeat endpoint rather than pending.js specifically so
// the one-shop-key-one-computer check runs right here at setup time — the
// shop owner finds out immediately if this key is already active on
// another PC, instead of the app quietly failing to print later.
ipcMain.handle('verify-key', async (_, key) => {
  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/agent/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agent-key': key,
        'x-machine-id': machineId,
        'x-machine-name': os.hostname(),
      },
      body: JSON.stringify({}),
      timeout: 15000,
    });

    if (res.status === 401) return { ok: false, error: 'Invalid key — please check and try again.' };
    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data.message || 'This shop key is already active on another computer.' };
    }
    if (!res.ok) return { ok: false, error: `Could not connect (${res.status}) — check your internet.` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Could not reach the server — check your internet connection. (${e.message})` };
  }
});

// ---- Print agent loop ----
let pushHandle = null;
let wakePending = false;

// Poll quickly when there is no live connection, slowly (safety net only)
// when push is healthy.
function applyPollInterval() {
  if (stats.duplicateKey) return;
  if (pollTimer) clearInterval(pollTimer);
  const ms = stats.push === 'connected' ? PUSH_FALLBACK_POLL_MS : store.get('pollMs');
  pollTimer = setInterval(pollOnce, ms);
}

function startPushConnection() {
  if (pushHandle) { pushHandle.stop(); pushHandle = null; }
  const key = store.get('agentKey');
  if (!key || !store.get('livePush')) { stats.push = 'off'; return; }
  stats.push = 'connecting';
  try {
    pushHandle = require('./push').startPush({
      agentKey: key,
      url: SUPABASE_URL,
      anonKey: SUPABASE_ANON_KEY,
      log: logPrint,
      onReason: r => { stats.pushReason = r; updateTrayMenu(); },
      onWake: () => {
        logPrint('push: wake-up received');
        if (!isPolling) pollOnce();
        else if (pollPhase === 'network' && Date.now() - pollStartedAt > 10000) releaseStuckPoll('new order while a server check hung');
        else wakePending = true;
      },
      onState: s => {
        stats.push = s;
        applyPollInterval();
        if (s === 'connected') pollOnce(); // catch anything missed while disconnected
        heartbeat(); // tell the server the live-push state changed
        updateTrayMenu();
        broadcastStats();
      },
    });
  } catch (e) {
    logPrint(`push: failed to start - ${e.message}`);
    stats.push = 'down';
  }
}

function startAgent() {
  if (pollTimer) clearInterval(pollTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (shopDataTimer) clearInterval(shopDataTimer);
  agentRunning = true;
  pollOnce();
  fetchShopData();
  startPushConnection();
  applyPollInterval();
  heartbeat();
  // Heartbeat and shop-data used to run on constant 15s/30s timers
  // regardless of activity — most of that was wasted calls while a shop
  // sits idle between customers. Both now fire immediately around actual
  // work (see handleJob below) and only fall back to a periodic call here
  // to keep "online" status from going stale during long idle stretches.
  heartbeatTimer = setInterval(heartbeat, 60000);      // every minute: keeps "online" fresh and reports waiting orders
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = setInterval(watchdogTick, 15000);    // un-sticks the order loop (see watchdogTick)
  shopDataTimer = setInterval(fetchShopData, 600000);  // idle fallback: every 10 min
}

function restartAgent() {
  if (pollTimer) clearInterval(pollTimer);
  startAgent();
}

// Pull the shop's name/slug and its full job history from the cloud —
// the same endpoint the web admin dashboard uses (x-shop-key === the shop's
// own api_key, which is exactly what's stored as agentKey here). This is
// what backfills "old prints" and the shop name, which the in-memory
// `stats.recentJobs` alone can't show after an app restart.
async function fetchShopData() {
  const agentKey = store.get('agentKey');
  if (!agentKey) return;

  try {
    const fetch = (await getFetch());
    const res = await fetch(`${CLOUD_URL}/api/admin/jobs`, {
      headers: { 'x-shop-key': agentKey },
      timeout: 20000,
    });
    if (!res.ok) return; // don't clobber existing data on a transient error

    const data = await res.json();
    stats.shopName = data.shopName || null;
    stats.shopSlug = data.shopSlug || null;

    const cloudJobs = (data.jobs || []).map(j => ({
      code: j.code,
      filename: j.filename,
      colorMode: j.colorMode,
      copies: j.copies,
      duplex: j.duplex,
      pages: j.pages,
      amount: j.amount,
      status: j.status === 'printed' ? 'printed' : (j.status === 'printing' ? 'printing' : (j.printError ? 'failed' : j.status)),
      startedAt: j.createdAt,
      printedAt: j.printedAt,
      error: j.printError || null,
    }));

    mergeJobHistory(cloudJobs);
    recomputeTodayStats(cloudJobs);
    broadcastStats();
  } catch {
    // Non-fatal — local session history still works even if this fetch fails.
  }
}

// jobsToday/revenueToday used to be incremented locally in handleJob(), but
// that never actually worked: /api/agent/pending doesn't send a job's
// amount, so jobRecord.amount was hardcoded to 0 and revenue never moved.
// Deriving both straight from the cloud's job list (which does carry
// amount) is simpler and self-corrects on every 30s poll instead of drifting.
function recomputeTodayStats(cloudJobs) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  let jobsToday = 0;
  let revenueToday = 0;
  for (const j of cloudJobs) {
    const when = j.printedAt ? new Date(j.printedAt) : (j.startedAt ? new Date(j.startedAt) : null);
    if (j.status === 'printed' && when && when >= startOfToday) {
      jobsToday++;
      revenueToday += j.amount || 0;
    }
  }
  stats.jobsToday = jobsToday;
  stats.revenueToday = revenueToday;
}

// Merge cloud history with the in-memory list. The in-memory list still
// wins for a job that's actively "printing" right now (the cloud only
// reflects it once the agent posts a final result), everything else is
// taken from the cloud since it's the durable source of truth.
function mergeJobHistory(cloudJobs) {
  const byCode = new Map();
  for (const j of cloudJobs) byCode.set(j.code, j);
  for (const local of stats.recentJobs) {
    if (local.status === 'printing' && !byCode.has(local.code)) {
      byCode.set(local.code, local);
    }
  }
  stats.recentJobs = Array.from(byCode.values())
    .sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0))
    .slice(0, 50);
}

// What this PC can print, from Windows: colour and double-sided. The server uses it so customers are
// only offered options the shop can print (the owner can still change it in the shop portal).
// color: the printer that gets colour orders can print colour. duplex: every printer this PC uses
// for B&W and colour can print both sides. null = Windows could not tell (the option stays offered).
async function printerCaps() {
  try {
    const names = [...new Set([printerFor({ kind: 'bw' }), printerFor({ kind: 'color' })])];
    const infos = await Promise.all(names.map(n => queryPrinterInfo(n).catch(() => null)));
    const colorInfo = infos[names.indexOf(printerFor({ kind: 'color' }))];
    const color = colorInfo && colorInfo.known ? colorInfo.color : null;
    const dup = infos.map(i => (i && i.known ? i.duplex : null));
    const duplex = dup.some(v => v === false) ? false : dup.every(v => v === true) ? true : null;
    // papers: Legal and A3 when the printer that gets B&W orders lists them (Windows paper names), so the
    // shop can offer those sizes (server 2026-12-29+, print additions build 2).
    const main = infos[names.indexOf(printerFor({ kind: 'bw' }))];
    const papers = [];
    if (main && main.known && Array.isArray(main.papers)) {
      if (main.papers.some(n => /^legal\b/i.test(String(n).trim()))) papers.push('legal');
      if (main.papers.some(n => /^a3\b/i.test(String(n).trim()))) papers.push('a3');
    }
    // glossy: a photo printer is set up for glossy-paper orders (PC Pro), so they print without waiting.
    return { color: color === true || color === false ? color : null, duplex, glossy: !!(printerRouting && store.get('printerPhoto')), papers, scanner: await scannerInfo() };
  } catch { return null; }
}

async function heartbeat() {
  const agentKey = store.get('agentKey');
  if (!agentKey) return;

  try {
    const fetch = (await getFetch());
    const body = { printerName: store.get('printerName') || 'DocuFast Printer', printerId, caps: await printerCaps() };
    const res = await fetch(`${CLOUD_URL}/api/agent/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agent-key': agentKey,
        'x-machine-id': machineId,
        'x-machine-name': os.hostname(),
        'x-push-state': String(stats.push || 'off'),
        'x-push-reason': String(stats.pushReason || '').replace(/[^\x20-\x7E]/g, '').slice(0, 200),
        'x-agent-version': app.getVersion(),
        'x-printer-state': String((stats.printer && stats.printer.state) || 'unknown'),
      },
      body: JSON.stringify(body),
      timeout: 15000,
    });
    if (res.ok) {
      const data = await res.json();
      if (data.printerId) printerId = data.printerId;
      stats.connected = true;
      stats.duplicateKey = false;
      // The server says paid orders are waiting for this shop: make sure we're fetching them.
      if (data.waiting > 0 && !store.get('paused')) {
        if (!isPolling) pollOnce();
        else if (pollIsStuck()) releaseStuckPoll('heartbeat reports waiting orders');
      }
    } else if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      handleDuplicateKey(data.message);
    } else {
      stats.connected = false;
    }
  } catch {
    stats.connected = false;
  }
  updateTrayMenu();
  broadcastStats();
}

// A second computer using this shop's key gets here. Rather than just
// showing "Disconnected" (which looks like a normal network hiccup and
// invites someone to just leave it running), this is a distinct, sticky
// state: polling stops entirely — printing jobs from two unrelated
// computers using the same key is a worse outcome than printing nothing —
// and a one-time desktop notification explains why, so whoever's at this
// PC actually sees it instead of it silently doing nothing in the tray.
let duplicateKeyNotified = false;
function handleDuplicateKey(message) {
  stats.connected = false;
  stats.duplicateKey = true;
  stats.duplicateMessage = message || 'This shop key is already active on another computer.';
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (pushHandle) { pushHandle.stop(); pushHandle = null; stats.push = 'off'; }
  agentRunning = false;

  if (!duplicateKeyNotified) {
    duplicateKeyNotified = true;
    new Notification({
      title: 'DocuFast Agent — Duplicate Key',
      body: 'This shop key is already active on another computer. This agent has stopped to avoid double-printing jobs.',
    }).show();
  }
}

let pollStartedAt = 0;
let isPolling = false; // guards against overlapping poll cycles (see below)
let pollCycle = 0;      // id of the cycle that currently holds the lock
let pollPhase = 'idle'; // 'network' while talking to the server, 'printing' while a job prints
const inProgress = new Set(); // job codes being printed right now: never start the same one twice
const NETWORK_STUCK_MS = 45 * 1000;   // a server check can't legitimately take this long (requests time out at 20s)
const PRINTING_STUCK_MS = 4 * 60 * 1000; // a print that has not finished by now is left to its own timeout

// Releases the lock from a cycle that is stuck, so new orders keep flowing. Safe because a
// released cycle can no longer clear the lock of a newer one (cycle ids) and a job that is
// still printing is never started again (inProgress).
function releaseStuckPoll(reason) {
  logPrint(`WATCHDOG: ${reason} - starting a fresh check`);
  pollCycle++;
  isPolling = false;
  pollPhase = 'idle';
  pollOnce();
}
function pollIsStuck() {
  if (!isPolling) return false;
  const age = Date.now() - pollStartedAt;
  return (pollPhase === 'printing' ? age > PRINTING_STUCK_MS : age > NETWORK_STUCK_MS);
}
// Runs every 15s, independent of push and of the poll timer.
function watchdogTick() {
  if (!agentRunning || stats.duplicateKey) return;
  if (pollIsStuck()) return releaseStuckPoll(`check stuck for ${Math.round((Date.now() - pollStartedAt) / 1000)}s (${pollPhase})`);
  // The poll timer itself could die (sleep/resume, timer drift): if no check has finished
  // for well over its interval, run one now.
  const every = stats.push === 'connected' ? PUSH_FALLBACK_POLL_MS : (store.get('pollMs') || 10000);
  const last = stats.lastPoll ? Date.parse(stats.lastPoll) : 0;
  if (!isPolling && Date.now() - last > every * 2 + 15000) { logPrint('WATCHDOG: no check for too long - checking now'); pollOnce(); }
}

async function pollOnce() {
  // Without this guard, a print job that takes longer than the poll
  // interval (very normal for multi-page documents) would let the next
  // setInterval tick start a SECOND pollOnce() while the first is still
  // printing. The cloud hasn't marked that job "printed" yet at that point,
  // so the second cycle could see it as still pending and print it again —
  // a customer getting two physical copies of something they paid for once.
  if (pollIsStuck()) { logPrint('WATCHDOG: previous check stuck, releasing it'); pollCycle++; isPolling = false; }
  if (isPolling) return;
  isPolling = true; pollStartedAt = Date.now();
  const myCycle = ++pollCycle;
  pollPhase = 'network';

  const agentKey = store.get('agentKey');
  if (!agentKey) { isPolling = false; pollPhase = 'idle'; return; }

  try {
    const fetch = (await getFetch());
    const headers = { 'x-agent-key': agentKey, 'x-machine-id': machineId };
    if (printerId) headers['x-printer-id'] = printerId;

    // A timeout is essential: on a half-dead wifi/router connection a request with no timeout can
    // wait forever, which froze this loop (isPolling stayed true) until the app was restarted.
    const res = await fetch(`${CLOUD_URL}/api/agent/pending`, { headers, timeout: 20000 });
    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      handleDuplicateKey(data.message);
      return;
    }
    if (!res.ok) { stats.connected = false; updateTrayMenu(); return; }

    const data = await res.json();
    stats.connected = true;
    if (data.scanRequest) handleScanRequest(data.scanRequest);   // not awaited: printing goes on meanwhile
    // Shop timing from DF Shop: open, paused (new orders wait), on a break or closed. Shown on the dashboard.
    if (data.shopState !== undefined) stats.shopState = data.shopState || null;
    if (typeof data.printerRouting === 'boolean' && data.printerRouting !== printerRouting) { printerRouting = data.printerRouting; stats.printerRouting = printerRouting; heartbeat(); }
    // Paid glossy-paper orders waiting until the shop loads glossy paper (no photo printer set up).
    stats.glossyWaiting = Array.isArray(data.glossyWaiting) ? data.glossyWaiting.slice(0, 20) : [];
    // Printed orders to bind or laminate (server 2026-12-29+). Shown on Home with a Ready button.
    stats.toFinish = Array.isArray(data.toFinish) ? data.toFinish.slice(0, 20) : [];
    // Print additions build 2: orders waiting for bond / Legal / A3 paper, and back sides waiting for staff to
    // turn the printed fronts (both sides by hand). Shown on Home with a button each.
    stats.paperWaiting = Array.isArray(data.paperWaiting) ? data.paperWaiting.slice(0, 20) : [];
    stats.turnWaiting = Array.isArray(data.turnWaiting) ? data.turnWaiting.slice(0, 20) : [];
    for (const g of stats.paperWaiting) {
      if (!glossyNotified.has(g.code)) { glossyNotified.add(g.code); notify(`DocuFast — Load ${PAPER_NAME[g.paper] || 'special'} paper`, `Order ${g.code} (${g.filename}) is paid for ${PAPER_NAME[g.paper] || 'special'} paper. Load it, then press Paper loaded in DocuFast.`); }
    }
    for (const t of stats.turnWaiting) {
      if (t.frontPrinted && !glossyNotified.has('turn:' + t.code)) { glossyNotified.add('turn:' + t.code); notify('DocuFast — Turn the sheets', `The front sides of ${t.filename} have printed. Put the sheets back in the tray to print on the blank side, then press Print back sides in DocuFast.`); }
    }
    for (const g of stats.glossyWaiting) {
      if (!glossyNotified.has(g.code)) { glossyNotified.add(g.code); notify('DocuFast — Load GLOSSY photo paper', `Order ${g.code} (${g.filename}) is paid for glossy photo paper. Load glossy paper, then press Print in DocuFast.`); }
    }
    stats.pending = data.jobs.length;
    stats.lastPoll = new Date().toISOString();
    updateTrayMenu();

    // Paused (paper out, printer being fixed...): stay connected and keep
    // counting pending jobs, but don't start any print until resumed.
    if (!store.get('paused')) {
      const todo = data.jobs.filter(j => !inProgress.has(j.code));
      for (let i = 0; i < todo.length; i++) {
        if (myCycle !== pollCycle) break; // the watchdog started a newer cycle; let it carry on
        prefetchJob(todo[i + 1]); // download the next file while this one prints
        pollPhase = 'printing'; pollStartedAt = Date.now();
        await handleJob(todo[i], CLOUD_URL, agentKey);
        pollPhase = 'network';
      }
    }
  } catch {
    stats.connected = false;
    updateTrayMenu();
  } finally {
    // Only the cycle that still owns the lock may release it (a stuck cycle the watchdog
    // replaced must not unlock the newer one).
    if (myCycle === pollCycle) { isPolling = false; pollPhase = 'idle'; prefetched.clear(); }
  }
  broadcastStats();
  // A wake-up arrived while we were busy printing: check again right away.
  if (wakePending) { wakePending = false; pollOnce(); }
}

// Remember the last jobs this PC printed. If the "printed" report to the
// cloud fails (wifi blip), the job comes back on the next poll — without
// this the agent would print it AGAIN and the customer gets two copies.
function rememberPrinted(code) {
  const list = store.get('printedCodes') || [];
  if (!list.includes(code)) { list.push(code); store.set('printedCodes', list.slice(-200)); }
}


function forgetPrinted(code) {
  const list = store.get('printedCodes') || [];
  if (list.includes(code)) store.set('printedCodes', list.filter(c => c !== code));
}

// ---- File types ----
// The web app lets customers upload PDF, images AND Word files, but
// SumatraPDF only prints PDFs and images. A .docx handed straight to it
// either does nothing or prints junk, while the customer has already paid.
// Word files are converted to PDF first (Microsoft Word if installed, else
// LibreOffice); if neither exists the job fails with a message that says so.
const SUMATRA_TYPES = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.bmp', '.gif', '.tif', '.tiff', '.webp']);
const WORD_TYPES = new Set(['.doc', '.docx', '.rtf', '.odt']);

function runProc(cmd, args, timeoutMs, env) {
  return new Promise(resolve => {
    require('child_process').execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, env: env || process.env }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

async function makePrintable(filePath, ext, buffer) {
  const e = (ext || '').toLowerCase();
  if (e === '.pdf' && buffer && buffer.slice(0, 1024).toString('latin1').indexOf('%PDF') === -1) {
    const head = buffer.slice(0, 60).toString('utf8').replace(/\s+/g, ' ');
    throw new Error(`Downloaded file is not a valid PDF (starts with "${head}"). The upload may have expired — ask the customer to upload again.`);
  }
  if (SUMATRA_TYPES.has(e)) return filePath;
  if (!WORD_TYPES.has(e)) throw new Error(`Unsupported file type "${e}" — cannot print this automatically.`);

  const out = filePath.replace(/\.[^.]+$/, '') + '-converted.pdf';
  try { fs.unlinkSync(out); } catch { /* none */ }

  // 1) Microsoft Word, if installed (best fidelity)
  const wordScript = [
    "$ErrorActionPreference='Stop'",
    '$w = New-Object -ComObject Word.Application',
    '$w.Visible = $false; $w.DisplayAlerts = 0',
    'try { $d = $w.Documents.Open($env:DF_IN, $false, $true); $d.ExportAsFixedFormat($env:DF_OUT, 17); $d.Close($false) } finally { $w.Quit() }',
  ].join('\n');
  const env = { ...process.env, DF_IN: filePath, DF_OUT: out };
  let r = await runProc('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(wordScript, 'utf16le').toString('base64')], 90000, env);
  if (!r.err && fs.existsSync(out)) { logPrint(`  converted ${e} -> PDF with Microsoft Word`); return out; }
  logPrint(`  Word conversion unavailable: ${(r.stderr || (r.err && r.err.message) || '').trim().slice(0, 160)}`);

  // 2) LibreOffice
  const lo = [
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
  ].find(p => fs.existsSync(p));
  if (lo) {
    r = await runProc(lo, ['--headless', '--convert-to', 'pdf', '--outdir', path.dirname(filePath), filePath], 120000);
    const produced = filePath.replace(/\.[^.]+$/, '') + '.pdf';
    if (fs.existsSync(produced)) { logPrint(`  converted ${e} -> PDF with LibreOffice`); return produced; }
  }
  throw new Error('This is a Word file and this PC has neither Microsoft Word nor LibreOffice to convert it. Install LibreOffice (free) on the shop PC, or ask the customer to upload a PDF.');
}

const IMAGE_TYPES = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.gif', '.webp', '.tif', '.tiff']);
function isImageExt(ext) { return IMAGE_TYPES.has((ext || '').toLowerCase()); }

// Prints a photo/scan through Windows' normal print pipeline (the same one
// Chrome uses). SumatraPDF sizes an image from its pixel size and DPI
// metadata, which on some printers/drivers gives a small clipped patch of
// the picture instead of the whole page. Here the image is simply laid out
// to fill the paper, centred and scaled to fit, and the driver gets a normal
// page-sized job.
async function printImageWindows(filePath, copies, colorMode, duplex, printerName = store.get('printerName')) {
  const htmlPath = filePath + '.print.html';
  const mimeOk = path.extname(filePath).toLowerCase();
  const paper = store.get('paperSize');
  const pageSize = ['A3', 'A4', 'A5', 'Legal', 'Letter'].find(n => n.toLowerCase() === String(paper).toLowerCase()) || 'A4';
  const scaling = store.get('scaling');
  const fitCss = scaling === 'noscale' ? 'object-fit:none' : scaling === 'shrink' ? 'object-fit:scale-down' : 'object-fit:contain';

  fs.writeFileSync(htmlPath,
    '<!doctype html><meta charset="utf-8"><style>' +
    `@page{size:${pageSize};margin:0}html,body{margin:0;padding:0;width:100%;height:100%;background:#fff}` +
    `img{display:block;width:100vw;height:100vh;${fitCss}}</style>` +
    `<img id="i" src="${url.pathToFileURL(filePath).href}">`);

  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await win.loadFile(htmlPath);
    const dims = await win.webContents.executeJavaScript(
      'new Promise(r=>{const i=document.getElementById("i");const f=()=>r([i.naturalWidth,i.naturalHeight]);(i.complete&&i.naturalWidth)?f():(i.onload=f,i.onerror=()=>r([0,0]))})');
    if (!dims[0]) throw new Error('The image could not be opened (damaged or unsupported picture file).');

    const orientation = store.get('orientation');
    const landscape = orientation === 'landscape' || (orientation !== 'portrait' && dims[0] > dims[1]);
    const color = store.get('safePrint') ? true : (store.get('colorPolicy') === 'bw' ? false : store.get('colorPolicy') === 'color' ? true : colorMode === 'color');
    const wantDuplex = !store.get('safePrint') && duplex && store.get('duplexPolicy') !== 'never';
    const opts = {
      silent: true, printBackground: true, color, landscape,
      copies: Math.max(1, parseInt(copies, 10) || 1),
      margins: { marginType: 'none' },
      pageSize,
      duplexMode: wantDuplex ? (store.get('duplexEdge') === 'short' ? 'shortEdge' : 'longEdge') : 'simplex',
    };
    if (printerName) opts.deviceName = printerName;
    logPrint(`PRINT IMAGE ${path.basename(filePath)} ${dims[0]}x${dims[1]}px via Windows print | printer="${printerName || '(Windows default)'}" | ${JSON.stringify({ ...opts, margins: undefined, deviceName: undefined })}`);

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Image print timed out - printer may be offline or the queue is stuck.')), (store.get('printTimeoutSec') || 90) * 1000);
      win.webContents.print(opts, (ok, reason) => {
        clearTimeout(t);
        logPrint(`  -> image print ${ok ? 'sent to spooler' : 'FAILED: ' + reason}`);
        ok ? resolve() : reject(new Error(`Windows print failed: ${reason || 'unknown reason'}`));
      });
    });
  } finally {
    if (!win.isDestroyed()) win.destroy();
    fs.unlink(htmlPath, () => {});
  }
}

async function postResult(cloudUrl, agentKey, code, body, tries = 4) {
  const fetch = (await getFetch());
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${cloudUrl}/api/agent/${code}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agent-key': agentKey, 'x-machine-id': machineId },
        body: JSON.stringify(body),
        timeout: 15000,
      });
      if (r.ok) return true;
    } catch { /* retry below */ }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return false;
}

// Each try is capped at 25s (60s before, so a stuck lookup cost a full minute per try). From the
// second try on, a file link on another DocuFast address is fetched from CLOUD_URL instead: the
// PC is already talking to that host, so a slow or failing address lookup can't block the print.
function sameHostLink(link) {
  try {
    const u = new URL(link), c = new URL(CLOUD_URL);
    if (u.pathname.startsWith('/api/files/') && u.host !== c.host) { u.protocol = c.protocol; u.host = c.host; return u.toString(); }
  } catch { /* leave it as it is */ }
  return link;
}
async function downloadWithRetry(fetch, blobUrl, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const link = i === 0 ? blobUrl : sameHostLink(blobUrl);
      const r = await fetch(link, { timeout: 25000 });
      if (!r.ok) throw new Error(`Download failed (HTTP ${r.status})`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { lastErr = e; logPrint(`  download try ${i + 1} failed: ${String(e.message).slice(0, 160)}`); await new Promise(r => setTimeout(r, 1000)); }
  }
  throw lastErr;
}

function notify(title, body) {
  if (!store.get('notifications')) return;
  try { new Notification({ title, body, icon: assetPath('icon.ico') }).show(); } catch { /* ignore */ }
}

// Asks Windows whether the printer can actually print right now. Returns null when it is fine or
// when Windows cannot tell (never blocks on a guess), otherwise a plain-English problem.
async function printerProblem(printerName) {
  const h = await checkPrinter(printerName);
  setPrinterHealth(h);
  if (h.state === 'offline' || h.state === 'error') return h.state === 'offline' ? `offline: ${h.detail}` : h.label.toLowerCase();
  return null;
}

// Same check for a second printer (PC Pro): does not change the main printer's status on screen.
async function otherPrinterProblem(printerName) {
  const h = await checkPrinter(printerName);
  if (h.state === 'offline' || h.state === 'error') return h.state === 'offline' ? `offline: ${h.detail}` : h.label.toLowerCase();
  return null;
}

// Keeps stats.printer fresh, tells the shop once when the printer goes bad and once when it recovers.
let lastPrinterState = 'unknown';
function setPrinterHealth(h) {
  stats.printer = { state: h.state, label: h.label, detail: h.detail, queued: h.queued || 0, stuck: h.stuck || 0, checkedAt: new Date().toISOString() };
  if (h.state !== lastPrinterState) {
    const was = lastPrinterState; lastPrinterState = h.state;
    if ((h.state === 'offline' || h.state === 'error') && stats.account) notify('DocuFast — Printer problem', h.detail);
    else if (h.state === 'ready' && (was === 'offline' || was === 'error')) notify('DocuFast — Printer is back', 'The printer is ready again.');
    updateTrayMenu();
    heartbeat();
  }
  broadcastStats();
}
let printerMonitorBusy = false;
async function monitorPrinter() {
  if (printerMonitorBusy || process.platform !== 'win32') return;
  printerMonitorBusy = true;
  try { setPrinterHealth(await checkPrinter(store.get('printerName'))); } catch { /* keep the last state */ } finally { printerMonitorBusy = false; }
}

// Fetches a job's file ahead of time while the previous one is still printing.
const prefetched = new Map();
function prefetchJob(job) {
  if (!job || !job.blobUrl || prefetched.has(job.code) || (store.get('printedCodes') || []).includes(job.code)) return;
  const p = (async () => { const f = (await getFetch()); return downloadWithRetry(f, job.blobUrl); })();
  p.catch(() => {}); // a failure is handled when the job itself starts
  prefetched.set(job.code, p);
}

// ---- Several printers (PC Pro) ----
// The server says whether the shop's plan allows a printer for each kind of order, and tags every
// order 'bw', 'color' or 'photo' (passport photo sheets, photo collages). A kind with no printer
// chosen, or a plan with one printer, uses the main printer.
let printerRouting = false;
const routing = require('./printerRouting');
const { orderKind } = routing;
const printerFor = (job) => routing.printerFor(job, {
  printerName: store.get('printerName'), printerBw: store.get('printerBw'),
  printerColor: store.get('printerColor'), printerPhoto: store.get('printerPhoto'),
}, printerRouting);

async function handleJob(job, cloudUrl, agentKey) {
  if (inProgress.has(job.code)) return;
  inProgress.add(job.code);
  try { return await handleJobInner(job, cloudUrl, agentKey); } finally { inProgress.delete(job.code); }
}

async function handleJobInner(job, cloudUrl, agentKey) {
  const fetch = (await getFetch());

  // Already printed on this PC, the cloud just never got the report.
  if ((store.get('printedCodes') || []).includes(job.code)) {
    logPrint(`SKIP ${job.code}: already printed here, re-sending the "printed" report only`);
    await postResult(cloudUrl, agentKey, job.code, { success: true });
    fetchShopData();
    return;
  }

  // A payment came through and a print is about to start — this is exactly
  // the moment worth a fresh heartbeat, rather than waiting on the 3-minute
  // idle fallback above.
  heartbeat();

  const ext = path.extname(job.filename) || '.pdf';
  const tempPath = path.join(os.tmpdir(), `docufast-${job.code}${ext}`);
  const target = printerFor(job);            // '' = Windows default printer
  const isMain = target === (store.get('printerName') || '');

  const jobRecord = {
    code: job.code,
    filename: job.filename,
    colorMode: job.colorMode,
    copies: job.copies,
    duplex: job.duplex,
    pages: job.pages,
    amount: job.amount || 0,
    printer: printerRouting ? (target || 'Windows default printer') : null,   // shown in Orders (PC Pro)
    status: 'printing',
    startedAt: new Date().toISOString(),
    printedAt: null,
    error: null,
  };

  addJobToHistory(jobRecord);
  broadcastStats();

  let printablePath = null;
  try {
    // Do not spend the customer's paper or time if the printer cannot print: the job is held and
    // the server tries it again automatically after the shop has fixed the printer.
    // Speed: the printer check (a slow Windows PowerShell call) used to run BEFORE the download.
    // The background monitor checks the printer every 15s, so a fresh "ready" result is reused;
    // otherwise the check runs at the same time as the download instead of before it.
    const t0 = Date.now();
    const cached = stats.printer;
    const fresh = cached && cached.checkedAt && Date.now() - Date.parse(cached.checkedAt) < 30000;
    // The background monitor watches the main printer; another printer is checked for this order.
    const checkP = isMain && fresh && (cached.state === 'ready' || cached.state === 'unknown')
      ? Promise.resolve(null)
      : (isMain ? printerProblem(target) : otherPrinterProblem(target));
    const pre = prefetched.get(job.code); prefetched.delete(job.code);
    const downloadP = pre ? pre.catch(() => downloadWithRetry(fetch, job.blobUrl)) : downloadWithRetry(fetch, job.blobUrl);
    downloadP.catch(() => {});
    const problem = await checkP;
    if (problem) throw new Error(`The printer is ${problem}. It will print automatically once that is fixed.`);
    const buffer = await downloadP;
    const tReady = Date.now();
    fs.writeFileSync(tempPath, buffer);
    logPrint(`JOB ${job.code} "${job.filename}" ${buffer.length} bytes, attempt ${job.attempt || 1}, copies=${job.copies} color=${job.colorMode} duplex=${job.duplex} kind=${orderKind(job)} printer="${target || '(Windows default)'}"${printerRouting ? '' : ' (one printer on this plan)'}`);

    printablePath = await makePrintable(tempPath, ext, buffer);
    if (isImageExt(ext) && store.get('imageEngine') !== 'sumatra' && !/^\.tiff?$/i.test(ext)) {
      await printImageWindows(printablePath, job.copies, job.colorMode, job.duplex, target);
    } else {
      await printFile(printablePath, job.copies, job.colorMode, job.duplex, job.exactSize, target, job.paper);
    }
    const tSent = Date.now();
    const stuck = await stuckAfterSend(target);
    if (stuck) { if (isMain) monitorPrinter(); throw new Error(`The printer is ${stuck}. It will print automatically once the printer is fixed.`); }
    const tChecked = Date.now();
    rememberPrinted(job.code);
    // The job is now with Windows. If the printer reports a fault shortly after, tell the shop.
    setTimeout(async () => {
      const late = isMain ? await printerProblem(target) : await otherPrinterProblem(target);
      if (late) notify('DocuFast — Check the printer', `${job.filename} was sent, but ${isMain ? 'the printer' : `"${target}"`} is ${late}. Please check it.`);
    }, 20000);

    const reported = await postResult(cloudUrl, agentKey, job.code, { success: true });
    const s1 = (a, b) => ((b - a) / 1000).toFixed(1) + 's';
    logPrint(`TIMING ${job.code}: check+download ${s1(t0, tReady)}, prepare+send to printer ${s1(tReady, tSent)}, queue check ${s1(tSent, tChecked)}, report ${s1(tChecked, Date.now())}, total ${s1(t0, Date.now())}`);
    if (!reported) logPrint(`  -> printed ${job.code} but could not report it to the server yet; it will be re-reported on the next poll`);
    else forgetPrinted(job.code); // server knows now; keeps the guard from blocking a later Reprint

    jobRecord.status = 'printed';
    jobRecord.printedAt = new Date().toISOString();
    stats.pending = Math.max(0, stats.pending - 1);
    fetchShopData(); // pulls the real amount + updates jobsToday/revenueToday right away
    heartbeat();
    notify('DocuFast — Printed', `${job.filename} printed successfully`);
  } catch (err) {
    jobRecord.status = 'failed';
    jobRecord.error = err.message;
    logPrint(`FAILED ${job.code}: ${err.message}`);
    // The server now holds a failed job until the shop presses Retry, so a
    // broken printer can't loop on the same file.
    await postResult(cloudUrl, agentKey, job.code, { success: false, error: err.message }, 2);
    heartbeat();
    notify('DocuFast — Print Failed', `${job.filename}: ${err.message}`);
  } finally {
    fs.unlink(tempPath, () => {});
    if (printablePath && printablePath !== tempPath) fs.unlink(printablePath, () => {});
    updateJobInHistory(jobRecord);
    broadcastStats();
  }
}

// Tries the shop's saved Sumatra path first, then falls back to common
// install locations. The hardcoded default (a specific "ADMIN" user's
// AppData folder, set in the store schema above) only ever worked on the
// one PC it was written for — on any shop PC with a different Windows
// username, fs.existsSync() on that path is always false, silently
// downgrading every job to the far less reliable shell-verb print path.
function resolveSumatraPath() {
  const stored = store.get('sumatraPath');
  if (stored && fs.existsSync(stored)) return stored;

  const candidates = [
    pcReady.bundledSumatra(app.isPackaged ? path.join(process.resourcesPath, 'assets') : path.join(__dirname, '..', 'assets')),  // shipped inside the installer
    pcReady.downloadedSumatra(app.getPath('userData')),                                                                       // fetched on first run
    path.join(os.homedir(), 'AppData', 'Local', 'SumatraPDF', 'SumatraPDF.exe'),
    'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    'C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe',
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

// ---- Print log ----
// "It printed a tiny block and ejected" is impossible to diagnose without
// knowing exactly what was sent to the printer. Every print appends a few
// lines here: the printer + driver, the exact SumatraPDF settings, and the
// exit code. Rotates at ~1MB so it can never grow without bound.
function getLogDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function logPrint(message) {
  try {
    const dir = getLogDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'print.log');
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, path.join(dir, 'print.old.log'));
    } catch { /* log file doesn't exist yet */ }
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${message}\n`);
  } catch { /* logging must never be able to break printing */ }
}

// ---- Printer capability lookup ----
// Different printers have very different drivers. Forcing a setting the
// driver doesn't support (duplex on a single-sided printer, colour on a
// mono one) is harmless on well-behaved drivers but makes cheap host-based /
// GDI-only drivers produce garbage — typically a small block in a corner,
// then the page ejects. So we ask Windows what this printer actually
// supports and only send settings it can honour.
const UNKNOWN_PRINTER = { known: false, name: null, driver: null, color: null, duplex: null, papers: [] };
const printerInfoCache = new Map(); // printerName ('' = Windows default) -> { at, info }
const PRINTER_INFO_TTL_MS = 10 * 60 * 1000;

function queryPrinterInfo(printerName) {
  const cached = printerInfoCache.get(printerName);
  if (cached && Date.now() - cached.at < PRINTER_INFO_TTL_MS) return Promise.resolve(cached.info);

  return new Promise(resolve => {
    const { execFile } = require('child_process');
    // Passed via -EncodedCommand and an env var so printer names with quotes
    // or spaces can never break the script.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$all = Get-CimInstance Win32_Printer',
      "if ($env:DF_PRINTER) { $p = $all | Where-Object { $_.Name -eq $env:DF_PRINTER } | Select-Object -First 1 }",
      'else { $p = $all | Where-Object { $_.Default } | Select-Object -First 1 }',
      "if ($p) { @{ name = $p.Name; driver = $p.DriverName; caps = @($p.Capabilities); papers = @($p.PrinterPaperNames) } | ConvertTo-Json -Compress } else { '{}' }",
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 8000, env: { ...process.env, DF_PRINTER: printerName || '' } },
      (err, stdout) => {
        let info = UNKNOWN_PRINTER;
        if (!err) {
          try {
            const raw = JSON.parse(String(stdout).trim() || '{}');
            const list = v => (Array.isArray(v) ? v : [v]);
            const caps = list(raw.caps).filter(x => typeof x === 'number');
            const papers = list(raw.papers).filter(x => typeof x === 'string');
            info = {
              known: !!raw.name,
              name: raw.name || null,
              driver: raw.driver || null,
              // Win32_Printer.Capabilities: 2 = Color, 3 = Duplex. An empty
              // list means the driver didn't say — null ("unknown"), not
              // false ("unsupported").
              color: caps.length ? caps.includes(2) : null,
              duplex: caps.length ? caps.includes(3) : null,
              papers,
            };
          } catch { /* unparseable output — treat as unknown */ }
        }
        printerInfoCache.set(printerName, { at: Date.now(), info });
        resolve(info);
      }
    );
  });
}

// Builds the SumatraPDF -print-settings string for THIS printer, from the
// shop's Print preferences plus what the customer chose.
//  - 'fit' (default) scales every page to the printable area — this is what
//    stops pages coming out as a small block on odd drivers.
//  - Colour/duplex are only sent when the printer isn't known to lack them.
//  - Paper size is only forced when the shop picked one; 'auto' leaves the
//    printer's own default alone.
//  - Safe mode sends nothing but copies + scaling.
async function buildPrintSettings({ printerName, copies, colorMode, duplex, exact, orderPaper }) {
  const info = await queryPrinterInfo(printerName);
  const parts = [`${Math.max(1, parseInt(copies, 10) || 1)}x`];
  const notes = [];

  // Exact-size jobs (ID card / passport copy sheets) must print at 100% so the
  // cards come out at real size, whatever the shop's usual scaling is.
  parts.push(exact ? 'noscale' : (store.get('scaling') || 'fit'));

  if (store.get('safePrint')) {
    notes.push('safe print mode on: only copies + scaling sent');
    return { settings: parts.join(','), info, notes };
  }

  const orientation = store.get('orientation');
  if (orientation === 'portrait' || orientation === 'landscape') parts.push(orientation);

  const policy = store.get('colorPolicy');
  const effectiveColor = policy === 'bw' ? 'bw' : policy === 'color' ? 'color' : colorMode;
  if (effectiveColor === 'color') {
    if (info.color === false) notes.push('printer reports no colour support, colour flag skipped');
    else parts.push('color');
  } else {
    parts.push('monochrome');
  }

  const wantDuplex = duplex && store.get('duplexPolicy') !== 'never';
  if (duplex && !wantDuplex) notes.push('duplex disabled in settings, printing single-sided');
  if (wantDuplex) {
    if (info.duplex === false) notes.push('printer reports no duplex support, printing single-sided');
    else parts.push(store.get('duplexEdge') === 'short' ? 'duplexshort' : 'duplexlong');
  }

  // A Legal or A3 order prints on that paper, whatever the shop's usual paper size setting is.
  const paper = orderPaper === 'legal' ? 'legal' : orderPaper === 'a3' ? 'A3' : store.get('paperSize');
  if (orderPaper === 'legal' || orderPaper === 'a3') notes.push(`order paper: ${paper}`);
  if (paper && paper !== 'auto') {
    const listed = info.papers.length === 0 ||
      info.papers.some(n => n.toUpperCase().startsWith(paper.toUpperCase()));
    if (listed) parts.push(`paper=${paper}`);
    else notes.push(`printer doesn't list ${paper}, paper size left to the printer default`);
  }

  const bin = store.get('trayBin');
  if (bin > 0) parts.push(`bin=${bin}`);

  return { settings: parts.join(','), info, notes };
}

async function printFile(filePath, copies, colorMode, duplex, exact, printerName = store.get('printerName'), orderPaper = null) {
  const sumatraPath = resolveSumatraPath();

  let settings = null;
  if (sumatraPath) {
    const built = await buildPrintSettings({ printerName, copies, colorMode, duplex, exact, orderPaper });
    settings = built.settings;
    logPrint(
      `PRINT ${path.basename(filePath)} | printer="${printerName || '(Windows default)'}"` +
      ` resolved="${built.info.name || '?'}" driver="${built.info.driver || '?'}"` +
      ` | colorSupport=${built.info.color} duplexSupport=${built.info.duplex}` +
      ` | paperNames=${built.info.papers.slice(0, 6).join('/') || '?'}` +
      ` | settings="${settings}"` +
      (built.notes.length ? ` | notes: ${built.notes.join('; ')}` : '')
    );
  } else {
    logPrint(`PRINT ${path.basename(filePath)} | SumatraPDF not found, using the Windows shell print fallback (printer selection and options are NOT applied)`);
  }

  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const useSumatra = !!sumatraPath;
    let cmd, args;

    if (useSumatra) {
      cmd = sumatraPath;
      args = printerName
        ? [filePath, '-print-to', printerName, '-silent', '-print-settings', settings]
        : [filePath, '-print-to-default', '-silent', '-print-settings', settings];
    } else {
      // -Wait is essential: without it, PowerShell hands the file to the
      // registered "Print" handler and exits immediately, so this promise
      // used to resolve before anything had actually printed (or failed).
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-Command',
        `Start-Process -FilePath '${filePath.replace(/'/g, "''")}' -Verb Print -Wait`];
    }

    let stderr = '';
    let settled = false;
    const timeoutMs = (store.get('printTimeoutSec') || 90) * 1000;
    const child = spawn(cmd, args, { windowsHide: true });
    if (child.stderr) child.stderr.on('data', d => (stderr += d));

    // Safety ceiling for a genuinely stuck printer/spooler, NOT a
    // substitute for waiting on real completion (that's the bug this
    // replaces). A job progressing normally resolves via 'close' well
    // before this fires.
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      logPrint(`  -> TIMEOUT after ${timeoutMs / 1000}s (${path.basename(filePath)})`);
      reject(new Error(`Print process timed out after ${timeoutMs / 1000}s — printer may be offline or the queue is stuck.`));
    }, timeoutMs);

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      logPrint(`  -> FAILED TO START: ${err.message}`);
      reject(new Error(`Print process failed to start: ${err.message}`));
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      logPrint(`  -> exit code ${code}${stderr.trim() ? ` stderr: ${stderr.trim()}` : ''}`);
      if (code === 0 || code === null) {
        resolve(settings);
      } else {
        reject(new Error(`Printer process exited with code ${code}: ${stderr.trim() || '(no error output)'}`));
      }
    });
  });
}

// ---- Job history ----
function addJobToHistory(job) {
  // A retried/reprinted job comes back with the same code: replace its old row.
  stats.recentJobs = stats.recentJobs.filter(j => j.code !== job.code);
  stats.recentJobs.unshift({ ...job });
  if (stats.recentJobs.length > 50) stats.recentJobs.pop();
}

function updateJobInHistory(job) {
  const idx = stats.recentJobs.findIndex(j => j.code === job.code);
  if (idx !== -1) stats.recentJobs[idx] = { ...job };
}

function broadcastStats() {
  if (dashboardWindow && !dashboardWindow.isDestroyed()) {
    dashboardWindow.webContents.send('stats-update', { ...stats });
  }
}
