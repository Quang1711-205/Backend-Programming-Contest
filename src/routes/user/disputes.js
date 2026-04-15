const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate } = require('../../middleware/auth');

router.use(authenticate);

// ─── POST /disputes — Gửi khiếu nại ─────────────────────────────────────────
router.post('/', async (req, res) => {
    const { submission_id, reason } = req.body;
    const user_id = req.user.user_id;

    if (!submission_id || !reason?.trim()) {
        return res.status(400).json({ success: false, error: 'Thiếu submission_id hoặc lý do' });
    }

    try {
        // Verify submission thuộc về user này
        const [[sub]] = await contestPool.query(
            `SELECT cs.*, c.end_time FROM contest_submissions cs
             JOIN contests c ON c.contest_id = cs.contest_id
             WHERE cs.submission_id = ? AND cs.user_id = ?`,
            [submission_id, user_id]
        );
        if (!sub) return res.status(404).json({ success: false, error: 'Submission not found' });

        // Chỉ khiếu nại được trong 24h sau khi contest kết thúc
        const deadline = new Date(sub.end_time);
        deadline.setHours(deadline.getHours() + 24);
        if (new Date() > deadline) {
            return res.status(400).json({ success: false, error: 'Hết thời gian khiếu nại (24h sau thi)' });
        }

        // Không cho khiếu nại 2 lần cùng submission
        const [[existing]] = await contestPool.query(
            `SELECT dispute_id FROM contest_disputes
             WHERE submission_id = ? AND user_id = ? AND status != 'rejected'`,
            [submission_id, user_id]
        );
        if (existing) {
            return res.status(400).json({ success: false, error: 'Bạn đã gửi khiếu nại cho submission này' });
        }

        const [result] = await contestPool.query(
            `INSERT INTO contest_disputes
             (submission_id, user_id, contest_id, problem_id, reason)
             VALUES (?, ?, ?, ?, ?)`,
            [submission_id, user_id, sub.contest_id, sub.problem_id, reason.trim()]
        );

        res.json({ success: true, dispute_id: result.insertId });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /disputes — Lịch sử khiếu nại của user ──────────────────────────────
router.get('/', async (req, res) => {
    try {
        const [rows] = await contestPool.query(
            `SELECT d.*, cp.title AS problem_title, cs.score, cs.verdict
             FROM contest_disputes d
             JOIN contest_problems cp ON cp.problem_id = d.problem_id
             JOIN contest_submissions cs ON cs.submission_id = d.submission_id
             WHERE d.user_id = ?
             ORDER BY d.created_at DESC`,
            [req.user.user_id]
        );
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;