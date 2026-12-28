$ErrorActionPreference = 'Continue'
$net = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319"; $csc = "$net\csc.exe"; $md = "$env:SystemRoot\System32\WinMetadata"
New-Item C:\lab -ItemType Directory -Force | Out-Null
& $csc /nologo /warn:0 /target:exe /out:C:\lab\lab.exe lab\lab.cs
& $csc /nologo /warn:0 /target:exe /out:C:\lab\capture.exe "/r:$net\System.Runtime.dll" "/r:$net\System.Runtime.InteropServices.WindowsRuntime.dll" "/r:$net\System.Runtime.WindowsRuntime.dll" "/r:$md\Windows.Graphics.winmd" "/r:$md\Windows.Foundation.winmd" lab\capture.cs
& $csc /nologo /warn:0 /optimize+ /platform:anycpu /target:exe /out:C:\lab\helper.exe lab\helper.cs
icacls C:\lab /grant "*S-1-15-2-1:(OI)(CI)M" /grant "${env:USERNAME}:(OI)(CI)F" /t /q
$title = 'wblabwindow'
$window = Start-Process powershell -PassThru -ArgumentList '-NoProfile', '-STA', '-Command', "`"Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; `$f = New-Object System.Windows.Forms.Form; `$f.Text = '$title'; `$f.FormBorderStyle = 'None'; `$f.StartPosition = 'Manual'; `$f.Location = New-Object System.Drawing.Point(0, 0); `$f.Size = New-Object System.Drawing.Size(300, 300); `$f.TopMost = `$true; `$f.BackColor = [System.Drawing.Color]::FromArgb(18, 171, 52); `$f.Add_Shown({ [System.IO.File]::WriteAllText('C:\lab\shown.txt', 'x') }); `$null = `$f.ShowDialog()`""
for ($i = 0; $i -lt 60 -and -not (Test-Path C:\lab\shown.txt); $i++) { Start-Sleep -Milliseconds 500 }
"window shown: $(Test-Path C:\lab\shown.txt)"
$colour = 18 + 171 * 256 + 52 * 65536
New-Item C:\ordinary\outside -ItemType Directory -Force | Out-Null; 'x' | Set-Content C:\ordinary\canary.txt
foreach ($desk in 'own', 'person') { New-Item C:\ordinary\$desk -ItemType Directory -Force | Out-Null }
icacls C:\ordinary /inheritance:r /grant "${env:USERNAME}:(OI)(CI)F" /t /q
C:\lab\lab.exe ordinary
# What the app gives a command: folders of its own, and nothing of the person's.
foreach ($d in 'home', 'tmp', 'home\AppData\Local', 'home\AppData\Roaming') { New-Item "C:\lab\$d" -ItemType Directory -Force | Out-Null }
$env:USERPROFILE = 'C:\lab\home'; $env:LOCALAPPDATA = 'C:\lab\home\AppData\Local'; $env:APPDATA = 'C:\lab\home\AppData\Roaming'; $env:TEMP = 'C:\lab\tmp'; $env:TMP = 'C:\lab\tmp'
C:\lab\lab.exe browsers
Stop-Process -Id $window.Id
