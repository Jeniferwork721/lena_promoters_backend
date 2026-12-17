const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/mediaEditor.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/summary', ctrl.getEditorSummary);
router.get('/', ctrl.listEditorTrackers);
router.get('/:videoId', ctrl.getEditorTrackerById);
router.put('/:videoId/quality-check', ctrl.updateQualityCheck);
router.put('/:videoId/stages', ctrl.updateStages);
router.put('/:videoId/corrections/:type', ctrl.updateCorrection);
router.put('/:videoId/language', ctrl.updateLanguage);
router.post('/:videoId/review', ctrl.reviewEditorTracker);
router.delete('/:videoId', ctrl.deleteEditorTracker);

module.exports = router;
