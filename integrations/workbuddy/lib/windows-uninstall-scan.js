// SPDX-License-Identifier: MIT
// One fresh, read-only registry snapshot per discovery. No saved paths, keys
// or login material. Keep input to -Command entirely static.
import { execFile } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WINDOWS_REGISTRY_ROOTS = Object.freeze([
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]);

// Only these fixed roots enter the command. Registry values leave the child as
// JSON data and are never evaluated. Missing and unreadable are distinct.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$roots = @(${WINDOWS_REGISTRY_ROOTS.map(root => "'" + root + "'").join(',')})
$checked = 0
$rows = @(
  foreach ($path in $roots) {
    $hive = if ($path.StartsWith('HKCU\')) { [Microsoft.Win32.Registry]::CurrentUser } else { [Microsoft.Win32.Registry]::LocalMachine }
    $root = $hive.OpenSubKey($path.Substring(5), $false)
    if ($null -ne $root) {
      try {
        $pending = [Collections.Generic.Stack[string]]::new()
        foreach ($child in $root.GetSubKeyNames()) { $pending.Push($child) }
        while ($pending.Count -gt 0) {
          $name = $pending.Pop()
          $key = $root.OpenSubKey($name, $false)
          if ($null -eq $key) { throw 'unreadable subkey' }
          try {
            foreach ($child in $key.GetSubKeyNames()) { $pending.Push($name + '\' + $child) }
            $display = [string]$key.GetValue('DisplayName')
            if ($display.IndexOf('WorkBuddy', [StringComparison]::Ordinal) -ge 0) {
              [pscustomobject]@{
                displayName = $display
                displayIcon = [string]$key.GetValue('DisplayIcon')
                installLocation = [string]$key.GetValue('InstallLocation')
                uninstallString = [string]$key.GetValue('UninstallString')
              }
            }
          } finally { $key.Close() }
        }
      } finally { $root.Close() }
    }
    $checked++
  }
)
ConvertTo-Json -InputObject @{ checked = $checked; rows = $rows } -Depth 4 -Compress
`;

// Optional build-time accelerator. A missing or unverified pair uses the
// same PowerShell path as before. Never compile, install or cache discovery
// results on the request path. A started scan is authoritative even on error.
const program = fileURLToPath(new URL('./WindowsUninstallScan.exe', import.meta.url));
const manifest = fileURLToPath(new URL('./WindowsUninstallScan.json', import.meta.url));
const source = fileURLToPath(new URL('../scripts/WindowsUninstallScan.cs', import.meta.url));
export function verifiedScanner(io = { lstatSync, readFileSync }) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  try {
    const read = (path,limit) => {
      const stat = io.lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > limit) throw Error('package');
      return io.readFileSync(path);
    };
    const expected = JSON.parse(read(manifest, 1024).toString('utf8'));
    if (expected.version === 1 && expected.source === hash('sha256',read(source,65536),'hex') &&
        expected.binary === hash('sha256',read(program,65536),'hex')) return program;
  } catch { /* Incomplete or unsupported package. Use the bundled script. */ }
}

export function queryWindowsUninstallRoots({ interpreter, signal, timeout, maxBuffer }, run = execFile, scanner = verifiedScanner) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Windows uninstall scan incomplete'));
    if (signal.aborted) return fail();
    const exe = scanner();
    const args = exe ? [] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script];
    run(exe ?? interpreter, args, {
      windowsHide: true, encoding: 'utf8', timeout, maxBuffer, signal,
    }, (error, stdout) => {
      if (error || signal.aborted) return fail();
      try {
        const doc = JSON.parse(stdout);
        if (doc?.checked !== WINDOWS_REGISTRY_ROOTS.length || !Array.isArray(doc.rows)) return fail();
        for (const row of doc.rows) {
          if (!row || !['displayName', 'displayIcon', 'installLocation', 'uninstallString']
            .every(key => typeof row[key] === 'string' && !/[\r\n\0]/u.test(row[key]))) return fail();
        }
        resolve(doc.rows);
      } catch { fail(); }
    });
  });
}
