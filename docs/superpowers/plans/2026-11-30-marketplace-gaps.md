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

- **Schema:** tài khoản ngân hàng của shop (bank, số tài khoản, chủ tài khoản, `verifiedAt`, `verifiedById`) — tạo từ đơn đăng ký khi duyệt + backfill cho shop hiện có từ đơn đã APPROVED; `Vendor.taxpayerType` (`HOUSEHOLD` / `INDIVIDUAL` / `COMPANY`, mặc định `HOUSEHOLD`); yêu cầu rút tiền (`REQUESTED → APPROVED → PAID`, hoặc `REJECTED` / `CANCELLED`; snapshot tài khoản ngân hàng, người yêu cầu / duyệt, mã chuyển khoản, lý do); `PlatformSettings`: `vatWithholdBps`, `pitWithholdBps`, số tiền rút tối thiểu; account / entry type sổ cái mới cho thuế phải nộp và tiền đang chi ra ngân hàng. Postings mới viết trong `@repo/core` (ledger), zero-sum, có test.
- **Thuế:** `release-payouts` khấu trừ thuế cho shop `HOUSEHOLD` / `INDIVIDUAL` theo G2 (làm tròn theo quy tắc Money hiện có, ghi rõ), ví nhận `net − thuế`, bút toán thuế riêng. Báo cáo `GET /v1/platform/tax-withholdings?from&to` (tổng theo shop + CSV).
- **Rút tiền:** `GET/PUT /v1/vendor/bank-account` (owner; sửa → mất xác minh), `POST /v1/vendor/withdrawals` (owner, `@Idempotent()`, khoá ví `FOR UPDATE`, một yêu cầu mở tại một thời điểm), `GET /v1/vendor/withdrawals`, huỷ khi còn `REQUESTED`. Platform (`PLATFORM_ADMIN`): danh sách theo trạng thái, approve / reject (lý do) / mark-paid (mã chuyển khoản), xuất CSV cho lô chuyển khoản, xác minh tài khoản ngân hàng, đổi `taxpayerType`. Email cho shop khi đã chi / bị từ chối (outbox).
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

### Pha B (viết chi tiết sau khi đợt 11 gộp)

- **T12.4 Hậu mãi:** yêu cầu đổi trả sau giao (trong `refundWindowDays`), shop duyệt / từ chối, khách gửi trả, hoàn một phần theo dòng hàng / phí ship, thu hồi sau payout (G4), tranh chấp (khách → sàn phân xử), webhook dispute của Stripe.
- **T12.5 Chat khách ↔ shop + ticket hỗ trợ:** hội thoại theo shop / đơn, realtime SSE như live chat, đính kèm ảnh, ticket gửi sàn.

## Đợt 13 — Tin cậy & khám phá (khung)

- **T13.1 COD (G1):** phương thức COD qua hãng tích hợp, xác nhận khi giao thành công, đối soát tiền hãng chuyển về.
- **T13.2 Kiểm duyệt sản phẩm:** hàng đợi duyệt trước khi lên sàn, khách báo cáo vi phạm, mã lý do, lịch sử.
- **T13.3 Đánh giá & hỏi đáp:** ảnh, shop trả lời, ẩn / kiểm duyệt, hữu ích, điểm đánh giá shop, Q&A sản phẩm.
- **T13.4 Tìm kiếm:** lọc + sắp xếp khi có từ khoá, facet thuộc tính / thương hiệu / còn hàng, gợi ý khi gõ, bán chạy (`soldCount`), sản phẩm liên quan / đã xem.
- **T13.5 Wishlist + theo dõi shop + nhắc giỏ bỏ dở + báo có hàng lại / giảm giá.**
- **T13.6 SEO:** sitemap, robots, JSON-LD (Product / Offer / AggregateRating / Organization), hreflang, `metadataBase`, OG.

## Đợt 14 — Khuyến mãi, kho, hiệu năng, vận hành (khung)

- **T14.1 CMS banner / khối trang chủ** do admin quản lý (thay hero hardcode).
- **T14.2 Giá khuyến mãi + flash sale** (giá gốc / giá bán theo lịch, giới hạn số lượng).
- **T14.3 Kho:** nhiều kho, lịch sử xuất nhập, cảnh báo sắp hết, nhập / xuất sản phẩm hàng loạt (CSV).
- **T14.4 Hiệu năng:** cache catalog (Cache-Control + ISR / Redis), tối ưu ảnh, load test (k6).
- **T14.5 Vận hành:** deploy chỉ chạy sau CI xanh, `migrate deploy` khi release, cấu hình Fly riêng cho prod, Sentry + cảnh báo dead-letter, CodeQL + quét dependency npm (phần nào đợt 10 đã làm thì bỏ).
- **T14.6 Gate cuối:** lint / typecheck / test / build / e2e (thêm luồng mới), docs toàn repo.

---

## Ngoài phạm vi (cần chủ repo)

- Xác nhận của kế toán về tỷ lệ + cơ sở tính thuế khấu trừ (G2); luật sư duyệt nội dung pháp lý (G8).
- Hợp đồng + tài khoản GHN / GHTK / MoMo / ZaloPay, khai báo webhook / IPN ở từng hãng.
- FX, hoá đơn điện tử, app mobile native.
