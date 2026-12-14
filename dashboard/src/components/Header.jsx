import { useState } from 'react'
import { formatTime } from '../lib/format'
import { API_BASE_URL } from '../lib/api'

const CONNECTION_STATE = {
  live: { label: 'Live', hint: 'Streaming real-time via SSE' },
  polling: { label: 'Polling', hint: 'API terjangkau, menunggu stream SSE' },
  connecting: { label: 'Connecting', hint: 'Menghubungkan ke bridge API' },
  offline: { label: 'Offline', hint: 'Bridge API tidak terjangkau' },
}

const RANGE_OPTIONS = [15, 30, 60, 120]

export default function Header({
  summary,
  connection,
  lastSync,
  device,
  onDeviceChange,
  minutes,
  onMinutesChange,
  onExport,
  onReset,
  view,
  onViewChange,
}) {
  // --- STATE BARU UNTUK MANAJEMEN SESI ---
  const [newSessionId, setNewSessionId] = useState('')
  const [isStarting, setIsStarting] = useState(false)

  const devices = summary?.devices ?? []
  const mqttConnected = summary?.mqtt?.connected ?? null
  const connectionInfo = CONNECTION_STATE[connection] ?? CONNECTION_STATE.connecting
  const hasDeviceOption = devices.some((item) => item.device_id === device)

  const mqttLabel =
    mqttConnected === null
      ? 'MQTT —'
      : mqttConnected
        ? 'MQTT Connected'
        : 'MQTT Disconnected'

  // --- HANDLER BARU: KIRIM PERINTAH START SESSION KE BRIDGE ---
  const handleStartSession = async () => {
  if (!newSessionId.trim() || isStarting) return
  
  setIsStarting(true)
  try {
    const res = await fetch(`${API_BASE_URL}/api/session/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: newSessionId }),
    })

    if (!res.ok) {
      const errData = await res.json().catch(() => null)
      alert(`Gagal memulai sesi: ${errData?.error || 'Terjadi kesalahan pada server'}`)
      return // Jangan kosongkan input jika gagal
    }

    setNewSessionId('') // Hanya kosongkan jika sukses (200 OK)
  } catch (err) {
    console.error('[Header] Gagal menghubungi Bridge:', err)
    alert('Tidak dapat terhubung ke Bridge. Pastikan server berjalan.')
  } finally {
    setIsStarting(false)
  }
}

  return (
    <header className="topbar">
      <div className="topbar-inner">
        {/* BRAND SECTION - TIDAK BERUBAH */}
        <div className="topbar-brand">
          <span className="brand-name">SATORIA</span>
          <span className="brand-sub">Bottle Vision / Production Telemetry</span>
        </div>

        {/* SWITCH MODE: LIVE MONITORING / HMI CONTROL */}
        <nav className="topbar-views" aria-label="Mode tampilan dashboard">
          <button
            type="button"
            className={`view-btn ${view === 'monitor' ? 'active' : ''}`}
            onClick={() => onViewChange('monitor')}
            aria-pressed={view === 'monitor'}
          >
            Live Monitoring
          </button>
          <button
            type="button"
            className={`view-btn ${view === 'hmi' ? 'active' : ''}`}
            onClick={() => onViewChange('hmi')}
            aria-pressed={view === 'hmi'}
          >
            HMI Control &amp; Setup
          </button>
        </nav>

        {/* STATUS SECTION - TIDAK BERUBAH */}
        <div className="topbar-status" title={connectionInfo.hint}>
          <span className={`status-dot ${connection}`} aria-hidden="true" />
          <span className={`status-live ${connection}`}>{connectionInfo.label}</span>
          <span className="status-sep">•</span>
          <span className={`status-meta ${mqttConnected === false ? 'is-bad' : ''}`}>{mqttLabel}</span>
          <span className="status-sync">Sync {formatTime(lastSync)}</span>
        </div>

        {/* CONTROLS SECTION */}
        <div className="topbar-controls">
          {/* Sesi: input dan aksi dikelompokkan agar sejajar satu baris */}
          <div className="session-group">
            <label className="field">
              <span className="field-label">Shift / Batch</span>
              <input
                type="text"
                placeholder="Contoh: SHIFT_PAGI"
                value={newSessionId}
                onChange={(e) => setNewSessionId(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleStartSession()}
                disabled={isStarting}
                className="input input-session"
              />
            </label>

            <button
              type="button"
              className="btn btn-primary"
              onClick={handleStartSession}
              disabled={isStarting || !newSessionId.trim()}
            >
              {isStarting ? 'Memulai…' : 'Mulai Sesi'}
            </button>
          </div>

          <label className="field">
            <span className="field-label">Device</span>
            <select
              className="select select-device"
              value={device}
              onChange={(event) => onDeviceChange(event.target.value)}
            >
              <option value="auto">Auto (aktif terakhir)</option>
              <option value="all">Semua perangkat</option>
              {devices.map((item) => (
                <option key={item.device_id} value={item.device_id}>
                  {item.device_id}
                </option>
              ))}
              {!hasDeviceOption && device !== 'auto' && device !== 'all' && (
                <option value={device}>{device}</option>
              )}
            </select>
          </label>

          <label className="field">
            <span className="field-label">Rentang</span>
            <select
              className="select select-range"
              value={minutes}
              onChange={(event) => onMinutesChange(Number(event.target.value))}
            >
              {RANGE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {option} menit
                </option>
              ))}
            </select>
          </label>

          <div className="topbar-actions">
            <button type="button" className="btn btn-secondary" onClick={onExport}>
              Export CSV
            </button>

            <button type="button" className="btn btn-danger" onClick={onReset}>
              Reset
            </button>
          </div>
        </div>
      </div>
    </header>
  )
}