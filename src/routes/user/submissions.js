const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate } = require('../../middleware/auth');

router.use(authenticate);

// ─── GET /submissions ─────────────────────────────────────────────────────────
// BUG FIX (3): Admin dùng token khác user_id → submissions của admin không hiện
// Thêm: nếu là admin thì xem được tất cả, còn user thì chỉ xem của mình
router.get('/', async (req, res) => {
    const { contest_id, problem_id } = req.query;
    const page    = Math.max(1, parseInt(req.query.page)  || 1);
    const limit   = Math.min(50, parseInt(req.query.limit) || 20);
    const offset  = (page - 1) * limit;
    const user_id = req.user.user_id;
    const isAdmin = req.user.role === 'admin';

    // Admin xem được tất cả, user chỉ xem của mình
    let where  = isAdmin ? [] : ['cs.user_id = ?'];
    let params = isAdmin ? [] : [user_id];

    if (contest_id) { where.push('cs.contest_id = ?'); params.push(contest_id); }
    if (problem_id) { where.push('cs.problem_id = ?'); params.push(problem_id); }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    try {
        const [[{ total }]] = await contestPool.query(
            `SELECT COUNT(*) AS total FROM contest_submissions cs ${whereClause}`,
            params
        );

        const [rows] = await contestPool.query(`
            SELECT
                cs.submission_id,
                cs.contest_id,
                cs.user_id,
                cs.created_at,
                cs.language,
                cs.verdict,
                cs.score,
                cs.subtask_scores,
                cs.execution_time_ms,
                cs.status,
                cs.judged_at,
                cp.title         AS problem_title,
                cp.display_order AS problem_order,
                cp.full_score,
                cp.score_per_test,
                c.title          AS contest_title,
                u.username,
                CASE WHEN cups.best_submission_id = cs.submission_id THEN 1 ELSE 0 END AS is_best
            FROM contest_submissions cs
            JOIN contest_problems cp ON cp.problem_id = cs.problem_id
            JOIN contests c          ON c.contest_id  = cs.contest_id
            JOIN learn_code.users u  ON u.user_id     = cs.user_id
            LEFT JOIN contest_user_problem_score cups
                ON  cups.problem_id  = cs.problem_id
                AND cups.contest_id  = cs.contest_id
                AND cups.user_id     = cs.user_id
            ${whereClause}
            ORDER BY cs.created_at DESC
            LIMIT ? OFFSET ?
        `, [...params, limit, offset]);

        // Parse subtask_scores JSON
        const data = rows.map(r => ({
            ...r,
            subtask_scores: r.subtask_scores
                ? (() => { try { return JSON.parse(r.subtask_scores); } catch { return null; } })()
                : null,
        }));

        res.json({
            success: true,
            data,
            pagination: {
                page, limit,
                total,
                total_pages: Math.ceil(total / limit),
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /submissions/:id ─────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
    try {
        const user_id = req.user.user_id;
        const isAdmin = req.user.role === 'admin';

        // Admin xem được tất cả submission, user chỉ xem của mình
        const ownerClause = isAdmin ? '' : 'AND cs.user_id = ?';
        const ownerParams = isAdmin ? [req.params.id] : [req.params.id, user_id];

        const [[sub]] = await contestPool.query(
            `SELECT cs.*, cp.title AS problem_title, cp.full_score,
                    cp.score_per_test, c.end_time, c.reveal_after_end,
                    c.title AS contest_title, u.username
             FROM contest_submissions cs
             JOIN contest_problems cp ON cp.problem_id = cs.problem_id
             JOIN contests c          ON c.contest_id  = cs.contest_id
             JOIN learn_code.users u  ON u.user_id     = cs.user_id
             WHERE cs.submission_id = ? ${ownerClause}`,
            ownerParams
        );
        if (!sub) return res.status(404).json({ success: false, error: 'Not found' });

        const isEnded      = new Date(sub.end_time) < new Date();
        const shouldReveal = isEnded && sub.reveal_after_end === 1;

        // Parse subtask_scores JSON
        let subtaskScores = null;
        try { subtaskScores = sub.subtask_scores ? JSON.parse(sub.subtask_scores) : null; }
        catch (_) {}

        // BUG FIX (2): actual_output luôn NULL vì judge.js set null cho hidden test
        // Nhưng khi reveal=true, DB vẫn có actual_output trong contest_submission_details
        // → Phải query actual_output trực tiếp từ DB thay vì dùng giá trị judge trả về
        const [details] = await contestPool.query(
            `SELECT
                csd.detail_id,
                csd.status,
                csd.execution_time_ms,
                csd.memory_used_mb,
                csd.actual_output,                          -- luôn lấy từ DB
                ctc.display_order,
                ctc.is_sample,
                ctc.subtask_id,
                CASE WHEN ctc.is_sample = 1 OR ? = 1 THEN ctc.input_data      ELSE NULL END AS input_data,
                CASE WHEN ctc.is_sample = 1 OR ? = 1 THEN ctc.expected_output ELSE NULL END AS expected_output,
                -- actual_output: sample luôn show, hidden chỉ show khi reveal
                CASE WHEN ctc.is_sample = 1 OR ? = 1 THEN csd.actual_output   ELSE NULL END AS actual_output_display
             FROM contest_submission_details csd
             JOIN contest_test_cases ctc ON ctc.test_case_id = csd.test_case_id
             WHERE csd.submission_id = ?
             ORDER BY ctc.display_order`,
            [shouldReveal ? 1 : 0, shouldReveal ? 1 : 0, shouldReveal ? 1 : 0, req.params.id]
        );

        // Đổi tên actual_output_display → actual_output cho frontend
        const detailsClean = details.map(d => ({
            ...d,
            actual_output: d.actual_output_display,
            actual_output_display: undefined,
        }));

        // Tính thống kê test case
        const totalTests  = details.length;
        const passedTests = details.filter(d => d.status === 'passed').length;

        res.json({
            success: true,
            data: {
                submission:    { ...sub, subtask_scores: subtaskScores },
                details:       detailsClean,
                is_ended:      isEnded,
                revealed:      shouldReveal,
                // BUG FIX (1): trả thêm test stats để frontend tính điểm đúng
                test_stats: {
                    total:  totalTests,
                    passed: passedTests,
                    score_per_test: sub.score_per_test,
                    // Tổng điểm = số test AC × điểm mỗi test
                    computed_score: passedTests * (sub.score_per_test || 0),
                },
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;