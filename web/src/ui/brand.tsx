import type { ReactNode } from "react";
import { Focusable } from "react-aria-components";
import { RiArrowRightUpLine, RiArrowRightDownLine } from "@remixicon/react";
import { Tooltip, TooltipTrigger } from "@/components/base/tooltip/tooltip";
import { AgentAvatar } from "@/components/application/agent-avatar/agent-avatar";
import { RiShieldCheckFill } from "@remixicon/react";
import { TOKENS, avatarFor, hueOf, type AgentLite } from "../data";
import { cx } from "@/utils/cx";

/** Original brandbook mark, raster srcset (same as landing v3: no shape change). */
export function Mark({ size = 29, white = false, className }: { size?: number; white?: boolean; className?: string }) {
  const p = white ? "cm-mark-w" : "cm-mark";
  return (
    <img
      src={`/brand/${p}-36.png`}
      srcSet={`/brand/${p}-36.png 1x, /brand/${p}-72.png 2x, /brand/${p}-108.png 3x`}
      width={size}
      height={size}
      alt=""
      className={cx("shrink-0 select-none", className)}
      draggable={false}
    />
  );
}

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <span className="dark:hidden"><Mark size={29} /></span>
      <span className="hidden dark:inline"><Mark size={29} white /></span>
      {!compact && <span className="text-[18px] leading-none font-semibold tracking-[-0.01em] text-text-primary">Chainmind</span>}
    </span>
  );
}

export function XIcon({ className = "size-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className}>
      <path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

/** Token icon: local picture for well-known tokens, otherwise a lettered disc in a hue from the mint. */
export function TokenIcon({ sym, mint, size = 19, className }: { sym?: string | null; mint?: string | null; size?: number; className?: string }) {
  const s = (sym ?? "").toUpperCase();
  const t = TOKENS[s];
  const st = { width: size / 16 + "rem", height: size / 16 + "rem" };
  if (t) return <img src={t.icon} alt={s} width={size} height={size} style={st} className={cx("shrink-0 rounded-full bg-tile object-cover ring-1 ring-black/5", className)} />;
  const h = hueOf(mint || s || "?");
  return (
    <span aria-hidden style={{ ...st, background: `hsl(${h} 70% 92%)`, color: `hsl(${h} 60% 32%)`, fontSize: Math.max(8, size * 0.38) }}
      className={cx("inline-flex shrink-0 items-center justify-center rounded-full font-bold ring-1 ring-black/5 dark:brightness-90", className)}>
      {(s || "?").replace(/[^A-Z0-9]/g, "").slice(0, 2) || "?"}
    </span>
  );
}

/** Agent picture: the coin image when the creator uploaded one, else the
 *  BoardUI Pro AgentAvatar generated from the agent id (paused in lists = 1 frame). */
export function AgentPic({ agent, size = 29, animated = false, className, square = false }: { agent: AgentLite; size?: number; animated?: boolean; className?: string; square?: boolean }) {
  return (
    <span
      className={cx("inline-flex shrink-0 items-center justify-center overflow-hidden bg-accent-100 dark:bg-accent-950", square ? "rounded-[1rem]" : "rounded-full", className)}
      style={{ width: size / 16 + "rem", height: size / 16 + "rem" }}
    >
      {agent.imageUrl
        ? <img src={agent.imageUrl} alt="" className="size-full object-cover" loading="lazy" />
        : <AgentAvatar config={avatarFor(agent.id)} size={Math.round(size * 1.25)} paused={!animated} label={agent.name} />}
    </span>
  );
}

/** Small badge linking to the OtterSec verified build of the program. */
export function VerifiedBadge({ href, className }: { href: string; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" title="Program is a verified build (OtterSec)"
      className={cx("inline-flex h-6 items-center gap-1 rounded-full bg-accent-100 px-2.5 text-[12px] font-semibold text-accent-700 transition-colors hover:bg-accent-200 dark:bg-accent-950 dark:text-accent-300", className)}>
      <RiShieldCheckFill className="size-3.5" />Verified build
    </a>
  );
}

/** Empty state inside a card: icon disc, one line, optional action. */
export function EmptyState({ icon: Icon, title, children, className }: { icon?: any; title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cx("cm-in flex flex-col items-center justify-center gap-2 px-4 py-8 text-center", className)}>
      {Icon && <span className="flex size-10 items-center justify-center rounded-full bg-tile text-accent-600"><Icon className="size-[1.1rem]" /></span>}
      <div className="text-[13px] font-semibold text-text-primary">{title}</div>
      {children && <div className="max-w-[22rem] text-[12px] text-text-tertiary">{children}</div>}
    </div>
  );
}

export function ErrorLine({ e, className }: { e?: string | null; className?: string }) {
  if (!e) return null;
  return <div className={cx("rounded-xl bg-neg-bg px-2.5 py-1.5 text-[13px] text-neg", className)}>{e}</div>;
}

/** Delta pill like the ref ("↑ 4.9%" grey on cards, coloured in tables). */
export function Delta({ value, tone = "auto", suffix = "%", className }: { value: number; tone?: "auto" | "glass" | "ink" | "amber"; suffix?: string; className?: string }) {
  const up = value >= 0;
  const Icon = up ? RiArrowRightUpLine : RiArrowRightDownLine;
  const cls =
    tone === "glass" ? "bg-white/20 text-white" :
    tone === "ink" ? "bg-ink text-ink-text" :
    tone === "amber" ? "bg-[#f7b23b] text-[#3a2500]" :
    up ? "bg-pos-bg text-pos" : "bg-neg-bg text-neg";
  return (
    <span className={cx("inline-flex h-[1.1rem] items-center gap-0.5 rounded-full px-1.5 text-[11px] font-semibold tnum", cls, className)}>
      <Icon className="size-3" aria-hidden />
      {Math.abs(value).toFixed(1)}{suffix}
    </span>
  );
}

/** Hover hint for icon buttons (owner rule: every icon button has a tooltip). */
export function Hint({ label, children, placement = "bottom" }: { label: string; children: ReactNode; placement?: "top" | "bottom" | "left" | "right" }) {
  return (
    <TooltipTrigger delay={250}>
      <Focusable>{children as any}</Focusable>
      <Tooltip placement={placement}>{label}</Tooltip>
    </TooltipTrigger>
  );
}

export function Card({ className, children, delay = 0, as: As = "section" }: { className?: string; children: ReactNode; delay?: number; as?: any }) {
  return (
    <As className={cx("cm-in rounded-[1rem] bg-card shadow-card", className)} style={{ animationDelay: `${delay}ms` }}>
      {children}
    </As>
  );
}

export function CardTitle({ children, right, className }: { children: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex items-center justify-between gap-2.5", className)}>
      <h2 className="text-[16px] leading-tight font-semibold tracking-[-0.01em] text-text-primary">{children}</h2>
      {right}
    </div>
  );
}

export function SideChip({ side }: { side: "buy" | "sell" | "skip" }) {
  const cls = side === "buy" ? "bg-pos-bg text-pos" : side === "sell" ? "bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-300" : "bg-tile text-text-tertiary";
  return <span className={cx("inline-flex h-5 min-w-[2.2rem] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold capitalize", cls)}>{side}</span>;
}

export function LiveDot({ className }: { className?: string }) {
  return <span className={cx("live-dot inline-block size-2 rounded-full bg-pos", className)} aria-hidden />;
}
