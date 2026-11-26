import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Pin, PinOff } from 'lucide-react';
import {
  ReplaceLiveSessionProductsSchema,
  VendorLiveSessionSchema,
  type LiveChatMessage,
  type LiveEvent,
  type VendorLiveSession,
  type VendorProductSummary,
} from '@repo/core';
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { LiveSessionTime, LiveStatusBadge } from '@/components/live-status';
import { PageHeader } from '@/components/page-header';
import { StatusPill } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { chatKey, LiveChatPanel } from './live-chat';
import { appendChatMessage, removeChatMessage, useLiveEvents } from './live-events';
import { IngestCredentialsSection } from './live-ingest';
import { VENDOR_LIVE_KEY } from './live-page';
import { LiveProductPicker, productName, useLiveProductCatalog } from './live-products';

/**
 * Poll a SCHEDULED session until it is provisioned (outbox worker) and its encoder is connected:
 * the SSE events for both are best-effort, and Go live depends on them.
 */
const SETUP_POLL_MS = 3000;

const sessionKey = (id: string) => [...VENDOR_LIVE_KEY, 'detail', id] as const;
const isOpenStatus = (session: VendorLiveSession) =>
  session.status === 'SCHEDULED' || session.status === 'LIVE';

type Transition = 'go-live' | 'end' | 'cancel';

/**
 * `/vendor/live/:id` — the studio of one own session: status + encoder, stream credentials,
 * go live / end / cancel, line-up (edit, pin), chat moderation. Realtime via the public SSE
 * stream while SCHEDULED / LIVE.
 */
export function LiveStudioPage() {
  const { id = '' } = useParams();
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [viewers, setViewers] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<'end' | 'cancel' | null>(null);
  const [isEditingProducts, setIsEditingProducts] = useState(false);

  const query = useQuery({
    queryKey: sessionKey(id),
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/live-sessions/{id}', { params: { path: { id } } })).then((data) =>
        VendorLiveSessionSchema.parse(data),
      ),
    refetchInterval: (q) => {
      const session = q.state.data;
      return session?.status === 'SCHEDULED' &&
        (!session.isProvisioned || !session.isEncoderConnected)
        ? SETUP_POLL_MS
        : false;
    },
  });
  const session = query.data;
  const isOpen = session ? isOpenStatus(session) : false;
  const catalog = useLiveProductCatalog();

  const refresh = () => queryClient.invalidateQueries({ queryKey: VENDOR_LIVE_KEY });
  const store = (next: VendorLiveSession) => {
    queryClient.setQueryData(sessionKey(id), next);
    return queryClient.invalidateQueries({ queryKey: [...VENDOR_LIVE_KEY, 'list'] });
  };

  const streamStatus = useLiveEvents(id, isOpen, {
    onOpen: () => {
      void refresh();
    },
    // The stream was refused (over, rate-limited, edge error): a refetch shows whether it is over.
    onClosed: () => {
      void queryClient.invalidateQueries({ queryKey: sessionKey(id) });
    },
    onEvent: (event: LiveEvent) => {
      switch (event.type) {
        case 'chat.message':
          queryClient.setQueryData<LiveChatMessage[]>(chatKey(id), (current) =>
            appendChatMessage(current ?? [], event.message),
          );
          return;
        case 'chat.deleted':
          queryClient.setQueryData<LiveChatMessage[]>(chatKey(id), (current) =>
            current ? removeChatMessage(current, event.messageId) : current,
          );
          return;
        case 'viewers.updated':
          setViewers(event.count);
          return;
        case 'reaction.burst':
          return;
        default:
          // Session, encoder and line-up changes: refetch (events carry no revision).
          void queryClient.invalidateQueries({ queryKey: sessionKey(id) });
      }
    },
  });

  const transition = useApiMutation(
    (action: Transition, headers) => {
      const options = { params: { path: { id } }, headers: { ...headers } };
      const request =
        action === 'go-live'
          ? api.POST('/v1/vendor/live-sessions/{id}/go-live', options)
          : action === 'end'
            ? api.POST('/v1/vendor/live-sessions/{id}/end', options)
            : api.POST('/v1/vendor/live-sessions/{id}/cancel', options);
      return unwrap(request).then((data) => VendorLiveSessionSchema.parse(data));
    },
    {
      onSuccess: async (next, action) => {
        setConfirming(null);
        toast.success(
          t(
            action === 'go-live'
              ? 'admin.live.studio.wentLive'
              : action === 'end'
                ? 'admin.live.studio.ended'
                : 'admin.live.studio.cancelled',
          ),
        );
        await store(next);
      },
      // A 409 means someone (another tab, the platform, the worker) changed it: show fresh state.
      onError: () => void queryClient.invalidateQueries({ queryKey: sessionKey(id) }),
    },
  );

  const pin = useApiMutation(
    (vars: { productId: string; isPinned: boolean }, headers) => {
      const options = {
        params: { path: { id, productId: vars.productId } },
        headers: { ...headers },
      };
      const request = vars.isPinned
        ? api.POST('/v1/vendor/live-sessions/{id}/products/{productId}/unpin', options)
        : api.POST('/v1/vendor/live-sessions/{id}/products/{productId}/pin', options);
      return unwrap(request).then((data) => VendorLiveSessionSchema.parse(data));
    },
    { onSuccess: (next) => store(next) },
  );

  const back = (
    <Link
      to="/vendor/live"
      className="mb-3 inline-flex items-center gap-1 text-body-s text-text-link hover:underline"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {t('admin.live.vendor.back')}
    </Link>
  );

  if (query.error) {
    return (
      <>
        {back}
        <ErrorAlert error={query.error} />
      </>
    );
  }
  if (!session) {
    return (
      <>
        {back}
        <p role="status" className="py-8 text-center text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      </>
    );
  }

  const nameOf = (productId: string) =>
    productName(catalog.data, productId, (unknownId) =>
      t('admin.live.products.unknown', { id: unknownId }),
    );
  const canGoLive = session.isProvisioned && session.isEncoderConnected;

  return (
    <>
      {back}
      <PageHeader
        title={session.title}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {session.status === 'SCHEDULED' ? (
              <>
                <Button
                  variant="secondary"
                  onClick={() => {
                    transition.reset();
                    setConfirming('cancel');
                  }}
                >
                  {t('admin.live.studio.cancel')}
                </Button>
                <Button
                  disabled={!canGoLive}
                  aria-describedby={canGoLive ? undefined : 'live-go-live-hint'}
                  loading={transition.isPending && transition.variables === 'go-live'}
                  onClick={() => transition.mutate('go-live')}
                >
                  {t('admin.live.studio.goLive')}
                </Button>
              </>
            ) : null}
            {session.status === 'LIVE' ? (
              <Button
                variant="destructive"
                onClick={() => {
                  transition.reset();
                  setConfirming('end');
                }}
              >
                {t('admin.live.studio.end')}
              </Button>
            ) : null}
          </div>
        }
      />
      {transition.error && confirming === null ? (
        <ErrorAlert className="mb-4" error={transition.error} />
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div className="flex flex-col gap-6">
          <section
            aria-labelledby="live-stream-title"
            className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-bg-elevated p-4"
          >
            <h2 id="live-stream-title" className="font-heading text-h6 font-semibold">
              {t('admin.live.studio.stream')}
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-body-s">
              <LiveStatusBadge status={session.status} />
              {isOpen && session.isProvisioned ? (
                <StatusPill tone={session.isEncoderConnected ? 'success' : 'neutral'}>
                  {session.isEncoderConnected
                    ? t('admin.live.studio.encoderConnected')
                    : t('admin.live.studio.encoderOffline')}
                </StatusPill>
              ) : null}
              {session.status === 'LIVE' && viewers !== null ? (
                <span className="text-text-muted">
                  {t('admin.live.studio.viewers', { count: viewers })}
                </span>
              ) : null}
              <span className="text-text-muted">
                <LiveSessionTime session={session} />
              </span>
            </div>
            {session.endReason ? (
              <p className="text-body-s text-text-muted">
                {t(`admin.live.endReason.${session.endReason}`)}
              </p>
            ) : null}
            {session.endNote ? (
              <p className="text-body-s text-text-body">
                {t('admin.live.studio.endNote', { note: session.endNote })}
              </p>
            ) : null}
            {session.status === 'SCHEDULED' && !session.isProvisioned ? (
              <p id="live-go-live-hint" role="status" className="text-body-s text-text-muted">
                {t('admin.live.studio.preparing')}
              </p>
            ) : null}
            {session.status === 'SCHEDULED' && session.isProvisioned && !canGoLive ? (
              <p id="live-go-live-hint" className="text-body-s text-text-muted">
                {t('admin.live.studio.encoderHint')} {t('admin.live.studio.goLiveBlocked')}
              </p>
            ) : null}
            {!isOpen ? (
              <p className="text-body-s text-text-muted">{t('admin.live.studio.closed')}</p>
            ) : null}
            {isOpen && session.isProvisioned ? <IngestCredentialsSection sessionId={id} /> : null}
          </section>

          <section
            aria-labelledby="live-products-title"
            className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-bg-elevated p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="live-products-title" className="font-heading text-h6 font-semibold">
                {t('admin.live.products.title')}
              </h2>
              {isOpen ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!catalog.data}
                  onClick={() => setIsEditingProducts(true)}
                >
                  {t('admin.live.products.edit')}
                </Button>
              ) : null}
            </div>
            {catalog.error ? <ErrorAlert error={catalog.error} /> : null}
            {pin.error ? <ErrorAlert error={pin.error} /> : null}
            {session.products.length === 0 ? (
              <p className="text-body-s text-text-muted">{t('admin.live.products.empty')}</p>
            ) : (
              <ol className="flex flex-col gap-2">
                {session.products.map((product) => {
                  const name = nameOf(product.productId);
                  const isPinned = product.pinnedAt !== null;
                  return (
                    <li
                      key={product.productId}
                      className="flex items-center justify-between gap-2 rounded-md border border-border-subtle p-2"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-body-s text-text-muted">{product.position + 1}.</span>
                        <span className="font-medium">{name}</span>
                        {isPinned ? (
                          <StatusPill tone="info">{t('admin.live.products.pinned')}</StatusPill>
                        ) : null}
                      </div>
                      {isOpen ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          iconLeft={isPinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
                          aria-label={t(
                            isPinned
                              ? 'admin.live.products.unpinNamed'
                              : 'admin.live.products.pinNamed',
                            { name },
                          )}
                          loading={pin.isPending && pin.variables.productId === product.productId}
                          onClick={() => pin.mutate({ productId: product.productId, isPinned })}
                        >
                          {isPinned ? t('admin.live.products.unpin') : t('admin.live.products.pin')}
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>

        {isOpen ? (
          <div className="rounded-lg border border-border-subtle bg-bg-elevated p-4">
            <LiveChatPanel sessionId={id} streamStatus={streamStatus} />
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirming !== null}
        title={
          confirming === 'end'
            ? t('admin.live.studio.endTitle')
            : t('admin.live.studio.cancelTitle')
        }
        description={
          confirming === 'end'
            ? t('admin.live.studio.endDescription')
            : t('admin.live.studio.cancelDescription')
        }
        confirmLabel={
          confirming === 'end' ? t('admin.live.studio.end') : t('admin.live.studio.cancel')
        }
        pending={transition.isPending}
        error={transition.error}
        onConfirm={() => confirming && transition.mutate(confirming)}
        onClose={() => setConfirming(null)}
      />
      {isEditingProducts && catalog.data ? (
        <EditLineupDialog
          session={session}
          catalog={catalog.data}
          onSaved={(next) => store(next)}
          onClose={() => setIsEditingProducts(false)}
        />
      ) : null}
    </>
  );
}

function EditLineupDialog({
  session,
  catalog,
  onSaved,
  onClose,
}: {
  session: VendorLiveSession;
  catalog: readonly VendorProductSummary[];
  onSaved: (next: VendorLiveSession) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [productIds, setProductIds] = useState<string[]>(() =>
    session.products.map((product) => product.productId),
  );

  const save = useApiMutation(
    (ids: string[], headers) =>
      unwrap(
        api.PUT('/v1/vendor/live-sessions/{id}/products', {
          params: { path: { id: session.id } },
          body: ReplaceLiveSessionProductsSchema.parse({ productIds: ids }),
          headers: { ...headers },
        }),
      ).then((data) => VendorLiveSessionSchema.parse(data)),
    {
      onSuccess: async (next) => {
        toast.success(t('admin.live.products.saved'));
        await onSaved(next);
        onClose();
      },
    },
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('admin.live.products.edit')}</DialogTitle>
        </DialogHeader>
        <LiveProductPicker products={catalog} selected={productIds} onChange={setProductIds} />
        {save.error ? <ErrorAlert error={save.error} /> : null}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t('admin.vendor.common.cancel')}
          </Button>
          <Button loading={save.isPending} onClick={() => save.mutate(productIds)}>
            {t('admin.live.products.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
