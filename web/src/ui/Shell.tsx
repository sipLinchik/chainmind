import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { NavLink, Link, useLocation, useNavigate } from "react-router-dom";
import {
  RiNotification3Line, RiMoonLine, RiSunLine, RiMenuLine, RiCloseLine, RiWallet3Line,
  RiFileCopyLine, RiShieldKeyholeLine, RiLogoutBoxRLine, RiBookOpenLine, RiArrowDownSLine, RiUserStarLine, RiLoginBoxLine, RiGithubFill, RiShieldCheckLine, RiFireLine,
} from "@remixicon/react";
import { Dropdown, DropdownTrigger, DropdownPopover, DropdownItem, DropdownGroup, DropdownDivider } from "@/components/base/dropdown/dropdown";
import { NotificationCenter } from "@/components/application/notification-center/notification-center";
import { applyThemeWithTransition, useThemeMode } from "@/components/application/theme/theme-toggle";
import { Logo, XIcon, Hint, Mark, VerifiedBadge } from "./brand";
import { API_DOCS_URL, DOCS_URL, VERIFICATION_DOCS, agoShort, dayLabel, solL, short, usePoll } from "../data";
import { useAuth } from "../lib/auth";
import { api } from "../lib/api";
import { usePlatform, useLinks } from "../lib/platform";
import { cx } from "@/utils/cx";

const NAV = [
  { to: "/", label: "Agents", end: true },
  { to: "/create", label: "Create agent" },
  { to: "/portfolio", label: "Portfolio" },
  { to: "/copy", label: "Copy" },
];
/** Main nav + the "$CHAINMIND trader" tab while that update is visible (off: no tab at all). */
type NavItem = { to: string; label: string; short?: string; end?: boolean; official?: boolean };
function useNav(): NavItem[] {
  const p = usePlatform();
  const nav: NavItem[] = [...NAV];
  if (p?.features?.hiveMemory) nav.push({ to: "/hive", label: "Hive Memory", short: "Hive" });
  if (p?.features?.chainmindTrader) nav.push({ to: "/trader", label: "$CHAINMIND trader", short: p?.features?.hiveMemory ? "Trader" : undefined, official: true });
  return nav;
}

function NavPills({ onNavigate }: { onNavigate?: () => void }) {
  const NAV = useNav();
  const loc = useLocation();
  const listRef = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>("a[aria-current='page']");
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth }); else setInd(null);
  }, [loc.pathname]);
  return (
    <nav ref={listRef} className="relative flex items-center gap-0.5 rounded-full bg-nav p-1" aria-label="Main">
      {ind && (
        <span
          aria-hidden
          className="absolute top-1 bottom-1 rounded-full bg-nav-active shadow-[0_2px_8px_rgb(15_10_24/0.18)] transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{ transform: `translateX(${ind.x - 4}px)`, width: ind.w, left: 4 }}
        />
      )}
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          onClick={onNavigate}
          className={({ isActive }) =>
            cx(
              "relative z-[1] flex h-8 items-center rounded-full px-3 text-[13px] font-semibold whitespace-nowrap transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
              isActive ? "text-nav-active-text" : "text-text-secondary hover:text-text-primary",
            )
          }
        >
          {n.official && <RiFireLine aria-hidden className="mr-1 size-3.5 text-accent-600" />}
          {n.short ? <span title={n.label}>{n.short}</span> : n.label}
        </NavLink>
      ))}
      <a href={DOCS_URL} target="_blank" rel="noreferrer" className="relative z-[1] flex h-8 items-center rounded-full px-3 text-[13px] font-semibold text-text-secondary transition-colors hover:text-text-primary">
        Docs
      </a>
    </nav>
  );
}

const roundBtn = "flex size-8 items-center justify-center rounded-full bg-card text-text-primary transition-colors duration-150 hover:bg-tile-hover outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring";

function ThemeBtn() {
  const mode = useThemeMode();
  const dark = mode === "dark";
  return (
    <Hint label={dark ? "Light theme" : "Dark theme"}>
      <button
        className={roundBtn}
        aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
        onClick={(e) => void applyThemeWithTransition(dark ? "light" : "dark", { origin: { x: e.clientX, y: e.clientY } as any })}
      >
        {dark ? <RiSunLine className="size-4" /> : <RiMoonLine className="size-4" />}
      </button>
    </Hint>
  );
}

const SEEN_KEY = "cm_notif_seen";
/** Real events only: daily prize results, my copy trades and copies that hit their limit. */
function useNotifications() {
  const { me } = useAuth();
  const prize = usePoll<any>(() => api("/v1/prize"), 120_000);
  const copies = usePoll<any>(() => (me ? api("/v1/copies") : Promise.resolve(null)), 60_000, [!!me]);
  const [seen, setSeen] = useState(() => Number(localStorage.getItem(SEEN_KEY) ?? 0));
  const items = useMemo(() => {
    const out: any[] = [];
    const day = 86_400_000, today = Math.floor(Date.now() / day) * day;
    const grp = (ts: number) => (ts >= today ? "Today" : ts >= today - day ? "Yesterday" : "Earlier");
    for (const h of prize.data?.history ?? []) {
      if (h.status === "paid") out.push({ id: `p${h.id}`, ts: h.ts, category: "system", title: `${h.agent_name} won ${dayLabel(h.day)}`, description: `${solL(h.spent_lamports, 3)} bought back its coin and burned it.`, status: "success" });
      else if (h.status === "rollover") out.push({ id: `p${h.id}`, ts: h.ts, category: "system", title: `Daily prize ${dayLabel(h.day)} rolled over`, description: "No agent qualified: the pool carries over to the next day.", status: "information" });
    }
    for (const t of (copies.data?.trades ?? []).slice(0, 15)) {
      out.push({ id: `t${t.id}`, ts: t.ts, category: "activity", title: `${t.agent_name} ${t.side === "buy" ? "bought" : "sold"} ${t.symbol ? "$" + t.symbol : short(t.mint)}`,
        description: t.status === "failed" || t.error ? `Copy failed: ${t.error ?? "error"}` : `Copied: ${solL(t.lamports, 3)}.`, status: t.error ? "error" : "success" });
    }
    for (const c of copies.data?.copies ?? []) if (c.status === "limit_reached") out.push({ id: `c${c.id}`, ts: c.stoppedAt ?? c.createdAt ?? 0, category: "activity", title: "Copy limit reached", description: `${c.agent?.name ?? "Agent"} used ${solL(c.spentLamports, 2)} of ${solL(c.totalLimitLamports, 2)}.`, status: "error" });
    return out.sort((a, b) => b.ts - a.ts).slice(0, 20).map((x) => ({ ...x, group: grp(x.ts), timestamp: agoShort(x.ts), unread: x.ts > seen }));
  }, [prize.data, copies.data, seen]);
  const markRead = () => { const t = Date.now(); localStorage.setItem(SEEN_KEY, String(t)); setSeen(t); };
  return { items, markRead };
}

function Bell() {
  const [open, setOpen] = useState(false);
  const { items, markRead } = useNotifications();
  const unread = items.filter((n) => n.unread).length;
  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <Hint label="Notifications">
        <DropdownTrigger aria-label="Notifications" className={cx(roundBtn, "relative")}>
          <RiNotification3Line className="size-4" />
          {unread > 0 && <span className="absolute top-2 right-2.5 size-2 rounded-full bg-[#ff4d5e] ring-2 ring-card" />}
        </DropdownTrigger>
      </Hint>
      <DropdownPopover aria-label="Notifications" placement="bottom end" offset={10} className="w-[min(24rem,calc(100vw-1.5rem))] p-0">
        <NotificationCenter
          notifications={items as any}
          title="Notifications"
          emptyMessage="Nothing yet. Prize results and your copy trades show up here."
          className="border-0 shadow-none"
          onAction={markRead}
        />
      </DropdownPopover>
    </Dropdown>
  );
}

function WalletMenu() {
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const { me, logout, mode, linkX } = useAuth();
  // Admin link only for a server-checked admin session (/v1/platform admin); /admin itself stays open by direct URL
  const isAdmin = !!usePlatform()?.admin;
  if (!me) return null;
  const go = (to: string) => { setOpen(false); nav(to); };
  const tier = me.tier?.tier?.name ?? "Base";
  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <DropdownTrigger aria-label="Account" className="flex items-center gap-2.5 rounded-full py-1 pr-2.5 pl-1 transition-colors hover:bg-tile outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring">
        <span className="bg-brand flex size-9 items-center justify-center rounded-full ring-2 ring-white/70"><Mark size={21} white /></span>
        <span className="hidden flex-col items-start leading-tight xl:flex">
          <span className="text-[13px] font-semibold text-text-primary">{tier} tier</span>
          <span className="text-[12px] text-text-tertiary tnum">{short(me.wallet)}</span>
        </span>
        <RiArrowDownSLine className={cx("hidden size-3.5 text-text-tertiary transition-transform xl:block", open && "rotate-180")} />
      </DropdownTrigger>
      <DropdownPopover variant="compact" aria-label="Account" placement="bottom end" offset={10} className="w-56">
        <DropdownGroup label={`${me.xHandle ? "@" + me.xHandle + " · " : ""}${short(me.wallet)}`}>
          <DropdownItem onSelect={() => go("/portfolio")}><RiWallet3Line className="size-4 text-foreground-icon-secondary" />Portfolio and wallets</DropdownItem>
          <DropdownItem onSelect={() => go("/copy")}><RiFileCopyLine className="size-4 text-foreground-icon-secondary" />Copy trading</DropdownItem>
          <DropdownItem onSelect={() => go("/portfolio")}><RiUserStarLine className="size-4 text-foreground-icon-secondary" />Tier: {tier}</DropdownItem>
          {mode === "privy" && !me.xHandle && linkX && <DropdownItem onSelect={() => { setOpen(false); linkX(); }}><XIcon className="size-4 text-foreground-icon-secondary" />Link X account</DropdownItem>}
        </DropdownGroup>
        <DropdownDivider />
        {isAdmin && <DropdownItem onSelect={() => go("/admin")}><RiShieldKeyholeLine className="size-4 text-foreground-icon-secondary" />Admin</DropdownItem>}
        <DropdownItem onSelect={() => { setOpen(false); logout(); }}><RiLogoutBoxRLine className="size-4 text-foreground-icon-secondary" />Sign out</DropdownItem>
      </DropdownPopover>
    </Dropdown>
  );
}

function SignInBtn({ className }: { className?: string }) {
  const { login, loading } = useAuth();
  return (
    <button onClick={() => void login()} disabled={loading}
      className={cx("bg-brand-btn shadow-violet inline-flex h-9 items-center gap-2 rounded-full pr-4 pl-1.5 text-[13px] font-semibold text-white transition hover:brightness-[1.06] active:translate-y-px", className)}>
      <span className="flex size-7 items-center justify-center rounded-full bg-white/95 text-accent-600"><RiLoginBoxLine className="size-[0.9rem]" /></span>Sign in
    </button>
  );
}

function MobileMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { me, logout, mode, linkX } = useAuth();
  const links = useLinks();
  const isAdmin = !!usePlatform()?.admin; // see WalletMenu
  const NAV = useNav();
  return (
    <div className={cx("fixed inset-0 z-50 lg:hidden", open ? "pointer-events-auto" : "pointer-events-none")} aria-hidden={!open}>
      <div className={cx("absolute inset-0 bg-[#0f0a18]/30 backdrop-blur-[2px] transition-opacity duration-200", open ? "opacity-100" : "opacity-0")} onClick={onClose} />
      <div className={cx("absolute inset-x-3 top-3 rounded-[1.2rem] bg-card p-3 shadow-pop transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]", open ? "translate-y-0 opacity-100" : "-translate-y-3 opacity-0")}>
        <div className="mb-2.5 flex items-center justify-between">
          <Logo />
          <button className={cx(roundBtn, "bg-tile")} aria-label="Close menu" onClick={onClose}><RiCloseLine className="size-4" /></button>
        </div>
        <div className="flex flex-col">
          {[...NAV, ...(isAdmin ? [{ to: "/admin", label: "Admin" }] : [])].map((n) => (
            <NavLink key={n.to} to={n.to} end={(n as any).end} onClick={onClose}
              className={({ isActive }) => cx("flex h-9 items-center rounded-2xl px-3 text-[14px] font-semibold", isActive ? "bg-nav-active text-nav-active-text" : "text-text-primary hover:bg-tile")}>
              {(n as any).official && <RiFireLine aria-hidden className="mr-1.5 size-4 text-accent-600" />}{n.label}
            </NavLink>
          ))}
          {links.buyUrl && <a href={links.buyUrl} target="_blank" rel="noreferrer" data-buy className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-[14px] font-semibold text-accent-600 hover:bg-tile"><RiFireLine className="size-4" />Buy $CHAINMIND</a>}
          <a href={DOCS_URL} target="_blank" rel="noreferrer" className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-[14px] font-semibold text-text-primary hover:bg-tile"><RiBookOpenLine className="size-4" />Docs</a>
          <a href={links.github} target="_blank" rel="noreferrer" className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-[14px] font-semibold text-text-primary hover:bg-tile"><RiGithubFill className="size-4" />GitHub</a>
          <a href={links.verified} target="_blank" rel="noreferrer" className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-[14px] font-semibold text-text-primary hover:bg-tile"><RiShieldCheckLine className="size-4" />Program · Verified build</a>
          {me && mode === "privy" && !me.xHandle && linkX && <button onClick={() => { onClose(); linkX(); }} className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-left text-[14px] font-semibold text-text-primary hover:bg-tile"><XIcon className="size-4" />Link X account</button>}
          {me && <button onClick={() => { onClose(); logout(); }} className="flex h-9 items-center gap-1.5 rounded-2xl px-3 text-left text-[14px] font-semibold text-text-primary hover:bg-tile"><RiLogoutBoxRLine className="size-4" />Sign out</button>}
        </div>
        <div className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5">
          <a href={links.xUrl} target="_blank" rel="noreferrer" className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full bg-ink text-[13px] font-semibold text-ink-text"><XIcon />Follow on X</a>
          {me ? <span className="flex h-9 items-center gap-1.5 rounded-full bg-tile px-3 text-[13px] font-semibold tnum">{me.tier?.tier?.name ?? "Base"} · {short(me.wallet)}</span> : <SignInBtn />}
          <span className="rounded-full bg-tile p-0.5"><ThemeBtn /></span>
        </div>
      </div>
    </div>
  );
}

// Launch from X: the tweet author signs in with the same X account and lands on the draft from here.
function XDrafts() {
  const loc = useLocation();
  const [drafts, setDrafts] = useState<{ id: string; ticker: string; authorHandle: string }[]>([]);
  useEffect(() => { api<{ drafts: { id: string; ticker: string; authorHandle: string }[] }>("/v1/me/x-drafts").then(r => setDrafts(r.drafts ?? [])).catch(() => setDrafts([])); }, [loc.pathname]);
  const list = drafts.filter(d => loc.pathname !== `/agent/${d.id}`);
  if (!list.length) return null;
  return (
    <div data-x-drafts className="mb-4 flex w-full flex-wrap items-center gap-2 rounded-2xl bg-card px-4 py-2.5 text-[13px] text-text-primary shadow-card">
      <XIcon className="size-4" />
      <span className="font-semibold">Your trader from X is ready.</span>
      <span className="text-text-tertiary">Confirm the rules and launch it.</span>
      <span className="flex flex-wrap gap-2">
        {list.map(d => <Link key={d.id} to={`/agent/${d.id}`} className="inline-flex h-8 items-center rounded-full bg-ink px-3 font-semibold text-ink-text hover:opacity-90">${d.ticker}: review and launch</Link>)}
      </span>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const loc = useLocation();
  const { me, error } = useAuth();
  const p = usePlatform();
  const links = useLinks();
  useEffect(() => { if (!loc.hash) window.scrollTo({ top: 0 }); }, [loc.pathname]);
  return (
    <div className="flex min-h-dvh flex-col bg-page">
      <header className="sticky top-0 z-40 px-2.5 pt-2.5 sm:px-6 sm:pt-3">
        {/* soft fade under the sticky bar so cards slide beneath it cleanly */}
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[120%] bg-gradient-to-b from-page via-page/90 to-transparent" />
        <div className="relative mx-auto flex h-14 w-full max-w-[1360px] items-center justify-between gap-3 rounded-full bg-card px-2.5 shadow-card sm:h-[58px] sm:px-3">
          <Link to="/" className="flex items-center gap-2 rounded-full pl-1 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring" aria-label="Chainmind home">
            <Logo />
            {p?.cluster === "devnet" && <span className="rounded-full bg-[#f7b23b]/20 px-2 py-0.5 text-[11px] font-semibold text-[#b37400]">devnet</span>}
          </Link>
          <div className="absolute left-1/2 hidden -translate-x-1/2 lg:block"><NavPills /></div>
          <div className="flex items-center gap-1.5 sm:gap-2.5">
            {links.buyUrl && <a href={links.buyUrl} target="_blank" rel="noreferrer" data-buy className="hidden h-9 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[13px] font-semibold text-ink-text transition hover:opacity-90 md:inline-flex"><RiFireLine className="size-4" />Buy<span className={p?.features?.hiveMemory || p?.features?.chainmindTrader ? "-ml-0.5 hidden min-[1440px]:inline" : "-ml-0.5"}>$CHAINMIND</span></a>}
            <div className="flex items-center gap-1 rounded-full bg-nav p-1">
              <Hint label="Chainmind on X">
                <a href={links.xUrl} target="_blank" rel="noreferrer" aria-label="Chainmind on X" className={roundBtn}><XIcon className="size-4" /></a>
              </Hint>
              <Bell />
              <span className="hidden sm:block"><ThemeBtn /></span>
            </div>
            <span className="hidden sm:block">{me ? <WalletMenu /> : <SignInBtn />}</span>
            <button className={cx(roundBtn, "bg-nav lg:hidden")} aria-label="Open menu" onClick={() => setMenu(true)}><RiMenuLine className="size-4" /></button>
          </div>
        </div>
        {error && <div className="relative mx-auto mt-2 w-full max-w-[1360px] rounded-2xl bg-neg-bg px-4 py-2 text-[13px] text-neg">{error}</div>}
      </header>
      <MobileMenu open={menu} onClose={() => setMenu(false)} />
      <main className="flex-1 px-2.5 pt-4 pb-8 sm:px-6 sm:pt-5"><div className="mx-auto w-full max-w-[1360px]">{me && p?.features?.launchFromX && <XDrafts key={me.wallet} />}{children}</div></main>
      <footer className="mx-auto flex w-full max-w-[calc(1360px+3rem)] flex-col items-center justify-between gap-2.5 px-6 pb-5 text-[12px] text-text-tertiary sm:flex-row">
        <span className="flex flex-wrap items-center justify-center gap-2.5">Chainmind. Onchain launchpad for AI traders. Your rules, its trades, profit buys its coin.<VerifiedBadge href={links.verified} /></span>
        <span className="flex flex-wrap justify-center gap-3">
          <a className="hover:text-text-primary" href={DOCS_URL} target="_blank" rel="noreferrer">Docs</a>
          <a className="hover:text-text-primary" href={API_DOCS_URL} target="_blank" rel="noreferrer">API</a>
          <a className="hover:text-text-primary" href={links.github} target="_blank" rel="noreferrer">GitHub</a>
          <a className="hover:text-text-primary" href={links.programUrl} target="_blank" rel="noreferrer" title={links.programId}>Program</a>
          <a className="hover:text-text-primary" href={VERIFICATION_DOCS} target="_blank" rel="noreferrer">Verification</a>
          <a className="hover:text-text-primary" href={links.xUrl} target="_blank" rel="noreferrer">X</a>
        </span>
      </footer>
    </div>
  );
}

/** Page title row (ref: "Sales Overview" + subtitle, actions on the right). */
export function PageHead({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="cm-in mb-4 flex flex-col gap-3 sm:mb-5 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0">
        <h1 className="text-[20px] leading-[1.15] font-semibold tracking-[-0.015em] text-text-primary sm:text-[22px]">{title}</h1>
        {sub && <p className="mt-1 text-[13px] text-text-tertiary">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">{actions}</div>}
    </div>
  );
}

/** Pill buttons from the ref header row: white pill, white pill with icon disc, gradient pill. */
export function PillBtn({ children, onClick, icon: Icon, variant = "white", href, ariaLabel, className, disabled, to }: {
  children?: ReactNode; onClick?: () => void; icon?: any; variant?: "white" | "brand" | "ink"; href?: string; ariaLabel?: string; className?: string; disabled?: boolean; to?: string;
}) {
  const cls = cx(
    "group inline-flex h-9 items-center gap-2 rounded-full text-[13px] font-semibold whitespace-nowrap transition-[background,box-shadow,transform,opacity] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring active:translate-y-px disabled:pointer-events-none disabled:opacity-50",
    variant === "white" && "bg-card pr-4 text-text-primary shadow-card hover:bg-tile-hover",
    variant === "brand" && "bg-brand-btn pr-4 text-white shadow-violet hover:brightness-[1.06]",
    variant === "ink" && "bg-ink pr-4 text-ink-text hover:opacity-90",
    Icon ? "pl-1.5" : "pl-4",
    className,
  );
  const disc = Icon && (
    <span className={cx("flex size-7 items-center justify-center rounded-full transition-transform duration-200 group-hover:rotate-[-8deg]",
      variant === "brand" ? "bg-white/95 text-accent-600" : variant === "ink" ? "bg-white/15" : "bg-tile")}>
      <Icon className="size-[0.9rem]" />
    </span>
  );
  if (to) return <Link to={to} className={cls} aria-label={ariaLabel}>{disc}{children}</Link>;
  if (href) return <a href={href} target="_blank" rel="noreferrer" className={cls} aria-label={ariaLabel}>{disc}{children}</a>;
  return <button className={cls} onClick={onClick} aria-label={ariaLabel} disabled={disabled}>{disc}{children}</button>;
}

/** Signed-out state of a page that needs a wallet (design: centred card like the admin login). */
export function SignInCard({ title, text }: { title: string; text: string }) {
  return (
    <div className="flex min-h-[55vh] items-center justify-center">
      <div className="cm-in w-full max-w-[22rem] rounded-[1rem] bg-card p-6.5 text-center shadow-card">
        <span className="bg-brand mx-auto flex size-13 items-center justify-center rounded-2xl"><Mark size={27} white /></span>
        <h1 className="mt-4 text-[18px] font-semibold">{title}</h1>
        <p className="mt-1 text-[13px] text-text-tertiary">{text}</p>
        <div className="mt-5 flex justify-center"><SignInBtn /></div>
        <p className="mt-3 text-[12px] text-text-tertiary">Phantom, Solflare or Backpack.</p>
      </div>
    </div>
  );
}
