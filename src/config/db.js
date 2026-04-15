const mysql = require('mysql2/promise');

// DB chính cho contest
const contestPool = mysql.createPool({
    host:               process.env.DB_HOST     || 'localhost',
    port:               parseInt(process.env.DB_PORT) || 3306,
    user:               process.env.DB_USER     || 'root',
    password:           process.env.DB_PASSWORD || '123456',
    database:           'programming_contest',
    waitForConnections: true,
    connectionLimit:    10,
    timezone:           '+07:00',
});

// DB learn_code - chỉ dùng để query users
const learnCodePool = mysql.createPool({
    host:               process.env.MYSQL_HOST     || 'localhost',
    port:               parseInt(process.env.MYSQL_PORT) || 3306,
    user:               process.env.MYSQL_USER     || 'root',
    password:           process.env.MYSQL_PASSWORD || '123456',
    database:           'learn_code',
    waitForConnections: true,
    connectionLimit:    5,
    timezone:           '+07:00',
});

// Test connection khi khởi động
async function testConnections() {
    try {
        await contestPool.query('SELECT 1');
        console.log('✅ Connected: programming_contest');
    } catch (err) {
        console.error('❌ Cannot connect to programming_contest:', err.message);
        process.exit(1);
    }
    try {
        await learnCodePool.query('SELECT 1');
        console.log('✅ Connected: learn_code');
    } catch (err) {
        console.error('❌ Cannot connect to learn_code:', err.message);
        process.exit(1);
    }
}

module.exports = { contestPool, learnCodePool, testConnections };