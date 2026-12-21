const express = require('express');
const multer = require('multer');
const router = express.Router();
const ctrl = require('../controllers/chat.controller');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Number(process.env.CHAT_MAX_DOC_BYTES || 10 * 1024 * 1024) + 1024 },
});

router.use(verifyStaffToken);

router.get('/people', ctrl.getPeople);
router.get('/conversations', ctrl.listConversations);
router.post('/conversations', ctrl.createConversation);
router.get('/conversations/:id', ctrl.getConversation);
router.post('/conversations/:id/members', ctrl.addMembers);
router.delete('/conversations/:id/members/:personId', ctrl.removeMember);

router.get('/conversations/:id/messages', ctrl.listMessages);
router.post('/conversations/:id/messages', ctrl.sendMessage);
router.delete('/messages/:id', ctrl.deleteMessage);

router.put('/messages/:id/vote', ctrl.votePoll);
router.post('/messages/:id/close', ctrl.closePoll);

router.post('/conversations/:id/read', ctrl.markRead);
router.get('/unread', ctrl.getUnread);

router.post('/files', upload.single('file'), ctrl.uploadChatFile);
router.get('/files/:id', ctrl.getChatFile);

router.get('/sync', ctrl.syncChat);

module.exports = router;
