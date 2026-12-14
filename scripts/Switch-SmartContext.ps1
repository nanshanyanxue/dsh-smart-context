#Requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Smart','Restore')][string]$Mode='Smart',[string]$Profile=(Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),[string]$PluginRoot=(Split-Path $PSScriptRoot),[string]$BackupRoot=(Join-Path $env:USERPROFILE '.dsh\backups\smart-context'),[string]$Backup)
$ErrorActionPreference='Stop'
if (Get-Process -Name 'DeepSeek Harness','DeepSeek','dsh' -ErrorAction SilentlyContinue) { throw 'Exit DSH before switching.' }
$AI_TASK_Nodes=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
foreach($AI_TASK_Node in $AI_TASK_Nodes){
 if(-not $AI_TASK_Node.CommandLine){throw 'Node command line unavailable; cannot exclude active DSH.'}
 if($AI_TASK_Node.CommandLine -match '(?i)deepseek harness|[\\/]dsh(?:[\\/]|\b)|[\\/]\.dsh[\\/]'){throw 'Exit DSH Node processes before switching.'}
}
$Profile=[IO.Path]::GetFullPath($Profile); $PluginRoot=[IO.Path]::GetFullPath($PluginRoot)
$AI_TASK_LockKey=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Profile.ToLowerInvariant()))).Substring(0,24)
$AI_TASK_Mutex=[Threading.Mutex]::new($false,('Local\DSHSmartContext_'+$AI_TASK_LockKey))
$AI_TASK_Locked=$false
try {
 try {$AI_TASK_Locked=$AI_TASK_Mutex.WaitOne(0)} catch [Threading.AbandonedMutexException] {$AI_TASK_Locked=$true}
 if(-not $AI_TASK_Locked){throw 'Another smart-context profile switch is in progress.'}
$AI_TASK_Link=Join-Path $Profile 'node_modules\dsh-smart-context'
$AI_TASK_Names=@('package.json','pnpm-lock.yaml','cordis.patch.yml')
function Get-SmartHash([byte[]]$Bytes) { if($null -eq $Bytes){return 'ABSENT'}; [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes)) }
function Test-SmartLink { $AI_TASK_Item=Get-Item -LiteralPath $AI_TASK_Link -Force -ErrorAction SilentlyContinue; return ($AI_TASK_Item -and $AI_TASK_Item.LinkType -eq 'Junction' -and [IO.Path]::GetFullPath($AI_TASK_Item.Target).TrimEnd('\') -eq $PluginRoot.TrimEnd('\')) }
function Confirm-PlainPath([string]$Path) {
 $p=[IO.Path]::GetFullPath($Path)
 while($p){
  $i=Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if($i -and ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Unexpected reparse point: $p"}
  $parent=Split-Path -Parent $p; if($parent -eq $p){break}; $p=$parent
 }
}
foreach($p in @($Profile,$PluginRoot,$BackupRoot)){Confirm-PlainPath $p}
foreach($n in $AI_TASK_Names){Confirm-PlainPath (Join-Path $Profile $n)}
Confirm-PlainPath (Join-Path $Profile 'node_modules')
if($Backup){Confirm-PlainPath $Backup; foreach($n in @('state.json')+$AI_TASK_Names){Confirm-PlainPath (Join-Path $Backup $n)}}
$AI_TASK_Current=@{}; $AI_TASK_New=@{}
foreach($AI_TASK_Name in $AI_TASK_Names) {
 $AI_TASK_Path=Join-Path $Profile $AI_TASK_Name
 $AI_TASK_Current[$AI_TASK_Name]=if(Test-Path -LiteralPath $AI_TASK_Path){[IO.File]::ReadAllBytes($AI_TASK_Path)}else{$null}
}
if(Test-Path -LiteralPath $AI_TASK_Link){if(-not (Test-SmartLink)){throw 'Plugin link conflicts with another target.'}}
$AI_TASK_Created= -not (Test-Path -LiteralPath $AI_TASK_Link)
if($Mode -eq 'Restore') {
 if(-not $Backup){throw 'Restore requires Backup.'}
 if(-not (Test-SmartLink)){throw 'Restore link missing or changed.'}
 $AI_TASK_State=Get-Content -LiteralPath (Join-Path $Backup 'state.json') -Raw | ConvertFrom-Json -AsHashtable
 if($AI_TASK_State.Profile -ne $Profile -or $AI_TASK_State.PluginRoot -ne $PluginRoot){throw 'Backup scope mismatch.'}
 if($AI_TASK_State.CreatedLink -isnot [bool]){throw 'Invalid backup state schema.'}
 foreach($AI_TASK_Name in $AI_TASK_Names){
  if($AI_TASK_State.Existed[$AI_TASK_Name] -isnot [bool] -or $AI_TASK_State.Original[$AI_TASK_Name] -notmatch '^(ABSENT|[A-Fa-f0-9]{64})$' -or $AI_TASK_State.Expected[$AI_TASK_Name] -notmatch '^(ABSENT|[A-Fa-f0-9]{64})$'){throw 'Invalid backup state schema.'}
  if((Get-SmartHash $AI_TASK_Current[$AI_TASK_Name]) -ne $AI_TASK_State.Expected[$AI_TASK_Name]){throw 'Profile changed since switch; restore refused.'}
  $AI_TASK_New[$AI_TASK_Name]=if($AI_TASK_State.Existed[$AI_TASK_Name]){[IO.File]::ReadAllBytes((Join-Path $Backup $AI_TASK_Name))}else{$null}
  if((Get-SmartHash $AI_TASK_New[$AI_TASK_Name]) -ne $AI_TASK_State.Original[$AI_TASK_Name]){throw 'Backup integrity mismatch.'}
 }
} else {
 $AI_TASK_Patch=[Text.Encoding]::UTF8.GetString($AI_TASK_Current['cordis.patch.yml'] ?? [byte[]]@())
 if($AI_TASK_Patch -match '(?m)^\s*(?:-\s*)?(?:name|id):\s*["'']?(?:billion-context|dsh-wire-telemetry|smart-context)(?:["''/\s]|$)' -or
    $AI_TASK_Patch -match '(?m)^\s*(?:-\s*)?name:\s*["'']?dsh-context(?:["''/\s]|$)'){throw 'Review legacy plugin overrides before switching.'}
 $AI_TASK_PluginPackage=Get-Content -LiteralPath (Join-Path $PluginRoot 'package.json') -Raw |ConvertFrom-Json
 if($AI_TASK_PluginPackage.name -ne 'dsh-smart-context' -or $AI_TASK_PluginPackage.main -ne './host.js'){throw 'Missing integrated Smart Context.'}
 foreach($n in @('host.js','web.js','scripts\profile-plan.mjs','cordis.patch.yml')){
  $p=Join-Path $PluginRoot $n
  Confirm-PlainPath $p
  if(-not (Test-Path -LiteralPath $p -PathType Leaf)){throw 'Incomplete plugin.'}
 }
 $AI_TASK_Plan=& node (Join-Path $PluginRoot 'scripts\profile-plan.mjs') $Profile $PluginRoot (Get-SmartHash $AI_TASK_Current['package.json']) (Get-SmartHash $AI_TASK_Current['pnpm-lock.yaml'])
 if($LASTEXITCODE -or !$AI_TASK_Plan){throw 'Profile rejected. No changes made.'}
 $AI_TASK_Change=$AI_TASK_Plan|ConvertFrom-Json
 $AI_TASK_New['package.json']=[Convert]::FromBase64String($AI_TASK_Change.package)
 $AI_TASK_New['pnpm-lock.yaml']=[Convert]::FromBase64String($AI_TASK_Change.lock)
 $AI_TASK_New['cordis.patch.yml']=$AI_TASK_Current['cordis.patch.yml']
 if((Test-SmartLink) -and (Get-SmartHash $AI_TASK_New['package.json']) -eq (Get-SmartHash $AI_TASK_Current['package.json']) -and
   (Get-SmartHash $AI_TASK_New['pnpm-lock.yaml']) -eq (Get-SmartHash $AI_TASK_Current['pnpm-lock.yaml'])){
   Write-Output 'Smart already applied; unchanged.'
   return
 }
}
if(-not $PSCmdlet.ShouldProcess($Profile,"$Mode smart context with verified backup")){return}
$AI_TASK_Save=Join-Path $BackupRoot ((Get-Date -Format 'yyyyMMdd_HHmmss')+'_DSH智能上下文_'+[guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($AI_TASK_Save)|Out-Null
$AI_TASK_Record=@{Profile=$Profile;PluginRoot=$PluginRoot;CreatedLink=$AI_TASK_Created;Original=@{};Expected=@{};Existed=@{}}
foreach($AI_TASK_Name in $AI_TASK_Names){
 $AI_TASK_Bytes=$AI_TASK_Current[$AI_TASK_Name]
 $AI_TASK_Record.Existed[$AI_TASK_Name]=$null -ne $AI_TASK_Bytes
 $AI_TASK_Record.Original[$AI_TASK_Name]=Get-SmartHash $AI_TASK_Bytes
 $AI_TASK_Record.Expected[$AI_TASK_Name]=Get-SmartHash $AI_TASK_New[$AI_TASK_Name]
 if($null -ne $AI_TASK_Bytes){[IO.File]::WriteAllBytes((Join-Path $AI_TASK_Save $AI_TASK_Name),$AI_TASK_Bytes);if((Get-SmartHash ([IO.File]::ReadAllBytes((Join-Path $AI_TASK_Save $AI_TASK_Name)))) -ne (Get-SmartHash $AI_TASK_Bytes)){throw 'Backup verification failed.'}}
}
$AI_TASK_Record|ConvertTo-Json -Depth 10|Set-Content -LiteralPath (Join-Path $AI_TASK_Save 'state.json') -Encoding utf8
"# DSH switch backup`nTime: $(Get-Date -Format o)`nOriginal: $Profile`nBackup: $AI_TASK_Save`nMode: $Mode`nSHA256 and original bytes: state.json and adjacent files."|Set-Content -LiteralPath (Join-Path $AI_TASK_Save 'MANIFEST.md')
$AI_TASK_Manifest=Join-Path $BackupRoot 'MANIFEST.md'
Confirm-PlainPath $AI_TASK_Manifest
Add-Content -LiteralPath $AI_TASK_Manifest -Encoding utf8 -Value ("- $(Get-Date -Format o) · DSH Smart Context $Mode · $Profile → $AI_TASK_Save · state.json 记录原始字节校验值和目录联接状态")
foreach($AI_TASK_Name in $AI_TASK_Names){$AI_TASK_Path=Join-Path $Profile $AI_TASK_Name;$AI_TASK_Now=if(Test-Path -LiteralPath $AI_TASK_Path){[IO.File]::ReadAllBytes($AI_TASK_Path)}else{$null};if((Get-SmartHash $AI_TASK_Now) -ne (Get-SmartHash $AI_TASK_Current[$AI_TASK_Name])){throw 'Concurrent profile edit; refused.'}}
function Write-SmartAtomic([string]$Path,[byte[]]$Bytes,[string]$Expected) {
 Confirm-PlainPath $Path
 $now=if(Test-Path -LiteralPath $Path){[IO.File]::ReadAllBytes($Path)}else{$null}
 if((Get-SmartHash $now) -ne $Expected){throw 'Concurrent profile edit; refused.'}
 if($null -eq $Bytes){if(Test-Path -LiteralPath $Path){[IO.File]::Delete($Path)};return}
 $tmp=$Path+'.smart-'+[guid]::NewGuid().ToString('N')+'.tmp'
 try {
  [IO.File]::WriteAllBytes($tmp,$Bytes)
  $now=if(Test-Path -LiteralPath $Path){[IO.File]::ReadAllBytes($Path)}else{$null}
  if((Get-SmartHash $now) -ne $Expected){throw 'Concurrent profile edit; refused.'}
  [IO.File]::Move($tmp,$Path,$true)
 } finally {if([IO.File]::Exists($tmp)){[IO.File]::Delete($tmp)}}
}
$AI_TASK_Written=[Collections.Generic.List[string]]::new()
$AI_TASK_LinkMade=$false
try {
 foreach($AI_TASK_Name in $AI_TASK_Names){
  if((Get-SmartHash $AI_TASK_Current[$AI_TASK_Name]) -eq (Get-SmartHash $AI_TASK_New[$AI_TASK_Name])){continue}
  Write-SmartAtomic (Join-Path $Profile $AI_TASK_Name) $AI_TASK_New[$AI_TASK_Name] (Get-SmartHash $AI_TASK_Current[$AI_TASK_Name])
  $AI_TASK_Written.Add($AI_TASK_Name)
 }
 if($Mode -eq 'Smart' -and $AI_TASK_Created){New-Item -ItemType Junction -Path $AI_TASK_Link -Target $PluginRoot|Out-Null; $AI_TASK_LinkMade=$true}
 if($Mode -eq 'Restore' -and $AI_TASK_State.CreatedLink){if(-not (Test-SmartLink)){throw 'Restore link changed.'};[IO.Directory]::Delete($AI_TASK_Link)}
} catch {
 $failure=$_
 if($AI_TASK_LinkMade -and (Test-SmartLink)){[IO.Directory]::Delete($AI_TASK_Link)}
 foreach($n in $AI_TASK_Written){
  try {Write-SmartAtomic (Join-Path $Profile $n) $AI_TASK_Current[$n] (Get-SmartHash $AI_TASK_New[$n])} catch {Write-Warning "Rollback refused for $n : $_"}
 }
 throw $failure
}
Write-Output "Mode=$Mode Backup=$AI_TASK_Save"
} finally {
 if($AI_TASK_Locked){$AI_TASK_Mutex.ReleaseMutex()}
 $AI_TASK_Mutex.Dispose()
}
