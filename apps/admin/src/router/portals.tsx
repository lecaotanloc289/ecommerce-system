import { lazy, type ReactNode } from 'react';
import {
  CalendarDays,
  FileCheck,
  HeartHandshake,
  LayoutDashboard,
  Megaphone,
  MessageCircle,
  Package,
  Radio,
  RotateCcw,
  ScrollText,
  Settings,
  ShoppingBag,
  Store,
  Tag,
  Truck,
  FolderTree,
  Ticket,
  UserCog,
  Users,
  Wallet,
  Banknote,
  Receipt,
  type LucideIcon,
} from 'lucide-react';
import type { Role } from '@repo/core';
import type { MessageKey } from '@repo/i18n';
import {
  hasAnyRole,
  PLATFORM_ADMIN_ROLES,
  PLATFORM_ROLES,
  VENDOR_OWNER_ROLES,
  VENDOR_ROLES,
  type Portal,
} from '@/auth/roles';

// Every portal page is its own chunk, loaded on first visit (`PortalLayout` wraps the outlet in
// `Suspense`): the entry chunk keeps only the shell, auth and the sign-in / home pages, and a
// vendor never downloads the platform console or the other way round. A chunk that fails to
// load (e.g. a tab left open across a deploy) lands on the route error page, which reloads.
const ApplicationsPage = lazy(() =>
  import('@/pages/platform/applications-page').then((m) => ({ default: m.ApplicationsPage })),
);
const PlatformLivePage = lazy(() =>
  import('@/pages/platform/live-page').then((m) => ({ default: m.LivePage })),
);
const PlatformCrmCampaignsPage = lazy(() =>
  import('@/pages/platform/crm-campaigns-page').then((m) => ({
    default: m.PlatformCrmCampaignsPage,
  })),
);
const OrdersPage = lazy(() =>
  import('@/pages/platform/orders-page').then((m) => ({ default: m.OrdersPage })),
);
const PlatformDashboardPage = lazy(() =>
  import('@/pages/platform/platform-dashboard-page').then((m) => ({
    default: m.PlatformDashboardPage,
  })),
);
const ProductsPage = lazy(() =>
  import('@/pages/platform/products-page').then((m) => ({ default: m.ProductsPage })),
);
const RefundsPage = lazy(() =>
  import('@/pages/platform/refunds-page').then((m) => ({ default: m.RefundsPage })),
);
const SeasonalEventsPage = lazy(() =>
  import('@/pages/platform/seasonal-events-page').then((m) => ({ default: m.SeasonalEventsPage })),
);
const SettingsPage = lazy(() =>
  import('@/pages/platform/settings-page').then((m) => ({ default: m.SettingsPage })),
);
const UsersPage = lazy(() =>
  import('@/pages/platform/users-page').then((m) => ({ default: m.UsersPage })),
);
const VendorsPage = lazy(() =>
  import('@/pages/platform/vendors-page').then((m) => ({ default: m.VendorsPage })),
);
const VendorLivePage = lazy(() =>
  import('@/pages/vendor/live-page').then((m) => ({ default: m.LivePage })),
);
const LiveStudioPage = lazy(() =>
  import('@/pages/vendor/live-studio-page').then((m) => ({ default: m.LiveStudioPage })),
);
const CrmAutomationsPage = lazy(() =>
  import('@/pages/vendor/crm/crm-automations-page').then((m) => ({
    default: m.CrmAutomationsPage,
  })),
);
const CrmCampaignPage = lazy(() =>
  import('@/pages/vendor/crm/crm-campaign-page').then((m) => ({ default: m.CrmCampaignPage })),
);
const CrmCampaignsPage = lazy(() =>
  import('@/pages/vendor/crm/crm-campaigns-page').then((m) => ({ default: m.CrmCampaignsPage })),
);
const CrmCustomerDetailPage = lazy(() =>
  import('@/pages/vendor/crm/crm-customer-detail-page').then((m) => ({
    default: m.CrmCustomerDetailPage,
  })),
);
const CrmCustomersPage = lazy(() =>
  import('@/pages/vendor/crm/crm-customers-page').then((m) => ({ default: m.CrmCustomersPage })),
);
const CrmSegmentsPage = lazy(() =>
  import('@/pages/vendor/crm/crm-segments-page').then((m) => ({ default: m.CrmSegmentsPage })),
);
const OrderDetailPage = lazy(() =>
  import('@/pages/vendor/order-detail-page').then((m) => ({ default: m.OrderDetailPage })),
);
const VendorOrdersPage = lazy(() =>
  import('@/pages/vendor/orders-page').then((m) => ({ default: m.OrdersPage })),
);
const ProductEditPage = lazy(() =>
  import('@/pages/vendor/product-edit-page').then((m) => ({ default: m.ProductEditPage })),
);
const VendorProductsPage = lazy(() =>
  import('@/pages/vendor/products-page').then((m) => ({ default: m.ProductsPage })),
);
const ShippingPage = lazy(() =>
  import('@/pages/vendor/shipping-page').then((m) => ({ default: m.ShippingPage })),
);
const StaffPage = lazy(() =>
  import('@/pages/vendor/staff-page').then((m) => ({ default: m.StaffPage })),
);
const VendorDashboardPage = lazy(() =>
  import('@/pages/vendor/vendor-dashboard-page').then((m) => ({ default: m.VendorDashboardPage })),
);
const WalletPage = lazy(() =>
  import('@/pages/vendor/wallet-page').then((m) => ({ default: m.WalletPage })),
);
const ZaloPage = lazy(() =>
  import('@/pages/vendor/zalo-page').then((m) => ({ default: m.ZaloPage })),
);
const AuditLogPage = lazy(() =>
  import('@/pages/audit/audit-log-page').then((m) => ({ default: m.AuditLogPage })),
);
const UserDetailPage = lazy(() =>
  import('@/pages/platform/user-detail-page').then((m) => ({ default: m.UserDetailPage })),
);
const PayoutsPage = lazy(() =>
  import('@/pages/platform/payouts-page').then((m) => ({ default: m.PayoutsPage })),
);
const TaxPage = lazy(() =>
  import('@/pages/platform/tax-page').then((m) => ({ default: m.TaxPage })),
);
const CategoriesPage = lazy(() =>
  import('@/pages/platform/categories-page').then((m) => ({ default: m.CategoriesPage })),
);
const PlatformCouponsPage = lazy(() =>
  import('@/pages/platform/coupons-page').then((m) => ({ default: m.PlatformCouponsPage })),
);
const VendorCouponsPage = lazy(() =>
  import('@/pages/vendor/coupons-page').then((m) => ({ default: m.VendorCouponsPage })),
);
const ShopProfilePage = lazy(() =>
  import('@/pages/vendor/shop-profile-page').then((m) => ({ default: m.ShopProfilePage })),
);

/**
 * One entry = one sidebar link + one route under the portal. `roles` narrows access within the
 * portal: the link is hidden and the route redirects to the portal dashboard for everyone else.
 * To build a real page (T5.3 / T5.4), replace its `element` — nothing else needs to change.
 */
export interface PortalPage {
  /** Relative to the portal base; `''` is the dashboard (index route). */
  path: string;
  labelKey: MessageKey;
  icon: LucideIcon;
  roles?: readonly Role[];
  element: ReactNode;
}

/** A route under the portal that has no sidebar link (detail / edit pages, `products/:id`). */
export interface PortalSubRoute {
  path: string;
  roles?: readonly Role[];
  element: ReactNode;
}

export interface PortalConfig {
  portal: Portal;
  basePath: `/${Portal}`;
  titleKey: MessageKey;
  roles: readonly Role[];
  pages: readonly PortalPage[];
  subRoutes?: readonly PortalSubRoute[];
}

export const VENDOR_PORTAL: PortalConfig = {
  portal: 'vendor',
  basePath: '/vendor',
  titleKey: 'admin.portal.vendor',
  roles: VENDOR_ROLES,
  pages: [
    {
      path: '',
      labelKey: 'admin.nav.dashboard',
      icon: LayoutDashboard,
      element: <VendorDashboardPage />,
    },
    {
      path: 'products',
      labelKey: 'admin.nav.products',
      icon: Package,
      element: <VendorProductsPage />,
    },
    {
      path: 'orders',
      labelKey: 'admin.nav.orders',
      icon: ShoppingBag,
      element: <VendorOrdersPage />,
    },
    { path: 'shipping', labelKey: 'admin.nav.shipping', icon: Truck, element: <ShippingPage /> },
    { path: 'live', labelKey: 'admin.live.nav', icon: Radio, element: <VendorLivePage /> },
    {
      path: 'crm',
      labelKey: 'admin.crm.nav',
      icon: HeartHandshake,
      element: <CrmCustomersPage />,
    },
    { path: 'zalo', labelKey: 'admin.zalo.title', icon: MessageCircle, element: <ZaloPage /> },
    {
      path: 'wallet',
      labelKey: 'admin.nav.wallet',
      icon: Wallet,
      roles: VENDOR_OWNER_ROLES,
      element: <WalletPage />,
    },
    {
      path: 'staff',
      labelKey: 'admin.nav.staff',
      icon: Users,
      roles: VENDOR_OWNER_ROLES,
      element: <StaffPage />,
    },
    {
      path: 'coupons',
      labelKey: 'admin.content.nav.coupons',
      icon: Ticket,
      element: <VendorCouponsPage />,
    },
    {
      path: 'settings',
      labelKey: 'admin.content.nav.shop',
      icon: Store,
      roles: VENDOR_OWNER_ROLES,
      element: <ShopProfilePage />,
    },
    {
      path: 'audit',
      labelKey: 'admin.audit.nav',
      icon: ScrollText,
      roles: VENDOR_OWNER_ROLES,
      element: <AuditLogPage scope="vendor" />,
    },
  ],
  subRoutes: [
    { path: 'products/new', element: <ProductEditPage /> },
    { path: 'products/:id', element: <ProductEditPage /> },
    { path: 'orders/:id', element: <OrderDetailPage /> },
    { path: 'live/:id', element: <LiveStudioPage /> },
    { path: 'crm/customers/:customerId', element: <CrmCustomerDetailPage /> },
    { path: 'crm/segments', element: <CrmSegmentsPage /> },
    { path: 'crm/automations', element: <CrmAutomationsPage /> },
    { path: 'crm/campaigns', element: <CrmCampaignsPage /> },
    { path: 'crm/campaigns/new', element: <CrmCampaignPage /> },
    { path: 'crm/campaigns/:id', element: <CrmCampaignPage /> },
  ],
};

export const PLATFORM_PORTAL: PortalConfig = {
  portal: 'platform',
  basePath: '/platform',
  titleKey: 'admin.portal.platform',
  roles: PLATFORM_ROLES,
  pages: [
    {
      path: '',
      labelKey: 'admin.nav.dashboard',
      icon: LayoutDashboard,
      element: <PlatformDashboardPage />,
    },
    {
      path: 'applications',
      labelKey: 'admin.nav.applications',
      icon: FileCheck,
      element: <ApplicationsPage />,
    },
    { path: 'vendors', labelKey: 'admin.nav.vendors', icon: Store, element: <VendorsPage /> },
    { path: 'products', labelKey: 'admin.nav.products', icon: Package, element: <ProductsPage /> },
    { path: 'orders', labelKey: 'admin.nav.orders', icon: ShoppingBag, element: <OrdersPage /> },
    { path: 'refunds', labelKey: 'admin.nav.refunds', icon: RotateCcw, element: <RefundsPage /> },
    { path: 'live', labelKey: 'admin.live.nav', icon: Radio, element: <PlatformLivePage /> },
    {
      path: 'crm',
      labelKey: 'admin.crm.platform.nav',
      icon: Megaphone,
      element: <PlatformCrmCampaignsPage />,
    },
    {
      path: 'settings',
      labelKey: 'admin.nav.settings',
      icon: Settings,
      roles: PLATFORM_ADMIN_ROLES,
      element: <SettingsPage />,
    },
    {
      path: 'seasonal-events',
      labelKey: 'admin.nav.seasonalEvents',
      icon: CalendarDays,
      roles: PLATFORM_ADMIN_ROLES,
      element: <SeasonalEventsPage />,
    },
    {
      path: 'users',
      labelKey: 'admin.nav.users',
      icon: UserCog,
      roles: PLATFORM_ADMIN_ROLES,
      element: <UsersPage />,
    },
    {
      path: 'payouts',
      labelKey: 'admin.payouts.nav',
      icon: Banknote,
      roles: PLATFORM_ADMIN_ROLES,
      element: <PayoutsPage />,
    },
    {
      path: 'tax',
      labelKey: 'admin.payouts.tax.nav',
      icon: Receipt,
      roles: PLATFORM_ADMIN_ROLES,
      element: <TaxPage />,
    },
    {
      path: 'categories',
      labelKey: 'admin.content.nav.categories',
      icon: FolderTree,
      element: <CategoriesPage />,
    },
    {
      path: 'coupons',
      labelKey: 'admin.content.nav.coupons',
      icon: Tag,
      element: <PlatformCouponsPage />,
    },
    {
      path: 'audit',
      labelKey: 'admin.audit.nav',
      icon: ScrollText,
      roles: PLATFORM_ADMIN_ROLES,
      element: <AuditLogPage scope="platform" />,
    },
  ],
  subRoutes: [{ path: 'users/:id', roles: PLATFORM_ADMIN_ROLES, element: <UserDetailPage /> }],
};

export const PORTALS: Readonly<Record<Portal, PortalConfig>> = {
  vendor: VENDOR_PORTAL,
  platform: PLATFORM_PORTAL,
};

/** Pages of `config` this user may open — drives the sidebar. */
export function visiblePages(config: PortalConfig, userRoles: readonly Role[]): PortalPage[] {
  return config.pages.filter((page) => !page.roles || hasAnyRole(userRoles, page.roles));
}
