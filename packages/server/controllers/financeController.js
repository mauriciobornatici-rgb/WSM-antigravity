import catchAsync from '../utils/catchAsync.js';
import { hasPermission, PERMISSIONS } from '@wsm/common';
import getRequestIp from '../utils/requestIp.js';
import financeService from '../services/finance.service.js';
import cashRegisterService from '../services/cashRegister.service.js';
import treasuryService from '../services/treasury.service.js';
import vatRatesService from '../services/vatRates.service.js';

export const getTransactions = catchAsync(async (req, res) => {
    const rows = await financeService.getTransactions(req.query);
    res.json(rows);
});

export const getCashRegisters = catchAsync(async (req, res) => {
    const rows = await cashRegisterService.listCashRegisters();
    res.json(rows);
});

export const getCashRegisterTransactions = catchAsync(async (req, res) => {
    const rows = await cashRegisterService.listRegisterPayments(req.params.id);
    res.json(rows);
});

export const getOpenShift = catchAsync(async (req, res) => {
    const result = await cashRegisterService.getOpenShift(req.params.id);
    res.json(result);
});

export const openShift = catchAsync(async (req, res) => {
    const result = await cashRegisterService.openShift(req.params.id, {
        openingBalance: req.body.opening_balance,
        differenceLimit: req.body.difference_limit ?? null,
        confirmDifference: req.body.confirm_difference === true,
        withdrawnToTreasury: req.body.withdrawn_to_treasury || 0,
        floatFromTreasury: req.body.float_from_treasury || 0,
        // The actor is always the authenticated user; a client-supplied opened_by is ignored.
        openedBy: req.user?.id || null,
        // ADR-035: opening with another amount than the close before counted, above the limit.
        canApproveDifference: canSuperviseCash(req.user),
        ipAddress: getRequestIp(req)
    });
    res.json(result);
});

// A manager, an administrator or whoever keeps the books.
const canSuperviseCash = (user) => hasPermission(user?.role, PERMISSIONS.RETURNS_APPROVE) || hasPermission(user?.role, PERMISSIONS.ACCOUNTING_MANAGE);

export const closeShift = catchAsync(async (req, res) => {
    const result = await cashRegisterService.closeShift(req.params.id, {
        actualBalance: req.body.actual_balance,
        notes: req.body.notes,
        // The actor is always the authenticated user; a client-supplied closed_by is ignored.
        closedBy: req.user?.id || null,
        // A cashier closes the shift they opened. Someone else's takes a manager or whoever keeps the books.
        canCloseOthers: canSuperviseCash(req.user),
        // ADR-035: a difference above the limit of the business is theirs to accept too.
        canApproveDifference: canSuperviseCash(req.user),
        ipAddress: getRequestIp(req)
    });
    res.json(result);
});

export const addShiftPayment = catchAsync(async (req, res) => {
    const { order_id, payment_method, amount, type } = req.body;
    const result = await cashRegisterService.addShiftPayment(req.params.id, {
        orderId: order_id,
        paymentMethod: payment_method,
        amount,
        type,
        userId: req.user?.id || null,
        // ADR-037: a loose income or expense above the limit of the shift.
        canApproveDifference: canSuperviseCash(req.user),
        ipAddress: getRequestIp(req)
    });
    res.json(result);
});

export const createCashTransaction = catchAsync(async (req, res) => {
    const { register_id, type, amount, reason, notes } = req.body;
    const result = await cashRegisterService.createCashTransaction({
        registerId: register_id,
        type,
        amount,
        reason,
        notes,
        userId: req.user?.id || null,
        canApproveDifference: canSuperviseCash(req.user),
        ipAddress: getRequestIp(req)
    });
    res.json(result);
});

export const getPendingInvoices = catchAsync(async (req, res) => {
    const rows = await financeService.getPendingInvoices(req.query.client_id);
    res.json(rows);
});

export const getFiscalSalesStatus = catchAsync(async (_req, res) => {
    const rows = await financeService.getFiscalSalesStatus();
    res.json(rows);
});
export const registerBulkPayments = catchAsync(async (req, res) => {
    const userId = req.user?.id || null;
    const result = await financeService.registerBulkInvoicePayments(req.body, userId);
    res.json(result);
});

export const getCustomerChecks = catchAsync(async (req, res) => {
    const rows = await financeService.getCustomerChecks(req.query || {});
    res.json(rows);
});

export const getCustomerCheck = catchAsync(async (req, res) => {
    const row = await financeService.getCustomerCheck(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Cheque no encontrado' });
    res.json(row);
});

export const updateCustomerCheckStatus = catchAsync(async (req, res) => {
    const row = await financeService.updateCustomerCheckStatus(req.params.id, req.body, req.user?.id || null);
    res.json(row);
});

export const getTreasury = catchAsync(async (req, res) => {
    res.json(await treasuryService.getSummary());
});

export const createTreasuryTransfer = catchAsync(async (req, res) => {
    const result = await treasuryService.transfer(req.body, req.user?.id || null, getRequestIp(req), req.user || null);
    res.status(result.idempotent_replay ? 200 : 201).json(result);
});

export const getBank = catchAsync(async (req, res) => {
    res.json(await treasuryService.getBankSummary());
});

export const createBankCharges = catchAsync(async (req, res) => {
    const result = await treasuryService.createBankCharges(req.body, req.user?.id || null, getRequestIp(req));
    res.status(result.idempotent_replay ? 200 : 201).json(result);
});

export const getVatRates = catchAsync(async (req, res) => {
    res.json(await vatRatesService.list({ includeInactive: req.query.all === 'true' }));
});

export const createVatRate = catchAsync(async (req, res) => {
    res.status(201).json(await vatRatesService.save(req.body, null, req.user?.id || null, getRequestIp(req)));
});

export const updateVatRate = catchAsync(async (req, res) => {
    res.json(await vatRatesService.save(req.body, Number(req.params.id), req.user?.id || null, getRequestIp(req)));
});

export const getCardSettlements = catchAsync(async (req, res) => {
    res.json(await financeService.getCardSettlements());
});

export const createCardSettlement = catchAsync(async (req, res) => {
    const result = await financeService.createCardSettlement(req.body, req.user?.id || null, getRequestIp(req));
    res.status(result.idempotent_replay ? 200 : 201).json(result);
});

export const getOutgoingChecks = catchAsync(async (req, res) => {
    const rows = await financeService.getOutgoingChecks(req.query || {});
    res.json(rows);
});

export const getOutgoingCheck = catchAsync(async (req, res) => {
    const row = await financeService.getOutgoingCheck(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Cheque emitido no encontrado' });
    res.json(row);
});

export const updateOutgoingCheckStatus = catchAsync(async (req, res) => {
    const row = await financeService.updateOutgoingCheckStatus(req.params.id, req.body, req.user?.id || null);
    res.json(row);
});
