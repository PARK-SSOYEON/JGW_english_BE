const router = require('express').Router();
const { pool } = require('../db');
const { authMiddleware, superOnly } = require('../middleware/auth');

function kstNow() {
    return new Date(Date.now() + 9 * 60 * 60 * 1000);
}
function kstDateStr() {
    return kstNow().toISOString().slice(0, 10);
}
function kstDateTimeStr() {
    return kstNow().toISOString().slice(0, 19).replace('T', ' ');
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// 오늘 진행 중인 이벤트 (없으면 null)
async function activeEvent() {
    const today = kstDateStr();
    const [rows] = await pool.query(
        `SELECT * FROM study_events WHERE ? BETWEEN start_date AND end_date ORDER BY start_date LIMIT 1`,
        [today]
    );
    return rows[0] || null;
}

// 기간이 겹치는 다른 이벤트가 있는지
async function overlapping(start, end, exceptId) {
    const [rows] = await pool.query(
        `SELECT id, name FROM study_events
         WHERE start_date <= ? AND end_date >= ? AND id <> ?
         LIMIT 1`,
        [end, start, exceptId || 0]
    );
    return rows[0] || null;
}

function validate(body) {
    const { name, start_date, end_date } = body;
    if (!name || !String(name).trim()) return '이벤트 이름을 입력해주세요.';
    if (!DATE.test(start_date || '') || !DATE.test(end_date || '')) return '기간을 입력해주세요.';
    if (end_date < start_date) return '종료일은 시작일보다 같거나 늦어야 합니다.';
    return null;
}

// GET /api/study-events  전체 목록 (최근 순) + 참여 인원
router.get('/', authMiddleware, async (req, res) => {
    const [rows] = await pool.query(
        `SELECT e.*,
                (SELECT COUNT(DISTINCT sl.student_id) FROM study_logs sl WHERE sl.event_id = e.id) AS student_count
         FROM study_events e
         ORDER BY e.start_date DESC`
    );
    res.json(rows);
});

// GET /api/study-events/active  오늘 진행 중인 이벤트
router.get('/active', authMiddleware, async (req, res) => {
    res.json(await activeEvent());
});

// POST /api/study-events (슈퍼)
router.post('/', authMiddleware, superOnly, async (req, res) => {
    const err = validate(req.body);
    if (err) return res.status(400).json({ error: err });
    const { name, start_date, end_date, note } = req.body;
    const clash = await overlapping(start_date, end_date);
    if (clash) return res.status(409).json({ error: `"${clash.name}" 이벤트와 기간이 겹칩니다.` });
    const [result] = await pool.query(
        'INSERT INTO study_events (name, start_date, end_date, note) VALUES (?, ?, ?, ?)',
        [name.trim(), start_date, end_date, note?.trim() || null]
    );
    res.status(201).json({ id: result.insertId });
});

// PATCH /api/study-events/:id (슈퍼)
router.patch('/:id', authMiddleware, superOnly, async (req, res) => {
    const err = validate(req.body);
    if (err) return res.status(400).json({ error: err });
    const { name, start_date, end_date, note } = req.body;
    const clash = await overlapping(start_date, end_date, Number(req.params.id));
    if (clash) return res.status(409).json({ error: `"${clash.name}" 이벤트와 기간이 겹칩니다.` });
    await pool.query(
        'UPDATE study_events SET name = ?, start_date = ?, end_date = ?, note = ? WHERE id = ?',
        [name.trim(), start_date, end_date, note?.trim() || null, req.params.id]
    );
    res.json({ message: '수정 완료' });
});

// DELETE /api/study-events/:id (슈퍼) - 이벤트와 그 자습 기록 함께 삭제
router.delete('/:id', authMiddleware, superOnly, async (req, res) => {
    await pool.query('DELETE FROM study_events WHERE id = ?', [req.params.id]);
    res.json({ message: '삭제 완료' });
});

// GET /api/study-events/:id/ranking  학생별 누적 시간 (진행 중인 자습은 지금까지 시간 포함)
router.get('/:id/ranking', authMiddleware, async (req, res) => {
    const now = kstDateTimeStr();
    const today = kstDateStr();
    const [rows] = await pool.query(
        `SELECT s.id AS student_id, s.name AS student_name, s.school, s.school_type, s.grade,
                SUM(COALESCE(sl.actual_minutes, GREATEST(TIMESTAMPDIFF(MINUTE, sl.start_time, ?), 0))) AS total_minutes,
                SUM(CASE WHEN DATE(sl.start_time) = ?
                         THEN COALESCE(sl.actual_minutes, GREATEST(TIMESTAMPDIFF(MINUTE, sl.start_time, ?), 0))
                         ELSE 0 END) AS today_minutes,
                COUNT(DISTINCT DATE(sl.start_time)) AS days,
                MAX(sl.end_time IS NULL) AS is_live
         FROM study_logs sl
         JOIN students s ON s.id = sl.student_id
         WHERE sl.event_id = ?
         GROUP BY s.id
         ORDER BY total_minutes DESC, s.name`,
        [now, today, now, req.params.id]
    );
    res.json(rows.map((r) => ({
        ...r,
        total_minutes: Number(r.total_minutes) || 0,
        today_minutes: Number(r.today_minutes) || 0,
        days: Number(r.days) || 0,
        is_live: !!Number(r.is_live),
    })));
});

// GET /api/study-events/:id/students/:studentId/logs  한 학생의 이벤트 자습 기록
router.get('/:id/students/:studentId/logs', authMiddleware, async (req, res) => {
    const [rows] = await pool.query(
        `SELECT sl.*, s.name AS student_name, s.school AS student_school, s.grade AS student_grade
         FROM study_logs sl
         JOIN students s ON s.id = sl.student_id
         WHERE sl.event_id = ? AND sl.student_id = ?
         ORDER BY sl.start_time DESC`,
        [req.params.id, req.params.studentId]
    );
    res.json(rows);
});

router.activeEvent = activeEvent;
module.exports = router;
