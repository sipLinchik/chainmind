import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes, Link, useParams } from "react-router-dom";
import "./app.css";
import { Toaster } from "@/components/base/toast/toast";
import { Shell } from "./ui/Shell";
import { AuthProvider } from "./lib/auth";
import { PlatformProvider, usePlatform } from "./lib/platform";
import Home from "./pages/Home";

// A tab opened before a release asks for page chunks that no longer exist: reload once to the new build.
window.addEventListener("vite:preloadError", (e) => {
  if (sessionStorage.getItem("cm_chunk_reload")) return;
  sessionStorage.setItem("cm_chunk_reload", "1"); e.preventDefault(); location.reload();
});
window.addEventListener("load", () => setTimeout(() => sessionStorage.removeItem("cm_chunk_reload"), 10_000));

const Agent = lazy(() => import("./pages/Agent"));
const Create = lazy(() => import("./pages/Create"));
const Portfolio = lazy(() => import("./pages/Portfolio"));
const Copy = lazy(() => import("./pages/Copy"));
const Admin = lazy(() => import("./pages/Admin"));
const Hive = lazy(() => import("./pages/Hive"));
// a new agent id is a new page: no modal or form state carried over from the previous agent
function AgentById() { const { id } = useParams(); return <Agent key={id} />; }
// "$CHAINMIND trader" tab: the official agent's page (hidden update; off = no tab, this path is a 404)
function Trader() {
  const p = usePlatform();
  if (!p) return <Loading />;
  const id = p.chainmindTrader?.id;
  if (!p.features?.chainmindTrader || !id) return <div className="py-24 text-center text-text-tertiary">{p.features?.chainmindTrader ? "The $CHAINMIND trader starts soon." : "Page not found."} <Link className="font-semibold text-accent-600" to="/">Back to agents</Link></div>;
  return <Agent key={id} agentId={id} />;
}

const Loading = () => <div className="flex min-h-[40vh] items-center justify-center"><span className="size-6 animate-spin rounded-full border-2 border-accent-200 border-t-accent-600" aria-label="Loading" /></div>;

function App() {
  return (
    <BrowserRouter>
      <PlatformProvider>
        <AuthProvider>
          <Shell>
            <Suspense fallback={<Loading />}>
              <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/agent/:id" element={<AgentById />} />
                <Route path="/trader" element={<Trader />} />
                <Route path="/create" element={<Create />} />
                <Route path="/portfolio" element={<Portfolio />} />
                <Route path="/copy" element={<Copy />} />
                <Route path="/admin" element={<Admin />} />
                <Route path="/hive" element={<Hive />} />
                <Route path="*" element={<div className="py-24 text-center text-text-tertiary">Page not found. <Link className="font-semibold text-accent-600" to="/">Back to agents</Link></div>} />
              </Routes>
            </Suspense>
          </Shell>
          <Toaster />
        </AuthProvider>
      </PlatformProvider>
    </BrowserRouter>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
