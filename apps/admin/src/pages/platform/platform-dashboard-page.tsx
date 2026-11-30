import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { PlatformQueueCountsSchema } from '@repo/core';
import { formatDate } from '@repo/i18n';
import { hasAnyRole, PLATFORM_ADMIN_ROLES } from '@/auth/roles';
import { api, useCurrentUser } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { MoneyText } from '@/components/money-text';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { PlatformAnalyticsSection } from './platform-analytics';

function CountCard({
  label,
  count,
  to,
  isError,
}: {
  label: string;
  count: number | null;
  to: string;
  isError: boolean;
}) {
  const { t } = useLocale();
  return (
    <Link
      to={to}
      className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-bg-elevated p-5 hover:border-border-strong"
    >
      <span className="text-body-s text-text-muted">{label}</span>
      <span className="font-heading text-h4 font-bold text-text-primary">
        {isError || count === null ? t('admin.platform.common.none') : count}
      </span>
    </Link>
  );
}

/**
 * Platform dashboard: exact work-queue counts (`GET /v1/platform/analytics/queues`), the reports
 * (period, KPIs, daily chart, rankings, CSV) and the latest orders.
 */
export function PlatformDashboardPage() {
  const { t, locale } = useLocale();
  const user = useCurrentUser();
  const isAdmin = hasAnyRole(user.roles, PLATFORM_ADMIN_ROLES);

  const queues = useQuery({
    queryKey: ['platform', 'analytics', 'queues'],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/analytics/queues')).then((data) =>
        PlatformQueueCountsSchema.parse(data),
      ),
  });
  const orders = useQuery({
    queryKey: ['platform', 'orders', 'recent'],
    queryFn: () => unwrap(api.GET('/v1/platform/orders', { params: { query: { limit: 5 } } })),
  });

  return (
    <>
      <PageHeader
        title={t('admin.portal.platform')}
        description={t('admin.dashboard.welcome', { name: user.name })}
      />
      <div
        className={`mb-6 grid gap-4 sm:grid-cols-2 ${isAdmin ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}
      >
        <CountCard
          label={t('admin.platform.dashboard.pendingApplications')}
          count={queues.data?.pendingApplications ?? null}
          to="/platform/applications"
          isError={queues.isError}
        />
        <CountCard
          label={t('admin.platform.dashboard.pendingRefunds')}
          count={queues.data?.pendingRefunds ?? null}
          to="/platform/refunds"
          isError={queues.isError}
        />
        <CountCard
          label={t('admin.platform.dashboard.failedRefunds')}
          count={queues.data?.failedRefunds ?? null}
          to="/platform/refunds"
          isError={queues.isError}
        />
        {isAdmin ? (
          // The payouts queue is PLATFORM_ADMIN only (T11.1), so staff get no card linking to it.
          <CountCard
            label={t('admin.platform.dashboard.openWithdrawals')}
            count={queues.data?.openWithdrawals ?? null}
            to="/platform/payouts"
            isError={queues.isError}
          />
        ) : null}
      </div>
      {queues.isError ? <ErrorAlert error={queues.error} className="mb-3" /> : null}

      <PlatformAnalyticsSection />

      <section
        aria-labelledby="recent-orders"
        className="rounded-lg border border-border-subtle bg-bg-elevated p-5"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 id="recent-orders" className="text-body-l font-semibold">
            {t('admin.platform.dashboard.recentOrders')}
          </h2>
          <Link className="text-body-s text-brand-text underline" to="/platform/orders">
            {t('admin.platform.dashboard.viewAll')}
          </Link>
        </div>
        {orders.isError ? <ErrorAlert error={orders.error} /> : null}
        {orders.data && orders.data.items.length === 0 ? (
          <p className="text-body-s text-text-muted">{t('admin.platform.common.empty')}</p>
        ) : null}
        <ul className="divide-y divide-border-subtle">
          {orders.data?.items.map((order) => (
            <li key={order.id} className="flex flex-wrap items-center gap-3 py-2">
              <Link
                className="font-mono text-body-s text-brand-text underline"
                to={`/platform/orders?id=${encodeURIComponent(order.id)}`}
              >
                {order.id}
              </Link>
              <span className="flex-1">{order.customerName}</span>
              <MoneyText money={order.grandTotal} />
              <StatusBadge status={order.status} />
              <span className="text-body-s text-text-muted">
                {formatDate(order.createdAt, locale)}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
