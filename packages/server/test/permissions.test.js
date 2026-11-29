import test from 'node:test';
import assert from 'node:assert/strict';
import { hasPermission, PERMISSIONS } from '@wsm/common';

test('warehouse can fulfill orders but cannot create sales or invoices', () => {
    assert.equal(hasPermission('warehouse', PERMISSIONS.ORDERS_READ), true);
    assert.equal(hasPermission('warehouse', PERMISSIONS.ORDERS_PICK), true);
    assert.equal(hasPermission('warehouse', PERMISSIONS.ORDERS_DISPATCH), true);
    assert.equal(hasPermission('warehouse', PERMISSIONS.ORDERS_SELL), false);
    assert.equal(hasPermission('warehouse', PERMISSIONS.INVOICES_MANAGE), false);
});

test('warehouse can count stock while only management can approve adjustments', () => {
    assert.equal(hasPermission('warehouse', PERMISSIONS.INVENTORY_COUNT), true);
    assert.equal(hasPermission('warehouse', PERMISSIONS.INVENTORY_ADJUST), false);
    assert.equal(hasPermission('manager', PERMISSIONS.INVENTORY_COUNT), true);
    assert.equal(hasPermission('manager', PERMISSIONS.INVENTORY_ADJUST), true);
    assert.equal(hasPermission('cashier', PERMISSIONS.INVENTORY_COUNT), false);
    assert.equal(hasPermission('admin', PERMISSIONS.INVENTORY_ADJUST), true);
});

test('settings and integrations remain admin-only; accounting is the administrator\'s and the accountant\'s', () => {
    for (const role of ['manager', 'cashier', 'warehouse']) {
        assert.equal(hasPermission(role, PERMISSIONS.ACCOUNTING_MANAGE), false);
        assert.equal(hasPermission(role, PERMISSIONS.SETTINGS_MANAGE), false);
        assert.equal(hasPermission(role, PERMISSIONS.INTEGRATIONS_MANAGE), false);
    }
    assert.equal(hasPermission('admin', PERMISSIONS.ACCOUNTING_MANAGE), true);
    assert.equal(hasPermission('admin', PERMISSIONS.SETTINGS_MANAGE), true);
    assert.equal(hasPermission('admin', PERMISSIONS.INTEGRATIONS_MANAGE), true);
});

// Plan integral 4.1: who keeps the books does not need the administrator's user.
test('the accountant keeps the books without users, settings, integrations or stock powers', () => {
    for (const permission of [PERMISSIONS.ACCOUNTING_MANAGE, PERMISSIONS.TREASURY_READ, PERMISSIONS.COLLECTIONS_MANAGE,
        PERMISSIONS.SUPPLIER_PAYMENTS_MANAGE, PERMISSIONS.PROCUREMENT_MANAGE, PERMISSIONS.INVOICES_MANAGE]) {
        assert.equal(hasPermission('accountant', permission), true, permission);
    }
    for (const permission of [PERMISSIONS.USERS_MANAGE, PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.INTEGRATIONS_MANAGE,
        PERMISSIONS.INVENTORY_ADJUST, PERMISSIONS.ORDERS_PRICE_OVERRIDE, PERMISSIONS.PRODUCTS_COST_EDIT,
        PERMISSIONS.RETURNS_APPROVE, PERMISSIONS.ORDERS_SELL]) {
        assert.equal(hasPermission('accountant', permission), false, permission);
    }
});

// Plan integral 3.4: who registers a return is not who approves it.
test('a cashier registers returns; approving them is for managers and the administrator', () => {
    assert.equal(hasPermission('cashier', PERMISSIONS.WARRANTIES_MANAGE), true);
    assert.equal(hasPermission('cashier', PERMISSIONS.RETURNS_APPROVE), false);
    assert.equal(hasPermission('manager', PERMISSIONS.RETURNS_APPROVE), true);
    assert.equal(hasPermission('admin', PERMISSIONS.RETURNS_APPROVE), true);
});

test('unknown roles never inherit permissions', () => {
    assert.equal(hasPermission('superadmin', PERMISSIONS.SETTINGS_MANAGE), false);
    assert.equal(hasPermission(undefined, PERMISSIONS.DASHBOARD_READ), false);
});

test('online store separates daily operations from credential administration', () => {
    assert.equal(hasPermission('manager', PERMISSIONS.ONLINE_STORE_READ), true);
    assert.equal(hasPermission('manager', PERMISSIONS.ONLINE_STORE_MANAGE), true);
    assert.equal(hasPermission('manager', PERMISSIONS.INTEGRATIONS_MANAGE), false);
    assert.equal(hasPermission('warehouse', PERMISSIONS.ONLINE_STORE_READ), true);
    assert.equal(hasPermission('warehouse', PERMISSIONS.ONLINE_STORE_MANAGE), false);
    assert.equal(hasPermission('cashier', PERMISSIONS.ONLINE_STORE_READ), true);
    assert.equal(hasPermission('cashier', PERMISSIONS.ONLINE_STORE_MANAGE), false);
});
