# ─── Register the local-prod watchdog Scheduled Task ──────────────────────────
# Creates an idempotent Windows Scheduled Task that runs scripts/prod-watchdog.ps1
# at startup and every N minutes thereafter, so a crashed/hung local prod process
# is relaunched automatically (closing the "bare node process, no supervisor" gap).
# Runs as the CURRENT USER (no elevation required). Re-running replaces the task.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-prod-watchdog.ps1 -Port 3055 -EveryMinutes 1
param(
  [string]$TaskName = 'UnifiedPOS-ProdWatchdog',
  [int]$Port = 3055,
  [int]$EveryMinutes = 1,
  [switch]$AtStartup,
  [string]$Repo = 'c:\Users\Jmediaking\Desktop\UNIFIEDPOS AUDITED DEPLOYMENT\The ultimate architecture'
)
$ErrorActionPreference = 'Stop'

$pwsh = (Get-Command powershell).Source
$watchdog = Join-Path $Repo 'scripts\prod-watchdog.ps1'
# NOTE: do not name this $args - that is a PowerShell automatic variable.
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Port {1} -Repo "{2}"' -f $watchdog, $Port, $Repo

$action = New-ScheduledTaskAction -Execute $pwsh -Argument $argLine -WorkingDirectory $Repo
# Repeat every N minutes effectively indefinitely. An AtStartup trigger requires
# an ELEVATED shell (it runs before logon), so it is opt-in; the repeating trigger
# alone supervises the process while logged on and resumes after reboot without
# elevation.
$triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes) `
  -RepetitionDuration ([TimeSpan]::FromDays(3650))
$triggers = @($triggerRepeat)
if ($AtStartup) { $triggers += New-ScheduledTaskTrigger -AtStartup }
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers `
  -Settings $settings -Description 'Health-probe + supervised relaunch of the local Unified POS prod process' -Force | Out-Null

$when = if ($AtStartup) { 'every {0} min + at startup' -f $EveryMinutes } else { 'every {0} min' -f $EveryMinutes }
Write-Output ("Registered task '{0}': {1} -> {2}" -f $TaskName, $when, $argLine)
