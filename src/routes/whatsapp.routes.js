const express = require('express');
const router = express.Router();
const whatsappReportController = require('../controllers/whatsappReport.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/groups', whatsappReportController.getGroups);
router.post('/groups', whatsappReportController.createGroup);
router.patch('/groups/:id', whatsappReportController.updateGroup);
router.get('/reports', whatsappReportController.getReports);
router.put('/reports/:date', whatsappReportController.upsertReport);

module.exports = router;
