# openvino-bottle-qc — Real-Time Bottle Counting & Quality Inspection

<!-- markdownlint-configure-file
{
  "MD013": {
    "line_length": 80,
    "code_blocks": false,
    "tables": false
  }
}
-->

Sistem penghitungan botol dan inspeksi kualitas **GOOD / NOTGOOD** secara
real-time untuk lini konveyor. Citra diproses di laptop edge menggunakan
**OpenVINO**, hasil hitungan dikirim melalui **MQTT (Mosquitto)**, dijembatani
oleh **Node.js Bridge**, lalu ditampilkan pada **React Dashboard**.

---

## A. Ringkasan Proyek

openvino-bottle-qc terdiri dari tiga lapisan utama:

| Lapisan | Teknologi | Peran |
| --- | --- | --- |
| **Edge Vision** | Python, OpenVINO, OpenCV, paho-mqtt | Membaca kamera/video, menjalankan deteksi dan tracking botol, menghitung lintasan melewati garis, memvonis kualitas, menyimpan bukti NOTGOOD, dan mempublikasikan payload MQTT. |
| **Backend Bridge** | Node.js, `mqtt`, `pg`, HTTP bawaan Node | Berlangganan topik MQTT, menormalisasi payload, menyimpan ke buffer JSON atau PostgreSQL, menyediakan REST API, SSE, ekspor CSV, dan reset data. |
| **Frontend Dashboard** | React 18, Vite 5, Recharts, Axios | Menampilkan KPI produksi, rasio kualitas, tren per menit, log deteksi, filter perangkat/rentang waktu, ekspor CSV, dan dialog reset. |

Alur singkat:

1. Kamera USB, file video, atau stream RTSP/HTTP menjadi sumber frame.
2. Model OpenVINO mendeteksi kelas `botol` dan `label`.
3. Tracker dua tahap melacak botol; `LineCounter` menghitung botol yang melewati
   garis.
4. Mode kualitas label menentukan `GOOD` bila label terlihat cukup banyak frame;
   jika tidak, `NOTGOOD`.
5. Setiap botol yang sudah divonis dipublikasikan ke topik `vision/botol/count`.
6. Bridge menyimpan payload dan mendorong pembaruan ke dashboard melalui SSE;
   dashboard juga melakukan polling setiap 5 detik sebagai fallback.
7. Dashboard menampilkan data dan dapat mengekspor CSV atau mereset data melalui
   API bridge.

> **Catatan penting:** Dashboard **tidak** terhubung langsung ke MQTT. Walaupun
> paket `mqtt` tercantum di `dashboard/package.json`, kode `App.jsx` hanya
> memakai REST dan SSE dari bridge.

---

## B. Arsitektur dan Alur Data

### B.1 Diagram end-to-end

```mermaid
flowchart LR
    subgraph EDGE["Laptop Edge Vision"]
        CAM["Kamera USB / video / stream<br/>--source"]
        VIS["count_openvino_v2_quality.py<br/>OpenVINO + Tracker + LineCounter"]
        SNAP["outputs/run_YYYYmmdd_HHMMSS/<br/>events.csv, summary.txt, state.json<br/>annotated.mp4, raw.mp4 (--save-raw)<br/>notgood_snapshots/"]
        CAM --> VIS
        VIS -->|"simpan sesi & bukti NOTGOOD"| SNAP
    end

    subgraph SERVER["Laptop Server / Monitoring"]
        MQ[("Mosquitto MQTT<br/>TCP 1883")]
        BR["bridge/bridge.js<br/>HTTP API :3001"]
        JSONF["bridge/data_log.json<br/>buffer maks. 5000 entri"]
        PG[("PostgreSQL<br/>production_logs")]
        DASH["React Dashboard<br/>Vite :5173"]

        MQ -->|"subscribe vision/+/count"| BR
        BR -->|"USE_DATABASE=false"| JSONF
        BR -->|"USE_DATABASE=true"| PG
        BR -->|"SSE /api/stream"| DASH
        DASH -->|"REST /api/summary, /api/logs, /api/export"| BR
        DASH -->|"POST /api/reset"| BR
    end

    VIS -->|"publish QoS 1<br/>vision/botol/count"| MQ
```

### B.2 Urutan satu event botol

```mermaid
sequenceDiagram
    participant K as Kamera/Video
    participant V as Edge Vision
    participant M as Mosquitto
    participant B as Bridge
    participant D as Dashboard

    K->>V: frame konveyor
    V->>V: deteksi OpenVINO + tracking
    V->>V: botol melewati garis
    V->>V: tunggu verdict_delay frame
    V->>V: vonis GOOD / NOTGOOD
    V->>V: simpan snapshot bila NOTGOOD
    V->>M: publish vision/botol/count (QoS 1)
    M->>B: pesan topik vision/+/count
    B->>B: normalisasi payload
    B->>B: simpan JSON / PostgreSQL
    B-->>D: SSE event "update"
    D->>B: GET /api/summary (debounce 250 ms)
    B-->>D: ringkasan terbaru
```

### B.3 Penjelasan aliran data

| Tahap | Implementasi aktual |
| --- | --- |
| **Akuisisi** | `--source 0` membuka kamera USB. Backend diatur `--cam-backend`/`cam_backend`: `auto` (default) mencoba `MSMF` → `ANY` → `DSHOW` di Windows, dan `ANY` di non-Windows; nilai lain `msmf`, `dshow`, atau `any`. Di Windows, sebelum `cv2` diimpor, skrip men-set `OPENCV_VIDEOIO_MSMF_ENABLE_HW_TRANSFORMS=0` agar MSMF tidak lambat/hang saat membuka webcam. Path file dibuka dengan `cv2.VideoCapture(path)`. URL `http://`, `https://`, `rtsp://`, `rtmp://`, `udp://` dibuka dengan `CAP_FFMPEG`. Untuk sumber live, `LiveReader` membaca di thread terpisah dan selalu menyimpan frame terbaru. |
| **Inferensi** | `AsyncDetector` memakai `ov.AsyncInferQueue` dengan jumlah job default 2. Model contoh di repo adalah `best2_openvino_model` (input `1x3x640x640`), sedangkan default `-Model` kedua skrip `.ps1` adalah `models\yolo26n_seg_v1_fp16_openvino_model`. Jika model punya lebih dari satu output (model segmentasi), cabang mask dipangkas dan hanya output deteksi yang dipakai. |
| **Tracking** | `Tracker` bergaya ByteTrack dua tahap: deteksi confidence tinggi (`--conf`, default `0.35`) untuk asosiasi utama, lalu deteksi confidence rendah (`--conf-low`, default `0.15`) untuk menyelamatkan track yang terhalang. |
| **Counting** | `LineCounter` menghitung perpindahan sisi garis dengan hysteresis (`--hyst`, default 10 px), minimal hits (`--min-hits`, default 3), filter arah (`--direction`), dan opsi `--one-way`. |
| **Kualitas** | Mode label (`--bottle-class` + `--label-class`) memeriksa keberadaan label di dalam kotak botol. Mode kelas (`--ng-classes` / `--ng-names`) memakai suara confidence kelas. Tanpa opsi kualitas, vonis tidak dihitung dan payload memakai `verdict: "UNKNOWN"`. |
| **Publishing** | Setiap botol yang selesai divonis menghasilkan satu payload MQTT. Publish memakai QoS 1 dan `retain` default `false` (tidak di-set). |
| **Broker** | Mosquitto meneruskan pesan. Edge memakai topik `vision/botol/count`; bridge berlangganan wildcard `vision/+/count`. |
| **Persistence** | Bridge menyimpan ke `bridge/data_log.json` (mode default) atau PostgreSQL `production_logs` bila `USE_DATABASE=true`. Keduanya memakai buffer in-memory maksimum `MAX_BUFFER_ENTRIES` (default 5000). |
| **Konsumsi** | Dashboard memuat `GET /api/summary` setiap 5 detik dan segera memuat ulang setelah event SSE `update`, `reset`, atau `status` (debounce 250 ms). |

---

## C. Fitur per Modul

### C.1 Edge Vision — `count_openvino_v2_quality.py`

#### Deteksi dan inferensi

- Deteksi objek dengan OpenVINO pada perangkat `AUTO`, `GPU`, `CPU`, atau `NPU`.
- Fallback otomatis ke CPU bila kompilasi model ke perangkat yang diminta gagal.
- Asosiasi track–deteksi memakai Hungarian
  (`scipy.optimize.linear_sum_assignment`) bila SciPy tersedia, dengan fallback
  greedy bila tidak.
- Preprocessing di dalam model (uint8 NHWC → float NCHW, BGR → RGB, skala 1/255)
  bila didukung; jika gagal, memakai preprocessing CPU.
- Cache kompilasi OpenVINO melalui `--cache-dir` (default `ov_cache`).
- Pembacaan metadata nama kelas dari `metadata.yaml` di folder model.
- Filter kelas (`--classes`), filter ROI, filter ukuran box, dan penggabungan
  box botol yang terpotong (`--merge-x`).
- NMS per kelas untuk model non-end-to-end, sehingga kotak `botol` dan `label`
  tidak saling menekan.

#### Counting

- Penghitungan berbasis sisi garis dengan hysteresis, sehingga tahan terhadap
  jitter di sekitar garis.
- Track yang lahir di sisi seberang garis tidak langsung dihitung.
- Arah hitung `any`, `in`, atau `out`.
- Mode `--one-way` melepas ID yang kembali ke sisi awal setelah dihitung;
  berguna saat ID tracker “dicuri” botol berikutnya.
- Statistik total, masuk, keluar, laju botol/menit, FPS, dan latensi.
- Ringkasan per menit di `summary.txt`.

#### Kualitas

- **Mode label (dipakai oleh kedua skrip PowerShell):** botol dinilai `GOOD`
  bila label terlihat pada minimal `--label-min-frames` frame (default 2) di
  dalam jendela `--label-window` frame terakhir (default 30). Bila tidak,
  `NOTGOOD`.
- **Mode kelas:** botol dinilai dari akumulasi confidence kelas NOTGOOD
  (`--ng-classes` / `--ng-names`) dengan bobot `--ng-weight`.
- `--verdict-delay` menunda vonis beberapa frame setelah botol melewati garis
  agar bukti label lebih lengkap.
- Snapshot bukti NOTGOOD otomatis disimpan ke `<folder sesi>/notgood_snapshots/`
  selama mode kualitas aktif dan `--no-notgood-snapshot` tidak diberikan.
- Snapshot berisi frame asli, bounding box merah, ID botol, confidence, dan
  waktu.

#### Operasional

- Folder sesi otomatis: `outputs/run_YYYYmmdd_HHMMSS/`.
- Artefak sesi: `events.csv`, `summary.txt`, `state.json`, `annotated.mp4` (jika
  `--save`), `raw.mp4` (jika `--save-raw`), `snap_XXX.jpg` (hotkey `s`), dan
  `notgood_snapshots/`.
- HUD menampilkan total, in/out, FPS, latensi, GOOD, dan NOTGOOD.
- Hotkey saat `--show`: `q` atau `Esc` berhenti, `s` menyimpan snapshot frame.
- Pemilih garis interaktif dengan `--pick-line`.
- MQTT non-blocking dengan auto-reconnect, antrean payload maksimum 200, dan
  opsi mencetak payload ke konsol.
- Live preview HTTP MJPEG opsional melalui `--stream-port` (default dari
  `vision_config.json`, `8081`; `0` = nonaktif) di `/video_feed`.
- Diagnostik track/line dengan `--diag`: mencetak log `[funnel]` per frame
  (raw deteksi botol/label → filter ROI/ukuran → merge → tracker → LineCounter)
  dan menuliskan ringkasan diagnostik funnel ke `summary.txt` saat sesi berakhir.
- `ArgumentParser` untuk pembacaan awal `--config` maupun parser utama memakai
  `allow_abbrev=False`. Sebelumnya `--conf` (flag lengkap) terbentur sebagai
  awalan `--config` pada parser awal, sehingga nilainya sempat dibaca sebagai
  path config; dengan opsi ini singkatan tidak diterima dan `--conf` tetap
  diparse sebagai flag `--conf`.
- Konfigurasi operasional default dibaca dari `vision_config.json`; argumen CLI
  menimpa nilai konfigurasi.

#### Artefak sesi

| File | Isi |
| --- | --- |
| `events.csv` | Satu baris per botol yang dihitung. Header: `timestamp_iso,waktu_video_detik,frame,id,arah,total,cx,cy,conf,fps,kelas`. |
| `summary.txt` | Ringkasan durasi, sumber, model, device, garis, FPS, latensi, total, kualitas, bukti NG, hitungan per menit, serta ringkasan diagnostik funnel (raw deteksi → filter ROI/size → merge → tracker → LineCounter) bila `--diag` aktif. |
| `state.json` | Snapshot status: `total`, `in_count`, `out_count`, `good`, `notgood`, `rate_per_min`, `frames`, `updated`, `mqtt_connected`, `final`. Ditulis setiap 5 detik dan saat sesi berakhir. |
| `annotated.mp4` | Video beranotasi, hanya bila `--save`. |
| `raw.mp4` | Video frame asli sebelum anotasi/HUD, hanya bila `--save-raw`. |
| `snap_XXX.jpg` | Snapshot manual dari hotkey `s`, hanya bila `--show` dan tombol ditekan. |
| `notgood_snapshots/` | Bukti JPEG botol NOTGOOD, bila mode kualitas aktif dan snapshot tidak dinonaktifkan. |

### C.2 Backend Bridge — `bridge/bridge.js`

- Berlangganan MQTT dengan topik default `vision/+/count`.
- Auto-reconnect MQTT (`reconnectPeriod: 5000`, `connectTimeout: 10000`) dan
  subscribe ulang setiap kali koneksi terbentuk.
- Normalisasi payload: nama field alternatif, timestamp epoch/ISO, dan variasi
  verdict (`OK`, `PASS`, `NG`, `DEFECT`, dan lain-lain) menjadi `GOOD` /
  `NOTGOOD`.
- Penurunan `total_count` dari `good_count + notgood_count` bila total tidak
  dikirim.
- Mode penyimpanan ganda:
  - **JSON (default):** buffer in-memory + `bridge/data_log.json`, flush setiap
    `FLUSH_INTERVAL_MS` (default 2000 ms) hanya saat ada perubahan.
  - **PostgreSQL:** insert per payload ke tabel `production_logs`, migrasi skema
    idempoten saat start, dan memuat maksimum `MAX_BUFFER_ENTRIES` entri terbaru
    ke buffer.
- Penulisan file JSON atomik: tulis ke `data_log.json.tmp`, lalu `rename` ke
  `data_log.json`.
- Proteksi file korup: bila `data_log.json` bukan JSON valid, file dipindahkan
  menjadi `data_log.json.corrupt-<epoch>` dan bridge mulai dengan buffer kosong.
- Backup otomatis **sebelum reset penuh** dalam mode JSON:
  `data_log.backup-<timestamp>.json`. Reset per perangkat tidak membuat backup.
- Manajemen sesi/shift: `DEFAULT_SESSION_ID` (default `SHIFT_1`) menentukan sesi
  aktif saat bridge start. `POST /api/session/start` dengan body
  `{ "session_id": "SHIFT_PAGI" }` akan mengarsipkan buffer sesi lama ke
  `bridge/session_archives/archive_<sesi>_<timestamp>.json` (bila buffer tidak
  kosong), mengosongkan buffer, lalu menyiarkan SSE `session_change`. Pada mode
  JSON, `bridge/data_log.json` langsung ditulis ulang dengan buffer kosong;
  pada mode PostgreSQL, riwayat shift tidak dihapus dari database.
- Selama sesi aktif, `session_id` pada setiap entri MQTT selalu diisi dari sesi
  bridge, bukan dari payload publisher.
- REST API untuk logs, summary/stats, export CSV, reset, dan manajemen sesi.
- **Web HMI Control (baru):** bridge dapat menjalankan dan menghentikan Edge AI
  (`count_openvino_v2_quality.py`) serta membaca/menulis `vision_config.json`
  melalui HTTP API — tanpa membuka terminal:
  - `GET /api/system/config` — konfigurasi aktif, status `RUNNING`/`STOPPED`,
    `pid`, dan 50 baris log terakhir.
  - `POST /api/system/config` — validasi tipe data lalu simpan rapi ke
    `vision_config.json` (`JSON.stringify(cfg, null, 2)`).
  - `POST /api/system/start` — jalankan Edge AI dengan `child_process.spawn`
    (path Python venv dipilih otomatis untuk Windows/Linux, fallback ke
    `python`/`python3`). Mengembalikan `409` bila proses sudah aktif.
  - `POST /api/system/stop` — hentikan proses beserta child-nya (`SIGTERM` di
    Linux, `taskkill /T /F` di Windows).
  - `stdout`/`stderr` Python ditangkap ke ring buffer 50 baris dan di-stream ke
    dashboard lewat SSE `system_log`; perubahan status dikirim sebagai SSE
    `system_status`.
- SSE untuk update real-time, status MQTT, reset, `session_change`, `system_status`,
  `system_log`, `system_config`, dan heartbeat.
- Perhitungan turunan: laju per menit, yield rate, defect rate, tren per menit,
  dan agregasi multi-perangkat.
- Graceful shutdown pada `SIGINT`/`SIGTERM`: menyimpan buffer JSON yang belum
  ditulis, menutup MQTT, HTTP server, dan pool PostgreSQL.

### C.3 Frontend Dashboard — `dashboard/`

- KPI: total produksi, in/out, GOOD, NOTGOOD, yield, defect, throughput
  botol/menit, FPS, dan latensi.
- Grafik tren GOOD vs NOTGOOD per menit untuk rentang 15, 30, 60, atau 120
  menit.
- Panel rasio kualitas kumulatif GOOD/NOTGOOD.
- Tabel log deteksi maksimum 200 baris terakhir dari bridge, filter `Semua` /
  `GOOD` / `NOTGOOD`, pagination 25 baris, dan tombol muat lebih banyak.
- Pemilih perangkat: `Auto (aktif terakhir)`, `Semua perangkat`, atau perangkat
  tertentu.
- Kontrol sesi/shift: input **Shift / Batch** dan tombol **Mulai Sesi** yang
  mengirim `POST /api/session/start`. Saat SSE `session_change` diterima, KPI,
  tren, dan log sesi lama langsung dikosongkan lalu dimuat ulang dari sesi baru
  tanpa reload halaman.
- Status koneksi: `Connecting`, `Live` (SSE aktif), `Polling` (API terjangkau
  tetapi SSE belum aktif), `Offline`.
- Tombol **Export CSV** dan **Reset** di header; Reset membuka dialog
  konfirmasi sebelum menghapus data.
- Galeri foto NOTGOOD (`NgGallery.jsx`) untuk snapshot yang dikirim Edge dan
  disimpan bridge, serta live preview MJPEG (`LivePreview.jsx`) dari stream Edge.
- **Web HMI Control & Setup (baru):** switch di header antara **Live Monitoring**
  dan **HMI Control & Setup**.
  - Bar kontrol ringkas **START / STOP** beserta lampu status dan PID tetap
    terlihat di atas halaman saat memantau angka.
  - Panel HMI industrial: lampu status besar `RUNNING` (hijau) / `STOPPED`
    (merah/abu-abu), tombol sentuh **▶ START INSPECTION** dan
    **■ STOP INSPECTION**.
  - Form parameter `vision_config.json`: sumber video (preset
    `botol360p24fps.mp4` / kamera `0`), model OpenVINO, device, garis hitung,
    arah, verdict delay, broker/port/topic MQTT, device ID, serta toggle
    `--show`, `--save`, dan `--save-raw`.
  - Tombol **💾 Simpan Konfigurasi** dengan notifikasi toast.
  - **Mini Console** collapsible yang menampilkan log Python secara real-time
    (SSE) atau lewat Refresh, termasuk status inisialisasi model dan FPS.
- Polling 5 detik sebagai fallback bila SSE tidak tersedia.
- Format angka dan tanggal Indonesia (`id-ID`).

### C.4 Infrastruktur Docker (opsional)

- `docker/docker-compose.yml` hanya mendefinisikan **Mosquitto** dan
  **PostgreSQL**.
- Tidak ada container untuk bridge, dashboard, atau Edge Vision.
- Mosquitto mengekspos port `1883` (MQTT) dan `9001` (WebSocket MQTT).
- PostgreSQL mengekspos port `5432` dan memuat `init.sql` saat volume database
  baru dibuat.

### C.5 Batasan yang perlu diketahui

- Tidak ada autentikasi pada REST API maupun dashboard. Siapa pun yang dapat
  menjangkau port `3001` dapat membaca, mengekspor, atau mereset data.
- MQTT memakai `allow_anonymous true`; tidak ada TLS, username, atau password
  pada konfigurasi repo.
- Dashboard hanya menampilkan data yang masih berada di buffer bridge (maksimum
  `MAX_BUFFER_ENTRIES`, default 5000). Walaupun PostgreSQL menyimpan lebih
  banyak, API memuat maksimum 5000 entri terbaru saat start.
- Snapshot NOTGOOD disimpan di laptop Edge Vision, lalu dikirim sebagai
  `snapshot_b64` pada payload MQTT (dapat dimatikan dengan `--no-ng-payload`).
  Bridge menyimpannya sebagai file dan mengisi `snapshot_url`; base64 tidak ikut
  disimpan ke `data_log.json` maupun database.
- Foto NOTGOOD dirapikan otomatis (lebar maksimum 480 px, JPEG kualitas 70)
  sebelum dikirim, sehingga detail kecil pada label bisa memudar.
- Mode PostgreSQL belum menyimpan `snapshot_url`; galeri foto hanya bekerja pada
  mode buffer JSON (`USE_DATABASE=false`).
- Foto lama di `outputs/` tidak otomatis tampil di dashboard; hanya foto yang
  lewat MQTT setelah fitur ini aktif yang tercatat.
- Tidak ada retensi otomatis, rotasi log, atau backup berkala pada kedua mode
  penyimpanan (JSON maupun PostgreSQL).
- Tidak ada mekanisme multi-broker atau failover broker.
- Reset dari dashboard tidak mereset penghitung internal Edge Vision; lihat
  bagian I.6.
- Kualitas deteksi bergantung pada model, pencahayaan, sudut kamera, dan tuning
  garis/ROI. Parameter default bukan jaminan untuk semua lini.

---

## D. Struktur Direktori

Struktur berikut adalah hasil inspeksi repositori. Entri bertanda
*(runtime/generated)* dibuat saat sistem berjalan dan tidak selalu ada di
repositori bersih.

```text
openvino-bottle-qc/
├── venv/                              # Virtual environment Python (runtime/generated)
├── .venv/                             # Virtual environment Python alternatif (runtime/generated)
├── ov_cache/                          # Cache kompilasi OpenVINO (runtime/generated)
├── outputs/                           # Folder sesi Edge Vision (runtime/generated)
├── best2_openvino_model/              # Model OpenVINO yang disertakan
│   ├── best2.xml                      # Definisi model (input 1x3x640x640)
│   ├── best2.bin                      # Bobot model
│   └── metadata.yaml                  # Metadata Ultralytics: kelas 0=botol, 1=label
├── models/                            # Model OpenVINO untuk launcher PowerShell
│   ├── yolo26n_seg_v1_fp16_openvino_model/   # Default -Model kedua skrip .ps1
│   ├── yolo11s_seg_v1_openvino_model/
│   └── train_run/
├── *.mp4                              # Video contoh/uji (mis. Rohman.mp4, botol360p24fps.mp4)
├── bridge/                            # Backend MQTT → JSON/PostgreSQL → REST/SSE
│   ├── bridge.js
│   ├── package.json
│   ├── package-lock.json
│   ├── .env.example                   # Contoh konfigurasi environment
│   ├── .env                           # Konfigurasi lokal (ignored, tidak di-commit)
│   ├── data_log.json                  # Buffer data mode JSON (runtime/generated)
│   ├── snapshots/                     # Foto NOTGOOD dari payload MQTT (runtime/generated)
│   ├── session_archives/              # Arsip sesi/shift lama (runtime/generated)
│   └── node_modules/                  # Dependensi npm (runtime/generated)
├── dashboard/                         # Dashboard React + Vite
│   ├── index.html
│   ├── package.json
│   ├── package-lock.json
│   ├── vite.config.js
│   ├── src/
│   │   ├── App.jsx
│   │   ├── main.jsx
│   │   ├── styles.css
│   │   ├── components/
│   │   │   ├── ConsoleLog.jsx
│   │   │   ├── Header.jsx
│   │   │   ├── HmiControl.jsx
│   │   │   ├── KpiCards.jsx
│   │   │   ├── LivePreview.jsx
│   │   │   ├── LogTable.jsx
│   │   │   ├── NgGallery.jsx
│   │   │   ├── NgGallery.css
│   │   │   ├── QualityRatio.jsx
│   │   │   ├── ResetDialog.jsx
│   │   │   ├── SystemControlBar.jsx
│   │   │   └── TrendChart.jsx
│   │   └── lib/
│   │       ├── api.js
│   │       └── format.js
│   └── node_modules/                  # Dependensi npm (runtime/generated)
├── docker/                            # Infrastruktur opsional
│   ├── docker-compose.yml             # Mosquitto + PostgreSQL
│   ├── mosquitto.conf                 # listener 1883, websockets 9001, anonymous
│   └── init.sql                       # Skema production_logs + index
├── count_openvino_v2_quality.py       # Edge Vision
├── vision_config.json                 # Konfigurasi operasional Edge Vision
├── run_video_test.ps1                 # Launcher uji video
├── run_live_camera.ps1                # Launcher kamera live
├── panduan_trial_line_kameravision.md # Panduan resmi trial lapangan
├── requirements.txt                   # Dependensi Python
├── test_gpu.py                        # Skrip uji device OpenVINO (opsional)
├── .gitignore
└── README.md
```

Artefak runtime Edge Vision:

```text
outputs/
└── run_20261210_140000/
    ├── events.csv
    ├── summary.txt
    ├── state.json
    ├── annotated.mp4                  # jika --save
    ├── raw.mp4                        # jika --save-raw
    ├── snap_001.jpg                   # jika hotkey s ditekan
    └── notgood_snapshots/
        └── ng_0001_id7_20261210_140327_123.jpg
```

---

## E. Prasyarat dan Instalasi Multi-Perangkat

### E.1 Topologi dan port yang harus dapat diakses

Contoh topologi dua laptop pada jaringan Wi-Fi/LAN yang sama:

| Perangkat | Peran | Alamat contoh |
| --- | --- | --- |
| Laptop Edge Vision | Menjalankan Python + kamera | `192.168.232.150` |
| Laptop Server/Monitoring | Menjalankan Mosquitto, bridge, dashboard | `192.168.232.196` |

| Port | Protokol | Layanan | Diakses oleh |
| --- | --- | --- | --- |
| `1883` | TCP MQTT | Mosquitto | Edge Vision dan bridge |
| `9001` | TCP WebSocket MQTT | Mosquitto (konfigurasi Docker) | Opsional; tidak dipakai dashboard |
| `3001` | HTTP + SSE | `bridge/bridge.js` | Browser dashboard |
| `5173` | HTTP | Vite dev server | Browser operator |
| `5432` | TCP PostgreSQL | PostgreSQL (opsional) | Bridge bila `USE_DATABASE=true` |
| `8081` | HTTP MJPEG | Live preview Edge (`--stream-port`) | Browser operator di LAN (opsional) |

Bila Edge Vision berjalan di laptop terpisah, IP broker yang dipakai adalah
**IP laptop Server**, bukan `localhost`. Default di dalam kode
(`DEFAULT_CONFIG`) adalah `192.168.232.196`, sedangkan `vision_config.json` di
repo saat ini memakai `localhost`; sesuaikan dengan topologi aktual.

Cek IP laptop Server:

```powershell
Get-NetIPAddress -AddressFamily IPv4 `
  | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } `
  | Select-Object InterfaceAlias, IPAddress
```

### E.2 Laptop Edge Vision

#### Prasyarat Edge Vision

- Windows 10/11 64-bit.
- Python 3.9 atau lebih baru, sesuai dukungan versi OpenVINO yang dipasang.
- Webcam USB atau file video konveyor.
- Akses jaringan ke IP broker pada port `1883`.
- Untuk mode `--show` atau `--pick-line`, lingkungan Windows dengan GUI OpenCV.

#### Langkah 1: Buka PowerShell di root repositori

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc"
```

#### Langkah 2: Buat dan aktifkan virtual environment

```powershell
py -m venv venv
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\venv\Scripts\Activate.ps1
```

Jika `py` tidak tersedia, gunakan `python -m venv venv`. Kedua skrip PowerShell
memilih `.venv\Scripts\python.exe` lebih dulu, lalu `venv\Scripts\python.exe`,
lalu `python`; `-Python` dapat dipakai untuk memaksa interpreter tertentu.

#### Langkah 3: Perbarui pip dan instal dependensi

```powershell
python -m pip install --upgrade pip
pip install -r requirements.txt
```

Dependensi yang dipasang: `openvino>=2024.0`, `opencv-python>=4.8.0`,
`numpy>=1.24`, `paho-mqtt>=1.6`, `PyYAML>=6.0`, `scipy>=1.10`, dan
`requests>=2.28`.

#### Langkah 4: Siapkan model

Folder model sudah tersedia:

```text
best2_openvino_model/
├── best2.xml
├── best2.bin
└── metadata.yaml
```

Selain `best2_openvino_model`, kedua skrip `.ps1` memakai default
`models\yolo26n_seg_v1_fp16_openvino_model`.

Model yang disertakan adalah **Ultralytics YOLO26n-seg**, task `segment`, input
`640x640`, dengan nama kelas:

| ID | Nama |
| --- | --- |
| `0` | `botol` |
| `1` | `label` |

`metadata.yaml` diperlukan karena skrip PowerShell memakai nama kelas `botol`
dan `label`. Bila metadata tidak ada, resolusi nama kelas akan gagal.

#### Langkah 5: Sesuaikan `vision_config.json`

Minimal sesuaikan `mqtt_broker` dan `cam_backend`:

```json
{
  "mqtt_broker": "192.168.232.196",
  "mqtt_port": 1883,
  "mqtt_topic": "vision/botol/count",
  "line": "0.6,0,0.6,1",
  "direction": "out",
  "verdict_delay": 3,
  "cam_backend": "auto"
}
```

Catatan: `vision_config.json` di repo memakai `mqtt_broker: "localhost"` (cocok
bila Edge dan broker satu mesin); untuk Edge di laptop terpisah ganti ke IP
laptop Server. Nilai `cam_backend` dapat `auto`, `msmf`, `dshow`, atau `any`
(default kode `auto`; `vision_config.json` repo dan skrip live default `msmf`).

#### Langkah 6: Verifikasi instalasi

```powershell
python -c "import cv2, openvino, paho.mqtt, yaml; print('OK', openvino.__version__)"
```

### E.3 Laptop Server/Monitoring

#### Prasyarat Server

- Windows 10/11 64-bit.
- Node.js 18+ dan npm (disarankan Node.js LTS).
- Mosquitto 2.x, atau Docker Desktop bila memakai opsi Docker.
- Akses jaringan dari laptop Edge dan browser operator.

#### E.3.1 Mosquitto native Windows

Instal Mosquitto dari installer resmi, lalu edit konfigurasi, biasanya di:

```text
C:\Program Files\mosquitto\mosquitto.conf
```

Tambahkan atau pastikan berisi:

```conf
listener 1883 0.0.0.0
protocol mqtt

allow_anonymous true
```

`listener 1883 0.0.0.0` membuat broker mendengarkan di seluruh interface IPv4.
File `docker/mosquitto.conf` di repo memakai `listener 1883` (tanpa alamat
eksplisit); Mosquitto mengikat seluruh interface secara default. Untuk kebutuhan
eksplisit `0.0.0.0`, gunakan bentuk di atas pada instalasi native.

Jalankan sebagai service:

```powershell
Start-Service mosquitto
Get-Service mosquitto
```

Atau jalankan interaktif untuk melihat log:

```powershell
& "C:\Program Files\mosquitto\mosquitto.exe" -c "C:\Program Files\mosquitto\mosquitto.conf" -v
```

Buka Windows Firewall untuk port MQTT (PowerShell sebagai Administrator):

```powershell
New-NetFirewallRule -DisplayName "openvino-bottle-qc MQTT 1883" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 1883 -Profile Private
```

Verifikasi listener dan konektivitas:

```powershell
Get-NetTCPConnection -LocalPort 1883 -State Listen
Test-NetConnection -ComputerName 192.168.232.196 -Port 1883
```

> `Test-NetConnection` dijalankan dari laptop Edge untuk menguji jalur jaringan,
> bukan hanya listener lokal.

#### E.3.2 Backend Bridge

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\bridge"
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
npm install
npm start
```

`npm start` menjalankan `node bridge.js`. Port default adalah `3001`. Server
memanggil `httpServer.listen(API_PORT)` tanpa host, sehingga menerima koneksi
pada seluruh interface jaringan; Windows Firewall tetap harus mengizinkan port
tersebut.

Konfigurasi minimum agar bridge membaca topik dari Edge pada broker yang sama:

```dotenv
MQTT_URL=mqtt://localhost:1883
MQTT_TOPIC=vision/+/count
```

Bila broker berada di mesin lain, ganti `MQTT_URL` menjadi
`mqtt://192.168.232.196:1883`.

Verifikasi:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/"
```

#### E.3.3 Frontend Dashboard

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\dashboard"
npm install
npm run dev
```

Default Vite berjalan di `http://localhost:5173`. Jika dashboard harus dibuka
dari komputer lain, jalankan dengan host terbuka:

```powershell
npm run dev -- --host 0.0.0.0
```

Lalu akses `http://192.168.232.196:5173` dari browser operator.

Jika bridge tidak berada di `localhost` dari sudut pandang browser, buat
`dashboard/.env.local`:

```dotenv
VITE_API_URL=http://192.168.232.196:3001
```

Restart `npm run dev` setelah mengubah environment Vite.

Buka firewall untuk akses LAN bila perlu (Administrator):

```powershell
New-NetFirewallRule -DisplayName "openvino-bottle-qc Bridge 3001" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3001 -Profile Private
New-NetFirewallRule -DisplayName "openvino-bottle-qc Dashboard 5173" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5173 -Profile Private
```

#### E.3.4 Opsi Docker (Mosquitto + PostgreSQL)

Docker hanya menjalankan infrastruktur, bukan aplikasi bridge/dashboard.

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\docker"
docker compose up -d
docker compose ps
```

Layanan yang dibuat:

| Service | Image | Port host | Keterangan |
| --- | --- | --- | --- |
| `mqtt` | `eclipse-mosquitto:2` | `1883`, `9001` | Memakai `./mosquitto.conf` |
| `db` | `postgres:15-alpine` | `5432` | User `admin`, password `password`, database `pabrik_infus`, init `./init.sql` |

Untuk memakai PostgreSQL dari bridge yang berjalan di host:

```dotenv
USE_DATABASE=true
DB_USER=admin
DB_HOST=localhost
DB_NAME=pabrik_infus
DB_PASSWORD=password
DB_PORT=5432
```

Jalankan bridge dari folder `bridge/` seperti biasa. `init.sql` hanya dijalankan
otomatis saat volume database pertama kali dibuat; migrasi tambahan tetap
dilakukan oleh bridge saat start.

Perintah operasional Docker:

```powershell
docker compose logs -f mqtt
docker compose logs -f db
docker compose down
```

> Kredensial di `docker-compose.yml` adalah nilai pengembangan. Ganti untuk
> lingkungan produksi.

### E.4 Komunikasi antarperangkat

| Jalur | Protokol/Port | Konfigurasi |
| --- | --- | --- |
| Edge Vision → Mosquitto | MQTT TCP `1883` | `vision_config.json` → `mqtt_broker`, `mqtt_port` |
| Bridge → Mosquitto | MQTT TCP `1883` | `bridge/.env` → `MQTT_URL` |
| Browser → Bridge | HTTP/SSE `3001` | `VITE_API_URL` atau default `http://localhost:3001` |
| Browser → Vite | HTTP `5173` | `npm run dev`, opsi `--host 0.0.0.0` |
| Bridge → PostgreSQL | TCP `5432` | `DB_HOST`, `DB_PORT`, dan kredensial lain |
| Browser → Edge preview | HTTP MJPEG `8081` | `vision_config.json` → `stream_port` atau `--stream-port` (`0` = nonaktif) |

Pastikan:

1. Kedua laptop berada di subnet yang dapat saling menjangkau.
2. Firewall laptop Server mengizinkan inbound `1883`, `3001`, dan `5173` sesuai
   kebutuhan.
3. IP laptop Server tidak berubah. Gunakan DHCP reservation atau IP statis.
4. `MQTT_URL` di bridge menunjuk broker yang benar.
5. `mqtt_broker` di Edge menunjuk IP laptop Server, bukan `localhost`.

---

## F. Panduan Konfigurasi

### F.1 `vision_config.json`

File dibaca dari lokasi yang sama dengan `count_openvino_v2_quality.py` secara
default. Path lain dapat diberikan melalui `--config`. Nilai yang tidak ada
memakai `DEFAULT_CONFIG` di dalam kode. File boleh memakai UTF-8 dengan BOM.

| Key | Tipe | Default kode | Nilai di repo | Fungsi dan pengaruh |
| --- | --- | ---: | ---: | --- |
| `mqtt_broker` | string | `192.168.232.196` | `localhost` | Alamat broker MQTT. String kosong menonaktifkan MQTT. |
| `mqtt_port` | integer | `1883` | `1883` | Port TCP broker MQTT. |
| `mqtt_topic` | string | `vision/botol/count` | `vision/botol/count` | Topik publikasi payload per botol. Harus cocok dengan wildcard bridge `vision/+/count`. |
| `line` | string | `0.6,0,0.6,1` | `0.6,0,0.6,1` | Garis hitung `x1,y1,x2,y2`. Bila semua nilai 0–1, dianggap koordinat relatif; jika tidak, dianggap piksel. Default adalah garis vertikal di 60% lebar frame. |
| `direction` | string | `out` | `out` | Arah yang dihitung: `any`, `in`, atau `out`. Dengan `out`, hanya penyeberangan keluar yang menambah hitungan. |
| `verdict_delay` | integer | `3` | `3` | Jumlah frame penundaan vonis kualitas setelah botol melewati garis. `0` berarti vonis langsung. |
| `stream_port` | integer | `8081` | `8081` | Port HTTP MJPEG preview (`0` = nonaktif). |
| `cam_backend` | string | `auto` | `msmf` | Backend kamera USB: `auto`, `msmf`, `dshow`, atau `any`. `auto` di Windows mencoba `MSMF` → `ANY` → `DSHOW`. Nilai tak dikenal memakai `auto` dengan peringatan. |
| `label_ratio` | number | `0.0` | `0.5` | Minimal porsi frame berlabel dalam jendela label agar `GOOD`; `0` = nonaktif. Baseline trial lapangan memakai `0.5`. |
| `label_tail` | integer | `0` | `0` | Hanya N frame terakhir jendela yang dinilai untuk vonis; `0` = seluruh jendela. |
| `one_way` | boolean | `false` | tidak ada | Default opsi `--one-way` (konveyor satu arah). |
| `gate_growth` | number | `0.5` | tidak ada | Default `--gate-growth`: pelebaran gate jarak per frame miss (fraksi `max-dist`). |
| `gate_max_factor` | number | `2.0` | tidak ada | Default `--gate-max-factor`: batas atas pelebaran gate (kelipatan `max-dist`; `0` = tanpa batas). |
| `diag` | boolean | `false` | tidak ada | Default `--diag`: cetak log `[funnel]` per frame dan ringkasan funnel (raw deteksi → filter ROI/size → merge → tracker → LineCounter) di konsol serta `summary.txt`. |

Contoh konfigurasi untuk lini dengan garis horizontal di tengah dan hitung dua
arah:

```json
{
  "mqtt_broker": "192.168.232.196",
  "mqtt_port": 1883,
  "mqtt_topic": "vision/botol/count",
  "line": "0,0.5,1,0.5",
  "direction": "any",
  "verdict_delay": 5
}
```

Konfigurasi ini hanya memengaruhi Edge Vision. Bridge membaca topik melalui
`MQTT_TOPIC`, bukan dari file ini.

Sejak fitur **Web HMI Control**, file yang sama juga menyimpan parameter
operasional tambahan: `source` (`botol360p24fps.mp4`), `model`
(`best2_openvino_model`), `device` (`AUTO`), `device_id` (`cam_01`),
`show_window` (`true`), `save_video` (`false`), dan `save_raw` (`false`). Key
tersebut dipakai bridge saat menjalankan Edge AI dari dashboard, lalu
diteruskan sebagai argumen CLI ke skrip Python. Skrip Python sendiri tidak
membaca key HMI tersebut dari `DEFAULT_CONFIG`; ia memakai nilai CLI/default
bawaannya dan mengabaikan key yang tidak dikenalnya.

### F.2 Argumen `run_video_test.ps1`

Skrip berpindah ke folder root repositori, memilih `.venv\Scripts\python.exe`
lalu `venv\Scripts\python.exe` bila ada (fallback `python`), lalu menjalankan:

```text
count_openvino_v2_quality.py --model <Model> --source <Source> --device <Device>
  --bottle-class botol --label-class label --one-way [...]
```

| Parameter | Tipe | Default | Fungsi |
| --- | --- | ---: | --- |
| `-Model` | string | `models\yolo26n_seg_v1_fp16_openvino_model` | Folder model OpenVINO atau file `.xml`. |
| `-Source` | string | `video_uji\Rohman.mp4` | Path file video. Nama file saja (mis. `Rohman.mp4`) dicari di folder `video_uji`; berikan path lain bila perlu. |
| `-Device` | string | `AUTO` | Perangkat OpenVINO: `AUTO`, `GPU`, `CPU`, `NPU`. |
| `-Line` | string | `0.6,0,0.6,1` (deklarasi skrip), efektif dari config | Garis hitung. Hanya diteruskan ke Python jika parameter benar-benar diberikan; jika tidak, Python memakai `vision_config.json`. |
| `-Direction` | `any`/`in`/`out` | `out` (deklarasi skrip), efektif dari config | Arah hitung. Hanya diteruskan jika diberikan eksplisit. |
| `-Preset` | `baseline`/`tilt` | `baseline` | Preset replay. `baseline` tidak menambah argumen; `tilt` menambahkan `--conf-low 0.10` khusus replay kasus botol miring tanpa mengubah `vision_config.json`. |
| `-VerdictDelay` | int | `3` (deklarasi skrip), efektif dari config | Penundaan vonis dalam frame. Hanya diteruskan jika diberikan eksplisit. |
| `-MaxFrames` | int | `0` | Batas jumlah frame. `0` berarti tanpa batas. Diteruskan sebagai `--max-frames` bila > 0. |
| `-OutDir` | string | `""` | Folder induk sesi; diteruskan sebagai `--out-dir` bila tidak kosong (default Python `outputs`). |
| `-Python` | string | `""` | Path interpreter Python. Kosong berarti `.venv\Scripts\python.exe`, lalu `venv\Scripts\python.exe`, lalu `python`. |
| `-Save` | switch | mati | Menyimpan video beranotasi `annotated.mp4`. |
| `-SaveRaw` | switch | mati | Menyimpan video frame mentah `raw.mp4` (`--save-raw`). |
| `-NoShow` | switch | mati | Tidak menampilkan jendela preview; secara default skrip menambahkan `--show`. |
| `-NoMqtt` | switch | mati | Menambahkan `--mqtt-broker=`, `--stream-port 0`, dan `--no-ng-payload` (MQTT dan live preview off). |
| `-Diag` | switch | mati | Menambahkan `--diag`: log `[funnel]` per frame serta ringkasan funnel (raw deteksi → filter ROI/size → merge → tracker → LineCounter) di `summary.txt`. |
| `-NoNotgoodSnapshot` | switch | mati | Menonaktifkan snapshot NOTGOOD. |
| `-MqttPrintPayload` | switch | mati | Mencetak payload JSON ke konsol. |

> Catatan: nilai default `$Line`, `$Direction`, dan `$VerdictDelay` di blok
> `param` hanya dipakai bila operator menyebut parameter tersebut. Tanpa
> parameter, nilai efektif berasal dari `vision_config.json`. Skrip selalu
> menambahkan `--bottle-class botol --label-class label --one-way`. Karena itu,
> mode kelas (`--ng-*`) tidak dapat dipilih melalui skrip PowerShell; jalankan
> Python langsung untuk mode tersebut.

Contoh:

```powershell
.\run_video_test.ps1
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4" -Save
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4" -NoShow -MaxFrames 300
.\run_video_test.ps1 -Source "Rohman.mp4" -NoMqtt -Save -SaveRaw -Diag
.\run_video_test.ps1 -Source "outputs\trial_line_1\run_xxx\raw.mp4" -NoMqtt -NoShow -Diag -Preset tilt -OutDir "outputs\replay_tilt"
.\run_video_test.ps1 -Line "0.5,0,0.5,1" -Direction any -VerdictDelay 5 -MqttPrintPayload
```

### F.3 Argumen `run_live_camera.ps1`

Skrip menjalankan:

```text
count_openvino_v2_quality.py --model <Model> --source <Source>
  --cam-backend <CamBackend> --device <Device>
  --cam-width <Width> --cam-height <Height> --cam-fps <Fps>
  --bottle-class botol --label-class label --one-way [...]
```

| Parameter | Tipe | Default | Fungsi |
| --- | --- | ---: | --- |
| `-Source` | string | `0` | Indeks kamera (`0`, `1`, …) atau URL stream. |
| `-Model` | string | `models\yolo26n_seg_v1_fp16_openvino_model` | Folder model atau file `.xml`. |
| `-CamBackend` | `auto`/`msmf`/`dshow`/`any` | `msmf` | Backend kamera USB; selalu diteruskan sebagai `--cam-backend`. |
| `-Device` | string | `AUTO` | Perangkat OpenVINO. |
| `-Line` | string | `0.6,0,0.6,1` (deklarasi), efektif dari config | Garis hitung; hanya diteruskan jika diberikan eksplisit. |
| `-Direction` | `any`/`in`/`out` | `out` (deklarasi), efektif dari config | Arah hitung; hanya diteruskan jika eksplisit. |
| `-VerdictDelay` | int | `3` (deklarasi), efektif dari config | Penundaan vonis; hanya diteruskan jika eksplisit. |
| `-Width` | int | `640` | Lebar kamera USB yang diminta. |
| `-Height` | int | `480` | Tinggi kamera USB yang diminta. |
| `-Fps` | int | `30` | FPS kamera USB yang diminta. |
| `-MaxFrames` | int | `0` | Batas frame; `0` tanpa batas. |
| `-OutDir` | string | `""` | Folder induk sesi; diteruskan sebagai `--out-dir` bila tidak kosong (default Python `outputs`). |
| `-Python` | string | `""` | Path interpreter Python. Kosong berarti `.venv\Scripts\python.exe`, lalu `venv\Scripts\python.exe`, lalu `python`. |
| `-Save` | switch | mati | Simpan video beranotasi `annotated.mp4`. |
| `-SaveRaw` | switch | mati | Simpan video frame mentah `raw.mp4` (`--save-raw`). |
| `-NoShow` | switch | mati | Jalankan tanpa preview. |
| `-PickLine` | switch | mati | Pilih garis dengan klik mouse (`--pick-line`). |
| `-NoMqtt` | switch | mati | Menambahkan `--mqtt-broker=`, `--stream-port 0`, dan `--no-ng-payload` (MQTT dan live preview off). |
| `-Diag` | switch | mati | Cetak log `[funnel]` per frame dan ringkasan funnel di `summary.txt` (`--diag`). |
| `-NoCamTuning` | switch | mati | Jangan set buffer/lebar/tinggi/FPS kamera (`--no-cam-tuning`). |
| `-NoNotgoodSnapshot` | switch | mati | Nonaktifkan snapshot NOTGOOD. |
| `-MqttPrintPayload` | switch | mati | Cetak payload MQTT ke konsol. |

`-Width`, `-Height`, dan `-Fps` hanya diterapkan untuk sumber USB (bukan URL)
dan tidak berlaku jika `--no-cam-tuning`/`-NoCamTuning` dipakai.
Pengaturan `CAP_PROP_BUFFERSIZE=1` juga diterapkan pada sumber live.
Backend `msmf` (default skrip) memanfaatkan `OPENCV_VIDEOIO_MSMF_ENABLE_HW_TRANSFORMS=0`
yang di-set otomatis oleh skrip Python di Windows.

Contoh:

```powershell
.\run_live_camera.ps1
.\run_live_camera.ps1 -Source 1
.\run_live_camera.ps1 -NoMqtt -Save -SaveRaw -OutDir "outputs\trial_line_1"
.\run_live_camera.ps1 -NoMqtt -PickLine
.\run_live_camera.ps1 -NoMqtt -Diag -CamBackend dshow
.\run_live_camera.ps1 -Source 0 -Width 1280 -Height 720 -Fps 30 -Save
.\run_live_camera.ps1 -Source "rtsp://user:pass@192.168.1.50:554/stream1" -NoShow
```

### F.4 Argumen lengkap `count_openvino_v2_quality.py`

Tabel berikut mencakup seluruh argumen yang didefinisikan di `parse_args()`.
Parser awal (`--config`) dan parser utama memakai `allow_abbrev=False`.
Sebelumnya `--conf` (flag lengkap) bentrok sebagai awalan `--config` di parser
awal sehingga nilainya terbaca sebagai path config; kini singkatan tidak
diterima dan `--conf` tetap diparse sebagai `--conf`, bukan `--config`.

#### Umum dan model

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--config` | `<folder skrip>/vision_config.json` | File konfigurasi default. |
| `--model` | wajib | Folder `*_openvino_model` atau file `.xml`. |
| `--source` | wajib | Path video, indeks kamera (`0`), atau URL stream. |
| `--device` | `AUTO` | `AUTO`, `GPU`, `CPU`, atau `NPU`. |
| `--classes` | semua | Daftar ID kelas yang dipertahankan pada level detektor. |
| `--imgsz` | ukuran model | Reshape input model ke `NxN`. |
| `--num-requests` | `2` | Jumlah job pada `AsyncInferQueue`. |
| `--perf-hint` | `LATENCY` | `LATENCY` atau `THROUGHPUT`. |
| `--cache-dir` | `ov_cache` | Folder cache kompilasi; string kosong menonaktifkan. |

#### Deteksi dan tracking

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--conf` | `0.35` | Ambang confidence deteksi tinggi; juga `conf_high` tracker. |
| `--conf-low` | `0.15` | Ambang confidence rendah untuk tahap kedua tracker; `0` menonaktifkan tahap kedua. |
| `--iou` | `0.5` | Ambang IoU NMS untuk model non-end-to-end. |
| `--max-dist` | `80.0` | Jarak maksimum asosiasi track–deteksi (piksel). |
| `--max-age` | `15` | Jumlah frame track tanpa deteksi sebelum dihapus. |
| `--min-hits` | `3` | Minimal hits sebelum track boleh dihitung. |
| `--ref-point` | `center` | Titik acuan track: `center`, `bottom`, atau `top`. |
| `--merge-x` | `0.4` | Ambang overlap horizontal untuk menggabungkan box; `0` menonaktifkan. |
| `--merge-ratio` | `1.4` | Rasio lebar maksimum hasil penggabungan. |
| `--merge-gap` | `0.0` | Toleransi celah vertikal relatif tinggi box. |
| `--roi` | tidak ada | `x1,y1,x2,y2`; hanya deteksi dengan pusat di dalam ROI. |
| `--min-box-h` | `0` | Abaikan box lebih pendek dari nilai ini (piksel). |
| `--max-box-w` | `0` | Abaikan box lebih lebar dari nilai ini (piksel). |
| `--max-box-h` | `0` | Abaikan box lebih tinggi dari nilai ini (piksel). |
| `--gate-growth` | dari config (`0.5`) | Penambahan gate jarak per frame miss (fraksi `max-dist`). |
| `--gate-max-factor` | dari config (`2.0`) | Batas atas pelebaran gate saat miss (kelipatan `max-dist`; `0` = tanpa batas). |
| `--diag` | dari config (`false`) | Cetak log `[funnel]` per frame (raw deteksi → filter ROI/size → merge → tracker → LineCounter) dan ringkasan funnel di `summary.txt`. |

#### Garis dan counting

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--line` | dari config (`0.6,0,0.6,1`) | Garis `x1,y1,x2,y2` relatif atau piksel. |
| `--pick-line` | mati | Pilih garis dengan klik dua titik pada frame. |
| `--direction` | dari config (`out`) | `any`, `in`, atau `out`. |
| `--one-way` | dari config (`false`) | Lepas ID yang kembali ke sisi awal setelah dihitung. |
| `--hyst` | `10.0` | Zona mati di sekitar garis dalam piksel. |

#### Sumber kamera dan output

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--cam-width` | `640` | Lebar kamera USB yang diminta. |
| `--cam-height` | `480` | Tinggi kamera USB yang diminta. |
| `--cam-fps` | `30` | FPS kamera USB yang diminta. |
| `--no-cam-tuning` | mati | Jangan set buffer/lebar/tinggi/FPS kamera. |
| `--cam-backend` | dari config (`auto`) | Backend kamera USB: `auto`, `msmf`, `dshow`, atau `any`. |
| `--stream-port` | dari config (`8081`) | Port HTTP MJPEG preview (`0` = nonaktif). |
| `--out-dir` | `outputs` | Folder induk sesi. |
| `--save` | mati | Simpan video beranotasi `annotated.mp4`. |
| `--save-raw` | mati | Simpan video frame mentah sebelum anotasi/HUD ke `<folder sesi>/raw.mp4`. |
| `--show` | mati | Tampilkan preview dan aktifkan hotkey. |
| `--max-frames` | `0` | Berhenti setelah N frame; `0` tanpa batas. |

#### MQTT

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--mqtt-broker` | dari config | Alamat broker; string kosong menonaktifkan MQTT. |
| `--mqtt-port` | dari config (`1883`) | Port broker. |
| `--mqtt-topic` | dari config (`vision/botol/count`) | Topik publikasi. |
| `--device-id` | `cam_01` | Nilai `device_id` pada payload. |
| `--mqtt-print-payload` | mati | Cetak payload JSON ke konsol. |
| `--no-notgood-snapshot` | mati | Nonaktifkan snapshot NOTGOOD. |
| `--no-ng-payload` | mati | Jangan kirim foto NOTGOOD lewat MQTT; foto lokal tetap disimpan. |

#### Kualitas mode label

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--bottle-class` | tidak ada | Nama atau ID kelas botol, mis. `botol`. Wajib bersama `--label-class`. |
| `--label-class` | tidak ada | Nama atau ID kelas label, mis. `label`. Wajib bersama `--bottle-class`. |
| `--label-min-frames` | `2` | Minimal jumlah frame berlabel agar `GOOD`. |
| `--label-ratio` | dari config (`0.0`; repo `0.5`) | Minimal porsi frame berlabel; `0` berarti tidak dipakai. |
| `--label-margin` | `0.08` | Pelebaran kotak botol saat memeriksa pusat label (fraksi). |
| `--label-window` | `30` | Jumlah frame terakhir yang dinilai. |
| `--label-tail` | dari config (`0`) | Hanya N frame terakhir jendela yang dinilai; `0` = seluruh jendela. |
| `--label-conf` | `0.3` | Confidence minimum deteksi label. |
| `--verdict-delay` | dari config (`3`) | Tunda vonis N frame setelah melewati garis. |

> **Catatan `--label-ratio`:** default `DEFAULT_CONFIG` di skrip adalah `0.0`
> (nonaktif), sedangkan `vision_config.json` repo memakai `label_ratio: 0.5`.
> Baseline trial lapangan menggunakan `label_ratio: 0.5` (label harus terlihat
> pada minimal 50% jendela label).

#### Kualitas mode kelas

| Argumen | Default | Fungsi |
| --- | --- | --- |
| `--ng-classes` | `[]` | Daftar ID kelas NOTGOOD. |
| `--ng-names` | `[]` | Daftar nama kelas NOTGOOD, mis. `notgood`. |
| `--ng-weight` | `1.0` | Pengali suara NOTGOOD; lebih dari 1 membuat vonis lebih sensitif. |

Mode label dan mode kelas tidak boleh dicampur. Jika `--label-class` atau
`--bottle-class` diberikan, keduanya wajib ada. Jika `--ng-*` juga diberikan,
program berhenti dengan pesan kesalahan.

> **Catatan multi-kamera:** `--device-id` default `cam_01`. Kedua skrip
> PowerShell tidak mengekspos `-DeviceId`, `-MqttBroker`, `-MqttPort`, atau
> `-MqttTopic`. Broker/port/topik diatur melalui `vision_config.json`; untuk
> memberi ID unik per kamera, jalankan Python langsung dengan `--device-id`,
> misalnya `--device-id cam_02`.

### F.5 Environment variable bridge (`bridge/.env.example`)

Semua variabel bersifat opsional karena memiliki default di `bridge.js`. File
`.env` dibaca dari direktori kerja `bridge/`. `SNAPSHOT_MAX_BYTES` dan
`SNAPSHOT_KEEP` didukung kode meskipun tidak dicantumkan di `.env.example`.

| Variabel | Default kode | Nilai contoh | Wajib | Fungsi |
| --- | --- | ---: | --- | --- |
| `USE_DATABASE` | `false` | `false` | Tidak | `true` mengaktifkan PostgreSQL; `false` memakai buffer JSON. Nilai truthy: `1`, `true`, `yes`, `on`. |
| `PORT` | `3001` | `3001` | Tidak | Port HTTP API/SSE. |
| `CORS_ORIGIN` | `*` | `*` | Tidak | Nilai header `Access-Control-Allow-Origin`. |
| `MQTT_URL` | `mqtt://localhost:1883` | `mqtt://192.168.232.196:1883` | Tidak | URL broker MQTT. |
| `MQTT_TOPIC` | `vision/+/count` | `vision/+/count` | Tidak | Topik subscription. Wildcard `+` cocok dengan satu level, sehingga `vision/botol/count` ikut terbaca. |
| `DEFAULT_SESSION_ID` | `SHIFT_1` | `SHIFT_1` | Tidak | ID sesi/shift aktif saat bridge start. Dapat diganti lewat `POST /api/session/start`. |
| `DB_USER` | `admin` | `admin` | Tidak* | User PostgreSQL; hanya dipakai bila `USE_DATABASE=true`. |
| `DB_HOST` | `localhost` | `localhost` | Tidak* | Host PostgreSQL. |
| `DB_NAME` | `pabrik_infus` | `pabrik_infus` | Tidak* | Nama database. |
| `DB_PASSWORD` | `password` | `password` | Tidak* | Password database. |
| `DB_PORT` | `5432` | `5432` | Tidak* | Port PostgreSQL. |
| `MAX_BUFFER_ENTRIES` | `5000` | `5000` | Tidak | Maksimum entri in-memory dan maksimum baris yang dimuat/diekspor. |
| `FLUSH_INTERVAL_MS` | `2000` | `2000` | Tidak | Interval flush `data_log.json` dalam milidetik (hanya mode JSON). |
| `SNAPSHOT_MAX_BYTES` | `307200` | `307200` | Tidak | Ukuran maksimum foto NOTGOOD yang diterima dari MQTT. Foto lebih besar diabaikan. |
| `SNAPSHOT_KEEP` | `1000` | `1000` | Tidak | Jumlah maksimum file di `bridge/snapshots/`; file terlama dihapus berkala. |

\* Wajib secara praktik bila `USE_DATABASE=true` dan nilainya berbeda dari
default.

Variabel frontend:

| Variabel | Default | Fungsi |
| --- | --- | --- |
| `VITE_API_URL` | `http://localhost:3001` | Base URL bridge API. Dibaca saat dev server/build Vite. |

### F.6 Konfigurasi MQTT, database, snapshot, dan jaringan

#### Konfigurasi MQTT

- Edge: `mqtt_broker`, `mqtt_port`, `mqtt_topic` di `vision_config.json`.
- Bridge: `MQTT_URL`, `MQTT_TOPIC`.
- Topik publikasi aktual: `vision/botol/count`.
- Subscription bridge aktual: `vision/+/count`.
- QoS publish Edge: `1`.
- `retain`: tidak di-set, sehingga default `false`.
- Broker repo: anonymous, tanpa TLS.

#### Konfigurasi database

- Aktif hanya bila `USE_DATABASE=true`.
- Tabel: `production_logs`.
- Kolom: `id`, `timestamp`, `device_id`, `total_count`, `in_count`, `out_count`,
  `good_count`, `notgood_count`, `verdict`, `bottle_id`, `rate_per_min`,
  `session_id`, `fps`, `latency_ms`.
- Bridge menjalankan migrasi `CREATE TABLE IF NOT EXISTS`,
  `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, dan pembuatan index saat start.
- `init.sql` hanya dijalankan PostgreSQL saat inisialisasi volume baru.

#### Konfigurasi snapshot

- Aktif secara default.
- Lokasi: `<out-dir>/run_<timestamp>/notgood_snapshots/`.
- Format: JPEG kualitas 92.
- Nama: `ng_<nomor>_id<track>_<YYYYmmdd_HHMMSS_mmm>.jpg`.
- Nonaktif dengan `--no-notgood-snapshot` atau switch `-NoNotgoodSnapshot`.
- Hanya dibuat untuk vonis `NOTGOOD` saat mode kualitas aktif.
- Foto yang sama (sudah dianotasi) dikirim sebagai `snapshot_b64` pada payload
  MQTT setelah diperkecil ke lebar maksimum 480 px kualitas 70. Matikan
  pengiriman dengan `--no-ng-payload` (foto lokal tetap disimpan).
- Bridge menyimpan foto dari payload ke `bridge/snapshots/` dan mengisi
  `snapshot_url` pada entri log. Foto lama di `outputs/` tidak otomatis tampil
  di dashboard karena bridge tidak membaca folder tersebut.
- Batas bridge: `SNAPSHOT_MAX_BYTES` (default `307200` byte) dan
  `SNAPSHOT_KEEP` (default `1000` file, yang terlama dihapus).

#### Konfigurasi jaringan

- Edge harus dapat menjangkau IP broker pada port `1883`.
- Browser harus dapat menjangkau bridge pada port `3001`.
- Bila dashboard diakses dari perangkat lain, `VITE_API_URL` harus memakai IP
  server, bukan `localhost`.
- Vite dev perlu `--host 0.0.0.0` agar dapat diakses dari luar laptop server.

---

## G. Panduan Menjalankan Sistem

Urutan startup yang disarankan: **Mosquitto → Bridge → Dashboard → Edge
Vision**. Edge boleh dijalankan lebih dulu; publisher akan mencoba reconnect,
tetapi data baru terlihat setelah broker dan bridge aktif.

### G.1 Nyalakan Mosquitto MQTT Broker (Laptop Server)

Opsi native Windows:

```powershell
Start-Service mosquitto
Get-Service mosquitto
Get-NetTCPConnection -LocalPort 1883 -State Listen
```

Opsi Docker:

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\docker"
docker compose up -d mqtt
docker compose ps
```

Verifikasi dari laptop Server:

```powershell
Test-NetConnection -ComputerName localhost -Port 1883
```

Verifikasi dari laptop Edge:

```powershell
Test-NetConnection -ComputerName 192.168.232.196 -Port 1883
```

Uji publish/subscribe:

```powershell
mosquitto_sub -h 192.168.232.196 -p 1883 -t "vision/#" -v
```

Biarkan terminal subscriber terbuka.

### G.2 Jalankan Backend Bridge pada port 3001 (Laptop Server)

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\bridge"
npm install
npm start
```

Log yang menandakan berhasil:

```text
[Bridge] USE_DATABASE=false: mode console + file JSON (tanpa PostgreSQL)
[Bridge] Memuat N entri lama dari data_log.json
[Bridge] HTTP API server running on http://localhost:3001
Terkoneksi ke MQTT Broker
[Bridge] Subscribe ke topik: vision/+/count
```

Verifikasi:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/"
```

Respons health harus memuat `"status": "Bridge API is running"` dan status MQTT.

### G.3 Jalankan React Dashboard pada port 5173 (Laptop Server)

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc\dashboard"
npm install
npm run dev
```

Buka `http://localhost:5173` pada laptop Server, atau:

```powershell
npm run dev -- --host 0.0.0.0
```

lalu buka `http://192.168.232.196:5173` dari laptop lain.

Pastikan:

- Header menampilkan `Live` bila SSE aktif, atau `Polling` bila hanya polling.
- Indikator MQTT menunjukkan `MQTT Connected` setelah bridge terhubung ke
  broker.
- Footer menampilkan mode storage (`JSON` atau `PostgreSQL`) dan jumlah entri.

Jika dashboard menampilkan “Koneksi ke bridge API terputus”, periksa
`VITE_API_URL`, port `3001`, firewall, dan apakah `node bridge.js` berjalan.

### G.4 Jalankan Edge Vision mode uji video (Laptop Edge)

Sediakan file video, lalu:

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc"
.\venv\Scripts\Activate.ps1
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4"
```

Dengan penyimpanan video hasil:

```powershell
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4" -Save
```

Uji cepat 300 frame tanpa preview:

```powershell
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4" -MaxFrames 300 -NoShow

# Uji lokal tanpa MQTT, simpan annotated + raw, dengan diagnostik
.\run_video_test.ps1 -Source "Rohman.mp4" -NoMqtt -Save -SaveRaw -Diag
```

Log yang perlu diperiksa:

```text
[info] config: ...\vision_config.json (ditemukan)
[info] default operasional: line=... direction=out verdict_delay=3 mqtt=localhost:1883/vision/botol/count stream_port=8081
[info] device=... | input 640x640 | jobs=2 | hint=LATENCY | preproc-in-model=True
[mqtt] terhubung, topik 'vision/botol/count'
```

Saat selesai, folder `outputs/run_<timestamp>/` berisi `events.csv`,
`summary.txt`, dan `state.json`.

### G.5 Jalankan Edge Vision mode kamera live (Laptop Edge)

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc"
.\venv\Scripts\Activate.ps1
.\run_live_camera.ps1
```

Kamera kedua:

```powershell
.\run_live_camera.ps1 -Source 1
```

Resolusi lain dan simpan video:

```powershell
.\run_live_camera.ps1 -Source 0 -Width 1280 -Height 720 -Fps 30 -Save
```

Stream RTSP:

```powershell
.\run_live_camera.ps1 -Source "rtsp://user:pass@192.168.1.50:554/stream1" -NoShow
```

Tanpa MQTT, kalibrasi garis, atau ganti backend kamera:

```powershell
.\run_live_camera.ps1 -NoMqtt -PickLine
.\run_live_camera.ps1 -NoMqtt -CamBackend dshow -Diag
```

Saat berjalan:

- Jendela preview menampilkan HUD dan garis hitung.
- `q` atau `Esc` menghentikan proses.
- `s` menyimpan snapshot frame.
- `Ctrl+C` juga menghentikan proses dan menjalankan finalisasi sesi.
- Saat merekam `--save`/`--save-raw`, hentikan dengan `q` atau `Esc` agar file
  `.mp4` ditutup rapi; penghentian paksa (mis. `taskkill /T /F` dari STOP HMI
  atau menutup jendela paksa) berisiko merusak `.mp4`.

### G.6 Verifikasi end-to-end

1. Di laptop Server, jalankan subscriber:

   ```powershell
   mosquitto_sub -h localhost -p 1883 -t "vision/#" -v
   ```

2. Jalankan Edge Vision. Setiap botol yang melewati garis harus memunculkan satu
   baris JSON pada subscriber.
3. Buka dashboard. KPI, tren, dan tabel log harus bertambah.
4. Periksa `outputs/run_<timestamp>/events.csv` pada laptop Edge.
5. Periksa `bridge/data_log.json` (mode JSON) atau tabel `production_logs` (mode
   database).

Uji API langsung:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/api/summary?minutes=30&limit=10" `
  | ConvertTo-Json -Depth 8
```

### G.7 Kontrol Edge AI dari Web HMI

Bridge dan dashboard harus berjalan di mesin yang sama dengan instalasi Python
(Edge Vision), karena bridge menjalankan skrip Python secara lokal.

1. Buka dashboard, lalu pilih **HMI Control & Setup** pada switch header.
2. Atur **Sumber Video / Kamera**:
   - `botol360p24fps.mp4` untuk demo video, atau
   - `0` untuk kamera USB live.
3. Sesuaikan model, device, garis hitung, arah, verdict delay, dan MQTT bila
   perlu, lalu tekan **💾 Simpan Konfigurasi**.
4. Tekan **▶ START INSPECTION**. Lampu status berubah menjadi **RUNNING** dan
   PID proses ditampilkan.
5. Pantau inisialisasi model/FPS pada **Mini Console**. Centang **Tampilkan
   Jendela Deteksi** bila ingin melihat preview OpenCV (umumnya untuk Windows).
6. Tekan **■ STOP INSPECTION** untuk menutup proses Python beserta child
   process OpenCV/OpenVINO.

Catatan:

- Saat merekam `--save`/`--save-raw`, utamakan menghentikan proses dengan `q`
  atau `Esc` di jendela preview. STOP HMI memakai `taskkill /T /F` di Windows
  (penghentian paksa) sehingga berisiko merusak `.mp4`; hal yang sama berlaku
  saat menutup jendela secara paksa.
- Di Linux/headless, matikan **Tampilkan Jendela Deteksi** agar tidak mencoba
  membuka GUI.
- Perubahan konfigurasi hanya memengaruhi proses berikutnya; konfigurasi dibaca
  ulang setiap kali **START INSPECTION** ditekan.
- Endpoint start menerima override konfigurasi di body (`{ "config": { ... } }`)
  sehingga pengaturan yang belum disimpan tetap dapat dipakai untuk sesi
  berjalan.
- Tombol **START** dinonaktifkan saat proses aktif; bridge mengembalikan `409`
  bila start dipanggil dua kali.

---

## H. Spesifikasi MQTT dan API

### H.1 MQTT

| Item | Nilai aktual |
| --- | --- |
| Broker | Ditentukan `mqtt_broker` (default kode `192.168.232.196`; `vision_config.json` repo `localhost`) |
| Port | `1883` |
| Topik publish Edge | `vision/botol/count` |
| Topik subscribe Bridge | `vision/+/count` (default) |
| QoS publish | `1` |
| Retain | Tidak di-set (default `false`) |
| Frekuensi | Satu pesan per botol yang selesai divonis, bukan periodik |
| Format | JSON UTF-8 |

#### H.1.1 Contoh payload

Payload berikut dihasilkan oleh `mqtt_payload()` dan `finalize()` pada
`count_openvino_v2_quality.py`:

```json
{
  "device_id": "cam_01",
  "total_count": 120,
  "in_count": 0,
  "out_count": 120,
  "good_count": 117,
  "notgood_count": 3,
  "verdict": "GOOD",
  "bottle_id": 120,
  "rate_per_min": 42.5,
  "fps": 29.87,
  "latency_ms": 21.4,
  "timestamp": "2026-12-10T14:03:27.123+07:00"
}
```

Contoh botol NOTGOOD:

```json
{
  "device_id": "cam_01",
  "total_count": 121,
  "in_count": 0,
  "out_count": 121,
  "good_count": 117,
  "notgood_count": 4,
  "verdict": "NOTGOOD",
  "bottle_id": 121,
  "rate_per_min": 43.1,
  "fps": 29.75,
  "latency_ms": 22.0,
  "timestamp": "2026-12-10T14:03:29.456+07:00",
  "snapshot_b64": "<base64 JPEG, ±22 ribu karakter>",
  "snapshot_name": "ng_0004_id121_20261210_140329_456.jpg"
}
```

`snapshot_b64` hanya dikirim Edge → bridge dan **tidak disimpan**. Bridge
menyimpannya sebagai file lalu menggantinya dengan `snapshot_url`; isi base64
tidak pernah masuk `data_log.json`, database, atau dashboard. Matikan dengan
`--no-ng-payload` (foto lokal tetap disimpan).

#### H.1.2 Field payload

| Field | Tipe Python | Makna |
| --- | --- | --- |
| `device_id` | string | ID perangkat dari `--device-id` (default `cam_01`). |
| `total_count` | integer | Total botol yang sudah dihitung pada sesi Edge saat event dipublikasikan. |
| `in_count` | integer | Jumlah botol arah masuk yang dihitung. |
| `out_count` | integer | Jumlah botol arah keluar yang dihitung. |
| `good_count` | integer | Jumlah kumulatif botol GOOD pada sesi. |
| `notgood_count` | integer | Jumlah kumulatif botol NOTGOOD pada sesi. |
| `verdict` | string | Vonis botol ini: `GOOD`, `NOTGOOD`, atau `UNKNOWN`. |
| `bottle_id` | integer | ID track botol yang melewati garis. |
| `rate_per_min` | float | Laju botol dalam 60 detik terakhir, dua desimal. |
| `fps` | float | FPS pemrosesan yang dihaluskan, dua desimal. |
| `latency_ms` | float | Latensi inferensi rata-rata yang dihaluskan, dua desimal. |
| `timestamp` | string | Waktu WIB (UTC+7) dalam ISO 8601. Dari `finalize()` memakai presisi milidetik; dari `mqtt_payload()` tanpa timestamp memakai presisi detik. |
| `snapshot_b64` | string | Opsional, **hanya vonis NOTGOOD**. JPEG base64 hasil `encode_thumb_b64()` (lebar maksimum 480 px, kualitas 70). Tidak ada pada payload GOOD dan tidak disimpan bridge. |
| `snapshot_name` | string | Opsional, nama file foto lokal Edge; hanya informatif. Bridge tetap membuat nama sendiri. |

Catatan:

- `good_count` dan `notgood_count` adalah **nilai kumulatif sesi**, bukan jumlah
  pada event tersebut.
- Bila mode kualitas tidak aktif, `verdict` bernilai `"UNKNOWN"` dan kedua
  counter kualitas tetap `0`.
- `total_count` adalah total masuk + keluar yang dihitung, bergantung pada
  `direction`. Dengan `direction: "out"`, `in_count` dapat tetap `0`.
- `bottle_id` berasal dari tracker dan dapat berubah bila track dihapus lalu
  dibuat ulang.
- Timestamp Edge memakai offset `+07:00`. Bridge mengubahnya menjadi ISO UTC
  (`Z`) saat menyimpan dan menyajikan data.

#### H.1.3 Field alternatif yang diterima bridge

Bridge menormalisasi payload dari publisher lain. Field utama dan alias yang
diterima:

| Field normalisasi | Alias yang diterima |
| --- | --- |
| `device_id` | `counter_id`, `device`, `camera_id`; fallback segmen kedua topik |
| `total_count` | `total`, `total_passed`, `count`; atau turunan `good_count + notgood_count` |
| `in_count` | `in`, `in_total`, `count_in` |
| `out_count` | `out`, `out_total`, `count_out` |
| `good_count` | `good`, `good_total`, `ok_count` |
| `notgood_count` | `notgood`, `not_good`, `ng_count`, `bad_count`, `defect_count`, `reject_count` |
| `verdict` | `status`, `quality`, `label`, `result` |
| `bottle_id` | `id`, `track_id`, `object_id` |
| `rate_per_min` | `ppm`, `rate`, `bpm` |
| `fps` | `fps` |
| `latency_ms` | `latency`, `inference_ms`, `infer_ms` |
| `session_id` | `session` |
| `timestamp` | `time`, `ts`, `datetime`, `created_at` |

Payload tanpa `total_count` yang valid (dan tanpa pasangan good/notgood)
diabaikan. `total_count` negatif juga diabaikan.

#### H.1.4 Reconnect, queue, dan penanganan pengiriman

#### Edge Vision (`paho-mqtt`)

- Menggunakan `connect_async()` dan `loop_start()`, sehingga loop kamera tidak
  menunggu broker.
- `reconnect_delay_set(min_delay=1, max_delay=30)`.
- Keepalive `60` detik.
- Payload masuk `queue.Queue(maxsize=200)`.
- Worker menunggu koneksi tanpa memblokir pipeline.
- Bila antrean penuh, payload tertua dibuang agar memori tetap kecil.
- Saat `close()`, program memberi kesempatan maksimum 1,5 detik untuk mengirim
  antrean yang tersisa.
- Tidak ada persistensi antrean ke disk; payload yang belum terkirim dapat
  hilang saat proses berhenti.
- Bila `mqtt_broker` kosong, MQTT dinonaktifkan dan hanya counter lokal yang
  berjalan.

#### Bridge (`mqtt` npm)

- `reconnectPeriod: 5000` (mencoba reconnect setiap 5 detik).
- `connectTimeout: 10000`.
- Subscribe ulang pada setiap event `connect`.
- `subscribe(MQTT_TOPIC)` dipanggil tanpa opsi QoS, sehingga QoS subscription
  mengikuti default library (`0`).
- Event `close` mengirim SSE `status` dengan `mqtt_connected: false`; event
  `connect` mengirim `status` dengan `mqtt_connected: true`.

### H.2 REST API

Semua endpoint dilayani oleh `bridge/bridge.js` pada port `PORT` (default
`3001`). Tidak ada autentikasi.

#### H.2.1 Inventaris endpoint

| Method | Path | Fungsi | Query/path | Format respons |
| --- | --- | --- | --- | --- |
| `GET` | `/` | Health check dan daftar endpoint | — | JSON |
| `GET` | `/api/logs` | Daftar log terbaru | `device`, `limit`, `verdict` | JSON array |
| `POST` | `/api/logs` | Alias reset data | `device` | JSON |
| `DELETE` | `/api/logs` | Alias reset data | `device` | JSON |
| `GET` | `/api/summary` | Ringkasan produksi, tren, perangkat | `device`, `minutes`, `limit` | JSON object |
| `GET` | `/api/stats` | Alias `/api/summary` | `device`, `minutes`, `limit` | JSON object |
| `GET` | `/api/stream` | Server-Sent Events | — | `text/event-stream` |
| `GET` | `/api/export` | Unduh CSV | `device`, `limit` | `text/csv` |
| `GET` | `/snapshots/<file>.jpg` | Sajikan foto NOTGOOD yang disimpan bridge | — (path file) | `image/jpeg` |
| `POST` | `/api/session/start` | Mulai sesi/shift baru dan arsipkan sesi lama | — (body JSON `{ session_id }`) | JSON object |
| `GET` | `/api/system/config` | Baca `vision_config.json`, status proses, PID, dan 50 log terakhir | — | JSON object |
| `POST` | `/api/system/config` | Validasi dan simpan parameter ke `vision_config.json` | — (body JSON parameter) | JSON object |
| `POST` | `/api/system/start` | Jalankan `count_openvino_v2_quality.py` | — (body opsional `{ config }`) | JSON object; `409` bila sudah aktif |
| `POST` | `/api/system/stop` | Hentikan proses Edge AI dan child process | — | JSON object |
| `POST` | `/api/reset` | Hapus data | `device` | JSON |
| `DELETE` | `/api/reset` | Hapus data | `device` | JSON |
| `OPTIONS` | semua path | Preflight CORS | — | `204`, tanpa body |
| lainnya | — | Tidak ditemukan | — | JSON `404` |

#### H.2.2 `GET /`

Contoh:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/"
```

Respons:

```json
{
  "status": "Bridge API is running",
  "port": 3001,
  "useDatabase": false,
  "mqtt": {
    "connected": true,
    "url": "mqtt://localhost:1883",
    "topic": "vision/+/count"
  },
  "endpoints": [
    "GET /api/logs",
    "GET /api/summary",
    "GET /api/stream (SSE)",
    "GET /api/export (CSV)",
    "POST /api/reset",
    "POST /api/session/start"
  ]
}
```

#### H.2.3 `GET /api/logs`

Parameter query:

| Parameter | Default | Keterangan |
| --- | --- | --- |
| `device` | semua | Filter `device_id`. Nilai `all` juga berarti semua. |
| `limit` | `MAX_BUFFER_ENTRIES` (5000) | Jumlah maksimum entri, dibatasi 1 sampai `MAX_BUFFER_ENTRIES`. |
| `verdict` | semua | Hanya `GOOD` atau `NOTGOOD` yang diterapkan sebagai filter. Nilai lain diabaikan. |

Respons berupa array dengan urutan **kronologis lama → baru**, berisi `limit`
entri terakhir.

Contoh:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/api/logs?device=cam_01&limit=2&verdict=NOTGOOD" `
  | ConvertTo-Json -Depth 5
```

Contoh respons:

```json
[
  {
    "device_id": "cam_01",
    "total_count": 121,
    "in_count": 0,
    "out_count": 121,
    "good_count": 117,
    "notgood_count": 4,
    "verdict": "NOTGOOD",
    "bottle_id": "121",
    "rate_per_min": 43.1,
    "fps": 29.75,
    "latency_ms": 22,
    "session_id": "SHIFT_1",
    "timestamp": "2026-12-10T07:03:29.456Z"
  }
]
```

Catatan tipe:

- `bottle_id` dinormalisasi menjadi string oleh bridge.
- `timestamp` disajikan dalam ISO UTC.
- Field yang tidak tersedia bernilai `null`.
- `in_count`/`out_count` dapat `null` bila publisher tidak mengirimnya.

#### H.2.4 `GET /api/summary` dan `GET /api/stats`

Parameter query:

| Parameter | Default | Keterangan |
| --- | --- | --- |
| `device` | `auto` | Kosong/`auto`: perangkat paling baru aktif. `all`: agregasi semua perangkat. Nilai lain: device tertentu. |
| `minutes` | `30` | Jumlah menit tren. Dibatasi 1–180 di `buildTrend()`. |
| `limit` | `100` | Jumlah `recent_logs`. Dibatasi 1–500. |

Perilaku `totals`:

- Mode perangkat tunggal: nilai diambil dari entri terbaru perangkat tersebut
  (counter kumulatif), bukan penjumlahan seluruh baris.
- Mode `all`: `total_count` adalah jumlah nilai terbaru tiap perangkat; rate
  dijumlahkan; FPS dan latensi dirata-rata.
- `yield_rate = good_count / (good_count + notgood_count) × 100`.
- `defect_rate = notgood_count / (good_count + notgood_count) × 100`.
- Bila payload tidak membawa agregat kualitas, bridge menghitung fallback dari
  `verdict` per entri.
- `rate_per_min` memakai nilai terbaru; bila tidak ada, dihitung dari delta
  `total_count` dalam 60 detik.

Contoh:

```powershell
Invoke-RestMethod -Uri "http://localhost:3001/api/summary?device=cam_01&minutes=30&limit=50" `
  | ConvertTo-Json -Depth 8
```

Contoh respons (diringkas; `latest_log` dan `recent_logs` berisi objek entri
lengkap):

```json
{
  "generated_at": "2026-12-10T07:05:00.000Z",
  "server_time": "2026-12-10T07:05:00.000Z",
  "session_id": "SHIFT_1",
  "uptime_seconds": 3600,
  "mqtt": {
    "connected": true,
    "url": "mqtt://localhost:1883",
    "topic": "vision/+/count",
    "last_message_at": "2026-12-10T07:04:58.000Z"
  },
  "storage": {
    "mode": "json",
    "entries": 245,
    "max_entries": 5000,
    "log_file": "data_log.json"
  },
  "scope": {
    "mode": "device",
    "device_id": "cam_01"
  },
  "device_count": 1,
  "totals": {
    "total_count": 121,
    "in_count": 0,
    "out_count": 121,
    "good_count": 117,
    "notgood_count": 4,
    "yield_rate": 96.7,
    "defect_rate": 3.3,
    "rate_per_min": 43.1,
    "fps": 29.75,
    "latency_ms": 22,
    "last_verdict": "NOTGOOD",
    "last_bottle_id": "121"
  },
  "system_rate_per_min": null,
  "devices": [
    {
      "device_id": "cam_01",
      "total_count": 121,
      "in_count": 0,
      "out_count": 121,
      "good_count": 117,
      "notgood_count": 4,
      "yield_rate": 96.7,
      "defect_rate": 3.3,
      "rate_per_min": 43.1,
      "fps": 29.75,
      "latency_ms": 22,
      "last_verdict": "NOTGOOD",
      "last_bottle_id": "121",
      "session_id": "SHIFT_1",
      "first_seen": "2026-12-10T06:00:00.000Z",
      "last_seen": "2026-12-10T07:04:58.000Z",
      "entries": 121
    }
  ],
  "trend": [
    {
      "minute": "2026-12-10T07:04:00.000Z",
      "total": 12,
      "good": 11,
      "notgood": 1
    }
  ],
  "latest_log": {
    "device_id": "cam_01",
    "total_count": 121,
    "verdict": "NOTGOOD",
    "timestamp": "2026-12-10T07:04:58.000Z"
  },
  "recent_logs": [
    {
      "device_id": "cam_01",
      "total_count": 121,
      "verdict": "NOTGOOD",
      "timestamp": "2026-12-10T07:04:58.000Z"
    }
  ]
}
```

Detail field penting:

| Field | Makna |
| --- | --- |
| `generated_at`, `server_time` | Waktu respons dibuat. |
| `session_id` | ID sesi/shift aktif di bridge saat ringkasan dibuat. |
| `uptime_seconds` | Lama bridge berjalan. |
| `mqtt.connected` | Status koneksi bridge ke broker. |
| `mqtt.last_message_at` | Waktu pesan MQTT valid terakhir. |
| `storage.mode` | `json` atau `database`. |
| `storage.entries` | Jumlah entri di buffer in-memory saat ini. |
| `storage.max_entries` | `MAX_BUFFER_ENTRIES`. |
| `storage.log_file` | Nama file JSON; `null` pada mode database. |
| `scope.mode` | `primary`, `device`, atau `all`. |
| `device_count` | Jumlah perangkat yang memiliki data di buffer. |
| `totals` | Ringkasan nilai terbaru/agregat. |
| `system_rate_per_min` | Khusus mode `all`; rate agregat sistem. |
| `devices` | Statistik per perangkat, diurutkan dari `last_seen` terbaru. |
| `trend` | Bucket per menit; `total`, `good`, `notgood` adalah delta kumulatif. |
| `latest_log` | Entri terbaru dalam scope, atau `null`. |
| `recent_logs` | Maksimum `limit` entri terbaru, urutan **baru → lama**. |

`trend` selalu berisi sejumlah `minutes` bucket, termasuk bucket kosong bernilai
nol. Bucket diselaraskan ke awal menit UTC.

#### H.2.5 `GET /api/stream` (SSE)

Header respons:

```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

Bridge langsung mengirim:

```text
retry: 3000
```

lalu event `hello`:

```text
event: hello
data: {"server_time":"2026-12-10T07:05:00.000Z","mqtt_connected":true}
```

Event yang tersedia:

| Event | Payload | Kapan dikirim |
| --- | --- | --- |
| `hello` | `{ server_time, mqtt_connected }` | Segera setelah klien terhubung. |
| `update` | `{ entry }` | Setiap payload MQTT valid diterima dan disimpan. |
| `status` | `{ mqtt_connected }` | Saat koneksi MQTT terbentuk atau tertutup. |
| `reset` | `{ cleared, scope, server_time }` | Setelah reset data berhasil. |
| `session_change` | `{ session_id, server_time }` | Setelah sesi/shift baru dimulai lewat `POST /api/session/start`. |
| `system_status` | `{ status, pid, code?, signal?, error? }` | Saat proses Edge AI yang dijalankan bridge mulai RUNNING atau berhenti. |
| `system_log` | `{ line, server_time }` | Untuk setiap baris stdout/stderr proses Edge AI. |
| `system_config` | `{ config, server_time }` | Setelah `POST /api/system/config` menyimpan `vision_config.json`. |

Heartbeat berupa komentar SSE setiap 20 detik:

```text
: ping
```

Contoh `update`:

```text
event: update
data: {"entry":{"device_id":"cam_01","total_count":121,"verdict":"NOTGOOD","timestamp":"2026-12-10T07:04:58.000Z"}}

```

Cara frontend mengonsumsi:

- `new EventSource(STREAM_URL)` dengan
  `STREAM_URL = ${API_BASE_URL}/api/stream`.
- `onopen` mengubah status menjadi `Live`.
- `onerror` mengubah status menjadi `Polling`/tidak live; EventSource mencoba
  reconnect.
- Listener `update`, `reset`, `status`, dan `session_change` memicu
  `fetchSummary()` setelah debounce 250 ms. Khusus `session_change`, dashboard
  lebih dahulu memperbarui `session_id` aktif dan mengosongkan KPI/tren/log sesi
  lama.
- Polling `GET /api/summary` tetap berjalan setiap 5 detik sebagai fallback.
- Event `hello` tidak didaftarkan secara eksplisit oleh `App.jsx`, tetapi
  koneksi tetap ditandai live melalui `onopen`.

Uji SSE:

```powershell
curl.exe -N "http://localhost:3001/api/stream"
```

#### H.2.6 `GET /api/export` (CSV)

Parameter:

| Parameter | Default | Keterangan |
| --- | --- | --- |
| `device` | semua | Filter `device_id`; `all` juga berarti semua. |
| `limit` | `MAX_BUFFER_ENTRIES` (5000) | Maksimum baris, dibatasi 1–`MAX_BUFFER_ENTRIES`. |

Perilaku:

- Data diurutkan kronologis lalu diambil `limit` terakhir.
- File memakai BOM UTF-8 (`\uFEFF`) agar kompatibel dengan Excel.
- Pemisah kolom koma, akhir baris `CRLF`.
- Nama unduhan: `production_logs_<YYYYMMDD-HHMMSS>.csv`.
- Header CSV:

```text
timestamp,device_id,bottle_id,total_count,in_count,out_count,good_count,notgood_count,verdict,rate_per_min,fps,latency_ms,session_id
```

Contoh:

```powershell
Invoke-WebRequest -Uri "http://localhost:3001/api/export?device=cam_01&limit=5000" `
  -OutFile ".\production_logs.csv"
```

#### H.2.7 `POST`/`DELETE /api/reset` dan reset via `/api/logs`

Parameter:

| Parameter | Default | Keterangan |
| --- | --- | --- |
| `device` | semua | Bila diisi dan bukan `all`, hanya data perangkat tersebut yang dihapus. |

Perilaku mode JSON:

- Reset **semua** perangkat: bila buffer berisi data, membuat
  `data_log.backup-<timestamp>.json` lebih dahulu, lalu mengosongkan buffer dan
  menulis ulang `data_log.json`.
- Reset **satu perangkat**: tidak membuat backup; hanya menghapus entri
  perangkat tersebut dari buffer dan file.
- Tidak ada undo setelah reset.

Perilaku mode PostgreSQL:

- Reset semua: `TRUNCATE production_logs RESTART IDENTITY`.
- Reset perangkat: `DELETE FROM production_logs WHERE device_id = $1`.
- Tidak ada backup otomatis database.

Respons sukses:

```json
{
  "ok": true,
  "cleared": 245,
  "scope": "all",
  "remaining": 0,
  "server_time": "2026-12-10T07:10:00.000Z"
}
```

Contoh:

```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/reset?device=cam_01"
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/reset"
```

Respons error reset: HTTP `503` dengan
`{ "error": "Gagal reset data", "detail": "..." }`.

#### H.2.8 `POST /api/session/start`

Memulai sesi/shift baru.

Body JSON:

| Field | Default | Keterangan |
| --- | --- | --- |
| `session_id` | `SESSION_<epoch>` | ID sesi baru. Bila tidak diisi, bridge membuat ID otomatis. |

Perilaku:

- Bila buffer berisi data, buffer sesi lama ditulis ke
  `bridge/session_archives/archive_<sesi>_<timestamp>.json`.
- Buffer in-memory dikosongkan sehingga ringkasan, tren, dan log berikutnya
  hanya berisi data sesi baru.
- Mode JSON: `data_log.json` langsung ditulis ulang berisi buffer kosong. Mode
  PostgreSQL tidak menghapus baris `production_logs`, sehingga riwayat shift
  tetap aman di database.
- Sesi aktif diganti dan event SSE `session_change`
  (`{ session_id, server_time }`) disiarkan ke dashboard.
- Memanggil ID yang sama dengan sesi aktif tidak mengubah apa pun; respons tetap
  `200` dengan `session_id` sesi aktif.

Contoh:

```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/session/start" `
  -ContentType "application/json" `
  -Body '{"session_id":"SHIFT_PAGI"}'
```

Respons:

```json
{
  "ok": true,
  "session_id": "SHIFT_PAGI"
}
```

#### H.2.9 Format error umum

```json
{
  "error": "Not Found"
}
```

```json
{
  "error": "Gagal membaca logs",
  "detail": "pesan kesalahan"
}
```

Endpoint yang tidak dikenal mengembalikan `404`. Untuk reset, kegagalan database
mengembalikan `503`; endpoint lain yang gagal mengembalikan `500`.

#### H.2.10 `GET /snapshots/<file>.jpg`

Menyajikan foto NOTGOOD yang disimpan bridge di `bridge/snapshots/`.

- Nama file dibuat bridge (`<epoch_ms>_<seq>_<device>_id<bottle>.jpg`); nama dari
  payload tidak dipakai, sehingga tidak ada path traversal.
- Respons `200` dengan `Content-Type: image/jpeg` dan
  `Cache-Control: public, max-age=86400, immutable`.
- Nama tidak valid atau file tidak ada → `404` JSON.
- `snapshot_url` pada `GET /api/logs` berisi path ini (mis.
  `/snapshots/1797303271746_2_cam_01_id26.jpg`).

---

## I. Troubleshooting Lapangan

### I.1 IP Wi-Fi broker berubah

**Gejala:** Edge Vision menampilkan `[mqtt] auto-connect <IP>:1883`, tetapi
tidak pernah `[mqtt] terhubung`; dashboard tetap kosong.

#### Perbaikan

1. Cek IP laptop Server:

   ```powershell
   Get-NetIPAddress -AddressFamily IPv4 `
     | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } `
     | Select-Object InterfaceAlias, IPAddress
   ```

2. Perbarui `vision_config.json` pada laptop Edge:

   ```json
   {
     "mqtt_broker": "192.168.232.196"
   }
   ```

3. Jika broker dan bridge tidak lagi satu mesin, perbarui juga `MQTT_URL` di
   `bridge/.env`, misalnya:

   ```dotenv
   MQTT_URL=mqtt://192.168.232.196:1883
   ```

4. Restart Edge Vision dan bridge.
5. Verifikasi dari Edge:

   ```powershell
   Test-NetConnection -ComputerName 192.168.232.196 -Port 1883
   ```

6. Tetapkan IP statis atau DHCP reservation untuk laptop Server agar tidak
   berubah lagi.

Catatan: skrip `run_video_test.ps1` dan `run_live_camera.ps1` tidak memiliki
parameter `-MqttBroker`. Ubah `vision_config.json`, atau jalankan Python
langsung dengan `--mqtt-broker`.

### I.2 Port MQTT 1883 terblokir Windows Firewall

**Gejala:** Broker berjalan di Server, tetapi koneksi dari Edge timeout atau
`Test-NetConnection` gagal.

#### Perbaikan (PowerShell Administrator di laptop Server)

```powershell
New-NetFirewallRule -DisplayName "openvino-bottle-qc MQTT 1883" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 1883 -Profile Private
```

Pastikan Mosquitto benar-benar listen:

```powershell
Get-NetTCPConnection -LocalPort 1883 -State Listen
Get-Process mosquitto -ErrorAction SilentlyContinue
```

Uji dari Edge:

```powershell
Test-NetConnection -ComputerName 192.168.232.196 -Port 1883
```

Jika jaringan Windows ditandai `Public`, rule `-Profile Private` tidak berlaku.
Ubah profil jaringan menjadi Private atau buat rule untuk profil yang sesuai.

### I.3 Kamera tidak terdeteksi dan penyesuaian indeks `-Source`

**Gejala:** `Tidak bisa membuka sumber: 0` atau frame hitam.

#### Langkah kamera

1. Pastikan kamera tidak sedang dipakai aplikasi lain (Teams, Zoom, OBS,
   browser).
2. Coba indeks berikutnya:

   ```powershell
   .\run_live_camera.ps1 -Source 1
   .\run_live_camera.ps1 -Source 2
   ```

3. Cek kamera yang terpasang di Windows:

   ```powershell
   Get-PnpDevice -Class Camera,Image -Status OK `
     | Select-Object FriendlyName, Status
   ```

4. Kurangi beban USB: lepas kamera lain, gunakan port USB langsung, atau
   turunkan resolusi:

   ```powershell
   .\run_live_camera.ps1 -Source 0 -Width 640 -Height 480 -Fps 30
   ```

5. Jika memakai stream, pastikan URL dan kredensial benar:

   ```powershell
   .\run_live_camera.ps1 -Source "rtsp://user:pass@192.168.1.50:554/stream1" -NoShow
   ```

6. Jika kamera hanya terbuka dengan backend lain, pilih backend secara eksplisit:

   ```powershell
   .\run_live_camera.ps1 -CamBackend dshow
   .\run_live_camera.ps1 -CamBackend auto
   ```

   Di Windows, skrip Python mengatur `OPENCV_VIDEOIO_MSMF_ENABLE_HW_TRANSFORMS=0`
   sebelum `cv2` diimpor. Backend juga dapat diatur lewat key `cam_backend` di
   `vision_config.json` atau `--cam-backend` pada Python. Aplikasi tidak
   menyediakan fitur enumerasi kamera otomatis.

   > **Catatan Windows:** di beberapa perangkat, backend `msmf` dapat salah
   > memilih kamera internal laptop. Untuk webcam USB eksternal, backend
   > `dshow` lebih direkomendasikan (`.\run_live_camera.ps1 -CamBackend dshow`).

### I.4 Koneksi MQTT terputus atau data tidak masuk

**Gejala:** Edge berjalan, tetapi dashboard tidak bertambah; log bridge tidak
menampilkan `Data masuk`.

#### Periksa berurutan

#### 1. Broker hidup

   ```powershell
   Get-Service mosquitto
   Get-NetTCPConnection -LocalPort 1883 -State Listen
   ```

#### 2. Edge terhubung

   Cari log:

   ```text
   [mqtt] terhubung, topik 'vision/botol/count'
   ```

   Jika hanya muncul `[warn] MQTT terputus`, broker/ jaringan bermasalah.

#### 3. Topik cocok

- Edge publish: `vision/botol/count`
- Bridge subscribe default: `vision/+/count`

   Uji subscriber langsung:

   ```powershell
   mosquitto_sub -h 192.168.232.196 -p 1883 -t "vision/#" -v
   ```

#### 4. Bridge menerima

   Log bridge harus menampilkan:

   ```text
   Terkoneksi ke MQTT Broker
   [Bridge] Subscribe ke topik: vision/+/count
   [Bridge] Data masuk | device: cam_01 | total: ...
   ```

#### 5. Payload valid

   Bridge mengabaikan payload yang bukan JSON atau tanpa `total_count` yang
   valid. Cetak payload dari Edge:

   ```powershell
   .\run_live_camera.ps1 -MqttPrintPayload
   ```

   atau:

   ```powershell
   .\run_video_test.ps1 -Source "D:\video\konveyor.mp4" -MqttPrintPayload
   ```

#### 6. Antrean penuh

   Edge menyimpan maksimum 200 payload. Jika broker mati lama, payload tertua
   dibuang. Setelah broker pulih, data lama tidak lengkap; ini keterbatasan
   desain, bukan kerusakan.

#### 7. MQTT_URL bridge salah

   Jika broker tidak di `localhost`, ubah `bridge/.env` dan restart bridge.

### I.5 Dashboard tidak menerima pembaruan

**Gejala:** Dashboard terbuka, tetapi KPI/tren/log tidak berubah; status
`Offline` atau `Polling`.

#### Periksa

#### 1. Bridge hidup

   ```powershell
   Invoke-RestMethod -Uri "http://localhost:3001/"
   Invoke-RestMethod -Uri "http://localhost:3001/api/summary" `
     | ConvertTo-Json -Depth 4
   ```

#### 2. Data ada di bridge

   ```powershell
   Invoke-RestMethod -Uri "http://localhost:3001/api/logs?limit=5" `
     | ConvertTo-Json -Depth 4
   ```

   Jika kosong, masalah ada di MQTT/Edge, bukan dashboard.

#### 3. URL API dari browser

- Default frontend: `http://localhost:3001`.
- Jika dashboard dibuka dari laptop lain, `localhost` menunjuk ke laptop
  operator. Set `VITE_API_URL` ke IP Server dan restart Vite.

   ```dotenv
   VITE_API_URL=http://192.168.232.196:3001
   ```

#### 4. SSE

   ```powershell
   curl.exe -N "http://192.168.232.196:3001/api/stream"
   ```

   Harus muncul `event: hello` dan heartbeat `: ping`. Jika SSE gagal tetapi API
   jalan, dashboard tetap memakai polling 5 detik dan status berubah menjadi
   `Polling`.

#### 5. CORS/firewall

   Pastikan port `3001` dapat diakses dari browser operator. `CORS_ORIGIN`
   default `*`.

#### 6. Vite host

   Jika dashboard dibuka dari perangkat lain, jalankan:

   ```powershell
   npm run dev -- --host 0.0.0.0
   ```

#### 7. Pilih perangkat/rentang yang benar

   Mode `Auto` memilih perangkat paling baru aktif. Jika data berasal dari
   `device_id` lain, pilih perangkat tersebut atau `Semua perangkat`.

#### 8. Cache browser

   Muat ulang paksa (`Ctrl+F5`) setelah mengubah `VITE_API_URL` atau melakukan
   build ulang.

### I.6 Perilaku tombol Reset Counter

Tombol **Reset** pada dashboard membuka dialog konfirmasi, lalu memanggil
`POST /api/reset` melalui `resetLogs()`.

#### Cakupan reset ditentukan pilihan Device

| Pilihan Device | Query yang dikirim | Dampak |
| --- | --- | --- |
| `Auto (aktif terakhir)` | tanpa `device` | **Semua data** di bridge dihapus. |
| `Semua perangkat` | tanpa `device` | **Semua data** di bridge dihapus. |
| Perangkat tertentu | `?device=<id>` | Hanya data perangkat tersebut yang dihapus. |

#### Dampak berdasarkan mode penyimpanan

- **JSON (`USE_DATABASE=false`):**
  - Reset semua membuat backup `data_log.backup-<timestamp>.json` lebih dahulu
    bila buffer berisi data.
  - Reset satu perangkat **tidak** membuat backup.
  - Buffer in-memory dan `data_log.json` ditulis ulang.
- **PostgreSQL (`USE_DATABASE=true`):**
  - Reset semua menjalankan `TRUNCATE production_logs RESTART IDENTITY`.
  - Reset perangkat menjalankan `DELETE` untuk `device_id` tersebut.
  - Tidak ada backup otomatis.

#### Yang tidak direset

- Reset dashboard **tidak** menghentikan Edge Vision.
- Reset dashboard **tidak** mengosongkan `total_count`, `good_count`, atau
  `notgood_count` di memori Edge Vision.
- Setelah reset, payload berikutnya dari Edge tetap membawa counter kumulatif
  sesi. Akibatnya dashboard dapat langsung menampilkan total yang “melonjak”
  kembali, dan `bottle_id` dapat kembali ke nilai sesi berjalan.
- File sesi Edge (`events.csv`, `summary.txt`, `state.json`, snapshot) **tidak**
  dihapus.
- Snapshot NOTGOOD di laptop Edge **tidak** terhapus.

#### Jika ingin memulai hitungan dari nol

1. Hentikan Edge Vision (`q`, `Esc`, atau `Ctrl+C`).
2. Jalankan ulang Edge Vision; counter sesi dimulai dari nol dan folder sesi
   baru dibuat.
3. Lakukan reset bridge bila data lama juga ingin dihapus.

**Peringatan:** Reset bersifat permanen. Pada mode JSON, backup hanya dibuat
untuk reset penuh; pada mode PostgreSQL tidak ada backup otomatis. Lakukan
ekspor CSV terlebih dahulu bila data masih diperlukan:

```powershell
Invoke-WebRequest -Uri "http://localhost:3001/api/export?limit=5000" `
  -OutFile ".\backup_sebelum_reset.csv"
```

### I.7 Gejala lain dan penyebab umum

| Gejala | Kemungkinan penyebab | Tindakan |
| --- | --- | --- |
| `Kelas 'botol' tidak ada di model` | `metadata.yaml` tidak ada atau nama kelas berbeda | Pastikan model memiliki kelas `botol` dan `label`, atau jalankan Python dengan nama/ID kelas yang benar. |
| Semua botol `NOTGOOD` | Label tidak terdeteksi, margin terlalu kecil, atau `--label-min-frames` terlalu tinggi | Periksa kotak label kuning pada preview; sesuaikan `--label-margin`, `--label-conf`, atau pencahayaan. |
| Hitungan dobel | Garis terlalu dekat, hysteresis kecil, atau `--one-way` tidak aktif | Naikkan `--hyst`, aktifkan `--one-way`, atau atur `--min-hits`. |
| Banyak botol tidak terhitung | Botol keluar frame sebelum `--min-hits`, garis salah, atau ROI terlalu sempit | Turunkan `--min-hits`, periksa `--line`/`--roi`, gunakan `--pick-line`. |
| FPS rendah | Resolusi/model terlalu berat, iGPU dipakai bersama | Turunkan `--imgsz` bila model mendukung, gunakan `--device GPU`, kurangi `--num-requests`, tutup aplikasi GPU lain. |
| `preprocessing-in-model gagal` | Model/versi OpenVINO tidak mendukung preprocessing tersebut | Program otomatis memakai preprocessing CPU; performa mungkin lebih rendah. |
| Data hilang setelah restart bridge | Pada mode JSON, buffer hanya menyimpan maksimum 5000 entri dan ditulis ke disk setiap 2 detik | Gunakan PostgreSQL untuk penyimpanan jangka panjang, atau ekspor CSV sebelum restart. |
| `data_log.json korup` | Proses berhenti saat menulis atau file diedit manual | Bridge memindahkan file ke `data_log.json.corrupt-<epoch>` dan mulai kosong; pulihkan dari backup bila ada. |

---

## Ringkasan Perintah Cepat

### Laptop Server

```powershell
# Broker (native)
Start-Service mosquitto

# Broker + database (Docker)
Set-Location "D:\Kerja\openvino-bottle-qc\docker"
docker compose up -d

# Bridge
Set-Location "D:\Kerja\openvino-bottle-qc\bridge"
npm install
npm start

# Dashboard
Set-Location "D:\Kerja\openvino-bottle-qc\dashboard"
npm install
npm run dev -- --host 0.0.0.0
```

### Laptop Edge

```powershell
Set-Location "D:\Kerja\openvino-bottle-qc"
.\venv\Scripts\Activate.ps1

# Uji video
.\run_video_test.ps1 -Source "D:\video\konveyor.mp4"

# Kamera live
.\run_live_camera.ps1 -Source 0
```

### Verifikasi

```powershell
Test-NetConnection -ComputerName 192.168.232.196 -Port 1883
Invoke-RestMethod -Uri "http://192.168.232.196:3001/"
mosquitto_sub -h 192.168.232.196 -p 1883 -t "vision/#" -v
```

---

Dokumen ini disusun berdasarkan audit kode pada repositori openvino-bottle-qc:
`count_openvino_v2_quality.py`, `vision_config.json`, kedua skrip PowerShell,
`bridge/bridge.js`, konfigurasi dashboard, serta file Docker. Perubahan hanya
dilakukan pada `README.md`.
