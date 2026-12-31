#!/usr/bin/env python3
"""count_openvino_v2.py - Penghitung objek (botol) melewati garis, OpenVINO (Intel iGPU/CPU).

Peningkatan dibanding versi sebelumnya
  Performa  : preprocessing dijalankan DI DALAM model OpenVINO (kirim uint8 NHWC, konversi
              float/skala/BGR->RGB/transpose oleh device), cache kompilasi GPU, pembaca
              kamera di thread terpisah (selalu frame terbaru), NMS hanya untuk model klasik.
  Akurasi   : tracker 2 tahap ala ByteTrack (deteksi confidence rendah menyelamatkan track),
              asosiasi Hungarian (scipy bila ada), prediksi kecepatan yang dihaluskan,
              hitungan berbasis sisi + hysteresis, mode --one-way (lepas ID yang "dicuri"),
              filter ROI & ukuran box, penggabungan box botol terpotong.
  Operasional: folder sesi (events.csv, summary.txt, state.json, video, snapshot),
              statistik botol/menit, MQTT opsional, pemilih garis interaktif (--pick-line).
  Dashboard : vision_config.json menjadi default (garis/arah/verdict-delay/MQTT), payload
              vision/botol/count lengkap (total, in/out, GOOD/NOTGOOD, rate, fps, latensi,
              timestamp +07:00), auto-reconnect MQTT non-blocking.
  Bukti QC  : foto frame + bounding box + ID botol NOTGOOD disimpan otomatis ke
              <folder sesi>/notgood_snapshots/ (matikan dengan --no-notgood-snapshot).
  Live view : HTTP MJPEG ringan (--stream-port, default 8081; 0 = nonaktif) di
              http://0.0.0.0:<port>/video_feed. JPEG hanya di-encode saat ada client
              yang menonton, sehingga CPU 0% ketika preview tidak dipakai.

Contoh
  python count_openvino_v2.py --model best_openvino_model --source 0 --show
  python count_openvino_v2.py --model best_openvino_model --source 0 --pick-line --show
  python count_openvino_v2.py --model best_openvino_model --source video.mp4 --save --show
  python count_openvino_v2.py --model best_openvino_model --source http://IP:8080/video \\
         --line 0.5,0,0.5,1 --one-way --direction in --show

Hotkey (saat --show): q/Esc = berhenti, s = snapshot

MODE KUALITAS (opsional) - hasil: hitungan GOOD dan NOTGOOD terpisah
  A) ADA/TIDAK ADA LABEL (disarankan; tidak perlu kelas 'notgood' saat melatih):
       --bottle-class botol --label-class label
     Model mendeteksi 'botol' dan 'label' (nama atau id kelas). Hanya botol yang dilacak/dihitung;
     label dipakai sebagai bukti. Botol GOOD bila label terlihat di dalam kotaknya pada
     >= --label-min-frames (default 2) frame dalam --label-window (default 30) frame terakhir, selain itu NOTGOOD.
     --verdict-delay N menunda vonis N frame setelah menyeberang garis agar bukti label lebih lengkap.
  B) KELAS LANGSUNG (model punya kelas good/notgood per botol):
       --ng-names notgood        (atau --ng-classes <id>)     bobot sensitivitas: --ng-weight
     Vonis dari jumlah conf kelas selama botol terlacak.
  Tanpa opsi di atas perilaku sama seperti biasa. Hasil: kolom 'kelas' di events.csv, kotak merah
  untuk NOTGOOD, GOOD/NOTGOOD di HUD, state.json, ringkasan, dan MQTT.
"""

import argparse
import base64
import csv
import json
import math
import os
import queue
import signal
import sys
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

if sys.platform.startswith("win"):
    # MSMF + hardware transforms di Windows sering lambat/hang saat membuka webcam.
    os.environ.setdefault("OPENCV_VIDEOIO_MSMF_ENABLE_HW_TRANSFORMS", "0")

import cv2
import numpy as np
import openvino as ov

if os.getenv("KV_PROFILE") == "1":
    _profile = {
        "wait_detector": [],
        "tracker_update": [],
        "assign_labels": [],
        "linecounter_update": [],
        "verdict_ops": [],
        "render": [],
        "imencode": [],
        "video_writer": [],
        "frame_total": [],
    }

    def _profile_report():
        print("\n=== PROFILING (KV_PROFILE=1) ===")
        rows = []
        for k in (
            "wait_detector",
            "tracker_update",
            "assign_labels",
            "linecounter_update",
            "verdict_ops",
            "render",
            "imencode",
            "video_writer",
            "frame_total",
        ):
            v = _profile[k]
            if not v:
                continue
            a = np.array(v)
            rows.append((k, float(a.mean()), float(np.percentile(a, 95))))
        if not rows:
            print("(no samples)")
            return
        total = sum(r[1] for r in rows)
        print(f"{'Stage':<18}{'Mean(ms)':>12}{'P95(ms)':>12}{'%Total':>10}")
        for k, mean, p95 in rows:
            print(f"{k:<18}{mean:>12.3f}{p95:>12.3f}{mean / total * 100:>10.2f}")
else:
    _profile = None

try:  # opsional; tanpa scipy dipakai asosiasi greedy
    from scipy.optimize import linear_sum_assignment
except Exception:  # pragma: no cover
    linear_sum_assignment = None


# ============================================================ konfigurasi
WIB = timezone(timedelta(hours=7))  # zona waktu lokal lini produksi (UTC+7)
CONFIG_NAME = "vision_config.json"
DEFAULT_CONFIG = {
    "mqtt_broker": "192.168.232.196",
    "mqtt_port": 1883,
    "mqtt_topic": "vision/botol/count",
    "line": "0.6,0,0.6,1",
    "direction": "out",
    "verdict_delay": 3,
    "stream_port": 8081,
    # opsional (kompatibel dengan config lama yang tidak memuat key ini)
    "one_way": False,
    "gate_growth": 0.5,
    "gate_max_factor": 2.0,
    "diag": False,
    "conf_low": 0.15,
    "cam_backend": "auto",
    "label_ratio": 0.0,
    "label_tail": 0,
}


def load_config(path):
    """Baca vision_config.json; nilai yang tidak ada memakai DEFAULT_CONFIG."""
    cfg = dict(DEFAULT_CONFIG)
    p = Path(path)
    if p.exists():
        try:
            data = json.loads(p.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict):
                cfg.update(data)
        except Exception as e:
            print(f"[warn] gagal membaca config '{p}': {e}; memakai default")
    return cfg


# ============================================================ pre-processing
def letterbox(img, new_hw, color=(114, 114, 114)):
    h, w = img.shape[:2]
    nh, nw = new_hw
    if (w, h) == (nw, nh):
        return img, 1.0, 0, 0
    r = min(nh / h, nw / w)
    rw, rh = int(round(w * r)), int(round(h * r))
    if (w, h) != (rw, rh):
        img = cv2.resize(img, (rw, rh), interpolation=cv2.INTER_LINEAR)
    dw, dh = (nw - rw) / 2, (nh - rh) / 2
    top, bottom = int(round(dh - 0.1)), int(round(dh + 0.1))
    left, right = int(round(dw - 0.1)), int(round(dw + 0.1))
    img = cv2.copyMakeBorder(
        img, top, bottom, left, right, cv2.BORDER_CONSTANT, value=color
    )
    if img.shape[:2] != (nh, nw):
        img = cv2.resize(img, (nw, nh))
    return img, r, left, top


# ============================================================ filter & merge
def filter_dets(dets, roi, min_h, max_w, max_h, stats=None):
    """Buang deteksi di luar ROI atau dengan ukuran tidak masuk akal.
    stats (opsional): dict dengan list 'roi' dan 'size' untuk diagnostik ringan."""
    if roi is None and not (min_h or max_w or max_h):
        return dets
    out = []
    for d in dets:
        w, h = d[2] - d[0], d[3] - d[1]
        if min_h and h < min_h:
            if stats is not None:
                stats.setdefault("size", []).append(("min_h", d))
            continue
        if max_w and w > max_w:
            if stats is not None:
                stats.setdefault("size", []).append(("max_w", d))
            continue
        if max_h and h > max_h:
            if stats is not None:
                stats.setdefault("size", []).append(("max_h", d))
            continue
        if roi is not None:
            cx, cy = (d[0] + d[2]) / 2, (d[1] + d[3]) / 2
            if not (roi[0] <= cx <= roi[2] and roi[1] <= cy <= roi[3]):
                if stats is not None:
                    stats.setdefault("roi", []).append(d)
                continue
        out.append(d)
    return out


def merge_x_overlap(dets, min_overlap=0.4, max_w_ratio=1.4, max_gap=0.0):
    """Gabungkan box yang sejajar horizontal (potongan botol yang terdeteksi terpisah).
    dets: list (x1,y1,x2,y2,conf,cls). min_overlap<=0 -> nonaktif."""
    if min_overlap <= 0 or len(dets) <= 1:
        return dets
    boxes = sorted((list(d) for d in dets), key=lambda d: d[0])
    changed = True
    while changed:
        changed = False
        merged = []
        for d in boxes:
            for m in merged:
                inter = min(m[2], d[2]) - max(m[0], d[0])
                min_w = max(1e-6, min(m[2] - m[0], d[2] - d[0]))
                max_w = max(m[2] - m[0], d[2] - d[0])
                new_w = max(m[2], d[2]) - min(m[0], d[0])
                gap = max(m[1], d[1]) - min(m[3], d[3])
                max_h = max(m[3] - m[1], d[3] - d[1])
                ok_gap = max_gap <= 0 or gap <= max_gap * max_h
                if (
                    inter / min_w >= min_overlap
                    and new_w <= max_w_ratio * max_w
                    and ok_gap
                ):
                    if d[4] > m[4]:
                        m[4], m[5] = d[4], d[5]
                    m[0], m[1] = min(m[0], d[0]), min(m[1], d[1])
                    m[2], m[3] = max(m[2], d[2]), max(m[3], d[3])
                    changed = True
                    break
            else:
                merged.append(d)
        boxes = sorted(merged, key=lambda d: d[0])
    return [tuple(b) for b in boxes]


# ============================================================ detektor async
class AsyncDetector:
    def __init__(
        self,
        model_path,
        device="AUTO",
        conf_min=0.15,
        iou=0.5,
        classes=None,
        imgsz=None,
        num_requests=2,
        perf_hint="LATENCY",
        cache_dir=None,
    ):
        p = Path(model_path)
        xml = next(p.glob("*.xml")) if p.is_dir() else p
        self.core = ov.Core()
        if cache_dir:
            try:
                Path(cache_dir).mkdir(parents=True, exist_ok=True)
                self.core.set_property({"CACHE_DIR": str(cache_dir)})
            except Exception as e:
                print(f"[warn] CACHE_DIR gagal: {e}")

        self.n_out = 1

        def load():
            m = self.core.read_model(str(xml))
            self.n_out = len(m.outputs)
            if (
                len(m.outputs) > 1
            ):  # model segmentasi: mask tidak dipakai -> pangkas cabangnya
                try:
                    m = ov.Model([m.output(0)], m.get_parameters(), "det_only")
                except Exception as e:
                    print(
                        f"[warn] gagal memangkas output mask ({e}); pakai model penuh"
                    )
            if imgsz:
                try:
                    shp = m.input(0).shape
                    if len(shp) == 4 and shp[1] == 3:
                        m.reshape({0: [1, 3, imgsz, imgsz]})
                except Exception as e:
                    print(f"[warn] reshape gagal ({e}); pakai ukuran asli model")
            return m

        model = load()
        try:
            shp = model.input(0).shape
            self.h, self.w = int(shp[2]), int(shp[3])
        except Exception:  # model dinamis
            self.h = self.w = int(imgsz or 640)
            model.reshape({0: [1, 3, self.h, self.w]})

        # Preprocessing di dalam model: u8 NHWC -> f32 NCHW, BGR->RGB, /255 (dikerjakan device)
        self.ov_preproc = False
        try:
            from openvino.preprocess import PrePostProcessor

            ppp = PrePostProcessor(model)
            ppp.input().tensor().set_element_type(ov.Type.u8).set_layout(
                ov.Layout("NHWC")
            )
            ppp.input().model().set_layout(ov.Layout("NCHW"))
            ppp.input().preprocess().reverse_channels().convert_element_type(
                ov.Type.f32
            ).scale(255.0)
            model = ppp.build()
            self.ov_preproc = True
        except Exception as e:
            print(f"[warn] preprocessing-in-model gagal ({e}); pakai preprocessing CPU")
            model = load()

        config = {"PERFORMANCE_HINT": perf_hint}
        try:
            self.compiled = self.core.compile_model(model, device, config)
        except Exception as e:
            print(f"[error] gagal compile ke '{device}': {e}")
            print(f"[info] device tersedia: {self.core.available_devices}")
            print("[info] fallback ke CPU...")
            self.compiled = self.core.compile_model(model, "CPU", config)
            device = "CPU"
        try:
            self.exec_device = str(self.compiled.get_property("EXECUTION_DEVICES"))
        except Exception:
            self.exec_device = device

        self.conf_min, self.iou = conf_min, iou
        self.classes = set(classes) if classes else None
        self.names = self._load_names(xml.parent)

        self.queue = ov.AsyncInferQueue(self.compiled, jobs=num_requests)
        self.queue.set_callback(self._on_done)
        self._results = {}

        dummy = self._blob(np.zeros((self.h, self.w, 3), np.uint8))
        for _ in range(3):  # warmup
            try:
                self.compiled(dummy)
            except Exception:
                break
        print(
            f"[info] device={self.exec_device} | input {self.w}x{self.h} | "
            f"jobs={num_requests} | hint={perf_hint} | preproc-in-model={self.ov_preproc}"
        )

    @staticmethod
    def _load_names(folder):
        meta = folder / "metadata.yaml"
        if meta.exists():
            try:
                import yaml

                names = yaml.safe_load(meta.read_text(encoding="utf-8")).get(
                    "names", {}
                )
                return {int(k): str(v) for k, v in names.items()}
            except Exception:
                pass
        return {}

    def _blob(self, img):
        if self.ov_preproc:
            return np.ascontiguousarray(img)[None]  # (1,H,W,3) uint8
        return cv2.dnn.blobFromImage(img, 1 / 255.0, swapRB=True)  # (1,3,H,W) float32

    def submit(self, frame_id, frame):
        img, r, px, py = letterbox(frame, (self.h, self.w))
        self.queue.start_async(
            {0: self._blob(img)}, userdata=(frame_id, r, px, py, frame.shape[:2])
        )

    def try_get(self, frame_id):
        return self._results.pop(frame_id, None)

    def wait_all(self):
        self.queue.wait_all()

    def _on_done(self, request, userdata):
        frame_id, r, px, py, hw = userdata
        try:
            out = request.get_output_tensor(0).data
            self._results[frame_id] = self._post(out, r, px, py, hw)
        except Exception as e:  # tanpa ini hasil tak pernah ada & antrean macet
            print(f"[warn] post-process frame {frame_id} gagal: {e}")
            self._results[frame_id] = []

    def _post(self, out, r, px, py, hw):
        out = np.squeeze(out, 0)
        # NMS-free (YOLO26/v10): baris = deteksi [x1,y1,x2,y2,conf,cls, (koef mask...)]
        e2e = out.shape[0] > out.shape[1] and out.shape[1] >= 6
        if e2e:
            xyxy, conf, cls = out[:, :4].copy(), out[:, 4], out[:, 5].astype(int)
            keep = conf >= self.conf_min
            xyxy, conf, cls = xyxy[keep], conf[keep], cls[keep]
        else:
            if out.shape[0] < out.shape[1]:
                out = out.T
            nc = (
                len(self.names)
                if self.names
                else out.shape[1] - 4 - (32 if self.n_out >= 2 else 0)
            )
            scores = out[:, 4 : 4 + nc]
            cls = scores.argmax(1)
            conf = scores[np.arange(len(scores)), cls]
            keep = conf >= self.conf_min
            out, conf, cls = out[keep], conf[keep], cls[keep]
            cx, cy, w, h = out[:, 0], out[:, 1], out[:, 2], out[:, 3]
            xyxy = np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], 1)
        if self.classes is not None and len(cls):
            m = np.isin(cls, list(self.classes))
            xyxy, conf, cls = xyxy[m], conf[m], cls[m]
        if len(conf) == 0:
            return []
        xyxy[:, [0, 2]] = (xyxy[:, [0, 2]] - px) / r
        xyxy[:, [1, 3]] = (xyxy[:, [1, 3]] - py) / r
        H, W = hw
        xyxy[:, [0, 2]] = xyxy[:, [0, 2]].clip(0, W - 1)
        xyxy[:, [1, 3]] = xyxy[:, [1, 3]].clip(0, H - 1)
        if e2e:
            idx = range(len(conf))
        else:
            # NMS PER KELAS: kotak kelas berbeda (mis. botol vs label) tidak saling menekan
            tl = [
                [
                    float(b[0]) + 10000.0 * int(c),
                    float(b[1]),
                    float(b[2] - b[0]),
                    float(b[3] - b[1]),
                ]
                for b, c in zip(xyxy, cls)
            ]
            idx = cv2.dnn.NMSBoxes(
                tl, conf.astype(float).tolist(), self.conf_min, self.iou
            )
            idx = np.array(idx).flatten().astype(int) if len(idx) else []
        return [(*xyxy[i].tolist(), float(conf[i]), int(cls[i])) for i in idx]


# ============================================================ pelacak 2 tahap
class Tracker:
    """Pelacak ala ByteTrack yang ringan.
    Tahap 1: track <-> deteksi confidence tinggi. Tahap 2: track yang tersisa <-> deteksi
    confidence rendah (botol terhalang/terpotong). Track baru hanya lahir dari conf tinggi.
    Asosiasi Hungarian bila scipy ada, kalau tidak greedy.

    Gate asosiasi melebar saat track miss (agar objek cepat tidak mudah putus), tetapi
    DIBATASI oleh gate_max_factor (default 2x max_dist). Tanpa batas ini, track lama di
    tepi kanan yang sudah dihitung dapat "mencuri" botol baru di tepi kiri setelah cukup
    banyak miss (gate = max_dist * (1 + 0.5 * miss) bisa mencapai seluruh lebar frame),
    sehingga status counted/verdict ikut terbawa ke botol baru."""

    def __init__(
        self,
        max_dist=80.0,
        max_age=15,
        point="center",
        conf_high=0.35,
        gate_growth=0.5,
        gate_max_factor=2.0,
        debug=False,
    ):
        self.max_dist, self.max_age, self.point = max_dist, max_age, point
        self.conf_high = conf_high
        self.gate_growth = max(0.0, float(gate_growth))
        self.gate_max_factor = float(gate_max_factor)
        self.debug = debug
        self.tracks, self.next_id = {}, 1
        self.frame_count = 0
        self.n_born = self.n_stale = self.n_stale_uncounted = 0
        # diagnostik funnel: deteksi rendah yang tidak punya track pasangan tidak bisa
        # melahirkan track baru (track baru hanya dari deteksi conf tinggi).
        self.n_high = self.n_low = self.n_low_unmatched = 0
        self.last_stats = {
            "high": 0,
            "low": 0,
            "low_unmatched": [],
            "born": 0,
            "stale": 0,
            "stage1": 0,
            "stage2": 0,
        }

    def _log(self, msg):
        if self.debug:
            print(f"[track] f={self.frame_count} {msg}")

    def _pt(self, d):
        cy = {"center": (d[1] + d[3]) / 2, "bottom": d[3], "top": d[1]}[self.point]
        return ((d[0] + d[2]) / 2, cy)

    def _cost(self, t, d, c, gate):
        k = t["miss"] + 1
        px, py = t["pos"][0] + t["vel"][0] * k, t["pos"][1] + t["vel"][1] * k
        dist = math.hypot(px - c[0], py - c[1])
        grow = 1.0 + self.gate_growth * t["miss"]
        if self.gate_max_factor > 0:
            grow = min(grow, self.gate_max_factor)
        limit = self.max_dist * grow * gate
        if dist > limit:
            return None
        h1, h2 = max(t["det"][3] - t["det"][1], 1.0), max(d[3] - d[1], 1.0)
        w1, w2 = max(t["det"][2] - t["det"][0], 1.0), max(d[2] - d[0], 1.0)
        pen = 0.25 * abs(math.log(h2 / h1)) + 0.25 * abs(math.log(w2 / w1))
        return dist / limit + pen

    def _match(self, tids, det_idx, dets, cents, gate):
        if not tids or not det_idx:
            return [], list(tids), list(det_idx)
        INF = 1e6
        cost = np.full((len(tids), len(det_idx)), INF)
        for i, tid in enumerate(tids):
            for j, di in enumerate(det_idx):
                c = self._cost(self.tracks[tid], dets[di], cents[di], gate)
                if c is not None:
                    cost[i, j] = c
        if linear_sum_assignment is not None:
            ri, ci = linear_sum_assignment(cost)
            pairs = [(i, j) for i, j in zip(ri, ci) if cost[i, j] < INF]
        else:
            flat = sorted(
                (cost[i, j], i, j)
                for i in range(len(tids))
                for j in range(len(det_idx))
                if cost[i, j] < INF
            )
            ui, uj, pairs = set(), set(), []
            for _, i, j in flat:
                if i in ui or j in uj:
                    continue
                ui.add(i)
                uj.add(j)
                pairs.append((i, j))
        mt = {tids[i] for i, _ in pairs}
        md = {det_idx[j] for _, j in pairs}
        return (
            [(tids[i], det_idx[j]) for i, j in pairs],
            [t for t in tids if t not in mt],
            [d for d in det_idx if d not in md],
        )

    def _apply(self, tid, d, c):
        t = self.tracks[tid]
        frames = t["miss"] + 1
        t["prev"], t["pos"] = t["pos"], c
        nv = ((c[0] - t["prev"][0]) / frames, (c[1] - t["prev"][1]) / frames)
        if t["hits"] > 1:  # haluskan agar tidak berisik
            nv = (0.5 * t["vel"][0] + 0.5 * nv[0], 0.5 * t["vel"][1] + 0.5 * nv[1])
        t["vel"] = nv
        t["miss"], t["hits"], t["det"] = 0, t["hits"] + 1, d
        t["votes"][d[5]] = t["votes"].get(d[5], 0.0) + d[4]  # suara kelas (conf)

    def update(self, dets):
        self.frame_count += 1
        cents = [self._pt(d) for d in dets]
        high = [i for i, d in enumerate(dets) if d[4] >= self.conf_high]
        low = [i for i, d in enumerate(dets) if d[4] < self.conf_high]
        self.n_high += len(high)
        self.n_low += len(low)
        m1, ut, ud = self._match(list(self.tracks), high, dets, cents, 1.0)
        m2, ut2, ul = self._match(ut, low, dets, cents, 0.7)
        self.n_low_unmatched += len(ul)
        active = set()
        stale_n = 0
        for tid, di in m1 + m2:
            t = self.tracks[tid]
            prev_miss = t["miss"]
            self._apply(tid, dets[di], cents[di])
            if prev_miss >= 2:
                self._log(
                    f"reacquire id={tid} after_miss={prev_miss} pos=({cents[di][0]:.1f},{cents[di][1]:.1f})"
                )
            active.add(tid)
        for tid in ut2:
            t = self.tracks[tid]
            t["miss"] += 1
            if t["miss"] > self.max_age:
                self.n_stale += 1
                if not t["counted"]:
                    self.n_stale_uncounted += 1
                stale_n += 1
                self._log(
                    f"stale-drop id={tid} hits={t['hits']} counted={t['counted']} "
                    f"ref={t.get('ref')} last=({t['pos'][0]:.1f},{t['pos'][1]:.1f})"
                )
                del self.tracks[tid]
        for di in ud:  # track baru hanya dari deteksi conf tinggi
            # Track baru selalu mulai netral: belum dihitung, ref garis belum ditentukan,
            # verdict belum final (status/warna tidak diwarisi dari track lain).
            self.tracks[self.next_id] = dict(
                pos=cents[di],
                prev=cents[di],
                vel=(0.0, 0.0),
                miss=0,
                hits=1,
                counted=False,
                state="tracking",
                ref=None,
                det=dets[di],
                votes={dets[di][5]: dets[di][4]},
                born_f=self.frame_count,
            )
            self.n_born += 1
            self._log(
                f"born id={self.next_id} pos=({cents[di][0]:.1f},{cents[di][1]:.1f}) "
                f"conf={dets[di][4]:.2f}"
            )
            active.add(self.next_id)
            self.next_id += 1
        self.last_stats = {
            "high": len(high),
            "low": len(low),
            "low_unmatched": [dets[i] for i in ul],
            "born": len(ud),
            "stale": stale_n,
            "stage1": len(m1),
            "stage2": len(m2),
        }
        return {tid: self.tracks[tid] for tid in active}


# ============================================================ geometri & penghitung garis
def side(p, a, b):
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def parse_line(text, w, h):
    v = [float(x) for x in text.split(",")]
    if len(v) != 4:
        raise SystemExit("--line harus 4 angka: x1,y1,x2,y2")
    if all(0 <= x <= 1 for x in v):
        v = [v[0] * w, v[1] * h, v[2] * w, v[3] * h]
    return (v[0], v[1]), (v[2], v[3])


def parse_roi(text, w, h):
    if not text:
        return None
    v = [float(x) for x in text.split(",")]
    if len(v) != 4:
        raise SystemExit("--roi harus 4 angka: x1,y1,x2,y2")
    if all(0 <= x <= 1 for x in v):
        v = [v[0] * w, v[1] * h, v[2] * w, v[3] * h]
    return tuple(v)


class LineCounter:
    """Hitungan berbasis sisi + hysteresis.
    - Setiap track mengingat sisi awalnya (ref). Dihitung saat sudah di seberang garis
      lebih dari `hyst` piksel -> kebal jitter, dan tidak hilang walau umur track < min_hits
      saat melintas (dihitung begitu min_hits terpenuhi).
    - Track yang lahir di seberang garis tidak pernah dihitung (ID baru setelah garis aman).
    - one_way: track yang sudah dihitung lalu kembali ke sisi awal (mis. ID-nya "dicuri"
      botol baru di belakang) dilepas, sehingga botol baru itu bisa dihitung."""

    def __init__(
        self, a, b, hyst=10.0, direction="any", min_hits=3, one_way=False, debug=False
    ):
        self.a, self.b, self.hyst = a, b, hyst
        self.direction, self.min_hits, self.one_way = direction, min_hits, one_way
        self.debug = debug
        self.len = max(math.hypot(b[0] - a[0], b[1] - a[1]), 1e-6)
        self.n_in = self.n_out = self.releases = self.rejected = 0
        self.n_start_pos = self.n_start_neg = 0
        self.frame_count = 0

    @property
    def total(self):
        return self.n_in + self.n_out

    def _log(self, msg):
        if self.debug:
            print(f"[line] f={self.frame_count} {msg}")

    def update(self, active):
        self.frame_count += 1
        events = []
        for tid, t in active.items():
            d = side(t["pos"], self.a, self.b) / self.len  # jarak bertanda (piksel)
            # Tentukan sisi referensi hanya saat track benar-benar di luar zona mati.
            # Track yang lahir di dekat garis tidak langsung diberi ref dari posisi noise.
            if t.get("ref") is None:
                if abs(d) < self.hyst:
                    if not t.get("_ref_wait"):
                        t["_ref_wait"] = True
                        self._log(f"wait-ref id={tid} d={d:.1f} (di dalam hysteresis)")
                    continue
                t["ref"] = -1 if d < 0 else 1
                if t["ref"] < 0:
                    self.n_start_neg += 1
                else:
                    self.n_start_pos += 1
                self._log(
                    f"ref id={tid} side={'kanan' if t['ref'] < 0 else 'kiri'} d={d:.1f}"
                )
            on_ref_side = (d < 0) == (t["ref"] < 0)
            if t["counted"]:
                if self.one_way and abs(d) >= self.hyst and on_ref_side:
                    t["counted"] = False
                    t["state"] = "tracking"
                    t["_dir_rejected"] = None
                    self.releases += 1
                    self._log(
                        f"release id={tid} kembali ke sisi awal d={d:.1f} "
                        f"pos=({t['pos'][0]:.1f},{t['pos'][1]:.1f})"
                    )
                continue
            if t["hits"] < self.min_hits:
                continue
            if abs(d) >= self.hyst and not on_ref_side:
                going_in = t["ref"] < 0
                direction = "in" if going_in else "out"
                if self.direction not in ("any", direction):
                    # Jangan menandai counted (hijau) bila arah tidak diminta.
                    if t.get("_dir_rejected") != direction:
                        t["_dir_rejected"] = direction
                        self.rejected += 1
                        self._log(
                            f"reject id={tid} arah={direction} diminta={self.direction} "
                            f"d={d:.1f} pos=({t['pos'][0]:.1f},{t['pos'][1]:.1f})"
                        )
                    continue
                t["counted"] = True
                t["state"] = "counted"
                self.n_in += int(going_in)
                self.n_out += int(not going_in)
                self._log(
                    f"count id={tid} arah={direction} d={d:.1f} "
                    f"pos=({t['pos'][0]:.1f},{t['pos'][1]:.1f})"
                )
                events.append(
                    dict(
                        tid=tid,
                        direction=direction,
                        cx=t["pos"][0],
                        cy=t["pos"][1],
                        conf=t["det"][4],
                        votes=dict(t["votes"]),
                    )
                )
        return events


def quality_verdict(votes, ng_set, ng_weight=1.0):
    """Mode B: vonis 'notgood'/'good' dari suara kelas (jumlah conf per kelas)."""
    if not ng_set:
        return None
    ng = sum(v for c, v in votes.items() if c in ng_set) * ng_weight
    ok = sum(v for c, v in votes.items() if c not in ng_set)
    return "notgood" if ng > ok else "good"


def label_verdict(hist, min_ratio=0.0, min_frames=2, tail=0):
    """Mode A: GOOD bila label terlihat di >= min_frames frame (dan >= min_ratio bila > 0) pada
    jendela riwayat track. Berbasis JUMLAH frame agar botol yang labelnya baru terlihat setelah
    masuk penuh ke layar (awalnya terpotong/terhalang) tidak salah dinilai NOTGOOD.
    tail > 0: hanya N frame terakhir jendela (paling dekat dengan garis hitung) yang dinilai,
    sehingga label yang berkedip/hilang tepat sebelum garis tidak lolos sebagai GOOD.
    None bila belum ada data."""
    verdict, _ = label_verdict_detail(hist, min_ratio, min_frames, tail)
    return verdict


def label_verdict_detail(hist, min_ratio=0.0, min_frames=2, tail=0):
    """Sama seperti label_verdict, tetapi ikut mengembalikan alasan vonis (untuk log)."""
    if not hist:
        return None, "belum ada riwayat label"
    h = list(hist)
    if tail and tail > 0:
        h = h[-tail:]
    if not h:
        return None, "jendela label kosong"
    seen = sum(h)
    n = len(h)
    ratio = seen / n
    ok_frames = seen >= min_frames
    ok_ratio = ratio >= min_ratio if min_ratio > 0 else True
    verdict = "good" if (ok_frames and ok_ratio) else "notgood"
    reason = (
        f"label {seen}/{n} frame (rasio {ratio:.0%})"
        + (f" tail={tail}" if tail > 0 else "")
        + f" | butuh >= {min_frames} frame"
        + (f" & rasio >= {min_ratio:.0%}" if min_ratio > 0 else "")
    )
    return verdict, reason


def resolve_cls(spec, names):
    """'botol' atau '0' -> id kelas (nama dicocokkan tanpa peduli huruf besar/kecil)."""
    spec = str(spec).strip()
    if spec.lstrip("-").isdigit():
        return int(spec)
    for k, v in names.items():
        if v.lower() == spec.lower():
            return int(k)
    raise SystemExit(f"Kelas '{spec}' tidak ada di model. Kelas yang ada: {names}")


def assign_labels(active, label_dets, window, margin=0.0):
    """Catat per track (tiap frame) apakah ada label di dalam kotak botolnya.
    margin = pelebaran kotak botol (fraksi lebar/tinggi) saat memeriksa pusat label.
    Satu label hanya dimiliki satu botol: yang kotaknya memuat pusat label dan pusatnya terdekat."""
    owner = set()
    for ld in label_dets:
        lx, ly = (ld[0] + ld[2]) / 2, (ld[1] + ld[3]) / 2
        best, bd = None, None
        for tid, t in active.items():
            x1, y1, x2, y2 = t["det"][:4]
            mx, my = (x2 - x1) * margin, (y2 - y1) * margin
            if x1 - mx <= lx <= x2 + mx and y1 - my <= ly <= y2 + my:
                d = abs(lx - (x1 + x2) / 2)
                if bd is None or d < bd:
                    best, bd = tid, d
        if best is not None:
            owner.add(best)
    for tid, t in active.items():
        t.setdefault("lblh", deque(maxlen=window)).append(tid in owner)


# ============================================================ sumber video
class LiveReader:
    """Baca kamera/stream di thread terpisah; selalu simpan frame TERBARU (anti-lag)."""

    def __init__(self, cap):
        self.cap = cap
        self.lock = threading.Lock()
        self.new = threading.Event()
        self.frame, self.ts, self.n = None, 0.0, 0
        self.ok, self.stop = True, False
        self.t0 = time.time()
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        fails = 0
        while not self.stop:
            ok, f = self.cap.read()
            if not ok:
                fails += 1
                if fails > 30:
                    self.ok = False
                    self.new.set()
                    return
                time.sleep(0.05)
                continue
            fails = 0
            with self.lock:
                self.frame, self.ts, self.n = f, time.time() - self.t0, self.n + 1
            self.new.set()

    def read(self, timeout=2.0):
        if not self.new.wait(timeout):
            return None
        self.new.clear()
        if not self.ok:
            return None
        with self.lock:
            return self.frame, self.ts, self.n


class AsyncVideoWriter:
    """Penulis video non-blocking: encode/write di thread terpisah.

    Secara bawaan frame disalin saat masuk antrean agar aman dari modifikasi
    anotasi/HUD berikutnya. Pemanggil yang menyerahkan kepemilikan frame (tidak
    mengubah frame lagi setelah ``write``) dapat memakai ``copy=False`` untuk
    menghindari salinan penuh frame. Bila antrean penuh, frame dibuang dan
    dihitung di ``dropped``.

    Ukuran antrean dibatasi pula oleh anggaran memori (default 64 MB) agar
    video 720p/1080p tidak menahan puluhan frame penuh di RAM.
    """

    def __init__(
        self,
        path,
        fourcc,
        fps,
        frame_size,
        maxsize=60,
        max_bytes=64 * 1024 * 1024,
    ):
        self.path = str(path)
        self.writer = cv2.VideoWriter(self.path, fourcc, fps, frame_size)
        frame_bytes = max(1, int(frame_size[0]) * int(frame_size[1]) * 3)
        mem_cap = max(2, int(max_bytes // frame_bytes))
        maxsize = max(2, min(int(maxsize), mem_cap))
        self.queue = queue.Queue(maxsize=maxsize)
        self.maxsize = maxsize
        self.dropped = 0
        self.written = 0
        self._closed = False
        self._error = None
        self._thread = threading.Thread(
            target=self._run, name="AsyncVideoWriter", daemon=True
        )
        self._thread.start()

    def _run(self):
        while True:
            frame = self.queue.get()
            try:
                if frame is None:
                    break
                self.writer.write(frame)
                self.written += 1
            except Exception as e:
                if self._error is None:
                    self._error = e
            finally:
                self.queue.task_done()

    def write(self, frame, copy=True):
        if self._closed:
            return False
        if self.queue.full():
            self.dropped += 1
            return False
        try:
            self.queue.put_nowait(frame.copy() if copy else frame)
            return True
        except queue.Full:
            self.dropped += 1
            return False

    def release(self):
        if self._closed:
            return
        self._closed = True
        # Sentinel di ujung antrean memastikan semua frame yang sudah masuk
        # dikuras dulu sebelum thread berhenti dan VideoWriter asli ditutup.
        self.queue.put(None)
        self._thread.join()
        try:
            self.writer.release()
        except Exception as e:
            if self._error is None:
                self._error = e
        if self._error is not None:
            print(f"[warn] AsyncVideoWriter {self.path}: {self._error}")


def pick_line(frame):
    """Klik 2 titik pada frame untuk menentukan garis. Mengembalikan 'x1,y1,x2,y2' (0-1)."""
    h, w = frame.shape[:2]
    scale = min(1.0, 1000.0 / w)
    disp = (
        cv2.resize(frame, (int(w * scale), int(h * scale)))
        if scale < 1
        else frame.copy()
    )
    pts = []

    def on_mouse(ev, x, y, *_):
        if ev == cv2.EVENT_LBUTTONDOWN:
            if len(pts) >= 2:
                pts.clear()
            pts.append((x, y))

    win = "Pilih garis: klik 2 titik | Enter=OK | r=ulang | Esc=batal"
    cv2.namedWindow(win)
    cv2.setMouseCallback(win, on_mouse)
    while True:
        view = disp.copy()
        for p in pts:
            cv2.circle(view, p, 5, (0, 0, 255), -1)
        if len(pts) == 2:
            cv2.line(view, pts[0], pts[1], (0, 0, 255), 2)
        cv2.imshow(win, view)
        k = cv2.waitKey(30) & 0xFF
        if k in (13, 10) and len(pts) == 2:
            break
        if k == ord("r"):
            pts.clear()
        if k == 27:
            pts.clear()
            break
    cv2.destroyWindow(win)
    if len(pts) != 2:
        return None
    dh, dw = disp.shape[:2]
    (x1, y1), (x2, y2) = pts
    return f"{x1 / dw:.4f},{y1 / dh:.4f},{x2 / dw:.4f},{y2 / dh:.4f}"


# ============================================================ live preview MJPEG
class PreviewStream:
    """HTTP MJPEG ringan untuk Web HMI (dipantau lewat bridge port 3001).

    - Server hanya hidup bila port > 0 dan berjalan di daemon thread (bind 0.0.0.0).
    - Frame anotasi terbaru hanya DISIMPAN (referensi disalin) saat ada client aktif.
    - Resize maksimal lebar 640px, JPEG quality 65, dibatasi ~12 FPS, dan encoding
      dikerjakan di thread client -> nol beban CPU saat preview tidak ditonton.
    """

    def __init__(self, port, max_width=640, fps=12.0, quality=65):
        try:
            self.port = int(port)
        except (TypeError, ValueError):
            self.port = 0
        self.max_width = int(max_width)
        self.interval = 1.0 / max(float(fps), 1.0)
        self.quality = int(quality)
        self.active = self.port > 0
        self._cond = threading.Condition(threading.Lock())
        self._frame = None
        self._seq = 0
        self._clients = 0
        self._closed = False
        self._server = None
        self._thread = None

    # ---------- lifecycle ----------
    def start(self):
        if not self.active:
            print("[preview] MJPEG nonaktif (--stream-port 0)")
            return False
        try:
            server = ThreadingHTTPServer(("0.0.0.0", self.port), self._build_handler())
        except OSError as e:
            print(f"[warn] preview MJPEG gagal bind 0.0.0.0:{self.port}: {e}")
            self.active = False
            return False
        server.daemon_threads = True
        self._server = server
        self._thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.2},
            name="preview-http",
            daemon=True,
        )
        self._thread.start()
        print(
            f"[preview] MJPEG aktif: http://0.0.0.0:{self.port}/video_feed "
            f"(client {self._clients})"
        )
        return True

    def close(self):
        """Hentikan server & lepaskan port (dipanggil dari finally main)."""
        if self._closed:
            return
        self._closed = True
        with self._cond:
            self._cond.notify_all()
        if self._server is not None:
            try:
                self._server.shutdown()
            except Exception:
                pass
            try:
                self._server.server_close()
            except Exception:
                pass
            self._server = None
        if self.active:
            print("[preview] MJPEG dihentikan")

    # ---------- data path ----------
    def publish(self, frame):
        """Simpan frame anotasi terbaru; tidak melakukan apa pun tanpa penonton."""
        if not self.active or frame is None or self._clients <= 0:
            return
        with self._cond:
            self._frame = frame.copy()
            self._seq += 1
            self._cond.notify_all()

    @property
    def has_clients(self):
        """True bila ada client /video_feed yang sedang menonton."""
        return self._clients > 0

    def _next_frame(self, last_seq):
        with self._cond:
            while not self._closed and self._seq == last_seq:
                if not self._cond.wait(timeout=1.0):
                    return None, last_seq
            if self._closed:
                return None, last_seq
            return self._frame, self._seq

    def _encode(self, frame):
        if frame is None:
            return None
        h, w = frame.shape[:2]
        if w > self.max_width:
            scale = self.max_width / float(w)
            frame = cv2.resize(
                frame,
                (self.max_width, max(1, int(round(h * scale)))),
                interpolation=cv2.INTER_AREA,
            )
        ok, jpg = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, self.quality])
        return jpg.tobytes() if ok else None

    def _serve_client(self, handler):
        handler.send_response(200)
        handler.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
        handler.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        handler.send_header("Pragma", "no-cache")
        handler.send_header("Connection", "close")
        handler.end_headers()

        self._clients += 1
        last_seq, last_ts = -1, 0.0
        try:
            while not self._closed:
                frame, seq = self._next_frame(last_seq)
                if frame is None:
                    if self._closed:
                        break
                    continue
                last_seq = seq

                wait = self.interval - (time.time() - last_ts)
                if wait > 0:
                    time.sleep(wait)

                data = self._encode(frame)
                if data is None:
                    continue
                last_ts = time.time()

                handler.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\n")
                handler.wfile.write(
                    f"Content-Length: {len(data)}\r\n\r\n".encode("ascii")
                )
                handler.wfile.write(data)
                handler.wfile.write(b"\r\n")
                handler.wfile.flush()
        except (BrokenPipeError, ConnectionError, OSError):
            pass
        finally:
            self._clients = max(0, self._clients - 1)
            try:
                handler.close_connection = True
            except Exception:
                pass

    def _build_handler(self):
        owner = self

        class Handler(BaseHTTPRequestHandler):
            server_version = "VisionPreview/1.0"

            def log_message(self, fmt, *args):  # jangan banjiri konsol pipeline
                return

            def do_GET(self):
                path = urlsplit(self.path).path
                if path in ("/video_feed", "/video_feed/"):
                    owner._serve_client(self)
                    return
                if path in ("/", "/health"):
                    body = json.dumps(
                        {
                            "ok": True,
                            "endpoint": "/video_feed",
                            "clients": owner._clients,
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_error(404, "Not Found")

        return Handler


def encode_thumb_b64(img, max_w=480, quality=70):
    """Perkecil gambar lalu encode JPEG base64 (untuk payload MQTT foto NOTGOOD)."""
    h, w = img.shape[:2]
    if w > max_w:
        img = cv2.resize(
            img, (max_w, int(round(h * max_w / w))), interpolation=cv2.INTER_AREA
        )
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return base64.b64encode(buf.tobytes()).decode("ascii") if ok else None


# ============================================================ MQTT (opsional)
def mqtt_payload(
    device_id,
    total,
    n_in,
    n_out,
    good,
    notgood,
    verdict,
    bottle_id,
    rate_per_min,
    fps,
    latency_ms,
    timestamp=None,
    snapshot_b64=None,
    snapshot_name=None,
):
    """Payload standar untuk dashboard: satu event = satu botol yang sudah divonis.

    snapshot_b64 hanya ada untuk vonis NOTGOOD (Edge -> bridge; bridge menyimpan file
    dan menggantinya dengan snapshot_url). Payload GOOD tidak berubah.
    """
    payload = {
        "device_id": device_id,
        "total_count": int(total),
        "in_count": int(n_in),
        "out_count": int(n_out),
        "good_count": int(good),
        "notgood_count": int(notgood),
        "verdict": (verdict or "UNKNOWN").upper(),
        "bottle_id": int(bottle_id),
        "rate_per_min": round(float(rate_per_min), 2),
        "fps": round(float(fps), 2),
        "latency_ms": round(float(latency_ms), 2),
        "timestamp": timestamp or datetime.now(WIB).isoformat(timespec="seconds"),
    }
    if snapshot_b64:
        payload["snapshot_b64"] = snapshot_b64
        if snapshot_name:
            payload["snapshot_name"] = snapshot_name
    return payload


class Mqtt:
    """Publisher MQTT non-blocking + auto-reconnect.

    connect_async()/loop_start() membuat percobaan koneksi (dan reconnect) berjalan di thread
    paho, jadi loop kamera tidak pernah menunggu broker. Payload masuk antrean kecil; saat
    koneksi pulih antrean dikirim ulang tanpa menghentikan pipeline.
    """

    def __init__(self, broker, port, topic, device_id, print_payload=False):
        self.client, self.topic, self.device_id = None, topic, device_id
        self.print_payload = print_payload
        self.connected = False
        self._closed = False
        self._queue = queue.Queue(maxsize=200)
        if not broker:
            print("[info] MQTT nonaktif (broker kosong)")
            return
        try:
            import paho.mqtt.client as mqtt

            try:
                c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
            except AttributeError:  # paho 1.x
                c = mqtt.Client()
            c.on_connect = self._on_connect
            c.on_disconnect = self._on_disconnect
            try:
                c.reconnect_delay_set(min_delay=1, max_delay=30)
            except Exception:
                pass
            c.connect_async(broker, port, keepalive=60)
            c.loop_start()
            self.client = c
            threading.Thread(
                target=self._worker, name="mqtt-publisher", daemon=True
            ).start()
            print(f"[mqtt] auto-connect {broker}:{port} topik '{topic}' (non-blocking)")
        except Exception as e:
            print(f"[warn] MQTT nonaktif: {e}")

    @staticmethod
    def _rc_value(reason_code):
        return getattr(reason_code, "value", reason_code)

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        try:
            ok = int(self._rc_value(reason_code)) == 0
        except Exception:
            ok = not getattr(reason_code, "is_failure", False)
        if ok:
            self.connected = True
            print(f"[mqtt] terhubung, topik '{self.topic}'")
        else:
            self.connected = False
            print(f"[warn] MQTT ditolak broker: {reason_code}")

    def _on_disconnect(self, client, userdata, *args):
        was_connected = self.connected
        self.connected = False
        if was_connected:
            print("[warn] MQTT terputus; mencoba menyambung ulang di background...")

    def _worker(self):
        while not self._closed:
            try:
                payload = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            # Tunggu koneksi tanpa menahan loop utama; reconnect ditangani paho.
            while not self._closed and not self.connected:
                time.sleep(0.2)
            if self._closed:
                break
            try:
                self.client.publish(
                    self.topic, json.dumps(payload, ensure_ascii=False), qos=1
                )
            except Exception as e:
                print(f"[warn] publish MQTT gagal: {e}")

    def publish(self, payload):
        if self.print_payload:
            shown = payload
            if isinstance(payload, dict) and payload.get("snapshot_b64"):
                shown = dict(payload)
                shown["snapshot_b64"] = f"<{len(shown['snapshot_b64'])} karakter>"
            print(f"[mqtt] payload: {json.dumps(shown, ensure_ascii=False)}")
        if self.client is None:
            return
        try:
            self._queue.put_nowait(payload)
        except (
            queue.Full
        ):  # broker lama mati: buang payload tertua, jaga memori tetap kecil
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(payload)
            except Exception:
                pass

    def close(self):
        # beri kesempatan singkat mengirim antrean terakhir bila broker sedang terhubung
        deadline = time.time() + 1.5
        while self.connected and not self._queue.empty() and time.time() < deadline:
            time.sleep(0.05)
        self._closed = True
        if self.client is not None:
            try:
                self.client.loop_stop()
                self.client.disconnect()
            except Exception:
                pass


# ============================================================ CLI
def parse_args(argv=None):
    # Baca --config lebih dulu agar nilai file menjadi default argumen lain.
    pre = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    pre.add_argument("--config", default=str(Path(__file__).with_name(CONFIG_NAME)))
    known, _ = pre.parse_known_args(argv)
    cfg = load_config(known.config)

    ap = argparse.ArgumentParser(
        description="Penghitung objek melewati garis (OpenVINO)", allow_abbrev=False
    )
    ap.add_argument(
        "--config",
        default=known.config,
        help=f"file konfigurasi default (bawaan: {CONFIG_NAME})",
    )
    ap.add_argument(
        "--model", required=True, help="folder *_openvino_model atau file .xml"
    )
    ap.add_argument(
        "--source", required=True, help="path video | 0 (webcam) | URL stream"
    )
    ap.add_argument("--device", default="AUTO", help="AUTO / GPU / CPU / NPU")
    ap.add_argument("--conf", type=float, default=0.35, help="conf deteksi 'tinggi'")
    ap.add_argument(
        "--conf-low",
        type=float,
        default=float(cfg.get("conf_low", 0.15)),
        help="conf deteksi 'rendah' untuk tahap-2 tracker (0 = nonaktif); "
        "default dari vision_config.json",
    )
    ap.add_argument("--iou", type=float, default=0.5)
    ap.add_argument("--classes", type=int, nargs="*")
    ap.add_argument(
        "--line",
        default=cfg["line"],
        help="x1,y1,x2,y2 (0-1 atau piksel); default dari vision_config.json",
    )
    ap.add_argument(
        "--pick-line", action="store_true", help="pilih garis dengan klik mouse"
    )
    ap.add_argument(
        "--direction",
        choices=["any", "in", "out"],
        default=cfg["direction"],
        help="arah hitung; default dari vision_config.json",
    )
    ap.add_argument(
        "--one-way",
        action="store_true",
        default=bool(cfg.get("one_way", False)),
        help="konveyor satu arah: lepas ID yang kembali ke sisi awal setelah dihitung",
    )
    ap.add_argument(
        "--hyst", type=float, default=10.0, help="zona mati di sekitar garis (px)"
    )
    ap.add_argument(
        "--roi", help="x1,y1,x2,y2; hanya deteksi dengan pusat di dalam ROI"
    )
    ap.add_argument(
        "--min-box-h", type=float, default=0, help="abaikan box lebih pendek (px)"
    )
    ap.add_argument(
        "--max-box-w", type=float, default=0, help="abaikan box lebih lebar (px)"
    )
    ap.add_argument(
        "--max-box-h", type=float, default=0, help="abaikan box lebih tinggi (px)"
    )
    ap.add_argument("--max-dist", type=float, default=80.0)
    ap.add_argument("--max-age", type=int, default=15)
    ap.add_argument(
        "--gate-growth",
        type=float,
        default=float(cfg.get("gate_growth", 0.5)),
        help="penambahan gate jarak per frame miss (fraksi max-dist; default 0.5)",
    )
    ap.add_argument(
        "--gate-max-factor",
        type=float,
        default=float(cfg.get("gate_max_factor", 2.0)),
        help="batas atas pelebaran gate saat miss (kelipatan max-dist; "
        "default 2.0; 0 = tanpa batas/perilaku lama)",
    )
    ap.add_argument(
        "--diag",
        action="store_true",
        default=bool(cfg.get("diag", False)),
        help="cetak diagnostik track/line + funnel deteksi (raw -> filter -> tracker -> hitung)",
    )
    ap.add_argument("--min-hits", type=int, default=3)
    ap.add_argument(
        "--ref-point", choices=["center", "bottom", "top"], default="center"
    )
    ap.add_argument(
        "--merge-x",
        type=float,
        default=0.4,
        help="gabung box overlap horizontal >= nilai ini (0 = nonaktif)",
    )
    ap.add_argument("--merge-ratio", type=float, default=1.4)
    ap.add_argument("--merge-gap", type=float, default=0.0)
    ap.add_argument(
        "--imgsz", type=int, help="reshape model ke NxN (model harus dinamis)"
    )
    ap.add_argument("--num-requests", type=int, default=2)
    ap.add_argument("--perf-hint", choices=["LATENCY", "THROUGHPUT"], default="LATENCY")
    ap.add_argument(
        "--cache-dir", default="ov_cache", help="cache kompilasi (kosong = off)"
    )
    ap.add_argument("--cam-width", type=int, default=640)
    ap.add_argument("--cam-height", type=int, default=480)
    ap.add_argument("--cam-fps", type=int, default=30)
    ap.add_argument("--no-cam-tuning", action="store_true")
    default_cam_backend = str(cfg.get("cam_backend", "auto")).strip().lower()
    if default_cam_backend not in ("auto", "msmf", "dshow", "any"):
        print(
            f"[warn] cam_backend tidak dikenal di config: {default_cam_backend!r}; memakai 'auto'"
        )
        default_cam_backend = "auto"
    ap.add_argument(
        "--cam-backend",
        choices=["auto", "msmf", "dshow", "any"],
        default=default_cam_backend,
        help="backend kamera USB (default: auto = MSMF->ANY->DSHOW di Windows, "
        "ANY di non-Windows; default dari vision_config.json)",
    )
    try:
        default_stream_port = int(cfg.get("stream_port", 8081))
    except (TypeError, ValueError):
        default_stream_port = 8081
    ap.add_argument(
        "--stream-port",
        type=int,
        default=default_stream_port,
        help="port HTTP MJPEG preview (0 = nonaktif); default dari vision_config.json",
    )
    ap.add_argument("--out-dir", default="outputs", help="folder induk sesi")
    ap.add_argument("--save", action="store_true", help="simpan video beranotasi")
    ap.add_argument(
        "--save-raw",
        action="store_true",
        help="simpan video frame asli (sebelum anotasi/HUD) ke <folder sesi>/raw.mp4",
    )
    ap.add_argument("--show", action="store_true")
    ap.add_argument(
        "--max-frames",
        type=int,
        default=0,
        help="berhenti setelah N frame (0 = tanpa batas; berguna untuk uji singkat)",
    )
    ap.add_argument(
        "--stop-file",
        default="",
        help="path file sentinel; bila file muncul, hentikan sesi dengan rapi "
        "(dipakai Web HMI untuk graceful stop tanpa memutus VideoWriter)",
    )
    ap.add_argument(
        "--mqtt-broker",
        default=cfg["mqtt_broker"],
        help="broker MQTT (default dari vision_config.json; '' = nonaktif)",
    )
    ap.add_argument("--mqtt-port", type=int, default=int(cfg["mqtt_port"]))
    ap.add_argument("--mqtt-topic", default=cfg["mqtt_topic"])
    ap.add_argument("--device-id", default="cam_01")
    ap.add_argument(
        "--mqtt-print-payload",
        action="store_true",
        help="cetak payload JSON ke konsol (untuk uji/audit tanpa broker)",
    )
    ap.add_argument(
        "--no-notgood-snapshot",
        action="store_true",
        help="matikan penyimpanan foto otomatis botol NOTGOOD (default: aktif)",
    )
    ap.add_argument(
        "--no-ng-payload",
        action="store_true",
        help="jangan kirim foto NOTGOOD lewat MQTT; foto lokal tetap disimpan",
    )
    ap.add_argument("--bottle-class", help="[mode label] kelas botol (nama/id)")
    ap.add_argument("--label-class", help="[mode label] kelas label (nama/id)")
    ap.add_argument(
        "--label-min-frames",
        type=int,
        default=2,
        help="[mode label] minimal jumlah frame berlabel agar GOOD",
    )
    ap.add_argument(
        "--label-ratio",
        type=float,
        default=float(cfg.get("label_ratio", 0.0) or 0.0),
        help="[mode label] (opsional) minimal porsi frame berlabel; 0 = tidak dipakai "
        "(default dari vision_config.json; 0 = nonaktif)",
    )
    ap.add_argument(
        "--label-margin",
        type=float,
        default=0.08,
        help="[mode label] pelebaran kotak botol saat memeriksa letak label (fraksi)",
    )
    ap.add_argument(
        "--verdict-delay",
        type=int,
        default=int(cfg["verdict_delay"]),
        help="[mode kualitas] tunda vonis N frame setelah menyeberang garis "
        "(default dari vision_config.json; 0 = langsung)",
    )
    ap.add_argument(
        "--label-window",
        type=int,
        default=30,
        help="[mode label] jumlah frame terakhir yang dinilai",
    )
    ap.add_argument(
        "--label-tail",
        type=int,
        default=int(cfg.get("label_tail", 0) or 0),
        help="[mode label] hanya N frame terakhir jendela (paling dekat garis) yang "
        "dinilai untuk vonis; 0 = seluruh jendela. Berguna bila label berkedip/hilang "
        "tepat sebelum garis hitung",
    )
    ap.add_argument(
        "--label-conf",
        type=float,
        default=0.3,
        help="[mode label] conf minimal deteksi label",
    )
    ap.add_argument(
        "--ng-classes",
        type=int,
        nargs="*",
        default=[],
        help="[mode kelas] id kelas NOTGOOD",
    )
    ap.add_argument(
        "--ng-names",
        nargs="*",
        default=[],
        help="[mode kelas] nama kelas NOTGOOD, mis. notgood",
    )
    ap.add_argument(
        "--ng-weight",
        type=float,
        default=1.0,
        help="[mode kelas] pengali suara NOTGOOD (>1 = lebih sensitif)",
    )
    args = ap.parse_args(argv)
    args.config_path = known.config
    args.config_data = cfg
    return args


# ============================================================ main
def main():
    args = parse_args()

    # Graceful stop headless: SIGINT/SIGTERM atau file sentinel (--stop-file).
    # Loop utama keluar normal agar blok finally menutup VideoWriter, kamera,
    # preview, dan MQTT, lalu menulis summary.txt serta state.json.
    stop_event = threading.Event()
    stop_file = Path(args.stop_file) if args.stop_file else None

    def _request_stop(_signum, _frame):
        stop_event.set()

    def stop_requested():
        if stop_event.is_set():
            return True
        if stop_file is not None:
            try:
                if stop_file.exists():
                    print(
                        "[info] stop-file terdeteksi; menghentikan sesi dengan rapi..."
                    )
                    stop_event.set()
                    return True
            except OSError:
                pass
        return False

    for _sig in (getattr(signal, "SIGINT", None), getattr(signal, "SIGTERM", None)):
        if _sig is None:
            continue
        try:
            signal.signal(_sig, _request_stop)
        except Exception:
            pass

    cfg_file = Path(args.config_path)
    print(
        f"[info] config: {cfg_file} {'(ditemukan)' if cfg_file.exists() else '(tidak ada, memakai default)'}"
    )
    print(
        f"[info] default operasional: line={args.line} direction={args.direction} "
        f"verdict_delay={args.verdict_delay} mqtt={args.mqtt_broker}:{args.mqtt_port}/{args.mqtt_topic} "
        f"stream_port={args.stream_port}"
    )
    try:
        cv2.ocl.setUseOpenCL(False)  # jangan rebutan iGPU dengan OpenVINO
    except Exception:
        pass

    conf_min = min(args.conf, args.conf_low) if args.conf_low > 0 else args.conf
    det = AsyncDetector(
        args.model,
        args.device,
        conf_min,
        args.iou,
        args.classes,
        args.imgsz,
        args.num_requests,
        args.perf_hint,
        args.cache_dir or None,
    )

    print(f"[info] kelas model: {det.names or '(tidak ada metadata)'}")
    ng_set = set(args.ng_classes or [])
    for nm in args.ng_names or []:
        ng_set.add(resolve_cls(nm, det.names))
    label_mode = args.label_class is not None or args.bottle_class is not None
    bottle_cls = label_cls = None
    if label_mode:
        if args.label_class is None or args.bottle_class is None:
            raise SystemExit("Mode label butuh --bottle-class DAN --label-class")
        if ng_set:
            raise SystemExit(
                "Pilih satu: mode label (--label-class) ATAU mode kelas (--ng-*)"
            )
        bottle_cls = resolve_cls(args.bottle_class, det.names)
        label_cls = resolve_cls(args.label_class, det.names)
        tail_txt = (
            f" | hanya {args.label_tail} frame terakhir" if args.label_tail > 0 else ""
        )
        print(
            f"[info] mode LABEL | botol=id {bottle_cls} | label=id {label_cls} | "
            f"GOOD bila label terlihat >= {args.label_min_frames} frame dalam {args.label_window} frame terakhir"
            f"{f' (rasio >= {args.label_ratio:.0%})' if args.label_ratio > 0 else ''}"
            f"{tail_txt}"
        )
    elif ng_set:
        print(
            f"[info] mode KELAS | kelas NOTGOOD = {sorted(ng_set)} | bobot = {args.ng_weight}"
        )
    quality_on = label_mode or bool(ng_set)

    def track_verdict(t):
        if label_mode:
            return label_verdict(
                t.get("lblh"), args.label_ratio, args.label_min_frames, args.label_tail
            )
        return quality_verdict(t["votes"], ng_set, args.ng_weight)

    def track_verdict_detail(t):
        """(verdict, alasan) bila mode label; selain itu (verdict, '')."""
        if label_mode:
            return label_verdict_detail(
                t.get("lblh"), args.label_ratio, args.label_min_frames, args.label_tail
            )
        return quality_verdict(t["votes"], ng_set, args.ng_weight), ""

    # ---- sumber
    is_usb = args.source.isdigit()
    is_stream = args.source.lower().startswith(
        ("http://", "https://", "rtsp://", "rtmp://", "udp://")
    )
    if not (is_usb or is_stream):
        # Video uji disimpan di folder video_uji (relatif terhadap skrip ini).
        # Terima path apa adanya, path relatif root proyek, atau nama file saja.
        src = Path(args.source)
        script_dir = Path(__file__).resolve().parent
        candidates = [src]
        if not src.is_absolute():
            candidates.append(script_dir / src)
            candidates.append(script_dir / "video_uji" / src)
            candidates.append(script_dir / "video_uji" / src.name)
        for cand in candidates:
            if cand.is_file():
                args.source = str(cand)
                break
    is_live = is_usb or is_stream
    cam_backend_used = None
    if is_usb:
        idx = int(args.source)
        win = sys.platform.startswith("win")
        if args.cam_backend == "auto":
            backends = (
                [("MSMF", cv2.CAP_MSMF), ("ANY", cv2.CAP_ANY), ("DSHOW", cv2.CAP_DSHOW)]
                if win
                else [("ANY", cv2.CAP_ANY)]
            )
        else:
            flag = {"msmf": cv2.CAP_MSMF, "dshow": cv2.CAP_DSHOW, "any": cv2.CAP_ANY}[
                args.cam_backend
            ]
            backends = [(args.cam_backend.upper(), flag)]
        cap = None
        tried = []
        for name, flag in backends:
            tried.append(name)
            c = cv2.VideoCapture(idx, flag)
            if c.isOpened():
                cap = c
                cam_backend_used = name
                break
            c.release()
        if cap is None:
            raise SystemExit(
                f"Tidak bisa membuka kamera index {idx} "
                f"(backend dicoba: {', '.join(tried)})"
            )
    elif is_stream:
        os.environ.setdefault(
            "OPENCV_FFMPEG_CAPTURE_OPTIONS", "fflags;nobuffer|flags;low_delay"
        )
        cap = cv2.VideoCapture(args.source, cv2.CAP_FFMPEG)
    else:
        cap = cv2.VideoCapture(args.source)
    if cap is None or not cap.isOpened():
        raise SystemExit(f"Tidak bisa membuka sumber: {args.source}")
    if is_live and not args.no_cam_tuning:
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        if is_usb:
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, args.cam_width)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, args.cam_height)
            cap.set(cv2.CAP_PROP_FPS, args.cam_fps)

    W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 0
    H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 0
    f0 = None
    for _ in range(5 if is_live else 1):  # kamera butuh beberapa frame untuk "bangun"
        ok0, f0 = cap.read()
        if ok0:
            break
    if f0 is not None and ok0:
        H, W = f0.shape[:2]
        if not is_live:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
    W, H = W or 640, H or 480
    fps_src = cap.get(cv2.CAP_PROP_FPS) or float(args.cam_fps)
    if is_usb:
        print(
            f"[info] sumber {args.source} | kamera backend={cam_backend_used} | {W}x{H}"
        )
    else:
        print(f"[info] sumber {args.source} | {W}x{H}")

    line_text = args.line
    if args.pick_line:
        if f0 is None or not ok0:
            raise SystemExit("Tidak ada frame untuk memilih garis.")
        picked = pick_line(f0)
        if picked:
            line_text = picked
            print(f"[info] garis dipilih -> pakai: --line {picked}")
        else:
            print("[info] pemilihan garis dibatalkan; pakai --line bawaan")
    a, b = parse_line(line_text, W, H)
    roi = parse_roi(args.roi, W, H)

    tracker = Tracker(
        args.max_dist,
        args.max_age,
        args.ref_point,
        args.conf,
        args.gate_growth,
        args.gate_max_factor,
        debug=args.diag,
    )
    counter = LineCounter(
        a, b, args.hyst, args.direction, args.min_hits, args.one_way, debug=args.diag
    )
    save_ng = not args.no_notgood_snapshot
    mqtt = Mqtt(
        args.mqtt_broker,
        args.mqtt_port,
        args.mqtt_topic,
        args.device_id,
        print_payload=args.mqtt_print_payload,
    )

    # ---- live preview MJPEG (opsional; server di daemon thread)
    preview = PreviewStream(args.stream_port)
    preview.start()

    # ---- sesi / output
    started = datetime.now(WIB)
    session = Path(args.out_dir) / f"run_{started.strftime('%Y%m%d_%H%M%S')}"
    session.mkdir(parents=True, exist_ok=True)
    ev_file = open(session / "events.csv", "w", newline="", encoding="utf-8")
    ev_log = csv.writer(ev_file)
    ev_log.writerow(
        [
            "timestamp_iso",
            "waktu_video_detik",
            "frame",
            "id",
            "arah",
            "total",
            "cx",
            "cy",
            "conf",
            "fps",
            "kelas",
        ]
    )
    writer = None
    raw_writer = None
    draw = args.show or args.save
    wfps = fps_src if not is_live else float(args.cam_fps)
    if args.save:
        writer = AsyncVideoWriter(
            session / "annotated.mp4",
            cv2.VideoWriter_fourcc(*"mp4v"),
            wfps,
            (W, H),
        )
    if (
        args.save_raw
    ):  # frame asli sebelum anotasi/HUD; fps & ukuran sama dengan annotated.mp4
        raw_writer = AsyncVideoWriter(
            session / "raw.mp4", cv2.VideoWriter_fourcc(*"mp4v"), wfps, (W, H)
        )
    print(f"[info] sesi: {session}")

    per_minute = {}
    qc = {"good": 0, "notgood": 0}
    st = dict(
        fps=0.0,
        lat=0.0,
        t_prev=time.perf_counter(),
        processed=0,
        snaps=0,
        ng_snaps=0,
        last_save=time.time(),
        min_fps=1e9,
        max_fps=0.0,
    )
    rate_times = (
        deque()
    )  # waktu (wall) botol-botol yang baru lewat, untuk laju 60 detik
    t_start = time.time()

    def current_rate():
        """Laju produksi saat ini: jumlah botol dalam 60 detik terakhir (per menit)."""
        now = time.time()
        while rate_times and now - rate_times[0] > 60.0:
            rate_times.popleft()
        span = min(60.0, max(now - t_start, 1.0))
        return len(rate_times) * 60.0 / span

    def save_state(final=False):
        data = dict(
            total=counter.total,
            in_count=counter.n_in,
            out_count=counter.n_out,
            good=qc["good"],
            notgood=qc["notgood"],
            rate_per_min=round(current_rate(), 2),
            frames=st["processed"],
            updated=datetime.now(WIB).isoformat(timespec="seconds"),
            mqtt_connected=bool(mqtt.connected),
            final=final,
        )
        try:
            (session / "state.json").write_text(json.dumps(data), encoding="utf-8")
        except Exception:
            pass

    def render(f_disp, final=False):
        fw = f_disp.shape[1]
        txt = (
            f"TOTAL:{counter.total} in:{counter.n_in} out:{counter.n_out} "
            f"FPS:{st['fps']:.1f} lat:{st['lat']:.0f}ms"
        )
        if quality_on:
            txt += f" GOOD:{qc['good']} NOTGOOD:{qc['notgood']}"
        cv2.rectangle(f_disp, (0, 0), (fw, 30), (255, 255, 255), -1)
        cv2.putText(
            f_disp,
            txt,
            (8, 22),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.65,
            (20, 20, 20),
            2,
            cv2.LINE_AA,
        )
        if writer is not None:
            # Kepemilikan frame dialihkan ke writer: setelah render tidak ada
            # modifikasi lain pada frame ini, jadi salinan penuh bisa dihindari.
            writer.write(f_disp, copy=False)
        if args.show and not final:
            h_d, w_d = f_disp.shape[:2]
            small = (
                cv2.resize(f_disp, (1000, int(h_d * 1000 / w_d)))
                if w_d > 1000
                else f_disp
            )
            cv2.imshow("Hitung botol (q = berhenti, s = snapshot)", small)
            k = cv2.waitKey(1) & 0xFF
            if k == ord("s"):
                st["snaps"] += 1
                p = session / f"snap_{st['snaps']:03d}.jpg"
                cv2.imwrite(str(p), f_disp)
                print(f"[snap] {p.name}")
            if k in (ord("q"), 27):
                raise KeyboardInterrupt

    held = []  # vonis yang ditunda (--verdict-delay)
    diag_stats = dict(
        raw_bottle=0,
        raw_label=0,
        label_kept=0,
        frames_raw_bottle=0,
        filter_roi=0,
        filter_size=0,
        merged=0,
        after_filter=0,
        trk_high=0,
        trk_low=0,
        trk_stage1=0,
        trk_stage2=0,
        trk_low_unmatched=0,
        line_rejected=0,
        line_released=0,
    )

    def save_notgood_snapshot(base, t, frame, want_b64=True):
        """Simpan frame + bounding box + ID botol ke <sesi>/notgood_snapshots/.

        Kotak yang digambar adalah kotak saat crossing pada frame crossing yang sama
        (base['det_box'] + base['frame']). Bila frame crossing tidak tersedia, kembali ke
        perilaku lama (kotak track saat vonis) dan label diberi tanda.

        Kembalikan (path_atau_None, b64_atau_None). Base64 tetap dikembalikan walau
        penulisan file gagal atau penyimpanan lokal dimatikan (--no-notgood-snapshot).
        """
        stored_frame = base.get("frame")
        box = base.get("det_box")
        if box is not None and stored_frame is not None:
            src, det, fallback = stored_frame, box, False
        else:
            src = frame if frame is not None else stored_frame
            det = t["det"][:4]
            fallback = box is not None and stored_frame is None
        if src is None:
            return None, None
        ev = base["ev"]
        img = src.copy()
        H, W = img.shape[:2]
        x1, y1, x2, y2 = [int(round(v)) for v in det]
        x1, x2 = max(0, min(x1, W - 1)), max(0, min(x2, W - 1))
        y1, y2 = max(0, min(y1, H - 1)), max(0, min(y2, H - 1))
        cv2.rectangle(img, (x1, y1), (x2, y2), (0, 0, 255), 3)
        label = f"#{ev['tid']} NOTGOOD conf={ev['conf']:.2f}"
        if fallback:
            label += " (kotak vonis)"
        (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.6, 2)
        lx = max(0, min(x1, W - tw - 12))  # seluruh kotak teks masuk frame
        ty = max(th + 8, min(y1 - 8, H - 6))  # jangan keluar frame atas/bawah
        cv2.rectangle(img, (lx, ty - th - 6), (lx + tw + 8, ty + 4), (0, 0, 255), -1)
        cv2.putText(
            img,
            label,
            (lx + 4, ty),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.6,
            (255, 255, 255),
            2,
            cv2.LINE_AA,
        )
        cv2.putText(
            img,
            f"NOTGOOD  ID {ev['tid']}  {base['wall']}",
            (10, 26),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            (0, 0, 255),
            2,
            cv2.LINE_AA,
        )
        b64 = encode_thumb_b64(img) if want_b64 else None
        if (
            not save_ng
        ):  # foto lokal dimatikan, tapi payload MQTT tetap boleh membawa b64
            return None, b64
        st["ng_snaps"] += 1
        folder = session / "notgood_snapshots"
        folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(WIB).strftime("%Y%m%d_%H%M%S_%f")[:-3]
        p = folder / f"ng_{st['ng_snaps']:04d}_id{ev['tid']}_{stamp}.jpg"
        try:
            cv2.imwrite(str(p), img, [cv2.IMWRITE_JPEG_QUALITY, 92])
            print(f"[ng] snapshot: {p}")
            return p, b64
        except Exception as e:
            print(f"[warn] gagal simpan snapshot NOTGOOD: {e}")
            return None, b64

    def finalize(base, t, frame=None):
        """Tetapkan vonis, simpan bukti NG, catat events.csv, publikasikan MQTT."""
        ev = base["ev"]
        verdict = track_verdict(t) if quality_on else None
        if verdict:
            qc[verdict] += 1
            if label_mode:
                _, reason = track_verdict_detail(t)
                print(
                    f"[verdict] id={ev['tid']} arah={ev['direction']} -> {verdict.upper()} "
                    f"({reason})"
                )
        ev_log.writerow(
            [
                base["wall"],
                round(base["ts"], 2),
                base["fno"],
                ev["tid"],
                ev["direction"],
                base["total"],
                round(ev["cx"], 1),
                round(ev["cy"], 1),
                round(ev["conf"], 3),
                round(base["fps"], 1),
                verdict or "-",
            ]
        )
        ev_file.flush()
        snap_b64 = snap_name = None
        if verdict == "notgood" and (save_ng or not args.no_ng_payload):
            snap_path, snap_b64 = save_notgood_snapshot(
                base, t, frame, want_b64=not args.no_ng_payload
            )
            if snap_path is not None:
                snap_name = snap_path.name
        payload = mqtt_payload(
            args.device_id,
            base["total"],
            base["n_in"],
            base["n_out"],
            qc["good"],
            qc["notgood"],
            verdict,
            ev["tid"],
            current_rate(),
            st["fps"],
            st["lat"],
            timestamp=base["wall"],
            snapshot_b64=snap_b64,
            snapshot_name=snap_name,
        )
        mqtt.publish(payload)

    def flush_pending():
        for p in held:
            finalize(p["base"], p["t"], None)
        held.clear()

    def handle(frame, dets, fno, ts, lat_ms, final=False):
        ft0 = time.perf_counter() if _profile else None
        diag_on = args.diag
        raw_b_dets = []
        raw_l_n = 0
        if diag_on:
            if label_mode:
                raw_b_dets = [d for d in dets if d[5] == bottle_cls]
                raw_l_n = sum(1 for d in dets if d[5] == label_cls)
            else:
                raw_b_dets = list(dets)
            diag_stats["raw_bottle"] += len(raw_b_dets)
            diag_stats["raw_label"] += raw_l_n
            if raw_b_dets:
                diag_stats["frames_raw_bottle"] += 1
        label_dets = []
        if (
            label_mode
        ):  # label hanya bukti; hanya botol yang difilter/digabung/dilacak/dihitung
            label_dets = [
                d for d in dets if d[5] == label_cls and d[4] >= args.label_conf
            ]
            if diag_on:
                diag_stats["label_kept"] += len(label_dets)
            dets = [d for d in dets if d[5] == bottle_cls]
        fstats = {} if diag_on else None
        dets = filter_dets(
            dets,
            roi,
            args.min_box_h,
            args.max_box_w,
            args.max_box_h,
            stats=fstats,
        )
        roi_drop = len(fstats.get("roi", ())) if diag_on else 0
        size_drop = len(fstats.get("size", ())) if diag_on else 0
        if diag_on:
            diag_stats["filter_roi"] += roi_drop
            diag_stats["filter_size"] += size_drop
        before_merge = len(dets)
        dets = merge_x_overlap(dets, args.merge_x, args.merge_ratio, args.merge_gap)
        merged = before_merge - len(dets) if diag_on else 0
        if diag_on:
            diag_stats["merged"] += merged
            diag_stats["after_filter"] += len(dets)
        if _profile:
            t0 = time.perf_counter()
        active = tracker.update(dets)
        if diag_on:
            s = tracker.last_stats
            diag_stats["trk_high"] += s["high"]
            diag_stats["trk_low"] += s["low"]
            diag_stats["trk_stage1"] += s["stage1"]
            diag_stats["trk_stage2"] += s["stage2"]
            diag_stats["trk_low_unmatched"] += len(s["low_unmatched"])
        if _profile:
            _profile["tracker_update"].append((time.perf_counter() - t0) * 1000)
        if label_mode:
            if _profile:
                t0 = time.perf_counter()
            assign_labels(active, label_dets, args.label_window, args.label_margin)
            if _profile:
                _profile["assign_labels"].append((time.perf_counter() - t0) * 1000)
        if _profile:
            t0 = time.perf_counter()
        rej0, rel0 = counter.rejected, counter.releases
        line_events = counter.update(active)
        if diag_on:
            rej_d = counter.rejected - rej0
            rel_d = counter.releases - rel0
            diag_stats["line_rejected"] += rej_d
            diag_stats["line_released"] += rel_d
            if (
                raw_b_dets
                or raw_l_n
                or dets
                or s["stale"]
                or s["low_unmatched"]
                or rej_d
                or rel_d
            ):
                rb_txt = " ".join(
                    f"({(d[0] + d[2]) / 2:.0f},{(d[1] + d[3]) / 2:.0f},c{d[4]:.2f})"
                    for d in raw_b_dets[:6]
                )
                lu = s["low_unmatched"]
                lu_txt = " ".join(
                    f"({(d[0] + d[2]) / 2:.0f},{(d[1] + d[3]) / 2:.0f},c{d[4]:.2f})"
                    for d in lu[:4]
                )
                print(
                    f"[funnel] f={fno} raw botol={len(raw_b_dets)}"
                    + (f" [{rb_txt}]" if rb_txt else "")
                    + f" label={raw_l_n} | filter roi={roi_drop} size={size_drop} merge={merged}"
                    + f" | det={len(dets)} tracker high={s['high']} low={s['low']}"
                    + f" match1={s['stage1']} match2={s['stage2']} low_unmatched={len(lu)}"
                    + (f" [{lu_txt}]" if lu_txt else "")
                    + f" born={s['born']} stale={s['stale']} | line reject={rej_d}"
                    + f" release={rel_d} total={counter.total}"
                )
        crossing_frame = None
        for ev in line_events:
            m = int(ts // 60)
            per_minute[m] = per_minute.get(m, 0) + 1
            rate_times.append(time.time())
            base = dict(
                wall=datetime.now(WIB).isoformat(timespec="milliseconds"),
                ts=ts,
                fno=fno,
                ev=ev,
                total=counter.total,
                n_in=counter.n_in,
                n_out=counter.n_out,
                fps=st["fps"],
            )
            t_ev = active[ev["tid"]]
            if quality_on and args.verdict_delay > 0:
                # simpan frame + kotak saat melintas sebagai cadangan bila sesi berakhir
                # sebelum vonis jatuh tempo; keduanya harus dari momen yang sama
                base["det_box"] = t_ev["det"][:4]
                if save_ng or not args.no_ng_payload:
                    # satu salinan dipakai bersama untuk semua botol yang melintas
                    # pada frame yang sama (hanya dibaca saat snapshot)
                    if crossing_frame is None:
                        crossing_frame = frame.copy()
                    base["frame"] = crossing_frame
                else:
                    base["frame"] = None
                held.append(dict(due=fno + args.verdict_delay, base=base, t=t_ev))
            else:
                finalize(base, t_ev, frame)
        if _profile:
            _profile["linecounter_update"].append((time.perf_counter() - t0) * 1000)
        if held:  # vonis tertunda yang sudah jatuh tempo
            if _profile:
                t0 = time.perf_counter()
            for p in [p for p in held if fno >= p["due"]]:
                held.remove(p)
                finalize(p["base"], p["t"], frame)
            if _profile:
                _profile["verdict_ops"].append((time.perf_counter() - t0) * 1000)

        now = time.perf_counter()
        inst = 1.0 / max(now - st["t_prev"], 1e-6)
        st["t_prev"] = now
        st["fps"] = inst if st["processed"] == 0 else 0.9 * st["fps"] + 0.1 * inst
        st["lat"] = lat_ms if st["processed"] == 0 else 0.9 * st["lat"] + 0.1 * lat_ms
        if st["processed"] > 30:
            st["min_fps"], st["max_fps"] = (
                min(st["min_fps"], inst),
                max(st["max_fps"], inst),
            )
        st["processed"] += 1
        if time.time() - st["last_save"] > 5:
            save_state()
            st["last_save"] = time.time()

        if (
            raw_writer is not None
        ):  # tulis SEBELUM frame digambar, agar benar-benar tanpa anotasi/HUD
            if _profile:
                t0 = time.perf_counter()
            # serahkan frame asli ke raw_writer; bila perlu anotasi, salin sekali
            raw_writer.write(frame, copy=False)
            if _profile:
                _profile["video_writer"].append((time.perf_counter() - t0) * 1000)

        if draw or preview.has_clients:
            if _profile:
                t0 = time.perf_counter()
            if raw_writer is not None:
                frame = frame.copy()
            for tid, t in active.items():
                x1, y1, x2, y2, cf, cl = t["det"]
                # Warna hijau HANYA untuk track yang sudah benar-benar melewati garis
                # (counted). Track baru selalu netral (biru) sampai transisi hitungan.
                is_ng = quality_on and t["counted"] and track_verdict(t) == "notgood"
                color = (0, 200, 0) if t["counted"] else (255, 160, 0)
                if is_ng:
                    color = (0, 0, 255)
                cv2.rectangle(frame, (int(x1), int(y1)), (int(x2), int(y2)), color, 2)
                cv2.putText(
                    frame,
                    f"#{tid} {det.names.get(cl, cl)} {cf:.2f}"
                    + (" NOTGOOD" if is_ng else ""),
                    (int(x1), max(15, int(y1) - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.5,
                    color,
                    1,
                    cv2.LINE_AA,
                )
            for ld in label_dets:  # kotak tipis kuning = label terdeteksi
                cv2.rectangle(
                    frame,
                    (int(ld[0]), int(ld[1])),
                    (int(ld[2]), int(ld[3])),
                    (0, 220, 255),
                    1,
                )
            cv2.line(
                frame, (int(a[0]), int(a[1])), (int(b[0]), int(b[1])), (0, 0, 255), 2
            )
            if roi is not None:
                cv2.rectangle(
                    frame,
                    (int(roi[0]), int(roi[1])),
                    (int(roi[2]), int(roi[3])),
                    (255, 255, 0),
                    1,
                )
            render(frame, final)
            if _profile:
                _profile["render"].append((time.perf_counter() - t0) * 1000)
            if _profile:
                t0 = time.perf_counter()
            preview.publish(frame)  # no-op bila tidak ada client / preview nonaktif
            if _profile:
                _profile["imencode"].append((time.perf_counter() - t0) * 1000)
        if _profile:
            _profile["frame_total"].append((time.perf_counter() - ft0) * 1000)

    # ---- loop utama
    pending, order = {}, []

    def drain(final=False):
        while order:
            fid = order[0]
            if _profile:
                t0 = time.perf_counter()
            else:
                t0 = None
            res = det.try_get(fid)
            if _profile:
                _profile["wait_detector"].append((time.perf_counter() - t0) * 1000)
            if res is None:
                break
            order.pop(0)
            frame, ts, t_sub = pending.pop(fid)
            handle(frame, res, fid, ts, (time.perf_counter() - t_sub) * 1000.0, final)

    reader = LiveReader(cap) if is_live else None
    next_id = 0
    try:
        while True:
            if stop_requested():
                break
            if args.max_frames and next_id >= args.max_frames:
                break
            if reader is not None:
                item = reader.read()
                if item is None:
                    if not reader.ok:
                        break
                    continue
                frame, ts, _ = item
            else:
                ok, frame = cap.read()
                if not ok:
                    break
                ts = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
            det.submit(next_id, frame)
            pending[next_id] = (frame, ts, time.perf_counter())
            order.append(next_id)
            next_id += 1
            drain()
    except KeyboardInterrupt:
        pass
    finally:
        if reader is not None:
            reader.stop = True
        try:
            det.wait_all()
            drain(final=True)
        except Exception as e:
            print(f"[warn] drain akhir: {e}")
        flush_pending()
        cap.release()
        if writer is not None:
            writer.release()
        if raw_writer is not None:
            raw_writer.release()
        ev_file.close()
        save_state(final=True)
        preview.close()
        mqtt.close()
        cv2.destroyAllWindows()

    # ---- ringkasan
    elapsed = time.time() - t_start
    n_min = int(elapsed // 60) + (1 if elapsed % 60 > 0 else 0)
    video_summary = []
    if writer is not None:
        video_summary.append(
            f"Video anotasi: {writer.written} ditulis | drop={writer.dropped}"
        )
    if raw_writer is not None:
        video_summary.append(
            f"Video mentah : {raw_writer.written} ditulis | drop={raw_writer.dropped}"
        )
    lines = [
        "=== RINGKASAN SESI ===",
        f"Mulai        : {started.isoformat(timespec='seconds')}",
        f"Durasi       : {elapsed:.1f} detik ({elapsed / 60:.2f} menit)",
        f"Sumber       : {args.source} ({W}x{H})",
        f"Model        : {args.model}",
        f"Device       : {det.exec_device} | preproc-in-model={det.ov_preproc}",
        f"Garis        : {a} -> {b} | hyst={args.hyst} | one-way={args.one_way} | arah={args.direction}",
        f"conf/conf-low: {args.conf}/{args.conf_low} | min-hits={args.min_hits} | merge-x={args.merge_x}",
        f"Tracker gate : max-dist={args.max_dist} growth={args.gate_growth} "
        f"max-factor={args.gate_max_factor} | track lahir={tracker.n_born} stale={tracker.n_stale} "
        f"| arah ditolak={counter.rejected}",
        f"Frame        : {st['processed']}",
        f"FPS rata2    : {st['processed'] / elapsed:.1f}"
        if elapsed > 0
        else "FPS rata2    : -",
        f"FPS min/max  : {0 if st['min_fps'] > 1e8 else st['min_fps']:.1f} / {st['max_fps']:.1f}",
        f"Latensi rata2: {st['lat']:.0f} ms",
        (
            f"Live preview : http://0.0.0.0:{args.stream_port}/video_feed"
            if preview.active
            else "Live preview : nonaktif (--stream-port 0)"
        ),
        "",
        f"TOTAL        : {counter.total} (masuk {counter.n_in}, keluar {counter.n_out})",
        f"ID dilepas   : {counter.releases}",
        (
            f"Kualitas     : GOOD {qc['good']} | NOTGOOD {qc['notgood']} "
            f"({'mode label' if label_mode else 'mode kelas ' + str(sorted(ng_set))})"
            if quality_on
            else "Kualitas     : nonaktif"
        ),
        (
            f"Bukti NG     : {st['ng_snaps']} foto -> {session / 'notgood_snapshots'}"
            if save_ng
            else "Bukti NG     : nonaktif"
        ),
        f"Laju         : {counter.total / (elapsed / 60):.1f} /menit"
        if elapsed > 0
        else "",
        *video_summary,
        "",
        "--- Per menit ---",
        *[f"  menit ke-{m + 1}: {per_minute.get(m, 0)}" for m in range(n_min)],
    ]
    if args.diag:
        lines.extend(
            [
                "",
                "--- Diagnostik funnel (--diag) ---",
                f"Deteksi (>=cmin): botol={diag_stats['raw_bottle']} "
                f"(frame={diag_stats['frames_raw_bottle']}) | label={diag_stats['raw_label']} "
                f"(lolos label-conf={diag_stats['label_kept']}) | conf_min={conf_min:.2f}",
                f"Filter/merge   : ROI={diag_stats['filter_roi']} ukuran={diag_stats['filter_size']} "
                f"merge={diag_stats['merged']} | botol lolos={diag_stats['after_filter']}",
                f"Tracker        : high={diag_stats['trk_high']} low={diag_stats['trk_low']} "
                f"match1={diag_stats['trk_stage1']} match2={diag_stats['trk_stage2']} "
                f"low_unmatched={diag_stats['trk_low_unmatched']} | lahir={tracker.n_born} "
                f"stale={tracker.n_stale} (belum dihitung={tracker.n_stale_uncounted})",
                f"LineCounter    : dihitung={counter.total} ditolak_arah={counter.rejected} "
                f"dilepas={counter.releases} mulai_sisi+={counter.n_start_pos} "
                f"mulai_sisi-={counter.n_start_neg} | min_hits={args.min_hits}",
            ]
        )
    (session / "summary.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))
    print(f"\nFolder sesi: {session}")
    if _profile:
        _profile_report()


if __name__ == "__main__":
    main()
