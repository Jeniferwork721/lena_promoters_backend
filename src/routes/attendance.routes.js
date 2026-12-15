const express = require('express');
const router = express.Router();
const attendanceController = require('../controllers/attendance.controller');
const upload = require('../middlewares/upload.middleware');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

router.use(verifyStaffToken);

router.get('/today', attendanceController.getTodayAttendance);
router.get('/summary', attendanceController.getAttendanceSummary);
router.get('/monthly', attendanceController.getMonthlyAttendance);
router.get('/', attendanceController.getAttendanceList);
router.post('/check-in', upload.single('photo'), attendanceController.checkIn);
router.post('/check-out', upload.single('photo'), attendanceController.checkOut);
router.post('/lunch-out', attendanceController.lunchOut);
router.post('/lunch-in', attendanceController.lunchIn);
router.delete('/clear-old', attendanceController.clearOldAttendance);

module.exports = router;
