#!/usr/bin/env python3
"""Ekstrak frame dari video mentah + auto pre-label YOLO untuk Dataset v2.

Output:
  <out-dir>/images/<nama_video>_f<frame>.jpg
  <out-dir>/labels/<nama_video>_f<frame>.txt  (class cx cy w h, ternormalisasi)
  <out-dir>/classes.txt                        (0=botol, 1=label)
"""

import argparse
from pathlib import Path

import cv2
import numpy as np
import openvino as ov


CLASSES = ("botol", "label")
DEFAULT_MODEL = "models/yolo26n_seg_v1_fp16_openvino_model"


def letterbox(img, new_hw, color=(114, 114, 114)):
    """Resize + pad ke ukuran input model, kembalikan (img, rasio, pad_x, pad_y)."""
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


class Detector:
    """Detektor YOLO OpenVINO sinkron untuk auto pre-label bounding box."""

    def __init__(self, model_path, device="CPU", conf=0.25, iou=0.5):
        self.conf_min = float(conf)
        self.iou = float(iou)
        self.names = {0: "botol", 1: "label"}
        self.n_out = 1

        p = Path(model_path)
        if p.is_dir():
            xml_files = sorted(p.glob("*.xml"))
            if not xml_files:
                raise SystemExit(f"Model OpenVINO .xml tidak ditemukan di: {p}")
            xml = xml_files[0]
        else:
            xml = p
            if not xml.exists():
                raise SystemExit(f"Model OpenVINO tidak ditemukan: {p}")

        core = ov.Core()
        model = core.read_model(str(xml))
        self.n_out = len(model.outputs)
        if self.n_out > 1:
            # Model segmentasi: mask tidak dipakai untuk pre-label BBox.
            try:
                model = ov.Model([model.output(0)], model.get_parameters(), "det_only")
            except Exception as e:
                print(f"[warn] gagal memangkas output mask ({e}); pakai model penuh")

        try:
            shp = model.input(0).shape
            self.h, self.w = int(shp[2]), int(shp[3])
        except Exception:
            self.h = self.w = 640
            model.reshape({0: [1, 3, self.h, self.w]})

        # Preprocessing di dalam model: u8 NHWC -> f32 NCHW, BGR->RGB, /255.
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
            model = core.read_model(str(xml))
            if len(model.outputs) > 1:
                try:
                    model = ov.Model(
                        [model.output(0)], model.get_parameters(), "det_only"
                    )
                except Exception:
                    pass

        try:
            self.compiled = core.compile_model(
                model, device, {"PERFORMANCE_HINT": "LATENCY"}
            )
            self.exec_device = device
        except Exception as e:
            if device == "CPU":
                raise SystemExit(f"[error] gagal compile model ke CPU: {e}")
            print(f"[warn] gagal compile ke '{device}': {e}; fallback ke CPU")
            self.compiled = core.compile_model(
                model, "CPU", {"PERFORMANCE_HINT": "LATENCY"}
            )
            self.exec_device = "CPU"

        print(
            f"[info] model={xml} | device={self.exec_device} | "
            f"input {self.w}x{self.h} | preproc-in-model={self.ov_preproc}"
        )

    def _blob(self, img):
        if self.ov_preproc:
            return np.ascontiguousarray(img)[None]
        return cv2.dnn.blobFromImage(img, 1 / 255.0, swapRB=True)

    def detect(self, frame):
        """Kembalikan list (x1, y1, x2, y2, conf, cls) dalam koordinat frame asli."""
        img, r, px, py = letterbox(frame, (self.h, self.w))
        res = self.compiled({0: self._blob(img)})
        out = np.asarray(next(iter(res.values())))
        return self._post(out, r, px, py, frame.shape[:2])

    def _post(self, out, r, px, py, hw):
        out = np.squeeze(out, 0)
        # NMS-free (YOLO26/v10): baris = [x1, y1, x2, y2, conf, cls, ...].
        e2e = out.ndim == 2 and out.shape[0] > out.shape[1] and out.shape[1] >= 6
        if e2e:
            xyxy = out[:, :4].astype(np.float32).copy()
            conf = out[:, 4].astype(np.float32)
            cls = out[:, 5].astype(int)
            keep = conf >= self.conf_min
            xyxy, conf, cls = xyxy[keep], conf[keep], cls[keep]
        else:
            if out.shape[0] < out.shape[1]:
                out = out.T
            nc = len(CLASSES)
            scores = out[:, 4 : 4 + nc]
            cls = scores.argmax(1)
            conf = scores[np.arange(len(scores)), cls]
            keep = conf >= self.conf_min
            out, conf, cls = out[keep], conf[keep], cls[keep]
            cx, cy, w, h = out[:, 0], out[:, 1], out[:, 2], out[:, 3]
            xyxy = np.stack(
                [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], axis=1
            ).astype(np.float32)

        if len(conf) == 0:
            return []

        xyxy[:, [0, 2]] = (xyxy[:, [0, 2]] - px) / r
        xyxy[:, [1, 3]] = (xyxy[:, [1, 3]] - py) / r
        H, W = hw
        xyxy[:, [0, 2]] = xyxy[:, [0, 2]].clip(0, W)
        xyxy[:, [1, 3]] = xyxy[:, [1, 3]].clip(0, H)

        if e2e:
            idx = range(len(conf))
        else:
            # NMS per kelas agar kotak botol dan label tidak saling menekan.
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

        return [
            (*xyxy[i].tolist(), float(conf[i]), int(cls[i]))
            for i in idx
            if cls[i] < len(CLASSES)
        ]


def to_yolo_line(det, width, height):
    x1, y1, x2, y2, conf, cls = det
    x1, x2 = sorted((max(0.0, min(width, x1)), max(0.0, min(width, x2))))
    y1, y2 = sorted((max(0.0, min(height, y1)), max(0.0, min(height, y2))))
    w, h = x2 - x1, y2 - y1
    if w <= 0 or h <= 0:
        return None
    cx = (x1 + x2) / 2.0 / width
    cy = (y1 + y2) / 2.0 / height
    nw = w / width
    nh = h / height
    return f"{int(cls)} {cx:.6f} {cy:.6f} {nw:.6f} {nh:.6f}"


def parse_args():
    ap = argparse.ArgumentParser(
        description="Ekstrak frame video + auto pre-label YOLO untuk Dataset v2."
    )
    ap.add_argument("--source", required=True, help="Path video sumber (.mp4)")
    ap.add_argument(
        "--out-dir",
        default="datasets/v2_raw",
        help="Folder output dataset (default: datasets/v2_raw)",
    )
    ap.add_argument(
        "--every",
        type=int,
        default=10,
        help="Ekstrak tiap N frame (default: 10)",
    )
    ap.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        help=f"Path model OpenVINO (default: {DEFAULT_MODEL})",
    )
    ap.add_argument(
        "--device",
        choices=("AUTO", "CPU", "GPU"),
        default="CPU",
        help="Device inferensi (default: CPU)",
    )
    ap.add_argument(
        "--conf",
        type=float,
        default=0.25,
        help="Ambang confidence pre-label (default: 0.25)",
    )
    ap.add_argument(
        "--max-frames",
        type=int,
        default=0,
        help="Batas maksimal gambar yang disimpan, 0 = semua (default: 0)",
    )
    args = ap.parse_args()
    if args.every < 1:
        ap.error("--every harus >= 1")
    if args.max_frames < 0:
        ap.error("--max-frames harus >= 0")
    return args


def main():
    args = parse_args()
    source = Path(args.source)
    if not source.is_file():
        raise SystemExit(f"Video sumber tidak ditemukan: {source}")

    out_dir = Path(args.out_dir)
    images_dir = out_dir / "images"
    labels_dir = out_dir / "labels"
    images_dir.mkdir(parents=True, exist_ok=True)
    labels_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "classes.txt").write_text("\n".join(CLASSES) + "\n", encoding="utf-8")

    detector = Detector(args.model, device=args.device, conf=args.conf)

    cap = cv2.VideoCapture(str(source))
    if not cap.isOpened():
        raise SystemExit(f"Gagal membuka video: {source}")

    stem = source.stem
    frame_idx = 0
    saved = 0
    boxes = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if frame_idx % args.every == 0:
                name = f"{stem}_f{frame_idx:06d}"
                img_path = images_dir / f"{name}.jpg"
                if not cv2.imwrite(
                    str(img_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 95]
                ):
                    raise SystemExit(f"Gagal menulis gambar: {img_path}")

                h, w = frame.shape[:2]
                lines = []
                for det in detector.detect(frame):
                    line = to_yolo_line(det, w, h)
                    if line is not None:
                        lines.append(line)
                (labels_dir / f"{name}.txt").write_text(
                    ("\n".join(lines) + "\n") if lines else "",
                    encoding="utf-8",
                )
                saved += 1
                boxes += len(lines)
                print(f"[save] {name}.jpg ({len(lines)} box)")
                if args.max_frames and saved >= args.max_frames:
                    break
            frame_idx += 1
    finally:
        cap.release()

    print(
        f"[done] gambar={saved} | box={boxes} | frames diproses={frame_idx} | "
        f"output={out_dir}"
    )
    if saved == 0:
        print("[warn] tidak ada frame yang diekstrak")


if __name__ == "__main__":
    main()
