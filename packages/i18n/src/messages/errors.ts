import type { ErrorCode } from '@repo/core';

// User-facing text for every @repo/core error code (Golden Rule #7: the API sends
// `{ errorCode, params }`, the frontend translates). `Record<ErrorCode, string>` makes a
// missing code a compile error; test/catalog.test.ts checks the same at runtime.
// Messages avoid `{param}` placeholders unless the server is guaranteed to send that param —
// an unfilled placeholder would be shown to the user verbatim.
export type ErrorMessages = Readonly<Record<ErrorCode, string>>;

export const errorsEn: ErrorMessages = {
  'common.error.validation-failed': 'Some fields are invalid. Please check and try again.',
  'common.error.unauthorized': 'Please sign in to continue.',
  'common.error.forbidden': 'You do not have permission to do this.',
  'common.error.not-found': 'We couldn’t find what you were looking for.',
  'common.error.conflict': 'This changed in the meantime. Please refresh and try again.',
  'common.error.rate-limited': 'Too many requests. Please wait a moment and try again.',
  'common.error.internal': 'Something went wrong on our side. Please try again.',
  'idempotency.error.key-required': 'The request is missing a safety key. Please try again.',
  'idempotency.error.key-reused': 'This request was already sent with different details.',
  'idempotency.error.in-progress': 'This request is still being processed. Please wait.',
  'auth.error.token-expired': 'Your session has expired. Please sign in again.',
  'auth.error.token-invalid': 'Your session is invalid. Please sign in again.',
  'auth.error.refresh-revoked': 'You have been signed out. Please sign in again.',
  'auth.error.oauth-failed': 'Sign-in with this provider failed. Please try again.',
  'money.error.currency-mismatch': 'Items in different currencies can’t be combined.',
  'money.error.non-integer': 'The amount is invalid.',
  'money.error.overflow': 'The amount is too large.',
  'money.error.invalid-operand': 'We couldn’t calculate this amount. Please try again.',
  'vendor.error.not-active': 'This shop is not active.',
  'vendor.error.application-already-pending': 'You already have a seller application under review.',
  'vendor.error.application-not-pending': 'This application has already been reviewed.',
  'product.error.not-found': 'This product is no longer available.',
  'product.error.not-available': 'This product can’t be purchased right now.',
  'product.error.variant-not-found': 'This product option is no longer available.',
  'cart.error.quantity-exceeds-stock': 'Not enough stock for the quantity you chose.',
  'cart.error.too-many-lines': 'Your cart has too many different items.',
  'cart.error.purchase-limit-exceeded':
    'This shop sells at most {limit} of this product per customer.',
  'checkout.error.empty-cart': 'Your cart is empty.',
  'checkout.error.out-of-stock': 'Some items are out of stock. Please review your cart.',
  'checkout.error.price-changed': 'Some prices have changed. Please review your order.',
  'checkout.error.address-not-found': 'Please choose a valid delivery address.',
  'checkout.error.shipping-method-invalid': 'The selected shipping method is not available.',
  'checkout.error.shipping-method-missing': 'Please choose a shipping method for every shop.',
  'checkout.error.currency-mismatch': 'All items in an order must use the same currency.',
  'checkout.error.too-many-unpaid-orders':
    'You have too many unpaid orders. Pay or cancel one of them before placing a new order.',
  'checkout.error.too-many-recent-unpaid-orders':
    'You can place at most {limit} orders without paying within 24 hours. Pay an order that is waiting for payment, or place a new order after {retryAt}.',
  'checkout.error.purchase-limit-exceeded':
    'A product in your cart is over its shop’s limit of {limit} per customer (your other orders count too). Please lower its quantity.',
  'coupon.error.not-found': 'This voucher code does not exist.',
  'coupon.error.not-started': 'This voucher is not active yet.',
  'coupon.error.expired': 'This voucher has expired.',
  'coupon.error.min-spend-not-met': 'Your order doesn’t meet this voucher’s minimum spend.',
  'coupon.error.usage-limit-reached': 'This voucher has reached its usage limit.',
  'coupon.error.stack-limit-exceeded': 'You can’t combine this many vouchers.',
  'order.error.not-found': 'We couldn’t find this order.',
  'order.error.invalid-status-transition': 'This order can’t be updated in its current state.',
  'order.error.refund-window-expired': 'The refund window for this order has closed.',
  'payment.error.provider-unavailable':
    'The payment provider is unavailable. Please try again later.',
  'payment.error.signature-invalid': 'The payment could not be verified.',
  'payment.error.amount-mismatch': 'The paid amount does not match the order total.',
  'payment.error.already-confirmed': 'This payment has already been confirmed.',
  'address.error.not-found': 'We couldn’t find this address.',
  'vendor.error.suspended': 'This shop is suspended.',
  'vendor.error.not-found': 'We couldn’t find this shop.',
  'product.error.blocked': 'This product has been blocked by the platform.',
  'sub-order.error.not-found': 'We couldn’t find this shop order.',
  'review.error.not-eligible': 'You can only review a product after it has been delivered.',
  'review.error.already-exists': 'You have already reviewed this product.',
  'upload.error.invalid-key': 'The uploaded file reference is invalid.',
  'upload.error.content-type-not-allowed': 'This file type is not supported.',
  'upload.error.too-large': 'The file is too large.',
  'upload.error.quota-exceeded':
    'You have uploaded too many files today. Please try again tomorrow.',
  'invitation.error.invalid': 'This invitation is invalid or has already been used.',
  'invitation.error.expired': 'This invitation has expired.',
  'invitation.error.email-mismatch':
    'This invitation was sent to a different email than your account.',
  'refund.error.not-refundable': 'This order can’t be refunded.',
  'payment.error.session-not-ready': 'The payment session isn’t ready yet. Please wait a moment.',
  'payment.error.retry-not-allowed':
    'You can’t start a new payment for this order right now. Please refresh the order.',
  'payment.error.provider-currency-unsupported':
    'This payment method doesn’t support the order’s currency. Please choose another one.',
  'product.error.not-publishable':
    'This product can’t be published yet. Add a Vietnamese name and at least one variant with a price above zero.',
  'product.error.variant-in-use':
    'This variant already appears in orders or carts and can’t be removed. Set its stock to 0 instead.',
  'product.error.stock-below-reserved':
    'Stock can’t be lower than the quantity already reserved by pending orders.',
  'crm.error.not-a-customer': 'This person is not a customer of your shop.',
  'crm.error.note-not-found': 'This note could not be found.',
  'crm.error.campaign-not-found': 'This campaign could not be found.',
  'crm.error.campaign-not-editable': 'This campaign can no longer be edited.',
  'crm.error.campaign-limit-reached':
    'You have reached the campaign limit for this week. Please try again next week.',
  'crm.error.coupon-invalid': 'This voucher can’t be used with this campaign.',
  'crm.error.links-not-allowed': 'Links are not allowed in messages to customers.',
  'crm.error.unknown-placeholder':
    'The message uses a placeholder that is not supported. Only customer name, shop name and voucher code are allowed.',
  'crm.error.empty-audience': 'No customers match this audience.',
  'crm.error.unsubscribe-invalid': 'This unsubscribe link is invalid or has expired.',
  'notification.error.not-found': 'This notification could not be found.',
  'zalo.error.account-not-connected': 'No Zalo account is connected to this shop.',
  'zalo.error.login-not-found': 'This Zalo login request has expired. Please start a new one.',
  'zalo.error.unknown-placeholder':
    'The message uses a {{…}} field that doesn’t exist. Please check it.',
  'live.error.not-found': 'We couldn’t find this live session.',
  'live.error.invalid-transition': 'This live session can’t be changed in its current state.',
  'live.error.not-provisioned': 'The live session isn’t ready yet. Please try again in a moment.',
  'live.error.encoder-offline':
    'Your streaming software isn’t connected. Please check it and try again.',
  'live.error.already-live': 'You already have a live session on air.',
  'live.error.not-live': 'This live session isn’t on air.',
  'live.error.product-not-owned': 'Some products don’t belong to your shop.',
  'live.error.product-inactive': 'Some products are no longer available to add to a live session.',
  'live.error.too-many-products': 'This live session has too many products.',
  'live.error.chat-rate-limited': 'You’re sending messages too fast. Please wait a moment.',
  'live.error.chat-muted': 'You can’t chat in this live session.',
  'live.error.webhook-signature-invalid': 'We couldn’t verify this request from the video service.',
  'live.error.stream-provider-unavailable':
    'The video service is temporarily unavailable. Please try again later.',
  'withdrawal.error.not-found': 'Withdrawal not found.',
  'withdrawal.error.invalid-status': 'This withdrawal can no longer be changed this way.',
  'withdrawal.error.open-request-exists':
    'You already have a withdrawal in progress. Wait until it is paid or cancel it first.',
  'withdrawal.error.insufficient-balance': 'The amount is more than your wallet balance.',
  'withdrawal.error.below-minimum': 'The amount is below the minimum withdrawal.',
  'withdrawal.error.bank-account-missing': 'Add a bank account before withdrawing.',
  'withdrawal.error.bank-account-not-verified':
    'Your bank account has not been verified by the platform yet.',
  'withdrawal.error.bank-account-changed':
    'The bank account was changed after you opened it. Review the new details and try again.',
  'category.error.not-found': 'This category does not exist.',
  'category.error.cycle': 'A category cannot be moved under itself or one of its subcategories.',
  'category.error.archived': 'This category is archived. Restore it (or its parent) first.',
  'category.error.has-active-children': 'Archive its subcategories first.',
  'category.error.in-use':
    'This category still has products or subcategories, so it can only be archived.',
  'coupon.error.in-use':
    'This voucher has already been used: only its end date, usage limits and on/off switch can change.',
  'auth.error.account-banned':
    'This account has been suspended by the platform. Contact support if you think this is a mistake.',
  'account.error.open-orders':
    'You still have orders or refunds in progress. Wait until they are finished, then try again.',
  'account.error.owns-vendor':
    'You own a shop on Elma. Contact support to close the shop before deleting your account.',
  'account.error.pending-vendor-application':
    'Your seller application is still under review. Wait for the decision, then try again.',
  'account.error.platform-role':
    'Platform staff accounts can’t be deleted here. Ask an administrator to remove your role first.',
  'terms.error.not-accepted': 'Please accept the Terms of Service before placing an order.',
  'terms.error.version-mismatch':
    'The terms were updated while this page was open. Reload the page to see the latest version.',
  'auth.error.mfa-required': 'Enter your two-step verification code to continue.',
  'auth.error.mfa-code-invalid': 'That code is incorrect or has already been used.',
  'auth.error.mfa-locked': 'Too many wrong codes. Please wait 15 minutes and try again.',
  'auth.error.mfa-not-enrolled': 'Two-step verification is not set up for this account.',
  'auth.error.mfa-already-enabled': 'Two-step verification is already turned on.',
  'auth.error.mfa-unavailable': 'Two-step verification is temporarily unavailable.',
  'auth.error.session-not-found': 'This session no longer exists.',
};

export const errorsVi: ErrorMessages = {
  'common.error.validation-failed': 'Một số thông tin chưa hợp lệ. Vui lòng kiểm tra lại.',
  'common.error.unauthorized': 'Vui lòng đăng nhập để tiếp tục.',
  'common.error.forbidden': 'Bạn không có quyền thực hiện thao tác này.',
  'common.error.not-found': 'Không tìm thấy nội dung bạn yêu cầu.',
  'common.error.conflict': 'Dữ liệu vừa thay đổi. Vui lòng tải lại và thử lại.',
  'common.error.rate-limited': 'Bạn thao tác quá nhanh. Vui lòng đợi một chút rồi thử lại.',
  'common.error.internal': 'Hệ thống đang gặp sự cố. Vui lòng thử lại.',
  'idempotency.error.key-required': 'Yêu cầu thiếu khóa an toàn. Vui lòng thử lại.',
  'idempotency.error.key-reused': 'Yêu cầu này đã được gửi với thông tin khác.',
  'idempotency.error.in-progress': 'Yêu cầu đang được xử lý. Vui lòng đợi.',
  'auth.error.token-expired': 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.',
  'auth.error.token-invalid': 'Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.',
  'auth.error.refresh-revoked': 'Bạn đã bị đăng xuất. Vui lòng đăng nhập lại.',
  'auth.error.oauth-failed': 'Đăng nhập bằng tài khoản này không thành công. Vui lòng thử lại.',
  'money.error.currency-mismatch': 'Không thể gộp các sản phẩm khác loại tiền tệ.',
  'money.error.non-integer': 'Số tiền không hợp lệ.',
  'money.error.overflow': 'Số tiền quá lớn.',
  'money.error.invalid-operand': 'Không thể tính số tiền này. Vui lòng thử lại.',
  'vendor.error.not-active': 'Cửa hàng này hiện không hoạt động.',
  'vendor.error.application-already-pending': 'Bạn đã có một đơn đăng ký bán hàng đang chờ duyệt.',
  'vendor.error.application-not-pending': 'Đơn đăng ký này đã được xét duyệt.',
  'product.error.not-found': 'Sản phẩm này không còn được bán.',
  'product.error.not-available': 'Sản phẩm này hiện không thể mua.',
  'product.error.variant-not-found': 'Phân loại sản phẩm này không còn được bán.',
  'cart.error.quantity-exceeds-stock': 'Không đủ hàng cho số lượng bạn chọn.',
  'cart.error.too-many-lines': 'Giỏ hàng có quá nhiều sản phẩm khác nhau.',
  'cart.error.purchase-limit-exceeded':
    'Cửa hàng chỉ bán tối đa {limit} sản phẩm này cho mỗi khách hàng.',
  'checkout.error.empty-cart': 'Giỏ hàng của bạn đang trống.',
  'checkout.error.out-of-stock': 'Một số sản phẩm đã hết hàng. Vui lòng kiểm tra lại giỏ hàng.',
  'checkout.error.price-changed':
    'Giá một số sản phẩm đã thay đổi. Vui lòng kiểm tra lại đơn hàng.',
  'checkout.error.address-not-found': 'Vui lòng chọn địa chỉ giao hàng hợp lệ.',
  'checkout.error.shipping-method-invalid': 'Phương thức vận chuyển đã chọn không khả dụng.',
  'checkout.error.shipping-method-missing':
    'Vui lòng chọn phương thức vận chuyển cho từng cửa hàng.',
  'checkout.error.currency-mismatch': 'Các sản phẩm trong một đơn hàng phải cùng loại tiền tệ.',
  'checkout.error.too-many-unpaid-orders':
    'Bạn có quá nhiều đơn hàng chưa thanh toán. Hãy thanh toán hoặc hủy một đơn trước khi đặt đơn mới.',
  'checkout.error.too-many-recent-unpaid-orders':
    'Trong 24 giờ, bạn chỉ có thể đặt tối đa {limit} đơn hàng không thanh toán. Hãy thanh toán một đơn đang chờ, hoặc đặt đơn mới sau {retryAt}.',
  'checkout.error.purchase-limit-exceeded':
    'Một sản phẩm trong giỏ vượt giới hạn {limit} sản phẩm mỗi khách của cửa hàng (tính cả các đơn khác của bạn). Vui lòng giảm số lượng.',
  'coupon.error.not-found': 'Mã giảm giá không tồn tại.',
  'coupon.error.not-started': 'Mã giảm giá chưa đến thời gian sử dụng.',
  'coupon.error.expired': 'Mã giảm giá đã hết hạn.',
  'coupon.error.min-spend-not-met': 'Đơn hàng chưa đạt giá trị tối thiểu của mã giảm giá.',
  'coupon.error.usage-limit-reached': 'Mã giảm giá đã hết lượt sử dụng.',
  'coupon.error.stack-limit-exceeded': 'Bạn không thể dùng nhiều mã giảm giá như vậy cùng lúc.',
  'order.error.not-found': 'Không tìm thấy đơn hàng.',
  'order.error.invalid-status-transition': 'Không thể cập nhật đơn hàng ở trạng thái hiện tại.',
  'order.error.refund-window-expired': 'Đơn hàng đã quá thời hạn hoàn tiền.',
  'payment.error.provider-unavailable': 'Cổng thanh toán tạm thời gián đoạn. Vui lòng thử lại sau.',
  'payment.error.signature-invalid': 'Không thể xác thực giao dịch thanh toán.',
  'payment.error.amount-mismatch': 'Số tiền thanh toán không khớp với tổng đơn hàng.',
  'payment.error.already-confirmed': 'Giao dịch thanh toán này đã được xác nhận.',
  'address.error.not-found': 'Không tìm thấy địa chỉ này.',
  'vendor.error.suspended': 'Cửa hàng này đang bị tạm khóa.',
  'vendor.error.not-found': 'Không tìm thấy cửa hàng này.',
  'product.error.blocked': 'Sản phẩm này đã bị nền tảng chặn.',
  'sub-order.error.not-found': 'Không tìm thấy đơn hàng con này.',
  'review.error.not-eligible': 'Bạn chỉ có thể đánh giá sản phẩm sau khi đã nhận hàng.',
  'review.error.already-exists': 'Bạn đã đánh giá sản phẩm này rồi.',
  'upload.error.invalid-key': 'Tệp tải lên không hợp lệ.',
  'upload.error.content-type-not-allowed': 'Định dạng tệp này không được hỗ trợ.',
  'upload.error.too-large': 'Tệp quá lớn.',
  'upload.error.quota-exceeded':
    'Bạn đã tải lên quá nhiều tệp trong hôm nay. Vui lòng thử lại vào ngày mai.',
  'invitation.error.invalid': 'Lời mời không hợp lệ hoặc đã được sử dụng.',
  'invitation.error.expired': 'Lời mời đã hết hạn.',
  'invitation.error.email-mismatch':
    'Lời mời này được gửi cho một email khác với tài khoản của bạn.',
  'refund.error.not-refundable': 'Đơn hàng này không thể hoàn tiền.',
  'payment.error.session-not-ready': 'Phiên thanh toán chưa sẵn sàng. Vui lòng đợi trong giây lát.',
  'payment.error.retry-not-allowed':
    'Hiện chưa thể tạo lần thanh toán mới cho đơn hàng này. Vui lòng tải lại đơn hàng.',
  'payment.error.provider-currency-unsupported':
    'Phương thức thanh toán này không hỗ trợ loại tiền của đơn hàng. Vui lòng chọn phương thức khác.',
  'product.error.not-publishable':
    'Chưa thể đăng bán sản phẩm này. Hãy thêm tên tiếng Việt và ít nhất một biến thể có giá lớn hơn 0.',
  'product.error.variant-in-use':
    'Biến thể này đã có trong đơn hàng hoặc giỏ hàng nên không thể xóa. Hãy đặt tồn kho về 0.',
  'product.error.stock-below-reserved':
    'Tồn kho không thể thấp hơn số lượng đang được giữ cho các đơn chờ xử lý.',
  'crm.error.not-a-customer': 'Người này chưa từng mua hàng tại cửa hàng của bạn.',
  'crm.error.note-not-found': 'Không tìm thấy ghi chú này.',
  'crm.error.campaign-not-found': 'Không tìm thấy chiến dịch này.',
  'crm.error.campaign-not-editable': 'Chiến dịch này không còn có thể chỉnh sửa.',
  'crm.error.campaign-limit-reached':
    'Bạn đã đạt giới hạn số chiến dịch trong tuần này. Vui lòng thử lại vào tuần sau.',
  'crm.error.coupon-invalid': 'Mã giảm giá này không thể dùng cho chiến dịch.',
  'crm.error.links-not-allowed': 'Không được chèn liên kết vào nội dung gửi khách hàng.',
  'crm.error.unknown-placeholder':
    'Nội dung dùng một biến không được hỗ trợ. Chỉ được dùng tên khách hàng, tên cửa hàng và mã giảm giá.',
  'crm.error.empty-audience': 'Không có khách hàng nào phù hợp với nhóm này.',
  'crm.error.unsubscribe-invalid': 'Liên kết hủy đăng ký không hợp lệ hoặc đã hết hạn.',
  'notification.error.not-found': 'Không tìm thấy thông báo này.',
  'zalo.error.account-not-connected': 'Cửa hàng chưa kết nối tài khoản Zalo.',
  'zalo.error.login-not-found': 'Yêu cầu đăng nhập Zalo đã hết hạn. Vui lòng thử lại.',
  'zalo.error.unknown-placeholder':
    'Tin nhắn dùng trường {{…}} không tồn tại. Vui lòng kiểm tra lại.',
  'live.error.not-found': 'Không tìm thấy phiên live này.',
  'live.error.invalid-transition':
    'Không thể thực hiện thao tác này khi phiên live đang ở trạng thái hiện tại.',
  'live.error.not-provisioned': 'Phiên live chưa sẵn sàng. Vui lòng thử lại sau ít phút.',
  'live.error.encoder-offline':
    'Phần mềm phát live chưa được kết nối. Vui lòng kiểm tra và thử lại.',
  'live.error.already-live': 'Bạn đang có một phiên live khác đang phát.',
  'live.error.not-live': 'Phiên live này hiện không phát.',
  'live.error.product-not-owned': 'Có sản phẩm không thuộc gian hàng của bạn.',
  'live.error.product-inactive': 'Có sản phẩm hiện không thể thêm vào phiên live.',
  'live.error.too-many-products': 'Phiên live có quá nhiều sản phẩm.',
  'live.error.chat-rate-limited': 'Bạn gửi bình luận quá nhanh. Vui lòng chờ một chút.',
  'live.error.chat-muted': 'Bạn không thể bình luận trong phiên live này.',
  'live.error.webhook-signature-invalid': 'Không thể xác thực yêu cầu từ dịch vụ video.',
  'live.error.stream-provider-unavailable':
    'Dịch vụ video tạm thời gián đoạn. Vui lòng thử lại sau.',
  'withdrawal.error.not-found': 'Không tìm thấy yêu cầu rút tiền.',
  'withdrawal.error.invalid-status': 'Yêu cầu rút tiền này không còn thay đổi theo cách này được.',
  'withdrawal.error.open-request-exists':
    'Bạn đang có một yêu cầu rút tiền chưa xong. Hãy chờ được chi hoặc huỷ yêu cầu đó trước.',
  'withdrawal.error.insufficient-balance': 'Số tiền lớn hơn số dư ví.',
  'withdrawal.error.below-minimum': 'Số tiền thấp hơn mức rút tối thiểu.',
  'withdrawal.error.bank-account-missing': 'Hãy thêm tài khoản ngân hàng trước khi rút tiền.',
  'withdrawal.error.bank-account-not-verified':
    'Tài khoản ngân hàng của bạn chưa được sàn xác minh.',
  'withdrawal.error.bank-account-changed':
    'Tài khoản ngân hàng đã bị thay đổi sau khi bạn mở. Hãy xem lại thông tin mới rồi thử lại.',
  'category.error.not-found': 'Danh mục không tồn tại.',
  'category.error.cycle': 'Không thể chuyển danh mục vào chính nó hoặc danh mục con của nó.',
  'category.error.archived':
    'Danh mục đã được lưu trữ. Hãy khôi phục nó (hoặc danh mục cha) trước.',
  'category.error.has-active-children': 'Hãy lưu trữ các danh mục con trước.',
  'category.error.in-use': 'Danh mục vẫn còn sản phẩm hoặc danh mục con, chỉ có thể lưu trữ.',
  'coupon.error.in-use':
    'Mã giảm giá đã có lượt dùng: chỉ được đổi ngày kết thúc, giới hạn lượt dùng và trạng thái bật / tắt.',
  'auth.error.account-banned':
    'Tài khoản này đã bị sàn khoá. Liên hệ bộ phận hỗ trợ nếu bạn cho rằng có nhầm lẫn.',
  'account.error.open-orders':
    'Bạn vẫn còn đơn hàng hoặc yêu cầu hoàn tiền đang xử lý. Hãy chờ hoàn tất rồi thử lại.',
  'account.error.owns-vendor':
    'Bạn đang sở hữu một shop trên Elma. Liên hệ bộ phận hỗ trợ để đóng shop trước khi xoá tài khoản.',
  'account.error.pending-vendor-application':
    'Đơn đăng ký bán hàng của bạn đang được xét duyệt. Hãy chờ kết quả rồi thử lại.',
  'account.error.platform-role':
    'Không thể tự xoá tài khoản nhân sự sàn. Hãy nhờ quản trị viên gỡ vai trò của bạn trước.',
  'terms.error.not-accepted': 'Vui lòng đồng ý Điều khoản sử dụng trước khi đặt hàng.',
  'terms.error.version-mismatch':
    'Điều khoản vừa được cập nhật khi trang đang mở. Tải lại trang để xem phiên bản mới nhất.',
  'auth.error.mfa-required': 'Nhập mã xác minh hai bước để tiếp tục.',
  'auth.error.mfa-code-invalid': 'Mã không đúng hoặc đã được dùng.',
  'auth.error.mfa-locked': 'Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.',
  'auth.error.mfa-not-enrolled': 'Tài khoản chưa bật xác minh hai bước.',
  'auth.error.mfa-already-enabled': 'Xác minh hai bước đã được bật.',
  'auth.error.mfa-unavailable': 'Xác minh hai bước tạm thời không khả dụng.',
  'auth.error.session-not-found': 'Phiên đăng nhập này không còn tồn tại.',
};
