import { UnsubscribeSchema, type Unsubscribe } from '@repo/core';
import { ApiError } from './api/errors';

/**
 * Pure logic of the public `/{locale}/unsubscribe?token=&scope=` page linked from CRM emails
 * (`workers/jobs/src/crm/dispatch.ts`). The page never unsubscribes on load — mail scanners
 * prefetch GET links — only on an explicit button press.
 */
export type UnsubscribeScope = Unsubscribe['scope'];

export interface UnsubscribeLink {
  token: string;
  /** The scope the email link was for: MARKETING (marketing mail) or ALL. */
  scope: UnsubscribeScope;
}

/**
 * Token + scope from the page's query string, or null when the token is missing or malformed
 * (then nothing is sent). A missing / unknown scope counts as MARKETING, the narrower link: the
 * page still offers "everything" as a choice.
 */
export function parseUnsubscribeLink(search: URLSearchParams): UnsubscribeLink | null {
  const scope = search.get('scope') === 'ALL' ? 'ALL' : 'MARKETING';
  const parsed = UnsubscribeSchema.safeParse({ token: search.get('token') ?? '', scope });
  return parsed.success ? parsed.data : null;
}

/** What the visitor may choose: a marketing link offers marketing-only or everything. */
export function unsubscribeScopeChoices(linkScope: UnsubscribeScope): UnsubscribeScope[] {
  return linkScope === 'MARKETING' ? ['MARKETING', 'ALL'] : ['ALL'];
}

/**
 * `href` without its `token` parameter (other params and the hash kept), for
 * `history.replaceState`: once read, the token stays only in memory, so it is not left in the
 * address bar / history nor copied into links built from the current URL (sign-in `returnTo`,
 * the language switch).
 */
export function hrefWithoutToken(href: string): string {
  const url = new URL(href);
  url.searchParams.delete('token');
  const query = url.searchParams.toString();
  return `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
}

export type UnsubscribeFailure = 'invalid' | 'failed';

/**
 * An unknown token (404 `crm.error.unsubscribe-invalid`) or one the API rejects as malformed
 * (422) is a dead link; anything else (network, 429, 5xx) may succeed on a retry.
 */
export function unsubscribeFailure(error: unknown): UnsubscribeFailure {
  if (error instanceof ApiError && (error.status === 404 || error.status === 422)) {
    return 'invalid';
  }
  return 'failed';
}
