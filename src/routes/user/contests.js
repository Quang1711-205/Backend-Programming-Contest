const express = require('express');
const router  = express.Router();
const { contestPool } = require('../../config/db');
const { authenticate } = require('../../middleware/auth');

router.use(authenticate);

// ── Helper: check access grant ────────────────────────────────────────────────
async function checkAccessGrant(contest, user_id, res) {
    if (!contest.access_code_required) return true; // public contest

    const [[grant]] = await contestPool.query(
        `SELECT 1 FROM contest_access_grants
         WHERE user_id = ? AND contest_id = ? LIMIT 1`,
        [user_id, contest.contest_id]
    );

    if (!grant) {
        res.status(403).json({
            success:          false,
            need_access_code: true,
            error:            'Bạn cần nhập mã truy cập để vào bài thi này',
        });
        return false;
    }
    return true;
}

// ─── GET /contests ────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
    try {
        const [rows] = await contestPool.query(`
            SELECT 
                c.contest_id, c.title, c.description,
                c.start_time, c.end_time, c.freeze_time,
                c.status, c.reveal_after_end,
                COUNT(DISTINCT cp.problem_id) AS problem_count,
                cr.joined_at
            FROM contests c
            LEFT JOIN contest_problems cp      ON cp.contest_id = c.contest_id
            LEFT JOIN contest_registrations cr
                ON cr.contest_id = c.contest_id AND cr.user_id = ?
            GROUP BY c.contest_id
            ORDER BY c.start_time DESC
        `, [req.user.user_id]);

        res.json({ success: true, data: rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /contests/:id/register ─────────────────────────────────────────────
router.post('/:id/register', async (req, res) => {
    try {
        const [[contest]] = await contestPool.query(
            'SELECT * FROM contests WHERE contest_id = ?', [req.params.id]
        );
        if (!contest) return res.status(404).json({ success: false, error: 'Not found' });
        if (contest.status === 'ended') {
            return res.status(400).json({ success: false, error: 'Contest đã kết thúc' });
        }

        await contestPool.query(
            `INSERT IGNORE INTO contest_registrations (user_id, contest_id) VALUES (?, ?)`,
            [req.user.user_id, req.params.id]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /contests/:id ────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
    try {
        const [[contest]] = await contestPool.query(
            'SELECT * FROM contests WHERE contest_id = ?', [req.params.id]
        );
        if (!contest) return res.status(404).json({ success: false, error: 'Not found' });

        const allowed = await checkAccessGrant(contest, req.user.user_id, res);
        if (!allowed) return;

        const now = new Date();

        if (new Date(contest.start_time) > now) {
            return res.json({
                success: true,
                data: { contest, status: 'not_started', problems: [] }
            });
        }

        const [problems] = await contestPool.query(
            `SELECT problem_id, title, display_order, full_score,
                    score_per_test, time_limit_s, memory_limit_mb,
                    description, input_format, output_format, constraints
             FROM contest_problems
             WHERE contest_id = ? ORDER BY display_order`,
            [req.params.id]
        );

        // Lấy subtasks cho từng bài (để UI hiển thị cấu trúc điểm)
        const [allSubtasks] = await contestPool.query(
            `SELECT * FROM contest_subtasks
             WHERE problem_id IN (${problems.map(() => '?').join(',') || 'NULL'})
             ORDER BY problem_id, subtask_order`,
            problems.map(p => p.problem_id)
        );

        // Gắn best score + subtask info vào từng bài
        const [userScores] = await contestPool.query(
            `SELECT problem_id, best_score, best_submission_id
             FROM contest_user_problem_score
             WHERE contest_id = ? AND user_id = ?`,
            [req.params.id, req.user.user_id]
        );
        const scoreMap    = Object.fromEntries(userScores.map(s => [s.problem_id, s]));
        const subtaskMap  = allSubtasks.reduce((acc, st) => {
            if (!acc[st.problem_id]) acc[st.problem_id] = [];
            acc[st.problem_id].push(st);
            return acc;
        }, {});

        const problemsWithScore = problems.map(p => ({
            ...p,
            subtasks:           subtaskMap[p.problem_id] || [],
            best_score:         scoreMap[p.problem_id]?.best_score         || 0,
            best_submission_id: scoreMap[p.problem_id]?.best_submission_id || null,
        }));

        const isEnded = new Date(contest.end_time) < now;

        res.json({
            success: true,
            data: {
                contest,
                status:   isEnded ? 'ended' : 'ongoing',
                problems: problemsWithScore,
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /contests/:id/problems/:probId ──────────────────────────────────────
router.get('/:id/problems/:probId', async (req, res) => {
    try {
        const [[contest]] = await contestPool.query(
            'SELECT * FROM contests WHERE contest_id = ?', [req.params.id]
        );
        if (!contest || new Date(contest.start_time) > new Date()) {
            return res.status(403).json({ success: false, error: 'Contest chưa bắt đầu' });
        }

        const allowed = await checkAccessGrant(contest, req.user.user_id, res);
        if (!allowed) return;

        const [[problem]] = await contestPool.query(
            `SELECT * FROM contest_problems WHERE problem_id = ? AND contest_id = ?`,
            [req.params.probId, req.params.id]
        );
        if (!problem) return res.status(404).json({ success: false, error: 'Not found' });

        const isEnded         = new Date(contest.end_time) < new Date();
        const shouldReveal    = isEnded && contest.reveal_after_end === 1;

        // Sample test case: luôn hiện
        // Hidden test case: chỉ hiện sau khi ended VÀ reveal_after_end=1
        const [testCases] = await contestPool.query(
            `SELECT test_case_id, input_data, expected_output, display_order, is_sample
             FROM contest_test_cases
             WHERE problem_id = ? AND (is_sample = 1 OR ? = 1)
             ORDER BY display_order`,
            [req.params.probId, shouldReveal ? 1 : 0]
        );

        const [subtasks] = await contestPool.query(
            'SELECT * FROM contest_subtasks WHERE problem_id = ? ORDER BY subtask_order',
            [req.params.probId]
        );

        const [[userScore]] = await contestPool.query(
            `SELECT best_score, best_submission_id
             FROM contest_user_problem_score
             WHERE contest_id = ? AND problem_id = ? AND user_id = ?`,
            [req.params.id, req.params.probId, req.user.user_id]
        );

        res.json({
            success: true,
            data: {
                problem,
                subtasks,
                testCases,
                userScore:    userScore || null,
                isEnded,
                revealed:     shouldReveal,
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GET /contests/:id/scoreboard ─────────────────────────────────────────────
// Freeze logic:
//   - Nếu contest đang ongoing VÀ có freeze_time VÀ now >= freeze_time
//     → chỉ hiển thị submissions TRƯỚC freeze_time
//   - Nếu contest ended → hiển thị full (unfreeze)
router.get('/:id/scoreboard', async (req, res) => {
    try {
        const [[contest]] = await contestPool.query(
            'SELECT * FROM contests WHERE contest_id = ?', [req.params.id]
        );
        if (!contest) return res.status(404).json({ success: false, error: 'Not found' });

        const now      = new Date();
        const isEnded  = new Date(contest.end_time) < now;
        const isFrozen = !isEnded
            && contest.freeze_time
            && now >= new Date(contest.freeze_time);

        const [problems] = await contestPool.query(
            `SELECT problem_id, title, display_order, full_score
             FROM contest_problems WHERE contest_id = ? ORDER BY display_order`,
            [req.params.id]
        );

        let scores;

        if (isFrozen) {
            // ── Frozen: tính lại best score CHỈ từ submissions trước freeze_time ──
            // Không dùng contest_user_problem_score (đã có submission sau freeze)
            const [frozenScores] = await contestPool.query(`
                SELECT
                    cs.user_id,
                    u.username,
                    u.full_name,
                    cs.problem_id,
                    MAX(cs.score)         AS best_score,
                    MAX(cs.created_at)    AS last_submit_time
                FROM contest_submissions cs
                JOIN learn_code.users u ON u.user_id = cs.user_id
                WHERE cs.contest_id = ?
                  AND cs.status     = 'done'
                  AND cs.created_at < ?
                GROUP BY cs.user_id, cs.problem_id
            `, [req.params.id, contest.freeze_time]);

            scores = frozenScores;
        } else {
            // ── Normal / Unfreeze: lấy từ contest_user_problem_score (đã tính sẵn) ──
            const [normalScores] = await contestPool.query(`
                SELECT
                    cups.user_id,
                    u.username,
                    u.full_name,
                    cups.problem_id,
                    cups.best_score,
                    cups.updated_at AS last_submit_time
                FROM contest_user_problem_score cups
                JOIN learn_code.users u ON u.user_id = cups.user_id
                WHERE cups.contest_id = ?
            `, [req.params.id]);

            scores = normalScores;
        }

        // Group by user
        const userMap = {};
        for (const row of scores) {
            if (!userMap[row.user_id]) {
                userMap[row.user_id] = {
                    user_id:         row.user_id,
                    username:        row.username,
                    full_name:       row.full_name,
                    problems:        {},
                    total:           0,
                    last_best_time:  null,
                };
            }
            userMap[row.user_id].problems[row.problem_id] = row.best_score;
            userMap[row.user_id].total += Number(row.best_score);

            // Tie-break: ai đạt tổng điểm đó SỚM hơn thì xếp trên
            const t = new Date(row.last_submit_time);
            if (!userMap[row.user_id].last_best_time || t > userMap[row.user_id].last_best_time) {
                userMap[row.user_id].last_best_time = t;
            }
        }

        const scoreboard = Object.values(userMap)
            .sort((a, b) => {
                if (b.total !== a.total) return b.total - a.total;
                return new Date(a.last_best_time) - new Date(b.last_best_time);
            })
            .map((u, idx) => ({ rank: idx + 1, ...u }));

        res.json({
            success: true,
            is_frozen:  isFrozen,
            is_ended:   isEnded,
            freeze_time: contest.freeze_time,
            problems,
            scoreboard,
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── POST /contests/:id/verify-code ──────────────────────────────────────────
router.post('/:id/verify-code', async (req, res) => {
    const { code } = req.body;

    if (!code?.trim()) {
        return res.status(400).json({ success: false, error: 'Vui lòng nhập mã' });
    }

    try {
        const [[contest]] = await contestPool.query(
            'SELECT * FROM contests WHERE contest_id = ?', [req.params.id]
        );
        if (!contest) return res.status(404).json({ success: false, error: 'Not found' });

        // Contest phải đang ongoing mới cho nhập mã
        const now = new Date();
        if (now < new Date(contest.start_time)) {
            return res.status(403).json({ success: false, error: 'Contest chưa bắt đầu' });
        }
        if (now > new Date(contest.end_time)) {
            return res.status(403).json({ success: false, error: 'Contest đã kết thúc, không thể nhập mã' });
        }

        // So sánh mã (case-insensitive để tránh nhầm chữ hoa/thường)
        if (code.trim().toLowerCase() !== contest.access_code?.toLowerCase()) {
            return res.status(403).json({ success: false, error: 'Mã không đúng, vui lòng kiểm tra lại' });
        }

        // Mã đúng → grant access + tự động register
        await contestPool.query(
            `INSERT IGNORE INTO contest_access_grants (user_id, contest_id) VALUES (?, ?)`,
            [req.user.user_id, req.params.id]
        );
        await contestPool.query(
            `INSERT IGNORE INTO contest_registrations (user_id, contest_id) VALUES (?, ?)`,
            [req.user.user_id, req.params.id]
        );

        res.json({ success: true, message: 'Xác thực thành công, chúc bạn thi tốt!' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;