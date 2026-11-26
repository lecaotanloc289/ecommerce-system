import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CrmSegmentCountsSchema } from '@repo/core';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { CRM_KEY, CrmNav, SegmentBadge } from './crm-common';

/** `/vendor/crm/segments` — customers and marketing opt-ins per segment; links to the filtered list. */
export function CrmSegmentsPage() {
  const { t } = useLocale();
  const query = useQuery({
    queryKey: [...CRM_KEY, 'segments'],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/crm/segments')).then((data) => CrmSegmentCountsSchema.parse(data)),
  });

  return (
    <>
      <PageHeader title={t('admin.crm.nav')} description={t('admin.crm.segments.description')} />
      <CrmNav />
      {query.error ? <ErrorAlert error={query.error} /> : null}
      {query.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      ) : null}
      {query.data ? (
        <div className="flex flex-col gap-3">
          <p className="text-body-s text-text-muted">
            {t('admin.crm.segments.total', { count: query.data.totalCustomers })}
          </p>
          <div className="rounded-lg border border-border-subtle bg-bg-elevated">
            <Table aria-label={t('admin.crm.tabs.segments')}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('admin.crm.segments.segment')}</TableHead>
                  <TableHead>{t('admin.crm.segments.customers')}</TableHead>
                  <TableHead>{t('admin.crm.segments.optedIn')}</TableHead>
                  <TableHead>
                    <span className="sr-only">{t('admin.crm.segments.view')}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.segments.map((row) => (
                  <TableRow key={row.segment}>
                    <TableCell>
                      <SegmentBadge segment={row.segment} />
                    </TableCell>
                    <TableCell>{row.customers}</TableCell>
                    <TableCell>{row.marketingOptedIn}</TableCell>
                    <TableCell className="text-right">
                      <Link
                        to={`/vendor/crm?segment=${row.segment}`}
                        className="text-body-s text-text-link hover:underline"
                        aria-label={t('admin.crm.segments.viewNamed', {
                          segment: t(`admin.crm.segment.${row.segment}`),
                        })}
                      >
                        {t('admin.crm.segments.view')}
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
    </>
  );
}
