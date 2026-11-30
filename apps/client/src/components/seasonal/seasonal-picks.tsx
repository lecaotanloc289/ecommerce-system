'use client';

import * as React from 'react';
import { ProductSummaryPageSchema } from '@repo/core';
import { ButtonLink } from '../common/button-link';
import { SectionHeading } from '../common/section-heading';
import { Container } from '../layout/container';
import { ProductCard } from '../product/product-card';
import { useLocale } from '../../i18n/use-locale';
import { browserApi } from '../../lib/api/browser';
import { parseResult } from '../../lib/api/errors';
import { seasonalCategories } from '../../lib/seasonal-config';
import { loadSeasonalPicks, type SeasonalPicks as Picks } from '../../lib/seasonal-picks';
import { useAppearance, type DisplayedEvent } from '../../store/appearance-store';

const LIMIT = 4;

/**
 * "Picks for <event>" — products from the categories the platform features for the event
 * (`GET /v1/seasonal-events`), in that order; the best-rated products when it features none or
 * they hold nothing on sale (`lib/seasonal-picks.ts`). Hidden only while loading or when the
 * catalog has no product to show.
 */
export function SeasonalPicks({ event }: { event: DisplayedEvent }) {
  const { locale, t } = useLocale();
  const { seasonalConfig } = useAppearance();
  const categories = seasonalCategories(seasonalConfig, event.id);
  // Keyed by what was loaded: new categories or locale hide the old picks until theirs arrive.
  const [loaded, setLoaded] = React.useState<{
    categories: typeof categories;
    locale: typeof locale;
    picks: Picks;
  } | null>(null);
  const picks =
    loaded && loaded.categories === categories && loaded.locale === locale ? loaded.picks : null;

  React.useEffect(() => {
    let isCancelled = false;
    void loadSeasonalPicks(
      categories,
      async (query) =>
        parseResult(
          await browserApi().GET('/v1/products', { params: { query: { locale, ...query } } }),
          ProductSummaryPageSchema,
        ).items,
      LIMIT,
    ).then((result) => {
      if (!isCancelled) setLoaded({ categories, locale, picks: result });
    });
    return () => {
      isCancelled = true;
    };
  }, [categories, locale]);

  if (!picks || picks.items.length === 0) return null;

  return (
    <Container as="section" className="pt-12 lg:pt-16">
      <SectionHeading
        title={t('seasonal.picksTitle', { event: t(`events.${event.id}.name`) })}
        action={
          <ButtonLink variant="outline" size="md" href={picks.href}>
            {t('common.viewAll')}
          </ButtonLink>
        }
        className="mb-2"
      />
      <p className="mb-6 text-body-m text-text-muted">
        {t(
          picks.source === 'featured' ? 'seasonal.picksSubtitle' : 'seasonal.picksSubtitleTopRated',
        )}
      </p>
      <div className="grid grid-cols-2 gap-4 sm:gap-6 md:grid-cols-4">
        {picks.items.map((p) => (
          <ProductCard key={p.id} product={p} />
        ))}
      </div>
    </Container>
  );
}
