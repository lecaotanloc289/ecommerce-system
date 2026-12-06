import {
  SELLER_AGREEMENT_VERSION,
  VendorApplicationCreateSchema,
  type VendorApplication,
  type VendorApplicationCreate,
  type VendorApplicationMe,
} from '@repo/core';
import { fieldErrorsOf, type FieldErrors } from './form-errors';

/** What `/sell` shows for the current user. */
export type ApplicationView =
  | { kind: 'none'; history: VendorApplication[] }
  | { kind: 'pending'; application: VendorApplication; history: VendorApplication[] }
  | { kind: 'approved'; application: VendorApplication; history: VendorApplication[] }
  | { kind: 'rejected'; application: VendorApplication; history: VendorApplication[] };

/** Map `GET /v1/vendor-applications/me` to a view; `history` excludes the `latest` row. */
export function applicationView(me: VendorApplicationMe): ApplicationView {
  const latest = me.latest;
  const older = me.history.filter((a) => a.id !== latest?.id);
  if (!latest) return { kind: 'none', history: older };
  switch (latest.status) {
    case 'PENDING':
      return { kind: 'pending', application: latest, history: older };
    case 'APPROVED':
      return { kind: 'approved', application: latest, history: older };
    case 'REJECTED':
      return { kind: 'rejected', application: latest, history: older };
  }
}

/** The form can be shown when there is no application yet or the last one was rejected. */
export function canApply(view: ApplicationView): boolean {
  return view.kind === 'none' || view.kind === 'rejected';
}

export const APPLICATION_TEXT_FIELDS = [
  'displayName',
  'slug',
  'taxId',
  'nationalIdNumber',
  'bankName',
  'bankAccountNumber',
  'accountHolder',
] as const;
export const APPLICATION_FIELDS = [
  'businessLicenseKey',
  'nationalIdKey',
  ...APPLICATION_TEXT_FIELDS,
] as const;
/** `sellerAgreement` is the acceptance checkbox (decision G7), not a schema field. */
export type ApplicationField = (typeof APPLICATION_FIELDS)[number] | 'sellerAgreement';

export interface ApplicationFormValues {
  /** Proposed shop name and URL slug; the platform may change both when approving. */
  displayName: string;
  slug: string;
  taxId: string;
  nationalIdNumber: string;
  bankName: string;
  bankAccountNumber: string;
  accountHolder: string;
  /** Upload keys from presign; empty until the file is uploaded. */
  businessLicenseKey: string;
  nationalIdKey: string;
  /** "I accept the Seller Agreement" — sent as `sellerAgreementVersion` = the current version. */
  sellerAgreementAccepted: boolean;
}

export const EMPTY_APPLICATION_FORM: ApplicationFormValues = {
  displayName: '',
  slug: '',
  taxId: '',
  nationalIdNumber: '',
  bankName: '',
  bankAccountNumber: '',
  accountHolder: '',
  businessLicenseKey: '',
  nationalIdKey: '',
  sellerAgreementAccepted: false,
};

/** Slug suggested from a shop name: Vietnamese diacritics stripped, lowercase, hyphen-separated (≤ 160). */
export function suggestShopSlug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 160)
    .replace(/-+$/, '');
}

/**
 * Apply a shop-name edit. The slug follows the name while it is empty or still the suggestion for
 * the previous name; once the applicant types their own slug it is left alone.
 */
export function withShopName(
  values: ApplicationFormValues,
  displayName: string,
): ApplicationFormValues {
  const follows = values.slug === '' || values.slug === suggestShopSlug(values.displayName);
  return { ...values, displayName, ...(follows ? { slug: suggestShopSlug(displayName) } : {}) };
}

export type ApplicationValidation =
  | { ok: true; value: VendorApplicationCreate }
  | { ok: false; errors: FieldErrors<ApplicationField> };

/**
 * Validate with the core schema; the two document keys must be present and different, and the
 * Seller Agreement must be accepted (its current version is what the API records).
 */
export function validateApplication(values: ApplicationFormValues): ApplicationValidation {
  const { sellerAgreementAccepted, ...fields } = values;
  const parsed = VendorApplicationCreateSchema.safeParse({
    ...fields,
    sellerAgreementVersion: SELLER_AGREEMENT_VERSION,
  });
  const agreement: FieldErrors<ApplicationField> = sellerAgreementAccepted
    ? {}
    : { sellerAgreement: 'form.required' };
  if (!parsed.success) {
    const errors: FieldErrors<ApplicationField> = {
      ...fieldErrorsOf(parsed.error, APPLICATION_FIELDS),
      ...agreement,
    };
    // An empty slug fails the slug pattern before the length check: report it as missing.
    if (errors.slug !== undefined && values.slug === '') errors.slug = 'form.required';
    return { ok: false, errors };
  }
  if (parsed.data.businessLicenseKey === parsed.data.nationalIdKey) {
    return { ok: false, errors: { nationalIdKey: 'form.invalid', ...agreement } };
  }
  if (!sellerAgreementAccepted) return { ok: false, errors: agreement };
  return { ok: true, value: parsed.data };
}
