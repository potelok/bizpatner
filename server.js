const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { waitUntil } = require('@vercel/functions');
const { sql, getSettings, audit } = require('./lib/db');
const { notify, deliver, TYPE, STATUS } = require('./lib/notify');

const ADMIN_ID = process.env.ADMIN_ID || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;
// 설정이 빠지면 멈추지 않고 API가 빠진 이름을 알려준다 (서버리스에서는 멈추면 원인이 안 보임)
const missing = [
  !process.env.DATABASE_URL && 'DATABASE_URL',
  !(ADMIN_PASSWORD?.length >= 8) && 'ADMIN_PASSWORD(8자 이상)',
  !(SESSION_SECRET?.length >= 32) && 'SESSION_SECRET(32자 이상)',
].filter(Boolean);
if (missing.length) console.error('설정 누락:', missing.join(', '));
const CONSENT_VERSION = '2026-12-v1';
const PAY = { none: '해당없음', waiting: '입금대기', confirmed: '입금확인' };
const SETTING_KEYS = ['admin_phone', 'admin_email', 'fee', 'bank', 'notify_admin_sms', 'notify_admin_email', 'notify_applicant_sms',
  'notify_applicant_email', 'tpl_admin_new', 'tpl_applicant_new', 'tpl_applicant_payment', 'tpl_applicant_approved'];

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === '1'); // Vercel·nginx 등 프록시 뒤에서만 1
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = v => str(v, 30).replace(/\D/g, '');
const idOf = req => (/^\d{1,15}$/.test(req.params.id) ? req.params.id : '0');
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store'); // 회원 정보가 캐시에 남지 않게
  if (missing.length) return res.status(500).json({ error: `서버 설정 누락: ${missing.join(', ')}` });
  next();
});

/* ───────── 신청서 접수 ───────── */
app.post('/api/apply', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.status(400).json({ error: '잘못된 요청입니다.' }); // 스팸봇용 숨은 칸

  const submitKey = str(b.submit_key, 64);
  if (submitKey) {
    const [dup] = await sql`select app_no from applications where submit_key = ${submitKey}`;
    if (dup) return res.json({ app_no: dup.app_no, duplicate: true });
  }
  // IP당 10분에 20건 (서버가 여러 대여도 DB 기준으로 센다)
  const [{ n }] = await sql`select count(*)::int n from applications where ip = ${req.ip} and created_at > now() - interval '10 minutes'`;
  if (n >= 20) return res.status(429).json({ error: '잠시 후 다시 시도해 주세요.' });

  const f = {
    name: str(b.name, 50), company: str(b.company, 100), biz_no: digits(b.biz_no), phone: digits(b.phone),
    address: str(b.address, 200), kakao_id: str(b.kakao_id, 50), email: str(b.email, 100),
    member_type: b.member_type, edu_fee: !!b.edu_fee,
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

  const [recent] = await sql`select app_no from applications
    where phone = ${f.phone} and status != 'cancelled' and created_at > now() - interval '24 hours'`;
  if (recent) return res.status(409).json({ error: `이 연락처로 이미 접수된 신청이 있어요 (신청번호 ${recent.app_no}).` });

  const premium = f.member_type === 'premium';
  const fee = premium ? Number((await getSettings()).fee) : 0;
  let row;
  try {
    row = await sql.begin(async tx => {
      const [r] = await tx`insert into applications
        (submit_key, name, company, biz_no, phone, address, kakao_id, email, member_type, edu_fee, fee,
         status, pay_status, consent_terms, consent_privacy, consent_at, consent_version, ip)
        values (${submitKey || null}, ${f.name}, ${f.company}, ${f.biz_no || null}, ${f.phone}, ${f.address || null},
         ${f.kakao_id || null}, ${f.email || null}, ${f.member_type}, ${f.edu_fee}, ${fee},
         ${premium ? 'pending_payment' : 'new'}, ${premium ? 'waiting' : 'none'}, true, true, now(), ${CONSENT_VERSION}, ${req.ip})
        returning id`;
      const [u] = await tx`update applications set app_no = 'S' || lpad(id::text, 4, '0') where id = ${r.id} returning id, app_no`;
      return u;
    });
  } catch (e) {
    if (e.code === '23505' && submitKey) { // 같은 submit_key 가 동시에 들어온 경우
      const [dup] = await sql`select app_no from applications where submit_key = ${submitKey}`;
      if (dup) return res.json({ app_no: dup.app_no, duplicate: true });
    }
    console.error(e);
    return res.status(500).json({ error: '저장 중 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
  }
  res.json({ app_no: row.app_no });

  // 알림 실패가 신청 저장에 영향을 주지 않도록 응답 뒤에 발송 (Vercel은 waitUntil 로 끝까지 실행)
  waitUntil((async () => {
    await notify(row.id, 'new');
    if (premium) await notify(row.id, 'payment');
  })().catch(e => console.error('알림 오류', e)));
});

/* ───────── 관리자 인증 ─────────
   서버리스라 메모리에 세션을 둘 수 없어 서명된 쿠키(만료시각.서명)를 쓴다. */
const SESSION_MS = 12 * 3600 * 1000;
const sign = exp => crypto.createHmac('sha256', SESSION_SECRET).update(`${ADMIN_ID}.${exp}`).digest('hex');
const cookieOf = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')));
const hashEq = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const secure = () => (process.env.COOKIE_SECURE === '1' ? '; Secure' : '');

app.post('/api/admin/login', async (req, res) => {
  const [{ n }] = await sql`select count(*)::int n from admin_audit_logs
    where action = 'login_failed' and detail->>'ip' = ${req.ip} and at > now() - interval '15 minutes'`;
  if (n >= 10) return res.status(429).json({ error: '시도가 너무 많아요. 15분 뒤 다시 시도해 주세요.' });
  const { id, password } = req.body || {};
  if (!(hashEq(id, ADMIN_ID) & hashEq(password, ADMIN_PASSWORD))) {
    await audit(String(id || '').slice(0, 50), 'login_failed', null, { ip: req.ip });
    return res.status(401).json({ error: '아이디 또는 비밀번호가 맞지 않아요.' });
  }
  const exp = Date.now() + SESSION_MS;
  await audit(ADMIN_ID, 'login', null, { ip: req.ip });
  res.setHeader('Set-Cookie', `sid=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure()}`);
  res.json({ ok: true });
});

app.use('/api/admin', (req, res, next) => {
  const [exp, mac] = String(cookieOf(req).sid || '').split('.');
  if (!mac || Number(exp) < Date.now() || !hashEq(mac, sign(exp))) return res.status(401).json({ error: '로그인이 필요해요.' });
  next();
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', `sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure()}`);
  res.json({ ok: true });
});

/* ───────── 조회 ───────── */
app.get('/api/admin/stats', async (req, res) => {
  const [s] = await sql`select
    count(*)::int total,
    count(*) filter (where member_type = 'free')::int free,
    count(*) filter (where member_type = 'premium')::int premium,
    count(*) filter (where pay_status = 'waiting' and status != 'cancelled')::int waiting,
    count(*) filter (where status = 'new')::int new,
    count(*) filter (where status = 'approved')::int approved,
    coalesce(sum(paid_amount) filter (where pay_status = 'confirmed'), 0)::int paid_sum,
    count(*) filter (where pay_status = 'confirmed' and status = 'pending_payment')::int paid_not_approved
    from applications`;
  const [{ failed }] = await sql`select count(*)::int failed from notification_logs where status = 'failed'`;
  res.json({ ...s, failed });
});

// 목록·엑셀 공통 필터. from/to 는 한국 날짜(YYYY-MM-DD)
function filterSql(q) {
  const w = [];
  const s = str(q.q, 50);
  if (s) { const p = `%${s}%`; w.push(sql`(app_no ilike ${p} or name ilike ${p} or company ilike ${p} or phone ilike ${p})`); }
  if (TYPE[q.type]) w.push(sql`member_type = ${q.type}`);
  if (STATUS[q.status]) w.push(sql`status = ${q.status}`);
  if (PAY[q.pay]) w.push(sql`pay_status = ${q.pay}`);
  const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  if (day(q.from)) w.push(sql`created_at >= ${new Date(`${q.from}T00:00:00+09:00`)}`);
  if (day(q.to)) w.push(sql`created_at < ${new Date(new Date(`${q.to}T00:00:00+09:00`).getTime() + 864e5)}`);
  return w.length ? sql`where ${w.reduce((a, b) => sql`${a} and ${b}`)}` : sql``;
}

app.get('/api/admin/applications', async (req, res) => {
  const where = filterSql(req.query);
  const page = Math.max(1, parseInt(req.query.page) || 1), size = 50;
  const [{ total }] = await sql`select count(*)::int total from applications ${where}`;
  const rows = await sql`select id, app_no, created_at, name, company, phone, member_type, status, pay_status, paid_amount
    from applications ${where} order by id desc limit ${size} offset ${(page - 1) * size}`;
  res.json({ total, page, size, rows });
});

const getApp = async id => (await sql`select * from applications where id = ${id}`)[0];

app.get('/api/admin/applications/:id', async (req, res) => {
  const a = await getApp(idOf(req));
  if (!a) return res.status(404).json({ error: '없는 신청서예요.' });
  await audit(ADMIN_ID, 'view', a.id);
  res.json({
    app: a,
    notifications: await sql`select * from notification_logs where app_id = ${a.id} order by id desc`,
    history: await sql`select * from admin_audit_logs where app_id = ${a.id} and action != 'view' order by id desc limit 100`,
  });
});

/* ───────── 처리 ───────── */
async function update(req, res, check, sets, action, after) {
  const a = await getApp(idOf(req));
  if (!a) return res.status(404).json({ error: '없는 신청서예요.' });
  const msg = check(a);
  if (msg) return res.status(400).json({ error: msg });
  await sql`update applications set ${sql(sets)}, updated_at = now() where id = ${a.id}`;
  await audit(ADMIN_ID, action, a.id, sets);
  res.json({ app: await getApp(a.id) });
  if (after) waitUntil(after(a.id).catch(e => console.error('알림 오류', e)));
}

app.post('/api/admin/applications/:id/memo', (req, res) =>
  update(req, res, () => null, { memo: str(req.body?.memo, 2000) || null }, 'memo'));

app.post('/api/admin/applications/:id/payment', (req, res) => {
  const amount = parseInt(req.body?.amount), date = str(req.body?.paid_at, 10);
  return update(req, res, a => {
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
  }, { status: 'approved', approved_at: new Date() }, 'approve', id => notify(id, 'approved')));

app.post('/api/admin/applications/:id/cancel', (req, res) => {
  const reason = str(req.body?.reason, 500);
  return update(req, res, a => {
    if (a.status === 'cancelled') return '이미 취소된 신청이에요.';
    if (!reason) return '취소 사유를 입력해 주세요.';
  }, { status: 'cancelled', cancel_reason: reason }, 'cancel');
});

/* ───────── 발송 관리 ───────── */
app.get('/api/admin/notifications', async (req, res) => {
  const only = ['failed', 'sent', 'test', 'pending'].includes(req.query.status) ? req.query.status : null;
  res.json(await sql`select n.*, a.app_no from notification_logs n left join applications a on a.id = n.app_id
    ${only ? sql`where n.status = ${only}` : sql``} order by n.id desc limit 300`);
});

app.post('/api/admin/notifications/:id/resend', async (req, res) => {
  const [n] = await sql`select * from notification_logs where id = ${idOf(req)}`;
  if (!n) return res.status(404).json({ error: '없는 발송 기록이에요.' });
  if (n.status === 'sent') return res.status(400).json({ error: '이미 발송된 건이에요.' });
  const status = await deliver(n.id);
  await audit(ADMIN_ID, 'resend', n.app_id, { log: n.id, status });
  res.json((await sql`select * from notification_logs where id = ${n.id}`)[0]);
});

/* ───────── 엑셀 ───────── */
// 수식 주입 방지: =, +, -, @ 로 시작하는 값은 글자로 저장
const cell = v => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v ?? '');
const kst = d => d ? new Date(new Date(d).getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '';

app.get('/api/admin/export.xlsx', async (req, res) => {
  const rows = await sql`select * from applications ${filterSql(req.query)} order by id`;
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
  await audit(ADMIN_ID, 'export', null, { filter: req.query, count: rows.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`소상공_신청자명단_${kst(new Date()).slice(0, 10)}.xlsx`)}`);
  res.end(Buffer.from(await wb.xlsx.writeBuffer()));
});

/* ───────── 설정·이력 ───────── */
app.get('/api/admin/settings', async (req, res) => res.json(await getSettings()));

app.put('/api/admin/settings', async (req, res) => {
  const b = req.body || {}, changed = {};
  if ('fee' in b && !/^\d+$/.test(String(b.fee))) return res.status(400).json({ error: '가입비는 숫자로 입력해 주세요.' });
  for (const k of SETTING_KEYS) if (typeof b[k] === 'string' || typeof b[k] === 'number') {
    await sql`update settings set value = ${String(b[k]).slice(0, 1000)} where key = ${k}`;
    changed[k] = String(b[k]).slice(0, 100);
  }
  await audit(ADMIN_ID, 'settings', null, changed);
  res.json(await getSettings());
});

app.get('/api/admin/audit', async (req, res) =>
  res.json(await sql`select l.*, a.app_no from admin_audit_logs l left join applications a on a.id = l.app_id
    order by l.id desc limit 300`));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: '서버 오류가 생겼어요. 잠시 후 다시 시도해 주세요.' });
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`소상공 서버 실행: http://localhost:${port}  (관리자: /admin)`));
}
module.exports = app;
