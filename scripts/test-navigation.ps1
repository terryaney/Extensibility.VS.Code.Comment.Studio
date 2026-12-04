param(
    [string]$CodeExecutablePath
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSCommandPath)

if (-not $CodeExecutablePath) {
    $cliPath = (Get-Command code -ErrorAction Stop).Source
    $installPath = Split-Path -Parent (Split-Path -Parent $cliPath)
    $CodeExecutablePath = Join-Path $installPath "Code.exe"
}
if (-not (Test-Path -LiteralPath $CodeExecutablePath -PathType Leaf)) {
    throw "VS Code executable not found: $CodeExecutablePath. Pass -CodeExecutablePath to select it."
}

& npm --prefix $repoRoot run compile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$arguments = @(
    "--new-window",
    "--disable-extensions",
    "--disable-telemetry",
    "--skip-welcome",
    "--skip-release-notes",
    "--user-data-dir", (Join-Path $repoRoot ".vscode-test\navigation-user-data"),
    "--extensionDevelopmentPath", $repoRoot,
    "--extensionTestsPath", (Join-Path $repoRoot "test\integration\navigation.cjs")
)

# The CLI wrapper can return success when tests fail; use Electron's exit code.
& $CodeExecutablePath @arguments | Out-Host
exit $LASTEXITCODE
