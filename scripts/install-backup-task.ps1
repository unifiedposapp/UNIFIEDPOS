# ─── Register the daily backup Scheduled Task ─────────────────────────────────
# Creates an idempotent Windows Scheduled Task that runs scripts/scheduled-backup
# .mjs (pg_dump + retention, optional restore verification) once a day. Runs as
# the CURRENT USER (no elevation required); it fires while the user is logged on.
# Re-running replaces the existing task.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1 -At 02:00 -Keep 14 -Verify
param(
  [string]$TaskName = 'UnifiedPOS-Backup',
  [string]$At = '02:00',
  [int]$Keep = 14,
  [switch]$Verify,
  [string]$Repo = 'c:\Users\Jmediaking\Desktop\UNIFIEDPOS AUDITED DEPLOYMENT\The ultimate architecture'
)
$ErrorActionPreference = 'Stop'

$node = (Get-Command node).Source
$scriptPath = Join-Path $Repo 'scripts\scheduled-backup.mjs'
# NOTE: do not name this $args - that is a PowerShell automatic variable.
$argLine = '"{0}" --keep={1}' -f $scriptPath, $Keep
if ($Verify) { $argLine += ' --verify' }

$action = New-ScheduledTaskAction -Execute $node -Argument $argLine -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
  -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 5)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description 'Daily pg_dump backup + retention (and optional restore verification) for Unified POS' -Force | Out-Null

Write-Output ("Registered task '{0}': node {1} daily at {2}" -f $TaskName, $argLine, $At)
