const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate, requireAdmin } = require('../../middleware/auth');
const { judgeSubmission } = require('../../services/judge');

router.use(authenticate, requireAdmin);

// ─── POST /admin/rejudge/submission/:subId ────────────────────────────────────
router.post('/submission/:subId', async (req, res) => {
    try {
        const [[sub]] = await contestPool.query(
            'SELECT * FROM contest_submissions WHERE submission_id = ?',
            [req.params.subId]
        );
        if (!sub) return res.status(404).json({ success: false, error: 'Submission not found' });

        // Rejudge chạy đồng bộ để trả về kết quả mới ngay
        await _rejudge(sub);

        // Trả về score mới sau khi rejudge xong
        const [[updated]] = await contestPool.query(
            'SELECT submission_id, verdict, score, status FROM contest_submissions WHERE submission_id = ?',
            [req.params.subId]
        );
        res.json({ success: true, message: 'Rejudge completed', result: updated });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /admin/rejudge/problem/:problemId ───────────────────────────────────
router.post('/problem/:problemId', async (req, res) => {
    try {
        const [submissions] = await contestPool.query(
            `SELECT * FROM contest_submissions
             WHERE problem_id = ? AND status IN ('done', 'error')
             ORDER BY created_at ASC`,
            [req.params.problemId]
        );

        if (submissions.length === 0)
            return res.json({ success: true, message: 'No submissions to rejudge' });

        await contestPool.query(
            `UPDATE contest_submissions SET status = 'pending' WHERE problem_id = ? AND status IN ('done', 'error')`,
            [req.params.problemId]
        );

        res.json({ success: true, message: `Rejudging ${submissions.length} submissions...` });

        // Chạy nền từng bài
        (async () => {
            for (const sub of submissions) {
                try { await _rejudge(sub); }
                catch (e) { console.error(`Rejudge error sub#${sub.submission_id}:`, e.message); }
            }

            // Sau khi rejudge xong tất cả → tính lại best_score từ kết quả MỚI
            // FIX: dùng REPLACE thay vì GREATEST để force update đúng giá trị
            const conn = await contestPool.getConnection();
            try {
                await conn.beginTransaction();

                const [bests] = await conn.query(
                    `SELECT contest_id, problem_id, user_id,
                            MAX(score) AS best_score,
                            SUBSTRING_INDEX(
                                GROUP_CONCAT(submission_id ORDER BY score DESC, created_at DESC),
                            ',', 1) AS best_submission_id
                     FROM contest_submissions
                     WHERE problem_id = ? AND status = 'done'
                     GROUP BY contest_id, problem_id, user_id`,
                    [req.params.problemId]
                );

                for (const b of bests) {
                    // FIX: dùng VALUES() thay vì GREATEST → force overwrite điểm mới
                    await conn.query(
                        `INSERT INTO contest_user_problem_score
                         (contest_id, problem_id, user_id, best_score, best_submission_id)
                         VALUES (?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                           best_score         = VALUES(best_score),
                           best_submission_id = VALUES(best_submission_id)`,
                        [b.contest_id, b.problem_id, b.user_id, b.best_score, b.best_submission_id]
                    );
                }

                await conn.commit();
                console.log(`✅ Rejudge problem ${req.params.problemId} done — ${bests.length} users updated`);
            } catch (e) {
                await conn.rollback();
                console.error('Score recalculation error:', e);
            } finally {
                conn.release();
            }
        })();

    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── Internal rejudge 1 submission ───────────────────────────────────────────
async function _rejudge(sub) {
    await contestPool.query(
        `UPDATE contest_submissions SET status = 'judging' WHERE submission_id = ?`,
        [sub.submission_id]
    );

    const [[problem]] = await contestPool.query(
        'SELECT * FROM contest_problems WHERE problem_id = ?', [sub.problem_id]
    );
    const [subtasks] = await contestPool.query(
        'SELECT * FROM contest_subtasks WHERE problem_id = ? ORDER BY subtask_order', [sub.problem_id]
    );
    const [testCases] = await contestPool.query(
        'SELECT * FROM contest_test_cases WHERE problem_id = ? ORDER BY display_order', [sub.problem_id]
    );

    const result = await judgeSubmission({
        code:          sub.code,
        language:      sub.language,
        testCases,
        subtasks,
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
             result.verdict, result.executionTimeMs, sub.submission_id]
        );

        // Xóa details cũ → insert mới với actual_output thật
        await conn.query(
            'DELETE FROM contest_submission_details WHERE submission_id = ?',
            [sub.submission_id]
        );
        for (const tr of result.testResults) {
            await conn.query(
                `INSERT INTO contest_submission_details
                 (submission_id, test_case_id, subtask_id, status, actual_output, execution_time_ms, memory_used_mb)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [sub.submission_id, tr.test_case_id, tr.subtask_id,
                 tr.status, tr.actual_output, tr.execution_time_ms, tr.memory_used_mb]
            );
        }

        // FIX: force update best_score (không dùng GREATEST vì test case có thể đổi)
        await conn.query(
            `INSERT INTO contest_user_problem_score
             (contest_id, problem_id, user_id, best_score, best_submission_id)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               best_score         = VALUES(best_score),
               best_submission_id = VALUES(best_submission_id)`,
            [sub.contest_id, sub.problem_id, sub.user_id, result.score, sub.submission_id]
        );

        await conn.commit();
        console.log(`✅ Rejudge #${sub.submission_id}: ${result.verdict} ${result.score}đ`);
    } catch (err) {
        await conn.rollback();
        await contestPool.query(
            `UPDATE contest_submissions SET status = 'error' WHERE submission_id = ?`,
            [sub.submission_id]
        );
        throw err;
    } finally {
        conn.release();
    }
}

module.exports = router;
module.exports._rejudge = _rejudge;