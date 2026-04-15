const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate, requireAdmin } = require('../../middleware/auth');

router.use(authenticate, requireAdmin);

// ─── GET /admin/contests ──────────────────────────────────────────────────────
router.get('/', async (req, res) => {
    try {
        const [rows] = await contestPool.query(`
            SELECT c.*,
                   u.username AS created_by_name,
                   COUNT(DISTINCT cp.problem_id) AS problem_count,
                   COUNT(DISTINCT cr.user_id)    AS participant_count
            FROM contests c
            LEFT JOIN learn_code.users u ON u.user_id = c.created_by
            LEFT JOIN contest_problems cp ON cp.contest_id = c.contest_id
            LEFT JOIN contest_registrations cr ON cr.contest_id = c.contest_id
            GROUP BY c.contest_id
            ORDER BY c.created_at DESC
        `);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /admin/contests ─────────────────────────────────────────────────────
router.post('/', async (req, res) => {
    const {
        title, description, start_time, end_time,
        freeze_time, reveal_after_end,
        access_code_required,
    } = req.body;

    if (!title || !start_time || !end_time) {
        return res.status(400).json({ success: false, error: 'Missing title, start_time, end_time' });
    }

    // Tự sinh mã 6 số nếu cần
    const needCode  = access_code_required ? 1 : 0;
    const code      = needCode
        ? Math.floor(100000 + Math.random() * 900000).toString()
        : null;

    try {
        const [result] = await contestPool.query(
            `INSERT INTO contests
             (title, description, start_time, end_time, freeze_time,
              reveal_after_end, access_code_required, access_code, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title,
                description   || null,
                start_time,
                end_time,
                freeze_time   || null,
                reveal_after_end !== undefined ? reveal_after_end : 1,
                needCode,
                code,
                req.user.user_id,
            ]
        );

        res.json({
            success:    true,
            contest_id: result.insertId,
            // Trả mã về cho admin để gửi cho thí sinh
            access_code: code,
            access_code_required: needCode,
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── PUT /admin/contests/:id ──────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
    const {
        title, description, start_time, end_time,
        freeze_time, reveal_after_end, status,
        access_code_required,
        regenerate_code, // true → sinh mã mới
    } = req.body;

    const fields = [];
    const vals   = [];

    if (title             !== undefined) { fields.push('title = ?');              vals.push(title); }
    if (description       !== undefined) { fields.push('description = ?');        vals.push(description); }
    if (start_time        !== undefined) { fields.push('start_time = ?');         vals.push(start_time); }
    if (end_time          !== undefined) { fields.push('end_time = ?');           vals.push(end_time); }
    if (freeze_time       !== undefined) { fields.push('freeze_time = ?');        vals.push(freeze_time || null); }
    if (reveal_after_end  !== undefined) { fields.push('reveal_after_end = ?');   vals.push(reveal_after_end); }
    if (status            !== undefined) { fields.push('status = ?');             vals.push(status); }
    if (access_code_required !== undefined) {
        fields.push('access_code_required = ?');
        vals.push(access_code_required ? 1 : 0);
    }

    // Sinh mã mới nếu admin yêu cầu
    let newCode = null;
    if (regenerate_code) {
        newCode = Math.floor(100000 + Math.random() * 900000).toString();
        fields.push('access_code = ?');
        vals.push(newCode);
    }

    if (fields.length === 0) {
        return res.status(400).json({ success: false, error: 'No fields to update' });
    }

    vals.push(req.params.id);

    try {
        await contestPool.query(
            `UPDATE contests SET ${fields.join(', ')} WHERE contest_id = ?`, vals
        );
        res.json({
            success: true,
            ...(newCode ? { new_access_code: newCode } : {}),
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /admin/contests/:id/access-code ─────────────────────────────────────
// Admin xem lại mã hiện tại bất cứ lúc nào
router.get('/:id/access-code', async (req, res) => {
    try {
        const [[contest]] = await contestPool.query(
            'SELECT contest_id, title, access_code, access_code_required FROM contests WHERE contest_id = ?',
            [req.params.id]
        );
        if (!contest) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true, data: contest });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /admin/contests/:id/submissions ─────────────────────────────────────
router.get('/:id/submissions', async (req, res) => {
    const { problem_id, user_id, verdict } = req.query;
    let where  = ['cs.contest_id = ?'];
    let params = [req.params.id];

    if (problem_id) { where.push('cs.problem_id = ?'); params.push(problem_id); }
    if (user_id)    { where.push('cs.user_id = ?');    params.push(user_id); }
    if (verdict)    { where.push('cs.verdict = ?');    params.push(verdict); }

    try {
        const [rows] = await contestPool.query(`
            SELECT cs.submission_id, cs.created_at,
                   u.username, u.full_name,
                   cp.title AS problem_title, cp.display_order AS problem_order,
                   cs.language, cs.verdict, cs.score,
                   cs.execution_time_ms, cs.status, cs.judged_at
            FROM contest_submissions cs
            JOIN learn_code.users u  ON u.user_id    = cs.user_id
            JOIN contest_problems cp ON cp.problem_id = cs.problem_id
            WHERE ${where.join(' AND ')}
            ORDER BY cs.created_at DESC
        `, params);
        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /admin/contests/:id/submissions/:subId ───────────────────────────────
router.get('/:id/submissions/:subId', async (req, res) => {
    try {
        const [[submission]] = await contestPool.query(`
            SELECT cs.*, u.username, cp.title AS problem_title
            FROM contest_submissions cs
            JOIN learn_code.users u  ON u.user_id    = cs.user_id
            JOIN contest_problems cp ON cp.problem_id = cs.problem_id
            WHERE cs.submission_id = ? AND cs.contest_id = ?
        `, [req.params.subId, req.params.id]);
        if (!submission) return res.status(404).json({ success: false, error: 'Not found' });

        const [details] = await contestPool.query(`
            SELECT csd.*, ctc.input_data, ctc.expected_output,
                   ctc.is_sample, ctc.display_order
            FROM contest_submission_details csd
            JOIN contest_test_cases ctc ON ctc.test_case_id = csd.test_case_id
            WHERE csd.submission_id = ?
            ORDER BY ctc.display_order
        `, [req.params.subId]);

        res.json({ success: true, data: { submission, details } });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /admin/contests/:id/scoreboard ──────────────────────────────────────
router.get('/:id/scoreboard', async (req, res) => {
    try {
        const [problems] = await contestPool.query(
            `SELECT problem_id, title, display_order, full_score
             FROM contest_problems WHERE contest_id = ? ORDER BY display_order`,
            [req.params.id]
        );
        const [scores] = await contestPool.query(`
            SELECT cups.user_id, u.username, u.full_name,
                   cups.problem_id, cups.best_score
            FROM contest_user_problem_score cups
            JOIN learn_code.users u ON u.user_id = cups.user_id
            WHERE cups.contest_id = ?
        `, [req.params.id]);

        const userMap = {};
        for (const row of scores) {
            if (!userMap[row.user_id]) {
                userMap[row.user_id] = {
                    user_id: row.user_id, username: row.username,
                    full_name: row.full_name, problems: {}, total: 0,
                };
            }
            userMap[row.user_id].problems[row.problem_id] = row.best_score;
            userMap[row.user_id].total += row.best_score;
        }

        const scoreboard = Object.values(userMap)
            .sort((a, b) => b.total - a.total)
            .map((u, idx) => ({ rank: idx + 1, ...u }));

        res.json({ success: true, problems, scoreboard });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;