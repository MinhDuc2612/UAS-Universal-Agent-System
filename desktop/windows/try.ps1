# Try the installer like a person does, on a computer that is thrown away (CI). It installs and removes UAS.
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
$app = "$env:LOCALAPPDATA\UAS"
$info = "$HOME\.uas\service.json"
# `use.mjs` clicks in the window of the app through this door of WebView2. CI is an administrator, and for
# administrators WebView2 reads only this place, not the environment.
$door = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item $door -Force | Out-Null
Set-ItemProperty $door 'uas-desktop.exe' '--remote-debugging-port=9222'
$node = (Get-Command node).Source
function Use-App { & $node "$PSScriptRoot\use.mjs" http://127.0.0.1:9222 "$PWD\desktop\target" @args; if ($LASTEXITCODE) { throw "use.mjs $args" } }
# Nothing of this computer may help: no Node.js, no Git.
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
$env:ProgramFiles = 'C:\none'

$env:UAS_FILE = Resolve-Path $Installer
# With the PowerShell that every Windows has.
function Install { powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Raw '$PSScriptRoot\..\..\install.ps1' | iex"; if ($LASTEXITCODE) { throw 'install.ps1' } }
function Open-App {
  Start-Process "$app\uas-desktop.exe"
  foreach ($i in 1..60) { if (Test-Path $info) { return Get-Content $info | ConvertFrom-Json }; Start-Sleep 1 }
  throw 'UAS did not start in 60 seconds'
}
function Uas { & "$app\uas\node\node.exe" "$app\uas\dist\src\control\cli\main.js" @args; if ($LASTEXITCODE) { throw "uas $args" } }

Install
Get-ChildItem $app | Out-String
Uas --version
& "$app\uas\git\bin\bash.exe" -c 'git --version && ls / | head -3 && echo "bash works"'
if ($LASTEXITCODE) { throw 'bash' }
$first = Open-App
(Invoke-WebRequest "http://127.0.0.1:$($first.port)/" -UseBasicParsing).StatusCode
Use-App

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
$picture = New-Object Drawing.Bitmap $screen.Width, $screen.Height
[Drawing.Graphics]::FromImage($picture).CopyFromScreen(0, 0, 0, 0, $picture.Size)
$picture.Save("$PWD\desktop\target\app.png")
[Drawing.Icon]::ExtractAssociatedIcon("$app\uas-desktop.exe").ToBitmap().Save("$PWD\desktop\target\icon.png")

# An update: UAS still works in the background.
Install
if (Get-Process -Id $first.pid -ErrorAction SilentlyContinue) { throw 'the old UAS still runs' }
$second = Open-App
if ($second.pid -eq $first.pid) { throw 'no new UAS' }
Use-App again

Start-Process "$app\uninstall.exe" '/S' -Wait
Start-Sleep 10
if (Test-Path "$app\uas") { throw 'files of UAS are left' }
if (Get-Process uas-desktop -ErrorAction SilentlyContinue) { throw 'the app still runs' }
if (!(Test-Path "$HOME\.uas\.env")) { throw 'the settings of the user are gone' }
'all good'
