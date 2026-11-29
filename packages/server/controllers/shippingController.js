import lostShipmentUseCase from '../domains/shipping/LostShipmentUseCase.js';
import catchAsync from '../utils/catchAsync.js';
import getRequestIp from '../utils/requestIp.js';
import shipmentService from '../domains/shipping/ShipmentService.js';

export const getCarriers = catchAsync(async (req, res) => {
    res.json(await shipmentService.listCarriers({ includeInactive: req.query?.all === 'true' }));
});

export const createCarrier = catchAsync(async (req, res) => {
    res.status(201).json(await shipmentService.createCarrier(req.body, req.user?.id || null, getRequestIp(req)));
});

export const updateCarrier = catchAsync(async (req, res) => {
    res.json(await shipmentService.updateCarrier(req.params.id, req.body, req.user?.id || null, getRequestIp(req)));
});

export const getShipments = catchAsync(async (req, res) => {
    res.json(await shipmentService.getShipments(req.validatedQuery || req.query));
});

export const getShipment = catchAsync(async (req, res) => {
    res.json(await shipmentService.getShipment(req.params.id));
});

export const addShipmentEvent = catchAsync(async (req, res) => {
    res.status(201).json(await shipmentService.addEvent(req.params.id, req.body, req.user?.id || null, getRequestIp(req)));
});

export const writeOffLostShipment = catchAsync(async (req, res) => {
    res.status(201).json(await lostShipmentUseCase.execute(req.params.id, { userId: req.user?.id || null, ipAddress: getRequestIp(req) }));
});

export const updateCarrierClaim = catchAsync(async (req, res) => {
    res.json(await shipmentService.updateCarrierClaim(req.params.id, req.body, req.user?.id || null, getRequestIp(req)));
});
