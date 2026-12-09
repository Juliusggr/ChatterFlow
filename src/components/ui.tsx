import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";

/* Standardised UI primitives (Infloww editorial style).
   Styling lives in index.css (.cf-card, .cf-btn-*, .cf-seg, .cf-select, .cf-metric-pill). */

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/* Card — surface, 1px border, rounded-2xl, p-5, no shadow */
export function Card({
  as: Tag = "section",
  className,
  padded = true,
  ...rest
}: HTMLAttributes<HTMLElement> & { as?: "section" | "article" | "div"; padded?: boolean }) {
  return <Tag className={cx("cf-card", padded && "p-5", className)} {...rest} />;
}

/* MetricPill — compact KPI label with a leading 5px dot */
export function MetricPill({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("cf-metric-pill", className)}>{children}</span>;
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger-ghost";

const BUTTON_CLASS: Record<ButtonVariant, string> = {
  primary: "cf-btn-primary",
  secondary: "cf-btn-secondary",
  ghost: "cf-btn-ghost",
  "danger-ghost": "cf-btn-danger",
};

export function Button({
  variant = "secondary",
  pill = false,
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; pill?: boolean }) {
  return <button type={type} className={cx(BUTTON_CLASS[variant], pill && "cf-btn-pill", className)} {...rest} />;
}

/* SegmentedTabs — date filters, Bruto/Neto, Chatters/Droppers/Creators */
export function SegmentedTabs<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
}: {
  value: T;
  options: ReadonlyArray<{ id: T; label: ReactNode }>;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cx("cf-seg", className)}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={value === option.id} onClick={() => onChange(option.id)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/* Select — outline button look, no native blue focus ring */
export function Select({ className, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cx("cf-select", className)} {...rest} />;
}
