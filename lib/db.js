const postgres = require('postgres').default; // v4는 ESM 전용 패키지

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL(Supabase 접속 문자열)을 설정해 주세요.');
  process.exit(1);
}
// prepare:false — Supabase 트랜잭션 풀러(6543) 사용 시 필요
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, idle_timeout: 20 });

async function getSettings() {
  return Object.fromEntries((await sql`select key, value from settings`).map(r => [r.key, r.value]));
}

async function audit(admin, action, appId, detail) {
  await sql`insert into admin_audit_logs (admin, action, app_id, detail)
    values (${admin}, ${action}, ${appId ?? null}, ${detail ? sql.json(detail) : null})`;
}

module.exports = { sql, getSettings, audit };
