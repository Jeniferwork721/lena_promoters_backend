const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/mediaUpload.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/summary', ctrl.getMediaUploadSummary);
router.get('/available-videos', ctrl.getAvailableVideos);
router.get('/', ctrl.listMediaUploads);
router.post('/', ctrl.createMediaUpload);
router.put('/:id', ctrl.updateMediaUpload);
router.patch('/platforms/:platformId/retry', ctrl.retryPlatformUpload);
router.delete('/:id', ctrl.deleteMediaUpload);

module.exports = router;
