import type { ReactNode } from 'react';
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
import { AuditLogPage } from '@/pages/audit/audit-log-page';
import { ApplicationsPage } from '@/pages/platform/applications-page';
import { LivePage as PlatformLivePage } from '@/pages/platform/live-page';
import { PlatformCrmCampaignsPage } from '@/pages/platform/crm-campaigns-page';
import { OrdersPage } from '@/pages/platform/orders-page';
import { PlatformDashboardPage } from '@/pages/platform/platform-dashboard-page';
import { ProductsPage } from '@/pages/platform/products-page';
import { RefundsPage } from '@/pages/platform/refunds-page';
import { SeasonalEventsPage } from '@/pages/platform/seasonal-events-page';
import { SettingsPage } from '@/pages/platform/settings-page';
import { UserDetailPage } from '@/pages/platform/user-detail-page';
import { UsersPage } from '@/pages/platform/users-page';
import { VendorsPage } from '@/pages/platform/vendors-page';
import { LivePage as VendorLivePage } from '@/pages/vendor/live-page';
import { LiveStudioPage } from '@/pages/vendor/live-studio-page';
import { CrmAutomationsPage } from '@/pages/vendor/crm/crm-automations-page';
import { CrmCampaignPage } from '@/pages/vendor/crm/crm-campaign-page';
import { CrmCampaignsPage } from '@/pages/vendor/crm/crm-campaigns-page';
import { CrmCustomerDetailPage } from '@/pages/vendor/crm/crm-customer-detail-page';
import { CrmCustomersPage } from '@/pages/vendor/crm/crm-customers-page';
import { CrmSegmentsPage } from '@/pages/vendor/crm/crm-segments-page';
import { OrderDetailPage } from '@/pages/vendor/order-detail-page';
import { OrdersPage as VendorOrdersPage } from '@/pages/vendor/orders-page';
import { ProductEditPage } from '@/pages/vendor/product-edit-page';
import { ProductsPage as VendorProductsPage } from '@/pages/vendor/products-page';
import { ShippingPage } from '@/pages/vendor/shipping-page';
import { StaffPage } from '@/pages/vendor/staff-page';
import { VendorDashboardPage } from '@/pages/vendor/vendor-dashboard-page';
import { WalletPage } from '@/pages/vendor/wallet-page';
import { ZaloPage } from '@/pages/vendor/zalo-page';
import { PayoutsPage } from '@/pages/platform/payouts-page';
import { TaxPage } from '@/pages/platform/tax-page';
import { CategoriesPage } from '@/pages/platform/categories-page';
import { PlatformCouponsPage } from '@/pages/platform/coupons-page';
import { VendorCouponsPage } from '@/pages/vendor/coupons-page';
import { ShopProfilePage } from '@/pages/vendor/shop-profile-page';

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
