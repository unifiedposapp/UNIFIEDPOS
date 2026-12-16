# ─── Local prod watchdog ──────────────────────────────────────────────────────
# Probes /api/health on the local production port. If the app is not healthy it
# clears any orphaned project node process and relaunches prod DETACHED via WMI
# (so it outlives this task run), then re-probes to confirm recovery. Registered
# as a repeating Scheduled Task by scripts/install-prod-watchdog.ps1.
#
# Manual run:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\prod-watchdog.ps1 -Port 3055
param(
  [int]$Port = 3055,
  [string]$Repo = 'c:\Users\Jmediaking\Desktop\UNIFIEDPOS AUDITED DEPLOYMENT\The ultimate architecture',
  [string]$LogFile = ''
)
$ErrorActionPreference = 'Continue'
if (-not $LogFile) { $LogFile = Join-Path $Repo '_watchdog.log' }
$healthUrl = 'http://localhost:{0}/api/health' -f $Port

function Write-Log([string]$msg) {
  $line = '{0} {1}' -f (Get-Date -Format o), $msg
  try { Add-Content -Path $LogFile -Value $line } catch { }
  Write-Output $line
}

function Test-Healthy {
  try {
    $r = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 10
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

# Healthy -> silent no-op (do not spam the log every minute).
if (Test-Healthy) { exit 0 }

Write-Log "health probe FAILED on :$Port - starting supervised relaunch"

# Clear an orphaned/hung prod process (never the IDE / WindowsApps runtime).
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -like '*packages\server\dist\index.js*'
  } | ForEach-Object {
    Write-Log ("killing orphan prod pid " + $_.ProcessId)
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch { }
Start-Sleep -Seconds 3

# Relaunch detached via WMI (survives this task's exit); env is set inline.
$cmd = 'cmd.exe /c "set NODE_ENV=production&&set DOTENV_CONFIG_PATH=.env.production&&set PORT=' + $Port + '&&node packages\server\dist\index.js > _prod.log 2> _prod.err.log"'
try {
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $Repo }
  Write-Log ("WMI relaunch ReturnValue=" + $res.ReturnValue + " PID=" + $res.ProcessId)
  if ($res.ReturnValue -ne 0) { Write-Log "WMI relaunch returned non-zero - manual intervention needed"; exit 1 }
} catch {
  Write-Log ("WMI relaunch EXCEPTION " + $_.Exception.Message)
  exit 1
}

# Re-probe (bounded) to confirm the app actually came back.
Start-Sleep -Seconds 8
for ($i = 0; $i -lt 6; $i++) {
  if (Test-Healthy) { Write-Log "recovered - /api/health 200 after relaunch"; exit 0 }
  Start-Sleep -Seconds 3
}
Write-Log "STILL DOWN after relaunch - manual intervention needed"
exit 1
