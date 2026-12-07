import { LayoutGrid, List } from "lucide-react";
import { useState } from "react";
import { formatBytes } from "../../core/i18n";
import type { ByteUnitSystem, LocaleCode } from "../../core/storage/types";
import { Button } from "./primitives";

export interface TreemapItem {
  id: string;
  label: string;
  sublabel?: string;
  bytes: number;
  colorIndex: number;
}

interface LayoutRect {
  item: TreemapItem;
  x: number;
  y: number;
  w: number;
  h: number;
}

const PALETTE = [
  "#1186CE",
  "#0EA5E9",
  "#2563EB",
  "#0284C7",
  "#EAB308",
  "#14B8A6",
  "#6366F1",
  "#0891B2",
];

/** Slice-and-dice / binary squarified layout for proportional areas. */
function computeTreemapRects(
  items: readonly TreemapItem[],
  x: number,
  y: number,
  w: number,
  h: number,
): LayoutRect[] {
  const valid = items
    .filter((i) => i.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  if (valid.length === 0 || w <= 0 || h <= 0) return [];

  const total = valid.reduce((acc, i) => acc + i.bytes, 0);
  if (total <= 0) return [];

  const recurse = (
    slice: TreemapItem[],
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    sliceSum: number,
  ): LayoutRect[] => {
    if (slice.length === 0) return [];
    if (slice.length === 1) {
      return [{ item: slice[0]!, x: rx, y: ry, w: rw, h: rh }];
    }

    // Partition near half the weight for good aspect ratios
    const half = sliceSum / 2;
    let running = 0;
    let split = 1;
    for (let i = 0; i < slice.length - 1; i += 1) {
      running += slice[i]!.bytes;
      split = i + 1;
      if (running >= half) break;
    }

    const left = slice.slice(0, split);
    const right = slice.slice(split);
    const leftSum = left.reduce((a, b) => a + b.bytes, 0);
    const rightSum = sliceSum - leftSum;
    const ratio = leftSum / sliceSum;

    if (rw >= rh) {
      const lw = rw * ratio;
      return [
        ...recurse(left, rx, ry, lw, rh, leftSum),
        ...recurse(right, rx + lw, ry, rw - lw, rh, rightSum),
      ];
    }
    const lh = rh * ratio;
    return [
      ...recurse(left, rx, ry, rw, lh, leftSum),
      ...recurse(right, rx, ry + lh, rw, rh - lh, rightSum),
    ];
  };

  return recurse(valid, x, y, w, h, total);
}

export function StorageTreemap({
  items,
  selectedId,
  onSelect,
  unitSystem,
  locale,
}: {
  items: readonly TreemapItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  unitSystem: ByteUnitSystem;
  locale: LocaleCode;
}) {
  const [viewMode, setViewMode] = useState<"treemap" | "list">("treemap");
  const [hovered, setHovered] = useState<TreemapItem | null>(null);

  const positive = items.filter((i) => i.bytes > 0);
  const totalBytes = positive.reduce((a, b) => a + b.bytes, 0);
  const rects = computeTreemapRects(positive, 0, 0, 1000, 240);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs fd-text-muted">
          {hovered ? (
            <span>
              <strong className="text-[var(--fd-text)]">{hovered.label}</strong>{" "}
              — {formatBytes(hovered.bytes, unitSystem, locale)} (
              {totalBytes > 0
                ? `${((hovered.bytes / totalBytes) * 100).toFixed(1)}%`
                : "0%"}
              )
            </span>
          ) : (
            <span>
              Proportional to measured/estimated bytes ({positive.length} items)
            </span>
          )}
        </div>
        <fieldset
          className="flex items-center gap-1 border-0 p-0 m-0"
          aria-label="Visualization mode"
        >
          <Button
            size="xs"
            variant={viewMode === "treemap" ? "primary" : "outline"}
            onClick={() => setViewMode("treemap")}
            aria-pressed={viewMode === "treemap"}
          >
            <LayoutGrid className="h-3.5 w-3.5" />
            Treemap
          </Button>
          <Button
            size="xs"
            variant={viewMode === "list" ? "primary" : "outline"}
            onClick={() => setViewMode("list")}
            aria-pressed={viewMode === "list"}
          >
            <List className="h-3.5 w-3.5" />
            List
          </Button>
        </fieldset>
      </div>

      {positive.length === 0 ? (
        <div className="fd-surface-muted flex h-40 items-center justify-center rounded-md border text-xs fd-text-muted">
          No positive measured byte totals to visualize yet.
        </div>
      ) : viewMode === "treemap" ? (
        <div className="overflow-hidden rounded-md border">
          <svg
            viewBox="0 0 1000 240"
            className="block h-auto w-full select-none"
            role="img"
            aria-label="Origin storage usage treemap"
          >
            {rects.map((r) => {
              const fill = PALETTE[r.item.colorIndex % PALETTE.length]!;
              const isSelected = selectedId === r.item.id;
              const pct =
                totalBytes > 0 ? (r.item.bytes / totalBytes) * 100 : 0;
              const showTitle = r.w > 70 && r.h > 28;
              const showSize = r.w > 70 && r.h > 44;

              return (
                <a
                  key={r.item.id}
                  href={`#inspect-${encodeURIComponent(r.item.id)}`}
                  aria-label={`${r.item.label}: ${formatBytes(r.item.bytes, unitSystem, locale)} (${pct.toFixed(1)}%)`}
                  className="cursor-pointer outline-none"
                  onClick={(e) => {
                    e.preventDefault();
                    onSelect(r.item.id);
                  }}
                  onMouseEnter={() => setHovered(r.item)}
                  onMouseLeave={() => setHovered(null)}
                  onFocus={() => setHovered(r.item)}
                >
                  <rect
                    x={r.x + 1}
                    y={r.y + 1}
                    width={Math.max(0, r.w - 2)}
                    height={Math.max(0, r.h - 2)}
                    rx={3}
                    fill={fill}
                    fillOpacity={isSelected ? 1 : 0.86}
                    stroke={isSelected ? "#FFCD49" : "var(--fd-surface)"}
                    strokeWidth={isSelected ? 3 : 1.5}
                  />
                  {showTitle && (
                    <text
                      x={r.x + 8}
                      y={r.y + 20}
                      fill="#ffffff"
                      fontSize={12}
                      fontWeight={600}
                    >
                      {r.item.label.length > Math.floor(r.w / 8)
                        ? `${r.item.label.slice(0, Math.max(4, Math.floor(r.w / 8) - 1))}…`
                        : r.item.label}
                    </text>
                  )}
                  {showSize && (
                    <text
                      x={r.x + 8}
                      y={r.y + 37}
                      fill="rgba(255,255,255,0.9)"
                      fontSize={11}
                    >
                      {formatBytes(r.item.bytes, unitSystem, locale)} (
                      {pct.toFixed(0)}%)
                    </text>
                  )}
                </a>
              );
            })}
          </svg>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-xs">
            <thead className="fd-surface-muted border-b text-[11px] fd-text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Origin / Site</th>
                <th className="px-3 py-2 font-medium">Estimated Usage</th>
                <th className="px-3 py-2 font-medium">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {positive
                .sort((a, b) => b.bytes - a.bytes)
                .map((item) => {
                  const pct =
                    totalBytes > 0 ? (item.bytes / totalBytes) * 100 : 0;
                  return (
                    <tr
                      key={item.id}
                      className="cursor-pointer hover:bg-[var(--fd-surface-muted)]"
                      onClick={() => onSelect(item.id)}
                    >
                      <td className="px-3 py-2 font-medium">{item.label}</td>
                      <td className="px-3 py-2 font-mono">
                        {formatBytes(item.bytes, unitSystem, locale)}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-24 overflow-hidden rounded bg-[var(--fd-surface-muted)]">
                            <div
                              className="h-full bg-[#1186CE]"
                              style={{ width: `${Math.min(100, pct)}%` }}
                            />
                          </div>
                          <span>{pct.toFixed(1)}%</span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
