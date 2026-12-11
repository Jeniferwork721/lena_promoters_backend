const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/mediaPerformance.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/', ctrl.listPostBoosts);
router.patch('/:id', ctrl.updatePostBoost);

module.exports = router;
