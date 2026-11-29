import express from 'express';
import * as controller from '../controllers/warrantiesController.js';
import { validate, schemas } from '../middleware/validationMiddleware.js';
import { authorizePermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '@wsm/common';

const router = express.Router();
const warrantyRoles = authorizePermission(PERMISSIONS.WARRANTIES_MANAGE);
// Approving issues the credit note and moves stock: a manager or administrator. One of them may
// approve a return they registered themselves (usuario, 2026-11-29, ADR-032).
const returnApprovalRoles = authorizePermission(PERMISSIONS.RETURNS_APPROVE);
const creditNoteWriteRoles = authorizePermission(PERMISSIONS.INVOICES_MANAGE);

// Warranties
router.get('/warranties', warrantyRoles, validate(schemas.warrantiesFilters), controller.getWarranties);
router.post('/warranties', warrantyRoles, validate(schemas.warrantyCreate), controller.createWarranty);
router.put('/warranties/:id/status', warrantyRoles, validate(schemas.warrantyStatusUpdate), controller.updateWarrantyStatus);

// Client Returns
router.get('/client-returns/analytics', warrantyRoles, controller.getReturnsAnalytics);
router.get('/client-returns', warrantyRoles, validate(schemas.clientReturnsFilters), controller.getReturns);
router.post('/client-returns', warrantyRoles, validate(schemas.clientReturnCreate), controller.createReturn);
router.post('/client-returns/:id/approve', returnApprovalRoles, validate(schemas.idParam), controller.approveReturn);
router.post('/client-returns/:id/reject', returnApprovalRoles, validate(schemas.clientReturnDecision), controller.rejectReturn);
router.post('/client-returns/:id/cancel', returnApprovalRoles, validate(schemas.clientReturnDecision), controller.cancelReturn);
// Paying out a return: cash needs the cash permission, a transfer needs accounting (checked in the controller).
router.get('/client-returns/:id/refunds', warrantyRoles, validate(schemas.idParam), controller.getReturnRefunds);
router.post('/client-returns/:id/refunds', warrantyRoles, validate(schemas.clientReturnRefund), controller.refundReturn);

// Credit Notes
router.get('/credit-notes', warrantyRoles, validate(schemas.creditNotesFilters), controller.getCreditNotes);
router.post('/credit-notes', creditNoteWriteRoles, validate(schemas.creditNoteCreate), controller.createCreditNote);
router.post('/credit-notes/:id/authorize', creditNoteWriteRoles, validate(schemas.idParam), controller.authorizeCreditNote);

export default router;
