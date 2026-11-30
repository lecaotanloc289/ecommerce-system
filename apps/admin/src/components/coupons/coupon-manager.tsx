import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CouponStatusSchema,
  type CouponAdmin,
  type CouponAdminPage,
  type CouponDetail,
  type CouponInput,
  type CouponStatus,
  type Currency,
} from '@repo/core';
import { formatDate, formatDateTime, formatMoney } from '@repo/i18n';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Switch,
  inputVariants,
  cn,
  toast,
  type BadgeProps,
} from '@repo/ui';
import { CursorTable, type Column } from '@/components/cursor-table';
import { ErrorAlert } from '@/components/error-alert';
import { FilterBar, FilterSelect, SearchForm } from '@/components/filter-bar';
import { FormField } from '@/components/form-field';
import { MoneyInput } from '@/components/money-input';
import { useLocale, type MessageKey } from '@/i18n/use-locale';
import { bpsToPercent } from '@/lib/bps';
import {
  couponFormToInput,
  couponToForm,
  emptyCouponForm,
  type CouponFormErrors,
  type CouponFormState,
} from '@/lib/coupon-form';
import type { IdempotencyHeaders } from '@/lib/use-api-mutation';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';

/** The coupon endpoints of one owner (platform console or vendor portal), typed by the page. */
export interface CouponApi {
  list(query: { status?: CouponStatus; q?: string; cursor?: string }): Promise<CouponAdminPage>;
  detail(id: string): Promise<CouponDetail>;
  create(body: CouponInput, headers: IdempotencyHeaders): Promise<CouponAdmin>;
  update(id: string, body: CouponInput, headers: IdempotencyHeaders): Promise<CouponAdmin>;
  setActive(id: string, isActive: boolean, headers: IdempotencyHeaders): Promise<CouponAdmin>;
}

const STATUS_TONE: Readonly<Record<CouponStatus, NonNullable<BadgeProps['variant']>>> = {
  ACTIVE: 'success',
  SCHEDULED: 'info',
  EXPIRED: 'neutral',
  DISABLED: 'neutral',
};

/** `10%` or the formatted amount. */
export function useDiscountLabel(): (coupon: CouponAdmin) => string {
  const { locale } = useLocale();
  return (coupon) =>
    coupon.discountType === 'PERCENT'
      ? `${bpsToPercent(coupon.discountBps)}%`
      : formatMoney(coupon.discount, locale);
}

/**
 * Voucher list + create / edit dialog + on / off + usage (plan 2026-11-30 T11.3). `canEdit`
 * hides the write controls (platform staff, vendor staff); the API enforces it too.
 */
export function CouponManager({
  api,
  queryKey,
  canEdit,
  currencies,
  defaultCurrency,
  readOnlyNote,
}: {
  api: CouponApi;
  queryKey: readonly unknown[];
  canEdit: boolean;
  /** Currencies the form offers (vendor: the shop currency only). */
  currencies: readonly Currency[];
  defaultCurrency: Currency;
  readOnlyNote: string;
}) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const discountLabel = useDiscountLabel();
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<CouponAdmin | 'new' | null>(null);
  const [statsFor, setStatsFor] = useState<CouponAdmin | null>(null);
  const parsedStatus = CouponStatusSchema.safeParse(status).data;

  const list = useCursorList<CouponAdmin>([...queryKey, 'list', parsedStatus, q], (cursor) =>
    api.list({
      ...(parsedStatus && { status: parsedStatus }),
      ...(q && { q }),
      ...(cursor && { cursor }),
    }),
  );
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const toggle = useApiMutation(
    (v: { id: string; isActive: boolean }, headers) => api.setActive(v.id, v.isActive, headers),
    {
      onSuccess: async (coupon) => {
        toast.success(
          t(
            coupon.isActive
              ? 'admin.content.coupons.switchedOn'
              : 'admin.content.coupons.switchedOff',
          ),
        );
        await refresh();
      },
    },
  );

  const columns: Column<CouponAdmin>[] = [
    {
      header: t('admin.content.coupons.code'),
      cell: (c) => <span className="font-mono font-medium">{c.code}</span>,
    },
    { header: t('admin.content.coupons.discount'), cell: (c) => discountLabel(c) },
    {
      header: t('admin.content.coupons.minSpend'),
      cell: (c) => (c.minSpend ? formatMoney(c.minSpend, locale) : t('admin.platform.common.none')),
    },
    {
      header: t('admin.content.coupons.window'),
      cell: (c) => `${formatDate(c.startsAt, locale)} → ${formatDate(c.endsAt, locale)}`,
    },
    {
      header: t('admin.content.coupons.usage'),
      cell: (c) =>
        c.maxRedemptions === null
          ? String(c.redemptionCount)
          : t('admin.content.coupons.usageOf', { used: c.redemptionCount, max: c.maxRedemptions }),
    },
    {
      header: t('admin.content.coupons.status'),
      cell: (c) => (
        <Badge variant={STATUS_TONE[c.status]}>
          {t(`admin.content.coupons.statusLabel.${c.status}`)}
        </Badge>
      ),
    },
    {
      header: t('admin.platform.common.details'),
      cell: (c) => (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('admin.content.coupons.statsFor', { code: c.code })}
            onClick={() => setStatsFor(c)}
          >
            {t('admin.content.coupons.stats')}
          </Button>
          {canEdit ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                aria-label={t('admin.content.coupons.editFor', { code: c.code })}
                onClick={() => setEditing(c)}
              >
                {t('admin.content.coupons.edit')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                loading={toggle.isPending && toggle.variables.id === c.id}
                onClick={() => toggle.mutate({ id: c.id, isActive: !c.isActive })}
              >
                {t(
                  c.isActive
                    ? 'admin.content.coupons.deactivate'
                    : 'admin.content.coupons.activate',
                )}
              </Button>
            </>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <>
      <FilterBar>
        <FilterSelect
          label={t('admin.content.coupons.status')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('admin.platform.common.allStatuses')}</option>
          {CouponStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.content.coupons.statusLabel.${value}`)}
            </option>
          ))}
        </FilterSelect>
        <SearchForm
          value={q}
          onSearch={setQ}
          placeholder={t('admin.content.coupons.searchPlaceholder')}
        />
        {canEdit ? (
          <Button className="self-end" onClick={() => setEditing('new')}>
            {t('admin.content.coupons.add')}
          </Button>
        ) : null}
      </FilterBar>
      {!canEdit ? <p className="mb-3 text-body-s text-text-muted">{readOnlyNote}</p> : null}
      {toggle.isError ? <ErrorAlert error={toggle.error} className="mb-3" /> : null}
      <CursorTable
        list={list}
        columns={columns}
        rowKey={(c) => c.id}
        caption={t('admin.content.nav.coupons')}
      />
      {editing ? (
        <CouponDialog
          key={editing === 'new' ? 'new' : editing.id}
          api={api}
          coupon={editing === 'new' ? null : editing}
          currencies={currencies}
          defaultCurrency={defaultCurrency}
          onSaved={refresh}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {statsFor ? (
        <CouponStatsDialog api={api} coupon={statsFor} onClose={() => setStatsFor(null)} />
      ) : null}
    </>
  );
}

const ERROR_KEYS: Readonly<
  Record<NonNullable<CouponFormErrors[keyof CouponFormErrors]>, MessageKey>
> = {
  code: 'admin.content.coupons.errors.code',
  percent: 'admin.content.coupons.errors.percent',
  amount: 'admin.content.coupons.errors.amount',
  minSpend: 'admin.content.coupons.errors.minSpend',
  limit: 'admin.content.coupons.errors.limit',
  belowUsed: 'admin.content.coupons.errors.belowUsed',
  date: 'admin.content.coupons.errors.date',
  window: 'admin.content.coupons.errors.window',
};

function CouponDialog({
  api,
  coupon,
  currencies,
  defaultCurrency,
  onSaved,
  onClose,
}: {
  api: CouponApi;
  coupon: CouponAdmin | null;
  currencies: readonly Currency[];
  defaultCurrency: Currency;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [form, setForm] = useState<CouponFormState>(() =>
    coupon ? couponToForm(coupon, defaultCurrency) : emptyCouponForm(defaultCurrency),
  );
  const [errors, setErrors] = useState<CouponFormErrors>({});
  const frozen = coupon !== null && coupon.redemptionCount > 0;
  const offered = currencies.includes(form.currency) ? currencies : [...currencies, form.currency];

  const save = useApiMutation(
    (body: CouponInput, headers) =>
      coupon ? api.update(coupon.id, body, headers) : api.create(body, headers),
    {
      onSuccess: async () => {
        toast.success(t(coupon ? 'admin.content.coupons.saved' : 'admin.content.coupons.created'));
        await onSaved();
        onClose();
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const result = couponFormToInput(form);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    save.mutate(result.body);
  };
  const error = (field: keyof CouponFormErrors) => {
    const key = errors[field];
    return key ? t(ERROR_KEYS[key]) : undefined;
  };
  const set = (patch: Partial<CouponFormState>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto">
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>
              {coupon
                ? t('admin.content.coupons.editTitle', { code: coupon.code })
                : t('admin.content.coupons.createTitle')}
            </DialogTitle>
            <DialogDescription>
              {frozen
                ? t('admin.content.coupons.usedNote', { count: coupon.redemptionCount })
                : t('admin.content.coupons.codeHint')}
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 grid gap-4 sm:grid-cols-2">
            <FormField
              id="coupon-code"
              label={t('admin.content.coupons.code')}
              error={error('code')}
            >
              <Input
                id="coupon-code"
                className="font-mono uppercase"
                value={form.code}
                disabled={frozen}
                onChange={(e) => set({ code: e.target.value })}
              />
            </FormField>
            <FormField id="coupon-type" label={t('admin.content.coupons.type')}>
              <select
                id="coupon-type"
                className={cn(inputVariants({ size: 'md' }))}
                value={form.discountType}
                disabled={frozen}
                onChange={(e) =>
                  set({ discountType: e.target.value === 'FIXED' ? 'FIXED' : 'PERCENT', value: '' })
                }
              >
                <option value="PERCENT">{t('admin.content.coupons.percent')}</option>
                <option value="FIXED">{t('admin.content.coupons.fixed')}</option>
              </select>
            </FormField>
            <FormField id="coupon-currency" label={t('admin.content.coupons.currency')}>
              <select
                id="coupon-currency"
                className={cn(inputVariants({ size: 'md' }))}
                value={form.currency}
                disabled={frozen || offered.length < 2}
                onChange={(e) => {
                  const next = offered.find((c) => c === e.target.value);
                  if (next) set({ currency: next });
                }}
              >
                {offered.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField
              id="coupon-value"
              label={
                form.discountType === 'PERCENT'
                  ? t('admin.content.coupons.percentLabel')
                  : t('admin.content.coupons.amountLabel')
              }
              error={error('value')}
            >
              {form.discountType === 'PERCENT' ? (
                <Input
                  id="coupon-value"
                  inputMode="decimal"
                  value={form.value}
                  disabled={frozen}
                  onChange={(e) => set({ value: e.target.value })}
                />
              ) : (
                <MoneyInput
                  id="coupon-value"
                  label={t('admin.content.coupons.amountLabel')}
                  currency={form.currency}
                  value={form.value}
                  disabled={frozen}
                  onChange={(value) => set({ value })}
                />
              )}
            </FormField>
            <FormField
              id="coupon-min-spend"
              label={t('admin.content.coupons.minSpendLabel')}
              error={error('minSpend')}
            >
              <MoneyInput
                id="coupon-min-spend"
                label={t('admin.content.coupons.minSpendLabel')}
                currency={form.currency}
                value={form.minSpend}
                disabled={frozen}
                onChange={(minSpend) => set({ minSpend })}
              />
            </FormField>
            <FormField
              id="coupon-max"
              label={t('admin.content.coupons.maxRedemptions')}
              hint={t('admin.content.coupons.limitHint')}
              error={error('maxRedemptions')}
            >
              <Input
                id="coupon-max"
                inputMode="numeric"
                value={form.maxRedemptions}
                onChange={(e) => set({ maxRedemptions: e.target.value })}
              />
            </FormField>
            <FormField
              id="coupon-per-user"
              label={t('admin.content.coupons.perUserLimit')}
              hint={t('admin.content.coupons.limitHint')}
              error={error('perUserLimit')}
            >
              <Input
                id="coupon-per-user"
                inputMode="numeric"
                value={form.perUserLimit}
                onChange={(e) => set({ perUserLimit: e.target.value })}
              />
            </FormField>
            <FormField
              id="coupon-starts"
              label={t('admin.content.coupons.startsAt')}
              error={error('startsAt')}
            >
              <Input
                id="coupon-starts"
                type="datetime-local"
                value={form.startsAt}
                disabled={frozen}
                onChange={(e) => set({ startsAt: e.target.value })}
              />
            </FormField>
            <FormField
              id="coupon-ends"
              label={t('admin.content.coupons.endsAt')}
              error={error('endsAt')}
            >
              <Input
                id="coupon-ends"
                type="datetime-local"
                value={form.endsAt}
                onChange={(e) => set({ endsAt: e.target.value })}
              />
            </FormField>
            <div className="flex items-center gap-3 sm:col-span-2">
              <Switch
                id="coupon-active"
                checked={form.isActive}
                onCheckedChange={(isActive) => set({ isActive })}
              />
              <Label htmlFor="coupon-active">{t('admin.content.coupons.active')}</Label>
            </div>
          </div>
          {save.error ? <ErrorAlert error={save.error} className="mb-3" /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.platform.common.cancel')}
            </Button>
            <Button type="submit" loading={save.isPending}>
              {t('admin.content.coupons.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CouponStatsDialog({
  api,
  coupon,
  onClose,
}: {
  api: CouponApi;
  coupon: CouponAdmin;
  onClose: () => void;
}) {
  const { t, locale } = useLocale();
  const detail = useQuery({
    queryKey: ['coupon-stats', coupon.id],
    queryFn: () => api.detail(coupon.id),
    gcTime: 0,
  });
  const stats = detail.data?.stats;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('admin.content.coupons.statsFor', { code: coupon.code })}</DialogTitle>
          <DialogDescription>{t('admin.content.coupons.statsNote')}</DialogDescription>
        </DialogHeader>
        {detail.error ? <ErrorAlert error={detail.error} /> : null}
        {stats ? (
          <dl className="grid grid-cols-2 gap-3 text-body-m">
            <dt className="text-text-muted">{t('admin.content.coupons.statsUses')}</dt>
            <dd className="font-medium">{stats.redemptionCount}</dd>
            <dt className="text-text-muted">{t('admin.content.coupons.statsCustomers')}</dt>
            <dd className="font-medium">{stats.customerCount}</dd>
            <dt className="text-text-muted">{t('admin.content.coupons.statsDiscount')}</dt>
            <dd className="font-medium">
              {stats.discountTotals.length === 0
                ? t('admin.platform.common.none')
                : stats.discountTotals.map((m) => formatMoney(m, locale)).join(' · ')}
            </dd>
            <dt className="text-text-muted">{t('admin.content.coupons.statsLast')}</dt>
            <dd className="font-medium">
              {stats.lastRedeemedAt
                ? formatDateTime(stats.lastRedeemedAt, locale)
                : t('admin.content.coupons.never')}
            </dd>
          </dl>
        ) : !detail.error ? (
          <p role="status" className="text-body-s text-text-muted">
            {t('admin.platform.common.loading')}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t('admin.platform.common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
