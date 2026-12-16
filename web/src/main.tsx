import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Route, Routes, useParams } from 'react-router-dom';
import './styles.css';
import { AuthProvider, useAuth } from './auth';
import { api, short, setCluster } from './api';
import { usePoll, XIcon, Err } from './ui';
import Home from './pages/Home';

// A tab opened before a release asks for page chunks that no longer exist: reload once to the new build.
window.addEventListener('vite:preloadError', e => {
  if (sessionStorage.getItem('cm_chunk_reload')) return;
  sessionStorage.setItem('cm_chunk_reload', '1'); e.preventDefault(); location.reload();
});
window.addEventListener('load', () => setTimeout(() => sessionStorage.removeItem('cm_chunk_reload'), 10_000));
const Create = lazy(() => import('./pages/Create'));
const Agent = lazy(() => import('./pages/Agent'));
const Portfolio = lazy(() => import('./pages/Portfolio'));
const Copy = lazy(() => import('./pages/Copy'));
const Admin = lazy(() => import('./pages/Admin'));
// a new agent id is a new page: no modal or form state carried over from the previous agent
function AgentById() { const { id } = useParams(); return <Agent key={id} />; }

function Header() {
  const { me, login, logout, error, mode, linkX } = useAuth();
  const { data: platform } = usePoll(() => api('/v1/platform'), 0);
  const xUrl: string | null = platform?.xUrl ?? null;
  if (platform?.cluster) setCluster(platform.cluster);
  return (
    <header className="hdr">
      <div className="hdr-in">
        <Link to="/" className="logo">Chainmind</Link>
        <nav>
          <NavLink to="/" end>Agents</NavLink>
          <NavLink to="/create">Create agent</NavLink>
          <NavLink to="/portfolio">Portfolio</NavLink>
          <NavLink to="/copy">Copy</NavLink>
          <a href="https://usechainmind.xyz/docs">Docs</a>
        </nav>
        <div className="hdr-r">
          <a className={`xbtn${xUrl ? '' : ' disabled'}`} href={xUrl ?? '#'} aria-disabled={!xUrl} target="_blank" rel="noreferrer" aria-label="Chainmind on X" title={xUrl ? 'Chainmind on X' : 'X account coming soon'}><XIcon /></a>
          {platform?.cluster === 'devnet' && <span className="tag">devnet</span>}
          {me ? (
            <>
              {mode === 'privy' && !me.xHandle && linkX && <button className="ghost" onClick={linkX}>Link X</button>}
              <Link to="/portfolio" className="pill">{me.tier?.tier?.name ?? ''} · {short(me.wallet)}</Link>
              <button className="ghost" onClick={logout}>Sign out</button>
            </>
          ) : <button onClick={() => void login()}>Sign in</button>}
        </div>
      </div>
      {error && <div className="hdr-err"><Err e={error} /></div>}
    </header>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Header />
        <main className="wrap">
          <Suspense fallback={<div className="muted">Loading…</div>}>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/create" element={<Create />} />
              <Route path="/agent/:id" element={<AgentById />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/copy" element={<Copy />} />
              <Route path="/admin" element={<Admin />} />
              <Route path="*" element={<div className="empty">Page not found. <Link to="/">Back to agents</Link></div>} />
            </Routes>
          </Suspense>
        </main>
        <footer className="ftr">Chainmind: AI agents with their minds onchain. Write a strategy, launch an agent, nobody can change it.</footer>
      </AuthProvider>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
