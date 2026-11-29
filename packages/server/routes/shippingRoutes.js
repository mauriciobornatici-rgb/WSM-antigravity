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

router.get('/carriers', canRead, controller.getCarriers);
router.post('/carriers', canDispatch, validate(schemas.carrierCreate), controller.createCarrier);
router.put('/carriers/:id', canDispatch, validate(schemas.carrierUpdate), controller.updateCarrier);

router.get('/shipments', canRead, validate(schemas.shipmentFilters), controller.getShipments);
router.get('/shipments/:id', canRead, validate(schemas.idParam), controller.getShipment);
router.post('/shipments/:id/events', canDispatch, validate(schemas.shipmentEvent), controller.addShipmentEvent);

export default router;
