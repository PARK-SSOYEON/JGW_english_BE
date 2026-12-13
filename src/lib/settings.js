const { pool } = require('../db');

// 분 단위. closed_days: 0=일 ~ 6=토 (빈 배열 = 휴무일 없음)
const DEFAULTS = {
    closed_days: [5],
    study_minutes_f1: 180,
    study_minutes_f2: 420,
    study_minutes_late: 180,
};

const MINUTE_KEYS = ['study_minutes_f1', 'study_minutes_f2', 'study_minutes_late'];

// 서버 시작 시 한 번: 설정 테이블과 schedules.is_late 컬럼이 없으면 만듦
async function ensureSettingsSchema() {
    await pool.query(
        `CREATE TABLE IF NOT EXISTS app_settings (
       setting_key   VARCHAR(50)  NOT NULL PRIMARY KEY,
       setting_value VARCHAR(255) NOT NULL,
       updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
     )`
    );
    await pool.query(
        `INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ?`,
        [Object.entries(DEFAULTS).map(([k, v]) => [k, serialize(k, v)])]
    );
    const [cols] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schedules' AND COLUMN_NAME = 'is_late'`
    );
    if (!cols.length) {
        await pool.query(
            `ALTER TABLE schedules ADD COLUMN is_late TINYINT(1) NOT NULL DEFAULT 0 COMMENT '지각 자습' AFTER f_retest`
        );
        console.log('✅ schedules.is_late 컬럼 추가');
    }
}

function serialize(key, value) {
    if (key === 'closed_days') return value.join(',');
    return String(value);
}

function parse(key, raw) {
    if (key === 'closed_days') {
        return String(raw).split(',').map((v) => v.trim()).filter((v) => v !== '')
            .map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    }
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : DEFAULTS[key];
}

async function getSettings() {
    const settings = { ...DEFAULTS };
    const [rows] = await pool.query('SELECT setting_key, setting_value FROM app_settings');
    for (const r of rows) {
        if (r.setting_key in DEFAULTS) settings[r.setting_key] = parse(r.setting_key, r.setting_value);
    }
    return settings;
}

// 잘못된 값이면 오류 메시지를 던짐
function validate(input) {
    const out = {};
    if (input.closed_days !== undefined) {
        if (!Array.isArray(input.closed_days)) throw new Error('휴무일 형식이 올바르지 않습니다.');
        const days = [...new Set(input.closed_days.map(Number))];
        if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('휴무일 형식이 올바르지 않습니다.');
        if (days.length >= 7) throw new Error('모든 요일을 휴무일로 지정할 수는 없습니다.');
        out.closed_days = days.sort();
    }
    for (const key of MINUTE_KEYS) {
        if (input[key] === undefined) continue;
        const n = Number(input[key]);
        if (!Number.isFinite(n) || n <= 0 || n > 24 * 60) throw new Error('자습 시간은 0보다 크고 24시간 이하여야 합니다.');
        out[key] = Math.round(n);
    }
    return out;
}

async function saveSettings(input) {
    const values = validate(input);
    const entries = Object.entries(values);
    if (!entries.length) return getSettings();
    await pool.query(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ?
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [entries.map(([k, v]) => [k, serialize(k, v)])]
    );
    return getSettings();
}

// 자습 필요 시간(분). F(숙제·시험) 개수에 따른 시간 + 지각 시간(F와 별개로 더함)
function calcRequiredMinutes({ f_homework, f_retest, is_late }, settings) {
    const fCount = (f_homework ? 1 : 0) + (f_retest ? 1 : 0);
    let minutes = 0;
    if (fCount === 1) minutes += settings.study_minutes_f1;
    if (fCount >= 2)  minutes += settings.study_minutes_f2;
    if (is_late)      minutes += settings.study_minutes_late;
    return minutes || null;
}

module.exports = { DEFAULTS, ensureSettingsSchema, getSettings, saveSettings, calcRequiredMinutes };
