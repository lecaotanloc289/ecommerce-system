'use client';

import * as React from 'react';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@repo/ui';
import { useRouter } from '@/i18n/navigation';
import { useLocale } from '@/i18n/use-locale';
import { deleteAccount, exportAccountData } from '@/lib/api/account';
import { describeError } from '@/lib/api/error-message';
import { exportFileName } from '@/lib/account-data';
import { newIdempotencyKey } from '@/lib/idempotency';
import { useAuth } from '@/store/auth-provider';

/** Saves `text` as a file through a temporary object URL (nothing is kept in storage). */
function saveFile(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * `/account` → "Your data" (decision G7): download everything as JSON (`GET /v1/me/export`) and
 * delete the account (`POST /v1/me/delete`, behind a confirm dialog). After a deletion the session
 * is signed out and the visitor goes home.
 */
export function AccountData() {
  const { locale, t } = useLocale();
  const router = useRouter();
  const { signOut } = useAuth();
  const [exporting, setExporting] = React.useState(false);
  const [exportError, setExportError] = React.useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [understood, setUnderstood] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  // One key per deletion attempt, so a retry after a lost response replays instead of failing.
  const deleteKeyRef = React.useRef<string | null>(null);

  const download = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const data = await exportAccountData();
      saveFile(exportFileName(data.profile.id), JSON.stringify(data, null, 2));
    } catch (e) {
      setExportError(describeError(locale, e));
    } finally {
      setExporting(false);
    }
  };

  const remove = async () => {
    if (deleting || !understood) return;
    setDeleting(true);
    setDeleteError(null);
    deleteKeyRef.current ??= newIdempotencyKey();
    try {
      await deleteAccount(deleteKeyRef.current);
    } catch (e) {
      setDeleteError(describeError(locale, e));
      setDeleting(false);
      return;
    }
    // The account is gone: end the session (revokes the refresh cookie) whatever signOut reports.
    await signOut();
    toast.success(t('accountData.deleted'));
    router.replace('/');
  };

  const openConfirm = (next: boolean) => {
    setConfirmOpen(next);
    if (!next) {
      setUnderstood(false);
      setDeleteError(null);
    }
  };

  return (
    <section aria-labelledby="account-data-title" className="mt-10 flex flex-col gap-4">
      <h2
        id="account-data-title"
        className="font-heading text-h5 font-semibold tracking-tight text-text-primary"
      >
        {t('accountData.title')}
      </h2>

      <Card className="flex flex-col gap-3 p-5">
        <h3 className="text-body-m font-semibold text-text-primary">
          {t('accountData.exportTitle')}
        </h3>
        <p className="text-body-s text-text-muted">{t('accountData.exportBody')}</p>
        {exportError ? (
          <Alert variant="danger">
            <AlertDescription>{exportError}</AlertDescription>
          </Alert>
        ) : null}
        <div>
          <Button variant="secondary" loading={exporting} onClick={() => void download()}>
            {exporting ? t('accountData.exporting') : t('accountData.exportButton')}
          </Button>
        </div>
      </Card>

      <Card className="flex flex-col gap-3 border-danger-border p-5">
        <h3 className="text-body-m font-semibold text-text-primary">
          {t('accountData.deleteTitle')}
        </h3>
        <p className="text-body-s text-text-muted">{t('accountData.deleteBody')}</p>
        <div>
          <Button variant="destructive" onClick={() => openConfirm(true)}>
            {t('accountData.deleteButton')}
          </Button>
        </div>
      </Card>

      <Dialog open={confirmOpen} onOpenChange={openConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('accountData.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>{t('accountData.deleteBody')}</DialogDescription>
          </DialogHeader>
          <label htmlFor="deleteUnderstood" className="flex cursor-pointer items-start gap-3">
            <Checkbox
              id="deleteUnderstood"
              className="mt-0.5"
              checked={understood}
              onCheckedChange={(checked) => setUnderstood(checked === true)}
            />
            <span className="text-body-m text-text-primary">
              {t('accountData.deleteConfirmCheckbox')}
            </span>
          </label>
          {deleteError ? (
            <Alert variant="danger">
              <AlertDescription>{deleteError}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button variant="secondary" onClick={() => openConfirm(false)}>
              {t('accountData.cancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={!understood}
              loading={deleting}
              onClick={() => void remove()}
            >
              {deleting ? t('accountData.deleting') : t('accountData.deleteConfirmButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
