# Builds the packaged app and then the Windows installer.
# Requires Node.js on PATH and Inno Setup 6 (ISCC.exe).
$ErrorActionPreference = 'Stop'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw 'Node.js was not found on PATH. Install Node.js first.'
}

& $node.Source (Join-Path $PSScriptRoot 'package.mjs')
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

$iscc = Get-Command iscc -ErrorAction SilentlyContinue
$isccPath = if ($iscc) { $iscc.Source } else { $null }

if (-not $isccPath) {
    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $isccPath = $candidate
            break
        }
    }
}

if (-not $isccPath) {
    throw 'Inno Setup 6 was not found. Install it or add ISCC.exe to PATH.'
}

$source = Join-Path $PSScriptRoot '..\dist\LingoLens-win32-x64'
$output = Join-Path $PSScriptRoot '..\dist'
& $isccPath "/DSourceAppDir=$source" "/DOutputDir=$output" (Join-Path $PSScriptRoot 'installer.iss')
exit $LASTEXITCODE
