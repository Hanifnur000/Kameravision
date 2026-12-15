import axios from 'axios'

const defaultHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost'
const rawBase = import.meta.env.VITE_API_URL || `http://${defaultHost}:3001`
export const API_BASE_URL = rawBase.replace(/\/+$/, '')

export const REFRESH_MS = 5000

function scopeParams(device) {
  const params = {}
  if (device && device !== 'auto') params.device = device
  return params
}

export async function fetchSummary({ device = 'auto', minutes = 30, limit = 200, signal } = {}) {
  const response = await axios.get(`${API_BASE_URL}/api/summary`, {
    params: { ...scopeParams(device), minutes, limit },
    timeout: 8000,
    signal,
  })
  return response.data
}

export async function resetLogs({ device = 'auto' } = {}) {
  const response = await axios.post(`${API_BASE_URL}/api/reset`, null, {
    params: scopeParams(device),
    timeout: 15000,
  })
  return response.data
}

export function buildExportUrl({ device = 'auto' } = {}) {
  const params = new URLSearchParams(scopeParams(device))
  const query = params.toString()
  return `${API_BASE_URL}/api/export${query ? `?${query}` : ''}`
}

export async function fetchSystemConfig({ signal } = {}) {
  const response = await axios.get(`${API_BASE_URL}/api/system/config`, {
    timeout: 8000,
    signal,
  })
  return response.data
}

export async function saveSystemConfig(config) {
  const response = await axios.post(`${API_BASE_URL}/api/system/config`, config, {
    timeout: 10000,
  })
  return response.data
}

export async function startSystemInspection(config) {
  const response = await axios.post(
    `${API_BASE_URL}/api/system/start`,
    config ? { config } : {},
    { timeout: 15000 },
  )
  return response.data
}

export async function stopSystemInspection() {
  const response = await axios.post(`${API_BASE_URL}/api/system/stop`, null, {
    timeout: 15000,
  })
  return response.data
}

export async function fetchNgLogs({ device = 'auto', limit = 60, signal } = {}) {
  const response = await axios.get(`${API_BASE_URL}/api/logs`, {
    params: { ...scopeParams(device), verdict: 'NOTGOOD', limit },
    timeout: 8000,
    signal,
  })
  return response.data
}

// snapshot_url dari bridge berbentuk path relatif (/snapshots/xxx.jpg).
export function snapshotSrc(path) {
  return path ? `${API_BASE_URL}${path}` : null
}

export const STREAM_URL = `${API_BASE_URL}/api/stream`
export const VIDEO_FEED_URL = `${API_BASE_URL}/api/video_feed`
