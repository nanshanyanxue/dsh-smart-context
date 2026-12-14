# SPDX-License-Identifier: MIT
# Run at packaging time, outside DSH. Only write a new pair into an empty output slot.
[CmdletBinding()]
param([Parameter(Mandatory)][string] $OutputDirectory)
$ErrorActionPreference='Stop'
if (-not $IsWindows -or -not [Environment]::Is64BitProcess) { throw 'Requires PowerShell 7 x64 on Windows' }
$compiler=Join-Path ([Environment]::GetFolderPath('Windows')) 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source=Join-Path $PSScriptRoot 'WindowsUninstallScan.cs'
$folder=Get-Item -LiteralPath $OutputDirectory
if (-not $folder.PSIsContainer -or $folder.LinkType -or $folder.PSProvider.Name -ne 'FileSystem') {
    throw 'Use an ordinary local build directory'
}
$program=Join-Path $folder.FullName 'WindowsUninstallScan.exe'
$manifest=Join-Path $folder.FullName 'WindowsUninstallScan.json'
if ((Test-Path -LiteralPath $program) -or (Test-Path -LiteralPath $manifest)) { throw 'Build destination is occupied' }
& $compiler /nologo /platform:x64 /target:exe /optimize+ /noconfig /reference:System.dll "/out:$program" $source
if ($LASTEXITCODE -ne 0) { throw "C# build failed ($LASTEXITCODE)" }
$result=[ordered]@{
    version=1
    source=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
    binary=(Get-FileHash -LiteralPath $program -Algorithm SHA256).Hash.ToLowerInvariant()
}
$result | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
[pscustomobject]$result
