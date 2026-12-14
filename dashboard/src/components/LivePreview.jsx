import { useEffect, useRef, useState } from 'react'
import { VIDEO_FEED_URL } from '../lib/api'

// Panel Live Vision Preview (MJPEG). Sakelar default OFF agar bandwidth/CPU hemat:
// saat OFF atribut src gambar dilepas sehingga koneksi HTTP stream langsung putus.
export default function LivePreview({ active = false, running = false, onToggle = () => {} }) {
  const [status, setStatus] = useState('idle') // idle | standby | connecting | live | error
  const [nonce, setNonce] = useState(0)
  const timerRef = useRef(null)

  const streaming = Boolean(active && running)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  useEffect(() => {
    clearTimeout(timerRef.current)

    if (!streaming) {
      setStatus(active ? 'standby' : 'idle')
      return undefined
    }

    setStatus('connecting')
    // MJPEG tidak selalu memicu onLoad di semua browser: anggap live bila
    // tidak ada error setelah beberapa saat.
    timerRef.current = setTimeout(() => {
      setStatus((current) => (current === 'connecting' ? 'live' : current))
    }, 1800)

    return () => clearTimeout(timerRef.current)
  }, [streaming, active, nonce])

  const retry = () => {
    setStatus('connecting')
    setNonce((value) => value + 1)
  }

  const src = streaming
    ? `${VIDEO_FEED_URL}${VIDEO_FEED_URL.includes('?') ? '&' : '?'}_ts=${nonce}`
    : undefined

  let badge = { className: 'neutral', text: 'OFF' }
  if (active && !running) badge = { className: 'neutral', text: 'STANDBY' }
  if (streaming && status === 'live') badge = { className: 'good', text: 'STREAMING' }
  if (streaming && status === 'error') badge = { className: 'bad', text: 'STREAM OFFLINE' }
  if (streaming && status === 'connecting')
    badge = { className: 'neutral', text: 'CONNECTING' }

  return (
    <section className="panel live-preview-panel" aria-label="Live Vision Preview">
      <div className="panel-header">
        <div className="panel-heading">
          <h2>Live Vision Preview</h2>
          <p>
            Stream MJPEG ringan lewat bridge port 3001 — tanpa membuka port firewall tambahan
          </p>
        </div>

        <div className="preview-header-actions">
          <span className={`badge ${badge.className}`}>{badge.text}</span>
          <button
            type="button"
            className={`preview-switch ${active ? 'is-on' : 'is-off'}`}
            onClick={onToggle}
            aria-pressed={active}
          >
            <span className="preview-switch-track" aria-hidden="true">
              <span className="preview-switch-thumb" />
            </span>
            <span>Live Preview: {active ? 'ON' : 'OFF'}</span>
          </button>
        </div>
      </div>

      <div className="panel-body preview-body">
        <div className="preview-stage">
          {streaming ? (
            <>
              <img
                key={nonce}
                className="preview-frame"
                src={src}
                alt="Live vision preview Edge AI"
                onLoad={() => setStatus('live')}
                onError={() => setStatus('error')}
              />

              {status !== 'live' && (
                <div className="preview-overlay" role="status">
                  {status === 'error' ? (
                    <>
                      <strong>Stream belum siap</strong>
                      <span>
                        Pastikan Edge AI RUNNING dan port preview aktif, lalu coba lagi.
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={retry}
                      >
                        Coba lagi
                      </button>
                    </>
                  ) : (
                    <>
                      <strong>Menghubungkan ke stream…</strong>
                      <span>{VIDEO_FEED_URL}</span>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="preview-placeholder">
              <strong>
                {active ? 'Edge AI belum berjalan' : 'Live preview nonaktif'}
              </strong>
              <span>
                {active
                  ? 'Tekan START INSPECTION untuk memulai proses AI — stream akan muncul otomatis.'
                  : 'Aktifkan sakelar Live Preview untuk menampilkan stream (hemat bandwidth).'}
              </span>
            </div>
          )}
        </div>

        <div className="preview-meta">
          <span>
            Endpoint <code>{VIDEO_FEED_URL}</code>
          </span>
          <span>±12 FPS · max 640px · JPEG q65 · encode hanya saat ditonton</span>
        </div>
      </div>
    </section>
  )
}
