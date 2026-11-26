import { LiveWatch } from '@/components/live/live-watch';
import { pageLocale } from '@/i18n/page-locale';
import { getLiveSession } from '@/lib/api/server';

export const dynamic = 'force-dynamic';

/** Watch page: RSC snapshot of the session (404 → not found), then realtime in the browser. */
export default async function LiveSessionPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const locale = await pageLocale(params);
  const { id } = await params;
  const session = await getLiveSession(id, locale);
  // Remount on another session: the realtime state belongs to one session.
  return <LiveWatch key={session.id} initial={session} />;
}
