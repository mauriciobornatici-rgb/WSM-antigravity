import express from 'express';
import * as controller from '../controllers/shippingController.js';
import { validate, schemas } from '../middleware/validationMiddleware.js';
import { authorizePermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '@wsm/common';

// Plan integral, etapa 2: carriers and shipments. Reading goes with the orders; dispatching,
// reporting news and keeping the carriers, with the dispatch permission.
const router = express.Router();
const canRead = authorizePermission(PERMISSIONS.ORDERS_READ);
const canDispatch = authorizePermission(PERMISSIONS.ORDERS_DISPATCH);
// Writing off a lost shipment credits the customer: same permission as approving a return.
const canApproveReturns = authorizePermission(PERMISSIONS.RETURNS_APPROVE);

router.get('/carriers', canRead, controller.getCarriers);
router.post('/carriers', canDispatch, validate(schemas.carrierCreate), controller.createCarrier);
router.put('/carriers/:id', canDispatch, validate(schemas.carrierUpdate), controller.updateCarrier);

router.get('/shipments', canRead, validate(schemas.shipmentFilters), controller.getShipments);
router.get('/shipments/:id', canRead, validate(schemas.idParam), controller.getShipment);
router.post('/shipments/:id/events', canDispatch, validate(schemas.shipmentEvent), controller.addShipmentEvent);
router.post('/shipments/:id/write-off', canApproveReturns, validate(schemas.idParam), controller.writeOffLostShipment);
router.put('/shipments/:id/carrier-claim', canApproveReturns, validate(schemas.carrierClaim), controller.updateCarrierClaim);

export default router;
