require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { contestPool } = require('./config/db');

const app  = express();
const PORT = process.env.CONTEST_PORT || 3005;

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ─── Routes ──────────────────────────────────────────────────────────────────

// Admin
app.use('/api/admin/contests',  require('./routes/admin/contests'));
app.use('/api/admin/problems',  require('./routes/admin/problems'));
app.use('/api/admin/rejudge',   require('./routes/admin/rejudge'));
app.use('/api/admin/disputes',  require('./routes/admin/disputes'));

// User
app.use('/api/contests',    require('./routes/user/contests'));
app.use('/api/submit',      require('./routes/user/submit'));
app.use('/api/submissions', require('./routes/user/submissions'));
app.use('/api/disputes',        require('./routes/user/disputes'));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
    try {
        await contestPool.query('SELECT 1');
        res.json({ success: true, service: 'contest-service', status: 'OK' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── Auto-sync contest status mỗi phút ───────────────────────────────────────
setInterval(async () => {
    try {
        await contestPool.query(
            `UPDATE contests SET status = 'ongoing'
             WHERE status = 'upcoming' AND start_time <= NOW()`
        );
        await contestPool.query(
            `UPDATE contests SET status = 'ended'
             WHERE status = 'ongoing' AND end_time <= NOW()`
        );
    } catch (err) {
        console.error('Status sync error:', err.message);
    }
}, 30 * 1000);

setInterval(async () => {
    try {
        const [result] = await contestPool.query(`
            UPDATE contest_submissions
            SET status  = 'error',
                verdict = 'judge_error'
            WHERE status     = 'judging'
            AND created_at < DATE_SUB(NOW(), INTERVAL 5 MINUTE)
        `);
        if (result.affectedRows > 0) {
            console.warn(`⚠️  Reset ${result.affectedRows} stuck submissions`);
        }
    } catch (err) {
        console.error('Stuck judge cleanup error:', err.message);
    }
}, 2 * 60 * 1000);

app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════╗
║   🏆 CONTEST SERVICE - ExpressJS                 ║
╠══════════════════════════════════════════════════╣
║   Port:    ${PORT}                                   ║
║   DB:      programming_contest (MySQL)           ║
║   Status:  ✅ Running                             ║
╠══════════════════════════════════════════════════╣
║   Admin API:                                     ║
║   POST /api/admin/contests      Tạo contest      ║
║   PUT  /api/admin/contests/:id  Sửa/gia hạn      ║
║   POST /api/admin/problems      Tạo bài          ║
║   PUT  /api/admin/problems/:id  Sửa bài/điểm     ║
║   POST /api/admin/rejudge/...   Chấm lại         ║
║                                                  ║
║   User API:                                      ║
║   GET  /api/contests            Danh sách        ║
║   GET  /api/contests/:id        Chi tiết+điểm    ║
║   POST /api/submit              Nộp bài          ║
║   GET  /api/submit/:id          Poll kết quả     ║
║   GET  /api/submissions         Lịch sử          ║
╚══════════════════════════════════════════════════╝
    `);
});