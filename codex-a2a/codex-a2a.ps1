$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe).Source
$previous = $env:CODEX_A2A_EXE
try {
    if (-not $previous) {
        $desktop = Get-Process -Name codex -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -like '*\OpenAI.Codex_*\app\resources\codex.exe' } |
            Select-Object -First 1 -ExpandProperty Path
        if (-not $desktop -and (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
            $pkg = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
            if ($pkg) { $desktop = Join-Path $pkg.InstallLocation 'app\resources\codex.exe' }
        }
        $env:CODEX_A2A_EXE = $desktop
    }
    & $node (Join-Path $PSScriptRoot 'codex-a2a.mjs') @args
    $result = $LASTEXITCODE
} finally {
    $env:CODEX_A2A_EXE = $previous
}
exit $result
