import { memo, useCallback, useEffect, useRef, useState } from 'react'
import Header from './components/Header'
import HmiControl from './components/HmiControl'
import KpiCards from './components/KpiCards'
import LivePreview from './components/LivePreview'
import LogTable from './components/LogTable'
import NgGallery from './components/NgGallery'
import QualityRatio from './components/QualityRatio'
import ResetDialog from './components/ResetDialog'
import SystemControlBar from './components/SystemControlBar'
import TrendChart from './components/TrendChart'
import {
  API_BASE_URL,
  REFRESH_MS,
  STREAM_URL,
  buildExportUrl,
  fetchSummary,
  fetchSystemConfig,
  resetLogs,
  saveSystemConfig,
  startSystemInspection,
  stopSystemInspection,
} from './lib/api'
import { formatNumber } from './lib/format'

const LOG_LIMIT = 200

// Poll lambat sebagai jaring pengaman saat SSE sehat; polling cepat 5s tetap saat SSE mati.
const SAFE_POLL_MS = 30000

export default function App() {
  const [summary, setSummary] = useState(null)
  const [sessionId, setSessionId] = useState(null)
  const [device, setDevice] = useState('auto')
  const [minutes, setMinutes] = useState(30)
  const [error, setError] = useState(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [live, setLive] = useState(false)
  const [lastSync, setLastSync] = useState(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [toast, setToast] = useState(null)

  // --- Web HMI: kontrol Edge AI dan konfigurasi vision_config.json ---
  const [view, setView] = useState('monitor')
  const [system, setSystem] = useState({ status: 'STOPPED', pid: null, logs: [] })
  const [systemConfig, setSystemConfig] = useState(null)
  const [systemBusy, setSystemBusy] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  // Live preview default OFF saat halaman dibuka (hemat bandwidth & CPU).
  const [previewOn, setPreviewOn] = useState(false)

  const togglePreview = useCallback(() => setPreviewOn((value) => !value), [])

  const configLoadedRef = useRef(false)

  const requestRef = useRef(0)
  const toastTimer = useRef(null)
  const sseRefreshTimer = useRef(null)

  const showToast = useCallback((message, type = 'info') => {
    clearTimeout(toastTimer.current)
    setToast({ message, type, id: Date.now() })
    toastTimer.current = setTimeout(() => setToast(null), 4500)
  }, [])

  useEffect(() => () => clearTimeout(toastTimer.current), [])

  // ===================== WEB HMI: STATE & AKSI =====================
  const applySystemSnapshot = useCallback((data, { syncConfig = false } = {}) => {
    if (!data) return

    setSystem({
      status: data.status === 'RUNNING' ? 'RUNNING' : 'STOPPED',
      pid: data.pid ?? null,
      logs: Array.isArray(data.recent_logs) ? data.recent_logs.slice(-50) : [],
    })

    if (syncConfig && data.config) {
      setSystemConfig(data.config)
      configLoadedRef.current = true
    }
  }, [])

  const loadSystem = useCallback(async () => {
    try {
      const data = await fetchSystemConfig()
      applySystemSnapshot(data, { syncConfig: !configLoadedRef.current })
    } catch {
      // Diamkan: banner koneksi utama sudah menangani kegagalan API.
    }
  }, [applySystemSnapshot])

  const refreshSystemStatus = useCallback(async () => {
    try {
      const data = await fetchSystemConfig()
      applySystemSnapshot(data)
    } catch {
      // Abaikan kegagalan refresh manual; status lama tetap ditampilkan.
    }
  }, [applySystemSnapshot])

  const reloadSystemConfig = useCallback(async () => {
    try {
      const data = await fetchSystemConfig()
      applySystemSnapshot(data, { syncConfig: true })
      showToast('Konfigurasi vision_config.json dimuat ulang.', 'info')
    } catch (err) {
      const detail =
        err?.response?.data?.error || err?.message || 'Gagal memuat konfigurasi sistem.'
      showToast(detail, 'error')
    }
  }, [applySystemSnapshot, showToast])

  const handleStartInspection = useCallback(async () => {
    setSystemBusy(true)
    try {
      const data = await startSystemInspection(systemConfig)
      setSystem((current) => ({
        ...current,
        status: 'RUNNING',
        pid: data?.pid ?? current.pid,
      }))
      showToast('Inspeksi dimulai — Edge AI berjalan.', 'success')
      await loadSystem()
    } catch (err) {
      const detail =
        err?.response?.data?.error ||
        err?.message ||
        'Gagal menjalankan Edge AI pada bridge.'
      showToast(detail, 'error')
      await loadSystem()
    } finally {
      setSystemBusy(false)
    }
  }, [systemConfig, loadSystem, showToast])

  const handleStopInspection = useCallback(async () => {
    setSystemBusy(true)
    try {
      await stopSystemInspection()
      setSystem((current) => ({ ...current, status: 'STOPPED', pid: null }))
      showToast('Inspeksi dihentikan — proses Edge AI ditutup.', 'success')
      await loadSystem()
    } catch (err) {
      const detail =
        err?.response?.data?.error ||
        err?.message ||
        'Gagal menghentikan Edge AI pada bridge.'
      showToast(detail, 'error')
      await loadSystem()
    } finally {
      setSystemBusy(false)
    }
  }, [loadSystem, showToast])

  const handleSaveConfig = useCallback(
    async (nextConfig) => {
      setSavingConfig(true)
      try {
        const data = await saveSystemConfig(nextConfig)
        setSystemConfig(data?.config ?? nextConfig)
        configLoadedRef.current = true
        showToast('Konfigurasi tersimpan ke vision_config.json.', 'success')
      } catch (err) {
        const detail =
          err?.response?.data?.error ||
          err?.message ||
          'Gagal menyimpan konfigurasi ke bridge.'
        showToast(detail, 'error')
      } finally {
        setSavingConfig(false)
      }
    },
    [showToast],
  )

  // Polling status proses Edge AI; konfigurasi disinkronkan sekali saat API hidup.
  // Saat SSE sehat, interval diperlambat sebagai jaring pengaman; saat SSE mati tetap 5s.
  useEffect(() => {
    loadSystem()
    const timer = setInterval(() => loadSystem(), live ? SAFE_POLL_MS : REFRESH_MS)
    return () => clearInterval(timer)
  }, [loadSystem, live])

  // Saat berpindah ke HMI, pastikan status/log terbaru langsung terlihat.
  useEffect(() => {
    if (view === 'hmi') loadSystem()
  }, [view, loadSystem])

  const load = useCallback(async () => {
    const requestId = requestRef.current + 1
    requestRef.current = requestId

    try {
      const data = await fetchSummary({ device, minutes, limit: LOG_LIMIT })
      if (requestId !== requestRef.current) return
      setSummary(data)
      setError(null)
      setLastSync(data.server_time || new Date().toISOString())
    } catch (err) {
      if (requestId !== requestRef.current) return
      if (err?.code === 'ERR_CANCELED') return
      const detail =
        err?.response?.data?.error || err?.message || 'Gagal mengambil data dari bridge API'
      setError(detail)
    } finally {
      if (requestId === requestRef.current) setInitialLoading(false)
    }
  }, [device, minutes])

  const loadRef = useRef(load)
  useEffect(() => {
    loadRef.current = load
  }, [load])

  // Muat data saat filter berubah + polling berkala sebagai fallback SSE.
  // Saat SSE sehat, interval diperlambat; saat SSE mati tetap 5s.
  useEffect(() => {
    load()
    const timer = setInterval(() => load(), live ? SAFE_POLL_MS : REFRESH_MS)
    return () => clearInterval(timer)
  }, [load, live])

  // Langganan SSE: setiap payload MQTT baru langsung memicu refresh ringkasan.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.EventSource === 'undefined') {
      return undefined
    }

    const source = new EventSource(STREAM_URL)
    source.onopen = () => setLive(true)
    source.onerror = () => setLive(false)

    const triggerRefresh = () => {
      clearTimeout(sseRefreshTimer.current)
      sseRefreshTimer.current = setTimeout(() => loadRef.current(), 250)
    }

    // Sesi/shift baru: sinkronkan state sesi dan kosongkan tampilan sesi lama
    // sebelum ringkasan sesi baru dimuat ulang.
    const handleSessionChange = (event) => {
      let payload = null
      try {
        payload = event.data ? JSON.parse(event.data) : null
      } catch {
        payload = null
      }

      const nextSessionId = payload?.session_id ?? null
      setSessionId(nextSessionId)
      if (payload?.server_time) setLastSync(payload.server_time)

      setSummary((current) =>
        current
          ? {
              ...current,
              session_id: nextSessionId,
              totals: {},
              trend: [],
              latest_log: null,
              recent_logs: [],
            }
          : current,
      )

      triggerRefresh()
    }

    source.addEventListener('update', triggerRefresh)
    source.addEventListener('reset', triggerRefresh)
    source.addEventListener('status', triggerRefresh)

    // Status proses Edge AI dari Web HMI (RUNNING / STOPPED beserta PID).
    const handleSystemStatus = (event) => {
      let payload = null
      try {
        payload = event.data ? JSON.parse(event.data) : null
      } catch {
        payload = null
      }
      if (!payload) return

      setSystem((current) => ({
        ...current,
        status: payload.status === 'RUNNING' ? 'RUNNING' : 'STOPPED',
        pid: payload.pid ?? null,
      }))
    }

    // Baris log stdout/stderr Python yang di-stream bridge.
    const handleSystemLog = (event) => {
      let payload = null
      try {
        payload = event.data ? JSON.parse(event.data) : null
      } catch {
        return
      }
      const line = payload?.line
      if (!line) return

      setSystem((current) => ({
        ...current,
        logs: [...current.logs, line].slice(-50),
      }))
    }

    source.addEventListener('system_status', handleSystemStatus)
    source.addEventListener('system_log', handleSystemLog)
    source.addEventListener('session_change', handleSessionChange)

    return () => {
      clearTimeout(sseRefreshTimer.current)
      source.close()
      setLive(false)
    }
  }, [])

  // Jika perangkat yang dipilih hilang (mis. setelah reset), kembali ke mode otomatis.
  useEffect(() => {
    if (!summary || device === 'auto' || device === 'all') return
    const exists = (summary.devices ?? []).some((item) => item.device_id === device)
    if (!exists) setDevice('auto')
  }, [summary, device])

  // Sinkronkan sesi/shift aktif dari ringkasan bridge saat halaman pertama dimuat.
  useEffect(() => {
    if (summary?.session_id) setSessionId(summary.session_id)
  }, [summary])

  const totals = summary?.totals ?? {}
  const trend = summary?.trend ?? []
  const logs = summary?.recent_logs ?? []
  const scopeDevice = summary?.scope?.device_id ?? null
  const connection = initialLoading ? 'connecting' : error ? 'offline' : live ? 'live' : 'polling'
  const resetScopeLabel = device === 'auto' || device === 'all' ? 'semua perangkat' : device

  const handleExport = useCallback(() => {
    const exportDevice = device === 'auto' ? scopeDevice || 'auto' : device
    const url = buildExportUrl({ device: exportDevice })
    const link = document.createElement('a')
    link.href = url
    link.rel = 'noopener'
    link.setAttribute('download', '')
    document.body.appendChild(link)
    link.click()
    link.remove()
    showToast('Export CSV dimulai — file akan diunduh oleh browser.', 'info')
  }, [device, scopeDevice, showToast])

  const handleReset = useCallback(async () => {
    setResetting(true)
    try {
      const result = await resetLogs({ device })
      setResetOpen(false)
      showToast(
        `Reset berhasil — ${formatNumber(result?.cleared ?? 0)} entri dihapus.`,
        'success',
      )
      await load()
    } catch (err) {
      const detail =
        err?.response?.data?.error || err?.message || 'Gagal mereset data pada bridge API.'
      showToast(detail, 'error')
    } finally {
      setResetting(false)
    }
  }, [device, load, showToast])

  const handleRetry = useCallback(() => {
    setInitialLoading(true)
    load()
  }, [load])

  return (
    <div className="app-shell">
      <Header
        summary={summary}
        connection={connection}
        lastSync={lastSync}
        device={device}
        onDeviceChange={setDevice}
        minutes={minutes}
        onMinutesChange={setMinutes}
        onExport={handleExport}
        onReset={() => setResetOpen(true)}
        view={view}
        onViewChange={setView}
      />

      <div className="app">
        {error && (
          <div className="banner error" role="alert">
            <div className="banner-text">
              <strong>Koneksi ke bridge API terputus.</strong>
              <span>
                {error} — pastikan <code>node bridge.js</code> berjalan di{' '}
                <code>{API_BASE_URL}</code>.
              </span>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleRetry}>
              Coba lagi
            </button>
          </div>
        )}

        {view === 'monitor' && (
          <>
            <SystemControlBar
              status={system.status}
              pid={system.pid}
              busy={systemBusy}
              onStart={handleStartInspection}
              onStop={handleStopInspection}
            />
            <LivePreview
              active={previewOn}
              running={system.status === 'RUNNING'}
              onToggle={togglePreview}
            />
          </>
        )}

        {view === 'monitor' ? (
          <main className="app-main" aria-busy={initialLoading}>
            <KpiCards totals={totals} />

            <div className="charts-grid">
              <TrendChart trend={trend} minutes={minutes} />
              <QualityRatio totals={totals} />
            </div>

            <NgGallery device={device} refreshKey={totals.notgood_count ?? 0} />

            <LogTable
              logs={logs}
              scopeKey={`${device}:${scopeDevice ?? ''}:${sessionId ?? ''}`}
              limit={LOG_LIMIT}
            />
          </main>
        ) : (
          <main className="app-main" aria-busy={initialLoading}>
            <HmiControl
              config={systemConfig}
              system={system}
              busy={systemBusy}
              saving={savingConfig}
              previewOn={previewOn}
              onTogglePreview={togglePreview}
              onChange={setSystemConfig}
              onSave={handleSaveConfig}
              onReload={reloadSystemConfig}
              onRefreshLogs={refreshSystemStatus}
              onStart={handleStartInspection}
              onStop={handleStopInspection}
            />
          </main>
        )}

        <footer className="app-footer">
          <span className="footer-item">
            Bridge API <code>{API_BASE_URL}</code>
          </span>
          <span className="footer-item">
            {summary?.mqtt ? (
              <>
                MQTT <code>{summary.mqtt.topic}</code> ·{' '}
                {summary.mqtt.connected ? 'connected' : 'disconnected'}
              </>
            ) : (
              'Menunggu status MQTT…'
            )}
          </span>
          <span className="footer-item">
            Storage {summary?.storage?.mode === 'database' ? 'PostgreSQL' : 'JSON'} ·{' '}
            {formatNumber(summary?.storage?.entries ?? 0)} entri · refresh {REFRESH_MS / 1000} dtk
            {live ? ' · SSE active' : ''}
          </span>
        </footer>
      </div>

      <ResetDialog
        open={resetOpen}
        scopeLabel={resetScopeLabel}
        onCancel={() => setResetOpen(false)}
        onConfirm={handleReset}
        loading={resetting}
      />

      {toast && (
        <div className={`toast ${toast.type}`} role="status">
          <span className="toast-dot" />
          <span className="toast-message">{toast.message}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => setToast(null)}
            aria-label="Tutup notifikasi"
          >
            ×
          </button>
        </div>
      )}
    </div>
  )
}
