import { useMemo } from 'react';
import { renderSVG } from 'uqr';

/**
 * QR code drawn in the browser (`uqr`, no network). Rendered as an `<img>` of an SVG data URL, so
 * no markup is injected into the page.
 */
export function QrCode({
  value,
  label,
  size = 192,
}: {
  value: string;
  label: string;
  size?: number;
}) {
  const src = useMemo(
    () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG(value, { border: 2 }))}`,
    [value],
  );
  return (
    <img
      src={src}
      alt={label}
      width={size}
      height={size}
      className="self-center rounded-md border border-border-subtle bg-white p-2"
    />
  );
}
