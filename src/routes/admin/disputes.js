const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate, requireAdmin } = require('../../middleware/auth');
const { _rejudge } = require('./rejudge');

router.use(authenticate, requireAdmin);

// ─── GET /admin/disputes — Xem tất cả khiếu nại ──────────────────────────────
router.get('/', async (req, res) => {
    const { status, contest_id } = req.query;
    let where  = [];
    let params = [];
    if (status)     { where.push('d.status = ?');     params.push(status); }
    if (contest_id) { where.push('d.contest_id = ?'); params.push(contest_id); }

    try {
        const [rows] = await contestPool.query(`
            SELECT d.*,
                   u.username, u.full_name,
                   cp.title AS problem_title,
                   cs.score, cs.verdict, cs.language
            FROM contest_disputes d
            JOIN learn_code.users u     ON u.user_id    = d.user_id
            JOIN contest_problems cp    ON cp.problem_id = d.problem_id
            JOIN contest_submissions cs ON cs.submission_id = d.submission_id
            ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
            ORDER BY d.created_at DESC
        `, params);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /admin/disputes/:id/resolve ────────────────────────────────────────
// Admin resolve + tự động rejudge nếu muốn
router.post('/:id/resolve', async (req, res) => {
    const { action, admin_note } = req.body;
    // action: 'rejudge' | 'reject' | 'accept_manual'

    try {
        const [[dispute]] = await contestPool.query(
            'SELECT * FROM contest_disputes WHERE dispute_id = ?', [req.params.id]
        );
        if (!dispute) return res.status(404).json({ success: false, error: 'Not found' });

        if (action === 'rejudge') {
            // Chấm lại submission và tự động resolve
            const [[sub]] = await contestPool.query(
                'SELECT * FROM contest_submissions WHERE submission_id = ?',
                [dispute.submission_id]
            );
            await _rejudge(sub);

            await contestPool.query(
                `UPDATE contest_disputes
                 SET status = 'resolved', admin_note = ?, resolved_at = NOW()
                 WHERE dispute_id = ?`,
                [admin_note || 'Đã chấm lại submission', req.params.id]
            );
            return res.json({ success: true, message: 'Rejudged and resolved' });
        }

        const newStatus = action === 'reject' ? 'rejected' : 'resolved';
        await contestPool.query(
            `UPDATE contest_disputes
             SET status = ?, admin_note = ?, resolved_at = NOW()
             WHERE dispute_id = ?`,
            [newStatus, admin_note, req.params.id]
        );

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;