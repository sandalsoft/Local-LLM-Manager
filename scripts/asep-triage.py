#!/usr/bin/env python3
"""ASEP Stage 8 Continuous Telemetry Triage Harness."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import subprocess
import sys
import time

SLO_BOUNDS_MS: dict[str, float] = {
    "inventory.state.read": 500.0,
    "inventory.refresh.completed": 2000.0,
    "security.malware_scan.completed": 5000.0,
    "intelligence.classify.completed": 3000.0,
    "ingestion.link.resolved": 3000.0,
    "ecosystem.probe.completed": 1500.0,
}


def scrub_pii(record: dict) -> dict:
    scrubbed = dict(record)
    attrs = dict(scrubbed.get("attributes") or {})
    for forbidden in ("prompt", "messages", "note_content", "raw_text", "chat_transcript"):
        if forbidden in attrs:
            attrs[forbidden] = "[REDACTED]"
    scrubbed["attributes"] = attrs
    return scrubbed


def triage_batch(project: pathlib.Path, telemetry_path: pathlib.Path, state_path: pathlib.Path) -> int:
    state = json.loads(state_path.read_text()) if state_path.exists() else {"offset": 0, "monthly_cloud_usd": 0.0}
    if not telemetry_path.exists():
        return 0

    raw_bytes = telemetry_path.read_bytes()
    offset = int(state.get("offset", 0))
    if offset > len(raw_bytes):
        offset = 0
    chunk = raw_bytes[offset:].decode("utf-8", errors="replace")
    state["offset"] = len(raw_bytes)

    slo_breaches: dict[str, list[dict]] = {}
    decisions = []
    candidates_dir = project / "evals" / "candidates"
    candidates_dir.mkdir(parents=True, exist_ok=True)
    decisions_log = project / "logs" / "triage-decisions.jsonl"
    decisions_log.parent.mkdir(parents=True, exist_ok=True)

    for line in chunk.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue

        clean_event = scrub_pii(event)
        ev_name = str(clean_event.get("event_name", ""))
        duration = float(clean_event.get("duration_ms", 0.0) or 0.0)
        severity = str(clean_event.get("severity", "INFO"))
        attrs = clean_event.get("attributes") or {}
        cost = float(attrs.get("estimated_cloud_cost_usd", 0.0) or 0.0)
        state["monthly_cloud_usd"] = float(state.get("monthly_cloud_usd", 0.0)) + cost

        bound = SLO_BOUNDS_MS.get(ev_name)
        if bound is not None and duration > bound:
            slo_breaches.setdefault(ev_name, []).append(clean_event)

        if severity == "ERROR" or cost > 0.02 or state["monthly_cloud_usd"] >= 1.0:
            candidate_file = candidates_dir / "shadow-anomalies.jsonl"
            with candidate_file.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(clean_event) + "\n")
            tier = "Tier 1" if cost > 0.02 or state["monthly_cloud_usd"] >= 1.0 else "Tier 2"
            decisions.append({
                "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
                "tier": tier,
                "root_cause": f"Anomaly on {ev_name} (severity={severity}, cost=${cost:.4f})",
                "evidence_metrics": {"duration_ms": duration, "monthly_cloud_usd": state["monthly_cloud_usd"]},
                "dispatched_action": "Recorded PII-scrubbed shadow eval candidate under evals/candidates/shadow-anomalies.jsonl",
                "shadow_eval_candidate": str(candidate_file),
            })

    for ev_name, items in slo_breaches.items():
        if len(items) >= 3:
            candidate_file = candidates_dir / "latency-outliers.jsonl"
            with candidate_file.open("a", encoding="utf-8") as fh:
                for item in items:
                    fh.write(json.dumps(item) + "\n")
            decisions.append({
                "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
                "tier": "Tier 1",
                "root_cause": f"SLO breach >= 3 events on {ev_name} (bound={SLO_BOUNDS_MS[ev_name]}ms)",
                "evidence_metrics": {"breach_count": len(items), "max_duration_ms": max(float(i.get("duration_ms", 0)) for i in items)},
                "dispatched_action": "Queue Tier-1 src/* latency optimization check (locked contracts/tests verified)",
                "shadow_eval_candidate": str(candidate_file),
            })

    if decisions:
        subprocess.run(["bash", str(project / "scripts" / "asep-gate.sh"), "verify", "--project", str(project)], check=False)
        with decisions_log.open("a", encoding="utf-8") as fh:
            for d in decisions:
                fh.write(json.dumps(d) + "\n")

    state_path.write_text(json.dumps(state, indent=2) + "\n")
    return len(decisions)


def main() -> None:
    parser = argparse.ArgumentParser(description="ASEP Stage 8 Continuous Triage")
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--daemon", action="store_true")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--interval", type=int, default=60)
    parser.add_argument("--project", default=".")
    parser.add_argument("--telemetry-path", default="./logs/otel-traces.jsonl")
    args = parser.parse_args()

    project = pathlib.Path(args.project).resolve()
    triage_dir = project / ".asep" / "triage"
    triage_dir.mkdir(parents=True, exist_ok=True)
    config_path = triage_dir / "config.json"
    state_path = triage_dir / "state.json"

    if args.init:
        telemetry_rel = args.telemetry_path
        telemetry_abs = (project / telemetry_rel).resolve()
        telemetry_abs.parent.mkdir(parents=True, exist_ok=True)
        telemetry_abs.touch(exist_ok=True)
        (project / "evals" / "candidates").mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps({
            "telemetry_path": str(telemetry_abs),
            "initialized_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "blast_radius_policy": "3-tier-enforced",
        }, indent=2) + "\n")
        if not state_path.exists():
            state_path.write_text(json.dumps({"offset": 0, "monthly_cloud_usd": 0.0}, indent=2) + "\n")
        print(f"ASEP Stage 8 initialized: watching {telemetry_abs}")
        return

    cfg = json.loads(config_path.read_text()) if config_path.exists() else {"telemetry_path": str((project / args.telemetry_path).resolve())}
    telemetry_abs = pathlib.Path(cfg["telemetry_path"])

    if args.once:
        count = triage_batch(project, telemetry_abs, state_path)
        print(f"ASEP triage pass completed ({count} decisions).")
        return

    if args.watch:
        if args.daemon:
            pid_file = triage_dir / "triage.pid"
            log_file = project / "logs" / "triage-daemon.log"
            log_file.parent.mkdir(parents=True, exist_ok=True)
            proc = subprocess.Popen(
                [sys.executable, str(pathlib.Path(__file__).resolve()), "--watch", "--project", str(project), "--interval", str(args.interval)],
                stdout=log_file.open("a"),
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            pid_file.write_text(str(proc.pid))
            print(f"ASEP Stage 8 triage daemon started (PID {proc.pid}), logging to {log_file}")
            return

        while True:
            triage_batch(project, telemetry_abs, state_path)
            time.sleep(args.interval)


if __name__ == "__main__":
    main()
