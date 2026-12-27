#!/usr/bin/env python3
"""Summarise GPX and FIT activity files (the activity-analysis skill).

Reads GPX with lxml directly (fast on large files; any namespace, Garmin
and other track point extensions for heart rate, cadence, power and
temperature) and FIT with fitdecode. Prints a short report, or JSON.
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

STOP_SPEED = 0.5  # m/s: slower than this is stopped
STOP_MIN_S = 30  # a stop lasts at least this long
JUMP_SPEED = 50.0  # m/s: faster than this between two points is a GPS jump
ELE_THRESHOLD = 3.0  # m: smoothing for elevation gain and loss


@dataclass
class Point:
    t: datetime | None
    lat: float
    lon: float
    ele: float | None = None
    hr: float | None = None
    cad: float | None = None
    power: float | None = None
    temp: float | None = None


def local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if isinstance(tag, str) else ""


def parse_time(text: str | None) -> datetime | None:
    if not text:
        return None
    s = text.strip().replace("Z", "+00:00")
    try:
        t = datetime.fromisoformat(s)
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def num(text: str | None) -> float | None:
    try:
        return float(text) if text not in (None, "") else None
    except ValueError:
        return None


def read_gpx(path: Path) -> tuple[list[Point], dict]:
    from lxml import etree

    meta: dict = {}
    points: list[Point] = []
    for _, el in etree.iterparse(str(path), events=("end",), huge_tree=True):
        name = local(el.tag)
        if name == "gpx":
            meta["creator"] = el.get("creator")
        elif name == "name" and "name" not in meta and local(el.getparent().tag) == "trk":
            meta["name"] = (el.text or "").strip() or None
        elif name == "type" and local(el.getparent().tag) == "trk":
            meta["sport"] = (el.text or "").strip() or None
        elif name in ("trkpt", "rtept"):
            lat, lon = num(el.get("lat")), num(el.get("lon"))
            if lat is None or lon is None:
                el.clear()
                continue
            p = Point(t=None, lat=lat, lon=lon)
            for child in el.iter():
                n = local(child.tag)
                if n == "ele":
                    p.ele = num(child.text)
                elif n == "time":
                    p.t = parse_time(child.text)
                elif n in ("hr", "heartrate"):
                    p.hr = num(child.text)
                elif n in ("cad", "cadence", "runcadence"):
                    p.cad = num(child.text)
                elif n in ("power", "watts"):
                    p.power = num(child.text)
                elif n in ("atemp", "temp", "temperature"):
                    p.temp = num(child.text)
            points.append(p)
            el.clear()
    return points, meta


def read_fit(path: Path) -> tuple[list[Point], dict]:
    import fitdecode

    meta: dict = {"creator": None}
    points: list[Point] = []
    semi = 180.0 / 2**31
    with fitdecode.FitReader(str(path)) as fit:
        for frame in fit:
            if not isinstance(frame, fitdecode.FitDataMessage):
                continue
            get = lambda f: frame.get_value(f) if frame.has_field(f) else None  # noqa: E731
            if frame.name == "sport" or frame.name == "session":
                meta["sport"] = meta.get("sport") or (str(get("sport")) if get("sport") else None)
            elif frame.name == "file_id":
                meta["creator"] = str(get("manufacturer") or "") + (f" {get('product')}" if get("product") else "")
            elif frame.name == "record":
                lat, lon = get("position_lat"), get("position_long")
                if lat is None or lon is None:
                    continue
                t = get("timestamp")
                if isinstance(t, datetime) and t.tzinfo is None:
                    t = t.replace(tzinfo=timezone.utc)
                ele = get("enhanced_altitude")
                points.append(
                    Point(
                        t=t if isinstance(t, datetime) else None,
                        lat=lat * semi,
                        lon=lon * semi,
                        ele=float(ele) if ele is not None else (float(get("altitude")) if get("altitude") is not None else None),
                        hr=float(get("heart_rate")) if get("heart_rate") is not None else None,
                        cad=float(get("cadence")) if get("cadence") is not None else None,
                        power=float(get("power")) if get("power") is not None else None,
                        temp=float(get("temperature")) if get("temperature") is not None else None,
                    )
                )
    return points, meta


def haversine(a: Point, b: Point) -> float:
    r = 6371008.8
    p1, p2 = math.radians(a.lat), math.radians(b.lat)
    dp, dl = p2 - p1, math.radians(b.lon - a.lon)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def smoothed_climb(eles: list[float]) -> tuple[float, float]:
    """Gain and loss with a hysteresis threshold, after a 5-point median."""
    if len(eles) < 2:
        return 0.0, 0.0
    med = [statistics.median(eles[max(0, i - 2) : i + 3]) for i in range(len(eles))]
    gain = loss = 0.0
    ref = med[0]
    for e in med[1:]:
        if e - ref >= ELE_THRESHOLD:
            gain += e - ref
            ref = e
        elif ref - e >= ELE_THRESHOLD:
            loss += ref - e
            ref = e
    return gain, loss


def fmt_dur(s: float | None) -> str:
    if s is None:
        return "-"
    s = int(round(s))
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m}:{sec:02d}"


def fmt_pace(sec_per_km: float | None) -> str:
    if not sec_per_km or sec_per_km <= 0 or sec_per_km > 6 * 3600:
        return "-"
    m, s = divmod(int(round(sec_per_km)), 60)
    return f"{m}:{s:02d} /km"


def mean(xs: list[float]) -> float | None:
    return sum(xs) / len(xs) if xs else None


def analyse(points: list[Point], meta: dict, tz: ZoneInfo, split_km: float, max_hr: float | None) -> dict:
    timed = [p for p in points if p.t is not None]
    pts = timed if len(timed) >= 2 else points
    pts.sort(key=lambda p: p.t or datetime.min.replace(tzinfo=timezone.utc))
    dist = moving_s = moving_m = 0.0
    stops: list[tuple[datetime, float]] = []
    stop_start: datetime | None = None
    split_m = split_km * 1000
    splits: list[dict] = []
    cur = {"start_t": pts[0].t if pts else None, "start_d": 0.0, "eles": [], "hrs": [], "moving": 0.0}
    for a, b in zip(pts, pts[1:]):
        d = haversine(a, b)
        dt = (b.t - a.t).total_seconds() if a.t and b.t else None
        if dt is not None and dt > 0 and d / dt > JUMP_SPEED:
            continue  # a GPS jump
        dist += d
        if dt is not None and dt > 0:
            if d / dt >= STOP_SPEED and dt <= 60:
                moving_s += dt
                moving_m += d
                cur["moving"] += dt
                if stop_start is not None and a.t is not None:
                    length = (a.t - stop_start).total_seconds()
                    if length >= STOP_MIN_S:
                        stops.append((stop_start, length))
                    stop_start = None
            elif stop_start is None:
                stop_start = a.t
        if b.ele is not None:
            cur["eles"].append(b.ele)
        if b.hr is not None:
            cur["hrs"].append(b.hr)
        while dist - cur["start_d"] >= split_m:
            g, l = smoothed_climb(cur["eles"])
            elapsed = (b.t - cur["start_t"]).total_seconds() if b.t and cur["start_t"] else None
            splits.append(
                {
                    "km": round((len(splits) + 1) * split_km, 3),
                    "time_s": elapsed,
                    "moving_s": cur["moving"],
                    "pace": fmt_pace(elapsed / split_km if elapsed else None),
                    "gain_m": round(g),
                    "loss_m": round(l),
                    "avg_hr": round(mean(cur["hrs"])) if cur["hrs"] else None,
                }
            )
            cur = {"start_t": b.t, "start_d": cur["start_d"] + split_m, "eles": [b.ele] if b.ele is not None else [], "hrs": [], "moving": 0.0}
    rest = dist - cur["start_d"]
    if rest >= 50 and pts and pts[-1].t and cur["start_t"]:
        elapsed = (pts[-1].t - cur["start_t"]).total_seconds()
        g, l = smoothed_climb(cur["eles"])
        splits.append(
            {
                "km": round(dist / 1000, 3),
                "time_s": elapsed,
                "moving_s": cur["moving"],
                "pace": fmt_pace(elapsed / (rest / 1000) if rest else None),
                "gain_m": round(g),
                "loss_m": round(l),
                "avg_hr": round(mean(cur["hrs"])) if cur["hrs"] else None,
                "partial": True,
            }
        )
    eles = [p.ele for p in pts if p.ele is not None]
    gain, loss = smoothed_climb(eles)
    hrs = [p.hr for p in pts if p.hr is not None]
    cads = [p.cad for p in pts if p.cad is not None and p.cad > 0]
    powers = [p.power for p in pts if p.power is not None]
    start, end = (pts[0].t, pts[-1].t) if pts and pts[0].t and pts[-1].t else (None, None)
    full = [s for s in splits if not s.get("partial") and s["time_s"]]
    out = {
        "name": meta.get("name"),
        "sport": meta.get("sport"),
        "device": meta.get("creator"),
        "points": len(pts),
        "start": start.astimezone(tz).isoformat() if start else None,
        "end": end.astimezone(tz).isoformat() if end else None,
        "distance_km": round(dist / 1000, 2),
        "elapsed_s": (end - start).total_seconds() if start and end else None,
        "moving_s": moving_s,
        "moving_km": round(moving_m / 1000, 2),
        "moving_pace": fmt_pace(moving_s / (moving_m / 1000) if moving_m else None),
        "avg_pace": fmt_pace((end - start).total_seconds() / (dist / 1000) if start and end and dist else None),
        "moving_speed_kmh": round(moving_m / moving_s * 3.6, 1) if moving_s else None,
        "elevation": {
            "gain_m": round(gain),
            "loss_m": round(loss),
            "min_m": round(min(eles)) if eles else None,
            "max_m": round(max(eles)) if eles else None,
        }
        if eles
        else None,
        "heart_rate": {"avg": round(mean(hrs)), "max": round(max(hrs))} if hrs else None,
        "cadence_avg": round(mean(cads)) if cads else None,
        "power_avg": round(mean(powers)) if powers else None,
        "stops": [{"at": s.astimezone(tz).strftime("%H:%M"), "seconds": round(l)} for s, l in stops],
        "splits": splits,
        "fastest_split": min(full, key=lambda s: s["time_s"])["km"] if full else None,
        "slowest_split": max(full, key=lambda s: s["time_s"])["km"] if full else None,
    }
    if max_hr and hrs:
        zones = [0.0] * 5
        for a, b in zip(pts, pts[1:]):
            if a.hr is None or not a.t or not b.t:
                continue
            dt = (b.t - a.t).total_seconds()
            if 0 < dt <= 60:
                z = min(4, max(0, int((a.hr / max_hr - 0.5) * 10)))
                if a.hr / max_hr >= 0.5:
                    zones[z] += dt
        out["hr_zones_s"] = {f"Z{i + 1}": round(s) for i, s in enumerate(zones)}
    return out


def report(path: Path, a: dict) -> str:
    lines = [f"## {path.name}"]
    when = ""
    if a["start"]:
        s = datetime.fromisoformat(a["start"])
        e = datetime.fromisoformat(a["end"]) if a["end"] else None
        when = f"{s:%a %d %b %Y}, {s:%H:%M}" + (f" to {e:%H:%M}" if e else "")
    head = ", ".join(x for x in [when, a["sport"], a["name"], a["device"]] if x)
    if head:
        lines.append(head)
    lines.append(
        f"Distance {a['distance_km']} km · elapsed {fmt_dur(a['elapsed_s'])} · moving {fmt_dur(a['moving_s'])} over {a['moving_km']} km"
    )
    lines.append(
        f"Pace: moving {a['moving_pace']} ({a['moving_speed_kmh'] or '-'} km/h), overall {a['avg_pace']}"
    )
    e = a["elevation"]
    if e:
        lines.append(f"Elevation: +{e['gain_m']} m / -{e['loss_m']} m, from {e['min_m']} m to {e['max_m']} m")
    else:
        lines.append("Elevation: not recorded")
    hr = a["heart_rate"]
    lines.append(f"Heart rate: avg {hr['avg']}, max {hr['max']}" if hr else "Heart rate: not recorded")
    lines.append(f"Cadence: avg {a['cadence_avg']}" if a["cadence_avg"] else "Cadence: not recorded")
    if a["power_avg"]:
        lines.append(f"Power: avg {a['power_avg']} W")
    if a.get("hr_zones_s"):
        lines.append("HR zones: " + ", ".join(f"{k} {fmt_dur(v)}" for k, v in a["hr_zones_s"].items()))
    if a["stops"]:
        total = sum(s["seconds"] for s in a["stops"])
        lines.append(f"Stops: {len(a['stops'])}, {fmt_dur(total)} in all (longest {fmt_dur(max(s['seconds'] for s in a['stops']))})")
    if a["splits"]:
        lines.append("Splits:")
        for s in a["splits"]:
            hr_s = f", HR {s['avg_hr']}" if s["avg_hr"] else ""
            tag = " (partial)" if s.get("partial") else ""
            lines.append(
                f"  km {s['km']:g}{tag}: {fmt_dur(s['time_s'])} ({s['pace']}), +{s['gain_m']} m / -{s['loss_m']} m{hr_s}"
            )
        if a["fastest_split"] is not None:
            lines.append(f"Fastest split: km {a['fastest_split']:g}; slowest: km {a['slowest_split']:g}")
    return "\n".join(lines)


def load(path: Path) -> tuple[list[Point], dict]:
    suffix = path.suffix.lower()
    if suffix == ".fit":
        return read_fit(path)
    if suffix in (".gpx", ".xml"):
        return read_gpx(path)
    head = path.read_bytes()[:64]
    return read_fit(path) if b".FIT" in head[:16] else read_gpx(path)


def chart(results: list[tuple[Path, list[Point], dict]], out: Path) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(figsize=(10, 4))
    for path, pts, _ in results:
        d, xs, ys = 0.0, [], []
        for a, b in zip(pts, pts[1:]):
            d += haversine(a, b)
            if b.ele is not None:
                xs.append(d / 1000)
                ys.append(b.ele)
        ax.plot(xs, ys, label=path.name)
    ax.set_xlabel("km")
    ax.set_ylabel("elevation (m)")
    ax.legend()
    fig.tight_layout()
    fig.savefig(out, dpi=120)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("files", nargs="+", type=Path)
    ap.add_argument("--tz", default="UTC")
    ap.add_argument("--split-km", type=float, default=1.0)
    ap.add_argument("--max-hr", type=float)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--chart", type=Path)
    args = ap.parse_args(argv)
    try:
        tz = ZoneInfo(args.tz)
    except Exception:
        print(f"unknown time zone {args.tz!r}; using UTC", file=sys.stderr)
        tz = ZoneInfo("UTC")
    results, out = [], []
    for f in args.files:
        if not f.exists():
            print(f"{f}: no such file", file=sys.stderr)
            continue
        try:
            pts, meta = load(f)
        except Exception as e:  # noqa: BLE001
            print(f"{f}: could not read ({type(e).__name__}: {e})", file=sys.stderr)
            continue
        if len(pts) < 2:
            print(f"{f}: no track points", file=sys.stderr)
            continue
        a = analyse(pts, meta, tz, args.split_km, args.max_hr)
        results.append((f, pts, a))
        out.append({"file": f.name, **a})
    if not results:
        return 1
    if args.json:
        print(json.dumps(out if len(out) > 1 else out[0], indent=1, default=str))
    else:
        print("\n\n".join(report(f, a) for f, _, a in results))
        if len(results) > 1:
            print("\n## Comparison")
            for f, _, a in results:
                print(f"{f.name}: {a['distance_km']} km, moving {fmt_dur(a['moving_s'])}, {a['moving_pace']}, +{(a['elevation'] or {}).get('gain_m', '-')} m")
    if args.chart:
        chart([(f, p, a) for f, p, a in results], args.chart)
        print(f"\nChart: {args.chart}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
