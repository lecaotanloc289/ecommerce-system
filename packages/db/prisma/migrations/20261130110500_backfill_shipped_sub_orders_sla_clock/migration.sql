-- Plan 2026-11-30 T11.2 (G5), data only. The previous migration started the SLA clock of PAID and
-- PROCESSING sub-orders at deploy time, but SHIPPED rows already had `shipped_at`, so the first
-- `enforce-sub-order-sla` run would auto-deliver (and later pay out) every parcel shipped more than
-- `auto_deliver_days` ago, with no window for the buyer. The auto-deliver deadline is measured from
-- GREATEST(shipped_at, accepted_at); setting `accepted_at` to this migration on SHIPPED rows that
-- never got one (shipped before the column existed) gives each of them a full window from deploy.
-- Rows shipped after deploy always have accepted_at <= shipped_at, so their deadline is unchanged.
UPDATE "sub_orders" SET "accepted_at" = (now() AT TIME ZONE 'UTC')
WHERE "status" = 'SHIPPED' AND "accepted_at" IS NULL;
