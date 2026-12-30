require("dotenv").config();

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const mqtt = require("mqtt");
const BRIDGE_STARTED_AT = Date.now();

const PROJECT_ROOT = path.resolve(__dirname, "..");

// ===================== KONFIGURASI (environment variables) =====================
function envBool(value, defaultValue) {
  if (value === undefined || value === null || value === "")
    return defaultValue;
  return ["1", "true", "yes", "on"].includes(
    String(value).trim().toLowerCase(),
  );
}

function envInt(value, defaultValue) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

const USE_DATABASE = envBool(process.env.USE_DATABASE, false);
const API_PORT = envInt(process.env.PORT, 3001);
const MQTT_URL = process.env.MQTT_URL || "mqtt://localhost:1883";
const MQTT_TOPIC = process.env.MQTT_TOPIC || "vision/+/count";
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";

const DB_CONFIG = {
  user: process.env.DB_USER || "admin",
  host: process.env.DB_HOST || "localhost",
  database: process.env.DB_NAME || "pabrik_infus",
  password: process.env.DB_PASSWORD || "password",
  port: envInt(process.env.DB_PORT, 5432),
};

const LOG_FILE = path.join(__dirname, "data_log.json");
const MAX_BUFFER_ENTRIES = envInt(process.env.MAX_BUFFER_ENTRIES, 5000);
const FLUSH_INTERVAL_MS = envInt(process.env.FLUSH_INTERVAL_MS, 2000);

// ===================== FOTO NOTGOOD (snapshot) =====================
// Edge mengirim foto kecil (base64) di payload MQTT. Bridge menyimpannya sebagai file,
// lalu entri log hanya membawa URL-nya (bukan base64) supaya data_log.json tetap ringan.
const SNAPSHOT_DIR = path.join(__dirname, "snapshots");
const SNAPSHOT_MAX_BYTES = envInt(process.env.SNAPSHOT_MAX_BYTES, 300 * 1024);
const SNAPSHOT_KEEP = envInt(process.env.SNAPSHOT_KEEP, 1000);
const SNAPSHOT_URL_RE = /^\/snapshots\/[A-Za-z0-9._-]{1,160}\.jpg$/;
let snapshotSeq = 0;
fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });

function normalizeSnapshotUrl(value) {
  return typeof value === "string" && SNAPSHOT_URL_RE.test(value) ? value : null;
}

function pruneSnapshots() {
  if (snapshotSeq % 25 !== 0) return; // cek berkala saja, bukan tiap foto
  try {
    const files = fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((f) => SNAPSHOT_URL_RE.test(`/snapshots/${f}`))
      .sort(); // nama diawali timestamp -> urut lama..baru
    const excess = files.length - SNAPSHOT_KEEP;
    for (const f of files.slice(0, Math.max(0, excess))) {
      fs.unlinkSync(path.join(SNAPSHOT_DIR, f));
    }
  } catch (err) {
    console.error("[Bridge] Gagal merapikan folder snapshots:", err.message);
  }
}

// Nama file dibuat di sini (bukan dari payload) agar tidak ada path traversal.
function saveSnapshot(b64, deviceId, bottleId) {
  if (typeof b64 !== "string" || !b64) return null;
  if (b64.length > Math.ceil((SNAPSHOT_MAX_BYTES * 4) / 3) + 8) {
    console.warn("[Bridge] Foto NOTGOOD terlalu besar, diabaikan.");
    return null;
  }
  try {
    const buf = Buffer.from(b64, "base64");
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      console.warn("[Bridge] Foto NOTGOOD bukan JPEG valid, diabaikan.");
      return null;
    }
    const safe = (v) => String(v ?? "x").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "x";
    snapshotSeq += 1;
    const name = `${Date.now()}_${snapshotSeq}_${safe(deviceId)}_id${safe(bottleId)}.jpg`;
    fs.writeFileSync(path.join(SNAPSHOT_DIR, name), buf);
    pruneSnapshots();
    return `/snapshots/${name}`;
  } catch (err) {
    console.error("[Bridge] Gagal menyimpan foto NOTGOOD:", err.message);
    return null;
  }
}

function handleSnapshot(res, pathname) {
  if (!SNAPSHOT_URL_RE.test(pathname)) {
    sendJson(res, 404, { error: "Not Found" });
    return;
  }
  fs.readFile(path.join(SNAPSHOT_DIR, path.basename(pathname)), (err, data) => {
    if (err) {
      sendJson(res, 404, { error: "Foto tidak ditemukan" });
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.end(data);
  });
}

// ===================== MANAJEMEN SESI =====================
let currentSessionId = process.env.DEFAULT_SESSION_ID || "SHIFT_1"; // Default sesi awal
const SESSION_BACKUP_DIR = path.join(__dirname, "session_archives");

// Pastikan folder arsip ada
if (!fs.existsSync(SESSION_BACKUP_DIR)) {
  fs.mkdirSync(SESSION_BACKUP_DIR);
}

function startNewSession(newSessionId) {
  if (!newSessionId || newSessionId === currentSessionId) return;

  console.log(
    `[Bridge] Memulai sesi baru: ${newSessionId}. Mengarsipkan sesi lama...`,
  );

  // 1. Simpan buffer saat ini ke file arsip jika tidak kosong
  if (logs.length > 0) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archiveName = `archive_${currentSessionId}_${timestamp}.json`;
    const archivePath = path.join(SESSION_BACKUP_DIR, archiveName);

    try {
      fs.writeFileSync(archivePath, JSON.stringify(logs, null, 2), "utf8");
      console.log(
        `[Bridge] Sesi '${currentSessionId}' diarsipkan ke: ${archiveName}`,
      );
    } catch (err) {
      console.error("[Bridge] Gagal mengarsipkan sesi:", err.message);
    }
  }

  // 2. Reset buffer memori
  logs.splice(0, logs.length);

  // 3. Sinkronkan persistensi lokal tepat setelah arsip selesai ditulis.
  //    Mode JSON: tulis ulang data_log.json dengan buffer kosong.
  //    Mode PostgreSQL: jangan hapus riwayat shift di database.
  if (USE_DATABASE) {
    dirty = false;
  } else {
    saveLogs();
  }

  // 4. Update ID sesi aktif
  currentSessionId = newSessionId;
  console.log(`[Bridge] Sesi aktif sekarang: ${currentSessionId}`);

  // 5. Broadcast ke dashboard bahwa sesi berubah
  broadcast("session_change", {
    session_id: currentSessionId,
    server_time: new Date().toISOString(),
  });
}

// ===================== UTILITAS UMUM =====================
// Ambil nilai pertama yang terisi (0 tetap dianggap valid) dari beberapa nama key.
function pick(raw, ...keys) {
  for (const key of keys) {
    const value = raw[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

function toFiniteNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function toInteger(value) {
  const parsed = toFiniteNumber(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function round(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function safeRate(value) {
  return value === null || value === undefined || !Number.isFinite(value)
    ? null
    : Math.max(0, value);
}

// Batasi panjang string agar aman terhadap kolom VARCHAR di PostgreSQL.
function clip(value, maxLength) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

// ===================== NORMALISASI DATA =====================
// Mengubah epoch (detik / milidetik), Date, maupun string ISO menjadi ISO-8601 yang valid.
function epochToIso(value) {
  // Python time.time() menghasilkan detik (~1.7e9); nilai >= 1e12 dianggap milidetik.
  const milliseconds = Math.abs(value) < 1e12 ? value * 1000 : value;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeTimestamp(value) {
  if (value === undefined || value === null || value === "") {
    return new Date().toISOString();
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? new Date().toISOString()
      : value.toISOString();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return epochToIso(value) || new Date().toISOString();
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return new Date().toISOString();

    // String angka, mis. "1795764685.1596642"
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return epochToIso(Number(trimmed)) || new Date().toISOString();
    }

    const date = new Date(trimmed);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }

  console.warn(
    "[Bridge] Timestamp tidak valid, memakai waktu sekarang:",
    value,
  );
  return new Date().toISOString();
}

// Menyeragamkan berbagai variasi nilai status kualitas menjadi GOOD / NOTGOOD.
function normalizeVerdict(value) {
  if (value === undefined || value === null || value === "") return null;

  const compact = String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");

  if (["GOOD", "OK", "PASS", "PASSED", "BAGUS", "LAYAK"].includes(compact)) {
    return "GOOD";
  }

  if (
    [
      "NOTGOOD",
      "NOTGOODS",
      "NG",
      "BAD",
      "DEFECT",
      "DEFECTIVE",
      "REJECT",
      "REJECTED",
      "CACAT",
      "FAIL",
      "FAILED",
    ].includes(compact)
  ) {
    return "NOTGOOD";
  }

  // Nilai tak dikenal tetap disimpan apa adanya agar informasi tidak hilang.
  return String(value).trim().toUpperCase();
}

// Menyeragamkan payload mentah (termasuk nama field lama / alternatif) menjadi
// skema production_logs yang dipakai seluruh bridge dan dashboard.
function normalizeEntry(raw, topic) {
  if (!raw || typeof raw !== "object") return null;

  const deviceId =
    pick(raw, "device_id", "counter_id", "device", "camera_id") ??
    (topic ? topic.split("/")[1] : "unknown");

  const goodCount = toInteger(
    pick(raw, "good_count", "good", "good_total", "ok_count"),
  );
  const notGoodCount = toInteger(
    pick(
      raw,
      "notgood_count",
      "notgood",
      "not_good",
      "ng_count",
      "bad_count",
      "defect_count",
      "reject_count",
    ),
  );

  let totalCount = toInteger(
    pick(raw, "total_count", "total", "total_passed", "count"),
  );

  // Jika publisher hanya mengirim rincian kualitas, total diturunkan dari GOOD + NOTGOOD.
  if (totalCount === null && goodCount !== null && notGoodCount !== null) {
    totalCount = goodCount + notGoodCount;
  }

  if (totalCount === null) {
    console.warn(
      "[Bridge] Payload tanpa total_count/total/good+notgood yang valid, diabaikan. Topik:",
      topic,
    );
    return null;
  }

  if (totalCount < 0) {
    console.warn("[Bridge] total_count negatif, diabaikan:", totalCount);
    return null;
  }

  return {
    device_id: clip(deviceId, 64),
    total_count: totalCount,
    in_count: toInteger(pick(raw, "in_count", "in", "in_total", "count_in")),
    out_count: toInteger(
      pick(raw, "out_count", "out", "out_total", "count_out"),
    ),
    good_count: goodCount,
    notgood_count: notGoodCount,
    verdict: clip(
      normalizeVerdict(
        pick(raw, "verdict", "status", "quality", "label", "result"),
      ),
      32,
    ),
    bottle_id: clip(pick(raw, "bottle_id", "id", "track_id", "object_id"), 64),
    snapshot_url: normalizeSnapshotUrl(pick(raw, "snapshot_url")),
    rate_per_min: safeRate(
      toFiniteNumber(pick(raw, "rate_per_min", "ppm", "rate", "bpm")),
    ),
    fps: toFiniteNumber(pick(raw, "fps")),
    latency_ms: safeRate(
      toFiniteNumber(
        pick(raw, "latency_ms", "latency", "inference_ms", "infer_ms"),
      ),
    ),
    session_id: clip(currentSessionId, 128),
    timestamp: normalizeTimestamp(
      pick(raw, "timestamp", "time", "ts", "datetime", "created_at"),
    ),
  };
}

// ===================== POSTGRESQL (pg.Pool) =====================
let pool = null;
let dbReady = Promise.resolve();
if (USE_DATABASE) {
  const { Pool } = require("pg");
  pool = new Pool(DB_CONFIG);

  // Error pada idle client tidak boleh membuat proses crash.
  pool.on("error", (err) => {
    console.error("[Bridge] PostgreSQL pool error (idle client):", err.message);
  });
} else {
  console.log(
    "[Bridge] USE_DATABASE=false: mode console + file JSON (tanpa PostgreSQL)",
  );
}

// Migrasi ringan & idempoten: aman dijalankan pada database lama yang belum
// memiliki kolom kualitas/kinerja. Skema acuan tetap docker/init.sql.
async function migrateDatabase() {
  if (!pool) return;

  try {
    await pool.query("SELECT 1");
    console.log("Terkoneksi ke PostgreSQL");
  } catch (err) {
    console.error("Gagal koneksi PostgreSQL awal:", err.message);
    return;
  }

  const statements = [
    `CREATE TABLE IF NOT EXISTS production_logs (
       id SERIAL PRIMARY KEY,
       timestamp TIMESTAMPTZ NOT NULL,
       device_id VARCHAR(64) NOT NULL,
       total_count INTEGER NOT NULL,
       session_id VARCHAR(128),
       fps REAL
     )`,
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS in_count INTEGER",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS out_count INTEGER",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS good_count INTEGER",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS notgood_count INTEGER",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS verdict VARCHAR(32)",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS bottle_id VARCHAR(64)",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS rate_per_min REAL",
    "ALTER TABLE production_logs ADD COLUMN IF NOT EXISTS latency_ms REAL",
    `CREATE INDEX IF NOT EXISTS idx_production_logs_timestamp
       ON production_logs (timestamp DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_production_logs_device
       ON production_logs (device_id, timestamp DESC)`,
  ];

  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.error("[Bridge] Migrasi skema gagal:", err.message);
    }
  }

  await loadLogsFromDatabase();
}

const DB_COLUMNS = [
  "total_count",
  "in_count",
  "out_count",
  "good_count",
  "notgood_count",
  "verdict",
  "bottle_id",
  "rate_per_min",
  "fps",
  "latency_ms",
  "session_id",
  "timestamp",
];

async function insertToDatabase(entry) {
  try {
    await dbReady;
    await pool.query(
      `INSERT INTO production_logs
         (timestamp, device_id, total_count, in_count, out_count, good_count,
          notgood_count, verdict, bottle_id, rate_per_min, fps, latency_ms, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        entry.timestamp,
        entry.device_id,
        entry.total_count,
        entry.in_count,
        entry.out_count,
        entry.good_count,
        entry.notgood_count,
        entry.verdict,
        entry.bottle_id,
        entry.rate_per_min,
        entry.fps,
        entry.latency_ms,
        entry.session_id,
      ],
    );
  } catch (err) {
    console.error("[Bridge] Gagal menyimpan ke PostgreSQL:", err.message);
  }
}

// ===================== BUFFER FILE JSON (mode non-database) =====================
const logs = []; // buffer in-memory, maksimal MAX_BUFFER_ENTRIES entri terbaru
let dirty = false;

function loadExistingLogs() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const raw = fs.readFileSync(LOG_FILE, "utf8").trim();
    if (!raw) return;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      // File korup: simpan sebagai cadangan lalu mulai dengan buffer kosong.
      const backup = `${LOG_FILE}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(LOG_FILE, backup);
        console.error(
          `[Bridge] data_log.json korup (${parseErr.message}), dipindahkan ke ${path.basename(backup)}`,
        );
      } catch (renameErr) {
        console.error(
          "[Bridge] data_log.json korup dan gagal dipindahkan:",
          renameErr.message,
        );
      }
      return;
    }

    if (!Array.isArray(parsed)) {
      console.error("[Bridge] data_log.json bukan array, isi file diabaikan.");
      return;
    }

    for (const item of parsed) {
      try {
        const entry = normalizeEntry(item);
        if (entry) logs.push(entry);
      } catch (err) {
        // Satu baris rusak tidak boleh menggagalkan seluruh riwayat.
        console.warn("[Bridge] Entri lama tidak valid, dilewati:", err.message);
      }
    }

    const overflow = logs.length - MAX_BUFFER_ENTRIES;
    if (overflow > 0) logs.splice(0, overflow);

    console.log(`[Bridge] Memuat ${logs.length} entri lama dari data_log.json`);
  } catch (err) {
    console.error("[Bridge] Gagal memuat data_log.json:", err.message);
  }
}

function pushLog(entry) {
  logs.push(entry);
  const overflow = logs.length - MAX_BUFFER_ENTRIES;
  if (overflow > 0) logs.splice(0, overflow);
  dirty = true;
}

// Atomic write: tulis ke .tmp lalu rename agar file tidak pernah setengah jadi.
function saveLogs() {
  try {
    const tmpFile = `${LOG_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(logs, null, 2), "utf8");
    fs.renameSync(tmpFile, LOG_FILE);
    dirty = false;
  } catch (err) {
    console.error("[Bridge] Gagal menulis data_log.json:", err.message);
  }
}

async function loadLogsFromDatabase() {
  try {
    const result = await pool.query(
      `SELECT ${DB_COLUMNS.join(", ")}
       FROM production_logs
       ORDER BY id DESC
       LIMIT $1`,
      [MAX_BUFFER_ENTRIES],
    );

    const loaded = [];
    for (const row of result.rows.reverse()) {
      const entry = normalizeEntry(row);
      if (entry) loaded.push(entry);
    }

    logs.splice(0, logs.length, ...loaded);
    console.log(
      `[Bridge] Memuat ${logs.length} entri dari PostgreSQL ke buffer statistik`,
    );
  } catch (err) {
    console.error("[Bridge] Gagal memuat riwayat PostgreSQL:", err.message);
  }
}

if (!USE_DATABASE) {
  loadExistingLogs();
  setInterval(() => {
    if (dirty) saveLogs();
  }, FLUSH_INTERVAL_MS);
} else {
  dbReady = migrateDatabase();
}

// ===================== STATISTIK & AGREGASI =====================
function sortByTimestamp(entries) {
  return [...entries].sort(
    (a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0),
  );
}

function sumNullable(values) {
  const present = values.filter(
    (v) => v !== null && v !== undefined && Number.isFinite(v),
  );
  return present.length ? present.reduce((acc, v) => acc + v, 0) : null;
}

function avgNullable(values) {
  const present = values.filter(
    (v) => v !== null && v !== undefined && Number.isFinite(v),
  );
  if (!present.length) return null;
  return present.reduce((acc, v) => acc + v, 0) / present.length;
}

function latestValue(list, key) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const value = list[i][key];
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

// Laju botol/menit dari data historis: jumlah kenaikan total_count dalam 60 detik
// terakhir (aman terhadap reset counter karena hanya delta positif yang dihitung).
function computeDerivedRate(deviceEntries) {
  const points = sortByTimestamp(deviceEntries)
    .map((entry) => ({
      t: Date.parse(entry.timestamp),
      total: entry.total_count,
    }))
    .filter((point) => Number.isFinite(point.t));

  if (points.length < 2) return null;
  const latestTs = points[points.length - 1].t;
  const windowStart = latestTs - 60_000;

  let baseline = null;
  const windowPoints = [];
  for (const point of points) {
    if (point.t < windowStart) baseline = point;
    else windowPoints.push(point);
  }

  const series = baseline ? [baseline, ...windowPoints] : windowPoints;
  if (series.length < 2) return null;

  let positiveDelta = 0;
  for (let i = 1; i < series.length; i += 1) {
    const delta = series[i].total - series[i - 1].total;
    if (delta > 0) positiveDelta += delta;
  }

  // Rentang dihitung hanya dari titik di dalam window 60 detik; baseline (di luar
  // window) tetap dipakai untuk menghitung delta pertama tanpa merusak laju.
  const spanMinutes =
    (windowPoints[windowPoints.length - 1].t - windowPoints[0].t) / 60_000;
  if (spanMinutes >= 3 / 60) return safeRate(positiveDelta / spanMinutes);

  // Rentang terlalu pendek (data rapat): pakai jumlah deteksi dalam 60 detik terakhir.
  return safeRate(windowPoints.length);
}

// Laju per entri saat payload tidak menyertakan rate_per_min/ppm. Baseline diambil
// dari entri perangkat yang sama dalam 60 detik terakhir di buffer.
function computeEntryRate(entry) {
  const nowTs = Date.parse(entry.timestamp);
  if (!Number.isFinite(nowTs)) return null;

  let baseline = null;
  let baselineTs = null;
  for (const previous of logs) {
    if (previous.device_id !== entry.device_id) continue;
    const ts = Date.parse(previous.timestamp);
    if (!Number.isFinite(ts) || ts > nowTs || nowTs - ts > 60_000) continue;
    if (baselineTs === null || ts < baselineTs) {
      baseline = previous;
      baselineTs = ts;
    }
  }

  if (!baseline || baselineTs === null) return null;
  const spanMinutes = (nowTs - baselineTs) / 60_000;
  if (spanMinutes < 0.05) return null;

  const delta = entry.total_count - baseline.total_count;
  return delta >= 0 ? safeRate(delta / spanMinutes) : null;
}

function computeDeviceStats(entries, deviceId) {
  const list = sortByTimestamp(
    entries.filter((entry) => entry.device_id === deviceId),
  );
  if (!list.length) return null;

  const latest = list[list.length - 1];

  let goodCount = latestValue(list, "good_count");
  let notGoodCount = latestValue(list, "notgood_count");

  if (goodCount === null && notGoodCount === null) {
    // Fallback: hitung verdict per botol bila publisher tidak mengirim agregat kualitas.
    let good = 0;
    let notGood = 0;
    for (const entry of list) {
      if (entry.verdict === "GOOD") good += 1;
      else if (entry.verdict === "NOTGOOD") notGood += 1;
    }
    goodCount = good || null;
    notGoodCount = notGood || null;
  } else {
    goodCount = goodCount ?? 0;
    notGoodCount = notGoodCount ?? 0;
  }

  const qualityBase =
    goodCount !== null && notGoodCount !== null ? goodCount + notGoodCount : 0;
  const yieldRate = qualityBase > 0 ? (goodCount / qualityBase) * 100 : null;
  const defectRate =
    qualityBase > 0 ? (notGoodCount / qualityBase) * 100 : null;

  return {
    device_id: deviceId,
    total_count: latest.total_count,
    in_count: latestValue(list, "in_count"),
    out_count: latestValue(list, "out_count"),
    good_count: goodCount,
    notgood_count: notGoodCount,
    yield_rate: round(yieldRate),
    defect_rate: round(defectRate),
    rate_per_min: round(
      latestValue(list, "rate_per_min") ?? computeDerivedRate(list),
    ),
    fps: round(latestValue(list, "fps"), 2),
    latency_ms: round(latestValue(list, "latency_ms"), 2),
    last_verdict: latestValue(list, "verdict"),
    last_bottle_id: latestValue(list, "bottle_id"),
    session_id: latestValue(list, "session_id"),
    first_seen: list[0].timestamp,
    last_seen: latest.timestamp,
    entries: list.length,
  };
}

function emptyTotals() {
  return {
    total_count: 0,
    in_count: null,
    out_count: null,
    good_count: null,
    notgood_count: null,
    yield_rate: null,
    defect_rate: null,
    rate_per_min: null,
    fps: null,
    latency_ms: null,
    last_verdict: null,
    last_bottle_id: null,
  };
}

function totalsFromStats(stats) {
  if (!stats) return emptyTotals();
  return {
    total_count: stats.total_count,
    in_count: stats.in_count,
    out_count: stats.out_count,
    good_count: stats.good_count,
    notgood_count: stats.notgood_count,
    yield_rate: stats.yield_rate,
    defect_rate: stats.defect_rate,
    rate_per_min: stats.rate_per_min,
    fps: stats.fps,
    latency_ms: stats.latency_ms,
    last_verdict: stats.last_verdict,
    last_bottle_id: stats.last_bottle_id,
  };
}

function aggregateStats(devicesStats) {
  if (!devicesStats.length) return emptyTotals();

  const totals = emptyTotals();
  totals.total_count = sumNullable(devicesStats.map((d) => d.total_count)) ?? 0;
  totals.in_count = sumNullable(devicesStats.map((d) => d.in_count));
  totals.out_count = sumNullable(devicesStats.map((d) => d.out_count));

  const good = sumNullable(devicesStats.map((d) => d.good_count));
  const notGood = sumNullable(devicesStats.map((d) => d.notgood_count));
  totals.good_count = good;
  totals.notgood_count = notGood;

  const qualityBase = (good ?? 0) + (notGood ?? 0);
  if (qualityBase > 0) {
    totals.yield_rate = round((good / qualityBase) * 100);
    totals.defect_rate = round((notGood / qualityBase) * 100);
  }

  totals.rate_per_min = round(
    sumNullable(devicesStats.map((d) => d.rate_per_min)),
  );
  totals.fps = round(avgNullable(devicesStats.map((d) => d.fps)), 2);
  totals.latency_ms = round(
    avgNullable(devicesStats.map((d) => d.latency_ms)),
    2,
  );
  return totals;
}

function minuteKey(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCSeconds(0, 0);
  return date.toISOString();
}

// Tren per menit: GOOD vs NOTGOOD (delta kumulatif) dan total botol per menit.
function buildTrend(entries, minutes, anchorIso) {
  const safeMinutes = Math.min(Math.max(minutes, 1), 180);
  const anchorTs = Date.parse(anchorIso || "") || Date.now();
  const anchor = new Date(anchorTs);
  anchor.setUTCSeconds(0, 0);
  const cutoff = anchor.getTime() - (safeMinutes - 1) * 60_000;

  const buckets = new Map();
  for (let i = 0; i < safeMinutes; i += 1) {
    const ts = cutoff + i * 60_000;
    buckets.set(new Date(ts).toISOString(), { total: 0, good: 0, notgood: 0 });
  }

  const ordered = sortByTimestamp(entries);
  const previousByDevice = new Map();

  for (const entry of ordered) {
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) continue;

    const previous = previousByDevice.get(entry.device_id) || null;
    let deltaTotal = 0;
    let deltaGood = 0;
    let deltaNotGood = 0;

    if (previous) {
      deltaTotal = Math.max(0, entry.total_count - previous.total_count);

      if (entry.good_count !== null && previous.good_count !== null) {
        deltaGood = Math.max(0, entry.good_count - previous.good_count);
      } else if (entry.verdict === "GOOD") {
        deltaGood = 1;
      }

      if (entry.notgood_count !== null && previous.notgood_count !== null) {
        deltaNotGood = Math.max(
          0,
          entry.notgood_count - previous.notgood_count,
        );
      } else if (entry.verdict === "NOTGOOD") {
        deltaNotGood = 1;
      }
    } else {
      // Entri pertama hanya dipakai sebagai baseline, kecuali ada verdict botol tunggal.
      if (entry.verdict === "GOOD") deltaGood = 1;
      if (entry.verdict === "NOTGOOD") deltaNotGood = 1;
    }

    previousByDevice.set(entry.device_id, entry);

    if (ts < cutoff) continue;

    const timestamp = new Date(ts);
    timestamp.setUTCSeconds(0, 0);
    const bucket = buckets.get(timestamp.toISOString());
    if (!bucket) continue;

    bucket.total += deltaTotal;
    bucket.good += deltaGood;
    bucket.notgood += deltaNotGood;
  }

  return [...buckets.entries()].map(([iso, bucket]) => ({
    minute: iso,
    total: bucket.total,
    good: bucket.good,
    notgood: bucket.notgood,
  }));
}

function buildSummary({ device, minutes, limit }) {
  const sortedDevices = [...new Set(logs.map((entry) => entry.device_id))];

  const devicesStats = sortedDevices
    .map((id) => computeDeviceStats(logs, id))
    .filter(Boolean)
    .sort(
      (a, b) => (Date.parse(b.last_seen) || 0) - (Date.parse(a.last_seen) || 0),
    );

  // "auto" / kosong = pilih perangkat utama (paling baru aktif) secara otomatis.
  const isAuto = !device || device === "auto";
  const knownDevice = device && device !== "all" && !isAuto ? device : null;
  const selectedStats = knownDevice
    ? devicesStats.find((d) => d.device_id === knownDevice) || null
    : devicesStats[0] || null;

  let scopeEntries;
  if (device === "all") {
    scopeEntries = logs;
  } else if (knownDevice) {
    scopeEntries = logs.filter((entry) => entry.device_id === knownDevice);
  } else if (selectedStats) {
    scopeEntries = logs.filter(
      (entry) => entry.device_id === selectedStats.device_id,
    );
  } else {
    scopeEntries = [];
  }

  const scopeEntriesSorted = sortByTimestamp(scopeEntries);
  const latestLog = scopeEntriesSorted[scopeEntriesSorted.length - 1] || null;
  const anchorIso = latestLog ? latestLog.timestamp : new Date().toISOString();

  const totals =
    device === "all"
      ? aggregateStats(devicesStats)
      : totalsFromStats(selectedStats);

  // Laju & performa vision level sistem (tetap informatif saat mode agregat).
  const systemRate =
    device === "all" ? aggregateStats(devicesStats).rate_per_min : null;

  const safeLimit = Math.min(Math.max(limit, 1), 500);

  return {
    generated_at: new Date().toISOString(),
    server_time: new Date().toISOString(),
    session_id: currentSessionId,
    uptime_seconds: Math.round((Date.now() - BRIDGE_STARTED_AT) / 1000),
    mqtt: {
      connected: mqttClient ? mqttClient.connected : false,
      url: MQTT_URL,
      topic: MQTT_TOPIC,
      last_message_at: lastMessageAt,
    },
    storage: {
      mode: USE_DATABASE ? "database" : "json",
      entries: logs.length,
      max_entries: MAX_BUFFER_ENTRIES,
      log_file: USE_DATABASE ? null : path.basename(LOG_FILE),
    },
    scope: {
      mode: device === "all" ? "all" : knownDevice ? "device" : "primary",
      device_id:
        device === "all"
          ? null
          : selectedStats
            ? selectedStats.device_id
            : knownDevice,
    },
    device_count: devicesStats.length,
    totals,
    system_rate_per_min: systemRate,
    devices: devicesStats,
    trend: buildTrend(scopeEntries, minutes, anchorIso),
    latest_log: latestLog,
    recent_logs: scopeEntriesSorted.slice(-safeLimit).reverse(),
  };
}

// ===================== MQTT =====================
let lastMessageAt = null;

const mqttClient = mqtt.connect(MQTT_URL, {
  reconnectPeriod: 5000,
  connectTimeout: 10000,
});

mqttClient.on("connect", () => {
  console.log("Terkoneksi ke MQTT Broker");
  mqttClient.subscribe(MQTT_TOPIC);
  console.log(`[Bridge] Subscribe ke topik: ${MQTT_TOPIC}`);
  broadcast("status", { mqtt_connected: true });
});

mqttClient.on("message", async (topic, message) => {
  let raw;
  try {
    raw = JSON.parse(message.toString());
  } catch (err) {
    console.error(
      `[Bridge] Payload bukan JSON valid dari ${topic}:`,
      err.message,
    );
    return;
  }

  // Foto dikeluarkan dari payload sebelum normalisasi; URL dari publisher tidak dipercaya.
  const snapshotB64 = raw && typeof raw === "object" ? raw.snapshot_b64 : null;
  if (raw && typeof raw === "object") {
    delete raw.snapshot_b64;
    delete raw.snapshot_url;
  }

  const entry = normalizeEntry(raw, topic);
  if (!entry) return;

  if (snapshotB64 && entry.verdict === "NOTGOOD") {
    entry.snapshot_url = saveSnapshot(snapshotB64, entry.device_id, entry.bottle_id);
  }

  lastMessageAt = new Date().toISOString();

  // Hitung laju otomatis bila publisher tidak mengirim rate_per_min/ppm.
  if (entry.rate_per_min === null) {
    entry.rate_per_min = computeEntryRate(entry);
  }

  if (USE_DATABASE) {
    await insertToDatabase(entry);
  }

  pushLog(entry);
  if (!USE_DATABASE) {
    console.log(
      `[Bridge] Data masuk | device: ${entry.device_id} | total: ${entry.total_count} | ` +
        `GOOD: ${entry.good_count ?? "-"} | NOTGOOD: ${entry.notgood_count ?? "-"} | ` +
        `verdict: ${entry.verdict ?? "-"} | buffered (${logs.length}/${MAX_BUFFER_ENTRIES})`,
    );
  }

  broadcast("update", { entry });
});

mqttClient.on("error", (err) => {
  console.error("[Bridge] Error MQTT:", err.message);
});

mqttClient.on("reconnect", () => {
  console.log("[Bridge] Mencoba reconnect ke MQTT Broker...");
});

mqttClient.on("close", () => {
  broadcast("status", { mqtt_connected: false });
});

// ===================== SSE (real-time push ke dashboard) =====================
const sseClients = new Set();

function sendSse(res, event, payload) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (err) {
    sseClients.delete(res);
  }
}

function broadcast(event, payload) {
  for (const client of sseClients) {
    if (client.writableEnded) {
      sseClients.delete(client);
      continue;
    }
    sendSse(client, event, payload);
  }
}

function handleStream(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": CORS_ORIGIN,
  });
  res.write("retry: 3000\n\n");

  sseClients.add(res);
  sendSse(res, "hello", {
    server_time: new Date().toISOString(),
    mqtt_connected: mqttClient.connected,
  });

  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(": ping\n\n");
  }, 20_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
}

// ===================== CSV =====================
const CSV_COLUMNS = [
  ["timestamp", (entry) => entry.timestamp],
  ["device_id", (entry) => entry.device_id],
  ["bottle_id", (entry) => entry.bottle_id],
  ["total_count", (entry) => entry.total_count],
  ["in_count", (entry) => entry.in_count],
  ["out_count", (entry) => entry.out_count],
  ["good_count", (entry) => entry.good_count],
  ["notgood_count", (entry) => entry.notgood_count],
  ["verdict", (entry) => entry.verdict],
  ["rate_per_min", (entry) => entry.rate_per_min],
  ["fps", (entry) => entry.fps],
  ["latency_ms", (entry) => entry.latency_ms],
  ["session_id", (entry) => entry.session_id],
];

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function buildCsv(entries) {
  const header = CSV_COLUMNS.map(([name]) => name).join(",");
  const rows = entries.map((entry) =>
    CSV_COLUMNS.map(([, getter]) => csvCell(getter(entry))).join(","),
  );
  return `\uFEFF${[header, ...rows].join("\r\n")}`;
}

// ===================== WEB HMI: KONTROL EDGE AI =====================
const EDGE_SCRIPT = "count_openvino_v2_quality.py";
const EDGE_LOG_LIMIT = 50;
const VISION_CONFIG_PATH = path.resolve(
  __dirname,
  "..",
  "vision_config.json",
);

// Default operasional dipakai saat vision_config.json belum ada atau key hilang.
const DEFAULT_VISION_CONFIG = {
  source: "botol360p24fps.mp4",
  model: "best2_openvino_model",
  device: "AUTO",
  line: "0.6,0,0.6,1",
  direction: "out",
  verdict_delay: 3,
  mqtt_broker: "localhost",
  mqtt_port: 1883,
  mqtt_topic: "vision/botol/count",
  device_id: "cam_01",
  cam_backend: "msmf",
  show_window: false,
  save_video: false,
  save_raw: false,
  stream_port: 8081,
  conf_low: 0.15,
  diag: false,
  label_ratio: 0,
  label_tail: 0,
};

const VISION_STRING_KEYS = [
  "model",
  "device",
  "line",
  "direction",
  "mqtt_broker",
  "mqtt_topic",
  "device_id",
  "cam_backend",
];
const VISION_NUMBER_KEYS = ["mqtt_port", "verdict_delay", "stream_port"];
// Float (bukan integer) untuk rasio label; label_ratio = 0 artinya guard nonaktif.
const VISION_FLOAT_KEYS = ["label_ratio"];
// Integer opsional; label_tail = 0 artinya seluruh jendela dinilai (perilaku lama).
const VISION_OPTIONAL_INT_KEYS = ["label_tail"];
const VISION_BOOL_KEYS = ["show_window", "save_video", "save_raw", "diag"];
const VISION_REQUIRED_KEYS = [
  "source",
  "model",
  "line",
  "mqtt_topic",
  "device_id",
];

let edgeProcess = null;
let edgeStopFile = null;
let edgeStatus = "STOPPED";
let edgeStreamPort = null;
let edgeLogs = [];
const EDGE_GRACEFUL_STOP_TIMEOUT_MS = 6000;

function removeFileQuietly(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      console.error("[Bridge] Gagal menghapus file sementara:", err.message);
    }
  }
}

function waitForChildExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

function forceStopEdgeChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    if (process.platform === "win32" && child.pid) {
      // taskkill /T /F memastikan child OpenCV/OpenVINO ikut berhenti.
      let killer;
      try {
        killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } catch (err) {
        try {
          child.kill();
        } catch (killErr) {
          console.error("[Bridge] Gagal menghentikan paksa Edge AI:", killErr.message);
        }
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      killer.once("error", () => {
        try {
          child.kill();
        } catch (killErr) {
          console.error("[Bridge] Gagal menghentikan paksa Edge AI:", killErr.message);
        }
        finish();
      });
      killer.once("close", finish);
      const timer = setTimeout(finish, 2000);
    } else {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        console.error("[Bridge] Gagal mengirim SIGKILL:", err.message);
      }
      resolve();
    }
  });
}

function readVisionConfig() {
  const cfg = { ...DEFAULT_VISION_CONFIG };
  try {
    if (!fs.existsSync(VISION_CONFIG_PATH)) return cfg;
    const raw = fs.readFileSync(VISION_CONFIG_PATH, "utf8").trim();
    if (!raw) return cfg;

    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const key of Object.keys(DEFAULT_VISION_CONFIG)) {
        if (parsed[key] !== undefined) cfg[key] = parsed[key];
      }
    }
  } catch (err) {
    console.error(
      "[Bridge] Gagal membaca vision_config.json, memakai default:",
      err.message,
    );
  }
  return cfg;
}

// Validasi tipe data dari frontend lalu gabungkan dengan konfigurasi berjalan.
function normalizeVisionConfig(input, base = DEFAULT_VISION_CONFIG) {
  const source = input && typeof input === "object" && !Array.isArray(input)
    ? input
    : null;
  if (!source) {
    return { error: "Body konfigurasi harus berupa objek JSON" };
  }

  const cfg = { ...DEFAULT_VISION_CONFIG, ...base };

  if (source.source !== undefined) {
    if (typeof source.source === "number") {
      if (!Number.isInteger(source.source) || source.source < 0) {
        return { error: "Parameter 'source' indeks kamera harus bilangan bulat >= 0" };
      }
      cfg.source = String(source.source);
    } else if (typeof source.source === "string") {
      cfg.source = source.source.trim();
    } else {
      return { error: "Parameter 'source' harus berupa teks atau angka indeks kamera" };
    }
  }

  for (const key of VISION_STRING_KEYS) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== "string") {
      return { error: `Parameter '${key}' harus berupa teks` };
    }
    cfg[key] = source[key].trim();
  }

  for (const key of VISION_NUMBER_KEYS) {
    if (source[key] === undefined) continue;
    if (
      typeof source[key] === "boolean" ||
      String(source[key]).trim() === ""
    ) {
      return { error: `Parameter '${key}' harus berupa angka` };
    }
    const value = Number(source[key]);
    if (!Number.isFinite(value)) {
      return { error: `Parameter '${key}' harus berupa angka` };
    }
    cfg[key] = Math.trunc(value);
  }

  // label_ratio: float 0..1 (0/kosong = guard nonaktif); label_tail: integer >= 0 (0 = off).
  for (const key of VISION_FLOAT_KEYS) {
    if (source[key] === undefined) continue;
    if (typeof source[key] === "boolean") {
      return { error: `Parameter '${key}' harus berupa angka (0..1)` };
    }
    const trimmed = String(source[key]).trim();
    if (trimmed === "") {
      cfg[key] = 0; // kosong = nonaktif, kompatibel dengan perilaku lama
      continue;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value)) {
      return { error: `Parameter '${key}' harus berupa angka (0..1)` };
    }
    cfg[key] = value;
  }

  if (source.conf_low !== undefined) {
    if (typeof source.conf_low === "boolean") {
      return { error: "Parameter 'conf_low' harus berupa angka (0.0-1.0)" };
    }
    const trimmed = String(source.conf_low).trim();
    const value = Number(trimmed);
    if (trimmed === "" || !Number.isFinite(value)) {
      return { error: "Parameter 'conf_low' harus berupa angka (0.0-1.0)" };
    }
    if (value < 0 || value > 1) {
      return { error: "Parameter 'conf_low' harus di antara 0.0 dan 1.0" };
    }
    cfg.conf_low = value;
  }

  for (const key of VISION_OPTIONAL_INT_KEYS) {
    if (source[key] === undefined) continue;
    if (typeof source[key] === "boolean") {
      return { error: `Parameter '${key}' harus berupa angka bulat >= 0` };
    }
    const trimmed = String(source[key]).trim();
    if (trimmed === "") {
      cfg[key] = 0; // kosong = nonaktif, kompatibel dengan perilaku lama
      continue;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value)) {
      return { error: `Parameter '${key}' harus berupa angka bulat >= 0` };
    }
    cfg[key] = Math.trunc(value);
  }

  for (const key of VISION_BOOL_KEYS) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== "boolean") {
      return { error: `Parameter '${key}' harus berupa boolean` };
    }
    cfg[key] = source[key];
  }

  if (cfg.mqtt_port < 1 || cfg.mqtt_port > 65535) {
    return { error: "Parameter 'mqtt_port' harus di antara 1 dan 65535" };
  }
  if (cfg.stream_port < 0 || cfg.stream_port > 65535) {
    return {
      error: "Parameter 'stream_port' harus 0 (nonaktif) atau di antara 1 dan 65535",
    };
  }
  if (cfg.verdict_delay < 0) {
    return { error: "Parameter 'verdict_delay' tidak boleh negatif" };
  }
  if (cfg.label_ratio < 0 || cfg.label_ratio > 1) {
    return { error: "Parameter 'label_ratio' harus di antara 0 dan 1" };
  }
  if (
    typeof cfg.conf_low !== "number" ||
    !Number.isFinite(cfg.conf_low) ||
    cfg.conf_low < 0 ||
    cfg.conf_low > 1
  ) {
    return { error: "Parameter 'conf_low' harus di antara 0.0 dan 1.0" };
  }
  if (cfg.label_tail < 0) {
    return { error: "Parameter 'label_tail' tidak boleh negatif" };
  }

  cfg.device = String(cfg.device || "AUTO").toUpperCase();
  if (!["AUTO", "CPU", "GPU", "NPU"].includes(cfg.device)) {
    return { error: "Parameter 'device' harus AUTO, CPU, GPU, atau NPU" };
  }

  cfg.direction = String(cfg.direction || "out").toLowerCase();
  if (!["any", "in", "out"].includes(cfg.direction)) {
    return { error: "Parameter 'direction' harus any, in, atau out" };
  }

  cfg.cam_backend = String(cfg.cam_backend || "msmf").toLowerCase();
  if (!["auto", "msmf", "dshow", "any"].includes(cfg.cam_backend)) {
    return { error: "Parameter 'cam_backend' harus auto, msmf, dshow, atau any" };
  }

  cfg.source = String(cfg.source ?? "").trim();
  const lineParts = String(cfg.line || "")
    .split(",")
    .map((part) => Number(part.trim()));
  if (
    lineParts.length !== 4 ||
    lineParts.some((value) => !Number.isFinite(value))
  ) {
    return { error: "Parameter 'line' harus berisi 4 angka: x1,y1,x2,y2" };
  }

  for (const key of VISION_REQUIRED_KEYS) {
    if (!String(cfg[key] ?? "").trim()) {
      return { error: `Parameter '${key}' tidak boleh kosong` };
    }
  }

  return { config: cfg };
}

function writeVisionConfig(cfg) {
  const tmpFile = `${VISION_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(cfg, null, 2), "utf8");
  fs.renameSync(tmpFile, VISION_CONFIG_PATH);
}

function pushEdgeLog(line) {
  const text = String(line ?? "").replace(/\r$/, "");
  if (!text.trim()) return;
  edgeLogs.push(text);
  if (edgeLogs.length > EDGE_LOG_LIMIT) {
    edgeLogs.splice(0, edgeLogs.length - EDGE_LOG_LIMIT);
  }
  broadcast("system_log", { line: text, server_time: new Date().toISOString() });
}

// stdout/stderr Python tidak selalu berakhir tepat per baris; buffer sisa potongan.
function pipeEdgeStream(stream) {
  if (!stream) return;
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) pushEdgeLog(line);
  });
  stream.on("end", () => {
    if (buffer) pushEdgeLog(buffer);
    buffer = "";
  });
}

// Path Python cross-platform: venv Windows/Linux, fallback ke interpreter sistem.
function resolvePythonPath() {
  const candidates =
    process.platform === "win32"
      ? [
          path.resolve(__dirname, "..", "venv", "Scripts", "python.exe"),
          path.resolve(__dirname, "..", ".venv", "Scripts", "python.exe"),
        ]
      : [
          path.resolve(__dirname, "..", "venv", "bin", "python"),
          path.resolve(__dirname, "..", ".venv", "bin", "python"),
        ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return process.platform === "win32" ? "python" : "python3";
}

function buildEdgeArgs(cfg) {
  const args = [
    EDGE_SCRIPT,
    "--model",
    cfg.model,
    "--source",
    cfg.source,
    "--cam-backend",
    cfg.cam_backend || "msmf",
    "--device",
    cfg.device,
    "--bottle-class",
    "botol",
    "--label-class",
    "label",
    "--one-way",
    "--line",
    cfg.line,
    "--direction",
    cfg.direction,
    "--verdict-delay",
    String(cfg.verdict_delay),
    "--mqtt-broker",
    cfg.mqtt_broker,
    "--mqtt-port",
    String(cfg.mqtt_port),
    "--mqtt-topic",
    cfg.mqtt_topic,
    "--device-id",
    cfg.device_id,
    "--stream-port",
    String(cfg.stream_port ?? DEFAULT_VISION_CONFIG.stream_port),
    "--conf-low",
    String(cfg.conf_low ?? DEFAULT_VISION_CONFIG.conf_low),
  ];

  if (cfg.show_window) args.push("--show");
  if (cfg.save_video) args.push("--save");
  if (cfg.save_raw) args.push("--save-raw");
  if (cfg.diag) args.push("--diag");

  // Guard rasio label (0 = nonaktif) & evaluasi frame dekat garis (0 = seluruh jendela).
  if (Number(cfg.label_ratio) > 0) {
    args.push("--label-ratio", String(cfg.label_ratio));
  }
  if (Number(cfg.label_tail) > 0) {
    args.push("--label-tail", String(cfg.label_tail));
  }

  return args;
}

function startEdgeProcess(cfg) {
  const pythonPath = resolvePythonPath();
  const stopFile = path.join(
    os.tmpdir(),
    `openvino-bottle-qc-stop-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}.txt`,
  );
  removeFileQuietly(stopFile);
  const args = buildEdgeArgs(cfg);
  args.push("--stop-file", stopFile);

  edgeLogs = [];
  pushEdgeLog(`[bridge] Menjalankan: ${pythonPath} ${args.join(" ")}`);

  const child = spawn(pythonPath, args, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
    windowsHide: true,
  });

  edgeProcess = child;
  edgeStopFile = stopFile;
  edgeStatus = "RUNNING";
  edgeStreamPort = Number(cfg.stream_port);

  pipeEdgeStream(child.stdout);
  pipeEdgeStream(child.stderr);

  child.on("error", (err) => {
    pushEdgeLog(`[bridge] Gagal menjalankan proses Edge AI: ${err.message}`);
    if (edgeProcess === child) {
      edgeProcess = null;
      edgeStatus = "STOPPED";
    }
    if (edgeStopFile === stopFile) edgeStopFile = null;
    removeFileQuietly(stopFile);
    broadcast("system_status", {
      status: "STOPPED",
      pid: null,
      code: null,
      error: err.message,
    });
  });

  child.on("close", (code, signal) => {
    pushEdgeLog(
      `[bridge] Proses Edge AI berhenti (code=${code ?? "-"}${
        signal ? `, signal=${signal}` : ""
      }).`,
    );
    if (edgeProcess === child) {
      edgeProcess = null;
      edgeStatus = "STOPPED";
    }
    if (edgeStopFile === stopFile) edgeStopFile = null;
    removeFileQuietly(stopFile);
    broadcast("system_status", {
      status: "STOPPED",
      pid: null,
      code,
      signal: signal ?? null,
    });
  });

  // pid baru valid setelah event spawn; jangan siarkan RUNNING untuk spawn gagal.
  child.once("spawn", () => {
    if (edgeProcess === child && edgeStatus === "RUNNING") {
      broadcast("system_status", { status: "RUNNING", pid: child.pid });
    }
  });

  return { child, pythonPath, args };
}

function waitForChildSpawn(child, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (child.pid) {
      resolve(child.pid);
      return;
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
      fn(value);
    };
    const onSpawn = () => finish(resolve, child.pid);
    const onError = (err) => finish(reject, err);
    const timer = setTimeout(() => finish(resolve, child.pid ?? null), timeoutMs);

    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function readJsonBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    let done = false;

    req.on("data", (chunk) => {
      if (done) return;
      body += chunk.toString();
      if (body.length > limitBytes) {
        done = true;
        reject(new Error("Body request terlalu besar"));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (done) return;
      done = true;
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error("Body bukan JSON valid"));
      }
    });

    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function handleGetSystemConfig(res) {
  try {
    sendJson(res, 200, {
      ok: true,
      status: edgeStatus,
      pid: edgeProcess ? edgeProcess.pid ?? null : null,
      recent_logs: edgeLogs.slice(-EDGE_LOG_LIMIT),
      config: readVisionConfig(),
      config_path: VISION_CONFIG_PATH,
      script: EDGE_SCRIPT,
      log_limit: EDGE_LOG_LIMIT,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[Bridge] Gagal membaca konfigurasi sistem:", err.message);
    sendJson(res, 500, {
      error: "Gagal membaca konfigurasi sistem",
      detail: err.message,
    });
  }
}

async function handleSaveSystemConfig(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const input =
    body && typeof body.config === "object" && body.config !== null
      ? body.config
      : body;
  const normalized = normalizeVisionConfig(input, readVisionConfig());
  if (normalized.error) {
    sendJson(res, 400, { error: normalized.error });
    return;
  }

  try {
    writeVisionConfig(normalized.config);
    broadcast("system_config", {
      config: normalized.config,
      server_time: new Date().toISOString(),
    });
    console.log("[Bridge] vision_config.json diperbarui dari Web HMI.");
    sendJson(res, 200, { ok: true, config: normalized.config });
  } catch (err) {
    console.error("[Bridge] Gagal menyimpan vision_config.json:", err.message);
    sendJson(res, 500, {
      error: "Gagal menyimpan konfigurasi",
      detail: err.message,
    });
  }
}

async function handleStartSystem(req, res) {
  if (edgeProcess && edgeStatus === "RUNNING") {
    sendJson(res, 409, {
      ok: false,
      status: edgeStatus,
      pid: edgeProcess.pid ?? null,
      error: "Sistem inspeksi sudah aktif",
    });
    return;
  }

  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const overrides =
    body && typeof body.config === "object" && body.config !== null
      ? body.config
      : body;
  const normalized = normalizeVisionConfig(overrides || {}, readVisionConfig());
  if (normalized.error) {
    sendJson(res, 400, { error: normalized.error });
    return;
  }

  let started;
  try {
    started = startEdgeProcess(normalized.config);
  } catch (err) {
    console.error("[Bridge] Gagal spawn Edge AI:", err.message);
    edgeProcess = null;
    edgeStatus = "STOPPED";
    sendJson(res, 500, {
      error: "Gagal menjalankan Edge AI",
      detail: err.message,
    });
    return;
  }

  try {
    const pid = await waitForChildSpawn(started.child);
    sendJson(res, 200, {
      ok: true,
      status: "RUNNING",
      pid: pid ?? null,
      python: started.pythonPath,
      args: started.args,
    });
  } catch (err) {
    sendJson(res, 500, {
      error: "Gagal menjalankan Edge AI",
      detail: err.message,
    });
  }
}

async function handleStopSystem(res) {
  try {
    const child = edgeProcess;

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (edgeStopFile) {
        removeFileQuietly(edgeStopFile);
        edgeStopFile = null;
      }
      edgeProcess = null;
      edgeStatus = "STOPPED";
      sendJson(res, 200, { ok: true, status: "STOPPED", pid: null });
      return;
    }

    const pid = child.pid ?? null;
    const stopFile = edgeStopFile;
    pushEdgeLog("[bridge] Meminta Edge AI berhenti dengan rapi...");

    // Picu graceful stop lewat file sentinel agar Python keluar dari loop normal,
    // melepas VideoWriter (annotated/raw.mp4), lalu menulis summary.txt/state.json.
    let signaled = false;
    if (stopFile) {
      try {
        fs.writeFileSync(stopFile, "stop\n", "utf8");
        signaled = true;
      } catch (err) {
        pushEdgeLog(`[bridge] Gagal menulis stop-file: ${err.message}`);
      }
    }
    if (!signaled) {
      try {
        child.kill(process.platform === "win32" ? undefined : "SIGTERM");
      } catch (err) {
        console.error("[Bridge] Gagal mengirim sinyal stop:", err.message);
      }
    }

    let exited = await waitForChildExit(child, EDGE_GRACEFUL_STOP_TIMEOUT_MS);
    if (!exited) {
      pushEdgeLog(
        `[bridge] Edge AI belum berhenti setelah ${EDGE_GRACEFUL_STOP_TIMEOUT_MS / 1000} detik; menghentikan paksa...`,
      );
      await forceStopEdgeChild(child);
      exited = await waitForChildExit(child, 2000);
    } else {
      pushEdgeLog("[bridge] Edge AI berhenti dengan rapi.");
    }

    if (edgeProcess === child && exited) {
      edgeProcess = null;
      edgeStatus = "STOPPED";
    }
    if (stopFile && edgeStopFile === stopFile) {
      removeFileQuietly(stopFile);
      edgeStopFile = null;
    }

    sendJson(res, 200, {
      ok: true,
      status: "STOPPED",
      pid,
    });
  } catch (err) {
    console.error("[Bridge] Gagal menghentikan Edge AI:", err.message);
    sendJson(res, 500, {
      error: "Gagal menghentikan Edge AI",
      detail: err.message,
    });
  }
}

// ===================== LIVE VIDEO PREVIEW (proxy MJPEG) =====================
// Meneruskan stream MJPEG Edge AI (127.0.0.1:<stream_port>/video_feed) lewat port
// bridge 3001, sehingga remote client tidak butuh aturan firewall tambahan.
function handleVideoFeed(req, res) {
  if (edgeStatus !== "RUNNING" || !edgeProcess) {
    sendJson(res, 503, {
      ok: false,
      error:
        "Edge AI sedang STOPPED â€” jalankan START INSPECTION untuk melihat live preview.",
    });
    return;
  }

  const streamPort = Number(
    edgeStreamPort ?? DEFAULT_VISION_CONFIG.stream_port,
  );

  if (!Number.isFinite(streamPort) || streamPort <= 0) {
    sendJson(res, 503, {
      ok: false,
      error:
        "Live preview nonaktif (stream_port = 0 pada vision_config.json).",
    });
    return;
  }

  let upstream;
  try {
    upstream = http.get(
      {
        host: "127.0.0.1",
        port: streamPort,
        path: "/video_feed",
        headers: { Accept: "multipart/x-mixed-replace" },
      },
      (upstreamRes) => {
        if (upstreamRes.statusCode !== 200) {
          upstreamRes.resume();
          if (!res.headersSent) {
            sendJson(res, 503, {
              ok: false,
              error: `Live preview belum siap (HTTP ${upstreamRes.statusCode}).`,
            });
          } else if (!res.writableEnded) {
            res.end();
          }
          return;
        }

        res.writeHead(200, {
          "Content-Type":
            upstreamRes.headers["content-type"] ||
            "multipart/x-mixed-replace; boundary=frame",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          Pragma: "no-cache",
          Connection: "close",
          "X-Accel-Buffering": "no",
          "Access-Control-Allow-Origin": CORS_ORIGIN,
        });

        upstreamRes.on("error", () => {
          if (!res.writableEnded) res.end();
        });
        upstreamRes.pipe(res);
      },
    );
  } catch (err) {
    sendJson(res, 503, {
      ok: false,
      error: "Live preview belum siap â€” gagal menghubungi stream Edge AI.",
      detail: err.message,
    });
    return;
  }

  upstream.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 503, {
        ok: false,
        error:
          "Live preview belum siap â€” stream MJPEG Edge AI tidak dapat dihubungi.",
        detail: err.message,
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  // Putuskan koneksi ke Edge AI saat browser menutup <img>/tab.
  res.on("close", () => upstream.destroy());
}

// ===================== HTTP API httpServer =====================
function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function handleGetLogs(res, url) {
  try {
    const device = url.searchParams.get("device");
    const limit = Math.min(
      Math.max(envInt(url.searchParams.get("limit"), MAX_BUFFER_ENTRIES), 1),
      MAX_BUFFER_ENTRIES,
    );
    const verdict = (url.searchParams.get("verdict") || "").toUpperCase();

    let scoped = logs;
    if (device && device !== "all") {
      scoped = logs.filter((entry) => entry.device_id === device);
    }
    if (verdict === "GOOD" || verdict === "NOTGOOD") {
      scoped = scoped.filter((entry) => entry.verdict === verdict);
    }

    // Urutan kronologis (lama -> baru) seperti data_log.json.
    sendJson(res, 200, scoped.slice(-limit));
  } catch (err) {
    console.error("[Bridge] Gagal membaca logs:", err.message);
    sendJson(res, 500, { error: "Gagal membaca logs", detail: err.message });
  }
}

function handleSummary(res, url) {
  try {
    const device = url.searchParams.get("device") || undefined;
    const minutes = envInt(url.searchParams.get("minutes"), 30);
    const limit = envInt(url.searchParams.get("limit"), 100);
    sendJson(res, 200, buildSummary({ device, minutes, limit }));
  } catch (err) {
    console.error("[Bridge] Gagal membuat ringkasan:", err.message);
    sendJson(res, 500, {
      error: "Gagal membuat ringkasan",
      detail: err.message,
    });
  }
}

function handleExport(res, url) {
  try {
    const device = url.searchParams.get("device");
    const limit = Math.min(
      Math.max(envInt(url.searchParams.get("limit"), MAX_BUFFER_ENTRIES), 1),
      MAX_BUFFER_ENTRIES,
    );

    const scoped = sortByTimestamp(
      device && device !== "all"
        ? logs.filter((entry) => entry.device_id === device)
        : logs,
    ).slice(-limit);

    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\..+$/, "")
      .replace("T", "-");

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="production_logs_${stamp}.csv"`,
    );
    res.end(buildCsv(scoped));
  } catch (err) {
    console.error("[Bridge] Gagal export CSV:", err.message);
    sendJson(res, 500, { error: "Gagal export CSV", detail: err.message });
  }
}

async function handleReset(res, url) {
  try {
    const device = url.searchParams.get("device");
    const scopedDevice = device && device !== "all" ? device : null;

    let cleared = 0;

    if (USE_DATABASE && pool) {
      if (scopedDevice) {
        const result = await pool.query(
          "DELETE FROM production_logs WHERE device_id = $1",
          [scopedDevice],
        );
        cleared = result.rowCount || 0;
      } else {
        await pool.query("TRUNCATE production_logs RESTART IDENTITY");
        cleared = logs.length;
      }
    } else {
      // Cadangkan seluruh file sebelum reset penuh agar data tidak hilang permanen.
      if (!scopedDevice && logs.length) {
        try {
          const backup = path.join(
            __dirname,
            `data_log.backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
          );
          fs.writeFileSync(backup, JSON.stringify(logs, null, 2), "utf8");
          console.log(
            `[Bridge] Backup sebelum reset: ${path.basename(backup)}`,
          );
        } catch (backupErr) {
          console.error(
            "[Bridge] Gagal membuat backup sebelum reset:",
            backupErr.message,
          );
        }
      }
      cleared = scopedDevice
        ? logs.filter((entry) => entry.device_id === scopedDevice).length
        : logs.length;
    }

    if (scopedDevice) {
      const remaining = logs.filter(
        (entry) => entry.device_id !== scopedDevice,
      );
      logs.splice(0, logs.length, ...remaining);
    } else {
      logs.splice(0, logs.length);
    }

    if (!USE_DATABASE) {
      saveLogs();
    }

    broadcast("reset", {
      cleared,
      scope: scopedDevice || "all",
      server_time: new Date().toISOString(),
    });

    console.log(
      `[Bridge] Reset data (${scopedDevice || "semua device"}): ${cleared} entri dihapus.`,
    );

    sendJson(res, 200, {
      ok: true,
      cleared,
      scope: scopedDevice || "all",
      remaining: logs.length,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[Bridge] Gagal reset data:", err.message);
    sendJson(res, 503, { error: "Gagal reset data", detail: err.message });
  }
}

const httpServer = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", CORS_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    sendJson(res, 400, { error: "URL tidak valid" });
    return;
  }

  try {
    if (url.pathname.startsWith("/snapshots/") && req.method === "GET") {
      handleSnapshot(res, url.pathname);
      return;
    }

    if (url.pathname === "/api/stream" && req.method === "GET") {
      handleStream(req, res);
      return;
    }

    if (url.pathname === "/api/video_feed" && req.method === "GET") {
      handleVideoFeed(req, res);
      return;
    }

    if (url.pathname === "/api/logs" && req.method === "GET") {
      handleGetLogs(res, url);
      return;
    }

    if (url.pathname === "/api/summary" && req.method === "GET") {
      handleSummary(res, url);
      return;
    }

    if (url.pathname === "/api/stats" && req.method === "GET") {
      handleSummary(res, url);
      return;
    }

    if (url.pathname === "/api/export" && req.method === "GET") {
      handleExport(res, url);
      return;
    }

    if (
      (url.pathname === "/api/reset" || url.pathname === "/api/logs") &&
      (req.method === "POST" || req.method === "DELETE")
    ) {
      await handleReset(res, url);
      return;
    }

    if (url.pathname === "/api/system/config" && req.method === "GET") {
      handleGetSystemConfig(res);
      return;
    }

    if (url.pathname === "/api/system/config" && req.method === "POST") {
      await handleSaveSystemConfig(req, res);
      return;
    }

    if (url.pathname === "/api/system/start" && req.method === "POST") {
      await handleStartSystem(req, res);
      return;
    }

    if (url.pathname === "/api/system/stop" && req.method === "POST") {
      await handleStopSystem(res);
      return;
    }

    if (url.pathname === "/api/session/start" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        try {
          const payload = JSON.parse(body);
          const newId = payload.session_id || `SESSION_${Date.now()}`;
          startNewSession(newId);
          sendJson(res, 200, { ok: true, session_id: currentSessionId });
        } catch (err) {
          sendJson(res, 400, { error: "Invalid JSON" });
        }
      });
      return;
    }

    if (url.pathname === "/" && req.method === "GET") {
      sendJson(res, 200, {
        status: "Bridge API is running",
        port: API_PORT,
        useDatabase: USE_DATABASE,
        mqtt: {
          connected: mqttClient.connected,
          url: MQTT_URL,
          topic: MQTT_TOPIC,
        },
        endpoints: [
          "GET /api/logs",
          "GET /api/summary",
          "GET /api/stream (SSE)",
          "GET /api/video_feed (MJPEG proxy)",
          "GET /api/export (CSV)",
          "POST /api/reset",
          "POST /api/session/start",
          "GET /api/system/config",
          "POST /api/system/config",
          "POST /api/system/start",
          "POST /api/system/stop",
        ],
      });
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (err) {
    console.error("[Bridge] Request gagal:", err);
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: "Internal httpServer Error",
        detail: err.message,
      });
    } else {
      res.end();
    }
  }
});

httpServer.listen(API_PORT, () => {
  console.log(
    `[Bridge] HTTP API httpServer running on http://localhost:${API_PORT}`,
  );
});

// ===================== GRACEFUL SHUTDOWN =====================
function shutdown(signal) {
  console.log(`[Bridge] Menerima ${signal}, menutup layanan...`);

  if (edgeProcess) {
    try {
      if (process.platform === "win32" && edgeProcess.pid) {
        spawn("taskkill", ["/pid", String(edgeProcess.pid), "/T", "/F"], {
          windowsHide: true,
        });
      } else {
        edgeProcess.kill("SIGTERM");
      }
    } catch (err) {
      console.error("[Bridge] Gagal menghentikan Edge AI:", err.message);
    }
    edgeProcess = null;
    edgeStatus = "STOPPED";
  }

  if (!USE_DATABASE && dirty) saveLogs();

  mqttClient.end(false, {}, () => {
    httpServer.close(() => {
      if (pool) {
        pool
          .end()
          .catch(() => {})
          .finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
  });
}

function shutdown(signal) {
  console.log(`[Bridge] Menerima ${signal}, menutup layanan...`);

  // 1. Hentikan child process Edge AI jika masih berjalan
  if (typeof stopInspectionProcess === 'function') {
    stopInspectionProcess();
  }

  // 2. Tutup paksa koneksi MQTT & semua koneksi HTTP/MJPEG yang masih menggantung
  if (mqttClient) {
    mqttClient.end(true);
  }
  
  if (typeof httpServer !== 'undefined' && httpServer) {
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    httpServer.close(() => process.exit(0));
  }

  // 3. Pengaman: paksa keluar maksimal dalam 1 detik jika masih ada handle tersisa
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
