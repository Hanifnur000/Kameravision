# Panduan Trial Line — Kameravision (Bottle Counting & QC)

Panduan ini ditujukan untuk **trial offline sistem penghitung & deteksi label** di lini konveyor (tanpa MQTT/bridge/database), memakai baseline konfigurasi yang sudah tervalidasi di branch `perf/optimasi`.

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

---

## 2. Persiapan Sebelum Berangkat (Di Meja)

### A. Cek Konfigurasi & Smoke Test 100 Frame
Pastikan `vision_config.json` sudah memuat `label_ratio` (baseline `0.5`) dan `label_tail` (baseline `0`), lalu jalankan smoke test:

```powershell
cd D:\Kerja\Kameravision
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -MaxFrames 100 -OutDir "outputs\smoke_test"
```

Pastikan:
- [ ] Konsol mencetak `[info] sumber 0 | kamera backend=MSMF | 640x480` (dan memuat `vision_config.json`)
- [ ] Konsol mencetak `[info] MQTT nonaktif (broker kosong)`
- [ ] Tampilan video adalah **USB Web Camera** (bukan kamera laptop)
- [ ] Di folder `outputs\smoke_test\run_...\`, terdapat 2 file video (`annotated` dan `raw`), ukuran > 0 KB, dan bisa diputar di VLC
- [ ] Sisa ruang disk `D:\` minimal **2–3 GB** kosong

### B. Barang yang Wajib Dibawa
- [ ] Charger laptop (**wajib dicolok** selama trial, set Power Mode Windows ke **Best Performance**)
- [ ] Lakban / selotip / klem kecil untuk mengunci webcam agar tidak bergetar
- [ ] Kertas/selotip kecil untuk menutup label pada 2–5 botol (simulasi `NOTGOOD` bila tidak ada botol polos)
- [ ] HP/buku catatan untuk mencatat hitungan manual botol fisik per sesi

---

## 3. Langkah Eksekusi di Line

### Langkah 1 — Kalibrasi Garis & Arah (1–2 Menit)
```powershell
cd D:\Kerja\Kameravision
.\run_live_camera.ps1 -NoMqtt -PickLine
```
- Letakkan garis merah di bagian tengah jalur yang **paling bersih** (jauh dari tiang/besi penghalang, bayangan pekat, dan jangkauan tangan operator).
- Pastikan saat botol melintas: kotak **biru** sebelum garis → berubah **hijau** sesudah garis dan `TOTAL` bertambah.
- Catat koordinat garis bila Anda mengubah posisi default `0.6,0,0.6,1`.
- Tekan **`q`** pada jendela video untuk menutup.

### Langkah 2 — Trial Utama (3–5 Menit, Rekam `annotated` + `raw`)
```powershell
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -OutDir "outputs\trial_line_1"
```
*(Tambahkan `-Line "x1,y1,x2,y2"` jika pada Langkah 1 Anda memakai posisi garis berbeda.)*

> **PENTING saat menghentikan rekaman:** klik jendela video lalu tekan **`q`**. Jangan menutup dengan tombol **`X`** atau `Ctrl+C` agar file video `annotated` dan `raw` tersimpan utuh dan tidak corrupt.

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

## 4. Lembar Catatan Manual per Sesi

Isi singkat sebelum meninggalkan line:

```text
Tanggal / Jam      :
Folder Sesi        : outputs\trial_line_1\run_...
Posisi Garis       : 0.6,0,0.6,1 (atau ubahan: ..........)
Arah               : out (atau in)
Ratio / Tail Aktif : label_ratio=0.5 | label_tail=0
FPS / Latensi rata2: ...... FPS / ...... ms

Hitungan MANUAL    -> Total: ___ | GOOD: ___ | NOTGOOD: ___
Hitungan PROGRAM   -> Total: ___ | GOOD: ___ | NOTGOOD: ___

Catatan kejadian aneh (tulis perkiraan detik/menit):
- Botol hilang / dobel :
- Botol berlabel jadi NG (cek rasio % di log):
- Defect / stiker kecil lolos jadi GOOD:
- Tangan / benda asing terhitung:
- Kondisi lampu / silau :
```

---

## 5. Panduan Darurat (Troubleshooting Offline di Line)

| Gejala | Tindakan Langsung |
| :--- | :--- |
| **Yang terbuka kamera laptop** | Cek log `backend=`. Pastikan memakai `-CamBackend msmf`. Jika masih kamera laptop (indeks USB bergeser setelah colok ulang), jalankan dengan `-Source 1`. |
| **FPS anjlok (< 12 FPS)** | Pastikan charger terpasang & mode daya *Best Performance*. Gunakan `-NoShow -MaxFrames 3600` untuk menghilangkan beban render jendela, atau tambahkan `-NoCamTuning`. |
| **Botol lewat garis tapi `TOTAL` tetap 0** | Arah gerak botol berlawanan dengan `direction=out`. Jalankan ulang dengan `-Direction in` (atau `-Direction any` sementara untuk memastikan deteksi). |
| **Tangan / benda sekitar terhitung `NOTGOOD`** | Geser posisi garis dengan `-PickLine` menjauh dari jalur tangan operator dan miringkan sedikit sudut kamera agar fokus ke botol di konveyor. |
| **Botol berlabel terbaca `NOTGOOD`** | Cek rasio frame di log `[verdict]`. Jika akibat silau/blur/cutoff di tepi, perbaiki sudut/cahaya dulu; bila tetap mepet di ~40–49%, evaluasi penurunan bertahap `label_ratio` (misal `0.5` → `0.4`) saat replay. |
| **Satu botol terhitung dobel / melompat** | Rekam sesi singkat 30–60 detik tambahan dengan `-Diag` (log `born`/`count`/`stale-drop`) dan geser garis menjauh dari tiang hitam/bayangan. |
| **Botol miring ke kiri tidak terhitung** | Replay `raw.mp4` dengan `-Diag`, lalu bandingkan baseline vs `-Preset tilt` (`--conf-low 0.10`, tanpa mengubah `vision_config.json`). Lihat ringkasan funnel: bila posisi botol miring tidak muncul di daftar `raw botol` pada frame terkait, penyebab di deteksi/`conf_min`; bila muncul tetapi `low_unmatched`/`born`/`stale` atau `mulai_sisi-`/`ditolak_arah`/`dilepas` naik, botol lolos deteksi tetapi kalah di tracker/garis. |
| **Gagal membuka kamera** | Tutup aplikasi lain (Camera, browser, Zoom). Cabut-pasang kabel USB ke port yang sama, lalu jalankan ulang dengan `-CamBackend msmf -Source 0`. |

---

## 6. Setelah Pulang dari Line

1. Ambil folder sesi `outputs\trial_line_1\run_...\`, pastikan berisi:
  - `summary.txt`
  - `events.csv`
  - `notgood_snapshots\` (verifikasi setiap foto untuk memisahkan true reject vs false reject)
  - video `annotated` dan `raw`
2. Untuk menguji ulang parameter (`--label-ratio` / `--label-tail`) tanpa kembali ke line, putar ulang video `raw`:
   ```powershell
   .\run_video_test.ps1 -Source "outputs\trial_line_1\run_...\raw.mp4" -NoMqtt -Save -NoShow
   ```
   Untuk membandingkan baseline vs kandidat quick-fix botol miring **tanpa mengubah `vision_config.json`**:
   ```powershell
   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_...\raw.mp4" -NoMqtt -NoShow -Diag -OutDir "outputs\replay_baseline"
   .\run_video_test.ps1 -Source "outputs\trial_line_1_2\run_...\raw.mp4" -NoMqtt -NoShow -Diag -Preset tilt -OutDir "outputs\replay_tilt"
   ```
   `-Preset tilt` hanya menambahkan `--conf-low 0.10` saat replay. `-Diag` mencetak log `[funnel]` per frame dan ringkasan funnel `Deteksi (>=conf_min) -> Filter/merge -> Tracker -> LineCounter` di `summary.txt`, sehingga jelas apakah botol gagal di deteksi/conf/ROI atau lolos deteksi tetapi ditolak gate/tracker/penghitungan. Daftar `raw botol` sudah melewati `conf_min`; untuk melihat kandidat skor lebih rendah, replay dengan `--conf-low` lebih kecil (mis. `-Preset tilt`).
3. Catat selisih antara hitungan manual dan `summary.txt` untuk menentukan apakah perlu penyesuaian `label_ratio` / `label_tail`, `--roi` / filter ukuran kotak (`--min-box-h`, `--max-box-w`, `--max-box-h`), atau penambahan *hard negative / partial occlusion* pada Dataset v2.