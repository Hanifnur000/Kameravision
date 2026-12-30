# Jalankan uji deteksi pada video contoh (folder video_uji) atau rekaman raw hasil trial.
# Contoh:
#   .\run_video_test.ps1 -NoMqtt -Save
#   .\run_video_test.ps1 -Source "video_uji\botol360p24fps.mp4" -NoMqtt -Save -NoShow
#   .\run_video_test.ps1 -Source "Rohman.mp4" -NoMqtt -Save -NoShow   # nama file saja dicari di video_uji
#   .\run_video_test.ps1 -Source "outputs\trial_line_1\run_xxx\raw.mp4" -NoMqtt -Save -NoShow
# Bandingkan baseline vs preset quick-fix botol miring pada raw.mp4:
#   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_xxx\raw.mp4" -NoMqtt -NoShow -Diag -OutDir "outputs\replay_baseline"
#   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_xxx\raw.mp4" -NoMqtt -NoShow -Diag -Preset tilt -OutDir "outputs\replay_tilt"
# -Preset tilt hanya menambah argumen --conf-low 0.10 untuk replay; vision_config.json tidak diubah.
[CmdletBinding()]
param(
    [string]$Model = "models\yolo26n_seg_v1_fp16_openvino_model",
    [string]$Source = "video_uji\Rohman.mp4",
    [string]$Device = "AUTO",
    [string]$Line = "0.6,0,0.6,1",
    [ValidateSet("any", "in", "out")]
    [string]$Direction = "out",
    [ValidateSet("baseline", "tilt")]
    [string]$Preset = "baseline",
    [int]$VerdictDelay = 3,
    [int]$MaxFrames = 0,
    [string]$OutDir = "",
    [string]$Python = "",
    [switch]$Save,
    [switch]$SaveRaw,
    [switch]$NoShow,
    [switch]$NoMqtt,
    [switch]$Diag,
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

    # Nama file saja (mis. -Source "Rohman.mp4") diresolusi ke folder video_uji.
    if (
        -not ($Source -match '^\d+$') -and
        $Source -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://' -and
        -not [System.IO.Path]::IsPathRooted($Source) -and
        -not (Test-Path -LiteralPath $Source)
    ) {
        $videoCandidate = Join-Path (Join-Path $root "video_uji") $Source
        if (Test-Path -LiteralPath $videoCandidate) {
            $Source = Join-Path "video_uji" $Source
        }
    }

    $cliArgs = @(
        "count_openvino_v2_quality.py",
        "--model", $Model,
        "--source", $Source,
        "--device", $Device,
        "--bottle-class", "botol",
        "--label-class", "label",
        "--one-way"
    )
    if ($PSBoundParameters.ContainsKey("Line")) { $cliArgs += @("--line", $Line) }
    if ($PSBoundParameters.ContainsKey("Direction")) { $cliArgs += @("--direction", $Direction) }
    if ($Preset -eq "tilt") { $cliArgs += @("--conf-low", "0.10") }
    if ($PSBoundParameters.ContainsKey("VerdictDelay")) { $cliArgs += @("--verdict-delay", "$VerdictDelay") }
    if (-not [string]::IsNullOrWhiteSpace($OutDir)) { $cliArgs += @("--out-dir", $OutDir) }
    if (-not $NoShow) { $cliArgs += "--show" }
    if ($Save) { $cliArgs += "--save" }
    if ($SaveRaw) { $cliArgs += "--save-raw" }
    if ($Diag) { $cliArgs += "--diag" }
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