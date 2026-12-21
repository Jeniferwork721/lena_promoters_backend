const express = require('express');
const router = express.Router();

const authRoutes = require('./auth.routes');
const propertyRoutes = require('./property.routes');
const couponRoutes = require('./coupon.routes');
const siteVisitRoutes = require('./siteVisit.routes');
const uploadRoutes = require('./upload.routes');
const branchRoutes = require('./branch.routes');
const crmRoutes = require('./crm.routes');
const layoutRoutes = require('./layout.routes');
const dailyPostRoutes = require('./dailyPost.routes');
const lenaVoiceRoutes = require('./lenaVoice.routes');
const whatsappRoutes = require('./whatsapp.routes');
const reconnectRoutes = require('./reconnect.routes');
const attendanceRoutes = require('./attendance.routes');
const mediaVideoRoutes = require('./mediaVideo.routes');
const mediaEditorRoutes = require('./mediaEditor.routes');
const mediaUploadRoutes = require('./mediaUpload.routes');
const mediaPerformanceRoutes = require('./mediaPerformance.routes');
const mediaBoostRoutes = require('./mediaBoost.routes');
const askevaIntegrationRoutes = require('./askevaIntegration.routes');
const frontOfficeChecklistRoutes = require('./frontOfficeChecklist.routes');
const eyeCampRoutes = require('./eyeCamp.routes');
const staffLocationRoutes = require('./staffLocation.routes');
const chatRoutes = require('./chat.routes');
const authController = require('../controllers/auth.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

// Health check endpoint (Public, ultra-fast connection & uptime monitoring)
router.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Lena Promoters API is running smoothly',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
  });
});

// Root level change-password endpoint (resolves /api/v1/change-password directly)
router.post('/change-password', (req, res, next) => {
  if (req.headers.authorization) {
    return verifyStaffToken(req, res, () => authController.changePassword(req, res, next));
  }
  return authController.changePassword(req, res, next);
});

// Mount routes
router.use('/auth', authRoutes);
router.use('/properties', propertyRoutes);
router.use('/layouts', layoutRoutes);
router.use('/coupons', couponRoutes);
router.use('/site-visits', siteVisitRoutes);
router.use('/uploads', uploadRoutes);
router.use('/branches', branchRoutes);
router.use('/daily-posts', dailyPostRoutes);
router.use('/lena-voice', lenaVoiceRoutes);
router.use('/whatsapp', whatsappRoutes);
router.use('/reconnects', reconnectRoutes);
router.use('/attendance', attendanceRoutes);
router.use('/videos', mediaVideoRoutes);
router.use('/editor-tracker', mediaEditorRoutes);
router.use('/media-uploads', mediaUploadRoutes);
router.use('/post-reviews', mediaPerformanceRoutes);
router.use('/post-boosts', mediaBoostRoutes);
router.use('/integrations/askeva', askevaIntegrationRoutes);
router.use('/front-office-checklist', frontOfficeChecklistRoutes);
router.use('/eye-camp', eyeCampRoutes);
router.use('/staff-location', staffLocationRoutes);
router.use('/chat', chatRoutes);

// Mount CRM routes both at root and /crm namespace for full compatibility
router.use('/', crmRoutes);
router.use('/crm', crmRoutes);

module.exports = router;
