const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/staffLocation.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.post('/ping', ctrl.pingLocation);
router.post('/fcm-token', ctrl.registerFcmToken);
router.get('/pending-request', ctrl.getPendingRequest);
router.post('/:staffId/request', ctrl.requestLiveLocation);
router.get('/', ctrl.listStaffLocations);

module.exports = router;
