"""Browser PNG regression metrics. Python 3.10+, NumPy, OpenCV. No image changes or network."""
import argparse
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np


# Fixed original-resolution points. Each pair is on one material, lit first.
PATCHES = {
    "court": [((1000, 220), (320, 322)), ((856, 845), (230, 942)), ((294, 401), (365, 533))],
    "lane": [((744, 880), (930, 828)), ((573, 805), (1036, 773))],
    "loft": [((93, 79), (612, 69)), ((328, 255), (440, 315)), ((465, 873), (695, 891))],
}
# x, y, width, height. These are diagnostics of the floor, not a texture ground truth.
FLOORS = {
    "court": (166, 844, 1108, 162), "loft": (230, 764, 920, 249),
    "lane": (483, 804, 574, 203), "bridge": (335, 616, 886, 361), "corner": (348, 820, 842, 114),
}
WIRES = [((604, 609), (486, 708)), ((728, 570), (624, 691)), ((768, 578), (714, 681))]


def read(path, mode=cv2.IMREAD_COLOR):
    image = cv2.imread(str(path), mode)
    if image is None:
        raise ValueError(f"Missing or unreadable image {path}")
    return image


def rgb(path):
    s = read(path)[:, :, ::-1].astype(np.float32) / 255
    return np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4)


def ev(linear, black=0.001):
    return np.log2(linear @ np.array([0.2126, 0.7152, 0.0722], np.float32) + black)


def blur(x, sigma):
    return cv2.GaussianBlur(x, (0, 0), sigma)


def patch(image, pos):
    x, y = pos
    return image[y-10:y+11, x-10:x+11]


def floor_metrics(before, after, rect):
    x, y, w, h = rect
    a = before[y:y+h, x:x+w]
    b = after[y:y+h, x:x+w]
    p, q = blur(a, 2), blur(b, 2)
    sd = np.sqrt(np.maximum(0, blur(p * p, 9) - blur(p, 9) ** 2))
    flat = (sd > 0.02) & (sd < 0.2)
    edge = sd > 0.42

    def stats(src, dst, mask):
        u, v = src[mask], dst[mask]
        if len(u) < 10 or not np.std(u) or not np.std(v):
            return None
        return dict(rms_ratio=np.std(v) / np.std(u), correlation=np.corrcoef(u, v)[0, 1])

    mid_a, mid_b = p - blur(a, 13), q - blur(b, 13)
    return dict(high=stats(a - p, b - q, flat), middle=stats(mid_a, mid_b, flat),
                edge_middle=stats(mid_a, mid_b, edge))


def cable_metrics(src, dst):
    # Locate once on the original. Always score the same paths, including after relighting.
    result = []
    for (x0, y0), (x1, y1) in WIRES:
        rows = []
        for y in range(y0, y1):
            x = round(x0 + (x1 - x0) * (y - y0) / (y1 - y0))
            x += int(np.argmin(blur(src[y-2:y+3, x-15:x+16], 1.5)[2])) - 15
            rows.append(dst[y, x-19:x+20])
        a = np.stack(rows)
        result.append((a[:, :7].mean() + a[:, -7:].mean()) / 2 - a[:, 17:22].mean())
    return result


def study(current, baseline):
    out = {}
    for scene, rect in FLOORS.items():
        src = rgb(current / scene / "original.png")
        if src.shape != (1024, 1536, 3):
            raise ValueError("Probes require the original 1536 × 1024 study images")
        report = dict(pairs=PATCHES.get(scene, []), floor_xywh=rect)
        for name, path in (("photo", None), ("old", baseline), ("new", current)):
            image = src if path is None else rgb(path / scene / "off.png")
            light = ev(image, 1e-4)
            measures = dict(delta_ev=[np.median(patch(light, a)) - np.median(patch(light, b))
                                      for a, b in report["pairs"]])
            if scene == "lane":
                measures["cables_ev"] = cable_metrics(ev(src), ev(image))
            measures["floor"] = floor_metrics(ev(src, 5e-4), ev(image, 5e-4), rect)
            report[name] = measures
        out[scene] = report
    return out


def measurement(image, reference, masks):
    if image.shape != reference.shape:
        raise ValueError("Input and target must be pixel aligned")
    shade, clear, border = masks
    delta = ev(image) - ev(reference)
    offset = np.median(delta[clear])
    residual = np.abs(delta - offset)
    # Exposure-invariant colour diagnostic, downweight RGB noise near black.
    def chroma(c):
        log = np.log2(c + 0.005)
        return log[:, :, [0, 2]] - log[:, :, 1:2]
    drift = chroma(image) - chroma(reference)
    return dict(inside=np.median(residual[shade]), outside=np.median(residual[clear]),
                border=np.median(residual[border]), offset=offset,
                color_inside=np.median(np.linalg.norm(drift[shade], axis=-1)),
                color_outside=np.median(np.linalg.norm(drift[clear], axis=-1)))


def paired(args):
    def erode(mask):
        return cv2.erode(mask.astype(np.uint8), np.ones((11, 11), np.uint8)) != 0

    rows = []
    for index in range(0, 540, 17):
        label = f"{index:03d}"
        folder = args.pairs / label
        target = rgb(folder / "target.jpg")
        mask = read(folder / "mask.jpg", cv2.IMREAD_GRAYSCALE)
        shade, clear = erode(mask >= 230), erode(mask <= 25)
        masks = shade, clear, ~(shade | clear)
        if any(not np.any(part) for part in masks):
            raise ValueError(f"Empty test region in {label}")
        hashes = {k: hashlib.sha256((folder / (k + ".jpg")).read_bytes()).hexdigest()
                  for k in ("image", "mask", "target")}
        row = dict(row=index, split="development" if index % 34 == 0 else "held_out",
                   file=(folder / "name.txt").read_text().strip(), shade_fraction=shade.mean(), sha256=hashes,
                   photo=measurement(rgb(folder / "image.jpg"), target, masks))
        for key, root in (("old", args.baseline), ("new", args.current), ("control", args.control)):
            data = json.loads((root / label / "meta.json").read_text())
            row[key] = measurement(rgb(root / label / "off.png"), target, masks)
            row[key]["field"] = data["sun"] is not None
        rows.append(row)
    summary = {}
    for split in ("development", "held_out", "all"):
        group = [r for r in rows if r["split"] == split or split == "all"]
        table = dict(count=len(group))
        for version in ("photo", "old", "new", "control"):
            scores = [r[version] for r in group]
            row = {key: np.mean([r[key] for r in scores]) for key in scores[0] if key != "field"}
            row["median_inside"] = np.median([r["inside"] for r in scores])
            if version != "photo":
                row["fields"] = sum(r["field"] for r in scores)
            table[version] = row
        table["improved_0.1"] = sum(int(r["new"]["inside"] < r["old"]["inside"] - 0.1) for r in group)
        table["worse_0.1"] = sum(int(r["new"]["inside"] > r["old"]["inside"] + 0.1) for r in group)
        summary[split] = table
    return dict(summary=summary, rows=rows)


def compare(current, reference):
    scenes = sorted(current.glob("*/meta.json"))
    if not scenes:
        raise ValueError("No current renders found")
    result = {}
    for meta in scenes:
        for frame in json.loads(meta.read_text())["frames"]:
            name = f"{meta.parent.name}/{frame}.png"
            diff = cv2.absdiff(read(current / name), read(reference / name))
            result[name] = dict(max=int(diff.max()), mae=diff.mean(), pixels_gt2=int(np.sum(diff.max(axis=2) > 2)))
    return result


def default(v):
    if isinstance(v, np.generic):
        return v.item()
    raise TypeError(type(v))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("current", "baseline", "output", "pairs", "control"):
        parser.add_argument("--" + name, type=Path, required=name in {"current", "baseline", "output"})
    parser.add_argument("--compare", action="store_true", help="Compare rendered PNGs to corresponding baseline frames")
    args = parser.parse_args()
    if bool(args.control) != bool(args.pairs) or (args.pairs and args.compare):
        parser.error("Use --pairs with --control, separately from --compare")
    if args.pairs:
        data = paired(args)
    elif args.compare:
        data = compare(args.current, args.baseline)
    else:
        data = study(args.current, args.baseline)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(data, indent=2, default=default, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
