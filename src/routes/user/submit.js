const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate } = require('../../middleware/auth');
const { judgeSubmission } = require('../../services/judge');

router.use(authenticate);

const ALLOWED_LANGS   = ['python', 'cpp', 'java'];
const MAX_CODE_BYTES  = 500 * 1024;
const GRACE_PERIOD_MS = 30 * 1000;

router.post('/', async (req, res) => {
    const { contest_id, problem_id, code, language } = req.body;
    const user_id = req.user.user_id;

    if (!contest_id || !problem_id || !code || !language)
        return res.status(400).json({ success: false, error: 'Missing fields' });

    if (!ALLOWED_LANGS.includes(language.toLowerCase()))
        return res.status(400).json({ success: false, error: 'Ngôn ngữ không hỗ trợ' });

    if (code.trim().length === 0)
        return res.status(400).json({ success: false, error: 'Code không được rỗng' });

    if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES)
        return res.status(400).json({ success: false, error: 'Code quá lớn (tối đa 500KB)' });

    const [[contest]] = await contestPool.query(
        'SELECT * FROM contests WHERE contest_id = ?', [contest_id]
    );
    if (!contest) return res.status(404).json({ success: false, error: 'Contest not found' });

    const now = new Date();
    if (now < new Date(contest.start_time))
        return res.status(403).json({ success: false, error: 'Contest chưa bắt đầu' });
    if (now.getTime() > new Date(contest.end_time).getTime() + GRACE_PERIOD_MS)
        return res.status(403).json({ success: false, error: 'Contest đã kết thúc' });

    if (contest.access_code_required) {
        const [[grant]] = await contestPool.query(
            `SELECT 1 FROM contest_access_grants WHERE user_id = ? AND contest_id = ? LIMIT 1`,
            [user_id, contest_id]
        );
        if (!grant) return res.status(403).json({ success: false, need_access_code: true, error: 'Bạn chưa xác thực mã truy cập' });
    }

    const [[reg]] = await contestPool.query(
        `SELECT 1 FROM contest_registrations WHERE user_id = ? AND contest_id = ? LIMIT 1`,
        [user_id, contest_id]
    );
    if (!reg) return res.status(403).json({ success: false, error: 'Bạn chưa đăng ký contest này' });

    const [[problem]] = await contestPool.query(
        'SELECT * FROM contest_problems WHERE problem_id = ? AND contest_id = ?',
        [problem_id, contest_id]
    );
    if (!problem) return res.status(404).json({ success: false, error: 'Problem not found' });

    const [[pending]] = await contestPool.query(
        `SELECT submission_id FROM contest_submissions
         WHERE user_id = ? AND problem_id = ? AND status IN ('pending', 'judging') LIMIT 1`,
        [user_id, problem_id]
    );
    if (pending) return res.status(429).json({ success: false, error: 'Bài trước đang được chấm, vui lòng chờ' });

    const [subResult] = await contestPool.query(
        `INSERT INTO contest_submissions (contest_id, problem_id, user_id, code, language, status) VALUES (?, ?, ?, ?, ?, 'pending')`,
        [contest_id, problem_id, user_id, code, language]
    );
    const submission_id = subResult.insertId;

    res.json({ success: true, submission_id, status: 'pending' });

    _judgeInBackground({ submission_id, contest_id, problem_id, user_id, code, language, problem });
});

// ── Judge nền ─────────────────────────────────────────────────────────────────
async function _judgeInBackground({ submission_id, contest_id, problem_id, user_id, code, language, problem }) {
    try {
        await contestPool.query(
            `UPDATE contest_submissions SET status = 'judging' WHERE submission_id = ?`,
            [submission_id]
        );

        const [subtasks]  = await contestPool.query(
            'SELECT * FROM contest_subtasks WHERE problem_id = ? ORDER BY subtask_order', [problem_id]
        );
        const [testCases] = await contestPool.query(
            'SELECT * FROM contest_test_cases WHERE problem_id = ? ORDER BY display_order', [problem_id]
        );

        const result = await judgeSubmission({
            code, language, testCases, subtasks,
            timeLimitS:    problem.time_limit_s,
            memoryLimitMb: problem.memory_limit_mb,
            scorePerTest:  problem.score_per_test,
        });

        const conn = await contestPool.getConnection();
        try {
            await conn.beginTransaction();

            await conn.query(
                `UPDATE contest_submissions
                 SET status = 'done', score = ?, subtask_scores = ?,
                     verdict = ?, execution_time_ms = ?, judged_at = NOW()
                 WHERE submission_id = ?`,
                [result.score, JSON.stringify(result.subtaskScores),
                 result.verdict, result.executionTimeMs, submission_id]
            );

            for (const tr of result.testResults) {
                await conn.query(
                    `INSERT INTO contest_submission_details
                     (submission_id, test_case_id, subtask_id, status, actual_output, execution_time_ms, memory_used_mb)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    // FIX: lưu actual_output thật (judge.js đã trả về giá trị thật)
                    [submission_id, tr.test_case_id, tr.subtask_id,
                     tr.status, tr.actual_output, tr.execution_time_ms, tr.memory_used_mb]
                );
            }

            // Cập nhật best score
            await conn.query(
                `INSERT INTO contest_user_problem_score
                 (contest_id, problem_id, user_id, best_score, best_submission_id)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   best_score         = GREATEST(best_score, VALUES(best_score)),
                   best_submission_id = IF(
                       VALUES(best_score) >= best_score,
                       VALUES(best_submission_id),
                       best_submission_id
                   )`,
                [contest_id, problem_id, user_id, result.score, submission_id]
            );

            await conn.commit();
            console.log(`✅ Submission #${submission_id} done: verdict=${result.verdict} score=${result.score}`);
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error('Judge error:', err);
        await contestPool.query(
            `UPDATE contest_submissions SET status = 'error' WHERE submission_id = ?`,
            [submission_id]
        );
    }
}

// ── Poll kết quả ──────────────────────────────────────────────────────────────
router.get('/:submissionId', async (req, res) => {
    try {
        const [[sub]] = await contestPool.query(
            `SELECT submission_id, status, score, subtask_scores,
                    verdict, execution_time_ms, judged_at, created_at
             FROM contest_submissions
             WHERE submission_id = ? AND user_id = ?`,
            [req.params.submissionId, req.user.user_id]
        );
        if (!sub) return res.status(404).json({ success: false, error: 'Not found' });

        let details = [];
        if (sub.status === 'done') {
            const [rows] = await contestPool.query(
                `SELECT csd.status, csd.execution_time_ms,
                        ctc.display_order, ctc.is_sample,
                        -- Poll: chỉ hiện sample test, ẩn hidden (reveal sau thi)
                        CASE WHEN ctc.is_sample = 1 THEN csd.actual_output   ELSE NULL END AS actual_output,
                        CASE WHEN ctc.is_sample = 1 THEN ctc.expected_output ELSE NULL END AS expected_output,
                        CASE WHEN ctc.is_sample = 1 THEN ctc.input_data      ELSE NULL END AS input_data
                 FROM contest_submission_details csd
                 JOIN contest_test_cases ctc ON ctc.test_case_id = csd.test_case_id
                 WHERE csd.submission_id = ?
                 ORDER BY ctc.display_order`,
                [req.params.submissionId]
            );
            details = rows;
        }

        // Parse subtask_scores
        let subtaskScores = null;
        try { subtaskScores = sub.subtask_scores ? JSON.parse(sub.subtask_scores) : null; } catch {}

        res.json({ success: true, data: { ...sub, subtask_scores: subtaskScores, details } });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
module.exports._judgeInBackground = _judgeInBackground;