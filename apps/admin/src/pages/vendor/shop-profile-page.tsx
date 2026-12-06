import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  VENDOR_DESCRIPTION_MAX_LENGTH,
  VENDOR_POLICY_MAX_LENGTH,
  VendorProfileSchema,
  type UploadPurpose,
  type VendorProfile,
  type VendorProfileUpdate,
} from '@repo/core';
import { Button, Input, Textarea, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { uploadFile } from '@/lib/upload';
import { useApiMutation } from '@/lib/use-api-mutation';

const PROFILE_KEY = ['vendor', 'profile'] as const;

/** What the form does with one image: keep the stored one, remove it, or use a fresh upload. */
type ImageChange =
  | { kind: 'keep' }
  | { kind: 'remove' }
  | { kind: 'upload'; key: string; file: File };

interface ProfileForm {
  displayName: string;
  description: string;
  returnVi: string;
  returnEn: string;
  shippingVi: string;
  shippingEn: string;
  supportHours: string;
  logo: ImageChange;
  banner: ImageChange;
}

const textOrNull = (value: string): string | null => (value.trim() === '' ? null : value);

function toForm(profile: VendorProfile): ProfileForm {
  return {
    displayName: profile.displayName,
    description: profile.description ?? '',
    returnVi: profile.returnPolicy.vi ?? '',
    returnEn: profile.returnPolicy.en ?? '',
    shippingVi: profile.shippingPolicy.vi ?? '',
    shippingEn: profile.shippingPolicy.en ?? '',
    supportHours: profile.supportHours ?? '',
    logo: { kind: 'keep' },
    banner: { kind: 'keep' },
  };
}

/** Form → `PUT /v1/vendor/profile` body (omitted image key = keep, `null` = remove). */
export function toProfileUpdate(form: ProfileForm): VendorProfileUpdate {
  const key = (change: ImageChange): { value?: string | null } =>
    change.kind === 'keep' ? {} : { value: change.kind === 'remove' ? null : change.key };
  const logo = key(form.logo);
  const banner = key(form.banner);
  return {
    displayName: form.displayName.trim(),
    description: textOrNull(form.description),
    ...('value' in logo && { logoKey: logo.value }),
    ...('value' in banner && { bannerKey: banner.value }),
    returnPolicy: { vi: textOrNull(form.returnVi), en: textOrNull(form.returnEn) },
    shippingPolicy: { vi: textOrNull(form.shippingVi), en: textOrNull(form.shippingEn) },
    supportHours: textOrNull(form.supportHours),
  };
}

/**
 * Shop profile (owner only, plan 2026-11-30 T11.3): name, logo, banner, description, return /
 * shipping policies (vi + en) and support hours — what the storefront shop page shows. The URL
 * slug is fixed.
 */
export function ShopProfilePage() {
  const { t } = useLocale();
  const profile = useQuery({
    queryKey: PROFILE_KEY,
    queryFn: async () => VendorProfileSchema.parse(await unwrap(api.GET('/v1/vendor/profile'))),
  });
  return (
    <>
      <PageHeader
        title={t('admin.content.nav.shop')}
        description={t('admin.content.shop.description')}
      />
      {profile.error ? <ErrorAlert error={profile.error} /> : null}
      {profile.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.platform.common.loading')}
        </p>
      ) : null}
      {profile.data ? <ProfileEditor key={profile.data.updatedAt} profile={profile.data} /> : null}
    </>
  );
}

function ProfileEditor({ profile }: { profile: VendorProfile }) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => toForm(profile));
  const [nameError, setNameError] = useState(false);
  const set = (patch: Partial<ProfileForm>) => setForm((f) => ({ ...f, ...patch }));

  const save = useApiMutation(
    ({ logoKey, bannerKey, ...texts }: VendorProfileUpdate, headers) =>
      unwrap(
        api.PUT('/v1/vendor/profile', {
          params: { header: headers },
          // An omitted key keeps the image: never send `undefined`.
          body: {
            ...texts,
            ...(logoKey !== undefined && { logoKey }),
            ...(bannerKey !== undefined && { bannerKey }),
          },
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.content.shop.saved'));
        await queryClient.invalidateQueries({ queryKey: PROFILE_KEY });
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = form.displayName.trim();
    if (name === '' || name.length > 120) {
      setNameError(true);
      return;
    }
    setNameError(false);
    save.mutate(toProfileUpdate(form));
  };

  return (
    <form onSubmit={submit} noValidate className="flex max-w-3xl flex-col gap-6">
      <section className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-bg-elevated p-5">
        <FormField
          id="shop-name"
          label={t('admin.content.shop.displayName')}
          error={nameError ? t('admin.content.shop.nameRequired') : undefined}
        >
          <Input
            id="shop-name"
            value={form.displayName}
            onChange={(e) => set({ displayName: e.target.value })}
          />
        </FormField>
        <FormField
          id="shop-slug"
          label={t('admin.content.shop.slug')}
          hint={t('admin.content.shop.slugHint')}
        >
          <Input id="shop-slug" className="font-mono" value={profile.slug} disabled readOnly />
        </FormField>
        <ImageField
          label={t('admin.content.shop.logo')}
          hint={t('admin.content.shop.logoHint')}
          purpose="vendor-logo"
          currentUrl={profile.logoUrl}
          change={form.logo}
          onChange={(logo) => set({ logo })}
        />
        <ImageField
          label={t('admin.content.shop.banner')}
          hint={t('admin.content.shop.bannerHint')}
          purpose="vendor-banner"
          currentUrl={profile.bannerUrl}
          change={form.banner}
          onChange={(banner) => set({ banner })}
          wide
        />
        <FormField
          id="shop-description"
          label={t('admin.content.shop.descriptionLabel')}
          hint={t('admin.content.shop.tooLong', { max: VENDOR_DESCRIPTION_MAX_LENGTH })}
        >
          <Textarea
            id="shop-description"
            rows={3}
            maxLength={VENDOR_DESCRIPTION_MAX_LENGTH}
            value={form.description}
            onChange={(e) => set({ description: e.target.value })}
          />
        </FormField>
        <FormField
          id="shop-hours"
          label={t('admin.content.shop.supportHours')}
          hint={t('admin.content.shop.supportHoursHint')}
        >
          <Input
            id="shop-hours"
            maxLength={200}
            value={form.supportHours}
            onChange={(e) => set({ supportHours: e.target.value })}
          />
        </FormField>
      </section>

      <section className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-bg-elevated p-5">
        <p className="text-body-s text-text-muted">{t('admin.content.shop.policyHint')}</p>
        {(
          [
            ['returnVi', 'admin.content.shop.returnPolicyVi'],
            ['returnEn', 'admin.content.shop.returnPolicyEn'],
            ['shippingVi', 'admin.content.shop.shippingPolicyVi'],
            ['shippingEn', 'admin.content.shop.shippingPolicyEn'],
          ] as const
        ).map(([field, label]) => (
          <FormField key={field} id={`shop-${field}`} label={t(label)}>
            <Textarea
              id={`shop-${field}`}
              rows={4}
              maxLength={VENDOR_POLICY_MAX_LENGTH}
              value={form[field]}
              onChange={(e) => set({ [field]: e.target.value })}
            />
          </FormField>
        ))}
      </section>

      {save.error ? <ErrorAlert error={save.error} /> : null}
      <Button type="submit" className="self-start" loading={save.isPending}>
        {t('admin.content.shop.save')}
      </Button>
    </form>
  );
}

function ImageField({
  label,
  hint,
  purpose,
  currentUrl,
  change,
  onChange,
  wide = false,
}: {
  label: string;
  hint: string;
  purpose: UploadPurpose;
  currentUrl: string | null;
  change: ImageChange;
  onChange: (change: ImageChange) => void;
  wide?: boolean;
}) {
  const { t } = useLocale();
  const inputId = useId();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Object URL of the fresh upload's file (preview only), released when it is replaced or unmounted.
  const preview = useMemo(
    () =>
      change.kind === 'upload' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(change.file)
        : null,
    [change],
  );
  useEffect(() => (preview ? () => URL.revokeObjectURL(preview) : undefined), [preview]);

  const shown = change.kind === 'upload' ? preview : change.kind === 'remove' ? null : currentUrl;
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const key = await uploadFile(api, file, purpose);
      onChange({ kind: 'upload', key, file });
    } catch (e) {
      setError(e);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <span className="text-body-m font-medium text-text-primary">{label}</span>
      {shown ? (
        <img
          src={shown}
          alt={label}
          className={
            wide
              ? 'aspect-[4/1] w-full rounded-md object-cover'
              : 'size-20 rounded-full object-cover'
          }
        />
      ) : null}
      {change.kind === 'upload' ? (
        <p className="text-body-s text-text-muted">{change.file.name}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <label
          htmlFor={inputId}
          className="inline-flex cursor-pointer items-center rounded-md border border-border-default px-3 py-1.5 text-body-s font-medium hover:bg-bg-muted"
        >
          {uploading
            ? t('admin.content.shop.uploading')
            : shown
              ? t('admin.content.shop.replace', { label })
              : t('admin.content.shop.upload', { label })}
        </label>
        <input
          id={inputId}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          disabled={uploading}
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        {shown || change.kind === 'upload' ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onChange({ kind: 'remove' })}
          >
            {t('admin.content.shop.remove', { label })}
          </Button>
        ) : null}
      </div>
      <p className="text-caption text-text-muted">{hint}</p>
      {error ? <ErrorAlert error={error} /> : null}
    </div>
  );
}
