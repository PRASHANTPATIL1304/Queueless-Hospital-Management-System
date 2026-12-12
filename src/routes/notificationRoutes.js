const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const firebaseService = require('../services/firebaseService');

const router = express.Router();

// GET /api/notifications
router.get('/', requireAuth, async (req, res) => {
  try {
    const notifications = await db.all(
      `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50`,
      [req.user.id]
    );
    const unreadRow = await db.get(
      `SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0`,
      [req.user.id]
    );
    res.json({
      notifications,
      unreadCount: unreadRow ? unreadRow.unread : 0
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/read-all
router.post('/read-all', requireAuth, async (req, res) => {
  try {
    await db.run(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`, [req.user.id]);
    res.json({ message: 'All notifications marked as read.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/:id/read
router.post('/:id/read', requireAuth, async (req, res) => {
  try {
    await db.run(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`, [
      Number(req.params.id),
      req.user.id
    ]);
    res.json({ message: 'Notification marked as read.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/fcm-token
router.post('/fcm-token', requireAuth, async (req, res) => {
  try {
    const { token, device_label, platform } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'FCM token is required.' });
    }
    const saved = await firebaseService.registerFcmToken(
      req.user.id,
      token,
      device_label || 'Web Browser',
      platform || 'web'
    );
    res.json({ fcmToken: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications/firebase-status
router.get('/firebase-status', requireAuth, async (req, res) => {
  try {
    const status = await firebaseService.getFirebaseStatus();
    const myTokens = await firebaseService.getUserTokens(req.user.id);
    res.json({ firebase: status, myTokens });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/test-push
router.post('/test-push', requireAuth, async (req, res) => {
  try {
    const { target_user_id, title, message } = req.body || {};
    const targetId =
      req.user.role === 'admin' && target_user_id ? Number(target_user_id) : req.user.id;

    const saved = await firebaseService.sendNotification({
      userId: targetId,
      type: 'SYSTEM_TEST',
      title: title || 'Firebase Push Notification Test',
      message:
        message ||
        'QueueLess Hospital Management System: Firebase Cloud Messaging delivery verified!',
      data: { triggeredBy: req.user.email }
    });

    res.json({ notification: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications/logs (Admin Firebase Delivery Logs)
router.get('/logs', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const logs = await db.all(
      `SELECT n.*, u.full_name AS recipient_name, u.email AS recipient_email, u.role AS recipient_role
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT 100`
    );
    const tokens = await db.all(
      `SELECT ft.*, u.full_name, u.email, u.role
       FROM fcm_tokens ft
       JOIN users u ON u.id = ft.user_id
       WHERE ft.is_active = 1
       ORDER BY ft.last_seen_at DESC`
    );
    res.json({ logs, tokens });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications/stream (Server-Sent Events for real-time Firebase/Queue push)
router.get('/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  res.write(`event: connected\ndata: ${JSON.stringify({ userId: req.user.id })}\n\n`);
  firebaseService.addSseClient(req.user.id, res);

  const heartbeat = setInterval(() => {
    try {
      res.write(`event: ping\ndata: ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    firebaseService.removeSseClient(req.user.id, res);
  });
});

module.exports = router;
