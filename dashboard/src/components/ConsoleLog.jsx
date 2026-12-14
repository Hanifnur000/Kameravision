import { useEffect, useRef } from 'react'

export default function ConsoleLog({ logs = [], open, onToggle, onRefresh }) {
  const bodyRef = useRef(null)

  useEffect(() => {
    if (open && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight
    }
  }, [logs, open])

  return (
    <section className={`panel console-panel ${open ? 'is-open' : ''}`}>
      <div className="panel-header console-header">
        <div className="panel-heading">
          <h2>Mini Console</h2>
          <p>Output Edge AI · {logs.length} baris terakhir</p>
        </div>
        <div className="console-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh}>
            Refresh
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onToggle}>
            {open ? 'Sembunyikan' : 'Tampilkan'}
          </button>
        </div>
      </div>

      {open && (
        <div className="console-body" ref={bodyRef} role="log" aria-live="polite">
          {logs.length === 0 ? (
            <p className="console-empty">
              Belum ada output. Jalankan inspeksi atau tekan Refresh.
            </p>
          ) : (
            logs.map((line, index) => (
              <div className="console-line" key={`${index}-${line.slice(0, 12)}`}>
                {line}
              </div>
            ))
          )}
        </div>
      )}
    </section>
  )
}
