# Creates per-user Desktop and Start Menu shortcuts for the LingoLens desktop app.
# Run from the repository or pass -TargetPath to point at a packaged LingoLens.exe elsewhere.
[CmdletBinding()]
param(
    [string]$TargetPath
)

$ErrorActionPreference = 'Stop'

if (-not $TargetPath) {
    $TargetPath = Join-Path $PSScriptRoot '..\dist\LingoLens-win32-x64\LingoLens.exe'
}

if (-not (Test-Path -LiteralPath $TargetPath -PathType Leaf)) {
    throw "LingoLens executable not found at '$TargetPath'. Run 'pnpm run package' first or pass -TargetPath."
}

$exePath = (Resolve-Path -LiteralPath $TargetPath).ProviderPath
$workingDirectory = [System.IO.Path]::GetDirectoryName($exePath)
$desktopDirectory = [Environment]::GetFolderPath('Desktop')
$programsDirectory = [Environment]::GetFolderPath('Programs')

if (-not $desktopDirectory) {
    throw 'Could not locate the current user Desktop folder.'
}

if (-not $programsDirectory) {
    throw 'Could not locate the current user Start Menu Programs folder.'
}

$shell = New-Object -ComObject WScript.Shell
$locations = @(
    @{ Label = 'Desktop'; Directory = $desktopDirectory },
    @{ Label = 'Start Menu'; Directory = $programsDirectory }
)

foreach ($location in $locations) {
    $linkPath = Join-Path $location.Directory 'LingoLens.lnk'
    $shortcut = $shell.CreateShortcut($linkPath)
    $shortcut.TargetPath = $exePath
    $shortcut.WorkingDirectory = $workingDirectory
    $shortcut.IconLocation = "$exePath,0"
    $shortcut.Description = 'LingoLens - live page and image translation'
    $shortcut.WindowStyle = 1
    $shortcut.Save()

    Write-Host ("Created {0} shortcut: {1}" -f $location.Label, $linkPath)
}

Write-Host ("Launches: {0}" -f $exePath)
Write-Host 'The folder containing LingoLens.exe must stay in place for this shortcut to work.'
