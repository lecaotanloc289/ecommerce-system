import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import {
  CRM_MAX_CAMPAIGN_AHEAD_DAYS,
  CreateCrmCampaignSchema,
  CrmCampaignPreviewSchema,
  CrmCampaignSchema,
  CustomerSegmentSchema,
  VendorProductPageSchema,
  type CreateCrmCampaign,
  type CrmCampaign,
  type CustomerSegment,
} from '@repo/core';
import { formatDateTime } from '@repo/i18n';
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
  Textarea,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { ApiError, retryTransient, unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import {
  CampaignStatusBadge,
  CRM_KEY,
  CrmNav,
  issuesByField,
  parseTagList,
  textOrNull,
  useIsVendorOwner,
} from './crm-common';
import { VoucherSelect } from './voucher-select';

const MAX_PRODUCTS = 20;
const DAY_MS = 86_400_000;

/**
 * `/vendor/crm/campaigns/new` and `/vendor/crm/campaigns/:id`: create / edit a DRAFT, preview the
 * audience + sample (writes nothing), schedule and cancel (owner only, C13), delivery stats.
 */
export function CrmCampaignPage() {
  const { id } = useParams();
  const { t } = useLocale();
  const query = useQuery({
    queryKey: [...CRM_KEY, 'campaign', id],
    enabled: id !== undefined,
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/crm/campaigns/{id}', { params: { path: { id: id ?? '' } } })).then(
        (data) => CrmCampaignSchema.parse(data),
      ),
  });

  const back = (
    <Link
      to="/vendor/crm/campaigns"
      className="mb-3 inline-flex items-center gap-1 text-body-s text-text-link hover:underline"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {t('admin.crm.campaigns.back')}
    </Link>
  );

  if (id === undefined) {
    return (
      <>
        <CrmNav />
        {back}
        <PageHeader title={t('admin.crm.campaigns.new')} />
        <CampaignForm campaign={null} />
      </>
    );
  }

  return (
    <>
      <CrmNav />
      {back}
      {query.error ? <ErrorAlert error={query.error} /> : null}
      {query.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      ) : null}
      {query.data ? <CampaignView key={query.data.status} campaign={query.data} /> : null}
    </>
  );
}

function CampaignView({ campaign }: { campaign: CrmCampaign }) {
  const { t } = useLocale();
  const isOwner = useIsVendorOwner();
  const isDraft = campaign.status === 'DRAFT';
  const canCancel = campaign.status === 'DRAFT' || campaign.status === 'SCHEDULED';

  return (
    <>
      <PageHeader
        title={t('admin.crm.campaigns.editTitle', { name: campaign.name })}
        actions={<CampaignStatusBadge status={campaign.status} />}
      />
      {!isOwner && (isDraft || canCancel) ? (
        <p role="note" className="mb-4 text-body-s text-text-muted">
          {t('admin.crm.campaigns.ownerOnly')}
        </p>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-6">
          {!isDraft ? <CampaignStats campaign={campaign} /> : null}
          <CampaignForm campaign={campaign} />
        </div>
        <div className="flex flex-col gap-6">
          {isDraft ? (
            // A saved edit changes what the preview would show: start it over.
            <PreviewPanel key={contentKey(campaign)} campaignId={campaign.id} />
          ) : null}
          {isOwner && (isDraft || canCancel) ? (
            <OwnerActions campaign={campaign} canSchedule={isDraft} canCancel={canCancel} />
          ) : null}
        </div>
      </div>
    </>
  );
}

/** Identity of a draft's saved content (the preview depends on all of it). */
function contentKey(campaign: CrmCampaign): string {
  const { name, audience, templateVi, templateEn, couponId } = campaign;
  return JSON.stringify([name, audience, templateVi, templateEn, couponId]);
}

/**
 * Schedule retries only what may succeed on a second try: the weekly campaign limit is a 429 too,
 * but a definite answer, so it is shown at once instead of after two backed-off retries.
 */
export function retrySchedule(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.errorCode === 'crm.error.campaign-limit-reached') {
    return false;
  }
  return retryTransient(failureCount, error);
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="rounded-lg border border-border-subtle bg-bg-elevated p-4"
    >
      <h2 className="mb-3 text-body-m font-semibold text-text-primary">{title}</h2>
      {children}
    </section>
  );
}

function CampaignStats({ campaign }: { campaign: CrmCampaign }) {
  const { t, locale } = useLocale();
  const date = (iso: string | null) => (iso ? formatDateTime(iso, locale) : '—');
  const rows: [string, ReactNode][] = [
    [
      t('admin.crm.campaigns.sendTime'),
      campaign.scheduledAt ? date(campaign.scheduledAt) : t('admin.crm.campaigns.sendNowLabel'),
    ],
    [t('admin.crm.campaigns.started'), date(campaign.startedAt)],
    [t('admin.crm.campaigns.completed'), date(campaign.completedAt)],
    [t('admin.crm.campaigns.cancelledAt'), date(campaign.cancelledAt)],
    [t('admin.crm.campaigns.recipients'), campaign.recipientCount],
    [t('admin.crm.campaigns.sent'), campaign.stats.sent],
    [t('admin.crm.campaigns.skipped'), campaign.stats.skipped],
    [t('admin.crm.campaigns.failed'), campaign.stats.failed],
    [t('admin.crm.campaigns.redemptions'), campaign.stats.couponRedemptions],
  ];
  return (
    <Panel title={t('admin.crm.campaigns.stats')}>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-col gap-0.5">
            <dt className="text-caption text-text-muted">{label}</dt>
            <dd className="text-body-s font-medium text-text-primary">{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

interface CampaignFormState {
  name: string;
  segments: CustomerSegment[];
  tags: string;
  productIds: string[];
  lastOrderWithinDays: string;
  templateVi: string;
  templateEn: string;
  couponId: string;
}

function toFormState(campaign: CrmCampaign | null): CampaignFormState {
  return {
    name: campaign?.name ?? '',
    segments: campaign ? [...campaign.audience.segments] : [],
    tags: campaign?.audience.tags.join(', ') ?? '',
    productIds: campaign ? [...campaign.audience.boughtProductIds] : [],
    lastOrderWithinDays: String(campaign?.audience.lastOrderWithinDays ?? ''),
    templateVi: campaign?.templateVi ?? '',
    templateEn: campaign?.templateEn ?? '',
    couponId: campaign?.couponId ?? '',
  };
}

/** Create (`campaign` null) or edit a DRAFT; any other status is shown read-only. */
function CampaignForm({ campaign }: { campaign: CrmCampaign | null }) {
  const { t, locale } = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const readOnly = campaign !== null && campaign.status !== 'DRAFT';
  const [form, setForm] = useState(() => toFormState(campaign));
  const [errors, setErrors] = useState<Record<string, string>>({});

  const products = useQuery({
    queryKey: ['vendor', 'products', 'crm-picker'],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/products', { params: { query: { limit: 100 } } })).then((data) =>
        VendorProductPageSchema.parse(data),
      ),
  });

  const save = useApiMutation(
    (body: CreateCrmCampaign, headers) =>
      campaign
        ? unwrap(
            api.PUT('/v1/vendor/crm/campaigns/{id}', {
              params: { path: { id: campaign.id }, header: headers },
              body,
            }),
          )
        : unwrap(api.POST('/v1/vendor/crm/campaigns', { params: { header: headers }, body })),
    {
      onSuccess: async (data) => {
        await queryClient.invalidateQueries({ queryKey: CRM_KEY });
        if (campaign) {
          toast.success(t('admin.crm.campaigns.saved'));
        } else {
          toast.success(t('admin.crm.campaigns.createdToast'));
          await navigate(`/vendor/crm/campaigns/${data.id}`, { replace: true });
        }
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const tags = parseTagList(form.tags);
    if (tags === null) next['tags'] = t('admin.crm.campaigns.tagsInvalid');
    const lastOrderText = form.lastOrderWithinDays.trim();
    const lastOrder = lastOrderText === '' ? null : Number(lastOrderText);
    if (lastOrder !== null && (!/^\d+$/.test(lastOrderText) || lastOrder < 1 || lastOrder > 730)) {
      next['lastOrderWithinDays'] = t('admin.crm.campaigns.lastOrderInvalid');
    }
    const parsed = CreateCrmCampaignSchema.safeParse({
      name: form.name,
      audience: {
        segments: form.segments,
        tags: tags ?? [],
        boughtProductIds: form.productIds,
        lastOrderWithinDays: lastOrder,
      },
      templateVi: form.templateVi,
      templateEn: textOrNull(form.templateEn),
      couponId: textOrNull(form.couponId.trim()),
    });
    if (!parsed.success) {
      const issues = issuesByField(parsed.error, locale, (field) =>
        field === 'couponId'
          ? t('admin.crm.template.couponInvalid')
          : field === 'name'
            ? form.name.trim() === ''
              ? t('admin.crm.template.required')
              : t('admin.crm.template.tooLong', { max: 120 })
            : field === 'templateVi' && form.templateVi.trim() === ''
              ? t('admin.crm.template.required')
              : t('admin.crm.template.tooLong', { max: 1000 }),
      );
      // Audience problems are already reported on their own fields above.
      delete issues['audience'];
      Object.assign(next, issues);
    }
    setErrors(next);
    if (parsed.success && Object.keys(next).length === 0) save.mutate(parsed.data);
  };

  const toggleSegment = (segment: CustomerSegment, checked: boolean) =>
    setForm({
      ...form,
      segments: checked
        ? CustomerSegmentSchema.options.filter((s) => s === segment || form.segments.includes(s))
        : form.segments.filter((s) => s !== segment),
    });
  const toggleProduct = (productId: string, checked: boolean) =>
    setForm({
      ...form,
      productIds: checked
        ? [...form.productIds, productId]
        : form.productIds.filter((p) => p !== productId),
    });
  const productsFull = form.productIds.length >= MAX_PRODUCTS;

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={readOnly} className="flex flex-col gap-6">
        {readOnly ? (
          <p role="note" className="text-body-s text-text-muted">
            {t('admin.crm.campaigns.readOnly')}
          </p>
        ) : null}
        <div className="rounded-lg border border-border-subtle bg-bg-elevated p-4">
          <FormField
            id="crm-campaign-name"
            label={t('admin.crm.campaigns.name')}
            error={errors['name']}
          >
            <Input
              id="crm-campaign-name"
              value={form.name}
              maxLength={120}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </FormField>
        </div>

        <Panel title={t('admin.crm.campaigns.audience')}>
          <p className="mb-3 text-caption text-text-muted">
            {t('admin.crm.campaigns.audienceHint')}
          </p>
          <div className="grid gap-4">
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-body-s font-medium">
                {t('admin.crm.campaigns.segments')}
              </legend>
              <div className="flex flex-wrap gap-4">
                {CustomerSegmentSchema.options.map((segment) => {
                  const id = `crm-campaign-segment-${segment}`;
                  return (
                    <div key={segment} className="flex items-center gap-2">
                      <Checkbox
                        id={id}
                        checked={form.segments.includes(segment)}
                        disabled={readOnly}
                        onCheckedChange={(next) => toggleSegment(segment, next === true)}
                      />
                      <Label htmlFor={id}>{t(`admin.crm.segment.${segment}`)}</Label>
                    </div>
                  );
                })}
              </div>
            </fieldset>
            <FormField
              id="crm-campaign-tags"
              label={t('admin.crm.campaigns.tags')}
              hint={t('admin.crm.campaigns.tagsHint')}
              error={errors['tags']}
            >
              <Input
                id="crm-campaign-tags"
                value={form.tags}
                onChange={(e) => setForm({ ...form, tags: e.target.value })}
              />
            </FormField>
            <FormField
              id="crm-campaign-last-order"
              label={t('admin.crm.campaigns.lastOrderWithinDays')}
              hint={t('admin.crm.campaigns.lastOrderHint')}
              error={errors['lastOrderWithinDays']}
            >
              <Input
                id="crm-campaign-last-order"
                inputMode="numeric"
                className="w-32"
                value={form.lastOrderWithinDays}
                onChange={(e) => setForm({ ...form, lastOrderWithinDays: e.target.value })}
              />
            </FormField>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-body-s font-medium">
                {t('admin.crm.campaigns.products')}
              </legend>
              {products.error ? <ErrorAlert error={products.error} /> : null}
              {products.data && products.data.items.length === 0 ? (
                <p className="text-body-s text-text-muted">{t('admin.crm.campaigns.noProducts')}</p>
              ) : null}
              {products.data && products.data.items.length > 0 ? (
                <div className="flex max-h-48 flex-col gap-2 overflow-y-auto rounded-md border border-border-subtle p-3">
                  {products.data.items.map((product) => {
                    const id = `crm-campaign-product-${product.id}`;
                    const checked = form.productIds.includes(product.id);
                    return (
                      <div key={product.id} className="flex items-center gap-2">
                        <Checkbox
                          id={id}
                          checked={checked}
                          disabled={readOnly || (!checked && productsFull)}
                          onCheckedChange={(next) => toggleProduct(product.id, next === true)}
                        />
                        <Label htmlFor={id}>{product.name}</Label>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </fieldset>
          </div>
        </Panel>

        <Panel title={t('admin.crm.campaigns.message')}>
          <div className="grid gap-4">
            <FormField
              id="crm-campaign-vi"
              label={t('admin.crm.campaigns.templateVi')}
              hint={t('admin.crm.template.hint')}
              error={errors['templateVi']}
            >
              <Textarea
                id="crm-campaign-vi"
                rows={4}
                value={form.templateVi}
                onChange={(e) => setForm({ ...form, templateVi: e.target.value })}
              />
            </FormField>
            <FormField
              id="crm-campaign-en"
              label={t('admin.crm.campaigns.templateEn')}
              hint={t('admin.crm.campaigns.templateEnHint')}
              error={errors['templateEn']}
            >
              <Textarea
                id="crm-campaign-en"
                rows={4}
                value={form.templateEn}
                onChange={(e) => setForm({ ...form, templateEn: e.target.value })}
              />
            </FormField>
            <FormField
              id="crm-campaign-coupon"
              label={t('admin.crm.template.couponId')}
              hint={t('admin.content.voucher.hint')}
              error={errors['couponId']}
            >
              <VoucherSelect
                id="crm-campaign-coupon"
                value={form.couponId}
                onChange={(couponId) => setForm({ ...form, couponId })}
              />
            </FormField>
          </div>
        </Panel>

        {save.error ? <ErrorAlert error={save.error} /> : null}
        {!readOnly ? (
          <Button type="submit" className="self-start" loading={save.isPending}>
            {campaign ? t('admin.crm.campaigns.save') : t('admin.crm.campaigns.create')}
          </Button>
        ) : null}
      </fieldset>
    </form>
  );
}

/** Audience counts + sample render of the saved draft. Staff may preview too (C13). */
function PreviewPanel({ campaignId }: { campaignId: string }) {
  const { t } = useLocale();
  // Preview writes nothing (no Idempotency-Key in its contract), so a plain mutation is enough.
  const preview = useMutation({
    retry: retryTransient,
    mutationFn: () =>
      unwrap(
        api.POST('/v1/vendor/crm/campaigns/{id}/preview', {
          params: { path: { id: campaignId } },
        }),
      ).then((data) => CrmCampaignPreviewSchema.parse(data)),
  });

  return (
    <Panel title={t('admin.crm.campaigns.previewTitle')}>
      <p className="mb-3 text-caption text-text-muted">{t('admin.crm.campaigns.savedDraftNote')}</p>
      <Button variant="secondary" loading={preview.isPending} onClick={() => preview.mutate()}>
        {t('admin.crm.campaigns.preview')}
      </Button>
      {preview.error ? <ErrorAlert className="mt-3" error={preview.error} /> : null}
      {preview.data ? (
        <div className="mt-4 flex flex-col gap-3" aria-live="polite">
          <dl className="grid grid-cols-2 gap-3">
            <div>
              <dt className="text-caption text-text-muted">{t('admin.crm.campaigns.matched')}</dt>
              <dd className="text-h6 font-semibold">{preview.data.matchedCustomers}</dd>
            </div>
            <div>
              <dt className="text-caption text-text-muted">{t('admin.crm.campaigns.eligible')}</dt>
              <dd className="text-h6 font-semibold">{preview.data.eligibleRecipients}</dd>
            </div>
          </dl>
          <p className="text-caption text-text-muted">{t('admin.crm.campaigns.previewHint')}</p>
          <div>
            <h3 className="text-caption text-text-muted">{t('admin.crm.campaigns.sampleVi')}</h3>
            <p className="whitespace-pre-wrap rounded-md bg-bg-muted p-3 text-body-s">
              {preview.data.sample.vi}
            </p>
          </div>
          <div>
            <h3 className="text-caption text-text-muted">{t('admin.crm.campaigns.sampleEn')}</h3>
            <p className="whitespace-pre-wrap rounded-md bg-bg-muted p-3 text-body-s">
              {preview.data.sample.en}
            </p>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

/** Schedule (DRAFT) and cancel (DRAFT / SCHEDULED) — owner only; the API enforces it as well. */
function OwnerActions({
  campaign,
  canSchedule,
  canCancel,
}: {
  campaign: CrmCampaign;
  canSchedule: boolean;
  canCancel: boolean;
}) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [scheduling, setScheduling] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const cancel = useApiMutation(
    (campaignId: string, headers) =>
      unwrap(
        api.POST('/v1/vendor/crm/campaigns/{id}/cancel', {
          params: { path: { id: campaignId }, header: headers },
        }),
      ),
    {
      onSuccess: () => {
        setCancelling(false);
        toast.success(t('admin.crm.campaigns.cancelled'));
        return queryClient.invalidateQueries({ queryKey: CRM_KEY });
      },
    },
  );

  return (
    <Panel title={t('admin.crm.campaigns.schedule')}>
      <div className="flex flex-wrap gap-2">
        {canSchedule ? (
          <Button onClick={() => setScheduling(true)}>{t('admin.crm.campaigns.schedule')}</Button>
        ) : null}
        {canCancel ? (
          <Button variant="destructive" onClick={() => setCancelling(true)}>
            {t('admin.crm.campaigns.cancel')}
          </Button>
        ) : null}
      </div>
      {scheduling ? (
        <ScheduleDialog campaignId={campaign.id} onClose={() => setScheduling(false)} />
      ) : null}
      <ConfirmDialog
        open={cancelling}
        title={t('admin.crm.campaigns.cancelTitle')}
        description={t('admin.crm.campaigns.cancelDescription')}
        confirmLabel={t('admin.crm.campaigns.cancel')}
        pending={cancel.isPending}
        error={cancel.error}
        onConfirm={() => cancel.mutate(campaign.id)}
        onClose={() => {
          setCancelling(false);
          cancel.reset();
        }}
      />
    </Panel>
  );
}

/** `datetime-local` value (browser time zone) → ISO instant, or `null` when unparsable. */
export function localInputToIso(value: string): string | null {
  if (value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function ScheduleDialog({ campaignId, onClose }: { campaignId: string; onClose: () => void }) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const radioName = useId();
  const [mode, setMode] = useState<'now' | 'later'>('now');
  const [sendAt, setSendAt] = useState('');
  const [invalid, setInvalid] = useState(false);

  const schedule = useApiMutation(
    (scheduledAt: string | null, headers) =>
      unwrap(
        api.POST('/v1/vendor/crm/campaigns/{id}/schedule', {
          params: { path: { id: campaignId }, header: headers },
          body: { scheduledAt },
        }),
      ),
    {
      retry: retrySchedule,
      onSuccess: () => {
        toast.success(t('admin.crm.campaigns.scheduled'));
        onClose();
        return queryClient.invalidateQueries({ queryKey: CRM_KEY });
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (mode === 'now') {
      setInvalid(false);
      schedule.mutate(null);
      return;
    }
    const iso = localInputToIso(sendAt);
    const at = iso ? Date.parse(iso) : NaN;
    const now = Date.now();
    const ok = iso !== null && at > now && at <= now + CRM_MAX_CAMPAIGN_AHEAD_DAYS * DAY_MS;
    setInvalid(!ok);
    if (ok) schedule.mutate(iso);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t('admin.crm.campaigns.scheduleTitle')}</DialogTitle>
            <DialogDescription>{t('admin.crm.campaigns.scheduleDescription')}</DialogDescription>
          </DialogHeader>
          <div
            role="radiogroup"
            aria-label={t('admin.crm.campaigns.sendTime')}
            className="grid gap-2"
          >
            <label className="flex items-center gap-2 text-body-s">
              <input
                type="radio"
                name={radioName}
                checked={mode === 'now'}
                onChange={() => setMode('now')}
              />
              {t('admin.crm.campaigns.sendNow')}
            </label>
            <label className="flex items-center gap-2 text-body-s">
              <input
                type="radio"
                name={radioName}
                checked={mode === 'later'}
                onChange={() => setMode('later')}
              />
              {t('admin.crm.campaigns.sendLater')}
            </label>
          </div>
          {mode === 'later' ? (
            <FormField
              id="crm-campaign-send-at"
              label={t('admin.crm.campaigns.sendAt')}
              error={invalid ? t('admin.crm.campaigns.sendAtInvalid') : undefined}
            >
              <Input
                id="crm-campaign-send-at"
                type="datetime-local"
                value={sendAt}
                onChange={(e) => setSendAt(e.target.value)}
              />
            </FormField>
          ) : null}
          {schedule.error ? <ErrorAlert error={schedule.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.vendor.common.cancel')}
            </Button>
            <Button type="submit" loading={schedule.isPending}>
              {t('admin.crm.campaigns.schedule')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
