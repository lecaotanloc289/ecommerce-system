import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  findUnknownZaloPlaceholder,
  ZALO_MAX_DELAY_MINUTES,
  ZALO_TEMPLATE_MAX_LENGTH,
  ZaloTemplateListSchema,
  ZaloTemplateUpsertSchema,
  type ZaloTemplate,
  type ZaloTemplatePlaceholder,
  type ZaloTemplateUpsert,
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
  Label,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';

const TEMPLATES_KEY = ['vendor', 'zalo', 'templates'] as const;

/** Only the post-delivery care message is scheduled; the server stores 0 for every other event. */
const DELAYED_EVENT = 'AFTER_DELIVERY';

const token = (name: string) => `{{${name}}}`;

/** Message templates, one per `ZaloMessageEvent` (owner + staff). */
export function ZaloTemplatesSection() {
  const { t } = useLocale();
  const [editing, setEditing] = useState<ZaloTemplate | null>(null);
  const templates = useQuery({
    queryKey: TEMPLATES_KEY,
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/zalo/templates')).then((data) =>
        ZaloTemplateListSchema.parse(data),
      ),
  });

  return (
    <section aria-labelledby="zalo-templates-heading" className="mb-8">
      <h2
        id="zalo-templates-heading"
        className="mb-1 font-heading text-body-l font-semibold text-text-primary"
      >
        {t('admin.zalo.templates.heading')}
      </h2>
      <p className="mb-3 text-body-s text-text-muted">{t('admin.zalo.templates.hint')}</p>
      {templates.error ? <ErrorAlert error={templates.error} /> : null}
      {templates.isPending ? (
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      ) : null}
      {templates.data ? (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated">
          <Table aria-label={t('admin.zalo.templates.heading')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('admin.zalo.templates.event')}</TableHead>
                <TableHead>{t('admin.zalo.templates.status')}</TableHead>
                <TableHead>{t('admin.zalo.templates.message')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('admin.vendor.orders.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {templates.data.items.map((template) => {
                const eventName = t(`admin.zalo.event.${template.event}`);
                return (
                  <TableRow key={template.event}>
                    <TableCell className="font-medium text-text-primary">{eventName}</TableCell>
                    <TableCell>
                      <Badge variant={template.isEnabled ? 'success' : 'neutral'}>
                        {t(
                          template.isEnabled
                            ? 'admin.zalo.templates.on'
                            : 'admin.zalo.templates.off',
                        )}
                      </Badge>
                    </TableCell>
                    <TableCell className="max-w-md text-body-s">
                      {template.body ? (
                        <span className="line-clamp-2 whitespace-pre-line">{template.body}</span>
                      ) : (
                        <span className="text-text-muted">{t('admin.zalo.templates.notSet')}</span>
                      )}
                      {template.event === DELAYED_EVENT && template.body ? (
                        <span className="mt-1 block text-caption text-text-muted">
                          {t('admin.zalo.templates.delayValue', {
                            minutes: template.delayMinutes,
                          })}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t('admin.zalo.templates.editTitle', { event: eventName })}
                        onClick={() => setEditing(template)}
                      >
                        {t('admin.zalo.templates.edit')}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {editing && templates.data ? (
        <TemplateDialog
          key={editing.event}
          template={editing}
          placeholders={templates.data.placeholders}
          // A save finishing after its dialog was closed must not close another event's dialog.
          onClose={() =>
            setEditing((current) => (current?.event === editing.event ? null : current))
          }
        />
      ) : null}
    </section>
  );
}

type FieldErrors = Partial<Record<'body' | 'delay', string>>;

function TemplateDialog({
  template,
  placeholders,
  onClose,
}: {
  template: ZaloTemplate;
  placeholders: readonly ZaloTemplatePlaceholder[];
  onClose: () => void;
}) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const ids = useId();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  /** Caret position to restore in the message after a placeholder was inserted. */
  const pendingCaret = useRef<number | null>(null);
  const eventName = t(`admin.zalo.event.${template.event}`);
  const isDelayed = template.event === DELAYED_EVENT;
  const [isEnabled, setIsEnabled] = useState(template.isEnabled);
  const [body, setBody] = useState(template.body ?? '');
  const [delay, setDelay] = useState(String(template.delayMinutes));
  const [errors, setErrors] = useState<FieldErrors>({});

  const save = useApiMutation(
    (input: ZaloTemplateUpsert, headers) =>
      unwrap(
        api.PUT('/v1/vendor/zalo/templates/{event}', {
          params: { path: { event: template.event }, header: headers },
          body: input,
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.zalo.templates.saved'));
        await queryClient.invalidateQueries({ queryKey: TEMPLATES_KEY });
        onClose();
      },
    },
  );

  /** Puts `{{name}}` at the caret (or replaces the selection) and keeps the focus in the message. */
  function insert(name: ZaloTemplatePlaceholder) {
    const field = bodyRef.current;
    const from = field?.selectionStart ?? body.length;
    const to = field?.selectionEnd ?? body.length;
    const next = body.slice(0, from) + token(name) + body.slice(to);
    pendingCaret.current = from + token(name).length;
    setBody(next);
  }

  // Runs after the re-render that wrote the new value (which moves the caret to the end).
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    const field = bodyRef.current;
    if (caret === null || !field) return;
    pendingCaret.current = null;
    field.focus();
    field.setSelectionRange(caret, caret);
  });

  function validate(): ZaloTemplateUpsert | null {
    const next: FieldErrors = {};
    const trimmed = body.trim();
    const unknown = findUnknownZaloPlaceholder(trimmed);
    if (trimmed.length === 0) next.body = t('admin.zalo.templates.bodyRequired');
    else if (trimmed.length > ZALO_TEMPLATE_MAX_LENGTH)
      next.body = t('admin.zalo.templates.bodyTooLong', { max: ZALO_TEMPLATE_MAX_LENGTH });
    else if (unknown !== null)
      next.body = t('admin.zalo.templates.unknownPlaceholder', { placeholder: token(unknown) });
    const delayText = delay.trim();
    const minutes = isDelayed && /^\d+$/.test(delayText) ? Number(delayText) : 0;
    if (isDelayed && (!/^\d+$/.test(delayText) || minutes > ZALO_MAX_DELAY_MINUTES)) {
      next.delay = t('admin.zalo.templates.delayInvalid', { max: ZALO_MAX_DELAY_MINUTES });
    }
    setErrors(next);
    if (next.body || next.delay) return null;
    const parsed = ZaloTemplateUpsertSchema.safeParse({
      isEnabled,
      body: trimmed,
      delayMinutes: minutes,
    });
    return parsed.success ? parsed.data : null;
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const input = validate();
    if (input) save.mutate(input);
  }

  const bodyId = `${ids}-body`;
  const delayId = `${ids}-delay`;
  const enabledId = `${ids}-enabled`;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{t('admin.zalo.templates.editTitle', { event: eventName })}</DialogTitle>
            <DialogDescription>{t('admin.zalo.templates.fieldsHint')}</DialogDescription>
          </DialogHeader>

          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor={enabledId}>{t('admin.zalo.templates.enabled')}</Label>
              <p id={`${enabledId}-hint`} className="text-body-s text-text-muted">
                {t('admin.zalo.templates.enabledHint')}
              </p>
            </div>
            <Switch
              id={enabledId}
              checked={isEnabled}
              onCheckedChange={setIsEnabled}
              aria-describedby={`${enabledId}-hint`}
            />
          </div>

          <FormField
            id={bodyId}
            label={t('admin.zalo.templates.body')}
            error={errors.body}
            hint={t('admin.zalo.templates.length', {
              count: body.trim().length,
              max: ZALO_TEMPLATE_MAX_LENGTH,
            })}
          >
            <Textarea
              id={bodyId}
              ref={bodyRef}
              rows={6}
              value={body}
              invalid={errors.body !== undefined}
              onChange={(event) => setBody(event.target.value)}
            />
          </FormField>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-body-s font-medium text-text-primary">
              {t('admin.zalo.templates.fields')}
            </legend>
            <div className="flex flex-wrap gap-2">
              {placeholders.map((name) => {
                const label = t(`admin.zalo.placeholder.${name}`);
                return (
                  <Button
                    key={name}
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-label={t('admin.zalo.templates.insert', { field: label })}
                    onClick={() => insert(name)}
                  >
                    <span>{label}</span>
                    <code className="text-caption text-text-muted">{token(name)}</code>
                  </Button>
                );
              })}
            </div>
          </fieldset>

          {isDelayed ? (
            <FormField
              id={delayId}
              label={t('admin.zalo.templates.delay')}
              error={errors.delay}
              hint={t('admin.zalo.templates.delayHint')}
            >
              <Input
                id={delayId}
                type="number"
                inputMode="numeric"
                min={0}
                max={ZALO_MAX_DELAY_MINUTES}
                step={1}
                value={delay}
                invalid={errors.delay !== undefined}
                onChange={(event) => setDelay(event.target.value)}
                className="w-40"
              />
            </FormField>
          ) : null}

          {save.error ? <ErrorAlert error={save.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              {t('admin.vendor.common.cancel')}
            </Button>
            <Button type="submit" loading={save.isPending}>
              {t('admin.zalo.templates.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
