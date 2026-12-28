// Scanning on Windows (WIA, built into Windows): any scanner whose maker's driver is installed,
// USB or network (HP Smart Tank, DeskJet, LaserJet MFP, Canon, Epson, Brother...).
// The shop portal inside the app asks for a page; this scans it from the glass and answers a JPEG
// (base64, longest side 2480 px, under 3.5 MB). Values go to PowerShell as environment variables,
// never pasted into the script.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const JPEG_ID = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}';

function run(script, env, timeoutMs) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: timeoutMs, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}
// The last line of output is the JSON answer.
function answer(r, fallback) {
  const line = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  try { return JSON.parse(line); } catch { /* fall through */ }
  const why = (r.stderr || (r.err && r.err.message) || '').trim();
  return { ok: false, error: fallback + (why ? ' (' + why.split(/\r?\n/)[0].slice(0, 160) + ')' : '') };
}

// Scanners Windows knows: [{id, name}].
const FIND = `
$ErrorActionPreference = 'Stop'
try {
  $dm = New-Object -ComObject WIA.DeviceManager
  $list = @()
  foreach ($d in $dm.DeviceInfos) {
    if ($d.Type -eq 1) { $list += @{ id = [string]$d.DeviceID; name = [string]$d.Properties.Item('Name').Value } }
  }
  if ($list.Count -eq 0) { Write-Output (@{ ok = $false; error = 'NONE' } | ConvertTo-Json -Compress); exit }
  Write-Output (@{ ok = $true; scanners = @($list) } | ConvertTo-Json -Compress -Depth 4)
} catch { Write-Output (@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress) }
`;

async function findScanners() {
  if (process.platform !== 'win32') return { ok: false, error: 'Scanning works on Windows.' };
  const a = answer(await run(FIND, {}, 30000), 'Could not ask Windows for scanners');
  if (!a.ok) return { ok: false, error: a.error === 'NONE' ? 'No scanner found. Install the printer maker\'s scanner driver (for HP: HP Smart or the full HP driver), check it is on, then try again.' : a.error };
  const list = Array.isArray(a.scanners) ? a.scanners : [a.scanners];
  return { ok: true, scanners: list, name: list[0].name, id: list[0].id };
}

// One page from the glass. DF_ID: scanner (empty = first), DF_COLOR 1/0, DF_DPI, DF_OUT: file to write.
const SCAN = `
$ErrorActionPreference = 'Stop'
function SetP($props, $id, $v) { foreach ($p in $props) { if ($p.PropertyID -eq $id) { try { $p.Value = $v } catch {} } } }
function GetP($props, $id) { foreach ($p in $props) { if ($p.PropertyID -eq $id) { return $p.Value } }; return $null }
try {
  $dm = New-Object -ComObject WIA.DeviceManager
  $info = $null
  foreach ($d in $dm.DeviceInfos) { if ($d.Type -eq 1 -and ($env:DF_ID -eq '' -or $d.DeviceID -eq $env:DF_ID)) { $info = $d; break } }
  if ($info -eq $null) { Write-Output (@{ ok = $false; error = 'The scanner is not connected.' } | ConvertTo-Json -Compress); exit }
  $dev = $info.Connect()
  SetP $dev.Properties 3088 2                          # WIA_DPS_DOCUMENT_HANDLING_SELECT: 2 = flatbed (glass), 1 = feeder
  $item = $dev.Items.Item(1)
  $dpi = [int]$env:DF_DPI
  SetP $item.Properties 6146 ($(if ($env:DF_COLOR -eq '1') { 1 } else { 2 }))   # intent: colour / greyscale
  SetP $item.Properties 6147 $dpi; SetP $item.Properties 6148 $dpi             # resolution
  SetP $item.Properties 6149 0; SetP $item.Properties 6150 0                     # start at the corner
  $bedW = GetP $dev.Properties 3074; $bedH = GetP $dev.Properties 3075           # glass size, 1/1000 inch
  $w = [int]([Math]::Min(8268, $(if ($bedW) { $bedW } else { 8268 })) * $dpi / 1000)
  $h = [int]([Math]::Min(11693, $(if ($bedH) { $bedH } else { 11693 })) * $dpi / 1000)
  SetP $item.Properties 6151 $w; SetP $item.Properties 6152 $h                   # A4 or the glass, if smaller
  $img = $item.Transfer('${JPEG_ID}')
  $ip = New-Object -ComObject WIA.ImageProcess
  $ip.Filters.Add($ip.FilterInfos.Item('Scale').FilterID)
  $ip.Filters.Item(1).Properties.Item('MaximumWidth').Value = 2480
  $ip.Filters.Item(1).Properties.Item('MaximumHeight').Value = 3508
  $ip.Filters.Item(1).Properties.Item('PreserveAspectRatio').Value = $true
  $ip.Filters.Add($ip.FilterInfos.Item('Convert').FilterID)
  $ip.Filters.Item(2).Properties.Item('FormatID').Value = '${JPEG_ID}'
  foreach ($q in 85, 72, 60, 48) {
    $ip.Filters.Item(2).Properties.Item('Quality').Value = $q
    $out = $ip.Apply($img)
    if (Test-Path $env:DF_OUT) { Remove-Item $env:DF_OUT }
    $out.SaveFile($env:DF_OUT)
    if ((Get-Item $env:DF_OUT).Length -le 3500000) { break }
  }
  Write-Output (@{ ok = $true; name = [string]$info.Properties.Item('Name').Value } | ConvertTo-Json -Compress)
} catch {
  $m = $_.Exception.Message
  if ($m -match '0x80210006|busy') { $m = 'The scanner is busy. Wait a moment and try again.' }
  elseif ($m -match '0x80210003|paper|no document') { $m = 'No page found. Put the page face down on the glass and close the lid.' }
  elseif ($m -match '0x80210005|offline|0x80210015') { $m = 'The scanner is off or not connected.' }
  Write-Output (@{ ok = $false; error = $m } | ConvertTo-Json -Compress)
}
`;

async function scanPage(opts = {}, scannerId = '') {
  if (process.platform !== 'win32') return { ok: false, error: 'Scanning works on Windows.' };
  const dpi = [150, 200, 300].includes(Number(opts.dpi)) ? Number(opts.dpi) : 300;
  const out = path.join(os.tmpdir(), `docufast-scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
  try {
    const a = answer(await run(SCAN, { DF_ID: String(scannerId || ''), DF_COLOR: opts.color === false ? '0' : '1', DF_DPI: String(dpi), DF_OUT: out }, 120000), 'The scan did not work');
    if (!a.ok) return a;
    const buf = fs.readFileSync(out);
    if (!(buf[0] === 0xff && buf[1] === 0xd8)) return { ok: false, error: 'The scanner did not send a photo (JPEG).' };
    return { ok: true, name: a.name, jpeg: buf.toString('base64') };
  } catch (e) {
    return { ok: false, error: e.message || 'The scan did not work.' };
  } finally { try { fs.unlinkSync(out); } catch { /* not made */ } }
}

module.exports = { findScanners, scanPage, _test: { FIND, SCAN, answer } };
