import { useMemo, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PlatformCategoryCreateSchema,
  PlatformCategoryListSchema,
  PlatformCategoryMoveSchema,
  PlatformCategorySchema,
  SlugSchema,
  type PlatformCategory,
  type PlatformCategoryCreate,
  type PlatformCategoryMove,
  type PlatformCategoryUpdate,
} from '@repo/core';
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
  inputVariants,
  toast,
} from '@repo/ui';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { api, useCurrentUser } from '@/auth/session';
import { hasAnyRole, PLATFORM_ADMIN_ROLES } from '@/auth/roles';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { ApiError, toApiError, unwrap } from '@/lib/api-error';
import { bpsToPercent, percentToBps } from '@/lib/bps';
import { suggestSlug as slugify } from '@/lib/slug';
import { useApiMutation } from '@/lib/use-api-mutation';

const CATEGORIES_KEY = ['platform', 'categories'] as const;

export interface CategoryRow {
  category: PlatformCategory;
  depth: number;
  /** Siblings (same parent) in display order, this one included. */
  siblings: readonly PlatformCategory[];
}

/** The API list (parents first, siblings ordered) → rows with depth and siblings. */
export function toCategoryRows(items: readonly PlatformCategory[]): CategoryRow[] {
  const byId = new Map(items.map((c) => [c.id, c]));
  const depthOf = (c: PlatformCategory): number => {
    let depth = 0;
    const seen = new Set<string>();
    for (let p = c.parentId; p !== null && !seen.has(p); p = byId.get(p)?.parentId ?? null) {
      seen.add(p);
      depth += 1;
    }
    return depth;
  };
  return items.map((category) => ({
    category,
    depth: depthOf(category),
    siblings: items.filter((c) => c.parentId === category.parentId),
  }));
}

/** Ids of `id` and every descendant (cannot become its parent). */
export function subtreeIds(items: readonly PlatformCategory[], id: string): Set<string> {
  const ids = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of items) {
      if (c.parentId !== null && ids.has(c.parentId) && !ids.has(c.id)) {
        ids.add(c.id);
        grew = true;
      }
    }
  }
  return ids;
}

function useCategoryName(): (c: PlatformCategory) => string {
  const { t, locale } = useLocale();
  return (c) => {
    const text =
      locale === 'en'
        ? (c.translations.en ?? c.translations.vi)
        : (c.translations.vi ?? c.translations.en);
    return text?.name ?? t('admin.content.categories.untranslated');
  };
}

/**
 * Category tree of the storefront (plan 2026-11-30 T11.3): create, edit vi / en texts and the
 * commission override, reorder / re-parent, archive / restore, delete when empty. Staff read;
 * admins write (the API enforces both).
 */
export function CategoriesPage() {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const canEdit = hasAnyRole(useCurrentUser().roles, PLATFORM_ADMIN_ROLES);
  const nameOf = useCategoryName();
  const { locale } = useLocale();
  /** The name in the other storefront language, under the main one. */
  const otherName = (c: PlatformCategory): string =>
    (locale === 'en' ? c.translations.vi?.name : c.translations.en?.name) ?? '';
  const [form, setForm] = useState<{
    category: PlatformCategory | null;
    parentId: string | null;
  } | null>(null);
  const [moving, setMoving] = useState<PlatformCategory | null>(null);
  const [deleting, setDeleting] = useState<PlatformCategory | null>(null);

  const query = useQuery({
    queryKey: CATEGORIES_KEY,
    queryFn: async () =>
      PlatformCategoryListSchema.parse(await unwrap(api.GET('/v1/platform/categories'))).items,
  });
  const items = useMemo(() => query.data ?? [], [query.data]);
  const rows = useMemo(() => toCategoryRows(items), [items]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: CATEGORIES_KEY });

  const move = useApiMutation(
    (v: { id: string; body: PlatformCategoryMove }, headers) =>
      unwrap(
        api.POST('/v1/platform/categories/{id}/move', {
          params: { path: { id: v.id }, header: headers },
          body: v.body,
        }),
      ),
    { onSuccess: refresh },
  );
  const archive = useApiMutation(
    (v: { id: string; archived: boolean }, headers) =>
      unwrap(
        v.archived
          ? api.POST('/v1/platform/categories/{id}/archive', {
              params: { path: { id: v.id }, header: headers },
            })
          : api.POST('/v1/platform/categories/{id}/restore', {
              params: { path: { id: v.id }, header: headers },
            }),
      ),
    {
      onSuccess: async (_data, v) => {
        toast.success(
          t(
            v.archived
              ? 'admin.content.categories.archivedToast'
              : 'admin.content.categories.restoredToast',
          ),
        );
        await refresh();
      },
    },
  );
  const remove = useApiMutation(
    async (id: string, headers) => {
      const { error, response } = await api.DELETE('/v1/platform/categories/{id}', {
        params: { path: { id }, header: headers },
      });
      if (!response.ok) throw toApiError(response.status, error);
    },
    {
      onSuccess: async () => {
        toast.success(t('admin.content.categories.deletedToast'));
        setDeleting(null);
        await refresh();
      },
    },
  );
  const actionError = move.error ?? archive.error;

  return (
    <>
      <PageHeader
        title={t('admin.content.nav.categories')}
        description={t('admin.content.categories.description')}
        actions={
          canEdit ? (
            <Button onClick={() => setForm({ category: null, parentId: null })}>
              {t('admin.content.categories.add')}
            </Button>
          ) : null
        }
      />
      {!canEdit ? (
        <p className="mb-3 text-body-s text-text-muted">{t('admin.content.categories.readOnly')}</p>
      ) : null}
      {query.error ? <ErrorAlert error={query.error} /> : null}
      {actionError ? <ErrorAlert error={actionError} className="mb-3" /> : null}
      {query.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.platform.common.loading')}
        </p>
      ) : null}
      {query.data && rows.length === 0 ? (
        <p className="rounded-lg border border-border-subtle bg-bg-elevated px-6 py-12 text-center text-body-s text-text-muted">
          {t('admin.content.categories.empty')}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated">
          <Table aria-label={t('admin.content.nav.categories')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('admin.content.categories.name')}</TableHead>
                <TableHead>{t('admin.content.categories.slug')}</TableHead>
                <TableHead>{t('admin.content.categories.commission')}</TableHead>
                <TableHead>{t('admin.content.categories.products')}</TableHead>
                <TableHead>{t('admin.content.categories.status')}</TableHead>
                {canEdit ? <TableHead>{t('admin.platform.common.details')}</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ category, depth, siblings }) => {
                const name = nameOf(category);
                const index = siblings.findIndex((s) => s.id === category.id);
                const archived = category.archivedAt !== null;
                return (
                  <TableRow key={category.id}>
                    <TableCell>
                      <div className="flex flex-col" style={{ paddingLeft: `${depth * 20}px` }}>
                        <span className={cn('font-medium', archived && 'text-text-muted')}>
                          {name}
                        </span>
                        <span className="text-body-s text-text-muted">{otherName(category)}</span>
                      </div>
                    </TableCell>
                    <TableCell className="font-mono text-body-s">
                      {[category.translations.vi?.slug, category.translations.en?.slug]
                        .filter(Boolean)
                        .join(' · ')}
                    </TableCell>
                    <TableCell>
                      {category.commissionBpsOverride === null
                        ? t('admin.content.categories.defaultCommission')
                        : `${bpsToPercent(category.commissionBpsOverride)}%`}
                    </TableCell>
                    <TableCell>{category.productCount}</TableCell>
                    <TableCell>
                      <Badge variant={archived ? 'neutral' : 'success'}>
                        {t(
                          archived
                            ? 'admin.content.categories.archived'
                            : 'admin.content.categories.live',
                        )}
                      </Badge>
                    </TableCell>
                    {canEdit ? (
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('admin.content.categories.moveUp', { name })}
                            disabled={index <= 0 || move.isPending}
                            onClick={() =>
                              move.mutate({
                                id: category.id,
                                body: { parentId: category.parentId, position: index - 1 },
                              })
                            }
                          >
                            <ArrowUp className="size-4" aria-hidden />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('admin.content.categories.moveDown', { name })}
                            disabled={index >= siblings.length - 1 || move.isPending}
                            onClick={() =>
                              move.mutate({
                                id: category.id,
                                body: { parentId: category.parentId, position: index + 1 },
                              })
                            }
                          >
                            <ArrowDown className="size-4" aria-hidden />
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={t('admin.content.categories.editFor', { name })}
                            onClick={() => setForm({ category, parentId: category.parentId })}
                          >
                            {t('admin.content.categories.edit')}
                          </Button>
                          {!archived ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={t('admin.content.categories.addChildFor', { name })}
                              onClick={() => setForm({ category: null, parentId: category.id })}
                            >
                              {t('admin.content.categories.addChild')}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={t('admin.content.categories.moveFor', { name })}
                            onClick={() => setMoving(category)}
                          >
                            {t('admin.content.categories.move')}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={t(
                              archived
                                ? 'admin.content.categories.restoreFor'
                                : 'admin.content.categories.archiveFor',
                              { name },
                            )}
                            loading={archive.isPending && archive.variables.id === category.id}
                            onClick={() => archive.mutate({ id: category.id, archived: !archived })}
                          >
                            {t(
                              archived
                                ? 'admin.content.categories.restore'
                                : 'admin.content.categories.archive',
                            )}
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            aria-label={t('admin.content.categories.deleteFor', { name })}
                            onClick={() => setDeleting(category)}
                          >
                            {t('admin.content.categories.delete')}
                          </Button>
                        </div>
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {form ? (
        <CategoryFormDialog
          key={form.category?.id ?? `new-${form.parentId ?? 'root'}`}
          category={form.category}
          parent={items.find((c) => c.id === form.parentId) ?? null}
          onSaved={refresh}
          onClose={() => setForm(null)}
        />
      ) : null}
      {moving ? (
        <MoveDialog
          key={moving.id}
          category={moving}
          items={items}
          onSaved={refresh}
          onClose={() => setMoving(null)}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title={t('admin.content.categories.deleteTitle')}
        description={t('admin.content.categories.deleteDescription', {
          name: deleting ? nameOf(deleting) : '',
        })}
        confirmLabel={t('admin.content.categories.delete')}
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        onClose={() => {
          setDeleting(null);
          remove.reset();
        }}
      />
    </>
  );
}

interface CategoryFormState {
  viName: string;
  viSlug: string;
  enName: string;
  enSlug: string;
  commission: string;
}

function CategoryFormDialog({
  category,
  parent,
  onSaved,
  onClose,
}: {
  category: PlatformCategory | null;
  parent: PlatformCategory | null;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const nameOf = useCategoryName();
  const [form, setForm] = useState<CategoryFormState>(() => ({
    viName: category?.translations.vi?.name ?? '',
    viSlug: category?.translations.vi?.slug ?? '',
    enName: category?.translations.en?.name ?? '',
    enSlug: category?.translations.en?.slug ?? '',
    commission:
      category?.commissionBpsOverride === null || category === null
        ? ''
        : bpsToPercent(category.commissionBpsOverride),
  }));
  const [errors, setErrors] = useState<Partial<Record<keyof CategoryFormState, string>>>({});

  const save = useApiMutation(
    (body: PlatformCategoryCreate, headers) =>
      category
        ? unwrap(
            api.PUT('/v1/platform/categories/{id}', {
              params: { path: { id: category.id }, header: headers },
              body: {
                translations: body.translations,
                commissionBpsOverride: body.commissionBpsOverride,
              } satisfies PlatformCategoryUpdate,
            }),
          )
        : unwrap(api.POST('/v1/platform/categories', { params: { header: headers }, body })),
    {
      onSuccess: async (data) => {
        PlatformCategorySchema.parse(data);
        toast.success(
          t(category ? 'admin.content.categories.saved' : 'admin.content.categories.created'),
        );
        await onSaved();
        onClose();
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next: Partial<Record<keyof CategoryFormState, string>> = {};
    for (const key of ['viName', 'enName'] as const) {
      const value = form[key].trim();
      if (value === '' || value.length > 120)
        next[key] = t('admin.content.categories.nameRequired');
    }
    for (const key of ['viSlug', 'enSlug'] as const) {
      if (!SlugSchema.min(1).safeParse(form[key].trim()).success) {
        next[key] = t('admin.content.categories.slugInvalid');
      }
    }
    const commission = form.commission.trim() === '' ? null : percentToBps(form.commission);
    if (form.commission.trim() !== '' && commission === null) {
      next.commission = t('admin.content.categories.commissionInvalid');
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const parsed = PlatformCategoryCreateSchema.safeParse({
      translations: {
        vi: { name: form.viName, slug: form.viSlug.trim() },
        en: { name: form.enName, slug: form.enSlug.trim() },
      },
      commissionBpsOverride: commission,
      parentId: parent?.id ?? null,
    });
    if (parsed.success) save.mutate(parsed.data);
  };

  const slugTaken =
    save.error instanceof ApiError &&
    save.error.errorCode === 'common.error.conflict' &&
    save.error.params?.['field'] === 'slug';
  const set = (key: keyof CategoryFormState, value: string) => {
    setForm((f) => {
      const next = { ...f, [key]: value };
      // A new category's slug follows its name until edited by hand.
      if (!category && key === 'viName' && f.viSlug === slugify(f.viName))
        next.viSlug = slugify(value);
      if (!category && key === 'enName' && f.enSlug === slugify(f.enName))
        next.enSlug = slugify(value);
      return next;
    });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>
              {category
                ? t('admin.content.categories.editTitle')
                : t('admin.content.categories.createTitle')}
            </DialogTitle>
            <DialogDescription>
              {parent
                ? t('admin.content.categories.under', { name: nameOf(parent) })
                : t('admin.content.categories.slugHint')}
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 grid gap-4 sm:grid-cols-2">
            <FormField
              id="category-vi-name"
              label={t('admin.content.categories.nameVi')}
              error={errors.viName}
            >
              <Input
                id="category-vi-name"
                value={form.viName}
                onChange={(e) => set('viName', e.target.value)}
              />
            </FormField>
            <FormField
              id="category-vi-slug"
              label={t('admin.content.categories.slugVi')}
              error={errors.viSlug}
            >
              <Input
                id="category-vi-slug"
                className="font-mono"
                value={form.viSlug}
                onChange={(e) => set('viSlug', e.target.value)}
              />
            </FormField>
            <FormField
              id="category-en-name"
              label={t('admin.content.categories.nameEn')}
              error={errors.enName}
            >
              <Input
                id="category-en-name"
                value={form.enName}
                onChange={(e) => set('enName', e.target.value)}
              />
            </FormField>
            <FormField
              id="category-en-slug"
              label={t('admin.content.categories.slugEn')}
              error={errors.enSlug}
            >
              <Input
                id="category-en-slug"
                className="font-mono"
                value={form.enSlug}
                onChange={(e) => set('enSlug', e.target.value)}
              />
            </FormField>
            <div className="sm:col-span-2">
              <FormField
                id="category-commission"
                label={t('admin.content.categories.commissionLabel')}
                hint={t('admin.content.categories.commissionHint')}
                error={errors.commission}
              >
                <Input
                  id="category-commission"
                  inputMode="decimal"
                  value={form.commission}
                  onChange={(e) => set('commission', e.target.value)}
                />
              </FormField>
            </div>
          </div>
          {slugTaken ? (
            <p role="alert" className="mb-3 text-body-s text-danger-fg">
              {t('admin.content.categories.slugTaken')}
            </p>
          ) : save.error ? (
            <ErrorAlert error={save.error} className="mb-3" />
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.platform.common.cancel')}
            </Button>
            <Button type="submit" loading={save.isPending}>
              {t('admin.content.categories.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MoveDialog({
  category,
  items,
  onSaved,
  onClose,
}: {
  category: PlatformCategory;
  items: readonly PlatformCategory[];
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const nameOf = useCategoryName();
  const blocked = useMemo(() => subtreeIds(items, category.id), [items, category.id]);
  const rows = useMemo(() => toCategoryRows(items), [items]);
  const [parentId, setParentId] = useState(category.parentId ?? '');
  const siblings = items.filter((c) => c.parentId === (parentId || null) && c.id !== category.id);
  const [position, setPosition] = useState(() =>
    String(
      Math.max(
        1,
        items
          .filter((c) => c.parentId === category.parentId)
          .findIndex((c) => c.id === category.id) + 1,
      ),
    ),
  );

  const move = useApiMutation(
    (body: PlatformCategoryMove, headers) =>
      unwrap(
        api.POST('/v1/platform/categories/{id}/move', {
          params: { path: { id: category.id }, header: headers },
          body,
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.content.categories.moved'));
        await onSaved();
        onClose();
      },
    },
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const n = Number(position);
    const parsed = PlatformCategoryMoveSchema.safeParse({
      parentId: parentId || null,
      position: Number.isInteger(n) && n >= 1 ? n - 1 : siblings.length,
    });
    if (parsed.success) move.mutate(parsed.data);
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{t('admin.content.categories.moveTitle')}</DialogTitle>
            <DialogDescription>{nameOf(category)}</DialogDescription>
          </DialogHeader>
          <div className="my-4 flex flex-col gap-4">
            <FormField id="category-parent" label={t('admin.content.categories.parent')}>
              <select
                id="category-parent"
                className={cn(inputVariants({ size: 'md' }))}
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
              >
                <option value="">{t('admin.content.categories.root')}</option>
                {rows
                  .filter((r) => !blocked.has(r.category.id))
                  .map((r) => (
                    <option key={r.category.id} value={r.category.id}>
                      {`${'— '.repeat(r.depth)}${nameOf(r.category)}`}
                    </option>
                  ))}
              </select>
            </FormField>
            <FormField
              id="category-position"
              label={t('admin.content.categories.position')}
              hint={t('admin.content.categories.positionHint', { count: siblings.length + 1 })}
            >
              <Input
                id="category-position"
                inputMode="numeric"
                value={position}
                onChange={(e) => setPosition(e.target.value)}
              />
            </FormField>
          </div>
          {move.error ? <ErrorAlert error={move.error} className="mb-3" /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.platform.common.cancel')}
            </Button>
            <Button type="submit" loading={move.isPending}>
              {t('admin.content.categories.move')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
