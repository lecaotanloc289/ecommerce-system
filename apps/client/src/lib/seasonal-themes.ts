import type { SeasonalEventId } from '@repo/core';
import type { WebMessageKey } from '@repo/i18n';

/**
 * Brand palettes the user (or the season) can switch to. Each one is a `data-accent` preset in
 * `@repo/ui/styles/themes.css`; `indigo` is the Elma default and sets no attribute.
 */
export const ACCENTS = ['indigo', 'red', 'orange', 'green', 'teal', 'blue', 'purple'] as const;
export type Accent = (typeof ACCENTS)[number];

export const ACCENT_LABELS: Readonly<Record<Accent, WebMessageKey>> = {
  indigo: 'appearance.accentIndigo',
  red: 'appearance.accentRed',
  orange: 'appearance.accentOrange',
  green: 'appearance.accentGreen',
  teal: 'appearance.accentTeal',
  blue: 'appearance.accentBlue',
  purple: 'appearance.accentPurple',
};

/**
 * Swatch fill per accent = the solid step themes.css maps to `brand-solid`. Indigo uses a pinned
 * copy because `--color-indigo-*` itself is what the active accent overrides.
 */
export const ACCENT_SWATCH: Readonly<Record<Accent, string>> = {
  indigo: 'bg-[var(--color-accent-swatch-indigo)]',
  red: 'bg-danger-9',
  orange: 'bg-orange-11',
  green: 'bg-success-11',
  teal: 'bg-teal-11',
  blue: 'bg-info-9',
  purple: 'bg-purple-10',
};

export const MOTIFS = [
  'lantern',
  'blossom',
  'star',
  'heart',
  'snowflake',
  'firework',
  'moon',
  'gift',
  'flower',
  'balloon',
  'pumpkin',
  'tag',
  'book',
  'sun',
  'leaf',
  'flag',
] as const;
export type Motif = (typeof MOTIFS)[number];

/** Motifs that float upwards in the decoration layer instead of falling. */
export const RISING_MOTIFS: ReadonlySet<Motif> = new Set<Motif>(['lantern', 'balloon']);

export interface SeasonalVisual {
  readonly accent: Accent;
  /** First motif is the hero of the artwork and the one used for decorations. */
  readonly motifs: readonly [Motif, Motif, Motif];
}

export const SEASONAL_VISUALS: Readonly<Record<SeasonalEventId, SeasonalVisual>> = {
  'new-year': {
    accent: 'purple',
    motifs: ['firework', 'star', 'gift'],
  },
  'lunar-new-year': {
    accent: 'red',
    motifs: ['blossom', 'lantern', 'firework'],
  },
  'lantern-festival': {
    accent: 'orange',
    motifs: ['lantern', 'moon', 'star'],
  },
  'valentines-day': {
    accent: 'red',
    motifs: ['heart', 'gift', 'flower'],
  },
  'womens-day': {
    accent: 'purple',
    motifs: ['flower', 'heart', 'gift'],
  },
  'hung-kings': {
    accent: 'orange',
    motifs: ['sun', 'leaf', 'star'],
  },
  'reunification-day': {
    accent: 'red',
    motifs: ['flag', 'star', 'firework'],
  },
  'mothers-day': {
    accent: 'purple',
    motifs: ['flower', 'heart', 'gift'],
  },
  'childrens-day': {
    accent: 'blue',
    motifs: ['balloon', 'star', 'gift'],
  },
  'dragon-boat': {
    accent: 'green',
    motifs: ['leaf', 'sun', 'star'],
  },
  'fathers-day': {
    accent: 'teal',
    motifs: ['gift', 'star', 'heart'],
  },
  'family-day': {
    accent: 'green',
    motifs: ['heart', 'sun', 'leaf'],
  },
  'vu-lan': {
    accent: 'red',
    motifs: ['flower', 'heart', 'lantern'],
  },
  'national-day': {
    accent: 'red',
    motifs: ['flag', 'star', 'firework'],
  },
  'mid-autumn': {
    accent: 'orange',
    motifs: ['lantern', 'moon', 'star'],
  },
  'vietnamese-womens-day': {
    accent: 'purple',
    motifs: ['flower', 'heart', 'gift'],
  },
  halloween: {
    accent: 'orange',
    motifs: ['pumpkin', 'moon', 'star'],
  },
  'singles-day': {
    accent: 'orange',
    motifs: ['tag', 'firework', 'gift'],
  },
  'teachers-day': {
    accent: 'blue',
    motifs: ['book', 'flower', 'star'],
  },
  'black-friday': {
    accent: 'red',
    motifs: ['tag', 'gift', 'star'],
  },
  'double-twelve': {
    accent: 'purple',
    motifs: ['tag', 'firework', 'star'],
  },
  christmas: {
    accent: 'green',
    motifs: ['snowflake', 'gift', 'star'],
  },
};
