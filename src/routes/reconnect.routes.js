const express = require('express');
const router = express.Router();
const reconnectController = require('../controllers/reconnect.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/', reconnectController.getReconnects);
router.post('/sync', reconnectController.syncReconnects);

module.exports = router;
