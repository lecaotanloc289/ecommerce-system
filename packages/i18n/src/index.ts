// Messages (vi/en), translator and formatters — framework-agnostic, shared by web + admin.
// React glue (providers, hooks) lives in each app. See packages/i18n/CLAUDE.md.
export * from './locale';
export * from './translator';
export * from './format';
export { en, type WebMessages } from './messages/en';
export { vi } from './messages/vi';
export { adminEn, type AdminMessages } from './messages/admin-en';
export { adminVi } from './messages/admin-vi';
export { errorsEn, errorsVi, type ErrorMessages } from './messages/errors';
export { REFUND_REASON_KEYS } from './order-lifecycle';
