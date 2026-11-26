import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import {
  CRM_MAX_TAGS,
  CreateCustomerNoteSchema,
  CrmCustomerDetailSchema,
  CrmTagSchema,
  ReplaceCustomerTagsSchema,
  type CrmCustomerDetail,
} from '@repo/core';
import { formatDate, formatDateTime, formatMoney } from '@repo/i18n';
import {
  Button,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tag,
  Textarea,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { toApiError, unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { OrderStatusBadge } from '../vendor-status';
import { CRM_KEY, CrmNav, formatSpend, SegmentBadge } from './crm-common';

/** `/vendor/crm/customers/:customerId` — customer 360 (C4: no email / phone), tags, notes. */
export function CrmCustomerDetailPage() {
  const { customerId = '' } = useParams();
  const { t } = useLocale();
  const query = useQuery({
    queryKey: [...CRM_KEY, 'customer', customerId],
    queryFn: () =>
      unwrap(
        api.GET('/v1/vendor/crm/customers/{customerId}', { params: { path: { customerId } } }),
      ).then((data) => CrmCustomerDetailSchema.parse(data)),
  });

  const back = (
    <Link
      to="/vendor/crm"
      className="mb-3 inline-flex items-center gap-1 text-body-s text-text-link hover:underline"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {t('admin.crm.detail.back')}
    </Link>
  );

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
      {query.data ? <CustomerView customer={query.data} /> : null}
    </>
  );
}

function CustomerView({ customer }: { customer: CrmCustomerDetail }) {
  const { t, locale } = useLocale();
  const stat = (label: string, value: ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <dt className="text-caption text-text-muted">{label}</dt>
      <dd className="text-body-s font-medium text-text-primary">{value}</dd>
    </div>
  );

  return (
    <>
      <PageHeader title={customer.name} actions={<SegmentBadge segment={customer.segment} />} />
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-6">
          <Section title={t('admin.crm.detail.summary')}>
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              {stat(t('admin.crm.detail.orderCount'), customer.orderCount)}
              {stat(t('admin.crm.detail.spend'), formatSpend(customer.spend, locale))}
              {stat(t('admin.crm.detail.province'), customer.province ?? '—')}
              {stat(t('admin.crm.detail.firstOrder'), formatDate(customer.firstOrderAt, locale))}
              {stat(t('admin.crm.detail.lastOrder'), formatDate(customer.lastOrderAt, locale))}
              {stat(
                t('admin.crm.detail.marketing'),
                customer.marketingOptIn
                  ? t('admin.crm.customers.optedIn')
                  : t('admin.crm.customers.notOptedIn'),
              )}
              {stat(
                t('admin.crm.detail.service'),
                customer.serviceOptOut
                  ? t('admin.crm.detail.serviceOptedOut')
                  : t('admin.crm.detail.serviceAllowed'),
              )}
            </dl>
          </Section>

          <Section title={t('admin.crm.detail.recentOrders')}>
            {customer.recentOrders.length === 0 ? (
              <p className="text-body-s text-text-muted">{t('admin.crm.detail.noOrders')}</p>
            ) : (
              <Table aria-label={t('admin.crm.detail.recentOrders')}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('admin.crm.detail.order')}</TableHead>
                    <TableHead>{t('admin.crm.detail.date')}</TableHead>
                    <TableHead>{t('admin.crm.detail.items')}</TableHead>
                    <TableHead>{t('admin.crm.detail.total')}</TableHead>
                    <TableHead>{t('admin.crm.detail.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {customer.recentOrders.map((order) => (
                    <TableRow key={order.subOrderId}>
                      <TableCell>
                        <Link
                          to={`/vendor/orders/${order.subOrderId}`}
                          className="font-mono text-text-link hover:underline"
                        >
                          {order.subOrderId.slice(-8)}
                        </Link>
                      </TableCell>
                      <TableCell>{formatDate(order.createdAt, locale)}</TableCell>
                      <TableCell>{order.itemTitles.join(', ')}</TableCell>
                      <TableCell>{formatMoney(order.total, locale)}</TableCell>
                      <TableCell>
                        <OrderStatusBadge status={order.status} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Section title={t('admin.crm.detail.reviews')}>
            {customer.reviews.length === 0 ? (
              <p className="text-body-s text-text-muted">{t('admin.crm.detail.noReviews')}</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {customer.reviews.map((review) => (
                  <li
                    key={`${review.productId}-${review.createdAt}`}
                    className="flex flex-col gap-1"
                  >
                    <span className="text-body-s font-medium">
                      {t('admin.crm.detail.rating', { rating: review.rating })} ·{' '}
                      {formatDate(review.createdAt, locale)}
                    </span>
                    {review.body ? <p className="text-body-s">{review.body}</p> : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>

        <div className="flex flex-col gap-6">
          <TagsEditor
            key={customer.tags.join(',')}
            customerId={customer.customerId}
            initial={customer.tags}
          />
          <NotesPanel customer={customer} />
        </div>
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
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

/** Tags are replaced as a whole (`PUT …/tags`); staff and owner can both edit them (C13). */
function TagsEditor({ customerId, initial }: { customerId: string; initial: readonly string[] }) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [tags, setTags] = useState<string[]>([...initial]);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);

  const save = useApiMutation(
    (body: { tags: string[] }, headers) =>
      unwrap(
        api.PUT('/v1/vendor/crm/customers/{customerId}/tags', {
          params: { path: { customerId }, header: headers },
          body,
        }),
      ),
    {
      onSuccess: () => {
        toast.success(t('admin.crm.detail.tagsSaved'));
        return queryClient.invalidateQueries({ queryKey: CRM_KEY });
      },
    },
  );

  const add = (event: FormEvent) => {
    event.preventDefault();
    const parsed = CrmTagSchema.safeParse(draft);
    if (!parsed.success || tags.includes(parsed.data) || tags.length >= CRM_MAX_TAGS) {
      setInvalid(true);
      return;
    }
    setTags([...tags, parsed.data]);
    setDraft('');
    setInvalid(false);
  };

  const submit = () => {
    const parsed = ReplaceCustomerTagsSchema.safeParse({ tags });
    if (parsed.success) save.mutate(parsed.data);
    else setInvalid(true);
  };

  const changed = tags.join(',') !== initial.join(',');

  return (
    <Section title={t('admin.crm.detail.tags')}>
      <p className="mb-3 text-caption text-text-muted">{t('admin.crm.detail.tagsHint')}</p>
      {tags.length === 0 ? (
        <p className="mb-3 text-body-s text-text-muted">{t('admin.crm.detail.noTags')}</p>
      ) : (
        <ul className="mb-3 flex flex-wrap gap-2">
          {tags.map((tag) => (
            <li key={tag}>
              <Tag
                size="sm"
                onRemove={() => setTags(tags.filter((other) => other !== tag))}
                removeLabel={t('admin.crm.detail.removeTag', { tag })}
              >
                {tag}
              </Tag>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} noValidate className="flex items-end gap-2">
        <div className="flex-1">
          <FormField
            id="crm-new-tag"
            label={t('admin.crm.detail.newTag')}
            error={invalid ? t('admin.crm.detail.tagInvalid') : undefined}
          >
            <Input
              id="crm-new-tag"
              value={draft}
              maxLength={30}
              onChange={(e) => setDraft(e.target.value)}
            />
          </FormField>
        </div>
        <Button type="submit" variant="secondary">
          {t('admin.crm.detail.addTag')}
        </Button>
      </form>
      {save.error ? <ErrorAlert className="mt-3" error={save.error} /> : null}
      <Button className="mt-3" disabled={!changed} loading={save.isPending} onClick={submit}>
        {t('admin.crm.detail.saveTags')}
      </Button>
    </Section>
  );
}

/** Notes: anyone in the shop adds; the author or the owner deletes (server decides, 403 otherwise). */
function NotesPanel({ customer }: { customer: CrmCustomerDetail }) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const customerId = customer.customerId;
  const [body, setBody] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: CRM_KEY });

  const add = useApiMutation(
    (input: { body: string }, headers) =>
      unwrap(
        api.POST('/v1/vendor/crm/customers/{customerId}/notes', {
          params: { path: { customerId }, header: headers },
          body: input,
        }),
      ),
    {
      onSuccess: () => {
        setBody('');
        toast.success(t('admin.crm.detail.noteAdded'));
        return refresh();
      },
    },
  );

  const remove = useApiMutation(
    async (noteId: string, headers) => {
      const { error, response } = await api.DELETE(
        '/v1/vendor/crm/customers/{customerId}/notes/{noteId}',
        { params: { path: { customerId, noteId }, header: headers } },
      );
      if (!response.ok) throw toApiError(response.status, error);
    },
    {
      onSuccess: () => {
        setDeleting(null);
        toast.success(t('admin.crm.detail.noteDeleted'));
        return refresh();
      },
    },
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = CreateCustomerNoteSchema.safeParse({ body });
    setInvalid(!parsed.success);
    if (parsed.success) add.mutate(parsed.data);
  };

  return (
    <Section title={t('admin.crm.detail.notes')}>
      <form onSubmit={submit} noValidate className="mb-4 flex flex-col gap-2">
        <FormField
          id="crm-note"
          label={t('admin.crm.detail.noteLabel')}
          error={invalid ? t('admin.crm.detail.noteInvalid') : undefined}
        >
          <Textarea
            id="crm-note"
            rows={3}
            value={body}
            maxLength={2000}
            onChange={(e) => setBody(e.target.value)}
          />
        </FormField>
        {add.error ? <ErrorAlert error={add.error} /> : null}
        <Button type="submit" className="self-start" loading={add.isPending}>
          {t('admin.crm.detail.addNote')}
        </Button>
      </form>
      {customer.notes.length === 0 ? (
        <p className="text-body-s text-text-muted">{t('admin.crm.detail.noNotes')}</p>
      ) : (
        <ul aria-label={t('admin.crm.detail.notes')} className="flex flex-col gap-3">
          {customer.notes.map((note) => (
            <li key={note.id} className="rounded-md border border-border-subtle p-3">
              <p className="whitespace-pre-wrap text-body-s">{note.body}</p>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-caption text-text-muted">
                  {note.authorName || t('admin.crm.detail.unknownAuthor')} ·{' '}
                  {formatDateTime(note.createdAt, locale)}
                </span>
                <Button size="sm" variant="ghost" onClick={() => setDeleting(note.id)}>
                  {t('admin.crm.detail.deleteNote')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={t('admin.crm.detail.deleteNoteTitle')}
        description={t('admin.crm.detail.deleteNoteDescription')}
        confirmLabel={t('admin.crm.detail.deleteNote')}
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => deleting && remove.mutate(deleting)}
        onClose={() => {
          setDeleting(null);
          remove.reset();
        }}
      />
    </Section>
  );
}
