# Jalankan deteksi dari kamera live (USB Web Camera) untuk trial/produksi.
# Contoh trial lengkap (rekam annotated + raw, tanpa MQTT):
#   .\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -OutDir "outputs\trial_line_1"
# Kalibrasi posisi garis:
#   .\run_live_camera.ps1 -NoMqtt -PickLine
# Mode tanpa jendela (lebih ringan FPS, pakai batas frame):
#   .\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -NoShow -MaxFrames 3600 -OutDir "outputs\trial_noshow"
[CmdletBinding()]
param(
    [string]$Source = "0",
    [string]$Model = "models\yolo26n_seg_v1_fp16_openvino_model",
    [ValidateSet("auto", "msmf", "dshow", "any")]
    [string]$CamBackend = "msmf",
    [string]$Device = "AUTO",
    [string]$Line = "0.6,0,0.6,1",
    [ValidateSet("any", "in", "out")]
    [string]$Direction = "out",
    [int]$VerdictDelay = 3,
    [int]$Width = 640,
    [int]$Height = 480,
    [int]$Fps = 30,
    [int]$MaxFrames = 0,
    [string]$OutDir = "",
    [string]$Python = "",
    [switch]$Save,
    [switch]$SaveRaw,
    [switch]$NoShow,
    [switch]$PickLine,
    [switch]$NoMqtt,
    [switch]$Diag,
    [switch]$NoCamTuning,
    [switch]$NoNotgoodSnapshot,
    [switch]$MqttPrintPayload
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root
try {
    if ([string]::IsNullOrWhiteSpace($Python)) {
        $candidates = @(
            (Join-Path $root ".venv\Scripts\python.exe"),
            (Join-Path $root "venv\Scripts\python.exe")
        )
        $found = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
        $Python = if ($found) { $found } else { "python" }
    }

    $cliArgs = @(
        "count_openvino_v2_quality.py",
        "--model", $Model,
        "--source", $Source,
        "--cam-backend", $CamBackend,
        "--device", $Device,
        "--cam-width", "$Width",
        "--cam-height", "$Height",
        "--cam-fps", "$Fps",
        "--bottle-class", "botol",
        "--label-class", "label",
        "--one-way"
    )
    # Garis/arah/verdict-delay mengikuti vision_config.json, kecuali operator memberi parameter.
    if ($PSBoundParameters.ContainsKey("Line")) { $cliArgs += @("--line", $Line) }
    if ($PSBoundParameters.ContainsKey("Direction")) { $cliArgs += @("--direction", $Direction) }
    if ($PSBoundParameters.ContainsKey("VerdictDelay")) { $cliArgs += @("--verdict-delay", "$VerdictDelay") }
    if (-not [string]::IsNullOrWhiteSpace($OutDir)) { $cliArgs += @("--out-dir", $OutDir) }
    if (-not $NoShow) { $cliArgs += "--show" }
    if ($Save) { $cliArgs += "--save" }
    if ($SaveRaw) { $cliArgs += "--save-raw" }
    if ($PickLine) { $cliArgs += "--pick-line" }
    if ($Diag) { $cliArgs += "--diag" }
    if ($NoCamTuning) { $cliArgs += "--no-cam-tuning" }
    if ($NoMqtt) { $cliArgs += @("--mqtt-broker=", "--stream-port", "0", "--no-ng-payload") }
    if ($NoNotgoodSnapshot) { $cliArgs += "--no-notgood-snapshot" }
    if ($MqttPrintPayload) { $cliArgs += "--mqtt-print-payload" }
    if ($MaxFrames -gt 0) { $cliArgs += @("--max-frames", "$MaxFrames") }

    Write-Host "[run] $Python $($cliArgs -join ' ')"
    & $Python @cliArgs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}