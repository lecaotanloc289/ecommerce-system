# Lấp khoảng trống để vận hành sàn thật (đợt 11–14)

> **Cho agent thực thi:** đọc `CLAUDE.md` gốc + `CLAUDE.md` của workspace mình sửa, rồi đọc **mục 0 "Quyết định"**, **mục 1 "Quy ước"** và **đúng task được giao**. Không làm việc của task khác. Mỗi task kết thúc bằng: test liên quan xanh + docs cập nhật + 1..n commit Conventional Commits trên branch của worktree. Không push, không merge.

**Bối cảnh (2026-11-30):** `dev` có toàn bộ MVP (đợt 0–9) và đang nhận đợt 10 (lint, bảo mật, hiệu năng). Cuộc rà soát ngày 2026-11-30 tìm ra các khoảng trống để vận hành sàn đa shop thật: tiền không rút được, đơn có thể kẹt mãi, thiếu hậu mãi, thiếu thanh toán / vận chuyển nội địa, thiếu công cụ quản trị, pháp lý, tăng trưởng. File này gom chúng thành 4 đợt. Đợt 11 chi tiết; đợt 12–14 là khung, được viết chi tiết khi đợt trước đã merge (đọc code thật trước khi giao).

Đợt 11 tách nhánh từ `dev@593b97f` (đợt 10 chưa merge xong); lead merge đợt 11 vào `dev` **sau** khi đợt 10 xong.

---

## 0. Quyết định (ràng buộc mọi task)

| #   | Quyết định                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | **Vận chuyển + COD dùng tài khoản hãng của sàn** (chủ repo chọn 2026-11-30). Sàn ký GHN/GHTK; shop chỉ bấm tạo vận đơn. Hãng chuyển tiền COD về sàn; COD được ghi **escrow khi giao thành công** rồi chi cho shop như đơn trả trước. Không đổi mô hình escrow / hoa hồng.                                                                                                                                                                                                                             |
| G2  | **Thuế: sàn khấu trừ khi chi tiền cho shop** (NĐ 117/2025) với shop `HOUSEHOLD` / `INDIVIDUAL`; shop `COMPANY` không khấu trừ. Tỷ lệ là tham số `PlatformSettings` (bps, mặc định VAT 100 = 1%, TNCN 50 = 0,5% — **kế toán của chủ repo phải xác nhận**). Cơ sở tính = tiền hàng shop bán (`subtotal − giảm giá của shop`, chưa gồm phí ship) — cũng cần kế toán xác nhận, ghi rõ trong docs. Ghi sổ cái riêng, có báo cáo kỳ để kê khai. Chưa nối hoá đơn điện tử.                                   |
| G3  | **Rút tiền thủ công có duyệt** (thay một phần D15: vẫn **không** tự động chuyển khoản). Shop (chỉ `VENDOR_OWNER`) yêu cầu rút ≤ số dư, tài khoản ngân hàng phải đã xác minh; tiền bị trừ khỏi ví ngay khi yêu cầu (chống rút trùng); `PLATFORM_ADMIN` duyệt → chuyển khoản ngoài hệ thống → đánh dấu đã chi kèm mã giao dịch; từ chối / huỷ → hoàn lại ví. Mọi bút toán zero-sum.                                                                                                                     |
| G4  | **Ví shop chỉ được âm do thu hồi sau payout** (đợt 12, hậu mãi). Lần payout kế tiếp bù trừ trước; không cho rút khi số dư ≤ 0.                                                                                                                                                                                                                                                                                                                                                                        |
| G5  | **Đơn không được kẹt.** Shop từ chối được đơn con `PAID` / `PROCESSING` (có lý do) → hoàn toàn bộ đơn con theo luồng D12. Khách huỷ được đơn con `PAID` chưa được shop nhận → hoàn tiền tự động. Hạn chót là tham số `PlatformSettings`: nhận đơn (mặc định 48h từ khi PAID), gửi hàng (72h từ khi nhận), tự xác nhận đã giao (14 ngày từ khi SHIPPED, cho đơn không có hãng tích hợp). Quá hạn nhận / gửi → `SYSTEM` hoàn tiền; quá hạn giao → `SYSTEM` chuyển DELIVERED (rồi auto-complete như cũ). |
| G6  | **Thông báo có loại.** `Notification` thêm `type` (CRM, ORDER, PAYOUT, SYSTEM) + `data` JSON; thông báo giao dịch (đơn, hoàn tiền, rút tiền) **không** cần consent CRM. Shop (owner + staff) nhận thông báo đơn mới / sắp quá hạn / bị huỷ; khách nhận thông báo đổi trạng thái đơn; email cho đơn mới (shop) và hoàn tiền (khách).                                                                                                                                                                   |
| G7  | **Tài khoản có trạng thái** `ACTIVE` / `BANNED` / `DELETED`. Xoá tài khoản = ẩn danh hoá dữ liệu cá nhân (giữ đơn hàng + snapshot để kế toán), chặn khi còn đơn chưa kết thúc hoặc đang sở hữu shop hoạt động. Xuất dữ liệu cá nhân dạng JSON. Phiên bản điều khoản là hằng số trong `@repo/core`, chấp nhận được ghi nhận (thời điểm + phiên bản).                                                                                                                                                   |
| G8  | **Trang pháp lý là bản nháp vi/en**, có ghi chú trong docs "cần luật sư duyệt trước khi chạy thật". Nội dung đi qua `@repo/i18n` (namespace riêng), không hardcode trong component.                                                                                                                                                                                                                                                                                                                   |
| G9  | **2FA TOTP bắt buộc cho `PLATFORM_STAFF` / `PLATFORM_ADMIN`** trên app admin (OAuth vẫn là yếu tố thứ nhất — không vi phạm Golden Rule #5). Secret mã hoá khi lưu (AES-GCM, khoá env riêng như `ZALO_CREDENTIALS_KEY`), mã khôi phục băm, chống dùng lại mã. Thư viện TOTP đã được kiểm chứng (vd. `otplib`), không tự viết thuật toán. Shop owner được bật tuỳ chọn.                                                                                                                                 |
| G10 | **Audit log append-only**: interceptor ghi tự động mọi mutation thành công dưới `/v1/platform/*` và `/v1/vendor/*` (endpoint mới của các task khác cũng được ghi mà không phải sửa), action lấy từ metadata `@AuditAction()` hoặc suy từ route; body được che (token, secret, số tài khoản). Không có endpoint sửa / xoá log.                                                                                                                                                                         |
| G11 | **Báo cáo tính trực tiếp từ Postgres** (aggregate trên order / sub-order / ledger), không dựng kho dữ liệu riêng; cache Redis ngắn; ngày theo `Asia/Ho_Chi_Minh`; **không bao giờ cộng VND với USD** (tách theo currency).                                                                                                                                                                                                                                                                            |
| G12 | **Địa chỉ Việt Nam 2 cấp** theo sắp xếp đơn vị hành chính 2025 (tỉnh/thành → phường/xã), dữ liệu đóng gói trong repo kèm nguồn; cột `district` cũ giữ nullable cho địa chỉ cũ (migration 2 pha). (Đợt 12.)                                                                                                                                                                                                                                                                                            |
| G13 | **D15 được mở lại theo yêu cầu chủ repo (2026-11-30):** hoàn tiền một phần, tranh chấp, nhiều kho, gợi ý sản phẩm cơ bản nằm trong đợt 12–14. **FX vẫn ngoài phạm vi.**                                                                                                                                                                                                                                                                                                                               |
| G14 | **MoMo, ZaloPay** đi qua interface `PaymentProvider` như VNPay / Stripe, chỉ VND. (Đợt 12.)                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## 1. Quy ước (như đợt 8–10)

- Module mỏng, schema ở `@repo/core`, `DomainError` + error code dịch vi/en, `@Roles`, vendor scope từ `req.user.vendorId` + re-check DB, mutation `@Idempotent()`, rate limit strict cho thao tác nhạy cảm, không `any` / `as unknown as` / `eslint-disable`.
- **Worktree:** mỗi task một worktree `.claude/worktrees/w11-<slug>` trên branch `w11/<slug>`. Chỉ sửa trong worktree của mình. Lần đầu: `pnpm install --frozen-lockfile` → `pnpm db:generate` → build các package (`pnpm turbo run build --filter="./packages/*"`).
- **Migration:** không có DB dùng chung → tạo SQL bằng `prisma migrate diff --from-schema-datamodel <schema cũ> --to-schema-datamodel prisma/schema.prisma --script` vào thư mục **có timestamp được chỉ định trong task**; không DROP index viết tay (xem `packages/db/CLAUDE.md` "Search-index drift"); thay đổi phá huỷ thì 2 pha. Backfill dữ liệu cũ nằm trong cùng migration nếu cần.
- **API thay đổi:** `pnpm sdk:generate` và commit `packages/sdk/openapi.json` + `src/schema.d.ts` (lead generate lại sau merge).
- **Test:** chỉ chạy test liên quan (Docker có sẵn cho Testcontainers; nhiều agent chạy song song nên không chạy cả bộ integration). Tiền: test zero-sum, làm tròn, race (khoá hàng), idempotency replay, ownership (IDOR).
- **Commit:** Conventional Commits tiếng Anh, không `--no-verify`; dòng cuối `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Docs đổi cùng commit với code.
- **File dễ xung đột** (lead gộp khi merge): `schema.prisma`, `PlatformSettings`, enum trong `@repo/core`, catalog i18n, `app.module.ts`, router admin, `CLAUDE.md`. Thêm vào cuối khối liên quan, không sắp xếp lại code có sẵn.

---

## Đợt 11 — Tiền ra, đơn không kẹt, quản trị, pháp lý (song song)

### T11.1 — Rút tiền + khấu trừ thuế (G2, G3) · `w11/payouts` · migration `20261130100000_add_vendor_withdrawals_and_tax`

- **Schema:** tài khoản ngân hàng của shop (bank, số tài khoản, chủ tài khoản, `verifiedAt`, `verifiedById`) — tạo từ đơn đăng ký khi duyệt + backfill cho shop hiện có từ đơn đã APPROVED; `Vendor.taxpayerType` (`HOUSEHOLD` / `INDIVIDUAL` / `COMPANY`, mặc định `HOUSEHOLD` cho shop mới; shop có từ trước migration để `NULL` = chưa xác nhận — `release-payouts` giữ tiền của shop đó cho tới khi admin chọn loại, để không khấu trừ nhầm doanh nghiệp theo mặc định đoán); yêu cầu rút tiền (`REQUESTED → APPROVED → PAID`, hoặc `REJECTED` / `CANCELLED`; snapshot tài khoản ngân hàng, người yêu cầu / duyệt, mã chuyển khoản, lý do); `PlatformSettings`: `vatWithholdBps`, `pitWithholdBps`, số tiền rút tối thiểu; account / entry type sổ cái mới cho thuế phải nộp và tiền đang chi ra ngân hàng. Postings mới viết trong `@repo/core` (ledger), zero-sum, có test.
- **Thuế:** `release-payouts` khấu trừ thuế cho shop `HOUSEHOLD` / `INDIVIDUAL` theo G2 (làm tròn theo quy tắc Money hiện có, ghi rõ), ví nhận `net − thuế`, bút toán thuế riêng. Báo cáo `GET /v1/platform/tax-withholdings?from&to` (tổng theo shop + CSV).
- **Rút tiền:** `GET/PUT /v1/vendor/bank-account` (owner; sửa → mất xác minh), `POST /v1/vendor/withdrawals` (owner, `@Idempotent()`, khoá ví `FOR UPDATE`, một yêu cầu mở tại một thời điểm), `GET /v1/vendor/withdrawals`, huỷ khi còn `REQUESTED`. Platform (`PLATFORM_ADMIN`): danh sách theo trạng thái, approve / reject (lý do) / mark-paid (mã chuyển khoản) / transfer-failed (APPROVED mà chuyển khoản bị trả lại: admin xác nhận chưa chuyển tiền nào → hoàn ví, shop rút lại được), xuất CSV cho lô chuyển khoản, xác minh tài khoản ngân hàng, đổi `taxpayerType`. Email cho shop khi đã chi / bị từ chối (outbox).
- **Admin:** `/vendor/wallet` (thẻ tài khoản ngân hàng, nút rút, lịch sử), `/platform/payouts` (hàng đợi + thao tác + CSV), `/platform/tax` (báo cáo), trang vendor platform (loại người nộp thuế, xác minh ngân hàng).
- **Xong khi:** test core (postings zero-sum, thuế + làm tròn), test job payout có thuế, test tích hợp rút tiền (happy path, vượt số dư → lỗi, hai yêu cầu đồng thời → chỉ một, staff → 403, IDOR, idempotent, reject hoàn ví); docs `CLAUDE.md` gốc (ledger, payout), `workers/jobs`, `server`, `packages/core`, ghi D15 đã thay một phần.

### T11.2 — Vòng đời đơn: từ chối, huỷ, hạn chót, thông báo (G5, G6) · `w11/order-lifecycle` · migration `20261130110000_add_order_sla_and_notification_types`

- **State machine (`@repo/core`):** `PAID → REFUNDED` cho `VENDOR` / `CUSTOMER` / `SYSTEM`, `PROCESSING → REFUNDED` cho `VENDOR` / `SYSTEM`, `SHIPPED → DELIVERED` cho `SYSTEM`. Lý do từ chối / huỷ là mã cố định (+ ghi chú) lưu trên sub-order hoặc refund.
- **Server:** `POST /v1/vendor/sub-orders/:id/reject` (owner + staff), `POST /v1/orders/:orderId/sub-orders/:id/cancel` (khách, chỉ `PAID`) — cả hai tạo refund toàn bộ đơn con qua luồng D12 hiện có (trả kho như hiện tại), `@Idempotent()`.
- **Worker:** job lặp `enforce-sub-order-sla` theo G5 (theo lô, khoá order trước như `auto-complete-sub-orders`, idempotent khi chạy lại); nhắc shop trước hạn nhận đơn (một lần). `PlatformSettings`: `vendorAcceptHours`, `vendorShipHours`, `autoDeliverDays`.
- **Thông báo (G6):** `Notification.type` + `data`; ghi trong cùng transaction / qua outbox; khách: đổi trạng thái đơn con; shop (owner + staff): đơn mới, sắp quá hạn, bị huỷ / hoàn. Email: đơn mới cho shop, hoàn tiền thành công / bị từ chối / huỷ cho khách (vi/en theo locale người nhận).
- **Admin:** nút "Từ chối" có lý do, nhãn đếm ngược hạn chót trong danh sách đơn, chuông thông báo trong portal vendor (dùng `/v1/me/notifications`).
- **Storefront:** nút huỷ + lý do trên trang chi tiết đơn khi được phép; hiển thị lý do từ chối; thông báo đơn trong `/account/notifications` (link tới đơn).
- **Xong khi:** test state machine, test tích hợp (sai trạng thái → 409, IDOR, idempotent, kho trả lại, ledger D12), test job SLA (biên đúng hạn / quá hạn, chạy lại không nhân đôi), test template email; docs `server`, `workers/jobs`, `apps/*`, `packages/core`, `CLAUDE.md` gốc (state machine).

### T11.3 — Quản trị nội dung: danh mục, coupon, hồ sơ shop, hoa hồng · `w11/catalog-admin` · migration `20261130120000_add_catalog_admin_fields`

- **Danh mục:** `/v1/platform/categories` — tạo, sửa (bản dịch vi/en: tên + slug unique theo locale), đổi cha (chặn vòng lặp), sắp xếp, `commissionBpsOverride`, lưu trữ (không xoá khi còn sản phẩm). Trang `/platform/categories` dạng cây.
- **Hoa hồng riêng theo shop:** `PUT /v1/platform/vendors/:id/commission` (`PLATFORM_ADMIN`, null = mặc định) + hiển thị ở trang vendors.
- **Coupon:** platform (`/v1/platform/coupons`) và shop (`/v1/vendor/coupons`): tạo, sửa (chỉ trường an toàn khi đã có lượt dùng), bật / tắt, thống kê lượt dùng; theo đúng model `Coupon` + quy tắc pricing hiện có. Thêm xem trước giá: `POST /v1/cart/price-preview` (mã coupon + lựa chọn ship → giá chính xác qua `priceOrder`, không giữ kho) để trang review checkout hết "ước tính". Trang CRM chiến dịch chọn voucher từ danh sách thay vì gõ ULID.
- **Hồ sơ shop:** `GET/PUT /v1/vendor/profile` (owner): tên hiển thị, logo (upload `vendor-logo` có sẵn), banner (purpose upload mới), mô tả, chính sách đổi trả / giao hàng (vi/en), giờ hỗ trợ. Slug không đổi. Trang shop trên storefront hiển thị banner + chính sách. Admin `/vendor/settings` (hoặc tương đương).
- **Xong khi:** test tích hợp (vòng lặp cây → lỗi, slug trùng → 409, quyền, coupon đang dùng không đổi được giá trị, preview = giá checkout thật), test trang admin; docs.

### T11.4 — Tài khoản & pháp lý (G7, G8) · `w11/accounts-legal` · migration `20261130130000_add_user_status_and_terms`

- **Khoá tài khoản:** `POST /v1/platform/users/:id/ban|unban` (`PLATFORM_ADMIN`, lý do, không tự khoá / khoá admin khác). Người bị khoá: OAuth login và refresh bị từ chối (error code), access token đang sống bị chặn qua cờ Redis kiểm tra trong guard (rẻ, không query DB mỗi request). Trang user detail trong `/platform/users`.
- **Xoá tài khoản:** `POST /v1/me/delete` (xác nhận) theo G7: ẩn danh hoá hồ sơ, xoá địa chỉ / OAuth identity / giỏ / thông báo, thu hồi consent CRM (ghi `CrmConsentEvent`), review giữ lại dưới tên ẩn danh, thu hồi phiên. **Xuất dữ liệu:** `GET /v1/me/export` (JSON, rate limit strict).
- **Điều khoản:** `TERMS_VERSION` trong core; `POST /v1/me/accept-terms`; storefront hỏi chấp nhận sau đăng nhập khi phiên bản cũ / chưa có, checkout yêu cầu đã chấp nhận; đơn đăng ký bán hàng ghi phiên bản thoả thuận người bán.
- **Trang pháp lý + footer:** `/terms`, `/privacy`, `/cookies`, `/returns-policy`, `/shipping-policy`, `/about`, `/contact`, `/faq` (vi/en, bản nháp theo G8), nối mọi link footer đang chết; banner đồng ý cookie (cookie first-party, lưu lựa chọn). Storefront `/account` thêm mục xoá tài khoản + tải dữ liệu.
- **Xong khi:** test tích hợp (ban chặn login + refresh + access token, unban, xoá bị chặn khi còn đơn mở, ẩn danh đúng, export không lộ dữ liệu người khác), test trang; docs (ghi "bản nháp cần luật sư duyệt").

### T11.5 — Audit log + 2FA admin + quản lý phiên (G9, G10) · `w11/audit-mfa` · migration `20261130140000_add_audit_log_and_mfa`

- **Audit log:** model append-only (actor, vai trò, vendor, action, target type / id, requestId, ip, metadata đã che, thời điểm) + interceptor theo G10 + `GET /v1/platform/audit-logs` (lọc actor / action / target / thời gian, cursor; `PLATFORM_ADMIN`) + `GET /v1/vendor/audit-logs` (owner, chỉ shop mình). Trang `/platform/audit`.
- **2FA (G9):** đăng ký (otpauth URI → QR, xác nhận bằng mã), xác minh, mã khôi phục dùng một lần, tắt / đặt lại (admin khác đặt lại cho người mất thiết bị, có audit). Token cấp sau khi xác minh mang claim MFA; refresh giữ claim theo family; guard platform yêu cầu claim khi `ADMIN_MFA_REQUIRED` (mặc định bật ở production, tắt ở dev / e2e). Khoá tạm sau N lần sai. Màn hình bắt buộc đăng ký / nhập mã trong app admin sau OAuth.
- **Phiên:** chỉ mục phiên theo user trong Redis → `GET /v1/me/sessions`, `DELETE /v1/me/sessions/:id`, `POST /v1/me/sessions/revoke-all`; hàm `revokeAllForUser` để T11.4 (khoá tài khoản) nối vào khi merge.
- **Xong khi:** test (cửa sổ TOTP, mã dùng lại bị chặn, mã khôi phục một lần, guard đòi MFA, audit ghi + che dữ liệu, user không xem được log shop khác, revoke-all); `.env.example` + `docs/ci-cd-plan.md` (khoá mới), docs `server` (Auth), `apps/admin`.

### T11.6 — Báo cáo & dashboard (G11) · `w11/analytics` · không cần migration (trừ index nếu đo thấy cần: `20261130150000_add_analytics_indexes`)

- **Platform:** `GET /v1/platform/analytics/summary|timeseries|top-vendors|top-categories?from&to&currency` — GMV (đơn đã thanh toán), số đơn, AOV, doanh thu hoa hồng (ledger), hoàn tiền, shop hoạt động, khách mới. Đếm cho hàng đợi (`/v1/platform/analytics/queues`: đơn đăng ký chờ, refund chờ…) thay cho đếm bằng list giới hạn 100.
- **Shop:** `GET /v1/vendor/analytics/summary|timeseries|top-products` (owner + staff; không lộ ví / payout cho staff) + `GET /v1/vendor/sub-orders/counts` theo trạng thái.
- **Admin:** dashboard platform + vendor có biểu đồ (thư viện nhỏ hoặc SVG tự vẽ, có màu theo token), chọn khoảng thời gian, xuất CSV.
- **Xong khi:** test tích hợp với dữ liệu mẫu (2 currency không cộng lẫn, refund trừ đúng, biên ngày theo giờ VN, staff không thấy số liệu ví), test trang; docs.

---

## Đợt 12 — Thanh toán & vận chuyển nội địa, hậu mãi

**Pha A** (T12.1–T12.3) chạy song song với đợt 11, tách nhánh từ `w11/plan` — ít đụng code đợt 11. **Pha B** (T12.4–T12.5) chỉ bắt đầu khi đợt 11 đã gộp (cần luồng refund / `Notification.type` mới của T11.1–T11.2).

### T12.1 — Địa chỉ VN 2 cấp + phí ship theo vùng / cân nặng (G12) · `w12/address-rates` · migration `20261130200000_add_vn_divisions_and_shipping_rates`

- **Dữ liệu hành chính:** danh mục chính thức sau sắp xếp 2025 (34 tỉnh / thành → phường / xã, mã chính thức) lấy từ nguồn công khai đáng tin cậy, đóng gói JSON trong repo (vd. `@repo/core` hoặc `packages/db` seed) kèm nguồn + ngày lấy trong docs. Không bịa dữ liệu: không lấy được nguồn thì báo `blocked`. Bảng tỉnh / phường-xã trong DB (seed idempotent) + `GET /v1/divisions/provinces`, `GET /v1/divisions/provinces/:code/wards` (public, cache dài).
- **Địa chỉ (2 pha):** `Address` + snapshot địa chỉ trên `SubOrder` thêm `provinceCode`, `wardCode` (nullable cho dữ liệu cũ); `district` thành nullable, không xoá. Địa chỉ mới bắt buộc mã hợp lệ; tên tỉnh / xã lưu kèm để hiển thị. Form địa chỉ storefront chọn tỉnh → phường / xã (tìm kiếm được).
- **Cân nặng:** `ProductVariant.weightGrams` (+ kích thước tuỳ chọn), bắt buộc khi publish sản phẩm mới; form sản phẩm admin.
- **Phí ship:** `ShippingMethod` có kiểu `FLAT` (như cũ) hoặc `TABLE`: bảng giá theo vùng (nội tỉnh / nội vùng / liên vùng — vùng suy từ tỉnh kho của shop và tỉnh nhận) × bậc cân nặng; ngưỡng free-ship theo shop (tuỳ chọn). Shop khai báo tỉnh gửi hàng. `GET /v1/cart/shipping-options` và checkout tính phí theo địa chỉ + tổng cân nặng bằng hàm thuần trong `@repo/core` (cùng một hàm cho hiển thị và checkout). Phương thức kiểu `CARRIER` (báo giá hãng) để T12.2 cắm vào: định nghĩa interface, chưa gọi hãng.
- **Xong khi:** test hàm phí (biên bậc cân, free-ship, vùng), test tích hợp (địa chỉ mã sai → 422, checkout = giá hiển thị), test form; docs (`apps/client/CLAUDE.md` bỏ mô tả "rate calculator" cũ không tồn tại, thay bằng thực tế).

### T12.2 — GHN + GHTK (G1) · `w12/carriers` · migration `20261130210000_add_shipments`

- **Package mới `@repo/shipping`** (pure, như `@repo/payments`): interface `ShippingCarrier` (báo giá, tạo vận đơn, huỷ, lấy nhãn in, tra trạng thái, xác thực + phân tích webhook) + adapter GHN, GHTK theo tài liệu API **hiện hành** của hãng (kiểm tra cách hãng nhận địa chỉ sau sắp xếp 2025 — nếu hãng còn dùng mã quận/phường riêng thì làm bước ánh xạ qua API master-data của hãng, có cache + bảng ghi đè thủ công) + adapter fake cho dev / e2e. Cấu hình bằng tham số factory (tài khoản của sàn, G1), `fetch` tiêm được, timeout. Test với HTTP giả.
- **Server:** model `Shipment` (sub-order, hãng, mã vận đơn, trạng thái chuẩn hoá, phí, COD = 0 ở đợt này, lịch sử sự kiện). Shop tạo vận đơn cho đơn con `PROCESSING` (`POST /v1/vendor/sub-orders/:id/shipments`, `@Idempotent()`, cân nặng từ dòng hàng) → SHIPPED; huỷ vận đơn khi hãng cho phép; `GET` nhãn in. Webhook `POST /v1/webhooks/shipping/:carrier` (xác thực theo hãng, replay an toàn) → DELIVERED / giao thất bại (lưu sự kiện; trạng thái thất bại hiển thị, chưa đổi state machine ngoài những gì T11.2 có) qua outbox như webhook thanh toán. Ship thủ công (nhập mã) vẫn giữ.
- **Admin + storefront:** nút "Tạo vận đơn" + in nhãn ở chi tiết đơn của shop; timeline vận chuyển trên trang đơn của khách (link tra cứu của hãng).
- **Env:** `SHIPPING_PROVIDER` (`fake` mặc định dev / test, cấm `fake` ở production như live), khoá GHN / GHTK, secret webhook — cập nhật `.env.example`, `docs/ci-cd-plan.md`.
- **Xong khi:** test adapter (ký / xác thực webhook, ánh xạ trạng thái, lỗi hãng), test tích hợp (tạo vận đơn sai trạng thái → 409, IDOR, webhook giả chữ ký → 401, replay không nhân đôi, DELIVERED đúng transition); docs package mới + `server` + `CLAUDE.md` gốc (map monorepo).

### T12.3 — MoMo + ZaloPay (G14) · `w12/wallets` · migration `20261130220000_add_momo_zalopay_providers`

- **`@repo/payments`:** adapter MoMo (cổng thanh toán v2: tạo giao dịch, IPN + chữ ký HMAC, refund, tra cứu giao dịch / refund) và ZaloPay (v2: tạo đơn, callback + MAC, refund, tra cứu) theo tài liệu hiện hành; chỉ VND; test với HTTP giả + vector chữ ký từ tài liệu.
- **Server / worker:** enum `PaymentProvider` thêm `MOMO`, `ZALOPAY`; webhook / IPN như VNPay (xác thực, idempotent, ledger escrow IN khi CONFIRMED); handler `payment.requested` + `refund.requested` + `reconcile-pending-refunds` hỗ trợ hai provider mới; return URL.
- **Storefront:** lựa chọn MoMo / ZaloPay ở checkout (chỉ giỏ VND), trang chờ thanh toán như hiện có.
- **Env:** khoá sandbox / production của từng cổng, `.env.example`, `docs/ci-cd-plan.md` (URL IPN cần khai báo với cổng).
- **Xong khi:** test adapter (chữ ký đúng / sai, ánh xạ trạng thái), test tích hợp IPN (chữ ký sai → bị từ chối, replay, số tiền lệch → không xác nhận), test handler worker; docs `packages/payments`, `server`, `workers/jobs`.

### Pha B — tách nhánh từ `w11/integration` (đợt 11 đã gộp)

### T12.4 — Hậu mãi: đổi trả, hoàn một phần, thu hồi sau payout, tranh chấp (G4) · `w12/after-sales` · migration `20261201100000_add_returns_partial_refunds_disputes`

- **Hoàn một phần:** một sub-order có thể có nhiều refund miễn tổng ≤ số đã thanh toán (thay ràng buộc "tối đa một refund active" bằng kiểm tra tổng trong transaction có khoá); số tiền theo dòng hàng × số lượng (+ phí ship tuỳ chọn); hoa hồng của phần hoàn được đảo theo tỉ lệ; tính payout (D7) + khấu trừ thuế (G2) trừ phần đã hoàn. Postings trong `@repo/core`, zero-sum, có test. Admin platform hoàn một phần được từ console.
- **Đổi trả:** khách yêu cầu trên đơn con DELIVERED / COMPLETED trong `refundWindowDays` kể từ khi giao: chọn dòng + số lượng, mã lý do, ghi chú, ảnh bằng chứng (purpose upload mới). Yêu cầu mở **tạm dừng** auto-complete và payout của đơn con đó. Shop duyệt / từ chối (lý do) trong `returnResponseHours` (mặc định 72, quá hạn → chuyển sàn phân xử); duyệt → khách gửi trả (nhập mã vận đơn; vận đơn hãng để sau) → shop xác nhận đã nhận → hoàn một phần tự động (trả kho tuỳ chọn). Hoàn không cần trả hàng (shop chọn) cũng được.
- **Tranh chấp:** khách khiếu nại lên sàn khi bị từ chối / quá hạn; `PLATFORM_STAFF` xem bằng chứng hai bên, `PLATFORM_ADMIN` quyết (hoàn toàn bộ / một phần / bác). Webhook Stripe `charge.dispute.*` → bản ghi dispute, tạm dừng payout, admin xem; thua → xử lý như refund (thu hồi nếu đã payout).
- **Thu hồi sau payout (G4):** refund / dispute sau khi đã payout → ví shop bị trừ (có thể âm), payout sau bù trừ trước, không cho rút khi số dư ≤ 0; bút toán zero-sum.
- **Thông báo + UI:** thông báo / email từng bước cho khách và shop (dùng `Notification.type` của T11.2); storefront: nút "Yêu cầu trả hàng" + theo dõi trạng thái trên trang đơn; admin: `/vendor/returns`, `/platform/disputes`.
- **Xong khi:** test core (hoàn một phần nhiều lần, đảo hoa hồng, thuế, thu hồi âm ví), test tích hợp (quá hạn đổi trả → 409, tổng hoàn > đã trả → 409, race hai refund đồng thời, payout bị tạm dừng khi có yêu cầu mở, webhook dispute giả chữ ký, IDOR), test trang; docs (D12 cũ được thay — ghi rõ).

### T12.5 — Chat khách ↔ shop + ticket hỗ trợ · `w12/messaging` · migration `20261201110000_add_conversations_and_tickets`

- **Chat:** hội thoại (khách, shop, ngữ cảnh tuỳ chọn: sản phẩm / đơn con), tin nhắn (người gửi, nội dung, ảnh đính kèm qua purpose upload mới, đã đọc theo từng bên). Realtime qua SSE + Redis pub/sub như live chat (`server/src/live/realtime`), rate limit, giới hạn độ dài. Owner + staff của shop trả lời. Quy tắc liên hệ CRM: shop không thấy email / SĐT khách. Thông báo tin mới (type mới `MESSAGE`), gộp để không spam. Khách / shop báo cáo hội thoại → sàn xem.
- **Ticket hỗ trợ:** khách hoặc shop gửi sàn (chủ đề, loại, đơn liên quan, tin nhắn, đính kèm), trạng thái `OPEN → PENDING → RESOLVED → CLOSED`, `PLATFORM_STAFF` nhận / trả lời / đóng, email khi có phản hồi. Trang `/contact` (T11.4) dẫn tới ticket khi đã đăng nhập.
- **UI:** storefront nút "Chat với shop" (trang sản phẩm / shop / đơn), `/account/messages`, `/account/support`; admin `/vendor/messages`, `/vendor/support`, `/platform/support`.
- **Xong khi:** test tích hợp (người ngoài hội thoại không đọc / gửi được, staff shop khác không thấy, SSE chỉ đẩy cho thành viên, rate limit, ticket chỉ chủ ticket + staff sàn xem), test trang; docs.

## Đợt 13 — Tin cậy & khám phá

**T13.1 COD** chạy sau khi T12.2 (GHN / GHTK) đã gộp. **T13.2–T13.6** tách nhánh từ `w11/integration`, song song với pha B đợt 12.

### T13.1 — COD qua hãng của sàn (G1) · `w13/cod` (từ `w12/integration` = `w11/integration` + đợt 12A) · migration `20261201190000_add_cod`

- **Điều kiện:** `PaymentProvider.COD`; checkout chỉ cho COD khi giỏ VND, mọi đơn con giao bằng hãng tích hợp (phương thức kiểu `CARRIER`), tổng ≤ `codMaxAmount` (`PlatformSettings`, mặc định 5 000 000 ₫), khách chưa vượt `codRefusalLimit` lần từ chối nhận hàng. Server kiểm tra lại, không tin client.
- **Luồng tiền (G1):** đặt COD **không** ghi sổ cái. Đơn con được xử lý như đã xác nhận (shop nhận đơn, tạo vận đơn với số tiền thu hộ = số phải trả của đơn con) nhưng tiền chưa có. Webhook hãng "giao thành công + đã thu" → bản ghi thu hộ theo đơn con + **escrow IN cho đơn con đó** (zero-sum) → các bước sau như đơn trả trước. Đơn nhiều shop thu theo từng vận đơn.
- **Giao thất bại / từ chối nhận:** hoàn về → đơn con huỷ, trả kho khi shop xác nhận nhận lại, không hoàn tiền (chưa thu), tăng bộ đếm từ chối của khách; phí ship chiều về ghi nhận để xử lý sau (không trừ ví shop tự động).
- **Huỷ trước khi gửi** (khách / shop / hạn chót SLA của T11.2): huỷ + trả kho, không tạo refund.
- **Đối soát:** sàn ghi nhận đợt hãng chuyển tiền (API đối soát của hãng nếu có, nếu không thì nhập CSV) khớp với các khoản thu hộ; lệch → báo cáo. `codPayoutAfterRemittance` (mặc định bật): payout đơn COD chỉ sau khi khoản thu đã được đối soát.
- **UI:** lựa chọn COD ở checkout (nêu rõ điều kiện), số tiền thu hộ trên vận đơn của shop, trang `/platform/cod` (khoản chờ đối soát, nhập đợt chuyển tiền, chênh lệch).
- **Xong khi:** test (không có bút toán trước khi thu, đơn 2 shop giao lệch ngày, từ chối nhận → huỷ + trả kho + không payout, số tiền thu lệch bị gắn cờ, payout chờ đối soát, điều kiện checkout từ chối đúng), docs (`CLAUDE.md` gốc mục luồng tiền, `server`, `workers/jobs`, `packages/shipping`).

### T13.2 — Kiểm duyệt sản phẩm + báo cáo vi phạm · `w13/moderation` · migration `20261201120000_add_product_moderation_and_reports`

- `ProductStatus` thêm `PENDING_REVIEW`, `REJECTED`. `PlatformSettings.productReviewRequired` (mặc định bật): publish → `PENDING_REVIEW`; shop được đánh dấu tin cậy (`Vendor.isTrusted`, platform đặt) lên thẳng `ACTIVE`. Sửa nội dung (tên, mô tả, ảnh, danh mục) của sản phẩm `ACTIVE` vẫn giữ hiển thị nhưng vào hàng đợi hậu kiểm. Platform duyệt / từ chối với mã lý do + ghi chú; shop sửa rồi gửi lại. Lịch sử kiểm duyệt (append-only).
- **Báo cáo vi phạm:** khách đã đăng nhập báo cáo **sản phẩm** hoặc **shop** (mã lý do, ghi chú, rate limit, chống trùng); hàng đợi platform → khoá sản phẩm / tạm ngưng shop (luồng có sẵn) / bỏ qua. (Báo cáo đánh giá thuộc T13.3.)
- **UI:** `/platform/moderation` (hàng đợi duyệt, hậu kiểm, báo cáo); shop thấy trạng thái + lý do; storefront nút "Báo cáo" trên trang sản phẩm / shop.
- **Xong khi:** test tích hợp (publish chờ duyệt không lên storefront, shop tin cậy lên thẳng, từ chối có lý do, báo cáo trùng bị chặn, staff vs admin), test trang; docs + seed (sản phẩm demo vẫn ACTIVE).

### T13.3 — Đánh giá nâng cao + hỏi đáp sản phẩm · `w13/reviews-qa` · migration `20261201130000_add_review_media_and_questions`

- **Đánh giá:** tối đa 5 ảnh (purpose upload mới), sửa / xoá đánh giá của mình (trong N ngày), shop trả lời (một câu trả lời, sửa được), "hữu ích", báo cáo đánh giá, platform ẩn / hiện có lý do, nhãn "đã mua hàng", sắp xếp (mới / hữu ích / sao), lọc theo sao. Điểm sản phẩm loại đánh giá bị ẩn; **điểm shop** (`ratingAvg`, `ratingCount` trên Vendor, cập nhật trong transaction) hiển thị ở trang shop + thẻ sản phẩm.
- **Hỏi đáp:** khách hỏi trên trang sản phẩm; owner / staff shop trả lời; platform ẩn; thông báo cho shop (câu hỏi mới) và người hỏi (có trả lời).
- **UI:** storefront phần đánh giá + Q&A trên trang sản phẩm, điểm shop; admin `/vendor/reviews` (trả lời đánh giá + câu hỏi), platform kiểm duyệt đánh giá / câu hỏi bị báo cáo.
- **Xong khi:** test tích hợp (chỉ người mua viết được, sửa quá hạn → 409, shop chỉ trả lời sản phẩm của mình, đánh giá ẩn không tính điểm, điểm shop đúng), test trang; docs.

### T13.4 — Tìm kiếm & khám phá · `w13/search` · migration `20261201140000_add_search_facets_and_sold_count`

- `GET /v1/search` nhận bộ lọc (danh mục, shop, giá, sao, còn hàng, thuộc tính biến thể, thương hiệu — `Product.brand` tuỳ chọn) + sắp xếp (liên quan / mới / giá / sao / bán chạy) + trả facet đếm. `GET /v1/search/suggest?q` (sản phẩm, danh mục, shop; trigram, cache Redis ngắn). `Product.soldCount` cập nhật khi thanh toán được xác nhận / hoàn (trong transaction hoặc outbox) → sort bán chạy + khối "Bán chạy" trang chủ. Sản phẩm liên quan tốt hơn (cùng danh mục + thường mua cùng, đơn giản).
- **Storefront:** bảng lọc + chip facet trên `/search` và trang danh mục, ô tìm kiếm gợi ý khi gõ (bàn phím + screen reader), dải "Đã xem gần đây" (lưu phía trình duyệt, chỉ slug).
- Index mới theo `packages/db/CLAUDE.md` "Search-index drift"; đo `EXPLAIN` trên dữ liệu seed lớn hơn nếu thêm index.
- **Xong khi:** test tích hợp (lọc kết hợp từ khoá, facet đếm đúng, bán chạy cập nhật khi xác nhận / hoàn), test component; docs.

### T13.5 — Wishlist, theo dõi shop, nhắc giỏ bỏ dở, báo có hàng / giảm giá · `w13/engagement` · migration `20261201150000_add_wishlist_follows_and_alerts`

- **Wishlist** (`/account/wishlist`, nút tim trên thẻ + trang sản phẩm, bật lại nút navbar đang disabled). **Theo dõi shop** + số người theo dõi trên trang shop; khi shop lên live → thông báo in-app cho người theo dõi (thay placeholder trong `workers/jobs` live-session). Theo dõi **không** phải consent marketing.
- **Báo có hàng lại:** đăng ký trên biến thể hết hàng; tồn kho từ 0 lên > 0 → outbox → thông báo in-app + email (một lần mỗi đăng ký). **Giảm giá:** giá biến thể trong wishlist giảm → thông báo in-app.
- **Nhắc giỏ bỏ dở:** giỏ server có hàng, không đổi quá `cartReminderHours` (mặc định 24) → một nhắc in-app; email chỉ khi người dùng bật nhận email từ sàn (tuỳ chọn mới trong `/account/preferences`, mặc định tắt, ghi consent như CRM). Tối đa một lần mỗi giỏ mỗi 7 ngày.
- **Xong khi:** test tích hợp + job (chỉ gửi một lần, không gửi khi chưa consent email, biên thời gian), test trang; docs.

### T13.6 — SEO · `w13/seo` · không migration

- `app/sitemap.ts` (sitemap index + trang theo locale cho sản phẩm / danh mục / shop, phân trang qua API, ≤ 50k URL mỗi file), `app/robots.ts` (chặn account / checkout / cart / kết quả search), JSON-LD (`Product` + `Offer` + `AggregateRating` + `BreadcrumbList` trang sản phẩm; `Organization` + `WebSite`/`SearchAction` trang chủ; shop), `alternates` hreflang vi / en + `x-default`, canonical, `metadataBase` từ env URL công khai, Twitter card. Kiểm tra chạy đúng trên build OpenNext / Workers.
- **Xong khi:** test (sinh sitemap / JSON-LD hợp lệ theo schema.org, hreflang đúng), `next build` xanh; docs `apps/client`.

## Đợt 14 — Khuyến mãi, kho, hiệu năng, vận hành

**14A** (T14.1–T14.3) tách nhánh từ `w11/integration` khi đủ 6 nhánh đợt 11 đã merge. **14B** (T14.4–T14.5) tách từ `dev` khi đợt 10 đã vào `dev` hết (không làm lại việc đợt 10 đã làm). **T14.6** chạy cuối cùng, sau khi mọi nhánh đợt 11–14 đã gộp.

### T14.1 — CMS trang chủ: banner, khối nội dung, thanh thông báo · `w14/cms` · migration `20261201160000_add_home_content`

- Model banner (ảnh desktop / mobile qua purpose upload mới, tiêu đề / mô tả / CTA vi-en, đích là đường dẫn nội bộ hoặc tham chiếu sản phẩm / danh mục / shop đã kiểm tra tồn tại, khung giờ hiển thị, thứ tự, bật / tắt), khối trang chủ (sản phẩm theo danh mục, sản phẩm chọn tay, shop nổi bật, bán chạy, hàng mới — tiêu đề vi-en, cấu hình id, thứ tự, khung giờ), thanh thông báo.
- `GET /v1/home` (public, đã giải quyết khung giờ + loại đối tượng đã lưu trữ / bị khoá, cache ngắn), `/v1/platform/home/*` (`PLATFORM_ADMIN` + MFA). Admin `/platform/home` (sắp xếp, xem trước theo locale).
- Storefront trang chủ dựng từ API, bỏ hero hardcode (link chết), có fallback khi rỗng, cùng tồn tại với sự kiện theo mùa.
- **Xong khi:** test (khung giờ, tham chiếu sai → 422, đối tượng bị khoá không hiển thị, thứ tự), test component; docs.

### T14.2 — Giá khuyến mãi + flash sale · `w14/promotions` · migration `20261201170000_add_sale_prices_and_flash_sales`

- Biến thể có giá gốc (gạch ngang) + giá bán theo lịch do shop đặt. **Một hàm thuần trong `@repo/core`** quyết định giá hiệu lực tại thời điểm t — dùng cho catalog, giỏ, price preview, checkout. `OrderItem` snapshot giá đã trả (+ giá gốc).
- Flash sale do sàn tổ chức: chiến dịch (khung giờ), shop đăng ký biến thể, sàn duyệt; mỗi mục có giá, số lượng giới hạn, giới hạn mỗi khách. Giữ suất atomic khi checkout (`UPDATE … WHERE sold < limit`), trả suất khi hết hạn thanh toán / huỷ / hoàn. Storefront: khối flash sale + đếm ngược trên trang chủ, trang `/flash-sale`, nhãn giảm giá trên thẻ sản phẩm. Admin: shop đăng ký, sàn duyệt / quản lý.
- **Xong khi:** test biên thời gian, chống bán vượt khi đồng thời, giới hạn mỗi khách, hết hạn trả suất, giá checkout = giá hiển thị; docs.

### T14.3 — Kho: nhiều kho, lịch sử xuất nhập, cảnh báo sắp hết, nhập / xuất hàng loạt · `w14/inventory` · migration `20261201180000_add_warehouses_and_stock_movements`

- Kho theo shop (tên, địa chỉ có mã tỉnh / phường-xã), migration tạo kho mặc định từ tồn kho hiện có; tồn theo (biến thể, kho). **2 pha:** `ProductVariant.stockOnHand/stockReserved` giữ làm tổng, cập nhật trong cùng transaction để code đọc cũ vẫn đúng. Checkout giữ hàng từ một kho đủ hàng (ưu tiên kho mặc định), atomic. T12.1 (địa chỉ gửi hàng của shop) → kho mặc định là nơi gửi; ghi chú cho lead.
- Lịch sử xuất nhập append-only (nhập, điều chỉnh, giữ / trả / chốt bán, trả hàng, chuyển kho) có người thực hiện; trang lịch sử.
- Ngưỡng sắp hết theo biến thể (mặc định theo shop) → thông báo in-app cho shop một lần mỗi lần vượt ngưỡng.
- Xuất / nhập CSV sản phẩm + biến thể + tồn: xuất toàn bộ; nhập qua upload → worker xử lý, chạy thử (báo lỗi từng dòng, không ghi) rồi áp dụng; chống CSV injection.
- **Xong khi:** test (không bán vượt qua nhiều kho, tổng lịch sử = tồn, nhập lỗi có báo cáo, chạy thử không ghi, cảnh báo một lần); docs.

### T14.4 — Hiệu năng · `w14/perf` (từ `dev` sau đợt 10)

- Cache-Control + stale-while-revalidate cho API catalog public; storefront bỏ `force-dynamic` ở trang có thể cache (ISR / incremental cache của OpenNext Cloudflare nếu hỗ trợ — kiểm chứng); cache Redis cho truy vấn catalog nóng, vô hiệu khi sản phẩm / danh mục đổi; ảnh responsive (resize qua Cloudflare hoặc `srcset`); kịch bản k6 (duyệt, tìm kiếm, checkout) có ngưỡng + hướng dẫn chạy. Mỗi tối ưu có số đo trước / sau.

### T14.5 — Vận hành · `w14/ops` (từ `dev` sau đợt 10)

- Deploy chỉ chạy khi CI xanh; `prisma migrate deploy` khi release API (Fly `release_command` hoặc bước workflow); cấu hình Fly prod riêng (không scale về 0, đủ RAM); deploy `workers/zalo` (Dockerfile + Fly + workflow); Sentry tuỳ chọn theo DSN cho API / worker / web / admin; cảnh báo dead-letter + refund thất bại; CodeQL + Dependabot npm; runbook backup / khôi phục (Neon PITR). Bỏ phần đợt 10 đã làm (đọc `dev` trước).

### T14.6 — Gate cuối · sau khi mọi nhánh đợt 11–14 (và T13.1 COD) đã gộp

- `pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm e2e` xanh, thêm luồng e2e cho rút tiền, huỷ / từ chối đơn, đổi trả, MoMo (fake), vận đơn (fake); docs toàn repo (`CLAUDE.md` gốc: trạng thái, số model) phản ánh đúng code.

---

## Ngoài phạm vi (cần chủ repo)

- Xác nhận của kế toán về tỷ lệ + cơ sở tính thuế khấu trừ (G2); luật sư duyệt nội dung pháp lý (G8).
- Hợp đồng + tài khoản GHN / GHTK / MoMo / ZaloPay, khai báo webhook / IPN ở từng hãng.
- FX, hoá đơn điện tử, app mobile native.
