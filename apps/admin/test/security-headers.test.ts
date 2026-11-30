// @vitest-environment node
import { describe, expect, it } from 'vitest';
import indexHtml from '../index.html?raw';
import headersFile from '../public/_headers?raw';

/**
 * Cloudflare Pages `_headers`: an unindented line is a URL pattern, the indented `Name: value`
 * lines under it are its headers, `#` starts a comment. Returns pattern → lower-cased name → value.
 */
function parseHeadersFile(text: string): Map<string, Map<string, string>> {
  const rules = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = new Map();
      rules.set(line.trim(), current);
      continue;
    }
    const colon = line.indexOf(':');
    if (!current || colon < 0) throw new Error(`Malformed _headers line: ${line}`);
    current.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return rules;
}

describe('public/_headers (Cloudflare Pages)', () => {
  const all = parseHeadersFile(headersFile).get('/*');

  it('sends the security headers on every path of the SPA', () => {
    expect(all).toBeDefined();
    expect(all?.get('x-frame-options')).toBe('DENY');
    expect(all?.get('x-content-type-options')).toBe('nosniff');
    expect(all?.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(all?.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('forbids framing and any script that is not the bundle', () => {
    const directives = (all?.get('content-security-policy') ?? '')
      .split(';')
      .map((directive) => directive.trim());
    expect(directives).toContain("frame-ancestors 'none'");
    expect(directives).toContain("script-src 'self'");
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("base-uri 'self'");
    // No default-src: images, fonts, styles and connections stay open (Google Fonts, R2 media
    // and presigned uploads, OAuth avatars, data: QR codes of the Zalo sign-in).
    expect(directives.some((directive) => directive.startsWith('default-src'))).toBe(false);
  });

  it('index.html has no inline script (script-src self would block it in production)', () => {
    const scripts = indexHtml.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toMatch(/\ssrc="\/[^"]+"/);
  });
});
