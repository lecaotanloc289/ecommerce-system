import { NavLink } from 'react-router';
import {
  CRM_MAX_TAGS,
  CrmTagSchema,
  type CrmCampaignStatus,
  type CustomerSegment,
  type Money,
} from '@repo/core';
import { formatMoney, translateError, type AppLocale } from '@repo/i18n';
import { cn } from '@repo/ui';
import { hasAnyRole, VENDOR_OWNER_ROLES } from '@/auth/roles';
import { useCurrentUser } from '@/auth/session';
import { StatusPill, type StatusTone } from '@/components/status-badge';
import { useT } from '@/i18n/use-locale';

/** Query-key root of every vendor CRM query (invalidated after CRM writes). */
export const CRM_KEY = ['vendor', 'crm'] as const;

/** C13: owner-only actions are hidden / disabled for staff in the UI; the API enforces them. */
export function useIsVendorOwner(): boolean {
  return hasAnyRole(useCurrentUser().roles, VENDOR_OWNER_ROLES);
}

const SECTIONS = [
  { to: '/vendor/crm', end: true, labelKey: 'admin.crm.tabs.customers' },
  { to: '/vendor/crm/segments', end: false, labelKey: 'admin.crm.tabs.segments' },
  { to: '/vendor/crm/automations', end: false, labelKey: 'admin.crm.tabs.automations' },
  { to: '/vendor/crm/campaigns', end: false, labelKey: 'admin.crm.tabs.campaigns' },
] as const;

/** Section links shared by the four CRM screens (one sidebar entry, four sub-pages). */
export function CrmNav() {
  const t = useT();
  return (
    <nav
      aria-label={t('admin.crm.sections')}
      className="mb-6 flex flex-wrap gap-1 border-b border-border-subtle"
    >
      {SECTIONS.map((section) => (
        <NavLink
          key={section.to}
          to={section.to}
          end={section.end}
          className={({ isActive }) =>
            cn(
              '-mb-px border-b-2 px-3 py-2 text-body-s font-medium transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus',
              isActive
                ? 'border-brand-solid text-brand-text'
                : 'border-transparent text-text-muted hover:text-text-primary',
            )
          }
        >
          {t(section.labelKey)}
        </NavLink>
      ))}
    </nav>
  );
}

const CAMPAIGN_TONE: Record<CrmCampaignStatus, StatusTone> = {
  DRAFT: 'neutral',
  SCHEDULED: 'info',
  SENDING: 'warning',
  SENT: 'success',
  CANCELLED: 'neutral',
};

export function CampaignStatusBadge({ status }: { status: CrmCampaignStatus }) {
  const t = useT();
  return <StatusPill tone={CAMPAIGN_TONE[status]}>{t(`admin.crm.status.${status}`)}</StatusPill>;
}

const SEGMENT_TONE: Record<CustomerSegment, StatusTone> = {
  NEW: 'info',
  RETURNING: 'success',
  VIP: 'warning',
  AT_RISK: 'danger',
  LAPSED: 'neutral',
};

export function SegmentBadge({ segment }: { segment: CustomerSegment }) {
  const t = useT();
  return <StatusPill tone={SEGMENT_TONE[segment]}>{t(`admin.crm.segment.${segment}`)}</StatusPill>;
}

/** Spend per currency (C2: never summed across currencies). */
export function formatSpend(spend: readonly Money[], locale: AppLocale): string {
  return spend.length === 0 ? '—' : spend.map((money) => formatMoney(money, locale)).join(' · ');
}

/**
 * Comma-separated tag text → normalised tags (core `CrmTagSchema`), or `null` when one is invalid,
 * duplicated or there are more than `CRM_MAX_TAGS`.
 */
export function parseTagList(text: string): string[] | null {
  const tags: string[] = [];
  for (const raw of text.split(',')) {
    if (raw.trim() === '') continue;
    const parsed = CrmTagSchema.safeParse(raw);
    if (!parsed.success) return null;
    tags.push(parsed.data);
  }
  return tags.length <= CRM_MAX_TAGS && new Set(tags).size === tags.length ? tags : null;
}

/**
 * Field errors of a failed core-schema parse, keyed by the first path segment. A custom issue whose
 * message is a domain error code (template rules: links, unknown placeholders) is translated like
 * the API's error; any other issue gets `fallback(field)`.
 */
/** The part of a Zod error this helper reads (the app does not depend on `zod` directly). */
export interface SchemaIssues {
  issues: readonly { path: readonly PropertyKey[]; message: string; params?: unknown }[];
}

export function issuesByField(
  error: SchemaIssues,
  locale: AppLocale,
  fallback: (field: string) => string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = String(issue.path[0] ?? '');
    if (field in result) continue;
    const params = issue.params;
    result[field] = issue.message.startsWith('crm.error.')
      ? translateError(locale, issue.message, isParams(params) ? params : {})
      : fallback(field);
  }
  return result;
}

function isParams(value: unknown): value is Record<string, string | number | boolean> {
  return typeof value === 'object' && value !== null;
}

/** `''` → `null` (empty template = platform default / Vietnamese fallback). */
export function textOrNull(value: string): string | null {
  return value.trim() === '' ? null : value;
}
