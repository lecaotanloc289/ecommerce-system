import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, Eye, EyeOff } from 'lucide-react';
import { LiveIngestCredentialsSchema } from '@repo/core';
import { Button, Input, Label, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';

const MASK = '••••••••••••••••';

/**
 * "Get stream credentials" → RTMPS URL + stream key. The key is a secret: the API serves it
 * `no-store`, and here it lives in the query cache only while the panel is open (`gcTime: 0`,
 * no refetch, removed as soon as the panel closes or the page unmounts); it is masked until
 * revealed and never logged.
 */
export function IngestCredentialsSection({ sessionId }: { sessionId: string }) {
  const { t } = useLocale();
  const [isOpen, setIsOpen] = useState(false);

  return (
    <section aria-labelledby="live-ingest-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="live-ingest-title" className="font-heading text-h6 font-semibold">
          {t('admin.live.ingest.title')}
        </h2>
        <Button size="sm" variant="secondary" onClick={() => setIsOpen((open) => !open)}>
          {isOpen ? t('admin.live.ingest.hide') : t('admin.live.ingest.show')}
        </Button>
      </div>
      <p className="text-body-s text-text-muted">{t('admin.live.ingest.hint')}</p>
      {isOpen ? <IngestCredentials sessionId={sessionId} /> : null}
    </section>
  );
}

function IngestCredentials({ sessionId }: { sessionId: string }) {
  const { t } = useLocale();
  const [isKeyVisible, setIsKeyVisible] = useState(false);
  const query = useQuery({
    // Outside the ['vendor', 'live'] prefix: refreshing the studio must not re-fetch the key.
    queryKey: ['vendor', 'live-ingest', sessionId],
    queryFn: () =>
      unwrap(
        api.GET('/v1/vendor/live-sessions/{id}/ingest-credentials', {
          params: { path: { id: sessionId } },
        }),
      ).then((data) => LiveIngestCredentialsSchema.parse(data)),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('admin.live.ingest.copied'));
    } catch {
      toast.error(t('admin.live.ingest.copyFailed'));
    }
  }

  if (query.error) return <ErrorAlert error={query.error} />;
  if (!query.data) {
    return (
      <p role="status" className="text-body-s text-text-muted">
        {t('admin.live.ingest.loading')}
      </p>
    );
  }
  const { rtmpsUrl, streamKey } = query.data;

  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <Label htmlFor="live-ingest-url">{t('admin.live.ingest.url')}</Label>
        <div className="flex gap-2">
          <Input id="live-ingest-url" readOnly value={rtmpsUrl} className="font-mono" />
          <Button
            variant="secondary"
            aria-label={t('admin.live.ingest.copyUrl')}
            onClick={() => void copy(rtmpsUrl)}
          >
            <Copy aria-hidden />
          </Button>
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="live-ingest-key">{t('admin.live.ingest.key')}</Label>
        <div className="flex gap-2">
          <Input
            id="live-ingest-key"
            readOnly
            autoComplete="off"
            spellCheck={false}
            value={isKeyVisible ? streamKey : MASK}
            className="font-mono"
          />
          <Button
            variant="secondary"
            aria-label={
              isKeyVisible ? t('admin.live.ingest.conceal') : t('admin.live.ingest.reveal')
            }
            aria-pressed={isKeyVisible}
            onClick={() => setIsKeyVisible((visible) => !visible)}
          >
            {isKeyVisible ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          </Button>
          <Button
            variant="secondary"
            aria-label={t('admin.live.ingest.copyKey')}
            onClick={() => void copy(streamKey)}
          >
            <Copy aria-hidden />
          </Button>
        </div>
      </div>
    </div>
  );
}
