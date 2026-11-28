# Signs a file with Azure Artifact Signing (formerly Trusted Signing).
# Auth: DefaultAzureCredential — set AZURE_TENANT_ID, AZURE_CLIENT_ID,
# AZURE_CLIENT_SECRET for the registered app, or be logged in via `az login`.
#
# Tool paths resolve from the environment first so the same script serves a
# dev box and CI:
#   SIGNTOOL_PATH            full path to signtool.exe
#                            (else: newest installed Windows 10/11 SDK)
#   AZURE_CODE_SIGNING_DLIB  full path to Azure.CodeSigning.Dlib.dll
#                            (else: %USERPROFILE%\tools\TrustedSigning\pkg\bin\x64\...,
#                             the manual install location on the dev box; CI
#                             installs the Microsoft.Trusted.Signing.Client
#                             NuGet package and sets this variable)
param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath
)

$ErrorActionPreference = 'Stop'

# Open-source builds: without the maintainer's signing setup the build continues
# unsigned (a warning, not an error). `npm run release:build` sets
# FREQUENCY_REQUIRE_SIGNING=1, so an official release can never ship unsigned.
$required = $env:FREQUENCY_REQUIRE_SIGNING -eq '1'
function Skip-Signing([string]$why) {
    if ($required) { Write-Error "Signing is required for releases: $why" }
    Write-Warning "Not code-signing $FilePath ($why). Fine for local and fork builds."
    exit 0
}
if (-not ($env:AZURE_TENANT_ID -and $env:AZURE_CLIENT_ID -and $env:AZURE_CLIENT_SECRET)) {
    Skip-Signing 'AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET are not set'
}

$signtool = $env:SIGNTOOL_PATH
if (-not $signtool) {
    $sdk = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' -ErrorAction SilentlyContinue |
        Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
    if ($sdk) { $signtool = $sdk.FullName }
}
if (-not $signtool -or -not (Test-Path $signtool)) {
    Skip-Signing 'signtool.exe not found - install a Windows SDK or set SIGNTOOL_PATH'
}

$dlib = $env:AZURE_CODE_SIGNING_DLIB
if (-not $dlib) {
    $dlib = "$env:USERPROFILE\tools\TrustedSigning\pkg\bin\x64\Azure.CodeSigning.Dlib.dll"
}

# The Artifact Signing account (endpoint, account, certificate profile) is local config:
# copy metadata.example.json to metadata.json (gitignored) and fill it in.
$metadata = Join-Path $PSScriptRoot 'metadata.json'

foreach ($p in @($dlib, $metadata)) {
    if (-not (Test-Path $p)) { Skip-Signing "missing $p" }
}

& $signtool sign /v /fd SHA256 /tr 'http://timestamp.acs.microsoft.com' /td SHA256 `
    /dlib $dlib /dmdf $metadata $FilePath

exit $LASTEXITCODE
