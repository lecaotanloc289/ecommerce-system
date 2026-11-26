import { Inter, Roboto, Rubik } from 'next/font/google';

/**
 * Elma design system fonts (DESIGN.md §4): Rubik (heading) + Roboto (body); Inter replaces both
 * for `lang="vi"` (full Vietnamese diacritics, see globals.css). Self-hosted by next/font: the
 * files are downloaded at build time and served from `/_next/static/media` (hashed, immutable)
 * and the `@font-face` rules ship in the app's own CSS — no render-blocking stylesheet or font
 * request to Google on any page (incl. `/unsubscribe`, whose URL carries a token).
 *
 * Every subset Google serves keeps its `@font-face` rule (`unicode-range`), so the browser still
 * downloads only the files the page's text needs. `preload: false`: which family a page uses
 * depends on its locale, and preloading all three would fetch fonts the page never draws —
 * the same no-preload behaviour as the former Google Fonts `<link>`. next/font needs each option
 * object written out literally (no shared constants).
 */
export const rubik = Rubik({
  weight: ['400', '500', '700'],
  display: 'swap',
  preload: false,
  variable: '--font-rubik',
});

export const roboto = Roboto({
  weight: ['400', '500', '700'],
  display: 'swap',
  preload: false,
  variable: '--font-roboto',
});

export const inter = Inter({
  weight: ['400', '500', '700'],
  display: 'swap',
  preload: false,
  variable: '--font-inter',
});

/** Classes that define `--font-rubik` / `--font-roboto` / `--font-inter`; set on `<html>`. */
export const fontVariables = `${rubik.variable} ${roboto.variable} ${inter.variable}`;
