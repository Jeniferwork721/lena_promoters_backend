const express = require('express');
const router = express.Router();
const siteVisitController = require('../controllers/siteVisit.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

// Public customer lookup & combined POST (CRM v2 authenticated or public customer booking)
router.get('/by-phone/:phone', siteVisitController.getVisitsByPhone);
router.post('/', siteVisitController.postSiteVisitEntry);

// Staff CRM v2 management
router.get('/', verifyStaffToken, siteVisitController.getAllSiteVisits);
router.get('/:id', verifyStaffToken, siteVisitController.getSiteVisitById);
router.put('/:id', verifyStaffToken, siteVisitController.replaceSiteVisit);
router.patch('/:id/status', verifyStaffToken, siteVisitController.updateSiteVisit);

module.exports = router;
