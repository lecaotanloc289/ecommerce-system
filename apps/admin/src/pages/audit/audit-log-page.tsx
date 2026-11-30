import { useId, useState, type FormEvent } from 'react';
import type { AuditLog } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { Button, Input } from '@repo/ui';
import { api } from '@/auth/session';
import { CursorTable, type Column } from '@/components/cursor-table';
import { FilterBar } from '@/components/filter-bar';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { compact } from '@/lib/compact';
import { unwrap } from '@/lib/api-error';
import { useCursorList } from '@/lib/use-cursor-list';

type Scope = 'platform' | 'vendor';
type Row = Omit<AuditLog, 'id' | 'actorId' | 'vendorId'> & {
  id: string;
  actorId: string | null;
  vendorId: string | null;
};

interface Filters {
  actorId: string;
  action: string;
  vendorId: string;
  targetType: string;
  targetId: string;
  from: string;
  to: string;
}

const EMPTY: Filters = {
  actorId: '',
  action: '',
  vendorId: '',
  targetType: '',
  targetId: '',
  from: '',
  to: '',
};

/** `datetime-local` value (browser time) → ISO instant, or undefined when empty / invalid. */
function toIso(local: string): string | undefined {
  if (local === '') return undefined;
  const ms = Date.parse(local);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

const blank = (value: string) => (value.trim() === '' ? undefined : value.trim());

/**
 * Read-only audit log (decision G10). `platform` = `/platform/audit` (PLATFORM_ADMIN, every
 * entry, actor email + IP, vendor / target filters); `vendor` = `/vendor/audit` (owner, own shop
 * only — the API never returns emails or IPs there). Rows cannot be edited or deleted.
 */
export function AuditLogPage({ scope }: { scope: Scope }) {
  const { t, locale } = useLocale();
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const ids = {
    actor: useId(),
    action: useId(),
    vendor: useId(),
    type: useId(),
    target: useId(),
    from: useId(),
    to: useId(),
  };

  const common = {
    actorId: blank(filters.actorId),
    action: blank(filters.action),
    from: toIso(filters.from),
    to: toIso(filters.to),
  };
  const list = useCursorList<Row>([scope, 'audit-logs', filters], (cursor) =>
    scope === 'platform'
      ? unwrap(
          api.GET('/v1/platform/audit-logs', {
            params: {
              query: compact({
                ...common,
                vendorId: blank(filters.vendorId),
                targetType: blank(filters.targetType),
                targetId: blank(filters.targetId),
                cursor,
                limit: 50,
              }),
            },
          }),
        )
      : unwrap(
          api.GET('/v1/vendor/audit-logs', {
            params: { query: compact({ ...common, cursor, limit: 50 }) },
          }),
        ),
  );

  function apply(event: FormEvent) {
    event.preventDefault();
    setFilters(draft);
  }

  const field = (key: keyof Filters, id: string, label: string, type = 'text') => (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-body-s text-text-muted">
        {label}
      </label>
      <Input
        id={id}
        type={type}
        value={draft[key]}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
        className="w-48 max-w-full"
      />
    </div>
  );

  const columns: Column<Row>[] = [
    { header: t('admin.audit.time'), cell: (r) => formatDateTime(r.createdAt, locale) },
    {
      header: t('admin.audit.actor'),
      cell: (r) => (
        <span className="flex flex-col">
          <span>{r.actorName ?? t('admin.audit.unknownActor')}</span>
          {r.actorEmail ? (
            <span className="text-caption text-text-muted">{r.actorEmail}</span>
          ) : null}
          {r.actorId ? (
            <span className="font-mono text-caption text-text-muted">{r.actorId}</span>
          ) : null}
        </span>
      ),
    },
    {
      header: t('admin.audit.action'),
      cell: (r) => <code className="font-mono text-body-s">{r.action}</code>,
    },
    {
      header: t('admin.audit.target'),
      cell: (r) =>
        r.targetType || r.targetId ? (
          <span className="flex flex-col">
            <span>{r.targetType}</span>
            {r.targetId ? (
              <span className="font-mono text-caption text-text-muted">{r.targetId}</span>
            ) : null}
          </span>
        ) : (
          '—'
        ),
    },
    ...(scope === 'platform'
      ? [{ header: t('admin.audit.ip'), cell: (r: Row) => r.ip ?? '—' }]
      : []),
    {
      header: t('admin.audit.details'),
      cell: (r) => (
        <details>
          <summary className="cursor-pointer text-body-s text-brand-text">
            {t('admin.audit.showDetails')}
          </summary>
          <pre className="mt-2 max-w-md overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-bg-muted p-2 text-caption">
            {JSON.stringify(r.metadata, null, 2)}
          </pre>
        </details>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.audit.nav')}
        description={
          scope === 'platform'
            ? t('admin.audit.platformDescription')
            : t('admin.audit.vendorDescription')
        }
      />
      <form onSubmit={apply} aria-label={t('admin.audit.apply')}>
        <FilterBar>
          {field('actorId', ids.actor, t('admin.audit.actorFilter'))}
          {field('action', ids.action, t('admin.audit.actionFilter'))}
          {scope === 'platform' ? (
            <>
              {field('vendorId', ids.vendor, t('admin.audit.vendorFilter'))}
              {field('targetType', ids.type, t('admin.audit.targetTypeFilter'))}
              {field('targetId', ids.target, t('admin.audit.targetIdFilter'))}
            </>
          ) : null}
          {field('from', ids.from, t('admin.audit.from'), 'datetime-local')}
          {field('to', ids.to, t('admin.audit.to'), 'datetime-local')}
          <Button type="submit" variant="secondary">
            {t('admin.audit.apply')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDraft(EMPTY);
              setFilters(EMPTY);
            }}
          >
            {t('admin.audit.clear')}
          </Button>
        </FilterBar>
      </form>
      <CursorTable
        list={list}
        columns={columns}
        rowKey={(r) => r.id}
        caption={t('admin.audit.nav')}
      />
    </>
  );
}
