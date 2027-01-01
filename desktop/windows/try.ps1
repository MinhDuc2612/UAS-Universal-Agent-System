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
$consoles = "$PWD\desktop\target\consoles.txt"
$watch = Start-Process powershell "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\watch.ps1`" `"$consoles`"" -PassThru -WindowStyle Hidden
foreach ($i in 1..60) { if (Test-Path $consoles) { break }; Start-Sleep 1 }
$first = Open-App
(Invoke-WebRequest "http://127.0.0.1:$($first.port)/" -UseBasicParsing).StatusCode
Use-App
if ($watch.HasExited) { throw 'nobody looked for black windows' }
Stop-Process $watch.Id
if (Get-Content $consoles) { Get-Content $consoles; throw 'a black window flashed' }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
$picture = New-Object Drawing.Bitmap $screen.Width, $screen.Height
[Drawing.Graphics]::FromImage($picture).CopyFromScreen(0, 0, 0, 0, $picture.Size)
$picture.Save("$PWD\desktop\target\app.png")
[Drawing.Icon]::ExtractAssociatedIcon("$app\uas-desktop.exe").ToBitmap().Save("$PWD\desktop\target\icon.png")

# A second click on the icon shows the first window again.
Start-Process "$app\uas-desktop.exe"
Start-Sleep 5
if (@(Get-Process uas-desktop).Count -ne 1) { throw 'UAS is open two times' }

# The longest file name must also fit for a user with a long name: Windows stops at 260 letters.
$long = Get-ChildItem $app -Recurse -File -Force | ForEach-Object { $_.FullName.Length - $app.Length } | Sort-Object | Select-Object -Last 1
"longest path in the app: $long"
if ($long -gt 200) { throw 'a path in the app is too long' }

# An update: UAS still works in the background, and so does an MCP server that uses the Node.js of UAS.
$server = Start-Process "$app\uas\node\node.exe" '-e "setInterval(()=>{},1000)"' -PassThru -WindowStyle Hidden
Install
if (Get-Process sleep -ErrorAction SilentlyContinue) { throw 'the command of the old UAS still runs' }
if (!$server.HasExited) { throw 'an old program of UAS still runs' }
if (!(Test-Path "$app\uas\dist\src\control\cli\main.js")) { throw 'the update is not complete' }
if (Get-Process -Id $first.pid -ErrorAction SilentlyContinue) { throw 'the old UAS still runs' }
$second = Open-App
if ($second.pid -eq $first.pid) { throw 'no new UAS' }
Use-App again

# The next version comes from the computer that shares, without a click. The new one has no code: `first` goes away.
function Close-App { Uas stop; Stop-Process -Name uas-desktop -Force -ErrorAction SilentlyContinue; Start-Sleep 2 }
$offer = Start-Process $node "`"$PSScriptRoot\offer.mjs`" `"$env:UAS_FILE`"" -PassThru -WindowStyle Hidden
Close-App
New-Item "$app\uas\first" -ItemType Directory | Out-Null
Set-Content "$app\uas\first\share.txt" "http://127.0.0.1:18791/#$('p' * 32)"
Open-App | Out-Null
$file = "$HOME\.uas\app-update\99.0.0\UAS-windows-x64.exe"
foreach ($i in 1..60) { if (Test-Path $file) { break }; Start-Sleep 1 }
if (!(Test-Path $file)) { throw 'the new version did not come' }
Close-App
$third = Open-App
foreach ($i in 1..900) { # a busy computer with a virus scanner needs minutes for the 20,000 files
  if (!(Test-Path "$app\uas\first") -and (Test-Path $info) -and (Get-Process uas-desktop -ErrorAction SilentlyContinue)) { break }
  Start-Sleep 1
}
"updated after $i seconds"
Get-Content "$HOME\.uas\app-update\log.txt" -ErrorAction SilentlyContinue
if (Test-Path "$app\uas\first") { throw 'the new version was not installed' }
$fourth = Get-Content $info | ConvertFrom-Json
if ($fourth.pid -eq $third.pid) { throw 'the new UAS did not open' }
(Invoke-WebRequest "http://127.0.0.1:$($fourth.port)/" -UseBasicParsing).StatusCode
Use-App again
Stop-Process $offer.Id

Start-Process "$app\uninstall.exe" '/S' -Wait
Start-Sleep 10
if (Test-Path "$app\uas") { throw 'files of UAS are left' }
if (Get-Process uas-desktop -ErrorAction SilentlyContinue) { throw 'the app still runs' }
if (!(Test-Path "$HOME\.uas\.env")) { throw 'the settings of the user are gone' }
'all good'
