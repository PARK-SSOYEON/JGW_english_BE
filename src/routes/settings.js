const router = require('express').Router();
const { authMiddleware, superOnly } = require('../middleware/auth');
const { getSettings, saveSettings } = require('../lib/settings');

// GET /api/settings - 휴무일·자습시간 (일정 등록 화면에서도 씀)
router.get('/', authMiddleware, async (req, res) => {
    try {
        res.json(await getSettings());
    } catch (e) {
        console.error('설정 조회 오류:', e);
        res.status(500).json({ error: '설정을 불러오지 못했습니다.' });
    }
});

// PUT /api/settings (슈퍼) - 바꿀 항목만 보내도 됨
router.put('/', authMiddleware, superOnly, async (req, res) => {
    try {
        res.json(await saveSettings(req.body || {}));
    } catch (e) {
        if (e.code) {  // DB 오류
            console.error('설정 저장 오류:', e);
            return res.status(500).json({ error: '설정을 저장하지 못했습니다.' });
        }
        res.status(400).json({ error: e.message });
    }
});

module.exports = router;
