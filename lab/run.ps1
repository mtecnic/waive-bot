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
'== outside'
$said = C:\lab\capture.exe see $colour $title; $said
$monitor = ($said | Select-String '^monitor=(\d+)').Matches[0].Groups[1].Value
$number = ($said | Select-String '^window=(\d+)').Matches[0].Groups[1].Value
'== outside, jobs and many'; C:\lab\capture.exe job; C:\lab\capture.exe many 230 each
'== the helper as an ordinary account'
New-Item C:\lab\ordinary\outside -ItemType Directory -Force | Out-Null; 'x' | Set-Content C:\lab\ordinary\canary.txt
@'
whoami /groups | Select-String 'S-1-5-32-544|S-1-16-' | Out-File C:\lab\ordinary\who.txt
foreach ($desk in 'own', 'person') { & C:\lab\helper.exe --selftest C:\lab\ordinary\$desk --container waivebot.ordinary-$desk --outside C:\lab\ordinary\outside --canary C:\lab\ordinary\canary.txt --port 9 --desk $desk *>&1 | Out-File C:\lab\ordinary\$desk.txt; "exit $LASTEXITCODE" | Out-File -Append C:\lab\ordinary\$desk.txt }
'x' | Set-Content C:\lab\ordinary\done.txt
'@ | Set-Content C:\lab\ordinary.ps1
foreach ($desk in 'own', 'person') { New-Item C:\lab\ordinary\$desk -ItemType Directory -Force | Out-Null }
runas /trustlevel:0x20000 "powershell -NoProfile -ExecutionPolicy Bypass -File C:\lab\ordinary.ps1"
for ($i = 0; $i -lt 90 -and -not (Test-Path C:\lab\ordinary\done.txt); $i++) { Start-Sleep -Milliseconds 1000 }
foreach ($f in 'who', 'own', 'person') { "-- $f"; Get-Content C:\lab\ordinary\$f.txt -ErrorAction Continue }
# What the app gives a command: folders of its own, and nothing of the person's.
foreach ($d in 'home', 'tmp', 'home\AppData\Local', 'home\AppData\Roaming') { New-Item "C:\lab\$d" -ItemType Directory -Force | Out-Null }
$env:USERPROFILE = 'C:\lab\home'; $env:LOCALAPPDATA = 'C:\lab\home\AppData\Local'; $env:APPDATA = 'C:\lab\home\AppData\Roaming'; $env:TEMP = 'C:\lab\tmp'; $env:TMP = 'C:\lab\tmp'
C:\lab\lab.exe outer 0
C:\lab\lab.exe outer 254
C:\lab\lab.exe $colour $title $monitor $number
Stop-Process -Id $window.Id
