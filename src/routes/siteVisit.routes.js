const express = require('express');
const multer = require('multer');
const router = express.Router();
const siteVisitController = require('../controllers/siteVisit.controller');
const bookingWorkflow = require('../controllers/bookingWorkflow.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Public customer lookup & combined POST (CRM v2 authenticated or public customer booking)
router.get('/by-phone/:phone', siteVisitController.getVisitsByPhone);
router.post('/', siteVisitController.postSiteVisitEntry);

// Staff CRM v2 management (USED TODAY)
router.get('/', verifyStaffToken, siteVisitController.getAllSiteVisits);
router.get('/:id', verifyStaffToken, siteVisitController.getSiteVisitById);
router.put('/:id', verifyStaffToken, siteVisitController.replaceSiteVisit);
router.patch('/:id/status', verifyStaffToken, siteVisitController.updateSiteVisit);
router.post('/:id/ready-to-book', verifyStaffToken, bookingWorkflow.readyToBook);

// Booking, Payments, EMI, Loan, Plan Switch (NEEDED)
router.put('/:id/booking/confirmation', verifyStaffToken, bookingWorkflow.saveConfirmation);
router.post('/:id/booking', verifyStaffToken, bookingWorkflow.recordBooking);
router.post('/:id/booking/payments', verifyStaffToken, bookingWorkflow.addPayment);
router.put('/:id/booking/emi', verifyStaffToken, bookingWorkflow.saveEmiPlan);
router.post('/:id/booking/emi/received', verifyStaffToken, bookingWorkflow.markEmiReceived);
router.put('/:id/booking/loan', verifyStaffToken, bookingWorkflow.updateLoanStage);
router.post('/:id/booking/switch-plan', verifyStaffToken, bookingWorkflow.switchPlan);

// Private Registration Documents (USED TODAY + NEEDED)
router.post('/:id/documents', verifyStaffToken, docUpload.single('file'), bookingWorkflow.uploadDocument);
router.get('/:id/documents/:fileId', verifyStaffToken, bookingWorkflow.downloadDocument);
router.post('/:id/documents/:fileId/access', verifyStaffToken, bookingWorkflow.logDocumentAccess);
router.post('/:id/documents/ready', verifyStaffToken, bookingWorkflow.markDocsReady);
router.delete('/:id/documents/ready', verifyStaffToken, bookingWorkflow.reopenDocs);
router.patch('/:id/documents/:docKey', verifyStaffToken, bookingWorkflow.updateDocumentCheck);

// Follow-ups on site visits (NEEDED)
router.post('/:id/follow-ups', verifyStaffToken, bookingWorkflow.addFollowUp);

// Registration workflow (NEEDED)
router.post('/:id/registration/start', verifyStaffToken, bookingWorkflow.startRegistration);
router.patch('/:id/registration', verifyStaffToken, bookingWorkflow.updateRegistration);
router.patch('/:id/registration/status', verifyStaffToken, bookingWorkflow.updateRegistrationStatus);
router.post('/:id/registration/complete', verifyStaffToken, bookingWorkflow.completeRegistration);

module.exports = router;
