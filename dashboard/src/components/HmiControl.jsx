import { useState } from 'react'
import ConsoleLog from './ConsoleLog'
import LivePreview from './LivePreview'

const DEVICE_OPTIONS = ['AUTO', 'CPU', 'GPU', 'NPU']
const DIRECTION_OPTIONS = [
  { value: 'out', label: 'out (keluar garis)' },
  { value: 'in', label: 'in (masuk garis)' },
  { value: 'any', label: 'any (dua arah)' },
]
const CONF_LOW_PRESETS = [
  { value: '0.15', label: 'Baseline (0.15)' },
  { value: '0.10', label: 'Botol Miring (0.10)' },
]

function Field({ label, hint, wide, children }) {
  return (
    <label className={`hmi-field ${wide ? 'is-wide' : ''}`}>
      <span className="hmi-label">{label}</span>
      {children}
      {hint && <span className="hmi-hint">{hint}</span>}
    </label>
  )
}

function Toggle({ checked, onChange, label, description, flag }) {
  return (
    <label className="hmi-toggle">
      <input type="checkbox" checked={Boolean(checked)} onChange={onChange} />
      <span className="hmi-toggle-text">
        <b>{label}</b>
        <em>{description}</em>
      </span>
      <code className="hmi-flag">{flag}</code>
    </label>
  )
}

export default function HmiControl({
  config,
  system,
  busy,
  saving,
  onChange,
  onSave,
  onReload,
  onRefreshLogs,
  onStart,
  onStop,
  previewOn = false,
  onTogglePreview,
}) {
  const [consoleOpen, setConsoleOpen] = useState(true)
  const running = system?.status === 'RUNNING'
  const cfg = config ?? {}
  const loaded = Boolean(config)
  const confLowValue = Number(cfg.conf_low ?? 0.15)
  const isConfLowPresetActive = (value) =>
    Number.isFinite(confLowValue) && Math.abs(confLowValue - Number(value)) < 1e-9

  const update = (key, value) => {
    if (!config) return
    onChange({ ...config, [key]: value })
  }

  const handleSubmit = (event) => {
    event.preventDefault()
    if (!config) return
    onSave(config)
  }

  return (
    <>
      <LivePreview active={previewOn} running={running} onToggle={onTogglePreview} />

      <div className="hmi-grid">
        <section className="panel hmi-panel">
          <div className="panel-header">
            <div className="panel-heading">
              <h2>HMI Control &amp; Setup</h2>
              <p>Kontrol Edge AI dan parameter vision_config.json tanpa terminal</p>
            </div>
            <span className={`badge ${running ? 'good' : 'neutral'}`}>
              {running ? 'RUNNING' : 'STANDBY'}
            </span>
          </div>

          <div className="panel-body">
            <div className={`hmi-status-row ${running ? 'is-running' : 'is-stopped'}`}>
              <div className="hmi-status-main">
                <span className={`hmi-lamp ${running ? 'running' : 'stopped'}`} aria-hidden="true" />
                <div className="hmi-status-copy">
                  <span className={`hmi-status-title ${running ? 'is-running' : 'is-stopped'}`}>
                    {running ? 'RUNNING' : 'STOPPED / STANDBY'}
                  </span>
                  <span className="hmi-status-sub">
                    {running
                      ? `Proses Edge AI aktif · PID ${system?.pid ?? '—'}`
                      : 'Edge AI tidak berjalan · siap dijalankan'}
                  </span>
                </div>
              </div>

              <div className="hmi-buttons">
                <button
                  type="button"
                  className="btn btn-run"
                  onClick={onStart}
                  disabled={busy || running}
                >
                  ▶ START INSPECTION
                </button>
                <button
                  type="button"
                  className="btn btn-stop"
                  onClick={onStop}
                  disabled={busy || !running}
                >
                  ■ STOP INSPECTION
                </button>
              </div>
            </div>

            {!loaded ? (
              <div className="hmi-loading">Memuat konfigurasi vision_config.json…</div>
            ) : (
              <form className="hmi-form" onSubmit={handleSubmit}>
                <span className="hmi-section-title">Sumber Video &amp; Model</span>

                <Field
                  label="Sumber Video / Kamera"
                  hint='Pilih preset atau input manual path file video, indeks kamera (0, 1, 2, …), atau URL RTSP.'
                  wide
                >
                  <div className="hmi-input-row">
                    <input
                      type="text"
                      className="input hmi-input"
                      value={cfg.source ?? ''}
                      onChange={(event) => update('source', event.target.value)}
                      placeholder="botol360p24fps.mp4, 0, 1, atau rtsp://…"
                      spellCheck="false"
                    />
                    <div className="hmi-presets">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm hmi-preset"
                        onClick={() => update('source', 'botol360p24fps.mp4')}
                      >
                        File Video
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm hmi-preset"
                        onClick={() => update('source', '0')}
                      >
                        Kamera 0 (default)
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm hmi-preset"
                        onClick={() => update('source', '1')}
                      >
                        Webcam USB (Kamera 1)
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm hmi-preset"
                        onClick={() => update('source', '2')}
                      >
                        Kamera 2
                      </button>
                    </div>
                  </div>
                </Field>

                <Field
                  label="Backend Kamera"
                  hint="msmf disarankan untuk webcam USB di Windows; auto mencoba MSMF → ANY → DSHOW."
                >
                  <select
                    className="select hmi-input"
                    value={cfg.cam_backend ?? 'msmf'}
                    onChange={(event) => update('cam_backend', event.target.value)}
                  >
                    <option value="msmf">msmf</option>
                    <option value="auto">auto</option>
                    <option value="dshow">dshow</option>
                    <option value="any">any</option>
                  </select>
                </Field>

                <Field label="Model OpenVINO" hint="Folder model atau file .xml">
                  <input
                    type="text"
                    className="input hmi-input"
                    value={cfg.model ?? ''}
                    onChange={(event) => update('model', event.target.value)}
                    placeholder="best2_openvino_model"
                    spellCheck="false"
                  />
                </Field>

                <Field label="Device" hint="AUTO memilih GPU/CPU terbaik yang tersedia">
                  <select
                    className="select hmi-input"
                    value={cfg.device ?? 'AUTO'}
                    onChange={(event) => update('device', event.target.value)}
                  >
                    {DEVICE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </Field>

                <span className="hmi-section-title">Garis Hitung &amp; Verdict</span>

                <Field label="Koordinat Garis Hitung" hint="Format x1,y1,x2,y2 (relatif 0–1 atau piksel)">
                  <input
                    type="text"
                    className="input hmi-input"
                    value={cfg.line ?? ''}
                    onChange={(event) => update('line', event.target.value)}
                    placeholder="0.6,0,0.6,1"
                    spellCheck="false"
                  />
                </Field>

                <Field label="Verdict Delay" hint="Jumlah frame penundaan vonis setelah melewati garis">
                  <input
                    type="number"
                    min="0"
                    step="1"
                    className="input hmi-input"
                    value={cfg.verdict_delay ?? ''}
                    onChange={(event) => update('verdict_delay', event.target.value)}
                  />
                </Field>

                <Field
                  label="Conf Low (tracker tahap 2)"
                  hint="Ambang confidence rendah 0.0–1.0. Default 0.15; gunakan 0.10 untuk preset botol miring."
                >
                  <input
                    type="number"
                    min="0"
                    max="1"
                    step="0.01"
                    className="input hmi-input"
                    value={cfg.conf_low ?? 0.15}
                    onChange={(event) => update('conf_low', event.target.value)}
                    placeholder="0.15"
                  />
                  <div className="hmi-presets hmi-conf-presets">
                    {CONF_LOW_PRESETS.map((preset) => {
                      const active = isConfLowPresetActive(preset.value)
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          className={`btn btn-sm hmi-preset ${
                            active ? 'btn-primary is-active' : 'btn-secondary'
                          }`}
                          aria-pressed={active}
                          onClick={() => update('conf_low', preset.value)}
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                  </div>
                </Field>

                <Field label="Arah Hitung">
                  <select
                    className="select hmi-input"
                    value={cfg.direction ?? 'out'}
                    onChange={(event) => update('direction', event.target.value)}
                  >
                    {DIRECTION_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field
                  label="Label Ratio (guard)"
                  hint="Rasio minimal frame berlabel agar GOOD (0–1). 0 = nonaktif (perilaku lama)."
                >
                  <input
                    type="number"
                    min="0"
                    max="1"
                    step="0.05"
                    className="input hmi-input"
                    value={cfg.label_ratio ?? ''}
                    onChange={(event) => update('label_ratio', event.target.value)}
                    placeholder="0"
                  />
                </Field>

                <Field
                  label="Label Tail"
                  hint="Hanya N frame terakhir (dekat garis) yang dinilai. 0 = seluruh jendela."
                >
                  <input
                    type="number"
                    min="0"
                    step="1"
                    className="input hmi-input"
                    value={cfg.label_tail ?? ''}
                    onChange={(event) => update('label_tail', event.target.value)}
                    placeholder="0"
                  />
                </Field>

                <span className="hmi-section-title">MQTT &amp; Identitas Perangkat</span>

                <Field label="MQTT Broker" hint="localhost untuk lokal atau IP server pabrik">
                  <input
                    type="text"
                    className="input hmi-input"
                    value={cfg.mqtt_broker ?? ''}
                    onChange={(event) => update('mqtt_broker', event.target.value)}
                    placeholder="localhost"
                    spellCheck="false"
                  />
                </Field>

                <Field label="MQTT Port">
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    step="1"
                    className="input hmi-input"
                    value={cfg.mqtt_port ?? ''}
                    onChange={(event) => update('mqtt_port', event.target.value)}
                  />
                </Field>

                <Field label="MQTT Topic" hint="Harus cocok dengan wildcard bridge vision/+/count">
                  <input
                    type="text"
                    className="input hmi-input"
                    value={cfg.mqtt_topic ?? ''}
                    onChange={(event) => update('mqtt_topic', event.target.value)}
                    placeholder="vision/botol/count"
                    spellCheck="false"
                  />
                </Field>

                <Field label="Device ID" hint="ID unik kamera pada payload MQTT">
                  <input
                    type="text"
                    className="input hmi-input"
                    value={cfg.device_id ?? ''}
                    onChange={(event) => update('device_id', event.target.value)}
                    placeholder="cam_01"
                    spellCheck="false"
                  />
                </Field>

                <span className="hmi-section-title">Opsi Tampilan &amp; Rekaman</span>

                <Field
                  label="Port Live Preview (MJPEG)"
                  hint="0 = nonaktif. Diproksikan bridge di /api/video_feed (port 3001)."
                >
                  <input
                    type="number"
                    min="0"
                    max="65535"
                    step="1"
                    className="input hmi-input"
                    value={cfg.stream_port ?? ''}
                    onChange={(event) => update('stream_port', event.target.value)}
                  />
                </Field>

                <div className="hmi-toggles">
                  <Toggle
                    checked={cfg.show_window}
                    onChange={(event) => update('show_window', event.target.checked)}
                    label="Tampilkan Jendela Deteksi"
                    description="Sangat berguna saat demo di Windows; matikan untuk mode headless di Linux."
                    flag="--show"
                  />
                  <Toggle
                    checked={cfg.save_video}
                    onChange={(event) => update('save_video', event.target.checked)}
                    label="Simpan Video Anotasi"
                    description="Menyimpan annotated.mp4 pada folder sesi outputs/run_*."
                    flag="--save"
                  />
                  <Toggle
                    checked={cfg.save_raw}
                    onChange={(event) => update('save_raw', event.target.checked)}
                    label="Simpan Video Mentah"
                    description="Menyimpan raw.mp4 sebelum anotasi dan HUD."
                    flag="--save-raw"
                  />
                  <Toggle
                    checked={cfg.diag}
                    onChange={(event) => update('diag', event.target.checked)}
                    label="Log Funnel Diagnostik"
                    description="Mencetak log [funnel] per frame dan ringkasan funnel di summary.txt."
                    flag="--diag"
                  />
                </div>

                <div className="hmi-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={onReload}
                    disabled={saving || busy}
                  >
                    Muat Ulang
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={saving || busy}>
                    {saving ? 'Menyimpan…' : '💾 Simpan Konfigurasi'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>

        <ConsoleLog
          logs={system?.logs ?? []}
          open={consoleOpen}
          onToggle={() => setConsoleOpen((value) => !value)}
          onRefresh={onRefreshLogs}
        />
      </div>
    </>
  )
}
