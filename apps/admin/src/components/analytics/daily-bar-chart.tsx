import { useId, useState } from 'react';
import { useLocale } from '@/i18n/use-locale';
import { formatDay } from '@/lib/analytics';

export interface ChartPoint {
  /** `YYYY-MM-DD` (Vietnam calendar day). */
  date: string;
  /** Raw number to plot (minor units for money, a count otherwise) — only scaled, never summed. */
  value: number;
}

const BAR = 10;
const GAP = 2;
const HEIGHT = 160;

/** Bar path with 4px-rounded data end (top for positive, bottom for negative), flat at the baseline. */
function barPath(x: number, base: number, end: number, width: number): string {
  const up = end <= base;
  const length = Math.abs(base - end);
  const r = Math.min(4, width / 2, length);
  if (length === 0) return '';
  if (up) {
    return `M${x},${base}V${end + r}Q${x},${end} ${x + r},${end}H${x + width - r}Q${x + width},${end} ${x + width},${end + r}V${base}Z`;
  }
  return `M${x},${base}V${end - r}Q${x},${end} ${x + r},${end}H${x + width - r}Q${x + width},${end} ${x + width},${end - r}V${base}Z`;
}

/**
 * One series per chart (no legend: the heading names it), one bar per day, a zero baseline that
 * also handles negative values (e.g. platform revenue). Hover / focus shows the day + formatted
 * value; every value is also in the data table below (screen readers, low-contrast surfaces).
 * Colours come from the design tokens (brand bar, faint grid, muted labels) in light and dark.
 */
export function DailyBarChart({
  title,
  points,
  format,
}: {
  title: string;
  points: readonly ChartPoint[];
  format: (value: number) => string;
}) {
  const { t, locale } = useLocale();
  const tableId = useId();
  const [active, setActive] = useState<number | null>(null);
  const width = Math.max(points.length, 1) * (BAR + GAP);
  const max = Math.max(0, ...points.map((p) => p.value));
  const min = Math.min(0, ...points.map((p) => p.value));
  const span = max - min || 1;
  const y = (value: number) => ((max - value) / span) * HEIGHT;
  const base = y(0);
  const first = points[0];
  const last = points[points.length - 1];
  const middle = points[Math.floor((points.length - 1) / 2)];
  const hovered = active === null ? undefined : points[active];

  return (
    <figure className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between text-caption text-text-muted">
        <span>{format(max)}</span>
        {hovered ? (
          <span role="status" className="font-medium text-text-primary">
            {formatDay(hovered.date, locale)}: {format(hovered.value)}
          </span>
        ) : null}
      </div>
      <svg
        role="img"
        aria-label={title}
        aria-describedby={tableId}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="h-40 w-full overflow-visible"
        onMouseLeave={() => setActive(null)}
      >
        <line
          x1={0}
          x2={width}
          y1={0}
          y2={0}
          className="stroke-border-faint"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1={0}
          x2={width}
          y1={HEIGHT / 2}
          y2={HEIGHT / 2}
          className="stroke-border-faint"
          vectorEffect="non-scaling-stroke"
        />
        {points.map((point, i) => {
          const x = i * (BAR + GAP) + GAP / 2;
          return (
            <g key={point.date} onMouseEnter={() => setActive(i)}>
              <title>{`${formatDay(point.date, locale)}: ${format(point.value)}`}</title>
              {/* Hit target: the whole column, wider than the bar. */}
              <rect
                x={i * (BAR + GAP)}
                y={0}
                width={BAR + GAP}
                height={HEIGHT}
                fill="transparent"
              />
              {point.value === 0 ? null : (
                <path
                  d={barPath(x, base, y(point.value), BAR)}
                  className={
                    active === i
                      ? 'fill-brand-solid-hover dark:fill-indigo-6'
                      : 'fill-brand-solid dark:fill-indigo-7'
                  }
                />
              )}
            </g>
          );
        })}
        <line
          x1={0}
          x2={width}
          y1={base}
          y2={base}
          className="stroke-border-default"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {first && last && middle ? (
        <div className="flex justify-between text-caption text-text-muted">
          <span>{formatDay(first.date, locale)}</span>
          {points.length > 2 ? <span>{formatDay(middle.date, locale)}</span> : null}
          {points.length > 1 ? <span>{formatDay(last.date, locale)}</span> : null}
        </div>
      ) : null}
      {min < 0 ? <span className="text-caption text-text-muted">{format(min)}</span> : null}
      <details className="text-body-s">
        <summary className="cursor-pointer text-brand-text">
          {t('admin.analytics.showTable')}
        </summary>
        <table id={tableId} className="mt-2 w-full max-w-md text-left">
          <thead>
            <tr className="border-b border-border-subtle text-text-muted">
              <th scope="col" className="py-1 font-normal">
                {t('admin.analytics.date')}
              </th>
              <th scope="col" className="py-1 text-right font-normal">
                {title}
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.date} className="border-b border-border-faint">
                <td className="py-1">{formatDay(point.date, locale)}</td>
                <td className="py-1 text-right tabular-nums">{format(point.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
