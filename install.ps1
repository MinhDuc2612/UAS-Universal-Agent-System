# Installs or updates the UAS app on Windows, for this user:
#   irm https://raw.githubusercontent.com/MinhDuc2612/UAS-Universal-Agent-System/main/install.ps1 | iex
# $env:UAS_FILE = '<file.exe>' installs a file that you have already.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the bar of Windows PowerShell makes downloads very slow
  if (![Environment]::Is64BitOperatingSystem) { throw 'UAS needs 64-bit Windows.' }
  $file = $env:UAS_FILE
  if (!$file) {
    [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
    $file = Join-Path ([IO.Path]::GetTempPath()) "UAS-$PID.exe"
    'Downloading UAS...'
    Invoke-WebRequest -UseBasicParsing -OutFile $file 'https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases/latest/download/UAS-windows-x64.exe'
  }
  try {
    'Installing UAS...'
    $done = Start-Process $file '/S' -Wait -PassThru
    if ($done.ExitCode) { throw "The installer stopped with code $($done.ExitCode)." }
  } finally {
    if (!$env:UAS_FILE) { Remove-Item $file -ErrorAction SilentlyContinue }
  }
  'UAS is in the Start menu.'
}
