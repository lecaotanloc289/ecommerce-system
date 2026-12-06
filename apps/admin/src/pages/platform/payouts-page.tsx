import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  type PlatformWithdrawal,
  PlatformWithdrawalPageSchema,
  WithdrawalMarkPaidSchema,
  type WithdrawalStatus,
  WithdrawalStatusSchema,
} from '@repo/core';
import { formatDateTime, formatMoney } from '@repo/i18n';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { CursorTable, type Column } from '@/components/cursor-table';
import { ErrorAlert } from '@/components/error-alert';
import { FilterBar, FilterSelect } from '@/components/filter-bar';
import { PageHeader } from '@/components/page-header';
import { StatusPill } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { downloadText } from '@/lib/download';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';
import { WITHDRAWAL_TONES } from '@/pages/vendor/wallet-payouts';

const PAYOUTS_KEY = ['platform', 'withdrawals'] as const;

/**
 * `/platform/payouts` (PLATFORM_ADMIN, T11.1 G3): the withdrawal queue. REQUESTED → Approve /
 * Reject; APPROVED → transfer outside the platform (CSV batch), then "Mark paid" with the
 * transfer reference, or "Transfer failed" when the bank returned / refused it (the admin must
 * tick that nothing reached the shop; money back in the shop wallet).
 */
export function PayoutsPage() {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('REQUESTED');
  const [rejectTarget, setRejectTarget] = useState<PlatformWithdrawal | null>(null);
  const [paidTarget, setPaidTarget] = useState<PlatformWithdrawal | null>(null);
  const [failedTarget, setFailedTarget] = useState<PlatformWithdrawal | null>(null);
  const [nothingTransferred, setNothingTransferred] = useState(false);
  const [confirmMissing, setConfirmMissing] = useState(false);
  const parsedStatus = WithdrawalStatusSchema.safeParse(status).data;

  const list = useCursorList<PlatformWithdrawal>([...PAYOUTS_KEY, parsedStatus], (cursor) =>
    unwrap(
      api.GET('/v1/platform/withdrawals', {
        params: { query: compact({ status: parsedStatus, cursor, limit: 20 }) },
      }),
    ).then((data) => PlatformWithdrawalPageSchema.parse(data)),
  );
  const refresh = () => queryClient.invalidateQueries({ queryKey: PAYOUTS_KEY });

  const approve = useApiMutation(
    (id: string, headers) =>
      unwrap(
        api.POST('/v1/platform/withdrawals/{id}/approve', {
          params: { path: { id }, header: headers },
        }),
      ),
    {
      onSuccess: async () => {
        await refresh();
        toast.success(t('admin.payouts.platform.approved'));
      },
    },
  );
  const reject = useApiMutation(
    (v: { id: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/withdrawals/{id}/reject', {
          params: { path: { id: v.id }, header: headers },
          body: { reason: v.reason },
        }),
      ),
    {
      onSuccess: async () => {
        await refresh();
        setRejectTarget(null);
        toast.success(t('admin.payouts.platform.rejected'));
      },
    },
  );
  const transferFailed = useApiMutation(
    (v: { id: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/withdrawals/{id}/transfer-failed', {
          params: { path: { id: v.id }, header: headers },
          body: { reason: v.reason, nothingTransferred: true },
        }),
      ),
    {
      onSuccess: async () => {
        await refresh();
        closeFailed();
        toast.success(t('admin.payouts.platform.transferFailedDone'));
      },
    },
  );
  function closeFailed() {
    setFailedTarget(null);
    setNothingTransferred(false);
    setConfirmMissing(false);
    transferFailed.reset();
    transferFailed.resetAction();
  }
  const exportCsv = useApiMutation(async (exportStatus: WithdrawalStatus) => {
    const text = await unwrap(
      api.GET('/v1/platform/withdrawals/export', {
        params: { query: { status: exportStatus } },
        parseAs: 'text',
      }),
    );
    downloadText(`withdrawals-${exportStatus.toLowerCase()}.csv`, text);
  });

  const columns: Column<PlatformWithdrawal>[] = [
    {
      header: t('admin.payouts.platform.requested'),
      cell: (w) => formatDateTime(w.createdAt, locale),
    },
    {
      header: t('admin.platform.common.vendor'),
      cell: (w) => (
        <div className="flex flex-col">
          <span className="font-medium">{w.vendorName}</span>
          <span className="text-body-s text-text-muted">{w.vendorSlug}</span>
        </div>
      ),
    },
    { header: t('admin.payouts.common.amount'), cell: (w) => formatMoney(w.amount, locale) },
    {
      header: t('admin.payouts.common.bank'),
      cell: (w) => (
        <div className="flex flex-col">
          <span>
            {w.bankName} · {w.bankAccountNumberMasked}
          </span>
          <span className="text-body-s text-text-muted">{w.bankAccountHolder}</span>
        </div>
      ),
    },
    {
      header: t('admin.payouts.common.status'),
      cell: (w) => (
        <div className="flex flex-col gap-1">
          <StatusPill tone={WITHDRAWAL_TONES[w.status]}>
            {t(`admin.payouts.status.${w.status}`)}
          </StatusPill>
          {w.transferReference ? (
            <span className="text-body-s text-text-muted">
              {t('admin.payouts.common.reference', { reference: w.transferReference })}
            </span>
          ) : null}
          {w.rejectReason ? (
            <span className="text-body-s text-text-muted">
              {t('admin.payouts.common.reason', { reason: w.rejectReason })}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      header: t('admin.payouts.common.actions'),
      cell: (w) => (
        <div className="flex flex-wrap gap-2">
          {w.status === 'REQUESTED' ? (
            <Button
              size="sm"
              loading={approve.isPending && approve.variables === w.id}
              onClick={() => approve.mutate(w.id)}
            >
              {t('admin.payouts.platform.approve')}
            </Button>
          ) : null}
          {w.status === 'APPROVED' ? (
            <Button size="sm" onClick={() => setPaidTarget(w)}>
              {t('admin.payouts.platform.markPaid')}
            </Button>
          ) : null}
          {w.status === 'APPROVED' ? (
            <Button size="sm" variant="destructive" onClick={() => setFailedTarget(w)}>
              {t('admin.payouts.platform.transferFailed')}
            </Button>
          ) : null}
          {/* Only before approval: an APPROVED one may already be in a bank transfer. */}
          {w.status === 'REQUESTED' ? (
            <Button size="sm" variant="destructive" onClick={() => setRejectTarget(w)}>
              {t('admin.payouts.platform.reject')}
            </Button>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.payouts.nav')}
        description={t('admin.payouts.platform.description')}
      />
      <FilterBar>
        <FilterSelect
          label={t('admin.platform.common.statusFilter')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('admin.platform.common.allStatuses')}</option>
          {WithdrawalStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.payouts.status.${value}`)}
            </option>
          ))}
        </FilterSelect>
        <Button
          variant="secondary"
          loading={exportCsv.isPending}
          onClick={() => exportCsv.mutate(parsedStatus ?? 'APPROVED')}
        >
          {t('admin.payouts.platform.exportCsv')}
        </Button>
      </FilterBar>
      {approve.isError ? <ErrorAlert error={approve.error} className="mb-3" /> : null}
      {exportCsv.isError ? <ErrorAlert error={exportCsv.error} className="mb-3" /> : null}
      <CursorTable
        list={list}
        columns={columns}
        rowKey={(w) => w.id}
        caption={t('admin.payouts.nav')}
      />
      <ConfirmReasonDialog
        open={rejectTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRejectTarget(null);
            reject.reset();
            reject.resetAction();
          }
        }}
        title={t('admin.payouts.platform.rejectTitle')}
        description={t('admin.payouts.platform.rejectDescription', {
          amount: rejectTarget ? formatMoney(rejectTarget.amount, locale) : '',
          shop: rejectTarget?.vendorName ?? '',
        })}
        confirmLabel={t('admin.payouts.platform.reject')}
        destructive
        pending={reject.isPending}
        error={reject.error}
        onConfirm={(reason) => rejectTarget && reject.mutate({ id: rejectTarget.id, reason })}
      />
      <ConfirmReasonDialog
        open={failedTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeFailed();
        }}
        title={t('admin.payouts.platform.transferFailedTitle')}
        description={t('admin.payouts.platform.transferFailedDescription', {
          amount: failedTarget ? formatMoney(failedTarget.amount, locale) : '',
          shop: failedTarget?.vendorName ?? '',
        })}
        reasonLabel={t('admin.payouts.platform.transferFailedReason')}
        confirmLabel={t('admin.payouts.platform.transferFailed')}
        destructive
        pending={transferFailed.isPending}
        error={transferFailed.error}
        onConfirm={(reason) => {
          if (!nothingTransferred) {
            setConfirmMissing(true);
            return;
          }
          if (failedTarget) transferFailed.mutate({ id: failedTarget.id, reason });
        }}
      >
        <div className="grid gap-1">
          <div className="flex items-start gap-2">
            <Checkbox
              id="nothing-transferred"
              checked={nothingTransferred}
              aria-invalid={confirmMissing && !nothingTransferred}
              onCheckedChange={(checked) => setNothingTransferred(checked === true)}
            />
            <Label htmlFor="nothing-transferred">
              {t('admin.payouts.platform.nothingTransferred')}
            </Label>
          </div>
          {confirmMissing && !nothingTransferred ? (
            <p role="alert" className="text-body-s text-danger-fg">
              {t('admin.payouts.platform.nothingTransferredRequired')}
            </p>
          ) : null}
        </div>
      </ConfirmReasonDialog>
      <MarkPaidDialog target={paidTarget} onClose={() => setPaidTarget(null)} onDone={refresh} />
    </>
  );
}

function MarkPaidDialog({
  target,
  onClose,
  onDone,
}: {
  target: PlatformWithdrawal | null;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {target ? <MarkPaidForm target={target} onClose={onClose} onDone={onDone} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function MarkPaidForm({
  target,
  onClose,
  onDone,
}: {
  target: PlatformWithdrawal;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const { t, locale } = useLocale();
  const [reference, setReference] = useState('');
  const [invalid, setInvalid] = useState(false);
  const markPaid = useApiMutation(
    (transferReference: string, headers) =>
      unwrap(
        api.POST('/v1/platform/withdrawals/{id}/mark-paid', {
          params: { path: { id: target.id }, header: headers },
          body: { transferReference },
        }),
      ),
    {
      onSuccess: async () => {
        await onDone();
        toast.success(t('admin.payouts.platform.paid'));
        onClose();
      },
    },
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = WithdrawalMarkPaidSchema.safeParse({ transferReference: reference });
    if (!parsed.success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    markPaid.mutate(parsed.data.transferReference);
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{t('admin.payouts.platform.markPaidTitle')}</DialogTitle>
        <DialogDescription>
          {t('admin.payouts.platform.markPaidDescription', {
            amount: formatMoney(target.amount, locale),
            shop: target.vendorName,
          })}
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor="transfer-reference">{t('admin.payouts.platform.transferReference')}</Label>
        <Input
          id="transfer-reference"
          value={reference}
          maxLength={100}
          invalid={invalid}
          onChange={(e) => setReference(e.target.value)}
        />
        {invalid ? (
          <p role="alert" className="text-body-s text-danger-fg">
            {t('admin.payouts.platform.transferReferenceRequired')}
          </p>
        ) : null}
      </div>
      {markPaid.isError ? <ErrorAlert error={markPaid.error} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('admin.platform.common.cancel')}
        </Button>
        <Button type="submit" loading={markPaid.isPending}>
          {t('admin.payouts.platform.markPaid')}
        </Button>
      </DialogFooter>
    </form>
  );
}
