#Requires -Version 7.0
$ErrorActionPreference='Stop'
if(-not $env:AI_TMP_ROOT){ $env:AI_TMP_ROOT=[IO.Path]::GetTempPath().TrimEnd('\') }
function Get-Process { param($Name,$ErrorAction) @() }
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction) @() }
$AI_TASK_Base=[IO.Path]::GetFullPath($env:AI_TMP_ROOT)
$AI_TASK_Root=Join-Path $AI_TASK_Base ('ai-tmp_'+(Get-Date -Format yyyyMMdd_HHmmss)+'_smart-switch-edges_'+[guid]::NewGuid().ToString('N').Substring(0,8))
$AI_TASK_Plugin=Split-Path $PSScriptRoot
$AI_TASK_Source=Join-Path $AI_TASK_Plugin 'scripts/Switch-SmartContext.ps1'
function MakeCase([string]$Name) {
 $dir=Join-Path $AI_TASK_Root $Name
 New-Item -ItemType Directory -Path (Join-Path $dir 'node_modules') -Force|Out-Null
 '{"dependencies":{"billion-context":"1","other":"2"},"dsh":{"profile":{"bundles":["first","billion-context","last","dsh-wire-telemetry"]}}}' | Set-Content (Join-Path $dir 'package.json')
 "lockfileVersion: '9.0'`nimporters:`n  .:`n    dependencies:`n      other:`n        specifier: 2`n        version: 2`npackages: {}" | Set-Content (Join-Path $dir 'pnpm-lock.yaml')
 '# original patch' | Set-Content (Join-Path $dir 'cordis.patch.yml')
 return $dir
}
function Fingerprint([string]$Dir) { return ((@('package.json','pnpm-lock.yaml','cordis.patch.yml')|ForEach-Object {(Get-FileHash (Join-Path $Dir $_)).Hash}) -join ':') }
$AI_TASK_Passed=[Collections.Generic.List[string]]::new()
try {
 $dir=MakeCase 'fault';$before=Fingerprint $dir
 $copy=Join-Path $AI_TASK_Root 'fault-switch.ps1'
 $body=[IO.File]::ReadAllText($AI_TASK_Source)
 $needle='Write-SmartAtomic (Join-Path $Profile $AI_TASK_Name) $AI_TASK_New[$AI_TASK_Name]'
 if(-not $body.Contains($needle)){throw 'Fault injection anchor changed.'}
 $body=$body.Replace($needle,('if($AI_TASK_Name -eq ''pnpm-lock.yaml''){throw ''fixture-write-failure''}; '+$needle))
 [IO.File]::WriteAllText($copy,$body)
 $rejected=$false
 try {& $copy -Profile $dir -PluginRoot $AI_TASK_Plugin -BackupRoot (Join-Path $AI_TASK_Root 'fault-backups') | Out-Null} catch {$rejected=$_.Exception.Message -eq 'fixture-write-failure'}
 if(!$rejected -or (Fingerprint $dir) -ne $before -or (Test-Path (Join-Path $dir 'node_modules/dsh-smart-context'))){throw 'Failed switch was not rolled back.'}
 $AI_TASK_Passed.Add('injected-second-file-failure-rolls-back')

 $dir=MakeCase 'conflict'
 & $AI_TASK_Source -Profile $dir -PluginRoot $AI_TASK_Plugin -BackupRoot (Join-Path $AI_TASK_Root 'conflict-backups') | Out-Null
 $backup=(Get-ChildItem (Join-Path $AI_TASK_Root 'conflict-backups') -Directory)[0].FullName
 Add-Content (Join-Path $dir 'package.json') ' '
 $edited=Fingerprint $dir;$rejected=$false
 try {& $AI_TASK_Source -Mode Restore -Backup $backup -Profile $dir -PluginRoot $AI_TASK_Plugin -BackupRoot (Join-Path $AI_TASK_Root 'conflict-backups') | Out-Null} catch {$rejected=$true}
 if(!$rejected -or (Fingerprint $dir) -ne $edited){throw 'Concurrent profile edit was overwritten.'}
 $AI_TASK_Passed.Add('restore-preserves-subsequent-user-edit')

 $dir=MakeCase 'link-conflict';$before=Fingerprint $dir
 New-Item -ItemType Directory -Path (Join-Path $dir 'node_modules/dsh-smart-context')|Out-Null
 $rejected=$false
 try {& $AI_TASK_Source -Profile $dir -PluginRoot $AI_TASK_Plugin -BackupRoot (Join-Path $AI_TASK_Root 'link-backups') | Out-Null} catch {$rejected=$true}
 if(!$rejected -or (Fingerprint $dir) -ne $before){throw 'Conflicting plugin path accepted.'}
 $AI_TASK_Passed.Add('unexpected-plugin-path-rejected')

 $dir=MakeCase 'running';$before=Fingerprint $dir
 function Get-Process { param($Name,$ErrorAction) [pscustomobject]@{Name='DeepSeek Harness'} }
 $rejected=$false
 try {& $AI_TASK_Source -Profile $dir -PluginRoot $AI_TASK_Plugin -BackupRoot (Join-Path $AI_TASK_Root 'running-backups') | Out-Null} catch {$rejected=$true}
 if(!$rejected -or (Fingerprint $dir) -ne $before){throw 'Running host accepted.'}
 function Get-Process { param($Name,$ErrorAction) @() }
 $AI_TASK_Passed.Add('actual-host-name-rejected')

 $dir=MakeCase 'mutex';$before=Fingerprint $dir
 $key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(([IO.Path]::GetFullPath($dir)).ToLowerInvariant()))).Substring(0,24)
 $mutex=[Threading.Mutex]::new($false,('Local\DSHSmartContext_'+$key));$owned=$mutex.WaitOne(0)
 try {
  $runner=Join-Path $AI_TASK_Root 'mutex-child.ps1'
  $script="function Get-Process { param(`$Name,`$ErrorAction) @() }; function Get-CimInstance { param(`$ClassName,`$Filter,`$ErrorAction) @() }; try { & '$($AI_TASK_Source.Replace("'","''"))' -Profile '$($dir.Replace("'","''"))' -PluginRoot '$($AI_TASK_Plugin.Replace("'","''"))' -BackupRoot '$((Join-Path $AI_TASK_Root 'mutex-backups').Replace("'","''"))' -WhatIf; exit 2 } catch { if(`$_.Exception.Message -eq 'Another smart-context profile switch is in progress.'){exit 0};exit 3 }"
  [IO.File]::WriteAllText($runner,$script)
  & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File $runner
  if($LASTEXITCODE -ne 0 -or (Fingerprint $dir) -ne $before){throw 'OS mutex did not exclude a second process.'}
 } finally {if($owned){$mutex.ReleaseMutex()};$mutex.Dispose()}
 $AI_TASK_Passed.Add('cross-process-mutex-excludes-second-switch')
 $AI_TASK_Passed | ForEach-Object {"PASS $_"}
} finally {
 # Remove only known fixture junctions without following them before traversal.
 if(Test-Path $AI_TASK_Root){
  foreach($dir in Get-ChildItem $AI_TASK_Root -Directory){$link=Join-Path $dir.FullName 'node_modules/dsh-smart-context';if(Test-Path $link){$item=Get-Item $link -Force;if($item.LinkType -eq 'Junction'){[IO.Directory]::Delete($link)}}}
  $resolved=(Resolve-Path $AI_TASK_Root).Path
  if([IO.Path]::GetDirectoryName($resolved) -ne $AI_TASK_Base){throw 'Fixture cleanup path mismatch.'}
  Remove-Item -LiteralPath $resolved -Recurse -Force
 }
}
