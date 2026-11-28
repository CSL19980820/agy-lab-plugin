# AGY Lab Antigravity Plugin Installer for Windows PowerShell
# Local usage:
#   .\install.ps1
#   .\install.ps1 update
#   .\install.ps1 check-update
#   .\install.ps1 doctor
#   .\install.ps1 uninstall
# Remote usage:
#   irm https://raw.githubusercontent.com/CSL19980820/agy-lab-plugin/main/install.ps1 | iex

param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$PassThruArgs = @()
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js >= 22 is required. Please install Node.js first: https://nodejs.org/"
  exit 1
}

$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]").Trim()
if ($nodeMajor -lt 22) {
  $nodeVer = (& node -v).Trim()
  Write-Error "Node.js >= 22 is required (found $nodeVer)."
  exit 1
}

$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { "" }
$localInstaller = if ($scriptRoot) { Join-Path $scriptRoot "scripts\install-plugin.mjs" } else { "" }

if ($localInstaller -and (Test-Path $localInstaller)) {
  $nodeArgs = @($localInstaller)
  if ($PassThruArgs.Count -eq 0) { $nodeArgs += "install" } else { $nodeArgs += $PassThruArgs }
  & node @nodeArgs
  exit $LASTEXITCODE
}

# Remote bootstrap mode (`irm ... | iex`): clone/pull to ~/.gemini/agy-lab-src and install
$repoUrl = if ($env:AGY_LAB_REPO_URL) { $env:AGY_LAB_REPO_URL } elseif ($env:AGY_LAB_REPO) { "https://github.com/$($env:AGY_LAB_REPO).git" } else { "https://github.com/CSL19980820/agy-lab-plugin.git" }
$srcDir = Join-Path $env:USERPROFILE ".gemini\agy-lab-src"

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Error "git is required for remote installation."
  exit 1
}

if (Test-Path (Join-Path $srcDir ".git")) {
  Write-Host "[agy-lab] Updating local source at $srcDir..."
  & git -C $srcDir pull --ff-only
} else {
  Write-Host "[agy-lab] Cloning $repoUrl to $srcDir..."
  & git clone --depth 1 $repoUrl $srcDir
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not (Test-Path (Join-Path $srcDir "plugin\dist\workbench.html"))) {
  & npm --prefix $srcDir ci --omit=optional
  if ($LASTEXITCODE -ne 0) { & npm --prefix $srcDir install }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$nodeArgs = @(Join-Path $srcDir "scripts\install-plugin.mjs")
if ($PassThruArgs.Count -eq 0) { $nodeArgs += "install" } else { $nodeArgs += $PassThruArgs }
& node @nodeArgs
exit $LASTEXITCODE
