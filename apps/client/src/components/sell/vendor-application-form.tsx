'use client';

import * as React from 'react';
import { Alert, AlertDescription, Button, Checkbox } from '@repo/ui';
import { Link } from '@/i18n/navigation';
import { submitVendorApplication } from '@/lib/api/account';
import { describeError, errorCodeOfThrown } from '@/lib/api/error-message';
import type { FieldErrors } from '@/lib/form-errors';
import { newIdempotencyKey } from '@/lib/idempotency';
import { LEGAL_PAGES } from '@/lib/legal';
import {
  EMPTY_APPLICATION_FORM,
  validateApplication,
  withShopName,
  type ApplicationField,
  type ApplicationFormValues,
} from '@/lib/vendor-application';
import { useLocale } from '@/i18n/use-locale';
import { TextField } from '../common/text-field';
import { KycFileField } from './kyc-file-field';

/**
 * Seller application (`POST /v1/vendor-applications`): the proposed shop name + URL slug (the slug
 * is suggested from the name until the applicant edits it), two KYC documents uploaded through
 * presigned URLs, tax / national ID numbers and bank details, validated with the core schema, plus
 * acceptance of the Seller Agreement (its current version is recorded with the application).
 * `onSubmitted` fires after the API stored it (also when one was already pending, so the
 * parent re-reads the real status).
 */
export function VendorApplicationForm({ onSubmitted }: { onSubmitted: () => void }) {
  const { locale, t } = useLocale();
  const [values, setValues] = React.useState<ApplicationFormValues>(EMPTY_APPLICATION_FORM);
  const [errors, setErrors] = React.useState<FieldErrors<ApplicationField>>({});
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // One key per user action: retrying the same submit replays the first response.
  const keyRef = React.useRef<string | null>(null);

  const set = (
    field: Exclude<keyof ApplicationFormValues, 'sellerAgreementAccepted'>,
    value: string,
  ) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    keyRef.current = null;
  };

  const text = (
    field: 'taxId' | 'nationalIdNumber' | 'bankName' | 'bankAccountNumber' | 'accountHolder',
    label: Parameters<typeof t>[0],
    extra?: { inputMode?: 'numeric' | 'text'; autoComplete?: string },
  ) => (
    <TextField
      name={field}
      label={t(label)}
      value={values[field]}
      error={errors[field]}
      onChange={(e) => set(field, e.target.value)}
      {...extra}
    />
  );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setServerError(null);
    const checked = validateApplication(values);
    if (!checked.ok) {
      setErrors(checked.errors);
      if (checked.errors.nationalIdKey === 'form.invalid' && values.nationalIdKey) {
        setServerError(t('sell.sameFile'));
      }
      return;
    }
    setErrors({});
    setBusy(true);
    keyRef.current ??= newIdempotencyKey();
    try {
      await submitVendorApplication(checked.value, keyRef.current);
      onSubmitted();
    } catch (error) {
      const code = errorCodeOfThrown(error);
      if (code === 'vendor.error.application-already-pending') {
        // Another tab / an earlier submit got through: show the real status.
        onSubmitted();
        return;
      }
      setServerError(
        code === 'common.error.conflict' ? t('sell.alreadyVendor') : describeError(locale, error),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-5">
      <p className="text-body-s text-text-muted">{t('sell.kycNote')}</p>
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          name="displayName"
          label={t('sell.shopName')}
          value={values.displayName}
          error={errors.displayName}
          maxLength={120}
          autoComplete="organization"
          onChange={(e) => {
            const name = e.target.value;
            setValues((prev) => withShopName(prev, name));
            keyRef.current = null;
          }}
        />
        <TextField
          name="slug"
          label={t('sell.shopSlug')}
          value={values.slug}
          error={errors.slug}
          hint={t('sell.shopSlugHint')}
          maxLength={160}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => set('slug', e.target.value)}
        />
        <KycFileField
          label={t('sell.businessLicense')}
          error={errors.businessLicenseKey}
          onKey={(key) => set('businessLicenseKey', key)}
        />
        <KycFileField
          label={t('sell.nationalIdFile')}
          error={errors.nationalIdKey}
          onKey={(key) => set('nationalIdKey', key)}
        />
        {text('taxId', 'sell.taxId')}
        {text('nationalIdNumber', 'sell.nationalIdNumber')}
        {text('bankName', 'sell.bankName')}
        {text('bankAccountNumber', 'sell.bankAccountNumber', { inputMode: 'numeric' })}
        {text('accountHolder', 'sell.accountHolder', { autoComplete: 'name' })}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="sellerAgreement" className="flex cursor-pointer items-start gap-3">
          <Checkbox
            id="sellerAgreement"
            className="mt-0.5"
            checked={values.sellerAgreementAccepted}
            aria-invalid={errors.sellerAgreement !== undefined}
            aria-describedby="sellerAgreementHint"
            onCheckedChange={(checked) => {
              setValues((prev) => ({ ...prev, sellerAgreementAccepted: checked === true }));
              keyRef.current = null;
            }}
          />
          <span className="text-body-m text-text-primary">{t('sell.sellerAgreement')}</span>
        </label>
        <p id="sellerAgreementHint" className="pl-7 text-body-s">
          <Link
            href={LEGAL_PAGES.sellerAgreement}
            target="_blank"
            rel="noopener"
            className="text-brand-text underline"
          >
            {t('sell.sellerAgreementLink')}
          </Link>
          {errors.sellerAgreement ? (
            <span role="alert" className="block text-danger-fg">
              {t('sell.sellerAgreementRequired')}
            </span>
          ) : null}
        </p>
      </div>
      {serverError ? (
        <Alert variant="danger">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      ) : null}
      <div>
        <Button type="submit" size="lg" loading={busy}>
          {busy ? t('sell.submitting') : t('sell.submit')}
        </Button>
      </div>
    </form>
  );
}
