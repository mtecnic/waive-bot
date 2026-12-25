/**
 * Lines a model writes on a Windows computer on an ordinary day: looking at files, tables, dates, a build, a small
 * script. Written by hand. The app has to be able to read them, or it asks about everything.
 */
export const EVERYDAY_POWERSHELL: readonly string[] = String.raw`Get-ChildItem
Get-ChildItem -Recurse -File | Select-Object FullName, Length
Get-ChildItem -Path . -Filter *.csv -Recurse | Sort-Object LastWriteTime -Descending | Select-Object -First 10
Get-Content notes.txt
Get-Content .\src\index.ts -TotalCount 40
Get-Content "C:\work\My Files\a.txt" -Raw
(Get-Content data.json -Raw | ConvertFrom-Json).items.Count
$data = Get-Content data.json -Raw | ConvertFrom-Json; $data.items | Where-Object { $_.price -gt 10 } | ForEach-Object { $_.name }
$rows = Import-Csv orders.csv; $rows | Group-Object Status | Select-Object Name, Count
Import-Csv .\orders.csv | Measure-Object -Property Total -Sum | Select-Object -ExpandProperty Sum
$sum = 0; foreach ($r in $rows) { $sum += [decimal]$r.Total }; Write-Output "Total: $sum"
Set-Content -Path out.txt -Value "Hello"
"Hello" | Out-File -FilePath out.txt -Encoding utf8
"Hello" > out.txt
Add-Content log.txt "done at $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
New-Item -ItemType Directory -Force -Path reports | Out-Null
if (Test-Path out.txt) { Remove-Item out.txt }
if (-not (Test-Path reports)) { New-Item -ItemType Directory reports | Out-Null }
if (!(Test-Path "reports")) { mkdir reports }
Copy-Item a.txt b.txt
Move-Item -Path .\a.txt -Destination .\old\ -Force
Get-Date -Format "yyyy-MM-dd"
(Get-Date).AddDays(-7).ToString("yyyy-MM-dd")
$d = (Get-Date).AddDays(-30); Get-ChildItem | Where-Object { $_.LastWriteTime -lt $d }
Get-ChildItem | Where-Object Length -gt 1MB
gci | select Name, @{n='kb';e={[math]::Round($_.Length / 1kb, 1)}}
gci | select Name,@{n='kb';e={$_.Length / 1kb}}
Get-ChildItem | Select-Object Name, @{Name='SizeKB'; Expression={ [math]::Round($_.Length / 1KB, 2) }} | Format-Table -AutoSize
node --version
npm test
npm run build 2>&1 | Select-Object -Last 30
npx tsc --noEmit
python script.py --input data.csv --output out.csv
python -c "print(1+1)"
git status
git status 2>&1
git add -A; git commit -m "Update prices"
git log --oneline -10
git diff --stat HEAD~1
git --no-pager log -5 --format="%h %s"
cd reports; ls
Set-Location C:\work\shop; git status
Get-Process | Sort-Object CPU -Descending | Select-Object -First 5 Name, CPU
Get-Command python -ErrorAction SilentlyContinue
if (Get-Command python -ErrorAction SilentlyContinue) { python --version } else { Write-Output "no python" }
try { Get-Content missing.txt -ErrorAction Stop } catch { Write-Output "Error: $($_.Exception.Message)" }
try { npm test } catch { Write-Error $_ } finally { Write-Output "finished" }
$ErrorActionPreference = 'Stop'; npm ci
$env:NODE_ENV = 'test'; npm test
$env:PATH
Write-Host "Done." -ForegroundColor Green
Write-Output "a", "b"
$x = @{ name = 'Ada'; age = 36 }; $x | ConvertTo-Json
$list = @(); foreach ($f in Get-ChildItem *.txt) { $list += $f.Name }; $list -join ', '
$list = New-Object System.Collections.ArrayList; [void]$list.Add('a'); $list.Count
$list = [System.Collections.Generic.List[string]]::new(); $list.Add('a'); $list
1..5 | ForEach-Object { "Line $_" }
for ($i = 0; $i -lt 5; $i++) { Write-Output $i }
$i = 0; while ($i -lt 3) { $i++; Write-Output $i }
do { $i-- } while ($i -gt 0)
$text = Get-Content a.txt -Raw; $text.Replace('old', 'new') | Set-Content a.txt
(Get-Content a.txt) -replace 'old', 'new' | Set-Content a.txt
(Get-Content a.txt -Raw) -replace '(?m)^foo', 'bar' | Set-Content a.txt -NoNewline
$c = Get-Content a.txt; $c[0]; $c[-1]; $c.Count
$c[0..4]
Get-Content log.txt | Select-String -Pattern 'error' | Select-Object -First 20
Select-String -Path *.ts -Pattern "TODO" | ForEach-Object { "$($_.Filename):$($_.LineNumber): $($_.Line.Trim())" }
Get-ChildItem -Recurse -Include *.ts, *.tsx | Select-String "useState" -List | Select-Object Path
Get-ChildItem | ForEach-Object { $_.Name.ToUpper() }
Get-ChildItem | ForEach-Object Name
Get-ChildItem *.jpg | Rename-Item -NewName { $_.Name -replace ' ', '_' }
Compress-Archive -Path reports\* -DestinationPath reports.zip -Force
Expand-Archive data.zip -DestinationPath data
Invoke-WebRequest -Uri "https://example.com/a.json" -OutFile a.json
Invoke-RestMethod https://example.com/api | ConvertTo-Json -Depth 5
Get-FileHash a.zip -Algorithm SHA256 | Select-Object -ExpandProperty Hash
[math]::Round(12.345, 2)
[int]"42" + 1
[Environment]::OSVersion.Version
[System.IO.Path]::GetExtension("a.txt")
[System.IO.File]::ReadAllText("a.txt")
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Content a.txt
2 + 2
(2 + 3) * 4
$a = 5; $b = 7; $a * $b
$name = "Ada"; Write-Output "Hello, $name!"
$p = Join-Path $PWD 'reports'; Test-Path $p
$p = Join-Path (Get-Location) 'reports' ; Get-ChildItem $p
Set-Content -Path $p -Value $text
$text | Set-Content $p
Set-Content (Join-Path $PWD 'a.txt') 'x'
$result = if ($x) { 'yes' } else { 'no' }; $result
function Add-Two($n) { $n + 2 }; Add-Two 5
function Get-Total { param([string]$Path) (Import-Csv $Path | Measure-Object Total -Sum).Sum }; Get-Total orders.csv
switch ($x) { 'a' { 'first' } default { 'other' } }
Get-ChildItem | Measure-Object -Property Length -Sum | ForEach-Object { "{0:N2} MB" -f ($_.Sum / 1MB) }
"{0:N2}" -f 3.14159
$r = Invoke-RestMethod -Uri $url -Method Get; $r.items | Format-Table
Get-Content a.txt | Out-Null; $LASTEXITCODE
npm test; if ($LASTEXITCODE -ne 0) { exit 1 }
npm run lint && npm test
Get-ChildItem Env: | Sort-Object Name
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version
Get-Volume | Select-Object DriveLetter, SizeRemaining
Start-Sleep -Seconds 2
$json = @{ a = 1; b = @(1, 2, 3) } | ConvertTo-Json -Depth 4; Set-Content x.json $json
[pscustomobject]@{ Name = 'a'; Total = 3 } | Export-Csv t.csv -NoTypeInformation
$rows | Export-Csv -Path out.csv -NoTypeInformation -Encoding UTF8
$h = @{}; foreach ($r in $rows) { $h[$r.Id] = $r.Name }; $h.Keys.Count
$h.ContainsKey('a')
$rows | Sort-Object { [int]$_.Qty } -Descending | Select-Object -First 3
$rows | Where-Object { $_.Status -eq 'open' -and $_.Total -gt 100 }
Get-ChildItem -Directory | ForEach-Object { $n = (Get-ChildItem $_.FullName -File).Count; "$($_.Name): $n" }
"a,b,c".Split(',') | ForEach-Object { $_.Trim() }
"a b" -split ' '
Test-Path .git
Get-Content package.json | ConvertFrom-Json | Select-Object -ExpandProperty scripts
Resolve-Path .
Get-Location
pwd
ls -la
cat a.txt
type a.txt
echo hello
echo "a" "b"
dir *.md
mkdir a, b
rm a.txt
Remove-Item -Recurse -Force build
Tee-Object -FilePath a.txt -InputObject "x"
Get-Content a.txt | ForEach-Object { $_ -replace '\s+$', '' } | Set-Content b.txt
$null = New-Item -ItemType File -Path a.txt -Force
if ($a -gt 3 -and $b -lt 9) { "ok" } elseif ($a -eq 0) { "zero" } else { "no" }
Write-Output ("Total: " + $sum)
Write-Output ('=' * 40)
Write-Host ""
docker ps
code .
uv run main.py
pytest -q tests/test_a.py::test_b
cargo build --release
dotnet test --filter "Category=Unit"
pip install -r requirements.txt
node -e "console.log(process.version)"
npm install lodash@4.17.21
ffmpeg -i in.mp4 -vf scale=640:-1 out.mp4
magick in.png -resize 50% out.png
curl.exe -s https://example.com
rg "TODO" src -n
findstr /s /i "todo" *.ts
where.exe node
$(Get-Date).Year
$files = Get-ChildItem -Recurse -File; "Files: $($files.Count), size: $([math]::Round(($files | Measure-Object Length -Sum).Sum / 1MB, 2)) MB"
$html = $html.Replace('{{name}}', 'Ada')
$path = 'a.txt'
$msg = "Done."
throw "No $x found"
return -not $x
& { Get-Date }
(git status) > status.txt
git push 2>&1
$j = Get-Content package.json -Raw | ConvertFrom-Json; $j.version = '1.2.0'; $j | ConvertTo-Json -Depth 10 | Set-Content package.json
$j = Get-Content a.json -Raw | ConvertFrom-Json; $j.scripts.build = 'vite build'; $j | ConvertTo-Json | Set-Content a.json
Import-Csv prices.csv | ForEach-Object { $_.Price = [decimal]$_.Price * 1.05; $_ } | Export-Csv new.csv -NoTypeInformation
Import-Csv prices.csv | ForEach-Object { $_ | Add-Member NoteProperty Gross ([decimal]$_.Price * 1.2) -PassThru } | Export-Csv gross.csv -NoTypeInformation
$rows = Import-Csv a.csv; foreach ($r in $rows) { $r.Total = [int]$r.Count * 2 }; $rows | Export-Csv b.csv
$rows = Import-Csv a.csv; $rows | Where-Object { $_.City -eq 'Bern' } | % { $_.Zip = '3000' }
$t = @{}; foreach ($f in Get-ChildItem) { $t[$f.Extension] = $f.Length }; $t
$o = [pscustomobject]@{ A = 1 }; $o.A = 2; $o
$t = [ordered]@{}; $t.a = 1; $t['b'] = 2
$t = @{}; Import-Csv a.csv | % { $t[$_.Name] += [int]$_.Count }
$list = [System.Collections.Generic.List[string]]::new(); foreach ($f in Get-ChildItem) { $list.Add($f.Name) }; $list.Count
Get-ChildItem *.txt | Rename-Item -NewName { $_.Name -replace '\.txt$', '.bak' }
function Get-Total { param([Parameter(Mandatory=$true, ValueFromPipeline=$true)][string]$File) (Import-Csv $File | Measure-Object Total -Sum).Sum }; Get-Total a.csv`.split('\n').concat([
  '$text.Replace("`r`n", "`n")',
  "$text = @'\nline 1\nline 2 $x\n'@\nSet-Content -Path a.txt -Value $text",
  '@\'\n<html>\n  <p class="x">it\'s</p>\n</html>\n\'@ | Set-Content index.html -Encoding utf8',
  '@"\nTotal: $sum\nToday: $(Get-Date)\n"@ | Out-File report.txt',
  "$rows = Import-Csv orders.csv\n\n# open orders only\n$open = $rows | Where-Object { $_.Status -eq 'open' }\n$open | Format-Table\n",
  'foreach ($f in Get-ChildItem *.txt) {\n  $n = (Get-Content $f).Count\n  Write-Output "$($f.Name): $n lines"\n}',
  "if (Test-Path a.txt) {\n    Write-Output 'yes'\n}\nelse {\n    Write-Output 'no'\n}",
  "if (Test-Path a.txt) {\n    Write-Output 'yes' # there\n} else {\n    Write-Output 'no'\n}",
  'Get-ChildItem |\n  Sort-Object Length |\n  Select-Object -First 3',
  'Get-ChildItem `\n  -Recurse `\n  -Filter *.md',
  "$x = @{\n  name = 'a'\n  list = @(\n    'x',\n    'y'\n  )\n  n = 1 + 2\n}\n$x | ConvertTo-Json",
  "function Get-Size {\n  param(\n    [string]$Path = '.',\n    [int]$Top = 5\n  )\n  Get-ChildItem $Path | Sort-Object Length -Descending | Select-Object -First $Top\n}\nGet-Size -Path src",
  'try {\n  $r = Invoke-RestMethod https://example.com\n  $r | ConvertTo-Json\n} catch {\n  Write-Output "failed: $_"\n}',
  '$total = 0\nforeach ($row in (Import-Csv a.csv)) {\n  if ([double]$row.Price -ge 5) { $total += [double]$row.Price * [int]$row.Qty }\n}\n"{0:N2}" -f $total',
  "Get-Content a.csv | Select-Object -Skip 1 | ForEach-Object {\n  $p = $_ -split ','\n  [pscustomobject]@{ Name = $p[0]; Qty = [int]$p[1] }\n} | Sort-Object Qty | Format-Table",
  'cd C:\\work\\shop\nnpm test\n',
]);
