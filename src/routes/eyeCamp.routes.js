const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/eyeCamp.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/', ctrl.listEyeCampEntries);
router.get('/export', ctrl.exportEyeCampCsv);
router.post('/', ctrl.createEyeCampEntry);
router.delete('/:id', ctrl.deleteEyeCampEntry);

module.exports = router;
