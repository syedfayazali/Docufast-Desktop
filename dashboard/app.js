// DocuFast desktop app — renderer. Talks to the main process only through window.docufast (preload bridge).

let currentStats = { recentJobs: [], jobsToday: 0, revenueToday: 0, pending: 0, connected: false, paused: false };
let currentTab = 'dashboard';
let dirty = false;
let savedConfig = {};
let plansInfo = null;

const $ = id => document.getElementById(id);
const val = id => $(id).value;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const PAGES = {
  dashboard: ['Home', 'Everything about your shop at a glance'],
  jobs: ['Orders', 'Every order this computer has printed or is waiting to print'],
  shop: ['Shop & earnings', 'Orders, reports, prices and plan for your shop'],
  setup: ['Printer & settings', 'Changes apply to the next order'],
  account: ['Account & plan', 'Your sign-in, plan and this computer'],
  help: ['Help & support', 'Answers, updates and how to reach us'],
};

async function init() {
  const logoUrl = await window.docufast.getAssetUrl('logo-icon.png');
  if (logoUrl) $('brandLogoImg').src = logoUrl; else $('brandLogoImg').dispatchEvent(new Event('error'));

  await loadSettings();
  $('needGo').onclick = () => { $('needModal').style.display = 'none'; window.docufast.openSubscribe(); };
  $('needNo').onclick = () => { $('needModal').style.display = 'none'; };
  $('subTabs').onclick = e => { const b = e.target.closest('button'); if (b) showSub(b.dataset.sub); };
  $('shopFrame').addEventListener('load', () => $('shopLoad').classList.add('hide'));
  // The shop portal (Shop tab) asks this PC to scan a page for a customer. Only that frame, only from our site.
  window.addEventListener('message', async (e) => {
    const f = $('shopFrame'), d = e.data || {};
    if (!f || e.source !== f.contentWindow || d.source !== 'docufast-portal' || !/^[a-z0-9]{1,16}$/i.test(String(d.id || ''))) return;
    let origin = ''; try { origin = new URL(savedConfig.cloudUrl).origin; } catch { return; }
    if (e.origin !== origin) return;
    let res;
    if (d.type === 'scan-find') res = await window.docufast.scanFind();
    else if (d.type === 'scan-page') res = await window.docufast.scanPage(d.opts || {});
    else return;
    f.contentWindow.postMessage({ source: 'docufast-pc', id: d.id, res }, origin);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeDrawer(); $('needModal').style.display = 'none'; } });
  plansInfo = await window.docufast.getPlans();
  applyStats(await window.docufast.getStats());
  paintAccount(await window.docufast.accountInfo());
  switchTab('dashboard');
  renderSetup(); renderPlanTiles();
  window.docufast.onStatsUpdate(applyStats);
  window.docufast.onNavigate(switchTab);
  if (savedConfig.signedIn) { const kf = $('cfgAgentKey').closest('.field'); if (kf) kf.style.display = 'none'; }
}

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, 2600);
}

function switchTab(tab) {
  if (!PAGES[tab]) tab = 'dashboard';
  currentTab = tab;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === `tab-${tab}`));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('pageTitle').textContent = PAGES[tab][0];
  $('pageSub').textContent = tab === 'dashboard' && currentStats.lastPoll ? 'Last check ' + fmtTime(new Date(currentStats.lastPoll)) : PAGES[tab][1];
  $('scroll').scrollTop = 0;
  if (tab === 'jobs') renderJobsTab();
  if (tab === 'shop') {
    const ok = hasPlan();
    $('shopLocked').style.display = ok ? 'none' : 'block'; $('shopWrap').style.display = ok ? 'flex' : 'none';
    const f = $('shopFrame'); if (ok && !f.src && savedConfig.cloudUrl) { $('shopLoad').classList.remove('hide'); f.src = savedConfig.cloudUrl + '/admin.html?app=1'; }
  }
  if (tab === 'account') renderAccount();
  if (tab === 'help') renderHelp();
  renderSetup();
  if (tab === 'setup' && !dirty) { loadPrinterOptions(val('cfgPrinterName')); refreshPreview(); }
}
function showSub(name) {
  document.querySelectorAll('#subTabs button').forEach(b => b.classList.toggle('on', b.dataset.sub === name));
  document.querySelectorAll('.sub-pane').forEach(p => p.classList.toggle('on', p.dataset.pane === name));
}

/* ================= Stats / home ================= */
function applyStats(stats) {
  if (stats && stats.account !== undefined) paintAccount(stats.account);
  currentStats = stats;
  renderSetup();
  const dot = $('statusDot'), lbl = $('statusLabel');
  const plan = hasPlan();
  let pill, cls;
  if (!plan) { pill = 'Not set up yet'; cls = 'paused'; }
  else if (stats.duplicateKey) { pill = 'Key in use on another PC'; cls = 'disconnected'; }
  else if (stats.paused) { pill = 'Printing paused'; cls = 'paused'; }
  else if (stats.connected) { pill = 'Connected'; cls = 'connected'; }
  else { pill = 'Disconnected'; cls = 'disconnected'; }
  // Three separate lights: server link, live (instant) link, and the printer itself.
  const srvText = !plan ? 'Server: not set up' : stats.duplicateKey ? 'Key in use on another PC' : stats.connected ? 'Server connected' : 'Server disconnected';
  dot.className = 'status-dot ' + (!plan ? 'paused' : (stats.duplicateKey || !stats.connected) ? 'disconnected' : 'connected'); lbl.textContent = srvText;
  $('connPill').classList.toggle('bad', plan && (stats.duplicateKey || !stats.connected));
  const lv = { connected: ['Live on', 'connected', ''], connecting: ['Live connecting…', 'paused', ''], down: ['Live down (backup checks)', 'paused', ''], off: ['Live off', 'paused', ''] }[stats.push] || ['Live —', 'paused', ''];
  $('liveDot').className = 'status-dot ' + lv[1]; $('liveLabel').textContent = lv[0];
  const pr = stats.printer || { state: 'unknown', label: 'Checking…', detail: '' };
  const prOk = pr.state === 'ready', prBad = pr.state === 'offline' || pr.state === 'error';
  $('printerDot').className = 'status-dot ' + (prOk ? 'connected' : prBad ? 'disconnected' : 'paused');
  $('printerLabel').textContent = !plan ? 'Printer: not set up' : stats.paused ? 'Printing paused' : prOk ? 'Printer ready' : prBad ? 'Printer: ' + pr.label : 'Printer: checking…';
  $('printerPill').classList.toggle('bad', plan && prBad);
  $('srvBtn').style.display = (plan && !stats.connected && !stats.duplicateKey) ? '' : 'none';
  $('liveBtn').style.display = (plan && stats.push === 'down') ? '' : 'none';
  $('printerBtn').style.display = (plan && (prBad || pr.state === 'unknown')) ? '' : 'none';
  // Shop timing from DF Shop: open, paused (Resume here too), on a break or closed.
  const ss = plan ? stats.shopState : null;
  $('shopPill').style.display = ss && ss.state !== 'open' ? '' : 'none';
  if (ss) {
    const paused = ss.state === 'busy';
    $('shopDot').className = 'status-dot ' + (ss.state === 'open' ? 'connected' : 'paused');
    $('shopLabel').textContent = paused ? 'New orders paused · ' + ss.label.replace(/^Busy · /, '') : ss.label || 'Closed';
    $('shopBtn').style.display = paused ? '' : 'none';
  }
  $('printerPill').title = (pr.detail || 'Printer status from Windows') + (pr.queued ? ` (${pr.queued} in Windows queue)` : '');

  $('kpiJobsToday').textContent = stats.jobsToday;
  $('kpiRevenue').textContent = '₹' + ((stats.revenueToday || 0) / 100).toFixed(2);
  $('kpiPending').textContent = stats.pending;
  if ($('pushState')) $('pushState').textContent = { connected: 'Status: connected', connecting: 'Status: connecting…', down: 'Status: down (using regular checks)', off: 'Status: off' }[stats.push] || '';
  $('kpiPrinter').textContent = !plan ? 'Not set up' : stats.duplicateKey ? 'Blocked' : stats.paused ? 'Paused' : prBad ? pr.label : prOk ? 'Ready' : 'Checking…';

  if (stats.shopName) { $('brandShop').textContent = stats.shopName; $('shopAv').textContent = stats.shopName.trim().charAt(0).toUpperCase() || 'D'; }
  const city = stats.account && stats.account.shop && stats.account.shop.city;
  $('brandCity').textContent = plan ? (city || 'Shop active') : 'Not set up yet';
  if (currentTab === 'dashboard') $('pageSub').textContent = stats.lastPoll ? 'Last check ' + fmtTime(new Date(stats.lastPoll)) : PAGES.dashboard[1];

  $('pauseBtn').querySelector('span').textContent = stats.paused ? 'Resume printing' : 'Pause printing';
  $('pauseBtn').querySelector('use').setAttribute('href', stats.paused ? '#i-play' : '#i-pause');
  $('pauseBtn').classList.toggle('primary', !!stats.paused);
  $('pauseBtn').style.display = plan ? '' : 'none';
  $('pausedBanner').style.display = stats.paused ? 'flex' : 'none';

  // Glossy-paper orders waiting for the shop to load glossy paper.
  const gw = stats.glossyWaiting || [];
  const gb = $('glossyBanner');
  gb.style.display = gw.length ? 'block' : 'none';
  const gSig = gw.map(g => g.code).join(',');
  if (gb.dataset.sig !== gSig) {
    gb.dataset.sig = gSig;
    gb.innerHTML = `<div class="gb-head"><strong>Load GLOSSY photo paper</strong><span>${gw.length} paid order${gw.length > 1 ? 's' : ''} for glossy paper. They won't print on normal paper. Load glossy paper, then press Print.</span></div>` +
      gw.map(g => `<div class="gb-row"><span class="code-cell">${esc(g.code)}</span><span class="filename-cell" title="${esc(g.filename)}">${esc(g.filename)}</span><span>${g.pages || '?'} × ${g.copies}</span><button class="btn sm primary" onclick="glossyPrint('${esc(g.code)}', this)">Glossy loaded — Print</button></div>`).join('');
  }

  // Bond, Legal and A3 paper orders waiting for the shop to load that paper (server 2026-12-29+).
  const PAPER = { bond: 'BOND paper', legal: 'LEGAL size paper', a3: 'A3 paper' };
  const pw = stats.paperWaiting || [];
  const pb = $('paperBanner');
  pb.style.display = pw.length ? 'block' : 'none';
  const pSig = pw.map(g => g.code).join(',');
  if (pb.dataset.sig !== pSig) {
    pb.dataset.sig = pSig;
    pb.innerHTML = `<div class="gb-head"><strong>Load special paper</strong><span>${pw.length} paid order${pw.length > 1 ? 's' : ''} for bond, Legal or A3 paper. Load the paper shown, then press Paper loaded.</span></div>` +
      pw.map(g => `<div class="gb-row"><span class="code-cell">${esc(g.code)}</span><span class="filename-cell" title="${esc(g.filename)}">${esc(g.filename)}</span><span>${esc(PAPER[g.paper] || 'Special paper')}</span><button class="btn sm primary" onclick="paperPrint('${esc(g.code)}', this)">Paper loaded — Print</button></div>`).join('');
  }

  // Both sides by hand: back sides wait until the fronts have printed and staff turn the stack.
  const tw = stats.turnWaiting || [];
  const tb = $('turnBanner');
  tb.style.display = tw.length ? 'block' : 'none';
  const tSig = tw.map(g => g.code + (g.frontPrinted ? '+' : '')).join(',');
  if (tb.dataset.sig !== tSig) {
    tb.dataset.sig = tSig;
    tb.innerHTML = `<div class="gb-head"><strong>Both sides by hand</strong><span>When the front sides are out, put the sheets back in the tray to print on the blank side, then press Print back sides.</span></div>` +
      tw.map(g => `<div class="gb-row"><span class="code-cell">${esc(g.code)}</span><span class="filename-cell" title="${esc(g.filename)}">${esc(g.filename)}</span><span>${g.frontPrinted ? 'Fronts printed' : 'Fronts printing'}</span><button class="btn sm primary" ${g.frontPrinted ? '' : 'disabled'} onclick="turnedPrint('${esc(g.code)}', this)">Print back sides</button></div>`).join('');
  }

  // Printed orders to bind or laminate: tap Ready when done (the customer is told straight away).
  const tf = stats.toFinish || [];
  const fb = $('finishBanner');
  fb.style.display = tf.length ? 'block' : 'none';
  const fSig = tf.map(g => g.code).join(',');
  if (fb.dataset.sig !== fSig) {
    fb.dataset.sig = fSig;
    const what = (g) => [g.spiral ? `Spiral × ${g.spiral}` : '', g.laminate ? `Laminate × ${g.laminate}` : ''].filter(Boolean).join(' · ');
    fb.innerHTML = `<div class="gb-head"><strong>To finish: ${tf.length} order${tf.length > 1 ? 's' : ''}</strong><span>Printed. Bind or laminate, then tap Ready. The customer is told straight away.</span></div>` +
      tf.map(g => `<div class="gb-row"><span class="code-cell">${esc(g.code)}</span><span class="filename-cell" title="${esc(g.filename)}">${esc(g.filename)}</span><span>${esc(what(g))}</span><button class="btn sm primary" onclick="finishJob('${esc(g.code)}', this)">Ready</button></div>`).join('');
  }

  const failed = (stats.recentJobs || []).filter(j => j.status === 'failed').length;
  $('failedBanner').style.display = failed ? 'flex' : 'none';
  $('failedCount').textContent = failed;
  $('navFailedBadge').style.display = failed ? 'inline-block' : 'none';
  $('navFailedBadge').textContent = failed;
  $('retryAllBtn').style.display = failed ? 'inline-flex' : 'none';

  $('dupBanner').style.display = stats.duplicateKey ? 'flex' : 'none';
  $('dupBanner').textContent = stats.duplicateMessage || '';

  const pn = savedConfig.printerName;
  $('homePrinter').textContent = !plan ? 'Not chosen yet' : (pn || 'Windows default printer');
  $('homePrinterSub').textContent = !plan ? 'Start your trial, then pick the printer orders should print on.' : (prBad ? pr.detail : (stats.connected ? 'Ready. Orders print here automatically.' : 'Waiting for a connection…'));
  const chip = $('homePrinterChip'); chip.textContent = !plan ? 'Not set up' : stats.paused ? 'Paused' : prBad ? pr.label : !stats.connected ? 'Offline' : prOk ? 'Ready' : 'Checking…';
  chip.className = 'chip ' + (!plan ? '' : stats.paused ? 'warn' : (prBad || !stats.connected) ? 'err' : prOk ? 'ok' : 'warn');

  paintUpdate(stats.update);
  paintHero();
  renderDashJobs(stats.recentJobs || []);
  if (currentTab === 'jobs') renderJobsTab();
}

function paintHero() {
  const plan = hasPlan(), s = currentStats || {}, h = new Date().getHours();
  $('heroHi').textContent = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const acts = $('heroActions');
  if (!plan) {
    $('heroTitle').textContent = 'Welcome to DocuFast';
    $('heroSub').textContent = 'Customers scan your QR, upload and pay by UPI, and the order prints on your printer. Look around, then start your free trial when you are ready.';
    acts.innerHTML = '<button class="btn gold" onclick="window.docufast.openSubscribe()">Start free 7-day trial</button>';
  } else {
    $('heroTitle').textContent = s.shopName || 'Your shop';
    $('heroSub').textContent = s.paused ? 'Printing is paused. Resume when you are ready for orders.' : s.connected ? 'You are online. New paid orders print automatically.' : 'Connecting to DocuFast…';
    acts.innerHTML = `<button class="btn" onclick="togglePause()">${s.paused ? 'Resume printing' : 'Pause printing'}</button><button class="btn" onclick="runTestPrintHome()">Print test page</button><button class="btn gold" onclick="openPoster()">Open QR poster</button><button class="btn" onclick="openPoster('counter')">Counter poster 10×20 cm</button>`;
  }
  $('topCta').style.display = plan ? 'none' : '';
}

async function togglePause() {
  if (need('Pausing and resuming printing needs your shop to be set up first.')) return;
  await window.docufast.setPaused(!currentStats.paused);
}

function typeLabel(j) { return (j.colorMode === 'color' ? 'Colour' : 'B&W') + (j.duplex ? ' · Duplex' : ''); }

function renderDashJobs(jobs) {
  const rows = jobs.slice(0, 8);
  $('dashJobRows').innerHTML = rows.length ? rows.map(j => `
    <tr data-code="${esc(j.code)}" style="cursor:pointer" onclick="openDrawer('${esc(j.code)}')">
      <td class="code-cell">${esc(j.code)}</td>
      <td class="filename-cell" title="${esc(j.filename)}">${esc(j.filename)}</td>
      <td>${typeLabel(j)}</td>
      <td class="ts-cell">${j.startedAt ? fmtDatetime(new Date(j.startedAt)) : '—'}</td>
      <td class="ts-cell">${j.printedAt ? fmtDatetime(new Date(j.printedAt)) : '—'}</td>
      <td>${pillHTML(j)}</td>
    </tr>`).join('') : `<tr><td colspan="6" class="empty-cell">${hasPlan() ? 'No orders yet. They appear here the moment a customer pays.' : 'Orders will appear here once your shop is set up.'}</td></tr>`;
}

/* ================= Orders ================= */
let jobFilter = '';
function renderJobsTab() {
  const all = currentStats.recentJobs || [];
  const count = s => s ? all.filter(j => j.status === s).length : all.length;
  const defs = [['', 'All'], ['paid', 'Waiting'], ['printing', 'Printing'], ['printed', 'Printed'], ['failed', 'Failed']];
  $('jobChips').innerHTML = defs.map(([v, l]) => `<button class="fchip ${jobFilter === v ? 'on' : ''}" onclick="setJobFilter('${v}')">${l}<b>${count(v)}</b></button>`).join('');
  $('statusFilter').value = jobFilter;
  const q = $('jobSearch').value.trim().toLowerCase();
  const jobs = all.filter(j => (!jobFilter || j.status === jobFilter) && (!q || (j.code || '').toLowerCase().includes(q) || (j.filename || '').toLowerCase().includes(q)));
  $('jobsTabRows').innerHTML = jobs.length ? jobs.map(j => `
    <tr onclick="openDrawer('${esc(j.code)}')">
      <td class="code-cell">${esc(j.code)}</td>
      <td class="filename-cell" title="${esc(j.filename)}">${esc(j.filename)}</td>
      <td>${j.pages || '?'} × ${j.copies}</td>
      <td>${typeLabel(j)}${j.printer ? `<div class="printer-line" title="Printer used">on ${esc(j.printer)}</div>` : ''}</td>
      <td class="ts-cell">${j.startedAt ? fmtDatetime(new Date(j.startedAt)) : '—'}</td>
      <td class="ts-cell">${j.printedAt ? fmtDatetime(new Date(j.printedAt)) : '—'}</td>
      <td>${pillHTML(j)}${j.error ? `<div class="err-line" title="${esc(j.error)}">${esc(j.error)}</div>` : ''}</td>
      <td onclick="event.stopPropagation()">${j.status === 'failed' ? `<button class="btn sm" onclick="retryJob('${esc(j.code)}', this)">Retry</button>` : canReprint(j) ? `<button class="btn sm" title="Print this order again (available for 30 minutes after printing)" onclick="retryJob('${esc(j.code)}', this, true)">Reprint</button>` : ''}</td>
    </tr>`).join('') : `<tr><td colspan="8" class="empty-cell">${all.length ? 'No orders match your filter.' : 'No orders yet. They appear here the moment a customer pays.'}</td></tr>`;
}
async function glossyPrint(code, btn) {
  btn.disabled = true; btn.textContent = 'Sending…';
  const r = await window.docufast.paperReady(code);
  if (!r.ok) { btn.disabled = false; btn.textContent = 'Glossy loaded — Print'; toast(r.error || 'Could not start printing'); return; }
  toast(`Printing ${code} on glossy paper`);
}
async function paperPrint(code, btn) {
  btn.disabled = true; btn.textContent = 'Sending…';
  const r = await window.docufast.paperReady(code);
  if (!r.ok) { btn.disabled = false; btn.textContent = 'Paper loaded — Print'; toast(r.error || 'Could not start printing'); return; }
  toast(`Printing ${code}`);
}
async function turnedPrint(code, btn) {
  btn.disabled = true; btn.textContent = 'Sending…';
  const r = await window.docufast.turned(code);
  if (!r.ok) { btn.disabled = false; btn.textContent = 'Print back sides'; toast(r.error || 'Could not start printing'); return; }
  toast(`Printing the back sides of ${code}`);
}
async function finishJob(code, btn) {
  btn.disabled = true; btn.textContent = 'Saving…';
  const r = await window.docufast.jobFinished(code);
  if (!r.ok) { btn.disabled = false; btn.textContent = 'Ready'; toast(r.error || 'Could not mark it ready'); return; }
  toast(`${code} is ready. The customer has been told.`);
}
function setJobFilter(v) { jobFilter = v; renderJobsTab(); }

function canReprint(j) {
  return j.status === 'printed' && j.printedAt && (Date.now() - new Date(j.printedAt).getTime()) < 30 * 60 * 1000;
}
async function retryJob(code, btn, reprint) {
  const label = reprint ? 'Reprint' : 'Retry';
  btn.disabled = true; btn.textContent = reprint ? 'Reprinting…' : 'Retrying…';
  const r = await window.docufast.retryJob(code, !!reprint);
  if (!r.ok) { btn.disabled = false; btn.textContent = label; btn.title = r.error; toast(r.error); return; }
  btn.textContent = 'Queued ✓'; toast(reprint ? 'Reprint queued' : 'Retry queued');
}
async function retryAllFailed() {
  const failed = (currentStats.recentJobs || []).filter(j => j.status === 'failed');
  for (const j of failed) await window.docufast.retryJob(j.code);
  toast(failed.length + ' order(s) queued to retry');
}
function exportJobs() {
  const rows = currentStats.recentJobs || [];
  if (!rows.length) { toast('No orders to export yet'); return; }
  const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const csv = ['Code,File,Pages,Copies,Type,Started,Printed,Status,Error']
    .concat(rows.map(j => [j.code, j.filename, j.pages, j.copies, typeLabel(j), j.startedAt || '', j.printedAt || '', j.status, j.error || ''].map(cell).join(','))).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'docufast-orders-' + new Date().toISOString().slice(0, 10) + '.csv'; document.body.appendChild(a); a.click(); a.remove();
}

function openDrawer(code) {
  const j = (currentStats.recentJobs || []).find(x => x.code === code); if (!j) return;
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  $('drawerBody').innerHTML = `<div style="margin-bottom:16px;">${pillHTML(j)}</div><dl class="dl">
    ${row('Order code', `<span class="code-cell">${esc(j.code)}</span>`)}${row('File', esc(j.filename))}${row('Pages', esc(j.pages || '?'))}${row('Copies', esc(j.copies))}
    ${row('Print type', typeLabel(j))}${row('Started', j.startedAt ? fmtDatetime(new Date(j.startedAt)) : '—')}${row('Printed', j.printedAt ? fmtDatetime(new Date(j.printedAt)) : '—')}</dl>
    ${j.error ? `<div class="banner err" style="margin-top:16px;display:block;"><b>What went wrong</b><br>${esc(j.error)}</div>` : ''}
    <div class="btn-row" style="margin-top:18px;">${j.status === 'failed' ? `<button class="btn primary" onclick="retryJob('${esc(j.code)}', this);">Retry printing</button>` : canReprint(j) ? `<button class="btn primary" onclick="retryJob('${esc(j.code)}', this, true)">Reprint</button>` : ''}<button class="btn" onclick="navigator.clipboard && navigator.clipboard.writeText('${esc(j.code)}').then(()=>toast('Code copied'))">Copy code</button></div>`;
  $('drawer').style.display = 'flex'; $('drawerBg').style.display = 'block';
}
function closeDrawer() { $('drawer').style.display = 'none'; $('drawerBg').style.display = 'none'; }

/* ================= Customer link, poster, test print ================= */
const custUrl = () => (currentStats.shopSlug && (savedConfig.publicUrl || savedConfig.cloudUrl)) ? (savedConfig.publicUrl || savedConfig.cloudUrl) + '/?shop=' + encodeURIComponent(currentStats.shopSlug) : '';
function copyCustLink(btn) {
  if (need('Your customer link is created when you start your free trial.')) return;
  navigator.clipboard.writeText(custUrl()).then(() => toast('Customer link copied'));
}
// kind: undefined = the A4 wall poster, 'counter' = the 10 x 20 cm stand card for the counter.
function openPoster(kind) {
  if (need('Your shop\'s QR poster is created when you start your free trial.')) return;
  window.docufast.markStep('poster');
  window.docufast.openUrl((savedConfig.publicUrl || savedConfig.cloudUrl || '') + (kind === 'counter' ? '/counter.html?shop=' : '/signage.html?shop=') + encodeURIComponent(currentStats.shopSlug || ''));
  setTimeout(async () => { savedConfig = await window.docufast.getConfig(); renderSetup(); }, 500);
}
async function runTestPrintHome() {
  if (need('To print a test page on your shop printer, start your free trial first.')) return;
  toast('Sending test page…');
  const r = await window.docufast.testPrint();
  toast(r.ok ? 'Test page sent to your printer' : (r.error || 'Test print failed'));
  savedConfig = await window.docufast.getConfig(); renderSetup();
}

/* ================= Settings ================= */
const FIELDS = {
  agentKey: ['cfgAgentKey', 'text'], sumatraPath: ['cfgSumatraPath', 'text'], printerName: ['cfgPrinterName', 'text'],
  paperSize: ['cfgPaperSize', 'text'], scaling: ['cfgScaling', 'text'], orientation: ['cfgOrientation', 'text'],
  colorPolicy: ['cfgColorPolicy', 'text'], duplexPolicy: ['cfgDuplexPolicy', 'text'], duplexEdge: ['cfgDuplexEdge', 'text'],
  trayBin: ['cfgTrayBin', 'num'], livePush: ['cfgLivePush', 'bool'], imageEngine: ['cfgImageEngine', 'text'], safePrint: ['cfgSafePrint', 'bool'], autoLaunch: ['cfgAutoLaunch', 'bool'],
  notifications: ['cfgNotifications', 'bool'],
  printerBw: ['cfgPrinterBw', 'text'], printerColor: ['cfgPrinterColor', 'text'], printerPhoto: ['cfgPrinterPhoto', 'text'],
};
const KIND_PRINTERS = ['printerBw', 'printerColor', 'printerPhoto'];

function readForm() {
  const c = {};
  for (const [k, [id, type]] of Object.entries(FIELDS)) {
    const el = $(id);
    c[k] = type === 'bool' ? el.checked : type === 'num' ? Math.max(0, parseInt(el.value, 10) || 0) : el.value.trim();
  }
  c.pollMs = Math.max(3, Math.min(60, parseInt(val('cfgPollMs'), 10) || 10)) * 1000;
  c.printTimeoutSec = Math.max(20, Math.min(600, parseInt(val('cfgPrintTimeout'), 10) || 90));
  return c;
}

async function loadSettings() {
  const c = savedConfig = await window.docufast.getConfig();
  for (const [k, [id, type]] of Object.entries(FIELDS)) {
    if (k === 'printerName' || KIND_PRINTERS.includes(k)) continue;
    const el = $(id);
    if (type === 'bool') el.checked = k === 'autoLaunch' || k === 'notifications' ? c[k] !== false : !!c[k];
    else el.value = c[k] ?? '';
  }
  $('cfgPollMs').value = Math.round((c.pollMs || 10000) / 1000);
  $('cfgPrintTimeout').value = c.printTimeoutSec || 90;
  $('appVer').textContent = 'DocuFast v' + (c.appVersion || '');
  KIND_PRINTERS.forEach(k => { delete $(FIELDS[k][0]).dataset.touched; });
  await loadPrinterOptions(c.printerName || '');
  setDirty(false);
  refreshPreview();
}

async function loadPrinterOptions(selected) {
  const sel = $('cfgPrinterName');
  const printers = await window.docufast.getPrinters();
  sel.innerHTML = '<option value="">Windows default printer</option>' +
    printers.map(p => `<option value="${esc(p.name)}">${esc(p.name)}${p.isDefault ? ' (default)' : ''}</option>`).join('');
  if (selected && ![...sel.options].some(o => o.value === selected)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${esc(selected)}">${esc(selected)} (not detected right now)</option>`);
  }
  sel.value = selected || '';
  showPrinterInfo();
  fillKindPrinters(printers);
}

// PC Pro: one dropdown per kind of order. "" = same as the main printer.
function fillKindPrinters(printers) {
  const c = savedConfig || {};
  const locked = !c.printerRouting;
  for (const k of KIND_PRINTERS) {
    const sel = $(FIELDS[k][0]);
    const cur = sel.dataset.touched ? sel.value : (c[k] || '');
    sel.innerHTML = '<option value="">Same as main printer</option>' +
      printers.map(p => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
    if (cur && ![...sel.options].some(o => o.value === cur)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(cur)}">${esc(cur)} (not detected right now)</option>`);
    sel.value = cur;
    sel.disabled = locked;
  }
  $('multiLocked').hidden = !locked;
  document.querySelectorAll('#multiCard .btn.sm').forEach(b => { b.disabled = locked; });
}
function onKindPrinterChange() {
  if (need('To choose the printer for your shop, start your free trial first. It takes about a minute.')) { loadPrinterOptions(savedConfig.printerName || ''); return; }
  KIND_PRINTERS.forEach(k => { $(FIELDS[k][0]).dataset.touched = '1'; });
  markDirty();
}
async function testKind(which) {
  if (dirty) { toast('Save your changes first, then print the test page.'); return; }
  toast('Sending test page…');
  const r = await window.docufast.testPrint(which);
  toast(r.ok ? 'Test page sent' : (r.error || 'Test print failed'));
}

async function showPrinterInfo() {
  const box = $('printerInfo');
  box.textContent = 'Asking Windows about this printer…';
  const i = await window.docufast.getPrinterInfo(val('cfgPrinterName'));
  if (!i || !i.known) { box.textContent = 'Windows did not return details for this printer (it may be offline). Printing can still work.'; return; }
  const yn = v => v === null ? 'unknown' : v ? 'yes' : 'no';
  box.innerHTML = `<b>${esc(i.name)}</b><br>Driver: ${esc(i.driver || 'unknown')}<br>Colour: ${yn(i.color)} &nbsp;·&nbsp; Double-sided: ${yn(i.duplex)}` +
    (i.papers?.length ? `<br>Paper sizes: ${esc(i.papers.slice(0, 8).join(', '))}${i.papers.length > 8 ? '…' : ''}` : '');
}

function onPrinterChange() {
  if (need('To choose the printer for your shop, start your free trial first. It takes about a minute.')) { loadPrinterOptions(savedConfig.printerName || ''); return; }
  markDirty(); showPrinterInfo();
}

function markDirty() { setDirty(true); refreshPreview(); }
function setDirty(d) {
  dirty = d;
  $('saveBtn').disabled = !d; $('discardBtn').disabled = !d;
  $('dirtyMsg').textContent = d ? 'You have unsaved changes' : 'All changes saved';
  $('saveBar').classList.toggle('dirty', d);
}

let previewTimer = null;
function refreshPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    try {
      const r = await window.docufast.previewSettings(readForm());
      $('prevBw').textContent = 'Black & white job:  ' + r.bw;
      $('prevColor').textContent = 'Colour + duplex job:  ' + r.color;
      $('prevNotes').textContent = r.notes.length ? 'Note: ' + r.notes.join(' · ') : '';
    } catch { $('prevBw').textContent = '—'; }
  }, 250);
}

async function saveSettings() {
  if (need('To save settings and start printing, start your free trial first.')) return;
  const c = readForm();
  if (!c.agentKey) { alert('Your shop is not set up yet.'); return; }
  await window.docufast.saveConfig(c);
  savedConfig = await window.docufast.getConfig();
  KIND_PRINTERS.forEach(k => { delete $(FIELDS[k][0]).dataset.touched; });
  setDirty(false);
  toast('Settings saved'); $('dirtyMsg').textContent = '✓ Saved — printing restarted';
  setTimeout(() => { if (!dirty) $('dirtyMsg').textContent = 'All changes saved'; }, 3000);
}

function toggleKey() {
  const el = $('cfgAgentKey'); el.type = el.type === 'password' ? 'text' : 'password';
}

async function detectSumatra() {
  const p = await window.docufast.detectSumatra();
  const m = $('sumatraMsg');
  if (p) { $('cfgSumatraPath').value = p; markDirty(); m.textContent = '✓ Found SumatraPDF.'; m.style.color = '#1F7A4D'; }
  else { m.textContent = 'SumatraPDF was not found on this PC. Install it (run the DocuFast installer script) and try again.'; m.style.color = '#B3261E'; }
}

async function runTestPrint() {
  if (need('To print a test page on your shop printer, start your free trial first.')) return;
  if (dirty && !confirm('You have unsaved changes. The test page uses your SAVED settings. Print anyway?')) return;
  const b = $('testPrintBtn'), m = $('testMsg');
  b.disabled = true; m.className = 'inline-msg'; m.textContent = 'Sending…';
  const r = await window.docufast.testPrint();
  b.disabled = false;
  if (r.ok) { m.className = 'inline-msg ok'; m.textContent = '✓ Sent to printer (' + r.settings + ')'; }
  else { m.className = 'inline-msg bad'; m.textContent = r.error; }
}

async function loadLog() {
  const box = $('logBox'); box.style.display = 'block';
  box.textContent = await window.docufast.getLogTail(60);
  box.scrollTop = box.scrollHeight;
}
async function copyLog() {
  const t = await window.docufast.getLogTail(80);
  try { await navigator.clipboard.writeText(t); $('updMsg').textContent = 'Log copied ✓'; }
  catch { await loadLog(); $('updMsg').textContent = 'Select the log text and copy it manually.'; }
}
const fmtMB = (b) => (b / 1048576).toFixed(1) + ' MB';
let reconnecting = false;
async function reconnect(target, ev) {
  if (ev) ev.stopPropagation();
  if (reconnecting) return; reconnecting = true;
  const btns = ['srvBtn', 'liveBtn', 'printerBtn'].map($);
  btns.forEach(b => { if (b) { b.disabled = true; b.dataset.t = b.textContent; b.textContent = 'Checking…'; } });
  try {
    const r = await window.docufast.reconnect(target);
    const st = r && r.stats || {};
    toast(target === 'printer' ? (st.printer && st.printer.state === 'ready' ? 'Printer is ready.' : 'Printer still has a problem: ' + ((st.printer && st.printer.detail) || 'unknown')) :
          target === 'live' ? 'Live connection restarted.' : st.connected ? 'Connected to DocuFast.' : 'Still not connected. Check the internet on this PC.');
  } catch (e) { toast('Could not check: ' + e.message); }
  btns.forEach(b => { if (b) { b.disabled = false; b.textContent = b.dataset.t || b.textContent; } });
  reconnecting = false;
}
function paintUpdate(u) {
  const box = $('updBanner'); if (!box) return;
  if (!u || u.state === 'idle' || u.state === 'checking') { box.style.display = 'none'; return; }
  box.style.display = 'flex'; box.classList.toggle('bad', u.state === 'error');
  const v = u.version ? ' v' + u.version : '';
  $('updBarWrap').style.display = (u.state === 'downloading' || u.state === 'ready' || u.state === 'installing') ? 'block' : 'none';
  $('updBar').style.width = (u.state === 'downloading' ? (u.percent || 0) : 100) + '%';
  $('updInstall').style.display = u.state === 'ready' ? '' : 'none';
  $('updRetry').style.display = u.state === 'error' ? '' : 'none';
  if (u.state === 'downloading') {
    $('updTitle').textContent = `Downloading update${v}: ${u.percent || 0}%`;
    $('updSub').textContent = u.total ? `${fmtMB(u.transferred)} of ${fmtMB(u.total)}` + (u.speed ? ` · ${fmtMB(u.speed)}/s` : '') : 'Starting download…';
  } else if (u.state === 'ready') {
    $('updTitle').textContent = `Update${v} is downloaded and ready`;
    $('updSub').textContent = 'It installs by itself when no print is running. Or press Install now.';
  } else if (u.state === 'installing') {
    $('updTitle').textContent = `Installing update${v}…`;
    $('updSub').textContent = 'DocuFast will close and reopen in a few seconds.';
  } else {
    $('updTitle').textContent = 'Update failed';
    $('updSub').textContent = (u.error || 'Unknown error') + ' (also saved in the print log)';
  }
}
async function installUpdateNow() {
  const r = await window.docufast.installUpdate();
  if (!r.ok) toast(r.message);
}
async function checkUpdates() {
  $('updMsg').textContent = 'Checking…';
  const r = await window.docufast.checkUpdates();
  $('updMsg').textContent = r.message; if ($('updMsg2')) $('updMsg2').textContent = r.message; toast(r.message);
}

/* ================= Helpers ================= */
function pillHTML(j) {
  if (j.status === 'printed') return '<span class="pill printed">Printed</span>';
  if (j.status === 'printing') return '<span class="pill printing">Printing…</span>';
  if (j.status === 'failed') return '<span class="pill failed">Failed</span>';
  return '<span class="pill pending">Waiting</span>';
}
function fmtDatetime(d) {
  const mon = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()];
  return `${d.getDate()} ${mon}, ${fmtTime(d)}`;
}
function fmtTime(d) {
  const h = d.getHours() % 12 || 12, m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m} ${d.getHours() >= 12 ? 'PM' : 'AM'}`;
}

init();

/* ================= Explore mode, guided setup, subscribe prompts ================= */
const hasPlan = () => !!savedConfig.agentKey;   // a shop exists (new account with a plan, or an older install)

// Returns true (and asks them to start the trial) when they try something that needs a shop.
function need(text) {
  if (hasPlan()) return false;
  $('needText').textContent = text || 'To set up printing for your shop, start your free trial. You pay nothing for 7 days and can cancel any time.';
  $('needModal').style.display = 'grid';
  return true;
}

function renderSetup() {
  const plan = hasPlan(), c = savedConfig || {}, s = currentStats || {};
  const printed = (s.recentJobs || []).length > 0 || s.jobsToday > 0;
  const steps = [
    { t: 'Start your free trial', d: plan ? 'Your shop is created.' : 'Sign in with your email and approve AutoPay. Nothing is charged for 7 days.', done: plan, label: 'Start free trial', go: () => window.docufast.openSubscribe() },
    { t: 'Choose your printer', d: 'Pick the printer your customers\' orders should print on.', done: plan && !!c.printerName, label: 'Choose printer', go: () => { switchTab('setup'); need('To choose the printer for your shop, start your free trial first. It takes about a minute.'); } },
    { t: 'Print a test page', d: 'Check that paper size and scaling come out right.', done: !!c.testPrinted && plan, label: 'Print test', go: () => runTestPrintHome() },
    { t: 'Put your QR poster on the counter', d: 'Customers scan it, upload and pay from their phone.', done: !!c.posterOpened && plan, label: 'Open poster', go: () => openPoster() },
    { t: 'Receive your first order', d: 'It prints automatically as soon as the customer pays.', done: plan && printed, label: '', go: null },
  ];
  const done = steps.filter(x => x.done).length;
  $('setupCard').style.display = done === steps.length ? 'none' : 'block';
  $('exploreCard').style.display = plan ? 'none' : 'block';
  $('setupTitle').textContent = plan ? 'Finish setting up your shop' : 'Get started in 5 steps';
  $('setupSub').textContent = plan ? 'A few quick steps and you are ready for customers.' : 'Look around first. We will ask you to start the free trial when you set something up.';
  $('setupProg').textContent = done + ' of ' + steps.length + ' done';
  $('setupBarFill').style.width = Math.round(done / steps.length * 100) + '%';
  const firstTodo = steps.findIndex(x => !x.done);
  $('setupSteps').innerHTML = steps.map((x, i) => `<li class="${x.done ? 'done' : ''}"><span class="n">${x.done ? '✓' : i + 1}</span><div class="t"><b>${esc(x.t)}</b><span>${esc(x.d)}</span></div>${!x.done && x.label ? `<button class="btn ${i === firstTodo ? 'primary' : ''} sm" data-i="${i}">${esc(x.label)}</button>` : ''}</li>`).join('');
  $('setupSteps').querySelectorAll('button').forEach(b => { b.onclick = () => steps[+b.dataset.i].go(); });
}

function planTiles(d, withBtn) {
  return d.plans.map(p => `<div class="plan-tile"><b>${esc(p.name)}</b><div class="p2">₹${p.price.toLocaleString('en-IN')}<small> / month</small></div><small>or ₹${(p.yearly || p.price * 10).toLocaleString('en-IN')} / year (2 months free)</small><ul>${(p.features || []).map(f => '<li>' + esc(f) + '</li>').join('')}</ul></div>`).join('') +
    (withBtn ? `<div style="grid-column:1/-1;text-align:center;margin-top:4px;"><button class="btn gold" type="button" onclick="window.docufast.openSubscribe()">Start free ${d.trialDays || 7}-day trial</button><div class="hint" style="margin-top:6px;">Nothing is charged for ${d.trialDays || 7} days. Cancel any time.</div></div>` : '');
}
function renderPlanTiles() { if (plansInfo && plansInfo.plans) { $('explorePlans').innerHTML = planTiles(plansInfo, true); $('acctPlans').innerHTML = planTiles(plansInfo, true); } }

/* ================= Account & plan ================= */
function billingText(b, planName, acctType) {
  if (acctType === 'owner') return { chip: 'Owner', cls: 'ok', name: 'Owner account · all features', pct: 100, sub: 'No subscription needed. This account never expires.' };
  if (!b) return { chip: 'No plan', cls: '', name: 'No plan yet', pct: 0, sub: 'Start your free trial to begin.' };
  const d = Math.max(b.daysLeft || 0, 0), until = b.until ? new Date(b.until).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  if (b.state === 'trial') return { chip: 'Free trial', cls: 'ok', name: (planName || 'Plan') + ' · free trial', pct: Math.round(d / 7 * 100), sub: d + ' day' + (d === 1 ? '' : 's') + ' left. Your plan starts automatically on ' + until + '. Cancel before then and pay nothing.' };
  if (b.state === 'active') return { chip: 'Active', cls: 'ok', name: (planName || 'Plan') + ' · active', pct: Math.min(100, Math.round(d / 30 * 100)), sub: 'Renews / valid until ' + until + ' (' + d + ' days left).' };
  if (b.state === 'grace') return { chip: 'Renew now', cls: 'warn', name: (planName || 'Plan') + ' · ended', pct: 0, sub: 'Your plan ended. Renew within a few days to keep taking orders.' };
  if (b.state === 'expired') return { chip: 'Expired', cls: 'err', name: (planName || 'Plan') + ' · expired', pct: 0, sub: 'New orders are paused until you renew.' };
  return { chip: 'No plan', cls: '', name: 'No plan yet', pct: 0, sub: 'Start your free trial to begin.' };
}
function paintPlanCards() {
  const acc = currentStats.account, sh = acc && acc.shop, t = billingText(sh && sh.billing, sh && sh.planName, sh && sh.acctType);
  const set = (chip, name, bar, sub) => { $(chip).textContent = t.chip; $(chip).className = 'chip ' + t.cls; $(name).textContent = t.name; $(bar).style.width = t.pct + '%'; $(sub).textContent = t.sub; };
  set('homePlanChip', 'homePlan', 'homePlanBar', 'homePlanSub');
  set('acctPlanChip', 'acctPlanName', 'acctPlanBar', 'acctPlanSub');
  $('homePlanBtn').textContent = sh ? 'Manage plan' : 'Start free trial';
  $('homePlanBtn').onclick = () => sh ? switchTab('account') : window.docufast.openSubscribe();
  $('acctPlanBtn').textContent = sh ? 'Manage plan & billing' : 'Start free trial';
  $('acctPlanBtn').onclick = () => sh ? switchTab('shop') : window.docufast.openSubscribe();
  $('acctPlansCard').style.display = sh ? 'none' : 'block';
  $('custLink').value = custUrl() || 'Available after you start your trial';
}
function renderAccount() {
  const acc = currentStats.account, sh = acc && acc.shop;
  const row = (k, v) => `<dt>${k}</dt><dd>${v == null || v === '' ? '—' : esc(v)}</dd>`;
  $('acctDl').innerHTML = row('Email', acc ? acc.email : 'Not signed in') + row('Name', acc && acc.name) + row('Shop', sh ? sh.name : 'Not created yet') + row('Shop code', sh && sh.slug) + row('Customer link', custUrl()) + row('Printers allowed', sh ? sh.maxPrinters : '');
  $('acctSignBtn').textContent = acc ? 'Sign out' : 'Sign in / start free trial';
  paintPlanCards();
  $('pcDl').innerHTML = row('Computer name', savedConfig.computerName || '') + row('App version', savedConfig.appVersion) + row('Server', savedConfig.cloudUrl) + row('Starts with Windows', savedConfig.autoLaunch === false ? 'No' : 'Yes');
}
function acctAction() {
  if (currentStats.account) { if (confirm('Sign out of DocuFast on this computer? Printing will stop until you sign in again.')) window.docufast.signOut(); }
  else window.docufast.openSubscribe();
}

/* ================= Help ================= */
function renderHelp() {
  const wa = plansInfo && plansInfo.whatsapp;
  $('helpWa').style.display = wa ? '' : 'none';
  $('helpWaNote').textContent = wa ? '' : 'WhatsApp support will appear here once it is set up. Use the website for now.';
  const row = (k, v) => `<dt>${k}</dt><dd>${esc(v)}</dd>`;
  $('aboutDl').innerHTML = row('Version', 'DocuFast ' + (savedConfig.appVersion || '')) + row('Server', savedConfig.cloudUrl || '') + row('Log folder', savedConfig.logDir || '');
}
function openWa() { const wa = plansInfo && plansInfo.whatsapp; if (wa) window.docufast.openUrl('https://wa.me/' + wa); }

/* ---- Account footer + plan banner ---- */
function paintAccount(acc) {
  $('acct').style.display = 'block';
  if (acc !== undefined) currentStats.account = acc;
  if (!acc || !acc.shop) {
    $('acctMail').textContent = acc ? acc.email : 'Not signed in';
    $('acctPlan').textContent = 'Exploring · no plan yet';
    $('acctOut').textContent = 'Start free trial'; $('acctOut').onclick = () => window.docufast.openSubscribe();
    paintPlanBar(null); paintPlanCards(); return;
  }
  $('acctOut').textContent = 'Sign out';
  $('acctOut').onclick = () => { if (confirm('Sign out of DocuFast on this computer? Printing will stop until you sign in again.')) window.docufast.signOut(); };
  $('acctMail').textContent = acc.email;
  const b = acc.shop.billing, plan = acc.shop.planName;
  let t = '';
  if (acc.shop.acctType === 'owner') t = 'Owner account · no subscription';
  else if (b) t = b.state === 'trial' ? `${plan || ''} trial · ${Math.max(b.daysLeft, 0)} day${b.daysLeft === 1 ? '' : 's'} left`
    : b.state === 'active' ? `${plan || 'Plan'} · active` : b.state === 'grace' ? 'Plan ended · renew now' : b.state === 'expired' ? 'Plan expired' : '';
  $('acctPlan').textContent = t;
  paintPlanBar(b); paintPlanCards();
}
function paintPlanBar(b) {
  let bar = $('planBar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'planBar'; bar.className = 'planbar'; $('planBarHost').appendChild(bar); }
  const warn = b && !(currentStats.account && currentStats.account.shop && currentStats.account.shop.acctType === 'owner') && (b.state === 'grace' || b.state === 'expired' || (b.state === 'trial' && b.daysLeft <= 2));
  bar.style.display = warn ? 'flex' : 'none';
  if (warn) {
    bar.className = 'planbar ' + (b.state === 'trial' ? 'warn' : 'err');
    bar.innerHTML = '<span>' + (b.state === 'trial' ? 'Your free trial ends soon. Your plan will start automatically.' : b.state === 'grace' ? 'Your plan has ended. Renew to keep taking orders.' : 'Your plan has expired. New orders are paused until you renew.') + '</span><button type="button" id="planGo">Manage plan</button>';
    $('planGo').onclick = () => switchTab('account');
  }
}



/* ================= PC readiness checklist ================= */
let pcBusy = false;
const PC_ACTIONS = {
  'install-pdf': { label: 'Install now', go: async () => { const r = await window.docufast.installPdfEngine(); toast(r && r.ok ? 'PDF printing engine installed.' : ('Could not install: ' + ((r && r.error) || 'unknown error'))); } },
  'libreoffice': { label: 'Get LibreOffice', go: async () => { window.docufast.openUrl('https://www.libreoffice.org/download/download-libreoffice/'); } },
  'test-print': { label: 'Print test page', go: async () => { await runTestPrintHome(); } },
  'recheck': { label: 'Check again', go: async () => { try { await window.docufast.reconnect('printer'); } catch {} } },
};
async function loadPcChecks(manual) {
  if (pcBusy || !window.docufast.systemChecks) return;
  pcBusy = true;
  const btn = $('pcRecheck'); if (manual) { btn.disabled = true; btn.textContent = 'Checking…'; }
  try {
    const r = await window.docufast.systemChecks();
    const bad = r.checks.filter(c => c.state === 'bad').length, warn = r.checks.filter(c => c.state === 'warn').length;
    $('pcCard').style.display = (bad || warn || manual) ? 'block' : 'none';
    $('pcTitle').textContent = bad ? 'This PC is not ready for orders yet' : warn ? 'Almost ready' : 'This PC is ready for orders';
    $('pcSub').textContent = bad ? 'Fix the red items below so paid orders can print.' : warn ? 'Everything needed for most orders works. The yellow items are worth fixing.' : 'Everything checks out.';
    $('pcList').innerHTML = r.checks.map((c, i) => {
      const a = c.action && PC_ACTIONS[c.action];
      return `<li class="${c.state}"><span class="dot">${c.state === 'ok' ? '✓' : c.state === 'warn' ? '!' : '✕'}</span><div class="t"><b>${esc(c.label)}</b><span>${esc(c.detail || '')}</span></div>${a ? `<button class="btn sm ${c.state === 'bad' ? 'primary' : ''}" data-i="${i}">${esc(a.label)}</button>` : ''}</li>`;
    }).join('');
    $('pcList').querySelectorAll('button').forEach(b => { b.onclick = async () => { b.disabled = true; await PC_ACTIONS[r.checks[+b.dataset.i].action].go(); pcBusy = false; loadPcChecks(true); }; });
  } catch { /* leave the last result in place */ }
  pcBusy = false; btn.disabled = false; btn.textContent = 'Check again';
}
$('pcRecheck').onclick = () => loadPcChecks(true);
setTimeout(loadPcChecks, 2500);
setInterval(() => { if (!document.hidden) loadPcChecks(); }, 60000);

// Resume new orders after a pause set in DF Shop.
async function resumeShop(e) {
  if (e) e.stopPropagation();
  const b = $('shopBtn'); b.disabled = true; b.textContent = 'Resuming…';
  const r = await window.docufast.shopResume().catch(() => ({ ok: false, error: 'Could not resume.' }));
  b.disabled = false; b.textContent = 'Resume';
  if (!r.ok && typeof toast === 'function') toast(r.error);
}
