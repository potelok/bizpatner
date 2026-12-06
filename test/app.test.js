// 기획서 06 검수 항목을 자동으로 확인한다. 실제 문자·메일은 보내지 않는다(테스트 모드).
const PORT = 40000 + Math.floor(Math.random() * 20000); // 테스트 DB 포트
process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;
process.env.ADMIN_PASSWORD = 'test-password-1234';
process.env.SESSION_SECRET = 'x'.repeat(40);
for (const k of ['PPURIO_ACCOUNT', 'PPURIO_API_KEY', 'GMAIL_APP_PASSWORD']) delete process.env[k];

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const fs = require('node:fs');
const path = require('node:path');

let server, base, cookie = '', pg, pgServer, sql, byteLen;
before(async () => {
  // 테스트용 임시 Postgres (메모리). 실제 Supabase 는 건드리지 않는다.
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
  pg = await PGlite.create();
  await pg.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  pgServer = new PGLiteSocketServer({ db: pg, port: PORT, host: '127.0.0.1' });
  await pgServer.start();
  const app = require('../server');
  ({ sql } = require('../lib/db'));
  ({ byteLen } = require('../lib/notify'));
  await new Promise(r => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; r(); }); });
});
after(async () => { server.close(); await sql.end(); await pgServer.stop(); await pg.close(); });

const call = async (path, opt = {}) => {
  const r = await fetch(base + path, {
    method: opt.method || (opt.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', cookie },
    body: opt.body && JSON.stringify(opt.body),
  });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};
const form = (o = {}) => ({
  name: '홍길동', company: '길동분식', phone: '010-1234-5678', member_type: 'free',
  agree_terms: true, agree_privacy: true, submit_key: crypto.randomUUID(), ...o,
});
// 응답 뒤에 비동기로 쌓이는 알림 기록을 기다린다
const waitFor = async (fn) => { for (let i = 0; i < 50; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 50)); } throw new Error('timeout'); };
const notis = async id => (await call('/api/admin/applications/' + id)).body.notifications;

test('관리자 미인증 접근 차단', async () => {
  for (const p of ['/api/admin/stats', '/api/admin/applications', '/api/admin/export.xlsx', '/api/admin/settings'])
    assert.equal((await call(p)).status, 401, p);
  assert.equal((await call('/api/admin/login', { body: { id: 'admin', password: 'wrong' } })).status, 401);
});

test('관리자 로그인', async () => {
  const r = await call('/api/admin/login', { body: { id: 'admin', password: 'test-password-1234' } });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.match(r.headers.get('set-cookie'), /HttpOnly/);
});

test('필수값 누락·잘못된 값 거부', async () => {
  assert.equal((await call('/api/apply', { body: form({ name: '' }) })).status, 400);
  assert.equal((await call('/api/apply', { body: form({ phone: '02-123' }) })).status, 400);
  assert.equal((await call('/api/apply', { body: form({ agree_privacy: false }) })).status, 400);
  assert.equal((await call('/api/apply', { body: form({ member_type: 'vip' }) })).status, 400);
  assert.equal((await call('/api/apply', { body: form({ website: 'spam' }) })).status, 400);
});

let freeId, proId;
test('일반회원 정상 신청 → 신청번호 발급, 관리자·신청자 알림 기록', async () => {
  const r = await call('/api/apply', { body: form() });
  assert.equal(r.status, 200);
  assert.equal(r.body.app_no, 'S0001');
  const list = (await call('/api/admin/applications')).body;
  freeId = list.rows[0].id;
  await waitFor(async () => (await notis(freeId)).every(n => n.status !== 'pending') && (await notis(freeId)).length === 3);
  const d = (await call('/api/admin/applications/' + freeId)).body;
  assert.equal(d.app.status, 'new');
  assert.equal(d.app.pay_status, 'none');
  assert.equal(d.app.phone, '01012345678');
  const ch = d.notifications.map(n => `${n.target}:${n.channel}`).sort();
  assert.deepEqual(ch, ['admin:email', 'admin:sms', 'applicant:sms']); // 신청자 이메일 없음
  assert.ok(d.notifications.every(n => n.status === 'test'));
  assert.ok(!d.notifications.find(n => n.target === 'admin').content.includes('홍길동'), '관리자 알림에 개인정보 없음');
});

test('중복 제출 방지: 같은 submit_key, 같은 연락처', async () => {
  const key = crypto.randomUUID();
  const a = await call('/api/apply', { body: form({ phone: '01011112222', submit_key: key }) });
  const b = await call('/api/apply', { body: form({ phone: '01011112222', submit_key: key }) });
  assert.equal(a.body.app_no, b.body.app_no);
  assert.equal(b.body.duplicate, true);
  const c = await call('/api/apply', { body: form({ phone: '01011112222' }) });
  assert.equal(c.status, 409);
});

test('유료회원: 입금대기 → 승인 불가 → 입금확인 → 승인', async () => {
  const r = await call('/api/apply', { body: form({ phone: '01099998888', member_type: 'premium', email: 'a@b.co', edu_fee: true }) });
  assert.equal(r.status, 200);
  proId = (await call('/api/admin/applications?q=' + r.body.app_no)).body.rows[0].id;
  await waitFor(async () => (await notis(proId)).some(n => n.event === 'payment' && n.status !== 'pending'));
  let d = (await call('/api/admin/applications/' + proId)).body;
  assert.equal(d.app.status, 'pending_payment');
  assert.equal(d.app.pay_status, 'waiting');
  assert.equal(d.app.fee, 300000);
  assert.equal(d.app.edu_fee, true);
  assert.ok(d.notifications.some(n => n.event === 'payment' && n.content.includes('637801-04-107269')));

  assert.equal((await call(`/api/admin/applications/${proId}/approve`, { body: {} })).status, 400);
  assert.equal((await call('/api/admin/stats')).body.paid_sum, 0);

  const p = await call(`/api/admin/applications/${proId}/payment`, { body: { depositor: '홍길동', amount: 300000, paid_at: '2026-12-07' } });
  assert.equal(p.status, 200);
  let s = (await call('/api/admin/stats')).body;
  assert.equal(s.paid_sum, 300000);
  assert.equal(s.paid_not_approved, 1, '입금확인 후 승인 전 집계');

  assert.equal((await call(`/api/admin/applications/${proId}/approve`, { body: {} })).status, 200);
  await waitFor(async () => (await notis(proId)).some(n => n.event === 'approved' && n.status !== 'pending'));
  d = (await call('/api/admin/applications/' + proId)).body;
  assert.equal(d.app.status, 'approved');
  assert.ok(d.notifications.some(n => n.event === 'approved' && n.channel === 'sms'));
  assert.ok(d.history.some(h => h.action === 'payment_confirm'));
  // 승인 알림은 한 번만
  assert.equal((await call(`/api/admin/applications/${proId}/approve`, { body: {} })).status, 400);
});

test('무료회원 승인, 취소는 사유 필수', async () => {
  assert.equal((await call(`/api/admin/applications/${freeId}/payment`, { body: { amount: 1, paid_at: '2026-12-07' } })).status, 400);
  assert.equal((await call(`/api/admin/applications/${freeId}/cancel`, { body: {} })).status, 400);
  assert.equal((await call(`/api/admin/applications/${freeId}/cancel`, { body: { reason: '본인 요청' } })).status, 200);
  assert.equal((await call(`/api/admin/applications/${freeId}/approve`, { body: {} })).status, 400);
});

test('검색·필터', async () => {
  const all = (await call('/api/admin/applications')).body.total;
  assert.equal(all, 3);
  assert.equal((await call('/api/admin/applications?type=premium')).body.total, 1);
  assert.equal((await call('/api/admin/applications?status=cancelled')).body.total, 1);
  assert.equal((await call('/api/admin/applications?q=S0001')).body.total, 1);
  assert.equal((await call('/api/admin/applications?from=2000-01-01&to=2000-01-02')).body.total, 0);
});

test('엑셀 다운로드: 조건별 명단, 수식 주입 차단', async () => {
  await call('/api/apply', { body: form({ phone: '01077776666', company: '=HYPERLINK("http://x")' }) });
  const r = await call('/api/admin/export.xlsx?type=free');
  assert.equal(r.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.body);
  const ws = wb.worksheets[0];
  assert.equal(ws.getRow(1).getCell(1).value, '신청번호');
  assert.equal(ws.rowCount, 1 + 3); // 무료 3건
  const companies = ws.getColumn(4).values.slice(2);
  assert.ok(companies.includes(`'=HYPERLINK("http://x")`));
  assert.ok((await call('/api/admin/audit')).body.some(l => l.action === 'export'));
});

test('발송 실패 → 재발송 기록', async () => {
  const [n] = await sql`select id from notification_logs order by id limit 1`;
  await sql`update notification_logs set status = 'failed', error = '테스트 실패' where id = ${n.id}`;
  assert.equal((await call('/api/admin/stats')).body.failed, 1);
  assert.equal((await call('/api/admin/notifications?status=failed')).body.length, 1);
  const r = await call(`/api/admin/notifications/${n.id}/resend`, { body: {} });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'test');
  assert.equal(r.body.attempts, 2);
});

test('환경설정 저장·검증', async () => {
  assert.equal((await call('/api/admin/settings', { method: 'PUT', body: { fee: 'abc' } })).status, 400);
  const r = await call('/api/admin/settings', { method: 'PUT', body: { fee: '350000', admin_phone: '01063981565' } });
  assert.equal(r.body.fee, '350000');
});

test('문자 길이 계산 (SMS 90바이트)', () => {
  assert.equal(byteLen('abc'), 3);
  assert.equal(byteLen('가나다'), 6);
});
