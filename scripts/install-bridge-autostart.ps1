$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!(Test-Path -LiteralPath (Join-Path $root 'packages\bridge\dist\cli.js') -PathType Leaf)) {
    throw 'Bridge not built. Run npm install and npm run build from the repository root first.'
}

$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (!(Test-Path $key)) { New-Item $key -Force | Out-Null }
$argsVbs = '//B //Nologo "{0}\bridge-companion.vbs"' -f $PSScriptRoot
New-ItemProperty $key -Name JlcAcpBridgeCompanion -PropertyType String -Value "wscript.exe $argsVbs" -Force | Out-Null
Start-Process wscript.exe -ArgumentList $argsVbs -WindowStyle Hidden
Write-Host "Registered JlcAcpBridgeCompanion for this user and requested launch. See $root\logs\bridge-companion.log."
