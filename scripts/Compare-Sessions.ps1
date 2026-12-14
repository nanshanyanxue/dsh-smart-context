# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$Left,[Parameter(Mandatory=$true)][string]$Right,[string]$Session,[string]$LeftSession,[string]$RightSession,[switch]$Json)
$AI_TASK_args = @('--left', $Left, '--right', $Right)
if ($Json) { $AI_TASK_args += '--json' }
if ($Session) { $AI_TASK_args += @('--session', $Session) }
if ($LeftSession) { $AI_TASK_args += @('--left-session', $LeftSession) }
if ($RightSession) { $AI_TASK_args += @('--right-session', $RightSession) }
& node (Join-Path $PSScriptRoot 'compare-sessions.mjs') @AI_TASK_args
exit $LASTEXITCODE
