const nodemailer = require('nodemailer');
const { db, getSettings } = require('./db');

const TYPE = { free: '일반회원', premium: '프리미엄 회원' };
const STATUS = { new: '신규접수', pending_payment: '입금대기', approved: '가입완료', cancelled: '가입취소' };

// 뿌리오 SMS는 90바이트(한글 2바이트)까지, 넘으면 LMS
const byteLen = s => [...s].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 1 : 2), 0);

let ppurioToken = null;
async function getPpurioToken() {
  if (ppurioToken && ppurioToken.exp > Date.now()) return ppurioToken.value;
  const auth = Buffer.from(`${process.env.PPURIO_ACCOUNT}:${process.env.PPURIO_API_KEY}`).toString('base64');
  const r = await fetch('https://message.ppurio.com/v1/token', { method: 'POST', headers: { Authorization: `Basic ${auth}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(`뿌리오 토큰 발급 실패 (${r.status} ${j.code || ''} ${j.description || ''})`.trim());
  ppurioToken = { value: j.token, exp: Date.now() + 23 * 3600 * 1000 }; // 토큰 유효 24시간
  return j.token;
}

async function sendSms(to, content, refKey) {
  if (!process.env.PPURIO_ACCOUNT || !process.env.PPURIO_API_KEY || !process.env.PPURIO_FROM) return 'test';
  const lms = byteLen(content) > 90;
  const body = {
    account: process.env.PPURIO_ACCOUNT,
    messageType: lms ? 'LMS' : 'SMS',
    content,
    from: process.env.PPURIO_FROM,
    duplicateFlag: 'N',
    targetCount: 1,
    targets: [{ to }],
    refKey: refKey.slice(0, 32),
    ...(lms && { subject: '[소상공]' }),
  };
  const r = await fetch('https://message.ppurio.com/v1/message', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getPpurioToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || String(j.code) !== '1000') throw new Error(`뿌리오 발송 실패 (${r.status} ${j.code || ''} ${j.description || ''})`.trim());
  return 'sent';
}

let mailer = null;
async function sendEmail(to, subject, text) {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return 'test';
  mailer ??= nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
  });
  await mailer.sendMail({ from: `"소상공" <${process.env.GMAIL_USER}>`, to, subject, text });
  return 'sent';
}

function fill(tpl, app, s) {
  const v = {
    신청번호: app.app_no, 성명: app.name, 상호: app.company, 회원구분: TYPE[app.member_type],
    상태: STATUS[app.status], 가입비: Number(app.fee).toLocaleString('ko-KR'), 입금계좌: s.bank,
  };
  return tpl.replace(/\{(\S+?)\}/g, (m, k) => v[k] ?? m);
}

// 한 건 발송. 성공/실패/테스트 결과를 notification_logs 에 남긴다.
async function deliver(logId) {
  const log = db.prepare('SELECT * FROM notification_logs WHERE id = ?').get(logId);
  let status, error = null;
  try {
    status = log.channel === 'sms'
      ? await sendSms(log.recipient, log.content, `${log.id}-${log.attempts + 1}`)
      : await sendEmail(log.recipient, log.subject, log.content);
  } catch (e) {
    status = 'failed';
    error = String(e.message || e).slice(0, 500);
  }
  db.prepare('UPDATE notification_logs SET status = ?, error = ?, attempts = attempts + 1, sent_at = ? WHERE id = ?')
    .run(status, error, status === 'failed' ? null : new Date().toISOString(), logId);
  return status;
}

// event: 'new' | 'payment' | 'approved'
async function notify(appId, event) {
  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId);
  const s = getSettings();
  const jobs = [];
  if (event === 'new') {
    const text = fill(s.tpl_admin_new, app, s);
    if (s.notify_admin_sms === '1' && s.admin_phone) jobs.push(['admin', 'sms', s.admin_phone, null, text]);
    if (s.notify_admin_email === '1' && s.admin_email) jobs.push(['admin', 'email', s.admin_email, '[소상공] 신규 회원가입 신청 안내', text]);
  }
  const tpl = { new: s.tpl_applicant_new, payment: s.tpl_applicant_payment, approved: s.tpl_applicant_approved }[event];
  const subj = { new: '[소상공] 회원가입 신청 접수 안내', payment: '[소상공] 가입비 입금 안내', approved: '[소상공] 회원 가입 완료 안내' }[event];
  const text = fill(tpl, app, s);
  if (s.notify_applicant_sms === '1') jobs.push(['applicant', 'sms', app.phone, null, text]);
  if (s.notify_applicant_email === '1' && app.email) jobs.push(['applicant', 'email', app.email, subj, text]);

  const ins = db.prepare(`INSERT OR IGNORE INTO notification_logs
    (app_id, dedupe_key, event, target, channel, recipient, subject, content, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`);
  const ids = [];
  for (const [target, channel, recipient, subject, content] of jobs) {
    const r = ins.run(appId, `${appId}:${event}:${target}:${channel}`, event, target, channel, recipient, subject, content, new Date().toISOString());
    if (r.changes) ids.push(Number(r.lastInsertRowid));
  }
  for (const id of ids) await deliver(id);
}

module.exports = { notify, deliver, byteLen, TYPE, STATUS };
