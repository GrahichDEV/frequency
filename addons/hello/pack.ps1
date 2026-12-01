# Builds the example add-on in release mode and packs it as dist/hello-<version>.zip:
# manifest.json at the root of the zip, next to hello.exe.
#
#   powershell -ExecutionPolicy Bypass -File addons/hello/pack.ps1

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

$manifest = Get-Content -Raw -Path (Join-Path $root 'manifest.json') | ConvertFrom-Json
$version = $manifest.version
$program = $manifest.entry.'windows-x86_64'

cargo build --release --manifest-path (Join-Path $root 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }

$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'stage'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Copy-Item (Join-Path $root 'manifest.json') $stage
Copy-Item (Join-Path $root 'target\release\hello.exe') (Join-Path $stage $program)

$zip = Join-Path $dist "hello-$version.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip
Remove-Item -Recurse -Force $stage

Write-Host "Packed $zip"
