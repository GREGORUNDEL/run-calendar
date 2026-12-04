#!/usr/bin/env python3
"""Export everything Garmin has about the runs of one month into a single text file.

Usage: python scripts/export_month.py 2026-11 out.md

Per run: the full activity summary from Garmin, every field of the FIT session
(cadence, stride, running dynamics, training effect, ...), every lap, and
time in heart-rate zones. Plus the month's daily sleep / resting HR / HRV.
The file is meant for analysis in another AI tool; it is not committed.
"""

from __future__ import annotations

import io
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync  # noqa: E402

MAX_HR = 201
ZONES = [0.6, 0.7, 0.8, 0.9]
SKIP_FIT = {"timestamp", "message_index", "event", "event_type", "event_group", "sport", "sub_sport", "trigger",
            "lap_trigger", "first_lap_index", "num_laps", "start_position_lat", "start_position_long",
            "end_position_lat", "end_position_long", "nec_lat", "nec_long", "swc_lat", "swc_long"}


def fmt(v):
    if isinstance(v, float):
        return f"{v:.3f}".rstrip("0").rstrip(".")
    if isinstance(v, datetime):
        return v.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(v, (list, tuple)):
        return "[" + ", ".join(fmt(x) for x in v if x is not None) + "]"
    return str(v)


def flatten(d, prefix=""):
    out = []
    for k, v in d.items():
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            out.extend(flatten(v, key + "."))
        elif isinstance(v, list):
            if v and all(not isinstance(x, (dict, list)) for x in v):
                out.append((key, fmt(v)))
            elif v:
                out.append((key, f"<{len(v)} items>"))
        elif v not in (None, ""):
            out.append((key, fmt(v)))
    return out


def fit_messages(fit_bytes):
    import fitdecode

    session, laps, records = None, [], []
    with fitdecode.FitReader(io.BytesIO(fit_bytes), check_crc=fitdecode.CrcCheck.DISABLED,
                             error_handling=fitdecode.ErrorHandling.IGNORE) as fit:
        for fr in fit:
            if fr.frame_type != fitdecode.FIT_FRAME_DATA:
                continue
            if fr.name in ("session", "lap"):
                row = {}
                for f in fr.fields:
                    if f.name.startswith("unknown") or f.name in SKIP_FIT or f.value is None:
                        continue
                    row[f.name + (f" ({f.units})" if f.units else "")] = f.value
                if fr.name == "session":
                    session = row
                else:
                    laps.append(row)
            elif fr.name == "record":
                hr = fr.get_value("heart_rate", fallback=None)
                ts = fr.get_value("timestamp", fallback=None)
                if hr and ts is not None:
                    records.append((ts.timestamp(), int(hr)))
    return session, laps, records


def zones_text(records):
    bounds = [0] + [round(MAX_HR * p) for p in ZONES] + [999]
    secs = [0.0] * 5
    for (t0, hr), (t1, _) in zip(records, records[1:]):
        dt = t1 - t0
        if 0 < dt <= 10:
            for z in range(5):
                if bounds[z] <= hr < bounds[z + 1]:
                    secs[z] += dt
    total = sum(secs) or 1
    names = [f"Z{z + 1} {bounds[z]}-{bounds[z + 1] - 1 if z < 4 else '+'}" for z in range(5)]
    return "; ".join(f"{n}: {s / 60:.1f} min ({s / total * 100:.0f}%)" for n, s in zip(names, secs))


def lap_table(laps):
    if not laps:
        return "(no laps)\n"
    cols = []
    for lap in laps:
        for k in lap:
            if k not in cols:
                cols.append(k)
    lines = ["| lap | " + " | ".join(cols) + " |", "|" + "---|" * (len(cols) + 1)]
    for i, lap in enumerate(laps, 1):
        lines.append(f"| {i} | " + " | ".join(fmt(lap.get(c, "")) for c in cols) + " |")
    return "\n".join(lines) + "\n"


def main(month: str, out_path: str) -> int:
    token = sync.get_token(os.environ["GARMIN_API_KEY"])
    runs = sorted((r for r in sync.load_runs().values()
                   if r.get("source", "garmin") == "garmin" and r["date"].startswith(month)),
                  key=lambda r: r["start"])
    days_file = sync.DATA_DIR / "days.json"
    days = json.loads(days_file.read_text(encoding="utf-8")).get("days", {}) if days_file.exists() else {}

    out = [f"# Garmin running data export — {month}",
           "",
           f"Runner's max heart rate (field test): {MAX_HR} bpm. Zones below are % of max: Z1 <60%, Z2 60-70%, Z3 70-80%, Z4 80-90%, Z5 >90%.",
           "Units: Garmin summary uses meters, seconds, meters/second, bpm. FIT fields carry their own units in brackets.",
           "",
           "## Month overview",
           "",
           "| date | start | distance km | duration | pace min/km | avg HR | max HR | aerobic TE |",
           "|---|---|---|---|---|---|---|---|"]
    for r in runs:
        pace = r["duration"] / (r["distance"] / 1000) if r.get("distance") else 0
        out.append(f"| {r['date']} | {r['start'][11:]} | {r['distance'] / 1000:.2f} | {r['duration'] // 60}:{r['duration'] % 60:02d} | "
                   f"{int(pace // 60)}:{int(pace % 60):02d} | {r.get('avgHr') or ''} | {r.get('maxHr') or ''} | {r.get('te') or ''} |")
    total_km = sum(r["distance"] for r in runs) / 1000
    out += ["", f"Total: {len(runs)} runs, {total_km:.1f} km.", ""]

    out += ["## Daily recovery data (sleep is the night before that date)", "",
            "| date | sleep h | deep min | light min | REM min | awake min | sleep score | sleep HR | resting HR | HRV ms | HRV status | HRV normal range |",
            "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for d in sorted(k for k in days if k.startswith(month)):
        w = days[d]
        m = lambda k: f"{w[k] / 60:.0f}" if w.get(k) else ""
        out.append(f"| {d} | {w['sleep'] / 3600:.2f} | {m('deep')} | {m('light')} | {m('rem')} | {m('awake')} | " if w.get("sleep") else f"| {d} | | | | | | ")
        out[-1] += (f"{w.get('score') or ''} | {w.get('sleepHr') or ''} | {w.get('rhr') or ''} | {w.get('hrv') or ''} | "
                    f"{w.get('hrvStatus') or ''} | {(str(w.get('hrvLow')) + '-' + str(w.get('hrvHigh'))) if w.get('hrvLow') else ''} |")
    out.append("")

    headers = {"Accept": "application/json", "Authorization": f"Bearer {token}"}
    for r in runs:
        print(f"{r['date']} {r['name']}")
        out += [f"## Run {r['date']} {r['start'][11:]} — {r['name']}", ""]
        try:
            detail = json.loads(sync._request("GET", f"/activity-service/activity/{r['id']}", headers=headers))
            summary = detail.get("summaryDTO") or {}
            out += ["### Garmin summary", ""] + [f"- {k}: {v}" for k, v in flatten(summary)] + [""]
            meta = {k: v for k, v in detail.items() if k not in ("summaryDTO", "metadataDTO", "splitSummaries", "geoPolylineDTO")}
            extra = [(k, v) for k, v in flatten(meta) if not k.startswith(("userProfile", "owner"))]
            if extra:
                out += ["### Activity info", ""] + [f"- {k}: {v}" for k, v in extra] + [""]
            for s in detail.get("splitSummaries") or []:
                out += [f"### Split summary: {s.get('splitType')}", ""] + [f"- {k}: {v}" for k, v in flatten(s)] + [""]
        except sync.SyncError as exc:
            out += [f"(summary not available: {exc})", ""]
        try:
            fit = sync.download_fit(token, r["id"])
            session, laps, records = fit_messages(fit) if fit else (None, [], [])
            if session:
                out += ["### Watch session (FIT)", ""] + [f"- {k}: {fmt(v)}" for k, v in session.items()] + [""]
            if records:
                out += ["### Time in heart-rate zones", "", zones_text(records), ""]
            out += ["### Laps (FIT)", "", lap_table(laps)]
        except Exception as exc:
            out += [f"(FIT not available: {exc})", ""]
        time.sleep(0.3)

    Path(out_path).write_text("\n".join(out) + "\n", encoding="utf-8")
    print(f"Written {out_path}: {len(runs)} runs")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
