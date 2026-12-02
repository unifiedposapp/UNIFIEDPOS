# ─── DEPLOYMENT ZIP PACKAGER ────────────────────────────────────────────────
# Snapshots the entire project into a single "Deployment" ZIP on the Desktop so
# the work can be carried, archived or handed over as one artifact.
#
# Two deliberate safety rules, because this file has repeatedly been re-cut over
# months of builds and an overwritten snapshot is unrecoverable:
#
#   1. An existing ZIP at the destination is NEVER deleted. It is renamed with its
#      own LastWriteTime (e.g. "Unified POS Deployment (2026-09-16).zip") so the
#      previous snapshot survives as a dated backup. -NoBackup opts out.
#   2. Every entry is added individually inside try/catch. A file locked by a
#      running dev server (Vite's dep cache, a *.tsbuildinfo) is reported and
#      skipped instead of aborting a 400 MB archive halfway through.
#
# The archive root is the project folder name, matching the layout of the
# snapshots taken so far, so unzipping gives "The ultimate architecture/...".
#
# Usage:
#   powershell -File scripts/make-deployment-zip.ps1
#   powershell -File scripts/make-deployment-zip.ps1 -Destination "D:\pos.zip"
#   powershell -File scripts/make-deployment-zip.ps1 -ExcludeNodeModules   # lean source zip
#   powershell -File scripts/make-deployment-zip.ps1 -SkipJunctionTargets   # don't expand links
#
# Array parameters must be invoked with -Command, never -File:
#   powershell -File this.ps1 -ExcludeFile 'a','b'      passes ONE literal string
#   powershell -Command "& this.ps1 -ExcludeFile 'a','b'"   binds the array
# Under -File the tokens arrive joined, every pattern matches nothing, and the run
# still exits 0 - so a -File invocation with an exclusion list silently ships whatever
# it was supposed to drop. The secret check at the bottom of this file exists because
# of one such archive. Scalar parameters (-Destination, -RootName) and switches bind
# fine either way.
param(
  [string]$Source = (Split-Path -Parent $PSScriptRoot),
  [string]$Destination = "$env:USERPROFILE\Desktop\Unified POS Deployment.zip",
  [switch]$ExcludeNodeModules,
  [switch]$NoBackup,
  # Name of the single top-level folder inside the archive. Defaults to the
  # source folder name, so existing snapshots keep unzipping as they did.
  [string]$RootName,
  # Directories dropped from the snapshot: dependency trees, build output and
  # VCS metadata are regenerable and are not part of the shipped source.
  #   "node_modules"  drops any directory with that name at any depth
  #   "packages/web/dist" drops that exact subtree
  [string[]]$ExcludeDir = @(),
  # Files dropped by name or relative path (wildcards allowed). Used to keep
  # machine-local secrets and older snapshots out of an artifact that travels.
  [string[]]$ExcludeFile = @(),
  # Opt out of the reparse-point expansion described below.
  [switch]$SkipJunctionTargets
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

if (-not (Test-Path -LiteralPath $Source)) { throw "Source folder not found: $Source" }
$Source = (Resolve-Path -LiteralPath $Source).Path
# Variable names are case-insensitive, so this must not clobber an explicit -RootName.
if (-not $RootName) { $RootName = Split-Path -Leaf $Source }

# ── Protect any previous snapshot ────────────────────────────────────────────
$backupPath = $null
if ((-not $NoBackup) -and (Test-Path -LiteralPath $Destination)) {
  $existing = Get-Item -LiteralPath $Destination
  $dated = "{0} ({1}).zip" -f [System.IO.Path]::GetFileNameWithoutExtension($Destination), $existing.LastWriteTime.ToString('yyyy-MM-dd')
  $backupPath = Join-Path $existing.DirectoryName $dated
  if (Test-Path -LiteralPath $backupPath) {
    Write-Host "Backup already exists, leaving it in place: $backupPath"
  } else {
    Rename-Item -LiteralPath $Destination -NewName $dated
    Write-Host "Previous snapshot kept as: $dated"
  }
}

# ── Collect files ────────────────────────────────────────────────────────────
if ($ExcludeNodeModules) { $ExcludeDir += 'node_modules' }

# One exclusion rule, used for the walked tree and for the junction targets below,
# so a directory excluded at the top cannot re-enter the archive through a link.
$excludeDirs = @($ExcludeDir | ForEach-Object { $_ -replace '\\', '/' })
function Test-Excluded([string]$Rel, [string]$Name) {
  $dirs = @()
  if ($Rel.Contains('/')) { $dirs = $Rel.Substring(0, $Rel.LastIndexOf('/')) -split '/' }
  foreach ($d in $excludeDirs) {
    if ($d.Contains('/')) { if ($Rel.StartsWith($d + '/')) { return $true } }
    elseif ($dirs -contains $d) { return $true }
  }
  foreach ($f in $ExcludeFile) {
    if ($Rel -eq $f -or $Name -like $f -or $Rel -like $f) { return $true }
  }
  return $false
}

function Get-Relative([string]$Full) {
  return ($Full.Substring($Source.Length).TrimStart('\', '/')) -replace '\\', '/'
}

$allFiles = Get-ChildItem -LiteralPath $Source -Recurse -File -Force
$dropped = New-Object System.Collections.ArrayList
$files = $allFiles | Where-Object {
  $rel = Get-Relative $_.FullName
  $drop = Test-Excluded $rel $_.Name
  if ($drop) { [void]$dropped.Add($rel) }
  -not $drop
}
$files = @($files)
Write-Host "Packaging $($files.Count) files from $Source (root folder: $RootName)"

# ── Directory junctions: expand what the walk cannot see ─────────────────────
# The ZIP format has no entry type for a reparse point, and PowerShell's -Recurse
# does not descend into one either (verified: a workspace install walks 0 files
# under node_modules\@pos\*). An archive cut naively therefore loses the three
# workspace links silently - no error, no warning - and whatever unpacks it cannot
# resolve `@pos/server`, `@pos/shared` or `@pos/web`. Each link is enumerated by
# hand and its target's files are added under the link's own path, which is how
# Node resolves them at runtime.
$junctionItems = New-Object System.Collections.ArrayList
$junctionCount = 0
if (-not $SkipJunctionTargets) {
  $links = @(Get-ChildItem -LiteralPath $Source -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Attributes -match 'ReparsePoint' })
  foreach ($l in $links) {
    $linkRel = Get-Relative $l.FullName
    if (Test-Excluded $linkRel $l.Name) { continue }
    $target = @($l.Target)[0]
    if (-not $target) { continue }
    if (-not [System.IO.Path]::IsPathRooted($target)) {
      $target = [System.IO.Path]::GetFullPath((Join-Path $l.Parent.FullName $target))
    }
    $target = $target.TrimEnd('\')
    # A link pointing at the archive root (or outside it) would duplicate the whole
    # tree or escape the snapshot; both are skipped rather than followed.
    if (-not $target.StartsWith($Source, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($target.Equals($Source, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    $junctionCount++
    if ($l.PSIsContainer) {
      foreach ($tf in @(Get-ChildItem -LiteralPath $target -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        # Relative to the TARGET, not to the archive root: a link at
        # node_modules/@pos/server points at packages/server, so its src/index.ts
        # must land as node_modules/@pos/server/src/index.ts (what Node resolves),
        # not as node_modules/@pos/server/packages/server/src/index.ts.
        $sub = ($tf.FullName.Substring($target.Length).TrimStart('\', '/')) -replace '\\', '/'
        $mapped = "$linkRel/$sub"
        if (Test-Excluded $mapped $tf.Name) { continue }
        [void]$junctionItems.Add([pscustomobject]@{ Full = $tf.FullName; Rel = $mapped })
      }
    } else {
      [void]$junctionItems.Add([pscustomobject]@{ Full = $target; Rel = $linkRel })
    }
  }
  if ($junctionCount -gt 0) {
    Write-Host "Dereferenced $junctionCount reparse point(s) into $($junctionItems.Count) extra entry file(s)"
    $files += @($junctionItems | ForEach-Object {
      [pscustomobject]@{ FullName = $_.Full; Mapped = $_.Rel }
    })
  }
}
if ($dropped.Count -gt 0) {
  Write-Host "Excluded with the filters above: $($dropped.Count) file(s)"
  $dropped | Select-Object -First 15 | ForEach-Object { Write-Host "  - $_" }
  if ($dropped.Count -gt 15) { Write-Host "  ... and $($dropped.Count - 15) more (node_modules, dist, .git, secrets, old snapshots)" }
}

# ── Archive ──────────────────────────────────────────────────────────────────
$tmpZip = "$Destination.tmp"
if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force }
$fs = [System.IO.File]::Open($tmpZip, [System.IO.FileMode]::CreateNew)
$skipped = @()
$added = 0
try {
  $archive = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
  foreach ($file in $files) {
    # A dereferenced link entry already carries the archive name it must appear
    # under; everything else is named by where it sits beneath the source root.
    $relative = if ($file.Mapped) { $file.Mapped } else { (Get-Relative $file.FullName) }
    $entryName = ($RootName + '/' + $relative)
    try {
      $entry = $archive.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
      $stream = $entry.Open()
      try {
        $in = [System.IO.File]::Open($file.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $in.CopyTo($stream)
        $in.Dispose()
      } finally { $stream.Dispose() }
      $added++
    } catch {
      # Locked or vanished mid-run: record it and keep going.
      $skipped += "{0}  ({1})" -f $relative, $_.Exception.Message
    }
  }
  $archive.Dispose()
} finally { $fs.Dispose() }

Move-Item -LiteralPath $tmpZip -Destination $Destination -Force

# ── Report ───────────────────────────────────────────────────────────────────
$zipItem = Get-Item -LiteralPath $Destination
Write-Host ""
Write-Host ("ZIP      : {0} ({1:N1} MB)" -f $zipItem.FullName, ($zipItem.Length / 1MB))
Write-Host ("Entries  : $added of $($files.Count)")
if ($backupPath) { Write-Host ("Backup   : $backupPath") }
if ($skipped.Count -gt 0) {
  Write-Host "Skipped  : $($skipped.Count) locked/unreadable file(s)"
  $skipped | Select-Object -First 10 | ForEach-Object { Write-Host "  - $_" }
}

# ── Verify the archive really opens and contains the money-critical files ────
# Failures below record a code instead of exiting where they are noticed. That is
# deliberate: `exit` inside a script that another script called with `&` does not end
# the process - it returns control to the caller with $LASTEXITCODE set - so a wrapper
# that forgets to propagate the code would report a rejected archive as a successful
# run. There is exactly one exit, at the very bottom and outside the try/finally, and
# every documented invocation forwards $LASTEXITCODE.
$failCode = 0
$purgeSecrets = $false
$verify = [System.IO.Compression.ZipFile]::OpenRead($Destination)
try {
  $critical = @(
    "$RootName/packages/server/src/services/registerAccess.ts",
    "$RootName/packages/server/src/middleware/registerAccess.ts",
    "$RootName/packages/server/src/routes/registers.ts",
    "$RootName/packages/server/src/routes/agentOps.ts",
    "$RootName/packages/server/src/routes/quotes.ts",
    "$RootName/packages/server/src/services/globalTasks.ts",
    "$RootName/packages/server/prisma/schema.prisma",
    "$RootName/packages/web/src/components/RegisterLockScreen.tsx",
    "$RootName/packages/web/src/hooks/useRegisterLock.ts",
    "$RootName/packages/web/src/pages/AgentOpsPage.tsx",
    "$RootName/packages/web/public/User-Manual.pdf",
    "$RootName/docs/User-Manual.md",
    "$RootName/package-lock.json",
    "$RootName/package.json",
    "$RootName/docker-compose.yml",
    "$RootName/Dockerfile"
  )
  $names = @($verify.Entries | ForEach-Object { $_.FullName })
  $missing = @($critical | Where-Object { $names -notcontains $_ })
  # Workspace links are the part of an archive most likely to vanish without a sound,
  # so their presence is checked the same way as the money-critical sources - but only
  # when the snapshot was asked to carry dependencies in the first place.
  if (-not $ExcludeNodeModules -and -not $SkipJunctionTargets) {
    $missing += @(
      "$RootName/node_modules/@pos/server/package.json",
      "$RootName/node_modules/@pos/shared/package.json",
      "$RootName/node_modules/@pos/web/package.json"
    ) | Where-Object { $names -notcontains $_ }
  }
  Write-Host ""
  Write-Host "Archive readable: true ($($verify.Entries.Count) entries)"
  if ($missing.Count -gt 0) {
    Write-Host "MISSING critical files:" -ForegroundColor Red
    $missing | ForEach-Object { Write-Host "  - $_" }
    $failCode = 1
  } else {
    Write-Host "Integrity check  : all key files present"
  }

  # A snapshot is made to travel, so nothing machine-local may ride inside it: the
  # live .env carries the database password, JWT_SECRET and ENCRYPTION_KEY. .env.example
  # is the shipped stand-in. This is checked on the archive rather than trusted from
  # the filter, because a filter that silently stops binding is exactly the failure
  # mode that once put three .env files into a deployment ZIP.
  # Match on the leaf name, not on a suffix pattern: '(^|/)[^/]+\.env$' looks right and
  # catches nothing, because the character before ".env" is always the separator - so it
  # matched a hypothetical "prod.env" while waving through the real ".env" files, which
  # is the one entry the whole check exists to find.
  $leaked = @($names | Where-Object {
    $leaf = $_.Substring($_.LastIndexOf('/') + 1)
    ($leaf -eq '.env') -or
      ($leaf -like '.env.*' -and $leaf -notlike '*.example') -or
      ($leaf -like '*.env' -and $leaf -notlike '*.example')
  })
  if ($leaked.Count -gt 0) {
    Write-Host "REFUSING TO SHIP $($leaked.Count) live .env file(s) - deleting the archive:" -ForegroundColor Red
    $leaked | ForEach-Object { Write-Host "  - $_" }
    # The stream has to be closed before the file can go, so the deletion happens
    # after the finally rather than here.
    $purgeSecrets = $true
    if (-not $failCode) { $failCode = 3 }
  } elseif (-not $failCode) {
    Write-Host "Secret check    : no live .env inside the archive (.env.example shipped instead)"
  }

  # Entry names alone would also be printed by an archive whose bytes are wrong, so
  # compare the decompressed bytes with the file on disk. Entries written through a
  # dereferenced workspace link resolve on disk here as well, because the link still
  # exists in the source tree - which makes this the check that proves the expansion
  # carried real content and not just a plausible name.
  $hashPrefix = "$RootName/"
  $rootFiles = @($names | Where-Object { -not $_.Substring($hashPrefix.Length).Contains('/') })
  $topDirs = @($names | ForEach-Object {
      $rel = $_.Substring($hashPrefix.Length)
      if ($rel.Contains('/')) { $rel.Substring(0, $rel.IndexOf('/')) }
    } | Where-Object { $_ } | Sort-Object -Unique)
  $toCheck = New-Object System.Collections.Generic.List[string]
  $perBucket = @{}
  foreach ($n in $rootFiles) { [void]$toCheck.Add($n) }
  foreach ($td in $topDirs) {
    # Spread the sample over the second path level, so a tree of 16k files such as
    # node_modules is not represented by whichever folder happens to sort first.
    $inDir = @($names | Where-Object { $_.StartsWith($hashPrefix + $td + '/') })
    foreach ($n in $inDir) {
      $parts = $n.Substring($hashPrefix.Length).Split('/')
      $key = $parts[0] + '/' + $parts[1]
      if (-not $perBucket.ContainsKey($key)) { $perBucket[$key] = 0 }
      if ($perBucket[$key] -lt 2) { [void]$toCheck.Add($n); $perBucket[$key] = $perBucket[$key] + 1 }
    }
  }
  $compared = 0
  $badBytes = @()
  foreach ($n in $toCheck) {
    $rel = $n.Substring($hashPrefix.Length)
    $disk = Join-Path $Source ($rel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $disk)) { $badBytes += "no source on disk for $rel"; continue }
    $entry = $verify.GetEntry($n)
    $stream = $entry.Open()
    $ms = New-Object System.IO.MemoryStream
    $stream.CopyTo($ms); $stream.Dispose(); $ms.Position = 0
    $zipHash = (Get-FileHash -InputStream $ms -Algorithm SHA256).Hash
    $ms.Dispose()
    if ($zipHash -ne (Get-FileHash -LiteralPath $disk -Algorithm SHA256).Hash) {
      $badBytes += "bytes differ: $rel"
    } else { $compared++ }
  }
  Write-Host ("Byte check      : $compared of $($toCheck.Count) sampled entries identical to disk" +
    " ($($topDirs.Count) areas across $($perBucket.Count) folders plus $($rootFiles.Count) root files)")
  if ($badBytes.Count -gt 0) {
    Write-Host "CORRUPT ENTRIES ($($badBytes.Count)):" -ForegroundColor Red
    $badBytes | Select-Object -First 10 | ForEach-Object { Write-Host "  - $_" }
    if (-not $failCode) { $failCode = 4 }
  }

  # And the other half of the same question: an entry must trace back to a file that
  # was actually read, so nothing appears in the archive that does not exist in the
  # project. Both name sets are already in memory here, so this costs no extra I/O.
  $onDisk = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)
  # Each argument of a method call is a separate expression to PowerShell, so the
  # -replace has to be wrapped or Add() is handed two arguments and throws.
  foreach ($f in $allFiles) { [void]$onDisk.Add(((Get-Relative $f.FullName) -replace '\\', '/')) }
  foreach ($j in $junctionItems) { [void]$onDisk.Add($j.Rel) }
  $invented = @($names | Where-Object {
    -not $_.StartsWith($hashPrefix) -or -not $onDisk.Contains($_.Substring($hashPrefix.Length))
  })
  Write-Host "Name check      : $($names.Count - $invented.Count) of $($names.Count) entries traced back to a file that was read"
  if ($invented.Count -gt 0) {
    Write-Host "UNTRACED ENTRIES ($($invented.Count)):" -ForegroundColor Red
    $invented | Select-Object -First 10 | ForEach-Object { Write-Host "  - $_" }
    if (-not $failCode) { $failCode = 5 }
  }
} finally { $verify.Dispose() }

if ($purgeSecrets) {
  Remove-Item -LiteralPath $Destination -Force
  Write-Host "Removed: $Destination"
}
if ($failCode) {
  Write-Host "REJECTED      : exit $failCode - this archive is not fit to hand over" -ForegroundColor Red
  exit $failCode
}
if ($skipped.Count -gt 0) {
  Write-Host "INCOMPLETE    : $($skipped.Count) file(s) could not be read" -ForegroundColor Red
  exit 2
}
Write-Host "Result          : archive accepted"
exit 0
