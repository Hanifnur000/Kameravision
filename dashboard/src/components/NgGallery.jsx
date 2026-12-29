import { memo, useEffect, useState } from 'react'
import { fetchNgLogs, snapshotSrc } from '../lib/api'
import './NgGallery.css'

const SHOW = 12 // jumlah foto terbaru yang ditampilkan
const FETCH = 60 // ambil lebih banyak, karena entri NOTGOOD lama mungkin belum punya foto

function formatTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleTimeString('id-ID', { hour12: false })
}

function NgGallery({ device = 'auto', refreshKey = 0 }) {
  const [items, setItems] = useState([])
  const [selected, setSelected] = useState(null)
  const [broken, setBroken] = useState(() => new Set())

  // Muat ulang saat filter perangkat berubah atau jumlah NOTGOOD berubah (refreshKey).
  // refreshKey dapat berubah cepat (setiap botol NOTGOOD), jadi debounce 1.5s.
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      fetchNgLogs({ device, limit: FETCH, signal: controller.signal })
        .then((rows) => {
          const withPhoto = (Array.isArray(rows) ? rows : [])
            .filter((row) => row.snapshot_url)
            .reverse() // terbaru dulu
            .slice(0, SHOW)
          setItems(withPhoto)
        })
        .catch(() => {
          // Diamkan: banner koneksi utama sudah menangani kegagalan API.
        })
    }, 1500)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [device, refreshKey])

  useEffect(() => {
    if (!selected) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') setSelected(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected])

  const visible = items.filter((item) => !broken.has(item.snapshot_url))

  const markBroken = (url) =>
    setBroken((current) => {
      const next = new Set(current)
      next.add(url)
      return next
    })

  return (
    <section className="ng-gallery" aria-label="Foto botol NOTGOOD terbaru">
      <header className="ng-gallery-head">
        <h2>Foto NOTGOOD terbaru</h2>
        <span className="ng-gallery-count">{visible.length} foto</span>
      </header>

      {visible.length === 0 ? (
        <p className="ng-gallery-empty">Belum ada foto NOTGOOD pada sesi ini.</p>
      ) : (
        <ul className="ng-gallery-grid">
          {visible.map((item) => (
            <li key={item.snapshot_url}>
              <button
                type="button"
                className="ng-card"
                onClick={() => setSelected(item)}
                title={`Botol #${item.bottle_id ?? '-'} · ${item.timestamp ?? ''}`}
              >
                <img
                  src={snapshotSrc(item.snapshot_url)}
                  alt={`NOTGOOD botol #${item.bottle_id ?? '-'}`}
                  loading="lazy"
                  onError={() => markBroken(item.snapshot_url)}
                />
                <span className="ng-card-meta">
                  <strong>#{item.bottle_id ?? '-'}</strong>
                  <span>{formatTime(item.timestamp)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <div
          className="ng-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`Foto NOTGOOD botol #${selected.bottle_id ?? '-'}`}
          onClick={() => setSelected(null)}
        >
          <div className="ng-modal-body" onClick={(event) => event.stopPropagation()}>
            <img src={snapshotSrc(selected.snapshot_url)} alt="Foto botol NOTGOOD" />
            <div className="ng-modal-caption">
              <span>
                Botol <strong>#{selected.bottle_id ?? '-'}</strong> · {selected.device_id}
              </span>
              <span>{selected.timestamp}</span>
              <button type="button" onClick={() => setSelected(null)}>
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

export default memo(NgGallery)
