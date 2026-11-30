import type { PublicLiveSession } from '@repo/core';
import { createWebTranslator } from '@repo/i18n';
import { Container } from '@/components/layout/container';
import { SectionHeading } from '@/components/common/section-heading';
import { LiveCard } from '@/components/live/live-card';
import { pageLocale } from '@/i18n/page-locale';
import { listLiveSessions } from '@/lib/api/server';

export const dynamic = 'force-dynamic';

/** Live now / Upcoming / Replays (`GET /v1/live-sessions?status=`, one call per section). */
export default async function LivePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await pageLocale(params);
  const t = createWebTranslator(locale);
  const [live, upcoming, replays] = await Promise.all([
    listLiveSessions('LIVE'),
    listLiveSessions('SCHEDULED'),
    listLiveSessions('ENDED'),
  ]);
  const sections: { title: string; items: PublicLiveSession[] }[] = [
    { title: t('live.sectionLive'), items: live },
    { title: t('live.sectionUpcoming'), items: upcoming },
    { title: t('live.sectionReplays'), items: replays },
  ].filter((s) => s.items.length > 0);

  return (
    <Container as="section" className="py-8 lg:py-12">
      <h1 className="mb-8 font-heading text-h3 font-bold tracking-tight text-text-primary lg:text-h2">
        {t('live.listTitle')}
      </h1>
      {sections.length === 0 ? (
        <p className="py-16 text-center text-body-l text-text-muted">{t('live.empty')}</p>
      ) : (
        sections.map((section) => (
          <div key={section.title} className="mb-10">
            <SectionHeading title={section.title} />
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4 lg:gap-6">
              {section.items.map((session) => (
                <LiveCard key={session.id} session={session} />
              ))}
            </div>
          </div>
        ))
      )}
    </Container>
  );
}
