const router = require('express').Router();
const { pool } = require('../db');
const { authMiddleware, superOnly } = require('../middleware/auth');
const { getSettings, calcRequiredMinutes } = require('../lib/settings');

// 마감일 = 다음 수업 전날. 그날이 휴무일이면 휴무일이 아닌 날까지 앞당김
function calcDeadline(dayOfWeek, scheduledDate, closedDays = []) {
  const base = new Date(scheduledDate + 'T00:00:00+09:00');
  let daysUntilNext = (dayOfWeek - base.getDay() + 7) % 7;
  if (daysUntilNext === 0) daysUntilNext = 7;
  const nextClassDate = new Date(base);
  nextClassDate.setDate(base.getDate() + daysUntilNext);
  const deadline = new Date(nextClassDate);
  deadline.setDate(nextClassDate.getDate() - 1);
  for (let i = 0; i < 6 && closedDays.includes(deadline.getDay()); i++) {
    deadline.setDate(deadline.getDate() - 1);
  }
  return deadline.toISOString().slice(0, 10);
}

// GET /api/schedules
router.get('/', authMiddleware, async (req, res) => {
  const { type, season_id } = req.query;
  
  let seasonFilter = ''
  const params = []
  
  if (season_id) {
    const [seasons] = await pool.query('SELECT start_date, end_date FROM seasons WHERE id = ?', [season_id])
    if (seasons.length) {
      const { start_date, end_date } = seasons[0]
      seasonFilter = ' AND DATE(sch.created_at) BETWEEN ? AND ?'
      params.push(start_date, end_date)
    }
  }
  
  const sql = `
  SELECT sch.*,
         s.name  AS student_name,
         s.grade AS grade,
         s.school AS student_school,
         GROUP_CONCAT(DISTINCT c.name SEPARATOR ', ') AS class_names,
         COALESCE((
           SELECT SUM(sl.actual_minutes)
           FROM study_logs sl
           WHERE sl.schedule_id = sch.id
             AND sl.end_time IS NOT NULL
         ), 0) AS done_minutes
  FROM schedules sch
  JOIN students s ON sch.student_id = s.id
  LEFT JOIN student_classes sc ON s.id = sc.student_id ${season_id ? 'AND sc.season_id = ?' : ''}
  LEFT JOIN classes c ON sc.class_id = c.id
  WHERE 1=1
  ${type ? ' AND sch.type = ?' : ''}
  ${seasonFilter}
  GROUP BY sch.id
  ORDER BY sch.created_at DESC
`
  
  if (type) params.unshift(type)  // type이 있으면 앞에 삽입
  // 반 이름은 선택한 시즌의 반만 (학생 목록 /api/students 와 같은 방식)
  if (season_id) params.unshift(season_id)
  
  const [rows] = await pool.query(sql, params)
  res.json(rows)
})

// GET /api/schedules/week
router.get('/week', authMiddleware, async (req, res) => {
  const { start } = req.query;
  if (!start) return res.status(400).json({ error: 'start 날짜가 필요합니다.' });
  const [rows] = await pool.query(
      `SELECT sc.*, s.name AS student_name, s.school, s.grade,
            GROUP_CONCAT(DISTINCT c.name SEPARATOR ', ') AS class_names
     FROM schedules sc
     JOIN students s ON sc.student_id = s.id
     LEFT JOIN student_classes stc ON s.id = stc.student_id
     LEFT JOIN classes c ON stc.class_id = c.id
     WHERE sc.scheduled_date BETWEEN ? AND DATE_ADD(?, INTERVAL 6 DAY)
     GROUP BY sc.id
     ORDER BY sc.scheduled_date, sc.scheduled_time, sc.type, s.name`,
      [start, start]
  );
  res.json(rows);
});

// POST /api/schedules
router.post('/', authMiddleware, async (req, res) => {
  // ← scheduled_time 추가
  const { student_id, type, scheduled_date, scheduled_time, f_homework, f_retest, is_late, deadline_date, note } = req.body;
  if (!student_id || !type || !scheduled_date)
    return res.status(400).json({ error: '필수 항목 누락' });
  
  const settings = await getSettings();
  const scheduledDow = new Date(scheduled_date + 'T00:00:00Z').getUTCDay();
  if (settings.closed_days.includes(scheduledDow))
    return res.status(400).json({ error: '휴무일에는 일정을 등록할 수 없습니다.' });
  
  const isStudy = type === 'study';
  const required_minutes = isStudy ? calcRequiredMinutes({ f_homework, f_retest, is_late }, settings) : null;
  if (isStudy && !required_minutes)
    return res.status(400).json({ error: '자습 사유(숙제X·시험X·지각)를 하나 이상 선택해주세요.' });
  
  //TODO - FIX
  let finalDeadline = deadline_date || null;
  if (!finalDeadline) {
    const [classRows] = await pool.query(
        `SELECT c.day_of_week FROM classes c
       JOIN student_classes sc ON sc.class_id = c.id
       WHERE sc.student_id = ? LIMIT 1`,
        [student_id]
    );
    if (classRows.length) {
      finalDeadline = calcDeadline(classRows[0].day_of_week, scheduled_date, settings.closed_days);
    }
  }
  
  const [result] = await pool.query(
      `INSERT INTO schedules
       (student_id, type, scheduled_date, scheduled_time, f_homework, f_retest, is_late,
        required_minutes, done_minutes, deadline_date, status, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?)`,
      [student_id, type, scheduled_date, scheduled_time || null,
        isStudy && f_homework ? 1 : 0, isStudy && f_retest ? 1 : 0, isStudy && is_late ? 1 : 0,
        required_minutes, finalDeadline, note || null]
  );
  res.status(201).json({ id: result.insertId, message: '일정 등록 완료', required_minutes, deadline_date: finalDeadline });
});

// PATCH /api/schedules/:id
router.patch('/:id', authMiddleware, async (req, res) => {
  const { scheduled_date, scheduled_time, f_homework, f_retest, is_late, deadline_date, status, note } = req.body;
  const fields = [];
  const params = [];
  
  if (scheduled_date !== undefined) { fields.push('scheduled_date = ?'); params.push(scheduled_date); }
  if (scheduled_time !== undefined) { fields.push('scheduled_time = ?'); params.push(scheduled_time || null); }
  if (deadline_date  !== undefined) { fields.push('deadline_date = ?');  params.push(deadline_date); }
  if (note           !== undefined) { fields.push('note = ?');           params.push(note); }
  
  // 자습 사유가 실제로 바뀐 경우에만 필요 시간을 현재 설정으로 다시 계산
  // (설정을 바꿔도 이미 등록된 일정의 시간은 그대로 유지)
  if (f_homework !== undefined || f_retest !== undefined || is_late !== undefined) {
    const [cur] = await pool.query(
        'SELECT type, f_homework, f_retest, is_late FROM schedules WHERE id = ?', [req.params.id]
    );
    if (cur.length && cur[0].type === 'study') {
      const next = {
        f_homework: f_homework !== undefined ? !!f_homework : !!cur[0].f_homework,
        f_retest:   f_retest   !== undefined ? !!f_retest   : !!cur[0].f_retest,
        is_late:    is_late    !== undefined ? !!is_late    : !!cur[0].is_late,
      };
      const changed = next.f_homework !== !!cur[0].f_homework
          || next.f_retest !== !!cur[0].f_retest
          || next.is_late  !== !!cur[0].is_late;
      if (changed) {
        const required = calcRequiredMinutes(next, await getSettings());
        if (!required)
          return res.status(400).json({ error: '자습 사유(숙제X·시험X·지각)를 하나 이상 선택해주세요.' });
        fields.push('f_homework = ?');       params.push(next.f_homework ? 1 : 0);
        fields.push('f_retest = ?');         params.push(next.f_retest ? 1 : 0);
        fields.push('is_late = ?');          params.push(next.is_late ? 1 : 0);
        fields.push('required_minutes = ?'); params.push(required);
      }
    }
  }
  
  if (status !== undefined) {
    fields.push('status = ?'); params.push(status);
    if (status === 'completed') {
      fields.push('completed_at = NOW()');
    } else {
      fields.push('completed_at = NULL');
    }
  }
  
  if (!fields.length) return res.status(400).json({ error: '수정할 항목 없음' });
  params.push(req.params.id);
  await pool.query(`UPDATE schedules SET ${fields.join(', ')} WHERE id = ?`, params);
  res.json({ message: '수정 완료' });
});

// DELETE /api/schedules/:id
router.delete('/:id', authMiddleware, superOnly, async (req, res) => {
  await pool.query('DELETE FROM schedules WHERE id = ?', [req.params.id]);
  res.json({ message: '일정 삭제 완료' });
});

// GET /api/schedules/weekly?class_id=1&week_offset=0
// week_offset: 0=이번주, -1=지난주, 1=다음주
router.get('/weekly', authMiddleware, async (req, res) => {
  const { class_id, week_offset = 0 } = req.query;
  if (!class_id) return res.status(400).json({ error: 'class_id 필요' });
  
  // 반 정보 조회
  const [classRows] = await pool.query(
      'SELECT * FROM classes WHERE id = ?', [class_id]
  );
  if (!classRows.length) return res.status(404).json({ error: '반 없음' });
  const cls = classRows[0];
  const dow = cls.day_of_week; // 수업 요일 (0=일~6=토)
  
  // 오늘 기준으로 이번 주차 시작일 계산
  // 주차 시작 = 지난 수업일 다음날
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  
  let daysSinceLast = (today.getDay() - dow + 7) % 7;
  if (daysSinceLast === 0) daysSinceLast = 7;
  const lastClass = new Date(today);
  lastClass.setDate(today.getDate() - daysSinceLast);
  
  // week_offset 적용
  const offset = parseInt(week_offset);
  const weekStart = new Date(lastClass);
  weekStart.setDate(lastClass.getDate() + (offset * 7) + 1); // 지난 수업 다음날
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6); // 6일 후 (다음 수업 전날)
  
  const weekStartStr = weekStart.toISOString().slice(0, 10);
  const weekEndStr   = weekEnd.toISOString().slice(0, 10);
  
  // 해당 반 학생들의 스케줄 조회
  const [rows] = await pool.query(
      `SELECT sc.*,
            s.name AS student_name, s.school, s.grade,
            GROUP_CONCAT(DISTINCT c.name SEPARATOR ', ') AS class_names
     FROM schedules sc
     JOIN students s ON sc.student_id = s.id
     JOIN student_classes stc ON s.id = stc.student_id AND stc.class_id = ?
     LEFT JOIN student_classes stc2 ON s.id = stc2.student_id
     LEFT JOIN classes c ON stc2.class_id = c.id
     WHERE sc.deadline_date BETWEEN ? AND ?
     GROUP BY sc.id
     ORDER BY sc.type, s.name`,
      [class_id, weekStartStr, weekEndStr]
  );
  
  res.json({
    class: cls,
    week_start: weekStartStr,
    week_end:   weekEndStr,
    week_offset: offset,
    schedules: rows,
  });
});

module.exports = router;
