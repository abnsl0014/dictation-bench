# Test-only: reproduce "Transcriber exited before it was ready" (Blip Meeting Notes)
# with the public Windows build, under several GPU/Vulkan conditions.
# Everything is written to $env:MSTT_OUT, which the workflow encrypts before upload.
$ErrorActionPreference = 'Continue'
$out = $env:MSTT_OUT; New-Item -ItemType Directory -Force $out | Out-Null
$work = "$env:RUNNER_TEMP\mstt"; New-Item -ItemType Directory -Force $work | Out-Null
$models = "$work\models"; New-Item -ItemType Directory -Force $models | Out-Null
$log = "$out\run.log"
function L($m) { "$(Get-Date -Format o) $m" | Tee-Object -FilePath $log -Append | Out-Null }
$t0 = Get-Date

# 1. Public installer, silent per-user install
$ver = $env:BLIP_VERSION
$inst = "$work\Blip-AI-Setup-$ver.exe"
Invoke-WebRequest "https://github.com/abnsl0014/blipai-releases/releases/download/v$ver/Blip-AI-Setup-$ver.exe" -OutFile $inst -UseBasicParsing
L "installer sha256 $((Get-FileHash $inst).Hash)"
Start-Process $inst -ArgumentList '/S' -Wait
Start-Sleep 5
Get-Process -Name 'Blip-AI','Blip AI' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
$appRoot = "$env:LOCALAPPDATA\Programs\blip-ai"
$exe = Get-ChildItem $appRoot -Filter '*.exe' | Where-Object { $_.Name -notmatch 'Uninstall' } | Select-Object -First 1
L "installed exe: $($exe.FullName)"
$env:ELECTRON_RUN_AS_NODE = '1'
$electronVer = (& $exe.FullName -e "process.stdout.write(process.versions.electron)") 2>$null
Remove-Item Env:ELECTRON_RUN_AS_NODE
L "electron version: $electronVer"

# 2. Unpack the app (asar + unpacked native modules)
$app = "$work\app"
npx --yes @electron/asar extract "$appRoot\resources\app.asar" $app 2>&1 | Out-Null
L "meeting-notes present: $(Test-Path "$app\meeting-notes\stt-client.js")"
Get-ChildItem "$app\node_modules\@fugood" -ErrorAction SilentlyContinue | ForEach-Object { L "fugood pkg: $($_.Name)" }
Get-ChildItem "$app\node_modules\@fugood" -Recurse -Filter *.node -ErrorAction SilentlyContinue | ForEach-Object { L "native: $($_.FullName.Substring($app.Length)) $($_.Length)" }

# 3. Same Electron as the app, to host the harness
Push-Location $work
npm init -y 2>&1 | Out-Null
npm install --no-audit --no-fund "electron@$electronVer" 2>&1 | Out-Null
Pop-Location
$electron = "$work\node_modules\electron\dist\electron.exe"
L "harness electron exists: $(Test-Path $electron)"

# 4. Models (same files Blip downloads)
Invoke-WebRequest 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin' -OutFile "$models\ggml-large-v3-turbo-q5_0.bin" -UseBasicParsing
Invoke-WebRequest 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin' -OutFile "$models\ggml-silero-v5.1.2.bin" -UseBasicParsing
L "turbo size $((Get-Item "$models\ggml-large-v3-turbo-q5_0.bin").Length) (expected 574041195)"
# A same-size file with a damaged middle (an interrupted/garbled download that passes the size check)
python -c "import os,shutil;s=r'$models\ggml-large-v3-turbo-q5_0.bin';d=r'$models\corrupt-turbo.bin';shutil.copy(s,d);f=open(d,'r+b');f.seek(200_000_000);f.write(os.urandom(50_000_000));f.close()"
# Real speech, s16le mono 16 kHz
python -c "import soundfile as sf,numpy as np;a,sr=sf.read(r'vm\audio\dep01.flac',dtype='float32');a=a.mean(1) if a.ndim>1 else a;n=int(len(a)*16000/sr);a=np.interp(np.linspace(0,len(a)-1,n),np.arange(len(a)),a);(np.clip(a,-1,1)*32767).astype('<i2').tofile(r'$models\speech.raw')"

function Harness([string]$phase, [string[]]$scen) {
  L "== phase $phase : $($scen -join ' ')"
  $p = Start-Process $electron -ArgumentList (@("`"$PSScriptRoot\harness.js`"", "`"$app`"", "`"$models`"", "`"$out\results.jsonl`"") + $scen) `
    -RedirectStandardOutput "$out\$phase.stdout.txt" -RedirectStandardError "$out\$phase.stderr.txt" -PassThru -Wait
  L "phase $phase harness exit $($p.ExitCode)"
  "{""phase"":""$phase"",""harnessExit"":$($p.ExitCode)}" | Add-Content "$out\results.jsonl"
}

L "vulkan-1.dll in System32 before: $(Test-Path C:\Windows\System32\vulkan-1.dll)"
Get-CimInstance Win32_VideoController | ForEach-Object { L "gpu: $($_.Name) driver $($_.DriverVersion)" }
L "cpu: $((Get-CimInstance Win32_Processor).Name); RAM GB $([math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB,1))"

# Phase A: runner as-is (no GPU)
Harness 'A' @('crashcodes', 'vulkan:turbo:transcribe', 'default:turbo:load', 'vulkan:corrupt:load')

# Phase B: Vulkan loader installed, no Vulkan driver
try {
  Invoke-WebRequest 'https://sdk.lunarg.com/sdk/download/latest/windows/vulkan-runtime-components.zip' -OutFile "$work\vkrt.zip" -UseBasicParsing
  Expand-Archive "$work\vkrt.zip" "$work\vkrt" -Force
  $dll = Get-ChildItem "$work\vkrt" -Recurse -Filter vulkan-1.dll | Where-Object { $_.FullName -match 'x64' } | Select-Object -First 1
  Copy-Item $dll.FullName C:\Windows\System32\vulkan-1.dll -Force
  L "vulkan loader installed from $($dll.FullName.Substring($work.Length))"
} catch { L "vulkan loader download failed: $_" }
Harness 'B' @('vulkan:turbo:load')

# Phase C: software Vulkan GPU (Mesa lavapipe)
try {
  $rel = Invoke-RestMethod 'https://api.github.com/repos/pal1000/mesa-dist-win/releases/latest'
  $asset = $rel.assets | Where-Object { $_.name -match 'release-msvc\.7z$' } | Select-Object -First 1
  Invoke-WebRequest $asset.browser_download_url -OutFile "$work\mesa.7z" -UseBasicParsing
  7z x "$work\mesa.7z" "-o$work\mesa" -y | Out-Null
  $icd = Get-ChildItem "$work\mesa\x64" -Filter 'lvp_icd*.json' | Select-Object -First 1
  $env:VK_ICD_FILENAMES = $icd.FullName
  $env:VK_DRIVER_FILES = $icd.FullName
  L "lavapipe: $($asset.name) icd $($icd.Name)"
} catch { L "mesa download failed: $_" }
Harness 'C' @('vulkan:turbo:transcribe', 'vulkan:corrupt:load')
Remove-Item Env:VK_ICD_FILENAMES, Env:VK_DRIVER_FILES -ErrorAction SilentlyContinue

# Windows crash reports for the transcriber processes
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1001, 1026; StartTime = $t0 } -ErrorAction SilentlyContinue |
  ForEach-Object { "---- $($_.Id) $($_.TimeCreated)`n$($_.Message)" } | Out-File "$out\events.txt"
L "done"
