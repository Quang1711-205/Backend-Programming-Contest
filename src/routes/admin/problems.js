const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate, requireAdmin } = require('../../middleware/auth');

router.use(authenticate, requireAdmin);

// ─── POST /admin/problems ─────────────────────────────────────────────────────
// Tạo bài mới trong contest (bao gồm subtasks + test cases)
router.post('/', async (req, res) => {
    const {
        contest_id,
        title,
        description,
        input_format,
        output_format,
        constraints,
        full_score     = 100,
        time_limit_s   = 1.0,
        memory_limit_mb = 256,
        score_per_test = 20,   // ← admin config điểm mỗi test case
        display_order  = 1,
        subtasks = [],         // [{subtask_order, score}]
        test_cases = [],       // [{subtask_order, input_data, expected_output, is_sample, display_order}]
    } = req.body;

    if (!contest_id || !title) {
        return res.status(400).json({ success: false, error: 'Missing contest_id or title' });
    }

    const conn = await contestPool.getConnection();
    try {
        await conn.beginTransaction();

        // 1. Tạo problem
        const [probResult] = await conn.query(
            `INSERT INTO contest_problems
             (contest_id, title, description, input_format, output_format, constraints,
              full_score, time_limit_s, memory_limit_mb, score_per_test, display_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [contest_id, title, description, input_format, output_format, constraints,
             full_score, time_limit_s, memory_limit_mb, score_per_test, display_order]
        );
        const problem_id = probResult.insertId;

        // 2. Tạo subtasks (nếu có)
        const subtaskIdMap = {}; // subtask_order → subtask_id
        for (const st of subtasks) {
            const [stResult] = await conn.query(
                `INSERT INTO contest_subtasks (problem_id, subtask_order, score) VALUES (?, ?, ?)`,
                [problem_id, st.subtask_order, st.score]
            );
            subtaskIdMap[st.subtask_order] = stResult.insertId;
        }

        // 3. Tạo test cases
        for (const tc of test_cases) {
            const subtask_id = tc.subtask_order ? (subtaskIdMap[tc.subtask_order] || null) : null;
            await conn.query(
                `INSERT INTO contest_test_cases
                 (problem_id, subtask_id, input_data, expected_output, is_sample, display_order)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [problem_id, subtask_id, tc.input_data, tc.expected_output,
                 tc.is_sample ? 1 : 0, tc.display_order || 1]
            );
        }

        await conn.commit();
        res.json({ success: true, problem_id });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ success: false, error: err.message });
    } finally {
        conn.release();
    }
});

// ─── PUT /admin/problems/:id ──────────────────────────────────────────────────
// Sửa thông tin bài (title, limits, score_per_test)
router.put('/:id', async (req, res) => {
    const {
        title, description, input_format, output_format,
        constraints, full_score, time_limit_s,
        memory_limit_mb, score_per_test, display_order,
    } = req.body;
    try {
        await contestPool.query(
            `UPDATE contest_problems
             SET title           = COALESCE(?, title),
                 description     = COALESCE(?, description),
                 input_format    = COALESCE(?, input_format),
                 output_format   = COALESCE(?, output_format),
                 constraints     = COALESCE(?, constraints),
                 full_score      = COALESCE(?, full_score),
                 time_limit_s    = COALESCE(?, time_limit_s),
                 memory_limit_mb = COALESCE(?, memory_limit_mb),
                 score_per_test  = COALESCE(?, score_per_test),
                 display_order   = COALESCE(?, display_order)
             WHERE problem_id = ?`,
            [title, description, input_format, output_format, constraints,
             full_score, time_limit_s, memory_limit_mb, score_per_test,
             display_order, req.params.id]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── DELETE /admin/problems/:id ───────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
    try {
        await contestPool.query('DELETE FROM contest_problems WHERE problem_id = ?', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /admin/problems/:id ──────────────────────────────────────────────────
// Xem chi tiết bài (bao gồm tất cả test cases - admin thấy hết)
router.get('/:id', async (req, res) => {
    try {
        const [[problem]] = await contestPool.query(
            'SELECT * FROM contest_problems WHERE problem_id = ?', [req.params.id]
        );
        if (!problem) return res.status(404).json({ success: false, error: 'Not found' });

        const [subtasks] = await contestPool.query(
            'SELECT * FROM contest_subtasks WHERE problem_id = ? ORDER BY subtask_order',
            [req.params.id]
        );

        const [testCases] = await contestPool.query(
            'SELECT * FROM contest_test_cases WHERE problem_id = ? ORDER BY display_order',
            [req.params.id]
        );

        res.json({ success: true, data: { problem, subtasks, testCases } });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /admin/problems/:id/test-cases ─────────────────────────────────────
// Thêm test case vào bài đã tồn tại
router.post('/:id/test-cases', async (req, res) => {
    const { subtask_id, input_data, expected_output, is_sample, display_order } = req.body;
    try {
        const [result] = await contestPool.query(
            `INSERT INTO contest_test_cases
             (problem_id, subtask_id, input_data, expected_output, is_sample, display_order)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [req.params.id, subtask_id || null, input_data, expected_output,
             is_sample ? 1 : 0, display_order || 1]
        );
        res.json({ success: true, test_case_id: result.insertId });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── PUT /admin/test-cases/:tcId ─────────────────────────────────────────────
// Sửa test case
router.put('/test-cases/:tcId', async (req, res) => {
    const { input_data, expected_output, is_sample, display_order, subtask_id } = req.body;
    try {
        await contestPool.query(
            `UPDATE contest_test_cases
             SET input_data      = COALESCE(?, input_data),
                 expected_output = COALESCE(?, expected_output),
                 is_sample       = COALESCE(?, is_sample),
                 display_order   = COALESCE(?, display_order),
                 subtask_id      = COALESCE(?, subtask_id)
             WHERE test_case_id = ?`,
            [input_data, expected_output, is_sample, display_order, subtask_id, req.params.tcId]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── DELETE /admin/test-cases/:tcId ──────────────────────────────────────────
router.delete('/test-cases/:tcId', async (req, res) => {
    try {
        await contestPool.query('DELETE FROM contest_test_cases WHERE test_case_id = ?', [req.params.tcId]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;