const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/mediaPerformance.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/summary', ctrl.getPostReviewsSummary);
router.get('/', ctrl.listPostReviews);
router.get('/:uploadPlatformId', ctrl.getPostReviewDetail);
router.post('/', ctrl.createPostReview);
router.put('/:reviewId', ctrl.updatePostReview);

module.exports = router;
