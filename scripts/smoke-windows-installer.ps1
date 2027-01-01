# Install Crane, open it, close it and uninstall it, the way a user would.
# It changes the computer it runs on, so it only installs in CI.
#
# Usage: scripts/smoke-windows-installer.ps1 dist\crane-X.Y.Z-setup.exe
#        scripts/smoke-windows-installer.ps1 -App dist\win-unpacked\Crane.exe   (opens and closes only)
param([string]$Installer, [string]$App)

$ErrorActionPreference = "Stop"

function Get-Installed {
  Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*" |
    Where-Object { $_.PSObject.Properties["DisplayName"] -and $_.DisplayName -like "Crane *" }
}

function Wait-Until([scriptblock]$Check, [int]$Seconds, [string]$Failure) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while (-not (& $Check)) {
    if ((Get-Date) -gt $deadline) { throw $Failure }
    Start-Sleep -Milliseconds 200
  }
}

if ($Installer) {
  if (-not $env:CI) { throw "This installs Crane on this computer, so it only runs in CI. Use -App to try a built copy." }
  $setup = Start-Process -FilePath (Resolve-Path $Installer) -ArgumentList "/S" -PassThru
  if (-not $setup.WaitForExit(180000)) { throw "The installer did not finish." }
  if ($setup.ExitCode -ne 0) { throw "The installer exited with $($setup.ExitCode)." }
  $entry = @(Get-Installed)
  if ($entry.Count -ne 1) { throw "Expected one installed Crane, found $($entry.Count)." }
  if ($entry[0].UninstallString -notmatch '^"([^"]+)"') { throw "Unexpected uninstall command: $($entry[0].UninstallString)" }
  $uninstaller = $Matches[1]
  $App = Join-Path (Split-Path $uninstaller) "Crane.exe"
  Write-Host "Installed at $App"
}

$userData = Join-Path ([IO.Path]::GetTempPath()) "crane-smoke-$PID"
$crane = Start-Process -FilePath (Resolve-Path $App) -ArgumentList "--user-data-dir=`"$userData`"" -PassThru
try {
  Wait-Until { $crane.Refresh(); $crane.HasExited -or $crane.MainWindowHandle -ne 0 } 60 "Crane showed no window."
  if ($crane.HasExited) { throw "Crane exited with $($crane.ExitCode) before showing a window." }
  Start-Sleep -Seconds 3
  $crane.Refresh()
  if ($crane.HasExited) { throw "Crane exited with $($crane.ExitCode) soon after opening." }
  Write-Host "Opened: $($crane.MainWindowTitle)"
  [void]$crane.CloseMainWindow()
  if (-not $crane.WaitForExit(20000)) { throw "Closing the window did not quit Crane." }
  Write-Host "Closed"
} finally {
  if (-not $crane.HasExited) { $crane.Kill(); $crane.WaitForExit() }
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $userData
}

if ($Installer) {
  # The uninstaller carries on in a copy of itself, so wait for its result.
  Start-Process -FilePath $uninstaller -ArgumentList "/currentuser", "/S" -Wait
  Wait-Until { -not (Test-Path $App) -and @(Get-Installed).Count -eq 0 } 60 "Crane was not fully uninstalled."
  Write-Host "Uninstalled"
}
