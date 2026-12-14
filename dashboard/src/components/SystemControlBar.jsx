export default function SystemControlBar({ status, pid, busy, onStart, onStop }) {
  const running = status === 'RUNNING'

  return (
    <section
      className={`system-bar ${running ? 'is-running' : 'is-stopped'}`}
      aria-label="Kontrol cepat inspeksi Edge AI"
    >
      <div className="system-bar-state">
        <span className={`lamp ${running ? 'running' : 'stopped'}`} aria-hidden="true" />
        <div className="system-bar-text">
          <span className="system-bar-label">Edge AI Inspection</span>
          <span className={`system-bar-value ${running ? 'is-running' : 'is-stopped'}`}>
            {running ? 'RUNNING' : 'STOPPED / STANDBY'}
            <span className="system-bar-pid">
              {running && pid ? `· PID ${pid}` : '· tidak ada proses aktif'}
            </span>
          </span>
        </div>
      </div>

      <div className="system-bar-actions">
        <button
          type="button"
          className="btn btn-run"
          onClick={onStart}
          disabled={busy || running}
        >
          ▶ START
        </button>
        <button
          type="button"
          className="btn btn-stop"
          onClick={onStop}
          disabled={busy || !running}
        >
          ■ STOP
        </button>
      </div>
    </section>
  )
}
