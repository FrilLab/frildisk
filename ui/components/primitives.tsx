import { cva, type VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import { AlertTriangle, Info, ShieldCheck, X } from "lucide-react";
import type React from "react";
import { twMerge } from "tailwind-merge";
import { getMessages } from "../../core/i18n";
import type { LocaleCode, MeasurementStatus } from "../../core/storage/types";

export function cn(...inputs: (string | undefined | null | false)[]): string {
  return twMerge(clsx(inputs));
}

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-[#1186CE] focus-visible:outline-offset-2",
  {
    variants: {
      variant: {
        primary: "bg-[#1186CE] text-white hover:bg-[#0d6fab]",
        secondary:
          "bg-[var(--fd-surface-muted)] text-[var(--fd-text)] border border-[var(--fd-border)] hover:opacity-90",
        outline:
          "bg-transparent text-[var(--fd-text)] border border-[var(--fd-border)] hover:bg-[var(--fd-surface-muted)]",
        danger: "bg-red-600 text-white hover:bg-red-700",
        ghost:
          "bg-transparent text-[var(--fd-text)] hover:bg-[var(--fd-surface-muted)]",
        accent: "bg-[#FFCD49] text-slate-950 hover:bg-[#EAB308]",
      },
      size: {
        xs: "h-7 px-2 text-xs",
        sm: "h-8 px-2.5 text-xs",
        md: "h-9 px-3.5 text-xs",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "sm",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({
  className,
  variant,
  size,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export function Card({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("fd-surface rounded-lg p-3.5", className)}>
      {children}
    </div>
  );
}

export function Badge({
  variant = "neutral",
  className,
  children,
}: {
  variant?: "neutral" | "blue" | "yellow" | "green" | "red";
  className?: string;
  children: React.ReactNode;
}) {
  const styles = {
    neutral:
      "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border-slate-200 dark:border-slate-700",
    blue: "bg-sky-50 text-[#0d6fab] dark:bg-sky-950/60 dark:text-sky-300 border-sky-200 dark:border-sky-800",
    yellow:
      "bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border-amber-300 dark:border-amber-800",
    green:
      "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800",
    red: "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300 border-red-200 dark:border-red-800",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium leading-tight",
        styles[variant],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function StatusBadge({
  status,
  locale,
}: {
  status: MeasurementStatus;
  locale: LocaleCode;
}) {
  const t = getMessages(locale);
  switch (status) {
    case "measured":
      return <Badge variant="green">{t.statusMeasured}</Badge>;
    case "estimated":
      return <Badge variant="blue">{t.statusEstimated}</Badge>;
    case "stale":
      return <Badge variant="yellow">{t.statusStale}</Badge>;
    case "not-scanned":
      return <Badge variant="neutral">{t.statusNotScanned}</Badge>;
    case "unavailable":
      return <Badge variant="red">{t.statusUnavailable}</Badge>;
  }
}

export function ProtectedBadge({ locale }: { locale: LocaleCode }) {
  const t = getMessages(locale);
  return (
    <Badge variant="yellow">
      <ShieldCheck className="h-3 w-3" />
      {t.statusProtected}
    </Badge>
  );
}

export function Input({
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "h-8 rounded-md border border-[var(--fd-border)] bg-[var(--fd-surface)] px-2.5 text-xs text-[var(--fd-text)] placeholder:text-[var(--fd-text-muted)] focus-visible:outline-2 focus-visible:outline-[#1186CE]",
        className,
      )}
      {...props}
    />
  );
}

export function Select({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        "h-8 rounded-md border border-[var(--fd-border)] bg-[var(--fd-surface)] px-2 text-xs text-[var(--fd-text)] focus-visible:outline-2 focus-visible:outline-[#1186CE]",
        className,
      )}
      {...props}
    />
  );
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  id,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-50",
        checked
          ? "border-[#1186CE] bg-[#1186CE]"
          : "border-[var(--fd-border)] bg-[var(--fd-surface-muted)]",
      )}
    >
      <span
        className={cn(
          "inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

export function ErrorAlert({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex items-start justify-between gap-2 rounded-md border border-red-300 bg-red-50 p-2.5 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{message}</span>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss error"
          className="cursor-pointer rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

export function InfoBanner({
  tone = "info",
  children,
}: {
  tone?: "info" | "warning";
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs",
        tone === "warning"
          ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
          : "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200",
      )}
    >
      {tone === "warning" ? (
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      ) : (
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      )}
      <div>{children}</div>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  maxWidth = "max-w-xl",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  maxWidth?: string;
}) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className={cn(
          "fd-surface flex max-h-[90vh] w-full flex-col overflow-hidden rounded-lg shadow-xl",
          maxWidth,
        )}
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="cursor-pointer rounded p-1 hover:bg-[var(--fd-surface-muted)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  );
}

const FRILDISK_LOGO_URL =
  typeof chrome !== "undefined" && chrome.runtime?.getURL
    ? chrome.runtime.getURL("frildisk.svg")
    : "/frildisk.svg";

export function FrilDiskWordmark({ className }: { className?: string }) {
  return (
    <span className="inline-flex items-center">
      <img
        src={FRILDISK_LOGO_URL}
        alt=""
        aria-hidden="true"
        width={346}
        height={100}
        className={cn("h-5 w-auto shrink-0 select-none", className)}
      />
      <span className="sr-only">FrilDisk</span>
    </span>
  );
}
