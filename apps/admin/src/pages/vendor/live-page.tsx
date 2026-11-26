import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { Plus } from 'lucide-react';
import {
  CreateLiveSessionSchema,
  LiveSessionStatusSchema,
  LiveSessionTitleSchema,
  VendorLiveSessionSchema,
  type CreateLiveSession,
  type LiveSessionStatus,
  type VendorLiveSession,
} from '@repo/core';
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { DataTable, type Column } from '@/components/data-table';
import { ErrorAlert } from '@/components/error-alert';
import { FilterBar, FilterSelect } from '@/components/filter-bar';
import { FormField } from '@/components/form-field';
import { LiveSessionTime, LiveStatusBadge } from '@/components/live-status';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { compact } from '@/lib/compact';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { LiveProductPicker, useLiveProductCatalog } from './live-products';

/** Every vendor live query starts with this key (list, detail). */
export const VENDOR_LIVE_KEY = ['vendor', 'live'] as const;

/** `<input type="datetime-local">` value (browser time zone) → ISO instant, `null` when empty. */
export function scheduledAtFromInput(value: string): string | null | undefined {
  if (value.trim() === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** `/vendor/live` — own live sessions (max 100, newest first) + create / schedule. */
export function LivePage() {
  const { t } = useLocale();
  const [status, setStatus] = useState<LiveSessionStatus | ''>('');
  const [isCreating, setIsCreating] = useState(false);

  const query = useQuery({
    queryKey: [...VENDOR_LIVE_KEY, 'list', status],
    queryFn: () =>
      unwrap(
        api.GET('/v1/vendor/live-sessions', {
          params: { query: compact({ status: status || undefined }) },
        }),
      ).then((data) => VendorLiveSessionSchema.array().parse(data)),
  });

  const columns: Column<VendorLiveSession>[] = [
    {
      key: 'title',
      header: t('admin.live.common.title'),
      cell: (row) => (
        <Link
          to={`/vendor/live/${row.id}`}
          aria-label={t('admin.live.vendor.openNamed', { title: row.title })}
          className="font-semibold text-text-link hover:underline"
        >
          {row.title}
        </Link>
      ),
    },
    {
      key: 'status',
      header: t('admin.live.common.status'),
      cell: (row) => <LiveStatusBadge status={row.status} />,
    },
    {
      key: 'when',
      header: t('admin.live.common.when'),
      cell: (row) => <LiveSessionTime session={row} />,
    },
    {
      key: 'products',
      header: t('admin.live.common.products'),
      cell: (row) => t('admin.live.common.productCount', { count: row.products.length }),
    },
    {
      key: 'peak',
      header: t('admin.live.common.peakViewers'),
      cell: (row) => row.peakViewers,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.live.nav')}
        description={t('admin.live.common.listLimit')}
        actions={
          <Button iconLeft={<Plus aria-hidden />} onClick={() => setIsCreating(true)}>
            {t('admin.live.vendor.new')}
          </Button>
        }
      />
      <FilterBar>
        <FilterSelect
          label={t('admin.live.common.status')}
          value={status}
          onChange={(event) => {
            const parsed = LiveSessionStatusSchema.safeParse(event.target.value);
            setStatus(parsed.success ? parsed.data : '');
          }}
        >
          <option value="">{t('admin.live.common.allStatuses')}</option>
          {LiveSessionStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.live.status.${value}`)}
            </option>
          ))}
        </FilterSelect>
      </FilterBar>
      <DataTable
        columns={columns}
        rows={query.data ?? []}
        getKey={(row) => row.id}
        isLoading={query.isPending}
        error={query.error}
        emptyText={t('admin.live.vendor.empty')}
        hasNextPage={false}
        isFetchingNextPage={false}
        onLoadMore={() => undefined}
      />
      {isCreating ? <CreateLiveDialog onClose={() => setIsCreating(false)} /> : null}
    </>
  );
}

function CreateLiveDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const catalog = useLiveProductCatalog();
  const [title, setTitle] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [productIds, setProductIds] = useState<string[]>([]);
  const [isTouched, setIsTouched] = useState(false);

  const create = useApiMutation(
    (body: CreateLiveSession, headers) =>
      unwrap(api.POST('/v1/vendor/live-sessions', { params: { header: headers }, body })).then(
        (data) => VendorLiveSessionSchema.parse(data),
      ),
    {
      onSuccess: async (session) => {
        toast.success(t('admin.live.vendor.created'));
        await queryClient.invalidateQueries({ queryKey: VENDOR_LIVE_KEY });
        await navigate(`/vendor/live/${session.id}`);
      },
    },
  );

  const titleInvalid = !LiveSessionTitleSchema.safeParse(title).success;
  const scheduled = scheduledAtFromInput(scheduledAt);

  function submit(event: FormEvent) {
    event.preventDefault();
    setIsTouched(true);
    if (scheduled === undefined) return;
    const parsed = CreateLiveSessionSchema.safeParse({ title, scheduledAt: scheduled, productIds });
    if (parsed.success) create.mutate(parsed.data);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t('admin.live.vendor.new')}</DialogTitle>
          </DialogHeader>
          <FormField
            id="live-title"
            label={t('admin.live.vendor.titleLabel')}
            error={isTouched && titleInvalid ? t('admin.live.vendor.titleInvalid') : undefined}
          >
            <Input
              id="live-title"
              value={title}
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
            />
          </FormField>
          <FormField
            id="live-scheduled-at"
            label={t('admin.live.vendor.scheduledAt')}
            hint={t('admin.live.vendor.scheduledAtHint')}
            error={
              isTouched && scheduled === undefined
                ? t('admin.live.vendor.scheduledAtInvalid')
                : undefined
            }
          >
            <Input
              id="live-scheduled-at"
              type="datetime-local"
              value={scheduledAt}
              onChange={(event) => setScheduledAt(event.target.value)}
            />
          </FormField>
          {catalog.error ? <ErrorAlert error={catalog.error} /> : null}
          {catalog.isPending ? (
            <p role="status" className="text-body-s text-text-muted">
              {t('admin.table.loading')}
            </p>
          ) : null}
          {catalog.data ? (
            <LiveProductPicker
              products={catalog.data}
              selected={productIds}
              onChange={setProductIds}
            />
          ) : null}
          {create.error ? <ErrorAlert error={create.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.vendor.common.cancel')}
            </Button>
            <Button type="submit" loading={create.isPending}>
              {t('admin.live.vendor.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
