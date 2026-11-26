import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SEASONAL_EVENT_MAX_CATEGORIES,
  SeasonalEventSettingUpdateSchema,
  type SeasonalEventId,
  type SeasonalEventSettingUpdate,
} from '@repo/core';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { flattenCategories } from '@/pages/vendor/categories';
import type { CategoryOption } from '@/pages/vendor/product-form';

const EVENTS_KEY = ['platform', 'seasonal-events'] as const;

interface EventSetting {
  eventId: SeasonalEventId;
  isEnabled: boolean;
  categoryIds: readonly string[];
}

/**
 * Seasonal events of the storefront calendar (**PLATFORM_ADMIN only**): switch an event on/off and
 * choose the categories its picks come from. Dates, texts and artwork live in code; an event
 * nobody edited is on with no featured categories (the storefront then shows top-rated products).
 */
export function SeasonalEventsPage() {
  const { t, locale } = useLocale();
  const [editing, setEditing] = useState<EventSetting | null>(null);

  const events = useQuery({
    queryKey: EVENTS_KEY,
    queryFn: () => unwrap(api.GET('/v1/platform/seasonal-events')),
  });
  const categoriesQuery = useQuery({
    queryKey: ['categories', locale],
    queryFn: () =>
      unwrap(api.GET('/v1/categories', { params: { query: { locale } } })).then(
        (tree) => tree.items,
      ),
  });
  const categories = useMemo(
    () => flattenCategories(categoriesQuery.data ?? []),
    [categoriesQuery.data],
  );
  const categoryNames = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const error = events.error ?? categoriesQuery.error;
  const isPending = events.isPending || categoriesQuery.isPending;

  return (
    <>
      <PageHeader
        title={t('admin.nav.seasonalEvents')}
        description={t('admin.platform.seasonalEvents.description')}
      />
      {error ? <ErrorAlert error={error} /> : null}
      {!error && isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.platform.common.loading')}
        </p>
      ) : null}
      {events.data && categoriesQuery.data ? (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated">
          <Table aria-label={t('admin.nav.seasonalEvents')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('admin.platform.seasonalEvents.event')}</TableHead>
                <TableHead>{t('admin.platform.seasonalEvents.status')}</TableHead>
                <TableHead>{t('admin.platform.seasonalEvents.categories')}</TableHead>
                <TableHead>{t('admin.platform.common.details')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.data.items.map((setting) => {
                // Only categories the storefront can show (a stored id without a translation is skipped).
                const names = setting.categoryIds.flatMap((id) => categoryNames.get(id) ?? []);
                return (
                  <TableRow key={setting.eventId}>
                    <TableCell className="font-medium text-text-primary">
                      {t(`events.${setting.eventId}.name`)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={setting.isEnabled ? 'success' : 'neutral'}>
                        {t(
                          setting.isEnabled
                            ? 'admin.platform.seasonalEvents.enabled'
                            : 'admin.platform.seasonalEvents.disabled',
                        )}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-body-s">
                      {names.length > 0 ? (
                        names.join(', ')
                      ) : (
                        <span className="text-text-muted">
                          {t('admin.platform.seasonalEvents.noCategories')}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t('admin.platform.seasonalEvents.editTitle', {
                          event: t(`events.${setting.eventId}.name`),
                        })}
                        onClick={() => setEditing(setting)}
                      >
                        {t('admin.platform.seasonalEvents.edit')}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {editing ? (
        <EditEventDialog
          key={editing.eventId}
          setting={editing}
          categories={categories}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

function EditEventDialog({
  setting,
  categories,
  onClose,
}: {
  setting: EventSetting;
  categories: readonly CategoryOption[];
  onClose: () => void;
}) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const eventName = t(`events.${setting.eventId}.name`);
  const [isEnabled, setIsEnabled] = useState(setting.isEnabled);
  // Ids the picker cannot show (no translation) are dropped here, so they cannot count towards
  // the limit unseen; the order of the rest is the order the storefront uses.
  const [categoryIds, setCategoryIds] = useState<readonly string[]>(() =>
    setting.categoryIds.filter((id) => categories.some((c) => c.id === id)),
  );

  const save = useApiMutation(
    (body: SeasonalEventSettingUpdate, headers) =>
      unwrap(
        api.PUT('/v1/platform/seasonal-events/{eventId}', {
          params: { path: { eventId: setting.eventId }, header: headers },
          body,
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.platform.seasonalEvents.saved'));
        await queryClient.invalidateQueries({ queryKey: EVENTS_KEY });
        onClose();
      },
    },
  );

  const isFull = categoryIds.length >= SEASONAL_EVENT_MAX_CATEGORIES;
  const orderedNames = categoryIds.flatMap((id) => categories.find((c) => c.id === id)?.name ?? []);

  function toggle(id: string, checked: boolean) {
    setCategoryIds((current) =>
      checked ? [...current.filter((value) => value !== id), id] : current.filter((v) => v !== id),
    );
  }

  function submit() {
    const parsed = SeasonalEventSettingUpdateSchema.safeParse({ isEnabled, categoryIds });
    if (parsed.success) save.mutate(parsed.data);
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t('admin.platform.seasonalEvents.editTitle', { event: eventName })}
          </DialogTitle>
          <DialogDescription>{t(`events.${setting.eventId}.description`)}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor="seasonal-event-enabled">
                {t('admin.platform.seasonalEvents.enabledLabel')}
              </Label>
              <p id="seasonal-event-enabled-hint" className="text-body-s text-text-muted">
                {t('admin.platform.seasonalEvents.enabledHint')}
              </p>
            </div>
            <Switch
              id="seasonal-event-enabled"
              checked={isEnabled}
              onCheckedChange={setIsEnabled}
              aria-describedby="seasonal-event-enabled-hint"
            />
          </div>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-body-m font-medium text-text-primary">
              {t('admin.platform.seasonalEvents.categories')}
            </legend>
            <p className="text-body-s text-text-muted">
              {t('admin.platform.seasonalEvents.categoriesHint', {
                max: SEASONAL_EVENT_MAX_CATEGORIES,
              })}
            </p>
            {categories.length === 0 ? (
              <p className="text-body-s text-text-muted">
                {t('admin.platform.seasonalEvents.noCategoriesAvailable')}
              </p>
            ) : (
              <div className="flex max-h-64 flex-col gap-2 overflow-y-auto rounded-md border border-border-subtle p-3">
                {categories.map((category) => {
                  const checked = categoryIds.includes(category.id);
                  const id = `seasonal-category-${category.id}`;
                  return (
                    <div
                      key={category.id}
                      className="flex items-center gap-2"
                      style={{ paddingLeft: `${category.depth * 16}px` }}
                    >
                      <Checkbox
                        id={id}
                        checked={checked}
                        disabled={!checked && isFull}
                        onCheckedChange={(next) => toggle(category.id, next === true)}
                      />
                      <Label htmlFor={id}>{category.name}</Label>
                    </div>
                  );
                })}
              </div>
            )}
            {orderedNames.length > 0 ? (
              <p className="text-body-s text-text-body">
                {t('admin.platform.seasonalEvents.order', { names: orderedNames.join(' → ') })}
              </p>
            ) : null}
          </fieldset>
        </div>

        {save.isError ? <ErrorAlert error={save.error} /> : null}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t('admin.platform.common.cancel')}
          </Button>
          <Button loading={save.isPending} onClick={submit}>
            {t('admin.platform.seasonalEvents.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
