# CI check: each launcher installs a kit whose .sha256 matches and refuses one that does not,
# leaving the installed kit unchanged.
param([Parameter(Mandatory)] [string] $Zip, [Parameter(Mandatory)] [string] $Work)
$ErrorActionPreference = 'Stop'
$hash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
$good = Join-Path $Work 'good'; $bad = Join-Path $Work 'bad'
New-Item -ItemType Directory -Force -Path $good, $bad | Out-Null
Copy-Item $Zip (Join-Path $good 'kit.zip'); Copy-Item $Zip (Join-Path $bad 'kit.zip')
[IO.File]::WriteAllText((Join-Path $good 'kit.zip.sha256'), "$hash  kit.zip`n")
[IO.File]::WriteAllText((Join-Path $bad 'kit.zip.sha256'), ('0' * 64) + "  kit.zip`n")

foreach ($shell in 'powershell.exe', 'pwsh', 'bash') {
    $dir = Join-Path $Work "project-$shell"
    Expand-Archive -LiteralPath $Zip -DestinationPath $dir
    $marker = Join-Path $dir '.a365-kit/KIT-VERSION.json'
    $before = (Get-FileHash $marker).Hash
    Push-Location $dir
    if ($shell -eq 'bash') {
        $ok = bash agent365-kit.sh --update --update-from ((Join-Path $good 'kit.zip').Replace('\', '/')) 2>&1
        $okCode = $LASTEXITCODE
        $no = bash agent365-kit.sh --update --update-from ((Join-Path $bad 'kit.zip').Replace('\', '/')) 2>&1
        $noCode = $LASTEXITCODE
    } else {
        $ok = & $shell -NoProfile -ExecutionPolicy Bypass -File agent365-kit.ps1 -Update -UpdateFrom (Join-Path $good 'kit.zip') *>&1
        $okCode = $LASTEXITCODE
        $no = & $shell -NoProfile -ExecutionPolicy Bypass -File agent365-kit.ps1 -Update -UpdateFrom (Join-Path $bad 'kit.zip') *>&1
        $noCode = $LASTEXITCODE
    }
    Pop-Location
    if ($okCode -ne 0 -or -not ($ok -match 'checksum verified')) { $ok | Select-Object -Last 5; throw "$shell refused a matching checksum" }
    if ($noCode -eq 0 -or -not ($no -match 'does not match its published SHA-256')) { $no | Select-Object -Last 5; throw "$shell accepted a wrong checksum" }
    if ((Get-FileHash $marker).Hash -ne $before) { throw "$shell changed the kit after refusing it" }
    if (Get-ChildItem -LiteralPath $dir -Filter '.a365-kit-update-*' -Force) { throw "$shell left a staging folder" }
    "checksum ok: $shell"
}
# The refused update leaves a non-zero LASTEXITCODE, which a pwsh step would report as failure.
exit 0
