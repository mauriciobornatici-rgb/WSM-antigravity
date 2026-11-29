import express from 'express';
import dailyControl from '../domains/controls/DailyControlService.js';
import catchAsync from '../utils/catchAsync.js';
import { authorizePermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '@wsm/common';

// Plan integral 1.5: the daily control. Whoever sees the treasury sees it (administrator, manager
// and accounting); running it by hand is for whoever keeps the books.
const router = express.Router();
const canRead = authorizePermission(PERMISSIONS.TREASURY_READ);
const canRun = authorizePermission(PERMISSIONS.ACCOUNTING_MANAGE);

router.get('/controls/latest', canRead, catchAsync(async (req, res) => {
    res.json({ run: await dailyControl.latest() });
}));

router.get('/controls/history', canRead, catchAsync(async (req, res) => {
    res.json(await dailyControl.history(req.query?.limit));
}));

router.post('/controls/run', canRun, catchAsync(async (req, res) => {
    const run = await dailyControl.runManual({ userId: req.user?.id || null });
    res.status(run.reused ? 200 : 201).json(run);
}));

export default router;
