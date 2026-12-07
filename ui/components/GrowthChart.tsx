import type { TrendBucket } from "../../core/history/analytics";
import { formatBytes } from "../../core/i18n";
import type { ByteUnitSystem, LocaleCode } from "../../core/storage/types";

export function GrowthChart({
  buckets,
  unitSystem,
  locale,
}: {
  buckets: readonly TrendBucket[];
  unitSystem: ByteUnitSystem;
  locale: LocaleCode;
}) {
  if (buckets.length === 0) {
    return (
      <div className="fd-surface-muted flex h-44 items-center justify-center rounded-md border text-xs fd-text-muted">
        Not enough measurement history yet to plot storage trends.
      </div>
    );
  }

  const maxBytes = Math.max(...buckets.map((b) => b.totalEstimatedBytes), 1);
  const width = 680;
  const height = 180;
  const padX = 16;
  const padY = 20;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const points = buckets.map((b, idx) => {
    const x =
      buckets.length === 1
        ? padX + plotW / 2
        : padX + (idx / (buckets.length - 1)) * plotW;
    const y = padY + plotH - (b.totalEstimatedBytes / maxBytes) * plotH;
    return { x, y, bucket: b };
  });

  const polyline = points.map((p) => `${p.x},${p.y}`).join(" ");
  const area = `${padX},${padY + plotH} ${polyline} ${points[points.length - 1]!.x},${padY + plotH}`;

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-44 w-full overflow-visible rounded-md border bg-[var(--fd-surface)]"
        role="img"
        aria-label="Storage usage trend chart"
      >
        <polygon points={area} fill="#1186CE" fillOpacity={0.14} />
        <polyline
          points={polyline}
          fill="none"
          stroke="#1186CE"
          strokeWidth={2.5}
          strokeLinejoin="round"
        />
        {points.map((p) => (
          <g key={p.bucket.timestamp}>
            <circle
              cx={p.x}
              cy={p.y}
              r={4}
              fill="#1186CE"
              stroke="#ffffff"
              strokeWidth={1.5}
            >
              <title>
                {p.bucket.label}:{" "}
                {formatBytes(p.bucket.totalEstimatedBytes, unitSystem, locale)}{" "}
                ({p.bucket.sampleCount} sites)
              </title>
            </circle>
          </g>
        ))}
      </svg>
      <div className="flex items-center justify-between text-[11px] fd-text-muted">
        <span>{buckets[0]?.label}</span>
        <span>Peak: {formatBytes(maxBytes, unitSystem, locale)}</span>
        <span>{buckets[buckets.length - 1]?.label}</span>
      </div>
    </div>
  );
}
