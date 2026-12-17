const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/askevaWebhook.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.get('/webhook', ctrl.verifyWebhook);
router.post('/webhook', ctrl.receiveWebhook);
router.get('/responses', verifyStaffToken, ctrl.listWebhookResponses);

module.exports = router;
