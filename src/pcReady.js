// "Is this PC ready to take orders?" checks, and the one-click fix for the PDF printing engine.
// Every check reports what it actually found. Nothing here blocks printing by itself.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// SumatraPDF is the small, free program that prints PDFs silently with the right paper, colour and duplex.
// The installer carries a copy. If a PC does not have one, it is fetched once from the official site.
const SUMATRA_VERSION = '3.5.2';
const SUMATRA_URLS = [
  `https://www.sumatrapdfreader.org/dl/rel/${SUMATRA_VERSION}/SumatraPDF-${SUMATRA_VERSION}-64.zip`,
  `https://github.com/sumatrapdfreader/sumatrapdf/releases/download/${SUMATRA_VERSION}rel/SumatraPDF-${SUMATRA_VERSION}-64.zip`,
];

const run = (cmd, args, timeout, env) => new Promise(resolve =>
  execFile(cmd, args, { windowsHide: true, timeout, env: env || process.env }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));

const exists = p => { try { return fs.existsSync(p); } catch { return false; } };

// Windows 10 is build 10.0.x. Older systems (7, 8) cannot run this app.
function windowsCheck() {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(os.release());
  const major = m ? parseInt(m[1], 10) : 0, build = m ? parseInt(m[3], 10) : 0;
  if (process.platform !== 'win32') return { id: 'windows', label: 'Windows PC', state: 'bad', detail: 'DocuFast prints from a Windows 10 or 11 PC.' };
  if (major >= 10) return { id: 'windows', label: 'Windows version', state: 'ok', detail: build >= 22000 ? 'Windows 11' : 'Windows 10' };
  return { id: 'windows', label: 'Windows version', state: 'bad', detail: 'This PC runs an old Windows. DocuFast needs Windows 10 or 11.' };
}

async function internetCheck(cloudUrl) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 7000);
    const r = await fetch(cloudUrl + '/api/config', { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(t);
    return r.ok ? { id: 'internet', label: 'Internet and DocuFast server', state: 'ok', detail: 'Connected' }
                : { id: 'internet', label: 'Internet and DocuFast server', state: 'bad', detail: 'The DocuFast server answered with an error (' + r.status + '). Try again in a minute.' };
  } catch {
    return { id: 'internet', label: 'Internet and DocuFast server', state: 'bad', detail: 'Could not reach DocuFast. Check this PC\'s internet connection.', action: 'recheck' };
  }
}

// Microsoft Word or LibreOffice: only needed to print Word files (.doc, .docx, .rtf, .odt).
async function wordCheck() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const lo = [path.join(pf, 'LibreOffice', 'program', 'soffice.exe'), path.join(pf86, 'LibreOffice', 'program', 'soffice.exe')].find(exists);
  let word = false;
  for (const view of ['/reg:64', '/reg:32']) {
    const r = await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Winword.exe', view], 8000);
    if (!r.err && /winword\.exe/i.test(r.stdout)) { word = true; break; }
  }
  if (word) return { id: 'word', label: 'Printing Word files', state: 'ok', detail: 'Microsoft Word found' };
  if (lo) return { id: 'word', label: 'Printing Word files', state: 'ok', detail: 'LibreOffice found' };
  return { id: 'word', label: 'Printing Word files', state: 'warn', detail: 'Neither Microsoft Word nor LibreOffice is installed. PDF and photo orders print fine, but Word files cannot. Installing LibreOffice (free) fixes this.', action: 'libreoffice' };
}

function bundledSumatra(resourcesDir) { return path.join(resourcesDir, 'sumatra', 'SumatraPDF.exe'); }
function downloadedSumatra(userDataDir) { return path.join(userDataDir, 'sumatra', 'SumatraPDF.exe'); }

// Downloads the portable SumatraPDF into this app's own data folder (no admin rights needed).
async function installSumatra(userDataDir) {
  const destDir = path.join(userDataDir, 'sumatra');
  const dest = path.join(destDir, 'SumatraPDF.exe');
  fs.mkdirSync(destDir, { recursive: true });
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12",
    "$urls=$env:DF_URLS -split '\\|'",
    "$tmp=Join-Path $env:TEMP ('df-sumatra-'+[guid]::NewGuid().ToString('N'))",
    "New-Item -ItemType Directory -Path $tmp | Out-Null",
    "$zip=Join-Path $tmp 's.zip'; $ok=$false",
    "foreach($u in $urls){ try { Invoke-WebRequest -Uri $u -OutFile $zip -UseBasicParsing -TimeoutSec 90; if((Get-Item $zip).Length -gt 1000000){ $ok=$true; break } } catch {} }",
    "if(-not $ok){ throw 'Could not download the PDF printing engine.' }",
    "Expand-Archive -Path $zip -DestinationPath $tmp -Force",
    "$exe=Get-ChildItem $tmp -Filter *.exe -Recurse | Select-Object -First 1",
    "if(-not $exe -or $exe.Length -lt 1000000){ throw 'The downloaded file was not the PDF printing engine.' }",
    "$b=[IO.File]::ReadAllBytes($exe.FullName)[0..1]; if($b[0] -ne 77 -or $b[1] -ne 90){ throw 'The downloaded file was not a Windows program.' }",
    "Copy-Item $exe.FullName $env:DF_DEST -Force",
    "$h=(Get-FileHash $env:DF_DEST -Algorithm SHA256).Hash",
    "Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue",
    "Write-Output ('OK ' + $h)",
  ].join('\n');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], 180000,
    { ...process.env, DF_URLS: SUMATRA_URLS.join('|'), DF_DEST: dest });
  const out = r.stdout.trim();
  if (r.err || !/^OK /m.test(out) || !exists(dest)) {
    const why = (r.stderr || out || (r.err && r.err.message) || '').trim().split('\n')[0].slice(0, 200);
    return { ok: false, error: why || 'Could not install the PDF printing engine.' };
  }
  return { ok: true, path: dest, sha256: out.split(/\s+/).pop() };
}

module.exports = { windowsCheck, internetCheck, wordCheck, installSumatra, bundledSumatra, downloadedSumatra, SUMATRA_VERSION, SUMATRA_URLS };
