#!/usr/bin/env python3
"""Summary of infra/sample-stats.sh CSV files: CPU% / RSS per container, host load and free memory."""
import csv, sys, statistics


def mb(s):
    s = s.strip()
    for unit, k in (('GiB', 1024), ('MiB', 1), ('KiB', 1 / 1024), ('GB', 1000), ('MB', 1), ('kB', 0.001)):
        if s.endswith(unit):
            return float(s[:-len(unit)]) * k
    return float(s or 0)


for path in sys.argv[1:]:
    rows = list(csv.DictReader(open(path)))
    print(f'## {path} ({len(rows)} samples)')
    load = [float(r['load1']) for r in rows]
    avail = [float(r['mem_avail_mb']) for r in rows]
    if load:
        print(f'host load1: avg {statistics.mean(load):.2f}, max {max(load):.2f} (2 vCPU); mem available min {min(avail):.0f} MB of 7940')
    for name in sorted({r['container'] for r in rows}):
        rs = [r for r in rows if r['container'] == name]
        cpu = sorted(float(r['cpu_pct']) for r in rs)
        mem = [mb(r['mem']) for r in rs]
        p95 = cpu[min(len(cpu) - 1, int(0.95 * len(cpu)))]
        print(f'{name}: cpu avg {statistics.mean(cpu):.1f}%, p95 {p95:.1f}%, max {max(cpu):.1f}% (100% = 1 core); rss avg {statistics.mean(mem):.0f} MB, max {max(mem):.0f} MB')
