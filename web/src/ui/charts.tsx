import { useEffect, useRef, useState, type ComponentType } from "react";
import { useCountUp } from "@/hooks/use-count-up";
import { cx } from "@/utils/cx";
import { Delta } from "./brand";

/** Starts animations only once the element is on screen (no work off-screen). */
export function useInView<T extends Element>(margin = "0px") {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && setSeen(true), { rootMargin: margin });
    io.observe(el);
    return () => io.disconnect();
  }, [seen, margin]);
  return [ref, seen] as const;
}

export function CountUp({ value, decimals = 0, prefix = "", suffix = "" }: { value: number; decimals?: number; prefix?: string; suffix?: string }) {
  const scale = 10 ** decimals;
  const v = useCountUp(Math.round(value * scale));
  return <span className="tnum">{prefix}{(v / scale).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}{suffix}</span>;
}

/* --------------------------------------------------------------- KPI card */
export function KpiCard({ label, value, decimals = 0, prefix = "", suffix = "", delta, foot, footValue, icon: Icon, featured = false, iconTone = "ink", delay = 0, onClick }: {
  label: string; value: number; decimals?: number; prefix?: string; suffix?: string; delta?: number; foot: string; footValue: string;
  icon: ComponentType<{ className?: string }>; featured?: boolean; iconTone?: "ink" | "violet" | "white"; delay?: number; onClick?: () => void;
}) {
  const tone = featured ? "white" : iconTone;
  return (
    <button
      onClick={onClick}
      className={cx(
        "cm-in card-lift group relative flex min-h-[6.8rem] flex-col justify-between overflow-hidden rounded-[1rem] p-4 text-left sm:min-h-[8rem] sm:p-5 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
        featured ? "bg-brand text-white shadow-violet" : "bg-card text-text-primary shadow-card",
      )}
      style={{ animationDelay: `${delay}ms` }}
    >
      {featured && <span aria-hidden className="pointer-events-none absolute -top-16 -right-10 size-48 rounded-full bg-white/15 blur-2xl" />}
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <div className={cx("text-[14px] font-medium", featured ? "text-white/85" : "text-text-tertiary")}>{label}</div>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="text-[24px] leading-none font-semibold tracking-[-0.02em] whitespace-nowrap sm:text-[26px]">
              <CountUp value={value} decimals={decimals} prefix={prefix} />
              {suffix && <span className={cx("ml-1.5 text-[16px] font-semibold tracking-normal", featured ? "text-white/80" : "text-text-tertiary")}>{suffix.trim()}</span>}
            </span>
            {delta != null && <Delta value={delta} tone={featured ? "glass" : "auto"} />}
          </div>
        </div>
        <span className={cx(
          "flex size-[2.6rem] shrink-0 items-center justify-center rounded-full transition-transform duration-300 group-hover:scale-[1.06]",
          tone === "white" && "bg-white text-accent-600",
          tone === "ink" && "bg-ink text-ink-text",
          tone === "violet" && "bg-brand-btn text-white",
        )}>
          <Icon className="size-[1.1rem]" />
        </span>
      </div>
      <div className={cx("mt-3 text-[13px]", featured ? "text-white/80" : "text-text-tertiary")}>
        {foot}: <span className={cx("font-semibold tnum", featured ? "text-white" : "text-text-primary")}>{footValue}</span>
      </div>
    </button>
  );
}

/* -------------------------------------------------- Performance bar chart */
export type BarRow = { d: string; pnl: number; trades: number };

const fmtSmall = (n: number) => (n === 0 ? "0" : n < 0.01 ? n.toPrecision(2) : n < 1 ? n.toFixed(3) : n.toFixed(1));
const niceMax = (m: number) => {
  const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 40, 50, 100];
  for (const s of steps) if (m <= s) return s;
  return Math.ceil(m / 50) * 50;
};

export function PnlBars({ rows, activeDefault, unit = "SOL" }: { rows: readonly BarRow[]; activeDefault?: number; unit?: string }) {
  const [wrap, seen] = useInView<HTMLDivElement>();
  const [active, setActive] = useState<number>(activeDefault ?? rows.length - 1);
  useEffect(() => setActive(activeDefault ?? rows.length - 1), [rows, activeDefault]);
  const max = niceMax(Math.max(0.0001, ...rows.map((r) => Math.abs(r.pnl))) * 1.15);
  const maxTrades = Math.max(1, ...rows.map((r) => r.trades));
  const ticks = [1, 0.75, 0.5, 0.25, 0].map((f) => +(max * f).toPrecision(2));
  const a = rows[active];
  return (
    <div ref={wrap} className="relative flex h-full min-h-[14.4rem] gap-2.5">
      {/* y axis */}
      <div className="flex w-8 shrink-0 flex-col justify-between pb-6.5 text-right text-[12px] text-text-tertiary tnum">
        {ticks.map((t) => <span key={t} className="-translate-y-1/2 leading-none first:translate-y-0">{t}</span>)}
      </div>
      <div className="relative min-w-0 flex-1">
        {/* dashed grid */}
        <div aria-hidden className="absolute inset-x-0 top-0 bottom-8 flex flex-col justify-between">
          {ticks.map((t) => <span key={t} className="block border-t border-dashed border-line" />)}
        </div>
        <div className="absolute inset-x-0 top-0 bottom-8 flex items-end justify-between gap-[3%]" onMouseLeave={() => setActive(activeDefault ?? rows.length - 1)}>
          {rows.map((r, i) => {
            // ref: the light track is the second series (trades), the inner bar is PnL
            const track = 55 + (r.trades / maxTrades) * 41;
            const h = Math.max(6, Math.min(100, ((Math.abs(r.pnl) / max) * 96 / track) * 100));
            const on = i === active;
            return (
              <button
                key={r.d}
                aria-label={`${r.d}: ${r.pnl} ${unit} PnL, ${r.trades} trades`}
                onMouseEnter={() => setActive(i)}
                onFocus={() => setActive(i)}
                onClick={() => setActive(i)}
                style={{ height: `${track}%` }}
                className="group relative flex min-w-0 flex-1 items-end rounded-[0.7rem] bg-bar-track p-1 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring"
              >
                <span
                  className={cx(
                    "relative block w-full origin-bottom rounded-[0.56rem] transition-[background-color,filter] duration-200",
                    on ? "bar-on shadow-violet" : "bg-bar group-hover:bg-bar-hover",
                  )}
                  style={{ height: `${h}%`, transform: seen ? "scaleY(1)" : "scaleY(0)", transition: `transform 0.9s cubic-bezier(0.22,1,0.36,1) ${i * 60}ms, background-color .2s` }}
                >
                  {on && <span className="absolute -top-[0.35rem] left-1/2 size-3 -translate-x-1/2 rounded-full border-[3px] border-card bg-accent-400 shadow" />}
                </span>
              </button>
            );
          })}
        </div>
        {/* x labels */}
        <div className="absolute inset-x-0 bottom-0 flex justify-between gap-[3%]">
          {rows.map((r, i) => <span key={r.d} className={cx("flex-1 text-center text-[13px] transition-colors", i === active ? "font-semibold text-text-primary" : "text-text-tertiary")}>{r.d}</span>)}
        </div>
        {/* tooltip card */}
        {a && (
          <div
            className="pointer-events-none absolute top-3 z-10 w-[10.8rem] rounded-2xl bg-card p-3 shadow-pop transition-[left] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
            style={{ left: active >= 2 ? `calc(${((active + 0.5) / rows.length) * 100}% - 10.8rem - 1.2rem)` : `calc(${((active + 0.5) / rows.length) * 100}% + 1.2rem)` }}
          >
            <div className="text-[13px] font-semibold text-text-primary">{a.d}</div>
            <div className="mt-2 flex items-center justify-between text-[13px]"><span className="flex items-center gap-1.5 text-text-tertiary"><i className="size-2 rounded-full bg-bar-hover" />Trades</span><b className="tnum">{a.trades.toLocaleString("en-US")}</b></div>
            <div className="mt-1.5 flex items-center justify-between text-[13px]"><span className="flex items-center gap-1.5 text-text-tertiary"><i className="size-2 rounded-full bg-accent-500" />Agents PnL</span><b className={cx("tnum", a.pnl < 0 && "text-neg")}>{a.pnl >= 0 ? "+" : "−"}{fmtSmall(Math.abs(a.pnl))} {unit}</b></div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------- Segmented half gauge */
export function SegGauge({ value, caption, segments = 16 }: { value: number; caption: string; segments?: number }) {
  const [ref, seen] = useInView<HTMLDivElement>();
  const on = Math.round((value / 100) * segments);
  const cx0 = 150, cy0 = 152, r = 110;
  const items = Array.from({ length: segments }, (_, i) => {
    const ang = Math.PI - (i + 0.5) * (Math.PI / segments);
    const x = cx0 + r * Math.cos(ang), y = cy0 - r * Math.sin(ang);
    const deg = (-ang * 180) / Math.PI + 90;
    // ref: deep -> light along the lit part, then grey
    const t = i / Math.max(1, on - 1);
    const fill = i < on ? mix("#7a17e3", "#d6c2ff", Math.min(1, t * 0.95)) : "var(--color-gauge-off)";
    return { x, y, deg, fill, i };
  });
  return (
    <div ref={ref} className="relative mx-auto w-full max-w-[18.4rem]">
      <svg viewBox="0 0 300 168" className="w-full overflow-visible" role="img" aria-label={`${value}% ${caption}`}>
        {items.map((s) => (
          <rect
            key={s.i}
            x={s.x - 9}
            y={s.y - 28}
            width={18}
            height={56}
            rx={6.5}
            fill={s.fill}
            transform={`rotate(${s.deg} ${s.x} ${s.y})`}
            style={{ opacity: seen ? 1 : 0, transition: `opacity .35s ease ${s.i * 35}ms, fill .3s` }}
          />
        ))}
      </svg>
      <div className="absolute inset-x-0 bottom-1 flex flex-col items-center">
        <span className="text-[24px] leading-none font-semibold tracking-[-0.02em] text-text-primary"><CountUp value={value} decimals={1} suffix="%" /></span>
        <span className="mt-1.5 text-[12px] text-text-tertiary">{caption}</span>
      </div>
    </div>
  );
}

function mix(a: string, b: string, t: number) {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [r1, g1, b1] = p(a), [r2, g2, b2] = p(b);
  const c = (x: number, y: number) => Math.round(x + (y - x) * t).toString(16).padStart(2, "0");
  return `#${c(r1, r2)}${c(g1, g2)}${c(b1, b2)}`;
}

/* ------------------------------------------------------------- Sparkline */
export function Spark({ data, up = true, className }: { data: number[]; up?: boolean; className?: string }) {
  const w = 96, h = 32;
  if (data.length < 2) return <svg viewBox={`0 0 ${w} ${h}`} className={cx("h-6.5 w-19", className)} aria-label="No closed trades yet"><path d={`M2 ${h / 2} L${w - 2} ${h / 2}`} stroke="var(--color-bar-hover)" strokeWidth={1.5} strokeDasharray="3 4" strokeLinecap="round" /></svg>;
  const min = Math.min(...data), max = Math.max(...data);
  const pts = data.map((v, i) => [(i / (data.length - 1)) * w, h - 3 - ((v - min) / (max - min || 1)) * (h - 6)]);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  const col = up ? "var(--color-accent-500)" : "var(--color-neg)";
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cx("h-6.5 w-19", className)} aria-hidden>
      <path d={`${d} L${w} ${h} L0 ${h} Z`} fill={col} opacity={0.1} />
      <path d={d} fill="none" stroke={col} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function StatTile({ label, value, delta, tone = "amber" }: { label: string; value: string; delta?: number; tone?: "amber" | "ink" }) {
  return (
    <div className="rounded-2xl bg-tile p-3">
      <div className="text-[13px] text-text-tertiary">{label}</div>
      <div className="mt-2.5 flex items-center gap-1.5">
        <span className="text-[16px] leading-none font-semibold tracking-[-0.01em] whitespace-nowrap tnum">{value}</span>
        {delta != null && <Delta value={delta} tone={tone} className="h-4 px-1.5 text-[11px]" />}
      </div>
    </div>
  );
}
