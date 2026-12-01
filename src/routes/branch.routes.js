const express = require('express');
const router = express.Router();
const branchController = require('../controllers/branch.controller');
const { verifyStaffToken, requireMD } = require('../middlewares/auth.middleware');

// Public route to fetch all official Lena Promoters branches
router.get('/', branchController.getBranches);
router.get('/:id', branchController.getBranchById);

// Protected MD/Admin routes for branch management
router.post('/', verifyStaffToken, requireMD, branchController.createBranch);
router.put('/:id', verifyStaffToken, requireMD, branchController.updateBranch);
router.patch('/:id', verifyStaffToken, requireMD, branchController.updateBranch);
router.delete('/:id', verifyStaffToken, requireMD, branchController.deleteBranch);

module.exports = router;
