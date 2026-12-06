const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { db, getSettings, audit, SETTING_KEYS } = require('./lib/db');
const { notify, deliver, TYPE, STATUS } = require('./lib/notify');

const ADMIN_ID = process.env.ADMIN_ID || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 8) {
  console.error('ADMIN_PASSWORD(8자 이상)를 .env 에 설정해 주세요.');
  process.exit(1);
}
const CONSENT_VERSION = '2026-12-v1';
const PAY = { none: '해당없음', waiting: '입금대기', confirmed: '입금확인' };

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === '1'); // nginx 등 프록시 뒤에서만 1
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const now = () => new Date().toISOString();
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = v => str(v, 30).replace(/\D/g, '');

// IP별 요청 횟수 제한 (메모리, 서버 1대 기준)
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const t = Date.now(), arr = (hits.get(key) || []).filter(x => t - x < windowMs);
    arr.push(t); hits.set(key, arr);
    return arr.length > max;
  };
}
const applyLimit = limiter(20, 10 * 60 * 1000);
const loginLimit = limiter(10, 15 * 60 * 1000);

/* ───────── 신청서 접수 ───────── */
app.post('/api/apply', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.status(400).json({ error: '잘못된 요청입니다.' }); // 스팸봇용 숨은 칸
  if (applyLimit(req.ip)) return res.status(429).json({ error: '잠시 후 다시 시도해 주세요.' });

  const submitKey = str(b.submit_key, 64);
  if (submitKey) {
    const dup = db.prepare('SELECT app_no FROM applications WHERE submit_key = ?').get(submitKey);
    if (dup) return res.json({ app_no: dup.app_no, duplicate: true });
  }

  const f = {
    name: str(b.name, 50), company: str(b.company, 100), biz_no: digits(b.biz_no), phone: digits(b.phone),
    address: str(b.address, 200), kakao_id: str(b.kakao_id, 50), email: str(b.email, 100),
    member_type: b.member_type, edu_fee: b.edu_fee ? 1 : 0,
  };
  const errs = [];
  if (!f.name) errs.push('대표자 성명');
  if (!f.company) errs.push('사업체명');
  if (!/^01[016789]\d{7,8}$/.test(f.phone)) errs.push('연락처');
  if (f.biz_no && f.biz_no.length !== 10) errs.push('사업자등록번호');
  if (f.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) errs.push('이메일');
  if (!TYPE[f.member_type]) errs.push('회원 유형');
  if (b.agree_terms !== true || b.agree_privacy !== true) errs.push('동의 항목');
  if (errs.length) return res.status(400).json({ error: `입력을 확인해 주세요: ${errs.join(', ')}` });

  const recent = db.prepare(`SELECT app_no FROM applications
    WHERE phone = ? AND status != 'cancelled' AND created_at > ?`).get(f.phone, new Date(Date.now() - 864e5).toISOString());
  if (recent) return res.status(409).json({ error: `이 연락처로 이미 접수된 신청이 있어요 (신청번호 ${recent.app_no}).` });

  const premium = f.member_type === 'premium', t = now();
  let id;
  db.exec('BEGIN');
  try {
    id = Number(db.prepare(`INSERT INTO applications
      (submit_key, created_at, updated_at, name, company, biz_no, phone, address, kakao_id, email, member_type, edu_fee, fee,
       status, pay_status, consent_terms, consent_privacy, consent_at, consent_version, ip)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?,?)`).run(
      submitKey || null, t, t, f.name, f.company, f.biz_no || null, f.phone, f.address || null, f.kakao_id || null, f.email || null,
      f.member_type, f.edu_fee, premium ? Number(getSettings().fee) : 0,
      premium ? 'pending_payment' : 'new', premium ? 'waiting' : 'none', t, CONSENT_VERSION, req.ip,
    ).lastInsertRowid);
    db.prepare('UPDATE applications SET app_no = ? WHERE id = ?').run('S' + String(id).padStart(4, '0'), id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error(e);
    return res.status(500).json({ error: '저장 중 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
  }
  const appNo = 'S' + String(id).padStart(4, '0');
  res.json({ app_no: appNo });

  // 알림 실패가 신청 저장에 영향을 주지 않도록 응답 뒤에 발송
  try {
    await notify(id, 'new');
    if (premium) await notify(id, 'payment');
  } catch (e) { console.error('알림 오류', e); }
});

/* ───────── 관리자 인증 ───────── */
const sessions = new Map(); // token -> 만료시각 (서버 재시작 시 다시 로그인)
const SESSION_MS = 12 * 3600 * 1000;
const cookieOf = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')));
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

app.post('/api/admin/login', (req, res) => {
  if (loginLimit(req.ip)) return res.status(429).json({ error: '시도가 너무 많아요. 15분 뒤 다시 시도해 주세요.' });
  const { id, password } = req.body || {};
  if (!(safeEq(id, ADMIN_ID) & safeEq(password, ADMIN_PASSWORD))) {
    audit(String(id || '').slice(0, 50), 'login_failed', null, { ip: req.ip });
    return res.status(401).json({ error: '아이디 또는 비밀번호가 맞지 않아요.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  audit(ADMIN_ID, 'login', null, { ip: req.ip });
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  res.json({ ok: true });
});

app.use('/api/admin', (req, res, next) => {
  const token = cookieOf(req).sid, exp = sessions.get(token);
  if (!exp || exp < Date.now()) { sessions.delete(token); return res.status(401).json({ error: '로그인이 필요해요.' }); }
  req.token = token;
  next();
});

app.post('/api/admin/logout', (req, res) => {
  sessions.delete(req.token);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

/* ───────── 조회 ───────── */
app.get('/api/admin/stats', (req, res) => {
  const one = sql => db.prepare(sql).get().n;
  res.json({
    total: one("SELECT COUNT(*) n FROM applications"),
    free: one("SELECT COUNT(*) n FROM applications WHERE member_type='free'"),
    premium: one("SELECT COUNT(*) n FROM applications WHERE member_type='premium'"),
    waiting: one("SELECT COUNT(*) n FROM applications WHERE pay_status='waiting' AND status!='cancelled'"),
    new: one("SELECT COUNT(*) n FROM applications WHERE status='new'"),
    approved: one("SELECT COUNT(*) n FROM applications WHERE status='approved'"),
    paid_sum: one("SELECT COALESCE(SUM(paid_amount),0) n FROM applications WHERE pay_status='confirmed'"),
    paid_not_approved: one("SELECT COUNT(*) n FROM applications WHERE pay_status='confirmed' AND status='pending_payment'"),
    failed: one("SELECT COUNT(*) n FROM notification_logs WHERE status='failed'"),
  });
});

// 목록·엑셀 공통 필터. from/to 는 한국 날짜(YYYY-MM-DD)
function filterSql(q) {
  const w = [], p = [];
  const s = str(q.q, 50);
  if (s) { w.push('(app_no LIKE ? OR name LIKE ? OR company LIKE ? OR phone LIKE ?)'); p.push(...Array(4).fill(`%${s}%`)); }
  if (TYPE[q.type]) { w.push('member_type = ?'); p.push(q.type); }
  if (STATUS[q.status]) { w.push('status = ?'); p.push(q.status); }
  if (PAY[q.pay]) { w.push('pay_status = ?'); p.push(q.pay); }
  const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null;
  if (day(q.from)) { w.push('created_at >= ?'); p.push(new Date(`${q.from}T00:00:00+09:00`).toISOString()); }
  if (day(q.to)) { w.push('created_at < ?'); p.push(new Date(new Date(`${q.to}T00:00:00+09:00`).getTime() + 864e5).toISOString()); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', params: p };
}

app.get('/api/admin/applications', (req, res) => {
  const { where, params } = filterSql(req.query);
  const page = Math.max(1, parseInt(req.query.page) || 1), size = 50;
  const total = db.prepare(`SELECT COUNT(*) n FROM applications ${where}`).get(...params).n;
  const rows = db.prepare(`SELECT id, app_no, created_at, name, company, phone, member_type, status, pay_status, paid_amount
    FROM applications ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, size, (page - 1) * size);
  res.json({ total, page, size, rows });
});

const getApp = id => db.prepare('SELECT * FROM applications WHERE id = ?').get(id);

app.get('/api/admin/applications/:id', (req, res) => {
  const a = getApp(req.params.id);
  if (!a) return res.status(404).json({ error: '없는 신청서예요.' });
  audit(ADMIN_ID, 'view', a.id);
  res.json({
    app: a,
    notifications: db.prepare('SELECT * FROM notification_logs WHERE app_id = ? ORDER BY id DESC').all(a.id),
    history: db.prepare('SELECT * FROM admin_audit_logs WHERE app_id = ? AND action != ? ORDER BY id DESC LIMIT 100').all(a.id, 'view'),
  });
});

/* ───────── 처리 ───────── */
function update(req, res, check, sets, action, after) {
  const a = getApp(req.params.id);
  if (!a) return res.status(404).json({ error: '없는 신청서예요.' });
  const msg = check(a);
  if (msg) return res.status(400).json({ error: msg });
  const cols = Object.keys(sets);
  db.prepare(`UPDATE applications SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...Object.values(sets), now(), a.id);
  audit(ADMIN_ID, action, a.id, sets);
  res.json({ app: getApp(a.id) });
  if (after) after(a.id).catch(e => console.error('알림 오류', e));
}

app.post('/api/admin/applications/:id/memo', (req, res) =>
  update(req, res, () => null, { memo: str(req.body?.memo, 2000) || null }, 'memo'));

app.post('/api/admin/applications/:id/payment', (req, res) => {
  const amount = parseInt(req.body?.amount), date = str(req.body?.paid_at, 10);
  update(req, res, a => {
    if (a.member_type !== 'premium') return '일반회원은 입금 확인 대상이 아니에요.';
    if (a.status === 'cancelled') return '취소된 신청이에요.';
    if (!(amount > 0)) return '입금액을 입력해 주세요.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '입금일을 입력해 주세요.';
  }, { pay_status: 'confirmed', depositor: str(req.body?.depositor, 50) || null, paid_amount: amount, paid_at: date, pay_confirmed_by: ADMIN_ID }, 'payment_confirm');
});

app.post('/api/admin/applications/:id/payment/undo', (req, res) =>
  update(req, res, a => {
    if (a.pay_status !== 'confirmed') return '입금확인 상태가 아니에요.';
    if (a.status === 'approved') return '가입완료된 회원은 먼저 가입을 취소해 주세요.';
  }, { pay_status: 'waiting', depositor: null, paid_amount: null, paid_at: null, pay_confirmed_by: null }, 'payment_undo'));

app.post('/api/admin/applications/:id/approve', (req, res) =>
  update(req, res, a => {
    if (a.status === 'approved') return '이미 가입완료예요.';
    if (a.status === 'cancelled') return '취소된 신청이에요.';
    if (a.member_type === 'premium' && a.pay_status !== 'confirmed') return '입금 확인 후에 승인할 수 있어요.';
  }, { status: 'approved', approved_at: now() }, 'approve', id => notify(id, 'approved')));

app.post('/api/admin/applications/:id/cancel', (req, res) => {
  const reason = str(req.body?.reason, 500);
  update(req, res, a => {
    if (a.status === 'cancelled') return '이미 취소된 신청이에요.';
    if (!reason) return '취소 사유를 입력해 주세요.';
  }, { status: 'cancelled', cancel_reason: reason }, 'cancel');
});

/* ───────── 발송 관리 ───────── */
app.get('/api/admin/notifications', (req, res) => {
  const only = ['failed', 'sent', 'test', 'pending'].includes(req.query.status) ? req.query.status : null;
  res.json(db.prepare(`SELECT n.*, a.app_no FROM notification_logs n LEFT JOIN applications a ON a.id = n.app_id
    ${only ? 'WHERE n.status = ?' : ''} ORDER BY n.id DESC LIMIT 300`).all(...(only ? [only] : [])));
});

app.post('/api/admin/notifications/:id/resend', async (req, res) => {
  const n = db.prepare('SELECT * FROM notification_logs WHERE id = ?').get(req.params.id);
  if (!n) return res.status(404).json({ error: '없는 발송 기록이에요.' });
  if (n.status === 'sent') return res.status(400).json({ error: '이미 발송된 건이에요.' });
  const status = await deliver(n.id);
  audit(ADMIN_ID, 'resend', n.app_id, { log: n.id, status });
  res.json(db.prepare('SELECT * FROM notification_logs WHERE id = ?').get(n.id));
});

/* ───────── 엑셀 ───────── */
// 수식 주입 방지: =, +, -, @ 로 시작하는 값은 글자로 저장
const cell = v => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v ?? '');
const kst = iso => iso ? new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '';

app.get('/api/admin/export.xlsx', async (req, res) => {
  const { where, params } = filterSql(req.query);
  const rows = db.prepare(`SELECT * FROM applications ${where} ORDER BY id`).all(...params);
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('신청자 명단');
  ws.columns = [
    ['신청번호', 'app_no', 10], ['신청일시', 'created', 18], ['대표자 성명', 'name', 12], ['사업체명', 'company', 20],
    ['사업자등록번호', 'biz_no', 15], ['연락처', 'phone', 15], ['이메일', 'email', 24], ['카카오톡 ID', 'kakao_id', 14],
    ['사업장 주소', 'address', 30], ['회원 구분', 'type', 13], ['월 교육비', 'edu', 9], ['가입비', 'fee', 10],
    ['상태', 'status', 10], ['입금 상태', 'pay', 10], ['입금자명', 'depositor', 10], ['입금액', 'paid_amount', 10],
    ['입금일', 'paid_at', 11], ['확인 담당자', 'pay_confirmed_by', 10], ['취소 사유', 'cancel_reason', 20], ['메모', 'memo', 30],
  ].map(([header, key, width]) => ({ header, key, width }));
  ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(Object.fromEntries(Object.entries({
    ...r, created: kst(r.created_at), type: TYPE[r.member_type], edu: r.edu_fee ? '신청' : '', status: STATUS[r.status], pay: PAY[r.pay_status],
  }).map(([k, v]) => [k, cell(v)])));
  audit(ADMIN_ID, 'export', null, { filter: req.query, count: rows.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`소상공_신청자명단_${kst(now()).slice(0, 10)}.xlsx`)}`);
  await wb.xlsx.write(res);
  res.end();
});

/* ───────── 설정·이력 ───────── */
app.get('/api/admin/settings', (req, res) => res.json(getSettings()));

app.put('/api/admin/settings', (req, res) => {
  const b = req.body || {}, changed = {};
  if ('fee' in b && !/^\d+$/.test(String(b.fee))) return res.status(400).json({ error: '가입비는 숫자로 입력해 주세요.' });
  const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const k of SETTING_KEYS) if (typeof b[k] === 'string' || typeof b[k] === 'number') {
    up.run(String(b[k]).slice(0, 1000), k); changed[k] = String(b[k]).slice(0, 100);
  }
  audit(ADMIN_ID, 'settings', null, changed);
  res.json(getSettings());
});

app.get('/api/admin/audit', (req, res) =>
  res.json(db.prepare(`SELECT l.*, a.app_no FROM admin_audit_logs l LEFT JOIN applications a ON a.id = l.app_id
    ORDER BY l.id DESC LIMIT 300`).all()));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`소상공 서버 실행: http://localhost:${port}  (관리자: /admin)`));
}
module.exports = app;
