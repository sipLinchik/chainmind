import { useState, type ReactNode } from "react";
import { RiArrowDownSLine, RiCheckLine } from "@remixicon/react";
import { Dropdown, DropdownTrigger, DropdownPopover, DropdownItem } from "@/components/base/dropdown/dropdown";
import { cx } from "@/utils/cx";

/** Ref "This Month ⌄" pill: label + chevron in its own white disc. */
export function PillSelect<T extends string>({ value, options, onChange, ariaLabel, tone = "white", icon }: {
  value: T; options: { id: NoInfer<T>; label: string }[]; onChange: (v: NoInfer<T>) => void; ariaLabel: string; tone?: "white" | "tile"; icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const cur = options.find((o) => o.id === value);
  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <DropdownTrigger
        aria-label={ariaLabel}
        className={cx(
          "inline-flex h-9 items-center gap-2.5 rounded-full pr-1.5 pl-4 text-[13px] font-semibold text-text-primary transition-colors outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
          tone === "white" ? "bg-card shadow-card hover:bg-tile-hover" : "bg-tile hover:bg-tile-hover",
        )}
      >
        {icon}
        {cur?.label}
        <span className={cx("flex size-7 items-center justify-center rounded-full", tone === "white" ? "bg-tile" : "bg-card")}>
          <RiArrowDownSLine className={cx("size-4 transition-transform duration-200", open && "rotate-180")} />
        </span>
      </DropdownTrigger>
      <DropdownPopover variant="compact" aria-label={ariaLabel} placement="bottom end" offset={8} className="w-44">
        {options.map((o) => (
          <DropdownItem key={o.id} selected={o.id === value} onSelect={() => { onChange(o.id); setOpen(false); }}>
            <span className="flex-1">{o.label}</span>
            {o.id === value && <RiCheckLine className="size-3.5 text-accent-600" />}
          </DropdownItem>
        ))}
      </DropdownPopover>
    </Dropdown>
  );
}

/** Small pill tabs (Today / All time / New) with a sliding highlight. */
export function PillTabs<T extends string>({ value, options, onChange, ariaLabel, size = "md" }: {
  value: T; options: { id: NoInfer<T>; label: string; count?: number }[]; onChange: (v: NoInfer<T>) => void; ariaLabel: string; size?: "sm" | "md";
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className="inline-flex items-center gap-0.5 rounded-full bg-tile p-1">
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            role="tab"
            aria-selected={on}
            onClick={() => onChange(o.id)}
            className={cx(
              "flex items-center gap-1.5 rounded-full font-semibold whitespace-nowrap transition-[background,color,box-shadow] duration-200 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
              size === "md" ? "h-8 px-3 text-[13px]" : "h-6.5 px-2.5 text-[12px]",
              on ? "bg-nav-active text-nav-active-text shadow-[0_2px_8px_rgb(15_10_24/0.16)]" : "text-text-secondary hover:text-text-primary",
            )}
          >
            {o.label}
            {o.count != null && <span className={cx("rounded-full px-1.5 text-[11px] tnum", on ? "bg-white/20" : "bg-card")}>{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function RoundIcon({ children, label, onClick, className }: { children: ReactNode; label: string; onClick?: () => void; className?: string }) {
  return (
    <button aria-label={label} title={label} onClick={onClick}
      className={cx("flex size-9 items-center justify-center rounded-full border border-line bg-card text-text-primary transition-colors hover:bg-tile-hover outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring", className)}>
      {children}
    </button>
  );
}
