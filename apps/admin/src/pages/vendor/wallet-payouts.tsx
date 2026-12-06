import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type Money,
  VendorBankAccountResponseSchema,
  VendorBankAccountUpsertSchema,
  type VendorWithdrawal,
  VendorWithdrawalPageSchema,
  type WithdrawalStatus,
} from '@repo/core';
import { formatDateTime, formatMoney } from '@repo/i18n';
import {
  Button,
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
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CursorTable, type Column } from '@/components/cursor-table';
import { ErrorAlert } from '@/components/error-alert';
import { MoneyInput } from '@/components/money-input';
import { StatusPill, type StatusTone } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { moneyFromInput } from '@/lib/money-input';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';

/** Same key as `WALLET_QUERY_KEY` in `wallet-page.tsx` (kept here to avoid an import cycle). */
const WALLET_QUERY_KEY = ['vendor', 'wallet'] as const;

// Owner-only payout controls on `/vendor/wallet` (T11.1, G3): the payout bank account, the
// "Withdraw" dialog and the withdrawal history. The API enforces every rule; the page mirrors
// them only to explain why "Withdraw" is disabled.

const BANK_KEY = ['vendor', 'bank-account'] as const;
const WITHDRAWALS_KEY = ['vendor', 'withdrawals'] as const;

export const WITHDRAWAL_TONES: Record<WithdrawalStatus, StatusTone> = {
  REQUESTED: 'warning',
  APPROVED: 'info',
  PAID: 'success',
  REJECTED: 'danger',
  CANCELLED: 'neutral',
};

function useBankAccount() {
  return useQuery({
    queryKey: BANK_KEY,
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/bank-account')).then((data) =>
        VendorBankAccountResponseSchema.parse(data),
      ),
  });
}

/** Bank account card + withdraw button + history; `balance` is the wallet's released balance. */
export function WalletPayouts({ balance }: { balance: Money }) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const bank = useBankAccount();
  const [editing, setEditing] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<VendorWithdrawal | null>(null);

  const history = useCursorList<VendorWithdrawal>([...WITHDRAWALS_KEY], (cursor) =>
    unwrap(
      api.GET('/v1/vendor/withdrawals', { params: { query: compact({ cursor, limit: 20 }) } }),
    ).then((data) => VendorWithdrawalPageSchema.parse(data)),
  );

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: WITHDRAWALS_KEY }),
      queryClient.invalidateQueries({ queryKey: WALLET_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ['vendor', 'ledger'] }),
    ]);

  const cancel = useApiMutation(
    (id: string, headers) =>
      unwrap(
        api.POST('/v1/vendor/withdrawals/{id}/cancel', {
          params: { path: { id }, header: headers },
        }),
      ),
    {
      onSuccess: async () => {
        await refresh();
        setCancelTarget(null);
        toast.success(t('admin.payouts.withdraw.cancelled'));
      },
    },
  );

  const account = bank.data?.bankAccount ?? null;
  const hasOpen = history.items.some((w) => w.status === 'REQUESTED' || w.status === 'APPROVED');
  const blocker = !account?.verifiedAt
    ? t('admin.payouts.withdraw.needsVerifiedBank')
    : hasOpen
      ? t('admin.payouts.withdraw.openRequest')
      : balance.amount <= 0
        ? t('admin.payouts.withdraw.noBalance')
        : null;

  const columns: Column<VendorWithdrawal>[] = [
    {
      header: t('admin.payouts.withdraw.date'),
      cell: (w) => formatDateTime(w.createdAt, locale),
    },
    {
      header: t('admin.payouts.common.amount'),
      cell: (w) => formatMoney(w.amount, locale),
    },
    {
      header: t('admin.payouts.common.bank'),
      cell: (w) => `${w.bankName} · ${w.bankAccountNumberMasked}`,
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
      cell: (w) =>
        w.status === 'REQUESTED' ? (
          <Button size="sm" variant="secondary" onClick={() => setCancelTarget(w)}>
            {t('admin.payouts.withdraw.cancel')}
          </Button>
        ) : null,
    },
  ];

  return (
    <section className="mb-8 grid gap-6" aria-label={t('admin.payouts.heading')}>
      <div className="rounded-lg border border-border-subtle bg-bg-elevated p-4">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="font-heading text-body-l font-semibold text-text-primary">
            {t('admin.payouts.bank.heading')}
          </h2>
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
            {account ? t('admin.payouts.bank.edit') : t('admin.payouts.bank.add')}
          </Button>
        </div>
        {bank.error ? <ErrorAlert error={bank.error} /> : null}
        {bank.data && !account ? (
          <p className="text-body-m text-text-muted">{t('admin.payouts.bank.none')}</p>
        ) : null}
        {account ? (
          <div className="flex flex-col gap-1">
            <p className="text-body-m">
              {account.bankName} · {account.accountNumberMasked} · {account.accountHolder}
            </p>
            <div>
              {account.verifiedAt ? (
                <StatusPill tone="success">{t('admin.payouts.bankStatus.VERIFIED')}</StatusPill>
              ) : (
                <StatusPill tone="warning">{t('admin.payouts.bankStatus.UNVERIFIED')}</StatusPill>
              )}
            </div>
            {!account.verifiedAt ? (
              <p className="text-body-s text-text-muted">
                {t('admin.payouts.bank.unverifiedHint')}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-heading text-body-l font-semibold text-text-primary">
            {t('admin.payouts.withdraw.heading')}
          </h2>
          <div className="flex items-center gap-3">
            {blocker ? <span className="text-body-s text-text-muted">{blocker}</span> : null}
            <Button disabled={blocker !== null} onClick={() => setWithdrawing(true)}>
              {t('admin.payouts.withdraw.action')}
            </Button>
          </div>
        </div>
        <CursorTable
          list={history}
          columns={columns}
          rowKey={(w) => w.id}
          caption={t('admin.payouts.withdraw.heading')}
        />
      </div>

      <BankAccountDialog open={editing} onClose={() => setEditing(false)} />
      <WithdrawDialog
        open={withdrawing}
        balance={balance}
        onClose={() => setWithdrawing(false)}
        onDone={refresh}
      />
      <ConfirmDialog
        open={cancelTarget !== null}
        title={t('admin.payouts.withdraw.cancelTitle')}
        description={t('admin.payouts.withdraw.cancelDescription', {
          amount: cancelTarget ? formatMoney(cancelTarget.amount, locale) : '',
        })}
        confirmLabel={t('admin.payouts.withdraw.cancel')}
        pending={cancel.isPending}
        error={cancel.error}
        onConfirm={() => cancelTarget && cancel.mutate(cancelTarget.id)}
        onClose={() => {
          setCancelTarget(null);
          cancel.reset();
        }}
      />
    </section>
  );
}

function BankAccountDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>{open ? <BankAccountForm onClose={onClose} /> : null}</DialogContent>
    </Dialog>
  );
}

function BankAccountForm({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [values, setValues] = useState({ bankName: '', accountNumber: '', accountHolder: '' });
  const [invalid, setInvalid] = useState<Set<string>>(new Set());

  const save = useApiMutation(
    (body: { bankName: string; accountNumber: string; accountHolder: string }, headers) =>
      unwrap(api.PUT('/v1/vendor/bank-account', { body, params: { header: headers } })),
    {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: BANK_KEY });
        toast.success(t('admin.payouts.bank.saved'));
        onClose();
      },
    },
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = VendorBankAccountUpsertSchema.safeParse(values);
    if (!parsed.success) {
      setInvalid(new Set(parsed.error.issues.map((issue) => String(issue.path[0]))));
      return;
    }
    setInvalid(new Set());
    save.mutate(parsed.data);
  }

  const field = (
    key: 'bankName' | 'accountNumber' | 'accountHolder',
    label: string,
    hint?: string,
  ) => (
    <div className="grid gap-1.5">
      <Label htmlFor={`bank-${key}`}>{label}</Label>
      <Input
        id={`bank-${key}`}
        value={values[key]}
        invalid={invalid.has(key)}
        inputMode={key === 'accountNumber' ? 'numeric' : undefined}
        autoComplete="off"
        onChange={(e) => setValues((current) => ({ ...current, [key]: e.target.value }))}
      />
      {invalid.has(key) ? (
        <p role="alert" className="text-body-s text-danger-fg">
          {t('admin.payouts.bank.invalid')}
        </p>
      ) : hint ? (
        <p className="text-body-s text-text-muted">{hint}</p>
      ) : null}
    </div>
  );

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{t('admin.payouts.bank.title')}</DialogTitle>
        <DialogDescription>{t('admin.payouts.bank.description')}</DialogDescription>
      </DialogHeader>
      {field('bankName', t('admin.payouts.bank.bankName'))}
      {field(
        'accountNumber',
        t('admin.payouts.bank.accountNumber'),
        t('admin.payouts.bank.accountNumberHint'),
      )}
      {field('accountHolder', t('admin.payouts.bank.accountHolder'))}
      {save.isError ? <ErrorAlert error={save.error} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('admin.vendor.common.cancel')}
        </Button>
        <Button type="submit" loading={save.isPending}>
          {t('admin.payouts.bank.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function WithdrawDialog({
  open,
  balance,
  onClose,
  onDone,
}: {
  open: boolean;
  balance: Money;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        {open ? <WithdrawForm balance={balance} onClose={onClose} onDone={onDone} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function WithdrawForm({
  balance,
  onClose,
  onDone,
}: {
  balance: Money;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const { t, locale } = useLocale();
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);

  const request = useApiMutation(
    (amount: Money, headers) =>
      unwrap(api.POST('/v1/vendor/withdrawals', { body: { amount }, params: { header: headers } })),
    {
      onSuccess: async () => {
        await onDone();
        toast.success(t('admin.payouts.withdraw.requested'));
        onClose();
      },
    },
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    const amount = moneyFromInput(text, balance.currency);
    if (amount === null || amount.amount <= 0 || amount.amount > balance.amount) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    request.mutate(amount);
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{t('admin.payouts.withdraw.title')}</DialogTitle>
        <DialogDescription>
          {t('admin.payouts.withdraw.description', { balance: formatMoney(balance, locale) })}
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor="withdraw-amount">{t('admin.payouts.common.amount')}</Label>
        <MoneyInput
          id="withdraw-amount"
          label={t('admin.payouts.common.amount')}
          currency={balance.currency}
          value={text}
          onChange={setText}
        />
        {invalid ? (
          <p role="alert" className="text-body-s text-danger-fg">
            {t('admin.payouts.withdraw.amountInvalid')}
          </p>
        ) : null}
      </div>
      {request.isError ? <ErrorAlert error={request.error} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('admin.vendor.common.cancel')}
        </Button>
        <Button type="submit" loading={request.isPending}>
          {t('admin.payouts.withdraw.submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}
