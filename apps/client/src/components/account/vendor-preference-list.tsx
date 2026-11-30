'use client';

import * as React from 'react';
import type { VendorPreference } from '@repo/core';
import { Card, Switch } from '@repo/ui';
import { useLocale } from '@/i18n/use-locale';
import { describeError } from '@/lib/api/error-message';
import { fetchVendorPreferences, updateVendorPreference } from '@/lib/api/crm';
import { newIdempotencyKey } from '@/lib/idempotency';
import {
  preferenceUpdate,
  receives,
  replacePreference,
  type PreferenceChannel,
} from '@/lib/vendor-preferences';
import { useAuth } from '@/store/auth-provider';

const CHANNELS: readonly PreferenceChannel[] = ['marketing', 'service'];

type RowNotice = { vendorId: string; kind: 'saved' | 'error'; text: string };

/**
 * `/account/preferences`: one card per shop the user bought from (or already has a preference
 * with), two switches each — marketing opt-in and order follow-ups (service opt-out inverted).
 * Every toggle is one `PUT /v1/me/vendor-preferences/:vendorId` with its own Idempotency-Key.
 */
export function VendorPreferenceList() {
  const { locale, t } = useLocale();
  const { user } = useAuth();
  const [prefs, setPrefs] = React.useState<VendorPreference[] | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [pending, setPending] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<RowNotice | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetchVendorPreferences().then(
      (list) => {
        if (cancelled) return;
        setPrefs(list);
        setLoadFailed(false);
      },
      () => {
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const toggle = async (pref: VendorPreference, channel: PreferenceChannel, on: boolean) => {
    setPending(`${pref.vendorId}:${channel}`);
    setNotice(null);
    try {
      const updated = await updateVendorPreference(
        pref.vendorId,
        preferenceUpdate(channel, on),
        newIdempotencyKey(),
      );
      setPrefs((prev) => (prev ? replacePreference(prev, updated) : prev));
      setNotice({
        vendorId: pref.vendorId,
        kind: 'saved',
        text: t('customerCrm.preferences.saved'),
      });
    } catch (error) {
      setNotice({ vendorId: pref.vendorId, kind: 'error', text: describeError(locale, error) });
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-body-m text-text-muted">{t('customerCrm.preferences.intro')}</p>

      {prefs === null && !loadFailed ? (
        <p role="status" className="text-body-m text-text-muted">
          {t('common.loading')}
        </p>
      ) : null}
      {loadFailed ? (
        <p role="alert" className="text-body-m text-danger-fg">
          {t('customerCrm.preferences.loadFailed')}
        </p>
      ) : null}
      {prefs?.length === 0 ? (
        <p className="text-body-m text-text-muted">{t('customerCrm.preferences.empty')}</p>
      ) : null}

      {prefs && prefs.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {prefs.map((pref) => {
            const rowNotice = notice?.vendorId === pref.vendorId ? notice : null;
            return (
              <li key={pref.vendorId}>
                <Card className="flex flex-col gap-4 p-5">
                  <h2 className="text-body-l font-semibold text-text-primary">{pref.vendorName}</h2>
                  {CHANNELS.map((channel) => {
                    const id = `pref-${pref.vendorId}-${channel}`;
                    return (
                      <div key={channel} className="flex items-start justify-between gap-4">
                        <div className="flex flex-col gap-0.5">
                          <label htmlFor={id} className="text-body-m font-medium text-text-body">
                            {t(`customerCrm.preferences.${channel}`)}
                          </label>
                          <p id={`${id}-hint`} className="text-body-s text-text-muted">
                            {t(`customerCrm.preferences.${channel}Hint`)}
                          </p>
                        </div>
                        <Switch
                          id={id}
                          aria-describedby={`${id}-hint`}
                          checked={receives(pref, channel)}
                          disabled={pending !== null}
                          aria-busy={pending === `${pref.vendorId}:${channel}`}
                          onCheckedChange={(on) => void toggle(pref, channel, on)}
                        />
                      </div>
                    );
                  })}
                  {rowNotice ? (
                    <p
                      role={rowNotice.kind === 'error' ? 'alert' : 'status'}
                      className={
                        rowNotice.kind === 'error'
                          ? 'text-body-s text-danger-fg'
                          : 'text-body-s text-success-fg'
                      }
                    >
                      {rowNotice.text}
                    </p>
                  ) : null}
                </Card>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
