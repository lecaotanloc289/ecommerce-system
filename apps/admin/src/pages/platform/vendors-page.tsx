import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { type BankAccountStatus, type TaxpayerType, VendorStatusSchema } from '@repo/core';
import { formatDate } from '@repo/i18n';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  toast,
} from '@repo/ui';
import { hasAnyRole, PLATFORM_ADMIN_ROLES } from '@/auth/roles';
import { api, useCurrentUser } from '@/auth/session';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { CursorTable, type Column } from '@/components/cursor-table';
import { ErrorAlert } from '@/components/error-alert';
import { FilterBar, FilterSelect, SearchForm } from '@/components/filter-bar';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { StatusBadge, StatusPill } from '@/components/status-badge';
import { VendorPayoutDialog, type PayoutVendor } from './vendor-payout-dialog';
import { useLocale } from '@/i18n/use-locale';
import { bpsToPercent, percentToBps } from '@/lib/bps';
import { compact } from '@/lib/compact';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';

type Vendor = {
  id: string;
  slug: string;
  displayName: string;
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED';
  suspendedReason: string | null;
  commissionBpsOverride: number | null;
  ownerName: string;
  ownerEmail: string | null;
  createdAt: string;
  /** null = not confirmed (shop predates T11.1): payouts held until an admin sets it. */
  taxpayerType: TaxpayerType | null;
  bankAccountStatus: BankAccountStatus;
};

const BANK_TONES = { NONE: 'neutral', UNVERIFIED: 'warning', VERIFIED: 'success' } as const;

const VENDORS_KEY = ['platform', 'vendors'] as const;
const STATUS_KEYS = {
  PENDING: 'pending',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
} as const;

export function VendorsPage() {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [target, setTarget] = useState<Vendor | null>(null);
  const [payoutTarget, setPayoutTarget] = useState<PayoutVendor | null>(null);
  const isAdmin = useCurrentUser().roles.includes('PLATFORM_ADMIN');
  const [commissionFor, setCommissionFor] = useState<Vendor | null>(null);
  const isAdmin = hasAnyRole(useCurrentUser().roles, PLATFORM_ADMIN_ROLES);
  const parsedStatus = VendorStatusSchema.safeParse(status).data;

  const list = useCursorList<Vendor>([...VENDORS_KEY, 'list', parsedStatus, q], (cursor) =>
    unwrap(
      api.GET('/v1/platform/vendors', {
        params: { query: compact({ status: parsedStatus, q: q || undefined, cursor, limit: 20 }) },
      }),
    ),
  );

  const refresh = () => queryClient.invalidateQueries({ queryKey: VENDORS_KEY });

  const suspend = useApiMutation(
    (v: { id: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/vendors/{id}/suspend', {
          params: { path: { id: v.id }, header: headers },
          body: { reason: v.reason },
        }),
      ),
    {
      onSuccess: async () => {
        await refresh();
        setTarget(null);
      },
    },
  );
  const reactivate = useApiMutation(
    (id: string, headers) =>
      unwrap(
        api.POST('/v1/platform/vendors/{id}/reactivate', {
          params: { path: { id }, header: headers },
        }),
      ),
    { onSuccess: refresh },
  );

  const columns: Column<Vendor>[] = [
    {
      header: t('admin.platform.vendors.shop'),
      cell: (v) => (
        <div className="flex flex-col">
          <span className="font-medium">{v.displayName}</span>
          <span className="text-body-s text-text-muted">{v.slug}</span>
        </div>
      ),
    },
    {
      header: t('admin.platform.vendors.owner'),
      cell: (v) => `${v.ownerName}${v.ownerEmail ? ` · ${v.ownerEmail}` : ''}`,
    },
    {
      header: t('admin.platform.common.statusFilter'),
      cell: (v) => (
        <div className="flex flex-col gap-1">
          <StatusBadge status={v.status} />
          {v.suspendedReason ? (
            <span className="text-body-s text-text-muted">{v.suspendedReason}</span>
          ) : null}
        </div>
      ),
    },
    {
      header: t('admin.content.commission.column'),
      cell: (v) => (
        <div className="flex items-center gap-2">
          <span>
            {v.commissionBpsOverride === null
              ? t('admin.content.commission.default')
              : `${bpsToPercent(v.commissionBpsOverride)}%`}
          </span>
          {isAdmin ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('admin.content.commission.editFor', { name: v.displayName })}
              onClick={() => setCommissionFor(v)}
            >
              {t('admin.content.commission.edit')}
            </Button>
          ) : null}
        </div>
      ),
    },
    { header: t('admin.platform.common.created'), cell: (v) => formatDate(v.createdAt, locale) },
    {
      header: t('admin.payouts.vendor.column'),
      cell: (v) => (
        <div className="flex flex-col items-start gap-1">
          {v.taxpayerType ? (
            <span className="text-body-s">{t(`admin.payouts.taxpayer.${v.taxpayerType}`)}</span>
          ) : (
            <StatusPill tone="warning">{t('admin.payouts.taxpayer.unset')}</StatusPill>
          )}
          <StatusPill tone={BANK_TONES[v.bankAccountStatus]}>
            {t(`admin.payouts.bankStatus.${v.bankAccountStatus}`)}
          </StatusPill>
          {isAdmin ? (
            <Button size="sm" variant="secondary" onClick={() => setPayoutTarget(v)}>
              {t('admin.payouts.vendor.manage')}
            </Button>
          ) : null}
        </div>
      ),
    },
    {
      header: t('admin.platform.common.details'),
      cell: (v) =>
        v.status === 'ACTIVE' ? (
          <Button size="sm" variant="destructive" onClick={() => setTarget(v)}>
            {t('admin.platform.vendors.suspend')}
          </Button>
        ) : v.status === 'SUSPENDED' ? (
          <Button
            size="sm"
            variant="secondary"
            loading={reactivate.isPending && reactivate.variables === v.id}
            onClick={() => reactivate.mutate(v.id)}
          >
            {t('admin.platform.vendors.reactivate')}
          </Button>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader title={t('admin.nav.vendors')} />
      <FilterBar>
        <FilterSelect
          label={t('admin.platform.common.statusFilter')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('admin.platform.common.allStatuses')}</option>
          {VendorStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.platform.status.${STATUS_KEYS[value]}`)}
            </option>
          ))}
        </FilterSelect>
        <SearchForm
          value={q}
          onSearch={setQ}
          placeholder={t('admin.platform.vendors.searchPlaceholder')}
        />
      </FilterBar>
      {reactivate.isError ? <ErrorAlert error={reactivate.error} className="mb-3" /> : null}
      <CursorTable
        list={list}
        columns={columns}
        rowKey={(v) => v.id}
        caption={t('admin.nav.vendors')}
      />
      <ConfirmReasonDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTarget(null);
            suspend.reset();
            suspend.resetAction();
          }
        }}
        title={t('admin.platform.vendors.suspendTitle')}
        description={`${target?.displayName ?? ''} — ${t('admin.platform.vendors.suspendDescription')}`}
        confirmLabel={t('admin.platform.vendors.suspend')}
        reasonLabel={t('admin.platform.vendors.suspendedReason')}
        destructive
        pending={suspend.isPending}
        error={suspend.error}
        onConfirm={(reason) => target && suspend.mutate({ id: target.id, reason })}
      />
      <VendorPayoutDialog
        vendor={payoutTarget}
        onClose={() => setPayoutTarget(null)}
        onChanged={refresh}
      />
      {commissionFor ? (
        <CommissionDialog
          key={commissionFor.id}
          vendor={commissionFor}
          onSaved={refresh}
          onClose={() => setCommissionFor(null)}
        />
      ) : null}
    </>
  );
}

/** Admin only: the shop's commission override in percent (empty = category / platform rate). */
function CommissionDialog({
  vendor,
  onSaved,
  onClose,
}: {
  vendor: Vendor;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [text, setText] = useState(
    vendor.commissionBpsOverride === null ? '' : bpsToPercent(vendor.commissionBpsOverride),
  );
  const [invalid, setInvalid] = useState(false);
  const save = useApiMutation(
    (commissionBpsOverride: number | null, headers) =>
      unwrap(
        api.PUT('/v1/platform/vendors/{id}/commission', {
          params: { path: { id: vendor.id }, header: headers },
          body: { commissionBpsOverride },
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.content.commission.saved'));
        await onSaved();
        onClose();
      },
    },
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const bps = text.trim() === '' ? null : percentToBps(text);
    if (text.trim() !== '' && bps === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    save.mutate(bps);
  };
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{t('admin.content.commission.title')}</DialogTitle>
            <DialogDescription>
              {t('admin.content.commission.description', { name: vendor.displayName })}
            </DialogDescription>
          </DialogHeader>
          <div className="my-4">
            <FormField
              id="vendor-commission"
              label={t('admin.content.commission.label')}
              hint={t('admin.content.commission.hint')}
              error={invalid ? t('admin.content.categories.commissionInvalid') : undefined}
            >
              <Input
                id="vendor-commission"
                inputMode="decimal"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </FormField>
          </div>
          {save.error ? <ErrorAlert error={save.error} className="mb-3" /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.platform.common.cancel')}
            </Button>
            <Button type="submit" loading={save.isPending}>
              {t('admin.content.commission.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
