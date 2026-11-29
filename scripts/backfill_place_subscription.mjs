/**
 * 기접수 플레이스 리드 소급 등록 및 1차 비교 리포트 발송 유틸리티
 *
 * 사용 예시:
 *   node scripts/backfill_place_subscription.mjs --email kellypiao29@gmail.com --keyword 부천양꼬치 --target 후가 --place-id 1951754010 --skip-initial-email
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Pool } from 'pg';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MIN_NEXT_MONDAY_GAP_MS = 72 * 60 * 60 * 1000;

function loadEnvLocal() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  const result = {
    email: '',
    keyword: '',
    target: '',
    placeId: '',
    skipInitialEmail: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--email' && argv[i + 1]) {
      result.email = argv[++i].trim().toLowerCase();
    } else if (arg === '--keyword' && argv[i + 1]) {
      result.keyword = argv[++i].trim();
    } else if (arg === '--target' && argv[i + 1]) {
      result.target = argv[++i].trim();
    } else if (arg === '--place-id' && argv[i + 1]) {
      result.placeId = argv[++i].replace(/[^0-9]/g, '').trim();
    } else if (arg === '--skip-initial-email') {
      result.skipInitialEmail = true;
    }
  }
  return result;
}

function encryptAes256Cbc(text, secret) {
  const keyBuffer = crypto.createHash('sha256').update(secret).digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', keyBuffer, iv);
  let encrypted = cipher.update(text);
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  return `${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function hashEmail(email) {
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function getNextMondayKst(fromDate = new Date()) {
  const kstNow = new Date(fromDate.getTime() + KST_OFFSET_MS);
  const year = kstNow.getUTCFullYear();
  const month = kstNow.getUTCMonth();
  const day = kstNow.getUTCDate();
  const minTargetMs = fromDate.getTime() + MIN_NEXT_MONDAY_GAP_MS;

  for (let offsetDays = 3; offsetDays <= 14; offsetDays += 1) {
    const candidateKstMs = Date.UTC(year, month, day + offsetDays, 10, 0, 0, 0);
    const candidateUtcMs = candidateKstMs - KST_OFFSET_MS;
    if (new Date(candidateKstMs).getUTCDay() === 1 && candidateUtcMs >= minTargetMs) {
      return new Date(candidateUtcMs);
    }
  }
  return new Date(fromDate.getTime() + 7 * 24 * 60 * 60 * 1000);
}

function parseNullableInt(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s || s === '-' || s === '미집계') return null;
  const digits = s.replace(/[^0-9]/g, '');
  if (!digits) return null;
  const n = parseInt(digits, 10);
  return Number.isFinite(n) ? n : null;
}

function toSnapshotEntry(item) {
  return {
    rank: item.rank,
    id: String(item.id || ''),
    name: String(item.name || ''),
    visitorReviews: parseNullableInt(item.visitorReviews),
    blogReviews: parseNullableInt(item.blogReviews),
    saveCountText: item.saveCount && item.saveCount !== '-' ? String(item.saveCount) : '미집계',
    hasBooking: Boolean(item.hasBooking),
    hasCoupon: Boolean(item.hasCoupon),
    introLength: typeof item.introLength === 'number' ? item.introLength : null,
  };
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function main() {
  loadEnvLocal();
  const args = parseArgs(process.argv.slice(2));

  if (!args.email || !args.email.includes('@') || !args.keyword) {
    console.error('사용법: node scripts/backfill_place_subscription.mjs --email <이메일> --keyword <키워드> [--target <매장명>] [--place-id <ID>] [--skip-initial-email]');
    process.exit(1);
  }

  const dbUrl = (process.env.DIRECT_URL || process.env.DATABASE_URL || '').trim();
  const encKey = (process.env.ENCRYPTION_KEY || '').trim();
  if (!dbUrl) {
    console.error('오류: .env.local 또는 환경변수에 DIRECT_URL / DATABASE_URL 이 없습니다.');
    process.exit(1);
  }
  if (!encKey) {
    console.error('오류: 운영 데이터 암호화를 위해 ENCRYPTION_KEY 환경변수가 필요합니다.');
    process.exit(1);
  }

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://www.postsyncapp.com').replace(/\/+$/, '');
  const rankUrl = `${siteUrl}/api/place/rank?query=${encodeURIComponent(args.keyword)}${args.target ? `&target=${encodeURIComponent(args.target)}` : ''}`;

  console.log(`[1/3] 순위 실측 조회 중: ${args.keyword} (${args.target || '상권 기준'})`);
  const rankRes = await fetch(rankUrl, { signal: AbortSignal.timeout(15000) });
  const rankData = await rankRes.json();
  if (!rankRes.ok || !rankData.success) {
    throw new Error(`순위 조회 실패: HTTP ${rankRes.status} ${rankData.error || ''}`);
  }

  const rankingList = Array.isArray(rankData.rankingList) ? rankData.rankingList : [];
  let myPlace = rankData.myPlace || null;
  if (!myPlace && args.placeId) {
    myPlace = rankingList.find((item) => String(item.id) === args.placeId) || null;
  }

  const snapshot = {
    capturedAt: rankData.searchDate || new Date().toISOString(),
    query: rankData.query || args.keyword,
    targetName: args.target || myPlace?.name || '',
    targetPlaceId: myPlace?.id ? String(myPlace.id) : (args.placeId || null),
    myRank: myPlace ? Number(myPlace.rank) : null,
    myStore: myPlace ? toSnapshotEntry(myPlace) : null,
    top5: rankingList.slice(0, 5).map(toSnapshotEntry),
  };

  const now = new Date();
  const nextRunAt = getNextMondayKst(now);
  const emailHashValue = hashEmail(args.email);
  const emailEncryptedValue = encryptAes256Cbc(args.email, encKey);
  const generatedId = `c${crypto.randomBytes(12).toString('hex')}`;
  const generatedToken = crypto.randomBytes(32).toString('hex');

  console.log('[2/3] PostgreSQL place_report_subscriptions 등록 중...');
  const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 10000 });
  let subId = generatedId;
  let unsubscribeToken = generatedToken;

  try {
    const upsertSql = `
      INSERT INTO "place_report_subscriptions" (
        "id", "email_hash", "email_encrypted", "keyword", "target_name", "target_place_id",
        "status", "unsubscribe_token", "last_rank", "last_snapshot", "initial_sent_at",
        "weekly_sent_count", "max_weekly_count", "next_run_at", "consecutive_failures",
        "created_at", "updated_at"
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9::jsonb, $10, 0, 12, $11, 0, NOW(), NOW())
      ON CONFLICT ("email_hash", "keyword", "target_name") DO UPDATE SET
        "email_encrypted" = EXCLUDED."email_encrypted",
        "target_place_id" = COALESCE(EXCLUDED."target_place_id", "place_report_subscriptions"."target_place_id"),
        "status" = 'ACTIVE',
        "last_rank" = EXCLUDED."last_rank",
        "last_snapshot" = EXCLUDED."last_snapshot",
        "initial_sent_at" = COALESCE("place_report_subscriptions"."initial_sent_at", EXCLUDED."initial_sent_at"),
        "next_run_at" = EXCLUDED."next_run_at",
        "consecutive_failures" = 0,
        "unsubscribed_at" = NULL,
        "updated_at" = NOW()
      RETURNING "id", "unsubscribe_token";
    `;

    const res = await pool.query(upsertSql, [
      generatedId,
      emailHashValue,
      emailEncryptedValue,
      snapshot.query,
      snapshot.targetName,
      snapshot.targetPlaceId,
      generatedToken,
      snapshot.myRank,
      JSON.stringify(snapshot),
      args.skipInitialEmail ? now : null,
      nextRunAt,
    ]);
    subId = res.rows[0].id;
    unsubscribeToken = res.rows[0].unsubscribe_token;
  } finally {
    await pool.end();
  }

  console.log(`✅ 구독 등록 완료 (ID: ${subId}, 다음 주간 발송: ${nextRunAt.toISOString()})`);

  if (args.skipInitialEmail) {
    console.log('[3/3] --skip-initial-email 옵션으로 1차 메일 발송을 건너뛰었습니다.');
    return;
  }

  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  if (!resendKey) {
    console.log('⚠️ RESEND_API_KEY 미설정으로 1차 메일 발송을 생략했습니다.');
    return;
  }

  const fromAddress = (process.env.REPORT_FROM_EMAIL || 'PostSync 리포트 <support@postsyncapp.com>').trim();
  const unsubscribeUrl = `${siteUrl}/api/reports/unsubscribe?token=${unsubscribeToken}`;
  const rowsHtml = snapshot.top5
    .map(
      (r) =>
        `<tr><td>${r.rank}위</td><td>${escapeHtml(r.name)}</td><td>${r.visitorReviews ?? '미집계'}</td><td>${r.blogReviews ?? '미집계'}</td><td>${escapeHtml(r.saveCountText)}</td><td>${r.hasBooking ? 'ON' : 'OFF'}/${r.hasCoupon ? 'ON' : 'OFF'}</td></tr>`
    )
    .join('');

  const resendRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromAddress,
      to: [args.email],
      subject: `[PostSync] ${snapshot.query}${snapshot.targetName ? ` · ${snapshot.targetName}` : ''} 네이버 플레이스 1~5위 비교 리포트`,
      headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;line-height:1.6;"><h2>[${escapeHtml(snapshot.query)}] ${escapeHtml(snapshot.targetName || '상권')} 1~5위 비교 리포트</h2><p>현재 순위: <strong>${snapshot.myRank ? `${snapshot.myRank}위` : '20위권 밖'}</strong></p><table border="1" cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;font-size:13px;"><tr><th>순위</th><th>매장명</th><th>영수증</th><th>블로그</th><th>저장</th><th>예약/쿠폰</th></tr>${rowsHtml}</table><p style="margin-top:16px;font-size:12px;color:#64748b;">발신 전용 자동 리포트 · <a href="${escapeHtml(unsubscribeUrl)}">주간 리포트 수신거부</a></p></div>`,
    }),
  });

  if (!resendRes.ok) {
    const txt = await resendRes.text();
    throw new Error(`Resend 발송 실패: HTTP ${resendRes.status} ${txt}`);
  }

  const updatePool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 10000 });
  try {
    await updatePool.query(
      'UPDATE "place_report_subscriptions" SET "initial_sent_at" = NOW(), "updated_at" = NOW() WHERE "id" = $1',
      [subId]
    );
  } finally {
    await updatePool.end();
  }
  console.log('[3/3] ✅ 1차 비교 리포트 Resend 발송 및 initial_sent_at 갱신 완료');
}

main().catch((err) => {
  console.error('❌ 백필 스크립트 오류:', err.message);
  process.exit(1);
});
