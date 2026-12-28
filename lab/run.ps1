$ErrorActionPreference = 'Continue'
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
New-Item C:\lab -ItemType Directory -Force | Out-Null
& $csc /nologo /target:exe /out:C:\lab\lab.exe lab\lab.cs
& $csc /nologo /target:exe /out:C:\lab\probe.exe lab\probe.cs
icacls C:\lab /grant "*S-1-15-2-1:(OI)(CI)M" /grant "${env:USERNAME}:(OI)(CI)F" /t /q
$title = 'wblabwindow'
$window = Start-Process powershell -PassThru -ArgumentList '-NoProfile', '-STA', '-Command', "`"Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; `$f = New-Object System.Windows.Forms.Form; `$f.Text = '$title'; `$f.FormBorderStyle = 'None'; `$f.StartPosition = 'Manual'; `$f.Location = New-Object System.Drawing.Point(0, 0); `$f.Size = New-Object System.Drawing.Size(300, 300); `$f.TopMost = `$true; `$f.BackColor = [System.Drawing.Color]::FromArgb(18, 171, 52); `$f.Add_Shown({ [System.IO.File]::WriteAllText('C:\lab\shown.txt', 'x') }); `$null = `$f.ShowDialog()`""
for ($i = 0; $i -lt 60 -and -not (Test-Path C:\lab\shown.txt); $i++) { Start-Sleep -Milliseconds 500 }
"window shown: $(Test-Path C:\lab\shown.txt)"
$colour = 18 + 171 * 256 + 52 * 65536
$number = (C:\lab\probe.exe $colour $title | Select-String '^window=(\d+)').Matches[0].Groups[1].Value
# What the app gives a command: folders of its own, and nothing of the person's.
foreach ($d in 'home', 'tmp', 'home\AppData\Local', 'home\AppData\Roaming') { New-Item "C:\lab\$d" -ItemType Directory -Force | Out-Null }
$env:USERPROFILE = 'C:\lab\home'; $env:LOCALAPPDATA = 'C:\lab\home\AppData\Local'; $env:APPDATA = 'C:\lab\home\AppData\Roaming'; $env:TEMP = 'C:\lab\tmp'; $env:TMP = 'C:\lab\tmp'
C:\lab\lab.exe $colour $title $number
Stop-Process -Id $window.Id
