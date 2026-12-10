"""Fails the Semgrep job on any high or critical finding (ADR 0015).

Semgrep reports either the legacy scale (ERROR, WARNING, INFO) or the newer one (CRITICAL, HIGH,
MEDIUM, LOW, INFO). Only the known low severities pass; ERROR, HIGH, CRITICAL and any unknown
value fail, so a new scale can never slip through silently. Files Semgrep could not scan are
reported too, so a parse failure is never mistaken for a clean result.

Usage: python3 semgrep_gate.py semgrep.json
"""

import json
import sys
from collections import Counter

PASSING = {"INFO", "LOW", "WARNING", "MEDIUM"}


def main(path: str) -> int:
    with open(path, encoding="utf-8") as f:
        report = json.load(f)
    counts = Counter(r["extra"]["severity"] for r in report["results"])
    scan_errors = report.get("errors", [])
    print("Findings by severity:", dict(sorted(counts.items())) or "none")
    print("Scan errors (files not fully scanned):", len(scan_errors))
    for e in scan_errors:
        print("  ", e.get("type"), e.get("path", ""))
    blocking = sum(n for sev, n in counts.items() if sev not in PASSING)
    print("Blocking findings (ERROR, HIGH, CRITICAL or unknown):", blocking)
    return 1 if blocking or scan_errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
