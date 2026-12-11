const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/mediaVideo.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/summary', ctrl.getVideoSummary);
router.get('/', ctrl.listVideos);
router.get('/:id', ctrl.getVideoById);
router.post('/', ctrl.createVideo);
router.put('/:id', ctrl.updateVideo);
router.patch('/:id/status', ctrl.updateVideoStatus);
router.delete('/:id', ctrl.deleteVideo);

module.exports = router;
