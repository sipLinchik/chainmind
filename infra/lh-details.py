#!/usr/bin/env python3
# Failed audits + layout shift culprits from a Lighthouse JSON report.
import json, sys
r = json.load(open(sys.argv[1]))
for k, a in r['audits'].items():
    if a.get('score') is not None and a['score'] < 0.9 and a.get('scoreDisplayMode') in ('binary', 'numeric', 'metricSavings'):
        items = (a.get('details') or {}).get('items') or []
        print(f"- {k}: {a['title']} ({a.get('displayValue', '')})")
        for it in items[:4]:
            n = it.get('node') or {}
            print('   ', (n.get('snippet') or n.get('selector') or str(it))[:160])
