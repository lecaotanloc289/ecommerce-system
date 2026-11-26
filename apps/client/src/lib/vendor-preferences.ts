import type { UpdateVendorPreference, VendorPreference } from '@repo/core';

/**
 * Pure helpers of `/account/preferences` (server `GET/PUT /v1/me/vendor-preferences`). Each shop
 * row has two switches, both phrased as "receive": marketing = `marketingOptIn`, order
 * follow-ups (thank-you / review request, CRM SERVICE messages) = NOT `serviceOptOut`.
 */
export type PreferenceChannel = 'marketing' | 'service';

/** Whether the switch for `channel` is on for this shop. */
export function receives(pref: VendorPreference, channel: PreferenceChannel): boolean {
  return channel === 'marketing' ? pref.marketingOptIn : !pref.serviceOptOut;
}

/** The `PUT` body for turning `channel` on or off (only that field — the other is untouched). */
export function preferenceUpdate(channel: PreferenceChannel, on: boolean): UpdateVendorPreference {
  return channel === 'marketing' ? { marketingOptIn: on } : { serviceOptOut: !on };
}

/** The list with one shop's row replaced by the server's reply. */
export function replacePreference(
  list: readonly VendorPreference[],
  updated: VendorPreference,
): VendorPreference[] {
  return list.map((p) => (p.vendorId === updated.vendorId ? updated : p));
}
