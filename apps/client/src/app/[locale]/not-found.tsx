import { NotFoundContent } from '@/components/common/not-found-content';

/**
 * 404 inside the locale layout: every `notFound()` under a valid locale (unknown slug, the
 * `[...rest]` catch-all), on a full page load and on a client navigation.
 */
export default function LocaleNotFound() {
  return <NotFoundContent />;
}
