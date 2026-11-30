import { Button, toast } from '@repo/ui';
import { useT } from '@/i18n/use-locale';

/** Freshly issued recovery codes — shown once; the API keeps only hashes. */
export function RecoveryCodes({ codes, onDone }: { codes: readonly string[]; onDone: () => void }) {
  const t = useT();
  async function copy() {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      toast.success(t('admin.mfa.copied'));
    } catch {
      // Clipboard blocked: the codes stay on screen to copy by hand.
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-body-m font-semibold text-text-primary">
        {t('admin.mfa.recoveryTitle')}
      </h2>
      <p className="text-body-s text-text-muted">{t('admin.mfa.recoveryDescription')}</p>
      <ul
        aria-label={t('admin.mfa.recoveryTitle')}
        className="grid grid-cols-2 gap-2 rounded-md border border-border-subtle bg-bg-muted p-3 font-mono text-body-s"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <Button variant="secondary" onClick={() => void copy()}>
        {t('admin.mfa.copyCodes')}
      </Button>
      <Button onClick={onDone}>{t('admin.mfa.savedConfirm')}</Button>
    </div>
  );
}
