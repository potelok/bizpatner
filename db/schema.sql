-- 소상공 회원가입 관리시스템 DB 구조 (Supabase Postgres)
-- 서버는 DB 접속 문자열(postgres 역할)로만 접근한다. RLS를 켜고 정책을 두지 않아
-- 공개 API 키(anon)로는 어떤 표도 읽거나 쓸 수 없다.

create table if not exists applications (
  id               bigserial primary key,
  app_no           text unique,
  submit_key       text unique,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  name             text not null,
  company          text not null,
  biz_no           text,
  phone            text not null,
  address          text,
  kakao_id         text,
  email            text,
  member_type      text not null check (member_type in ('free','premium')),
  edu_fee          boolean not null default false,
  fee              integer not null default 0,              -- 신청 당시 가입비
  status           text not null check (status in ('new','pending_payment','approved','cancelled')),
  pay_status       text not null check (pay_status in ('none','waiting','confirmed')),
  depositor        text,
  paid_amount      integer,
  paid_at          text,                                     -- YYYY-MM-DD
  pay_confirmed_by text,
  approved_at      timestamptz,
  cancel_reason    text,
  memo             text,
  consent_terms    boolean not null,
  consent_privacy  boolean not null,
  consent_at       timestamptz not null,
  consent_version  text not null,
  ip               text
);
create index if not exists idx_app_phone on applications(phone);
create index if not exists idx_app_created on applications(created_at);
create index if not exists idx_app_ip on applications(ip, created_at);

create table if not exists notification_logs (
  id          bigserial primary key,
  app_id      bigint references applications(id),
  dedupe_key  text unique,                                    -- 같은 알림 중복 발송 방지
  event       text not null,
  target      text not null check (target in ('admin','applicant')),
  channel     text not null check (channel in ('sms','email')),
  recipient   text not null,
  subject     text,
  content     text not null,
  status      text not null check (status in ('pending','sent','failed','test')),
  error       text,
  attempts    integer not null default 0,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);

create table if not exists admin_audit_logs (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  admin   text not null,
  action  text not null,
  app_id  bigint,
  detail  jsonb
);
create index if not exists idx_audit_action on admin_audit_logs(action, at);

create table if not exists settings (
  key   text primary key,
  value text not null
);

alter table applications      enable row level security;
alter table notification_logs enable row level security;
alter table admin_audit_logs  enable row level security;
alter table settings          enable row level security;

insert into settings (key, value) values
  ('admin_phone', '01063981565'),
  ('admin_email', 'potelok@gmail.com'),
  ('fee', '300000'),
  ('bank', 'KB국민은행 637801-04-107269 (예금주 이유빈)'),
  ('notify_admin_sms', '1'),
  ('notify_admin_email', '1'),
  ('notify_applicant_sms', '1'),
  ('notify_applicant_email', '1'),
  ('tpl_admin_new', '[소상공] 신규 회원가입 신청이 접수되었습니다. 신청번호 {신청번호} / {회원구분} / {상태}. 상세 내용은 관리자 페이지에서 확인해 주세요.'),
  ('tpl_applicant_new', '[소상공] 회원가입 신청이 정상적으로 접수되었습니다. 신청번호 {신청번호}. 프리미엄 회원 가입은 입금 확인 후 완료됩니다. 함께 성장하는 소상공이 되겠습니다. 감사합니다.'),
  ('tpl_applicant_payment', '[소상공] 프리미엄 회원 가입비 {가입비}원을 {입금계좌}로 입금해 주세요. 입금 확인 후 가입이 완료됩니다. (신청번호 {신청번호})'),
  ('tpl_applicant_approved', '[소상공] {성명}님, 소상공 회원 가입이 완료되었습니다. 함께 성장하는 소상공이 되겠습니다. 감사합니다.')
on conflict (key) do nothing;
