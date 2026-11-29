export const USER_ROLES = ['admin', 'manager', 'accountant', 'cashier', 'warehouse'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PERMISSIONS = {
  DASHBOARD_READ: 'dashboard.read',
  PRODUCTS_READ: 'products.read',
  // Change the cost of an existing product: it revalues the stock (ADR-027, D5).
  PRODUCTS_COST_EDIT: 'products.cost_edit',
  INVENTORY_MANAGE: 'inventory.manage',
  INVENTORY_COUNT: 'inventory.count',
  INVENTORY_ADJUST: 'inventory.adjust',
  ORDERS_READ: 'orders.read',
  ORDERS_SELL: 'orders.sell',
  // Sell at a price different from the catalog (always audited).
  ORDERS_PRICE_OVERRIDE: 'orders.price_override',
  ORDERS_PICK: 'orders.pick',
  ORDERS_DISPATCH: 'orders.dispatch',
  INVOICES_MANAGE: 'invoices.manage',
  CLIENTS_MANAGE: 'clients.manage',
  SUPPLIERS_MANAGE: 'suppliers.manage',
  PROCUREMENT_READ: 'procurement.read',
  PROCUREMENT_MANAGE: 'procurement.manage',
  RECEPTIONS_MANAGE: 'receptions.manage',
  SUPPLIER_RETURNS_MANAGE: 'supplier_returns.manage',
  SUPPLIER_PAYMENTS_MANAGE: 'supplier_payments.manage',
  QUALITY_MANAGE: 'quality.manage',
  WARRANTIES_MANAGE: 'warranties.manage',
  // Approve, reject or annul a client return (it issues the credit note and moves stock), and
  // take one back without its sale. Registering a return stays with WARRANTIES_MANAGE.
  RETURNS_APPROVE: 'returns.approve',
  CASH_MANAGE: 'cash.manage',
  COLLECTIONS_MANAGE: 'collections.manage',
  ACCOUNTING_MANAGE: 'accounting.manage',
  // See the "Caja 2" balance and movements (ADR-016); moving money stays ACCOUNTING_MANAGE.
  TREASURY_READ: 'treasury.read',
  SETTINGS_MANAGE: 'settings.manage',
  USERS_MANAGE: 'users.manage',
  INTEGRATIONS_MANAGE: 'integrations.manage',
  ONLINE_STORE_READ: 'online_store.read',
  ONLINE_STORE_MANAGE: 'online_store.manage',
  TRACEABILITY_READ: 'traceability.read',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ROLE_PERMISSIONS: Readonly<Record<UserRole, readonly Permission[]>> = {
  admin: Object.values(PERMISSIONS),
  manager: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.PRODUCTS_READ,
    PERMISSIONS.PRODUCTS_COST_EDIT,
    PERMISSIONS.INVENTORY_MANAGE,
    PERMISSIONS.INVENTORY_COUNT,
    PERMISSIONS.INVENTORY_ADJUST,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.ORDERS_SELL,
    PERMISSIONS.ORDERS_PRICE_OVERRIDE,
    PERMISSIONS.ORDERS_PICK,
    PERMISSIONS.ORDERS_DISPATCH,
    PERMISSIONS.INVOICES_MANAGE,
    PERMISSIONS.CLIENTS_MANAGE,
    PERMISSIONS.SUPPLIERS_MANAGE,
    PERMISSIONS.PROCUREMENT_READ,
    PERMISSIONS.PROCUREMENT_MANAGE,
    PERMISSIONS.RECEPTIONS_MANAGE,
    PERMISSIONS.SUPPLIER_RETURNS_MANAGE,
    PERMISSIONS.SUPPLIER_PAYMENTS_MANAGE,
    PERMISSIONS.TREASURY_READ,
    PERMISSIONS.QUALITY_MANAGE,
    PERMISSIONS.RETURNS_APPROVE,
    PERMISSIONS.WARRANTIES_MANAGE,
    // ADR-037: the manager opens and closes registers and accepts differences above the limit.
    PERMISSIONS.CASH_MANAGE,
    PERMISSIONS.COLLECTIONS_MANAGE,
    PERMISSIONS.TRACEABILITY_READ,
    PERMISSIONS.ONLINE_STORE_READ,
    PERMISSIONS.ONLINE_STORE_MANAGE,
  ],
  // Keeps the books (plan integral, 4.1): accounting, treasury, collections, purchase invoices and
  // supplier payments. No users, settings, integrations, stock adjustments or price changes.
  accountant: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.PRODUCTS_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.INVOICES_MANAGE,
    PERMISSIONS.CLIENTS_MANAGE,
    PERMISSIONS.SUPPLIERS_MANAGE,
    PERMISSIONS.PROCUREMENT_READ,
    PERMISSIONS.PROCUREMENT_MANAGE,
    PERMISSIONS.SUPPLIER_PAYMENTS_MANAGE,
    PERMISSIONS.WARRANTIES_MANAGE,
    PERMISSIONS.CASH_MANAGE,
    PERMISSIONS.COLLECTIONS_MANAGE,
    PERMISSIONS.ACCOUNTING_MANAGE,
    PERMISSIONS.TREASURY_READ,
    PERMISSIONS.TRACEABILITY_READ,
    PERMISSIONS.ONLINE_STORE_READ,
  ],
  cashier: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.PRODUCTS_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.ORDERS_SELL,
    PERMISSIONS.INVOICES_MANAGE,
    PERMISSIONS.CLIENTS_MANAGE,
    PERMISSIONS.WARRANTIES_MANAGE,
    PERMISSIONS.CASH_MANAGE,
    PERMISSIONS.COLLECTIONS_MANAGE,
    PERMISSIONS.TRACEABILITY_READ,
    PERMISSIONS.ONLINE_STORE_READ,
  ],
  warehouse: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.PRODUCTS_READ,
    PERMISSIONS.INVENTORY_MANAGE,
    PERMISSIONS.INVENTORY_COUNT,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.ORDERS_PICK,
    PERMISSIONS.ORDERS_DISPATCH,
    PERMISSIONS.PROCUREMENT_READ,
    PERMISSIONS.RECEPTIONS_MANAGE,
    PERMISSIONS.SUPPLIER_RETURNS_MANAGE,
    PERMISSIONS.QUALITY_MANAGE,
    PERMISSIONS.TRACEABILITY_READ,
    PERMISSIONS.ONLINE_STORE_READ,
  ],
};

export function hasPermission(role: string | null | undefined, permission: Permission): boolean {
  if (!role || !USER_ROLES.includes(role as UserRole)) return false;
  return ROLE_PERMISSIONS[role as UserRole].includes(permission);
}
