const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/frontOfficeChecklist.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/', ctrl.getChecklists);
router.put('/:date', ctrl.saveChecklist);

module.exports = router;
