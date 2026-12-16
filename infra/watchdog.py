#!/usr/bin/env python3
"""Chainmind watchdog (cron every 5 min on the VPS, runs outside the API container).

Checks: landing, docs, app, public API health, agent loop alive, DB, service wallet balances vs the
thresholds from the admin panel (gas = admin > Settings > alerts), agent error burst, disk.
Alerts go to the admin Telegram chat (TELEGRAM_BOT_TOKEN / TELEGRAM_ADMIN_CHAT_ID from api.env):
first failure right away, a reminder every REMIND_MIN while it keeps failing, and a "recovered" note.

  watchdog.py            run the checks, alert on changes
  watchdog.py --dry      run the checks, print, send nothing
  watchdog.py --drill    send a drill alert + the current report (end-to-end alert test)
"""
import json, os, ssl, sys, time, shutil, urllib.request, urllib.error

ENV_FILE = os.environ.get('CHAINMIND_ENV', '/opt/chainmind/api.env')
STATE_FILE = os.environ.get('WATCHDOG_STATE', '/opt/chainmind/data/watchdog-state.json')
API_LOCAL = os.environ.get('API_LOCAL', 'http://127.0.0.1:8787')
REMIND_MIN = int(os.environ.get('WATCHDOG_REMIND_MIN', '60'))
SITES = [
    ('landing', 'https://usechainmind.xyz/', 'Chainmind'),
    ('docs', 'https://usechainmind.xyz/docs/', None),
    ('app', 'https://app.usechainmind.xyz/', None),
    ('api', 'https://api.usechainmind.xyz/v1/health', '"ok":true'),
]


def load_env(path):
    env = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    k, v = line.split('=', 1)
                    env[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return env


def http(url, headers=None, timeout=15):
    req = urllib.request.Request(url, headers={'user-agent': 'chainmind-watchdog', **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ssl.create_default_context()) as r:
            return r.status, r.read(400_000).decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read(2000).decode('utf-8', 'replace')
    except Exception as e:  # network, TLS, timeout
        return 0, str(e)


def check_site(name, url, must):
    # two tries 10 s apart: one dropped packet is not an outage
    for attempt in range(2):
        t0 = time.time()
        code, body = http(url)
        ms = int((time.time() - t0) * 1000)
        if code == 200 and (must is None or must in body):
            return True, f'{code} in {ms} ms'
        if attempt == 0:
            time.sleep(10)
    return False, f'{url} answered {code or "no response"} ({body[:120]!r})'


def sol(lamports):
    return f'{lamports / 1e9:.4f} SOL' if lamports is not None else 'unknown'


def checks(env):
    out = {}
    for name, url, must in SITES:
        out[name] = check_site(name, url, must)
    code, body = http(API_LOCAL + '/v1/health/deep', {'authorization': 'Bearer ' + env.get('ADMIN_API_TOKEN', '')})
    if code != 200:
        out['loop'] = (False, f'health/deep answered {code or "no response"}: {body[:120]}')
        return out
    h = json.loads(body)
    lp = h['loop']
    out['loop'] = (lp['ok'], f"last tick {lp['ageSec']} s ago, took {lp['lastTickMs']} ms, {lp['agents']} agents" if lp['ok'] else
                   f"agent loop stalled: no finished tick for {lp['ageSec']} s (limit {lp['staleAfterSec']} s)")
    out['db'] = (h['db']['ok'], 'ok' if h['db']['ok'] else 'database query failed')
    for w in h['wallets']:
        ok = not w.get('alert')
        out[f"wallet_{w['role']}"] = (ok, f"{sol(w['lamports'])} (alert below {sol(w['minLamports'])}, {w['cluster']})" if ok else
                                      f"{w['role']} wallet {w['address']} is low: {sol(w['lamports'])}, alert below {sol(w['minLamports'])} ({w['cluster']}). Top it up from the spending wallet")
    out['errors'] = (h['errors10m'] < 20, f"{h['errors10m']} agent errors in 10 min")
    jl = h['limits']['jupiter']
    out['jupiter'] = (sum(jl['queued'].values()) < 60, f"queue {jl['queued']}, rejected busy {jl['rejectedBusy']}, 429 pauses {jl['throttled']}, wait p95 {jl['waitP95Ms']} ms")
    out['_mode'] = (True, f"{h['cluster']} / {h['execution']}, api rss {h['memMb']} MB")
    return out


def disk():
    u = shutil.disk_usage('/')
    pct = u.used * 100 // u.total
    return pct < 85, f'disk {pct}% used'


def send(env, text):
    token, chat = env.get('TELEGRAM_BOT_TOKEN', ''), env.get('TELEGRAM_ADMIN_CHAT_ID', '')
    if not token or not chat:
        print('telegram not configured:', text)
        return False
    data = json.dumps({'chat_id': chat, 'text': text[:3900], 'disable_web_page_preview': True}).encode()
    req = urllib.request.Request(f'https://api.telegram.org/bot{token}/sendMessage', data=data, headers={'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status == 200
    except Exception as e:
        print('telegram send failed:', e)
        return False


def main():
    dry, drill = '--dry' in sys.argv, '--drill' in sys.argv
    env = load_env(ENV_FILE)
    res = checks(env)
    res['disk'] = disk()
    now = time.time()
    report = '\n'.join(f"{'OK ' if ok else 'FAIL'} {k}: {msg}" for k, (ok, msg) in res.items())
    print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), '\n' + report)
    if drill:
        ok = send(env, 'Chainmind DRILL: watchdog alert test (no action needed).\n' + report)
        print('drill delivered:', ok)
        return
    try:
        with open(STATE_FILE) as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}
    msgs = []
    for k, (ok, msg) in res.items():
        st = state.get(k, {})
        if not ok:
            first = 'since' not in st
            st.setdefault('since', now)
            if first or now - st.get('alerted', 0) >= REMIND_MIN * 60:
                mins = int((now - st['since']) / 60)
                msgs.append(f"FAIL {k}: {msg}" + (f" (for {mins} min)" if not first else ''))
                st['alerted'] = now
        elif 'since' in st:
            mins = int((now - st['since']) / 60)
            msgs.append(f"RECOVERED {k} after {mins} min: {msg}")
            st = {}
        state[k] = st
    if msgs and not dry:
        send(env, (os.environ.get('WATCHDOG_TAG', '') + ' Chainmind watchdog').strip() + '\n' + '\n'.join(msgs))
    if msgs:
        print('alerts:', msgs if not dry else '(dry run, not sent)')
    if not dry:
        tmp = STATE_FILE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(state, f)
        os.replace(tmp, STATE_FILE)


if __name__ == '__main__':
    main()
