import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CrmAutomationSchema,
  UpdateCrmAutomationSchema,
  type CrmAutomation,
  type CrmAutomationKind,
  type UpdateCrmAutomation,
} from '@repo/core';
import { createTranslator, type MessageKey } from '@repo/i18n';
import { Button, Input, Switch, Textarea, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { CRM_KEY, CrmNav, issuesByField, textOrNull, useIsVendorOwner } from './crm-common';
import { VoucherSelect } from './voucher-select';

/**
 * C8 delay ranges per kind — mirrors `CRM_AUTOMATION_DELAY` in `server/src/crm/crm-automations.service.ts`
 * (the server re-checks and answers 422 `common.error.validation-failed {field: 'delayDays'}`).
 */
export const AUTOMATION_DELAY: Readonly<Record<CrmAutomationKind, { min: number; max: number }>> = {
  THANK_YOU: { min: 0, max: 7 },
  REVIEW_REQUEST: { min: 1, max: 30 },
  REORDER_REMINDER: { min: 7, max: 180 },
};

/** Platform default text, shown as the placeholder of an empty template. */
const DEFAULT_TEMPLATE: Readonly<Record<CrmAutomationKind, MessageKey>> = {
  THANK_YOU: 'crm.defaultTemplates.thankYou',
  REVIEW_REQUEST: 'crm.defaultTemplates.reviewRequest',
  REORDER_REMINDER: 'crm.defaultTemplates.reorderReminder',
};

const tVi = createTranslator('vi');
const tEn = createTranslator('en');

const AUTOMATIONS_KEY = [...CRM_KEY, 'automations'] as const;

/** `/vendor/crm/automations` — the three post-purchase automations. Staff read; owner saves (C13). */
export function CrmAutomationsPage() {
  const { t } = useLocale();
  const isOwner = useIsVendorOwner();
  const query = useQuery({
    queryKey: AUTOMATIONS_KEY,
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/crm/automations')).then((data) =>
        CrmAutomationSchema.array().parse(data),
      ),
  });

  return (
    <>
      <PageHeader title={t('admin.crm.nav')} description={t('admin.crm.automations.description')} />
      <CrmNav />
      {!isOwner ? (
        <p role="note" className="mb-4 text-body-s text-text-muted">
          {t('admin.crm.automations.ownerOnly')}
        </p>
      ) : null}
      {query.error ? <ErrorAlert error={query.error} /> : null}
      {query.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      ) : null}
      <div className="flex flex-col gap-6">
        {query.data?.map((automation) => (
          <AutomationCard
            key={`${automation.kind}-${automation.updatedAt}`}
            automation={automation}
            canEdit={isOwner}
          />
        ))}
      </div>
    </>
  );
}

interface AutomationForm {
  isEnabled: boolean;
  delayDays: string;
  templateVi: string;
  templateEn: string;
  couponId: string;
}

function AutomationCard({ automation, canEdit }: { automation: CrmAutomation; canEdit: boolean }) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const kind = automation.kind;
  const range = AUTOMATION_DELAY[kind];
  const name = t(`admin.crm.automations.kind.${kind}`);
  const id = `crm-automation-${kind.toLowerCase()}`;
  const [form, setForm] = useState<AutomationForm>({
    isEnabled: automation.isEnabled,
    delayDays: String(automation.delayDays),
    templateVi: automation.templateVi ?? '',
    templateEn: automation.templateEn ?? '',
    couponId: automation.couponId ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useApiMutation(
    (body: UpdateCrmAutomation, headers) =>
      unwrap(
        api.PUT('/v1/vendor/crm/automations/{kind}', {
          params: { path: { kind }, header: headers },
          body,
        }),
      ),
    {
      onSuccess: () => {
        toast.success(t('admin.crm.automations.saved'));
        return queryClient.invalidateQueries({ queryKey: AUTOMATIONS_KEY });
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const delay = /^\d+$/.test(form.delayDays.trim()) ? Number(form.delayDays) : NaN;
    const parsed = UpdateCrmAutomationSchema.safeParse({
      isEnabled: form.isEnabled,
      delayDays: delay,
      templateVi: textOrNull(form.templateVi),
      templateEn: textOrNull(form.templateEn),
      couponId: kind === 'REORDER_REMINDER' ? textOrNull(form.couponId.trim()) : null,
    });
    const next = parsed.success
      ? {}
      : issuesByField(parsed.error, locale, (field) =>
          field === 'couponId'
            ? t('admin.crm.template.couponInvalid')
            : field === 'delayDays'
              ? t('admin.crm.automations.delayInvalid', range)
              : t('admin.crm.template.tooLong', { max: 1000 }),
        );
    if (!Number.isInteger(delay) || delay < range.min || delay > range.max) {
      next['delayDays'] = t('admin.crm.automations.delayInvalid', range);
    }
    setErrors(next);
    if (parsed.success && Object.keys(next).length === 0) save.mutate(parsed.data);
  };

  return (
    <section
      aria-label={name}
      className="rounded-lg border border-border-subtle bg-bg-elevated p-4"
    >
      <form onSubmit={submit} noValidate>
        <fieldset disabled={!canEdit} className="grid gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h2 className="text-body-m font-semibold text-text-primary">{name}</h2>
              <p className="text-caption text-text-muted">
                {t(`admin.crm.automations.trigger.${kind}`, range)}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id={`${id}-enabled`}
                checked={form.isEnabled}
                disabled={!canEdit}
                aria-label={t('admin.crm.automations.enabledNamed', { name })}
                onCheckedChange={(isEnabled) => setForm({ ...form, isEnabled })}
              />
              <label htmlFor={`${id}-enabled`} className="text-body-s">
                {t('admin.crm.automations.enabled')}
              </label>
            </div>
          </div>
          <FormField
            id={`${id}-delay`}
            label={t('admin.crm.automations.delayDays')}
            error={errors['delayDays']}
          >
            <Input
              id={`${id}-delay`}
              inputMode="numeric"
              className="w-32"
              value={form.delayDays}
              onChange={(e) => setForm({ ...form, delayDays: e.target.value })}
            />
          </FormField>
          <FormField
            id={`${id}-vi`}
            label={t('admin.crm.automations.templateVi')}
            hint={t('admin.crm.template.hint')}
            error={errors['templateVi']}
          >
            <Textarea
              id={`${id}-vi`}
              rows={3}
              placeholder={tVi(DEFAULT_TEMPLATE[kind])}
              value={form.templateVi}
              onChange={(e) => setForm({ ...form, templateVi: e.target.value })}
            />
          </FormField>
          <FormField
            id={`${id}-en`}
            label={t('admin.crm.automations.templateEn')}
            error={errors['templateEn']}
          >
            <Textarea
              id={`${id}-en`}
              rows={3}
              placeholder={tEn(DEFAULT_TEMPLATE[kind])}
              value={form.templateEn}
              onChange={(e) => setForm({ ...form, templateEn: e.target.value })}
            />
          </FormField>
          {kind === 'REORDER_REMINDER' ? (
            <FormField
              id={`${id}-coupon`}
              label={t('admin.crm.template.couponId')}
              hint={t('admin.content.voucher.hint')}
              error={errors['couponId']}
            >
              <VoucherSelect
                id={`${id}-coupon`}
                value={form.couponId}
                onChange={(couponId) => setForm({ ...form, couponId })}
              />
            </FormField>
          ) : null}
          {save.error ? <ErrorAlert error={save.error} /> : null}
          {canEdit ? (
            <Button
              type="submit"
              className="self-start"
              loading={save.isPending}
              aria-label={t('admin.crm.automations.saveNamed', { name })}
            >
              {t('admin.crm.automations.save')}
            </Button>
          ) : null}
        </fieldset>
      </form>
    </section>
  );
}
