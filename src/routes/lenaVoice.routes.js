const express = require('express');
const router = express.Router();
const lenaVoiceController = require('../controllers/lenaVoice.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/status', lenaVoiceController.getStatus);
router.post('/token', lenaVoiceController.createToken);

module.exports = router;
