const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const file = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db');
if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS applications (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  app_no          TEXT UNIQUE,
  submit_key      TEXT UNIQUE,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  name            TEXT NOT NULL,
  company         TEXT NOT NULL,
  biz_no          TEXT,
  phone           TEXT NOT NULL,
  address         TEXT,
  kakao_id        TEXT,
  email           TEXT,
  member_type     TEXT NOT NULL CHECK (member_type IN ('free','premium')),
  edu_fee         INTEGER NOT NULL DEFAULT 0,
  fee             INTEGER NOT NULL DEFAULT 0,          -- 신청 당시 가입비
  status          TEXT NOT NULL CHECK (status IN ('new','pending_payment','approved','cancelled')),
  pay_status      TEXT NOT NULL CHECK (pay_status IN ('none','waiting','confirmed')),
  depositor       TEXT,
  paid_amount     INTEGER,
  paid_at         TEXT,
  pay_confirmed_by TEXT,
  approved_at     TEXT,
  cancel_reason   TEXT,
  memo            TEXT,
  consent_terms   INTEGER NOT NULL,
  consent_privacy INTEGER NOT NULL,
  consent_at      TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  ip              TEXT
);
CREATE INDEX IF NOT EXISTS idx_app_phone ON applications(phone);
CREATE INDEX IF NOT EXISTS idx_app_created ON applications(created_at);

CREATE TABLE IF NOT EXISTS notification_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id      INTEGER REFERENCES applications(id),
  dedupe_key  TEXT UNIQUE,                             -- 같은 알림 중복 발송 방지
  event       TEXT NOT NULL,
  target      TEXT NOT NULL CHECK (target IN ('admin','applicant')),
  channel     TEXT NOT NULL CHECK (channel IN ('sms','email')),
  recipient   TEXT NOT NULL,
  subject     TEXT,
  content     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending','sent','failed','test')),
  error       TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  sent_at     TEXT
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  admin   TEXT NOT NULL,
  action  TEXT NOT NULL,
  app_id  INTEGER,
  detail  TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const DEFAULTS = {
  admin_phone: '01063981565',
  admin_email: 'potelok@gmail.com',
  fee: '300000',
  bank: 'KB국민은행 637801-04-107269 (예금주 이유빈)',
  notify_admin_sms: '1',
  notify_admin_email: '1',
  notify_applicant_sms: '1',
  notify_applicant_email: '1',
  tpl_admin_new: '[소상공] 신규 회원가입 신청이 접수되었습니다. 신청번호 {신청번호} / {회원구분} / {상태}. 상세 내용은 관리자 페이지에서 확인해 주세요.',
  tpl_applicant_new: '[소상공] 회원가입 신청이 정상적으로 접수되었습니다. 신청번호 {신청번호}. 프리미엄 회원 가입은 입금 확인 후 완료됩니다. 함께 성장하는 소상공이 되겠습니다. 감사합니다.',
  tpl_applicant_payment: '[소상공] 프리미엄 회원 가입비 {가입비}원을 {입금계좌}로 입금해 주세요. 입금 확인 후 가입이 완료됩니다. (신청번호 {신청번호})',
  tpl_applicant_approved: '[소상공] {성명}님, 소상공 회원 가입이 완료되었습니다. 함께 성장하는 소상공이 되겠습니다. 감사합니다.',
};
const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULTS)) ins.run(k, v);

function getSettings() {
  return Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));
}

function audit(admin, action, appId, detail) {
  db.prepare('INSERT INTO admin_audit_logs (at, admin, action, app_id, detail) VALUES (?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), admin, action, appId ?? null, detail ? JSON.stringify(detail) : null);
}

module.exports = { db, getSettings, audit, SETTING_KEYS: Object.keys(DEFAULTS) };
