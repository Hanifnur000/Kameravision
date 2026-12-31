# Panduan Trial Line — openvino-bottle-qc (Bottle Counting & QC)

Panduan ini ditujukan untuk **trial penghitung & deteksi label** di lini konveyor memakai baseline konfigurasi yang sudah tervalidasi di branch `perf/optimasi`. Trial dapat dijalankan dengan dua jalur:

- **CLI offline (tanpa MQTT/bridge/database)** memakai `run_live_camera.ps1` untuk kamera USB/stream live dan `run_video_test.ps1` untuk video uji di folder `video_uji\` atau rekaman `raw.mp4` hasil trial.
- **Web monitoring & HMI** memakai dashboard React di `dashboard\` + bridge Node.js di `bridge\` + MQTT broker. Edge AI dapat dijalankan dari tombol **START INSPECTION** pada dashboard (memakai `vision_config.json`) atau dari skrip PowerShell tanpa `-NoMqtt`.

Root proyek yang dipakai di panduan ini: `D:\Kerja\openvino-bottle-qc`.

> **Catatan Cakupan Model Saat Ini:** 
> Deteksi memakai 2 kelas (`botol` dan `label`) dengan guard rasio frame. 
> - **Baseline Aktif:** `label_ratio: 0.5` (Botol harus terlihat labelnya minimal 50% dari jendela 30 frame terakhir).
> - **Keterbatasan:** Kasus *partial occlusion* kecil (misalnya stiker/gangguan kecil yang tidak menurunkan rasio label di bawah 50%) masih bisa lolos ke `GOOD`. Ini dicatat sebagai backlog Dataset v2.

---

## 1. Rekomendasi Durasi & Skenario Sesi

Total waktu di line yang disarankan sekitar **15–20 menit**:

| Sesi | Durasi | Tujuan |
| :--- | :---: | :--- |
| **Sesi 0 — Kalibrasi** | 1–2 menit | Cek sudut webcam, pencahayaan, posisi garis merah (`-PickLine`), dan arah gerak botol. |
| **Sesi 1 — Trial Utama** | **3–5 menit** | Rekam video `annotated` + `raw` (~120–200 botol pada laju ~40 botol/menit). Selipkan 3–5 botol tanpa label / label ditutup penuh jika memungkinkan. |
| **Sesi 2 — Opsional (Kondisi Sulit)** | 2–3 menit | Rekam klip terpisah saat botol sangat rapat, tangan operator melintas, atau lampu silau sebagai bahan evaluasi model berikutnya. |

> **Catatan:** Jangan langsung merekam 20–30 menit dalam satu sesi. Sesi 3–5 menit jauh lebih aman dari risiko salah posisi garis dan tetap realistis untuk dihitung ulang manual dari video `raw`.

### Ringkasan jalur eksekusi

| Jalur | Perintah / Aplikasi | MQTT & Dashboard | Rekaman `annotated` + `raw` |
| :--- | :--- | :--- | :--- |
| Uji video CLI (offline) | `run_video_test.ps1` | Tidak (`-NoMqtt`) | Ya (`-Save -SaveRaw`) |
| Kamera live CLI (offline) | `run_live_camera.ps1` | Tidak (`-NoMqtt`) | Ya (`-Save -SaveRaw`) |
| Kamera live CLI + monitoring web | `run_live_camera.ps1` **tanpa** `-NoMqtt` | Ya (data MQTT masuk dashboard) | Ya |
| Web HMI | `dashboard\` → **HMI Control & Setup** → **START INSPECTION** | Ya (bridge menjalankan Python) | Lewat toggle **Simpan Video Anotasi/Mentah** |

---

## 2. Persiapan Sebelum Berangkat (Di Meja)

### A. Cek Konfigurasi, Folder Video, dan Smoke Test

Pastikan `vision_config.json` memuat `label_ratio` (baseline `0.5`) dan `label_tail` (baseline `0`). Untuk mode web, pastikan juga `mqtt_broker` (`localhost` bila broker di laptop yang sama), `mqtt_port` (`1883`), `stream_port` (`8081`; `0` = live preview nonaktif), `show_window`, `save_video`, dan `save_raw` sudah sesuai.

Semua video contoh/uji sekarang berada di folder **`video_uji\`** (bukan di root proyek): `Rohman.mp4`, `Nur.mp4`, `Sequence 01.mp4`, `botol1menit.mp4`, `botol1menit360.mp4`, `botol360p15fps.mp4`, `botol360p24fps.mp4`, `botol_kecil.mp4`, `konveyor_sample.mp4`. `-Source` menerima path lengkap, path relatif (`video_uji\Rohman.mp4`), atau nama file saja (`Rohman.mp4` → otomatis dicari di `video_uji`).

**Smoke test video (offline, tanpa MQTT):**

```powershell
cd D:\Kerja\openvino-bottle-qc
.\run_video_test.ps1 -Source "Rohman.mp4" -NoMqtt -Save -SaveRaw -MaxFrames 100 -OutDir "outputs\smoke_test_video"
```

Pastikan:
- [ ] Baris `[run]` memuat `--source video_uji\Rohman.mp4` (atau path video yang dipilih)
- [ ] Konsol mencetak `[info] config: ...\vision_config.json (ditemukan)` dan `[info] mode LABEL ...`
- [ ] Konsol mencetak `[info] MQTT nonaktif (broker kosong)` dan `[preview] MJPEG nonaktif (--stream-port 0)`
- [ ] Di `outputs\smoke_test_video\run_...\` terdapat `annotated.mp4` dan `raw.mp4`, ukuran > 0 KB, bisa diputar di VLC

**Smoke test kamera live (offline, 100 frame):**

```powershell
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -MaxFrames 100 -OutDir "outputs\smoke_test_camera"
```

Pastikan:
- [ ] Konsol mencetak `[info] sumber 0 | kamera backend=MSMF | 640x480` (dan memuat `vision_config.json`)
- [ ] Konsol mencetak `[info] MQTT nonaktif (broker kosong)`
- [ ] Tampilan video adalah **USB Web Camera** (bukan kamera laptop)
- [ ] Di `outputs\smoke_test_camera\run_...\`, terdapat `annotated.mp4` dan `raw.mp4` yang valid
- [ ] Sisa ruang disk `D:\` minimal **2–3 GB** kosong

> Catatan: `-NoMqtt` pada kedua skrip menambahkan `--mqtt-broker=`, `--stream-port 0`, dan `--no-ng-payload`. Artinya mode ini benar-benar offline: tidak mengirim ke dashboard dan live preview MJPEG nonaktif.

### B. Menyiapkan Web Dashboard (MQTT → Bridge → Dashboard)

Untuk trial yang dipantau lewat web, jalankan tiga layanan berikut. Jika ingin kontrol **START/STOP Edge AI dari HMI**, bridge, dashboard, dan Python Edge harus berada di **mesin yang sama**. Bila Edge di laptop terpisah, jalankan Edge dari skrip dengan `mqtt_broker` diarahkan ke IP laptop server; dashboard tetap menerima data MQTT, tetapi tombol START/STOP HMI tidak mengendalikan laptop Edge tersebut.

1. **MQTT Broker** (contoh native Windows):
   ```powershell
   Start-Service mosquitto
   Get-NetTCPConnection -LocalPort 1883 -State Listen
   ```
   Alternatif Docker:
   ```powershell
   cd D:\Kerja\openvino-bottle-qc\docker
   docker compose up -d mqtt
   ```

2. **Bridge** (port `3001`, dari `bridge\`):
   ```powershell
   cd D:\Kerja\openvino-bottle-qc\bridge
   if (-not (Test-Path .env)) { Copy-Item .env.example .env }
   npm install
   npm start
   ```
   Verifikasi: `Invoke-RestMethod -Uri "http://localhost:3001/"` → status `Bridge API is running` dan MQTT terhubung.

3. **Dashboard React** (port `5173`, dari `dashboard\`):
   ```powershell
   cd D:\Kerja\openvino-bottle-qc\dashboard
   npm install
   npm run dev
   ```
   Buka `http://localhost:5173`. Untuk diakses dari perangkat lain di LAN:
   ```powershell
   npm run dev -- --host 0.0.0.0
   ```
   lalu buka `http://<IP-laptop-server>:5173`. Bila bridge berada di mesin lain, buat `dashboard\.env.local` berisi `VITE_API_URL=http://<IP-server>:3001` lalu restart `npm run dev`.

Checklist web sebelum trial:
- [ ] Header dashboard menampilkan **Live** (SSE) atau **Polling**, dan **MQTT Connected**
- [ ] Footer menampilkan mode storage **JSON** (default) atau **PostgreSQL** dan jumlah entri
- [ ] Menu **HMI Control & Setup** menampilkan status **STOPPED / STANDBY** dan tombol **▶ START INSPECTION**
- [ ] Sumber video di form HMI diisi nama file di `video_uji` (mis. `Rohman.mp4` atau `video_uji\Rohman.mp4`) untuk uji video, atau `0`/`1` untuk kamera USB; lalu klik **💾 Simpan Konfigurasi**
- [ ] Klik **▶ START INSPECTION**: lampu berubah **RUNNING**, PID muncul, **Mini Console** menampilkan log `[info] ...`; aktifkan **Live Preview** bila perlu streaming MJPEG
- [ ] Bila memakai skrip CLI + web monitoring, jalankan tanpa `-NoMqtt`, misalnya `.\run_video_test.ps1 -Source "Rohman.mp4" -Save -MaxFrames 100` atau `.\run_live_camera.ps1 -Save`; pastikan data masuk ke dashboard

> Penting: jika Edge dijalankan dari skrip di luar HMI, dashboard tetap menampilkan data MQTT, tetapi status HMI dan tombol Live Preview bridge tidak mengikuti proses tersebut (bridge hanya memonitor proses yang dijalankannya sendiri). Untuk preview saat Edge dijalankan manual, gunakan jendela OpenCV atau akses langsung `http://localhost:8081/video_feed`.

### C. Barang yang Wajib Dibawa
- [ ] Charger laptop (**wajib dicolok** selama trial, set Power Mode Windows ke **Best Performance**)
- [ ] Lakban / selotip / klem kecil untuk mengunci webcam agar tidak bergetar
- [ ] Kertas/selotip kecil untuk menutup label pada 2–5 botol (simulasi `NOTGOOD` bila tidak ada botol polos)
- [ ] HP/buku catatan untuk mencatat hitungan manual botol fisik per sesi

---

## 3. Pilihan Cara Menjalankan Uji

### A. Uji Video dengan `run_video_test.ps1`

Dipakai untuk smoke test di meja, uji video contoh `video_uji\`, dan replay `raw.mp4` hasil trial. Skrip berpindah ke root proyek, memilih Python dari `.venv`/`venv`, lalu menjalankan `count_openvino_v2_quality.py` dengan mode label (`--bottle-class botol --label-class label --one-way`).

```powershell
cd D:\Kerja\openvino-bottle-qc

# Default: video_uji\Rohman.mp4, tampil jendela, tanpa MQTT, simpan annotated
.\run_video_test.ps1 -NoMqtt -Save

# Pilih video lain di video_uji (nama file saja atau path relatif)
.\run_video_test.ps1 -Source "botol360p24fps.mp4" -NoMqtt -Save -NoShow
.\run_video_test.ps1 -Source "video_uji\Sequence 01.mp4" -NoMqtt -Save -SaveRaw -MaxFrames 300

# Uji dengan diagnostik funnel dan simpan video
.\run_video_test.ps1 -Source "Rohman.mp4" -NoMqtt -Save -SaveRaw -Diag -OutDir "outputs\uji_video"

# Replay raw hasil trial (path eksplisit, bukan di video_uji)
.\run_video_test.ps1 -Source "outputs\trial_line_1\run_xxx\raw.mp4" -NoMqtt -Save -NoShow

# Bandingkan baseline vs preset tilt untuk kasus botol miring
.\run_video_test.ps1 -Source "outputs\trial_line_1\run_xxx\raw.mp4" -NoMqtt -NoShow -Diag -OutDir "outputs\replay_baseline"
.\run_video_test.ps1 -Source "outputs\trial_line_1\run_xxx\raw.mp4" -NoMqtt -NoShow -Diag -Preset tilt -OutDir "outputs\replay_tilt"
```

Catatan `run_video_test.ps1`:
- Parameter `-Line`, `-Direction`, `-VerdictDelay` hanya dikirim ke Python bila ditulis eksplisit; jika tidak, nilai diambil dari `vision_config.json`.
- `-Preset tilt` hanya menambah `--conf-low 0.10`; `vision_config.json` tidak diubah.
- `-NoMqtt` mematikan MQTT dan live preview MJPEG. Tanpa `-NoMqtt`, video diproses lebih cepat dari realtime tetapi setiap botol mengirim payload ke MQTT/bridge; untuk simulasi laju real-time di dashboard gunakan kamera live atau mode `--fps`/`--max-frames` sewajarnya.
- Hentikan replay yang memakai jendela dengan `q`/`Esc`; jika memakai `-NoShow`, proses berhenti sendiri saat video habis atau `-MaxFrames` tercapai.

### B. Kamera Live dengan `run_live_camera.ps1`

Dipakai untuk trial utama di line dengan USB Web Camera atau stream RTSP/HTTP. Default: kamera `0`, backend `MSMF`, `640x480@30`, kelas `botol` + `label`, mode `--one-way`, dan nilai garis/arah/verdict dari `vision_config.json` kecuali dioverride lewat parameter.

```powershell
cd D:\Kerja\openvino-bottle-qc

# Trial offline penuh: rekam annotated + raw, tanpa MQTT
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -OutDir "outputs\trial_line_1"

# Kalibrasi garis dengan mouse
.\run_live_camera.ps1 -NoMqtt -PickLine

# Kamera kedua / backend lain
.\run_live_camera.ps1 -Source 1 -CamBackend msmf -NoMqtt -Save -OutDir "outputs\trial_kamera1"

# Resolusi lain
.\run_live_camera.ps1 -Source 0 -Width 1280 -Height 720 -Fps 30 -Save

# Dengan monitoring web (JANGAN pakai -NoMqtt; pastikan MQTT/bridge/dashboard aktif)
.\run_live_camera.ps1 -Save -SaveRaw -OutDir "outputs\trial_line_web"

# Mode ringan tanpa jendela, berhenti otomatis setelah batas frame
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -NoShow -MaxFrames 3600 -OutDir "outputs\trial_line_noshow"
```

Catatan `run_live_camera.ps1`:
- `-Source` berisi indeks kamera (`0`, `1`, …) atau URL stream (`rtsp://...`, `http://...`).
- `-PickLine` membutuhkan jendela OpenCV; ambil 2 titik untuk garis merah, lalu catat koordinat yang dicetak dan pakai dengan `-Line "x1,y1,x2,y2"` atau masukkan ke HMI.
- Tanpa `-NoMqtt`, Edge mengirim MQTT ke `mqtt_broker:mqtt_port` di `vision_config.json` dan menyalakan live preview di `stream_port` (default `8081`).
- Hentikan rekaman dengan **`q`/`Esc`** di jendela video agar `annotated.mp4` dan `raw.mp4` tertutup rapi.

### C. Web HMI dari `dashboard\`

HMI menjalankan `count_openvino_v2_quality.py` secara lokal dari bridge memakai konfigurasi `vision_config.json` (tanpa melalui skrip `.ps1`). Argumen yang diteruskan antara lain `--source`, `--model`, `--device`, `--cam-backend`, `--bottle-class botol --label-class label --one-way`, `--line`, `--direction`, `--verdict-delay`, `--mqtt-broker`, `--mqtt-port`, `--mqtt-topic`, `--device-id`, `--stream-port`, `--label-ratio`, `--label-tail`, serta `--show`/`--save`/`--save-raw` sesuai toggle. Tidak ada kontrol `-MaxFrames` atau `-PickLine` di HMI.

Alur HMI:
1. Buka `http://localhost:5173`, pilih **HMI Control & Setup**.
2. Isi **Sumber Video / Kamera**:
   - video uji: `video_uji\Rohman.mp4` atau cukup `Rohman.mp4` (dicari di `video_uji`), atau `botol360p24fps.mp4`
   - kamera USB: `0` (default) atau `1` untuk webcam USB kedua
   - stream: URL `rtsp://...`
3. Periksa model (`models\yolo26n_seg_v1_fp16_openvino_model`), device, backend kamera, garis hitung, arah, verdict delay, `label_ratio` (`0.5`), `label_tail` (`0`), dan MQTT.
4. Aktifkan toggle **Simpan Video Anotasi** (`--save`) / **Simpan Video Mentah** (`--save-raw`) bila ingin rekaman.
5. Klik **💾 Simpan Konfigurasi** agar tersimpan ke `vision_config.json`.
6. Klik **▶ START INSPECTION**; pantau **Mini Console** dan status **RUNNING**/PID. Aktifkan **Live Preview** untuk MJPEG (butuh `stream_port` > 0).
7. Untuk menghentikan: bila **Tampilkan Jendela Deteksi** aktif, tekan **`q`/`Esc`** di jendela OpenCV. Tombol **■ STOP INSPECTION** memakai `taskkill /T /F` di Windows sehingga aman untuk uji tanpa rekaman, tetapi berisiko merusak `.mp4` yang sedang direkam.

Penting:
- Data KPI/log/galeri NOTGOOD di dashboard berasal dari MQTT yang diterima bridge. Pastikan broker dan bridge aktif serta `mqtt_broker` Edge benar.
- **Live Preview** di dashboard diproksikan bridge dari Edge yang dijalankan lewat HMI. Jika Edge dijalankan manual dari `.ps1`, preview melalui dashboard tidak tersedia.
- Perubahan konfigurasi HMI hanya berlaku untuk proses berikutnya (baca ulang saat START); simpan dulu sebelum START agar nilai tidak hilang.
- Untuk rekaman trial utama 3–5 menit, jalur **CLI `run_live_camera.ps1`** lebih aman karena henti rapi dengan `q`/`Esc` dan mendukung `-MaxFrames`; web HMI cocok untuk monitoring, demo, dan start/stop cepat.

---

## 4. Langkah Eksekusi di Line

### Langkah 1 — Kalibrasi Garis & Arah (1–2 Menit)

```powershell
cd D:\Kerja\openvino-bottle-qc
.\run_live_camera.ps1 -NoMqtt -PickLine
```

- Letakkan garis merah di bagian tengah jalur yang **paling bersih** (jauh dari tiang/besi penghalang, bayangan pekat, dan jangkauan tangan operator).
- Pastikan saat botol melintas: kotak **biru** sebelum garis → berubah **hijau** sesudah garis dan `TOTAL` bertambah.
- Catat koordinat garis bila Anda mengubah posisi default `0.6,0,0.6,1`. Jika memakai web HMI, masukkan koordinat tersebut ke field **Koordinat Garis Hitung**, lalu **Simpan Konfigurasi**.
- Tekan **`q`** pada jendela video untuk menutup.

### Langkah 2 — Trial Utama (3–5 Menit, Rekam `annotated` + `raw`)

**Opsi CLI (disarankan untuk rekaman):**

```powershell
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -OutDir "outputs\trial_line_1"
```

*(Tambahkan `-Line "x1,y1,x2,y2"` jika pada Langkah 1 Anda memakai posisi garis berbeda. Jika ingin dashboard ikut menerima data, jalankan tanpa `-NoMqtt`.)*

**Opsi Web HMI:** buka `http://localhost:5173` → **HMI Control & Setup** → sumber `0` → aktifkan kedua toggle simpan → **Simpan Konfigurasi** → **START INSPECTION**.

> **PENTING saat menghentikan rekaman:** klik jendela video lalu tekan **`q`**. Jangan menutup dengan tombol **`X`**, `Ctrl+C`, atau **STOP INSPECTION** paksa agar file video `annotated` dan `raw` tersimpan utuh dan tidak corrupt.

### Langkah 3 — Opsional: Mode Ringan Tanpa Jendela (`-NoShow`)

Jika FPS turun saat `-Save -SaveRaw` berjalan, jalankan mode tanpa jendela dengan batas `-MaxFrames` agar berhenti rapi otomatis:

| Target Durasi (estimasi ~15 FPS) | Nilai `-MaxFrames` |
| :---: | :---: |
| ~3 menit | `2700` |
| ~4 menit | `3600` |
| ~5 menit | `4500` |

```powershell
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -NoShow -MaxFrames 3600 -OutDir "outputs\trial_line_noshow"
```

---

## 5. Lembar Catatan Manual per Sesi

Isi singkat sebelum meninggalkan line:

```text
Tanggal / Jam      :
Mode Eksekusi      : [ ] CLI offline  [ ] CLI + web monitoring  [ ] Web HMI
Folder Sesi        : outputs\trial_line_1\run_...
Dashboard / Web    : http://localhost:5173 (MQTT Connected / Live / Polling)
Posisi Garis       : 0.6,0,0.6,1 (atau ubahan: ..........)
Arah               : out (atau in)
Ratio / Tail Aktif : label_ratio=0.5 | label_tail=0
FPS / Latensi rata2: ...... FPS / ...... ms

Hitungan MANUAL    -> Total: ___ | GOOD: ___ | NOTGOOD: ___
Hitungan PROGRAM   -> Total: ___ | GOOD: ___ | NOTGOOD: ___
Hitungan DASHBOARD -> Total: ___ | GOOD: ___ | NOTGOOD: ___ (jika web aktif)

Catatan kejadian aneh (tulis perkiraan detik/menit):
- Botol hilang / dobel :
- Botol berlabel jadi NG (cek rasio % di log):
- Defect / stiker kecil lolos jadi GOOD:
- Tangan / benda asing terhitung:
- Kondisi lampu / silau :
- Selisih dashboard vs summary.txt (jika ada):
```

---

## 6. Panduan Darurat (Troubleshooting)

| Gejala | Tindakan Langsung |
| :--- | :--- |
| **Video tidak ditemukan / `Tidak bisa membuka sumber`** | Pastikan file ada di `video_uji\` lalu jalankan `-Source "video_uji\nama.mp4"` atau nama file saja (mis. `Rohman.mp4`). Untuk `raw.mp4`, berikan path eksplisit `outputs\...\raw.mp4`. |
| **Yang terbuka kamera laptop** | Cek log `backend=`. Pastikan memakai `-CamBackend msmf`. Jika masih kamera laptop (indeks USB bergeser setelah colok ulang), jalankan dengan `-Source 1`. |
| **FPS anjlok (< 12 FPS)** | Pastikan charger terpasang & mode daya *Best Performance*. Gunakan `-NoShow -MaxFrames 3600` untuk menghilangkan beban render jendela, atau tambahkan `-NoCamTuning`. Di web, matikan **Live Preview** saat tidak ditonton. |
| **Botol lewat garis tapi `TOTAL` tetap 0** | Arah gerak botol berlawanan dengan `direction=out`. Jalankan ulang dengan `-Direction in` (atau `-Direction any` sementara untuk memastikan deteksi), atau ubah **Arah Hitung** di HMI. |
| **Tangan / benda sekitar terhitung `NOTGOOD`** | Geser posisi garis dengan `-PickLine` menjauh dari jalur tangan operator dan miringkan sedikit sudut kamera agar fokus ke botol di konveyor. |
| **Botol berlabel terbaca `NOTGOOD`** | Cek rasio frame di log `[verdict]`. Jika akibat silau/blur/cutoff di tepi, perbaiki sudut/cahaya dulu; bila tetap mepet di ~40–49%, evaluasi penurunan bertahap `label_ratio` (misal `0.5` → `0.4`) saat replay. |
| **Satu botol terhitung dobel / melompat** | Rekam sesi singkat 30–60 detik tambahan dengan `-Diag` (log `born`/`count`/`stale-drop`) dan geser garis menjauh dari tiang hitam/bayangan. |
| **Botol miring ke kiri tidak terhitung** | Replay `raw.mp4` dengan `-Diag`, lalu bandingkan baseline vs `-Preset tilt` (`--conf-low 0.10`, tanpa mengubah `vision_config.json`). Lihat ringkasan funnel: bila posisi botol miring tidak muncul di daftar `raw botol` pada frame terkait, penyebab di deteksi/`conf_min`; bila muncul tetapi `low_unmatched`/`born`/`stale` atau `mulai_sisi-`/`ditolak_arah`/`dilepas` naik, botol lolos deteksi tetapi kalah di tracker/garis. |
| **Gagal membuka kamera** | Tutup aplikasi lain (Camera, browser, Zoom). Cabut-pasang kabel USB ke port yang sama, lalu jalankan ulang dengan `-CamBackend msmf -Source 0`. |
| **Dashboard kosong / `Koneksi ke bridge API terputus`** | Pastikan `npm start` di `bridge\` berjalan di port `3001`, `npm run dev` di `dashboard\` berjalan, dan `Invoke-RestMethod http://localhost:3001/` merespons. Jika dashboard di host lain, set `dashboard\.env.local` → `VITE_API_URL=http://<IP-server>:3001`. |
| **Dashboard tidak menerima data / `MQTT Disconnected`** | Pastikan broker MQTT hidup di port `1883`, bridge memakai `MQTT_URL` yang benar di `bridge\.env`, dan Edge dijalankan **tanpa `-NoMqtt`** serta `mqtt_broker` di `vision_config.json` menunjuk broker yang sama. Cek dengan `mosquitto_sub -h localhost -p 1883 -t "vision/#" -v`. |
| **Data masuk tetapi KPI/log tidak bertambah** | Cek `mqtt_topic` Edge (`vision/botol/count`) cocok dengan wildcard bridge (`vision/+/count`), lalu refresh/muat ulang dashboard. Ingat: Edge hanya mengirim payload setelah botol melewati garis dan divonis. |
| **Live Preview dashboard kosong / `STREAM OFFLINE`** | Pastikan **Live Preview: ON**, Edge berstatus **RUNNING** di HMI (bukan dijalankan manual dari `.ps1`), dan `stream_port` bukan `0` (`-NoMqtt` memaksa `stream_port 0`). Cek langsung `http://localhost:8081/video_feed`. |
| **START INSPECTION gagal / langsung STOPPED** | Pastikan bridge, dashboard, dan Python Edge berada di mesin yang sama, Python `.venv`/`venv` tersedia, model ada di `models\...`, dan sumber video ada di `video_uji` atau path valid. Lihat **Mini Console** untuk pesan error. |
| **`vision_config.json` di web tidak berubah** | Klik **💾 Simpan Konfigurasi** sebelum START; perubahan hanya dipakai proses berikutnya. Jangan edit file bersamaan dengan bridge berjalan. |
| **Rekaman `.mp4` corrupt setelah STOP HMI** | Hentikan melalui jendela OpenCV dengan `q`/`Esc` (aktifkan **Tampilkan Jendela Deteksi**), atau gunakan `run_live_camera.ps1` untuk sesi rekaman. |

---

## 7. Setelah Pulang dari Line

1. Ambil folder sesi `outputs\trial_line_1\run_...\`, pastikan berisi:
  - `summary.txt`
  - `events.csv`
  - `notgood_snapshots\` (verifikasi setiap foto untuk memisahkan true reject vs false reject)
  - video `annotated` dan `raw`
2. Untuk menguji ulang parameter (`--label-ratio` / `--label-tail`) tanpa kembali ke line, putar ulang video `raw`:
   ```powershell
   .\run_video_test.ps1 -Source "outputs\trial_line_1\run_...\raw.mp4" -NoMqtt -Save -NoShow
   ```
   `run_video_test.ps1` mengambil `label_ratio`/`label_tail` dari `vision_config.json`; untuk mencoba nilai lain tanpa mengubah config, jalankan Python langsung:
   ```powershell
   .\.venv\Scripts\python.exe count_openvino_v2_quality.py `
     --model models\yolo26n_seg_v1_fp16_openvino_model `
     --source "outputs\trial_line_1\run_...\raw.mp4" `
     --bottle-class botol --label-class label --one-way `
     --label-ratio 0.4 --label-tail 0 `
     --mqtt-broker= --stream-port 0 --no-ng-payload `
     --no-notgood-snapshot --out-dir "outputs\replay_ratio_0.4"
   ```
   Untuk membandingkan baseline vs kandidat quick-fix botol miring **tanpa mengubah `vision_config.json`**:
   ```powershell
   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_...\raw.mp4" -NoMqtt -NoShow -Diag -OutDir "outputs\replay_baseline"
   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_...\raw.mp4" -NoMqtt -NoShow -Diag -Preset tilt -OutDir "outputs\replay_tilt"
   ```
   `-Preset tilt` hanya menambahkan `--conf-low 0.10` saat replay. `-Diag` mencetak log `[funnel]` per frame dan ringkasan funnel `Deteksi (>=conf_min) -> Filter/merge -> Tracker -> LineCounter` di `summary.txt`, sehingga jelas apakah botol gagal di deteksi/conf/ROI atau lolos deteksi tetapi ditolak gate/tracker/penghitungan. Daftar `raw botol` sudah melewati `conf_min`; untuk melihat kandidat skor lebih rendah, replay dengan `--conf-low` lebih kecil (mis. `-Preset tilt`).
3. Jika trial memakai web, cocokkan hasil `summary.txt` dengan dashboard:
   - KPI dan log dashboard bersumber dari payload MQTT yang disimpan bridge (`bridge\data_log.json` untuk mode JSON atau PostgreSQL bila `USE_DATABASE=true`).
   - Gunakan tombol ekspor CSV dashboard atau `GET /api/export` bila perlu arsip.
   - Isi **Shift / Batch** lalu klik **Mulai Sesi** untuk memulai sesi baru; buffer sesi lama diarsipkan bridge di `bridge\session_archives\`.
   - Reset data dari dashboard tidak mereset penghitung internal Edge; mulai ulang proses Edge bila ingin hitungan Edge kembali dari nol.
4. Catat selisih antara hitungan manual, `summary.txt`, dan dashboard untuk menentukan apakah perlu penyesuaian `label_ratio` / `label_tail`, `--roi` / filter ukuran kotak (`--min-box-h`, `--max-box-w`, `--max-box-h`), atau penambahan *hard negative / partial occlusion* pada Dataset v2.
