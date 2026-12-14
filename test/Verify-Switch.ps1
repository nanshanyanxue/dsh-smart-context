#Requires -Version 7.0
$ErrorActionPreference='Stop'
if(-not $env:AI_TMP_ROOT){ $env:AI_TMP_ROOT=[IO.Path]::GetTempPath().TrimEnd('\') }
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction) @() }
function Get-Process { param($Name,$ErrorAction) @() }
$AI_TASK_Root=Join-Path $env:AI_TMP_ROOT ('ai-tmp_'+(Get-Date -Format 'yyyyMMdd_HHmmss')+'_switch_'+[guid]::NewGuid().ToString('N'))
$AI_TASK_Profile=Join-Path $AI_TASK_Root 'profile'
$AI_TASK_Backups=Join-Path $AI_TASK_Root 'backups'
$AI_TASK_Plugin=Split-Path $PSScriptRoot
$AI_TASK_Script=Join-Path $AI_TASK_Plugin 'scripts\Switch-SmartContext.ps1'
try {
 New-Item -ItemType Directory -Path (Join-Path $AI_TASK_Profile 'node_modules') -Force|Out-Null
 '{"dependencies":{"billion-context":"1"},"dsh":{"profile":{"bundles":["other","billion-context","billion-context/sub","dsh-wire-telemetry","last"]}}}'|Set-Content (Join-Path $AI_TASK_Profile 'package.json')
 "lockfileVersion: '9.0'`nimporters:`n  .:`n    dependencies:`n      billion-context:`n        specifier: 1`n        version: 1`npackages: {}"|Set-Content (Join-Path $AI_TASK_Profile 'pnpm-lock.yaml')
 '# untouched'|Set-Content (Join-Path $AI_TASK_Profile 'cordis.patch.yml')
 $AI_TASK_LockHash=(Get-FileHash (Join-Path $AI_TASK_Profile 'pnpm-lock.yaml')).Hash
 $AI_TASK_PatchTime=(Get-Item (Join-Path $AI_TASK_Profile 'cordis.patch.yml')).LastWriteTimeUtc
 $AI_TASK_Hash=(Get-FileHash (Join-Path $AI_TASK_Profile 'package.json')).Hash
 & $AI_TASK_Script -Profile $AI_TASK_Profile -PluginRoot $AI_TASK_Plugin -BackupRoot $AI_TASK_Backups -WhatIf
 if(Test-Path $AI_TASK_Backups){throw 'WhatIf wrote backup'}
 & $AI_TASK_Script -Profile $AI_TASK_Profile -PluginRoot $AI_TASK_Plugin -BackupRoot $AI_TASK_Backups
 & $AI_TASK_Script -Profile $AI_TASK_Profile -PluginRoot $AI_TASK_Plugin -BackupRoot $AI_TASK_Backups
 if(@(Get-ChildItem $AI_TASK_Backups -Directory).Count -ne 1){throw 'Smart not idempotent'}
 $AI_TASK_Backup=(Get-ChildItem $AI_TASK_Backups -Directory)[0].FullName
 $AI_TASK_Package=Get-Content (Join-Path $AI_TASK_Profile 'package.json') -Raw|ConvertFrom-Json
 if(($AI_TASK_Package.dsh.profile.bundles -join ',') -ne 'other,last,dsh-smart-context'){throw 'bundle order'}
 & $AI_TASK_Script -Mode Restore -Backup $AI_TASK_Backup -Profile $AI_TASK_Profile -PluginRoot $AI_TASK_Plugin -BackupRoot $AI_TASK_Backups
 if((Get-FileHash (Join-Path $AI_TASK_Profile 'package.json')).Hash -ne $AI_TASK_Hash){throw 'bytes differ'}
 if((Get-FileHash (Join-Path $AI_TASK_Profile 'pnpm-lock.yaml')).Hash -ne $AI_TASK_LockHash){throw 'Lock bytes differ'}
 if((Get-Item (Join-Path $AI_TASK_Profile 'cordis.patch.yml')).LastWriteTimeUtc -ne $AI_TASK_PatchTime){throw 'Unrelated settings rewritten'}
 if(Test-Path (Join-Path $AI_TASK_Profile 'node_modules/dsh-smart-context')){throw 'New link not removed'}
 'Switch fixture passed'
} finally {
 $AI_TASK_Link=Join-Path $AI_TASK_Profile 'node_modules\dsh-smart-context'
 if(Test-Path $AI_TASK_Link){[IO.Directory]::Delete($AI_TASK_Link)}
 if([IO.Path]::GetFullPath($AI_TASK_Root).StartsWith([IO.Path]::GetFullPath($env:AI_TMP_ROOT)+[IO.Path]::DirectorySeparatorChar)){Remove-Item -LiteralPath $AI_TASK_Root -Recurse -Force}
}
