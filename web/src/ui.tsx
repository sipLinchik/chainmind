// Small shared UI pieces (draft styling; the real design comes later).
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { short } from './api';

export function TxLink({ href, label }: { href?: string | null; label?: string }) {
  if (!href) return <span className="muted">-</span>;
  return <a className="txlink" href={href} target="_blank" rel="noreferrer">{label ?? 'tx'}</a>;
}
export function Addr({ a, href }: { a?: string | null; href?: string | null }) {
  if (!a) return <span className="muted">-</span>;
  return <span className="mono nowrap" title={a}>{href ? <a href={href} target="_blank" rel="noreferrer">{short(a)}</a> : short(a)} <Copy text={a} /></span>;
}
export function Copy({ text, label = 'copy' }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return <button className="link small" onClick={() => { void navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1200); }}>{ok ? 'copied' : label}</button>;
}
export function Card({ title, children, right }: { title?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return <section className="card">{(title || right) && <div className="card-h"><h2>{title}</h2>{right}</div>}{children}</section>;
}
export function Err({ e }: { e?: string | null }) { return e ? <div className="err">{e}</div> : null; }
export function Ok({ m }: { m?: ReactNode }) { return m ? <div className="ok">{m}</div> : null; }
export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () => fn().then(d => { if (alive) { setData(d); setError(null); } }).catch(e => alive && setError((e as Error).message));
    void run();
    const t = ms > 0 ? setInterval(run, ms) : null;
    return () => { alive = false; if (t) clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, error, reload: () => setN(x => x + 1) };
}

export function Countdown({ to }: { to: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((to - Date.now()) / 1000));
  return <span className="mono">{String(Math.floor(s / 3600)).padStart(2, '0')}:{String(Math.floor(s / 60) % 60).padStart(2, '0')}:{String(s % 60).padStart(2, '0')}</span>;
}

export function XIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg>;
}
