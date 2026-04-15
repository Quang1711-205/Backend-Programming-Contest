const jwt = require('jsonwebtoken');
const { learnCodePool } = require('../config/db');

// Dùng đúng JWT_SECRET của NestJS — chỉ cần khớp là verify được
const JWT_SECRET = process.env.JWT_SECRET  || 'your-super-secret-jwt-key-change-this-in-production';

if (!JWT_SECRET) {
    console.error('❌ JWT_SECRET is not set in .env');
    process.exit(1);
}

// Verify JWT từ NestJS, lấy user từ learn_code.users
async function authenticate(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'Missing token' });
    }

    const token = authHeader.substring(7);
    try {
        const decoded = jwt.verify(token, JWT_SECRET);

        // decoded từ NestJS thường có dạng: { sub: user_id, username, role, iat, exp }
        // Normalize về user_id để dùng thống nhất trong toàn service
        const userId = decoded.sub || decoded.user_id || decoded.userId;

        if (!userId) {
            return res.status(401).json({ success: false, error: 'Invalid token payload' });
        }

        // Lấy role mới nhất từ DB (tránh role cũ trong token đã bị đổi)
        const [[user]] = await learnCodePool.query(
            'SELECT user_id, username, full_name, role, is_active FROM users WHERE user_id = ?',
            [userId]
        );

        if (!user) {
            return res.status(401).json({ success: false, error: 'User not found' });
        }
        if (!user.is_active) {
            return res.status(403).json({ success: false, error: 'Account is disabled' });
        }

        req.user = user; // { user_id, username, full_name, role, is_active }
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, error: 'Token expired' });
        }
        return res.status(401).json({ success: false, error: 'Invalid token' });
    }
}

// Chỉ cho admin
function requireAdmin(req, res, next) {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ success: false, error: 'Admin only' });
    }
    next();
}

module.exports = { authenticate, requireAdmin };