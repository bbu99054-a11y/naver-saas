/**
 * PostSync 주 2회 통합 운영 라이브 헬스체크 · 리드/구독 DB 집계 · 오픈 PR 조회 스크립트
 *
 * 사용법:
 *   node scripts/run_ops_healthcheck.js
 *
 * 출력:
 *   src/data/ops-health-latest.json (gitignore 대상 런타임 스냅샷)
 */

const fs = require("fs");
const path = require("path");
const { initRuntime, getKstYmd } = require("./lib/common");

const ROOT_DIR = path.resolve(__dirname, "..");
initRuntime(ROOT_DIR);

const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "https://www.postsyncapp.com").replace(/\/+$/, "");
const OUTPUT_PATH = path.resolve(ROOT_DIR, "src/data/ops-health-latest.json");
const GITHUB_OWNER = "bbu99054-a11y";
const GITHUB_REPO = "naver-saas";

const LIVE_CHECK_PATHS = [
  "/",
  "/place",
  "/utm",
  "/reply",
  "/adcheck",
  "/blog",
  "/robots.txt",
  "/sitemap.xml",
  "/rss.xml",
  "/9b4f8c2a1e7d4506a93c2f81e4b6d0c3.txt",
];

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      ...options,
      redirect: "follow",
      signal: controller.signal,
    });
    return {
      res,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkLivePages() {
  const results = [];
  for (const relPath of LIVE_CHECK_PATHS) {
    const url = `${SITE_URL}${relPath}`;
    try {
      const { res, latencyMs } = await fetchWithTimeout(url, {
        method: "GET",
        headers: { "User-Agent": "PostSync-Ops-Healthcheck/1.0" },
      });
      // consume body lightly to release socket
      await res.arrayBuffer().catch(() => {});
      results.push({
        path: relPath,
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        latencyMs,
      });
    } catch (err) {
      results.push({
        path: relPath,
        status: 0,
        ok: false,
        latencyMs: 0,
        error: err.message,
      });
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  return {
    total: results.length,
    okCount,
    failedCount: failed.length,
    failed,
    items: results,
  };
}

async function checkDbKeepalivePing() {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) {
    return {
      ok: false,
      skipped: true,
      error: "CRON_SECRET 환경변수가 설정되지 않았습니다.",
    };
  }

  const url = `${SITE_URL}/api/cron/weekly-place-report?ping=1`;
  try {
    const { res, latencyMs } = await fetchWithTimeout(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cronSecret}`,
        "User-Agent": "PostSync-Ops-Healthcheck/1.0",
      },
    });
    const body = await res.json().catch(() => ({}));
    return {
      ok: Boolean(res.ok && body.ok && body.db === "alive"),
      status: res.status,
      db: body.db || null,
      latencyMs,
      error: res.ok && body.ok ? null : body.error || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      db: null,
      latencyMs: 0,
      error: err.message,
    };
  }
}

async function checkPlaceRankApiSmoke() {
  const testQuery = "성수동 카페";
  const url = `${SITE_URL}/api/place/rank?query=${encodeURIComponent(testQuery)}`;
  try {
    const { res, latencyMs } = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          Referer: `${SITE_URL}/place`,
          Origin: SITE_URL,
          "User-Agent": "PostSync-Ops-Healthcheck/1.0",
        },
      },
      25000
    );
    const body = await res.json().catch(() => ({}));
    const listCount = Array.isArray(body.rankingList) ? body.rankingList.length : 0;
    const ok = Boolean(res.ok && body.success === true && listCount > 0);
    return {
      ok,
      status: res.status,
      query: testQuery,
      resultCount: listCount,
      latencyMs,
      error: ok ? null : body.error || `HTTP ${res.status} (results=${listCount})`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      query: testQuery,
      resultCount: 0,
      latencyMs: 0,
      error: err.message,
    };
  }
}

async function fetchLeadAndSubscriptionSummary() {
  const connectionString = (process.env.DATABASE_URL || process.env.DIRECT_URL || "").trim();
  if (!connectionString) {
    return {
      ok: false,
      skipped: true,
      error: "DATABASE_URL 환경변수가 없습니다.",
    };
  }

  let Client;
  try {
    ({ Client } = require("pg"));
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      error: `pg 모듈 로드 실패: ${err.message}`,
    };
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000,
  });

  try {
    await client.connect();

    // 집계 쿼리만 실행 (이메일 · 휴대폰 번호 등 개인정보 원문은 조회하지 않음)
    const leadRes = await client.query(`
      SELECT
        COUNT(*) FILTER (
          WHERE "leadType" IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900')
        )::int AS waitlist_total,
        COUNT(*) FILTER (
          WHERE "leadType" IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900')
            AND "createdAt" >= NOW() - INTERVAL '7 days'
        )::int AS waitlist_7d,
        COUNT(*) FILTER (
          WHERE "leadType" IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900')
            AND "createdAt" >= NOW() - INTERVAL '30 days'
        )::int AS waitlist_30d,
        COUNT(*) FILTER (
          WHERE "leadType" IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900')
            AND status = 'NEW'
        )::int AS waitlist_new,
        MAX("createdAt") FILTER (
          WHERE "leadType" IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900')
        ) AS latest_waitlist_at,
        COUNT(*) FILTER (
          WHERE "leadType" = 'place_report_email'
            AND "createdAt" >= NOW() - INTERVAL '7 days'
        )::int AS email_report_leads_7d,
        COUNT(*) FILTER (
          WHERE "leadType" NOT IN ('kakao_daily_alert_waitlist', 'kakao_daily_alert_9900', 'place_report_email')
            AND "createdAt" >= NOW() - INTERVAL '7 days'
        )::int AS other_leads_7d,
        COUNT(*)::int AS total_leads
      FROM leads
    `);

    const subRes = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active_count,
        COUNT(*) FILTER (WHERE status = 'UNSUBSCRIBED')::int AS unsubscribed_count,
        COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_count,
        COUNT(*) FILTER (
          WHERE last_weekly_sent_at >= NOW() - INTERVAL '7 days'
        )::int AS weekly_sent_7d,
        COUNT(*) FILTER (
          WHERE status = 'ACTIVE' AND consecutive_failures > 0
        )::int AS failing_active_count,
        MAX(last_weekly_sent_at) AS latest_weekly_sent_at
      FROM place_report_subscriptions
    `);

    const l = leadRes.rows[0] || {};
    const s = subRes.rows[0] || {};

    return {
      ok: true,
      leads: {
        waitlist9900Total: Number(l.waitlist_total || 0),
        waitlist9900Last7d: Number(l.waitlist_7d || 0),
        waitlist9900Last30d: Number(l.waitlist_30d || 0),
        waitlist9900New: Number(l.waitlist_new || 0),
        latestWaitlistAt: l.latest_waitlist_at ? new Date(l.latest_waitlist_at).toISOString() : null,
        emailReportLeadsLast7d: Number(l.email_report_leads_7d || 0),
        otherLeadsLast7d: Number(l.other_leads_7d || 0),
        totalLeads: Number(l.total_leads || 0),
      },
      subscriptions: {
        activeCount: Number(s.active_count || 0),
        unsubscribedCount: Number(s.unsubscribed_count || 0),
        completedCount: Number(s.completed_count || 0),
        weeklySentLast7d: Number(s.weekly_sent_7d || 0),
        failingActiveCount: Number(s.failing_active_count || 0),
        latestWeeklySentAt: s.latest_weekly_sent_at
          ? new Date(s.latest_weekly_sent_at).toISOString()
          : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function checkOpenAutoPrs() {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) {
    return {
      githubTokenConfigured: false,
      checked: false,
      openAutoPrs: [],
      note: "GITHUB_TOKEN 미설정 (자동 PR 생성 비활성 상태)",
    };
  }

  try {
    const { res } = await fetchWithTimeout(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls?state=open&per_page=30`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "PostSync-Ops-Healthcheck/1.0",
        },
      }
    );

    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data)) {
      return {
        githubTokenConfigured: true,
        checked: false,
        openAutoPrs: [],
        error: `GitHub API 오류 (HTTP ${res.status}): ${data?.message || "Unknown"}`,
      };
    }

    const autoPrs = data
      .filter((pr) => String(pr.head?.ref || "").startsWith("auto/"))
      .map((pr) => ({
        number: pr.number,
        title: pr.title,
        branch: pr.head?.ref || "",
        url: pr.html_url,
        createdAt: pr.created_at,
      }));

    return {
      githubTokenConfigured: true,
      checked: true,
      openAutoPrs: autoPrs,
    };
  } catch (err) {
    return {
      githubTokenConfigured: true,
      checked: false,
      openAutoPrs: [],
      error: err.message,
    };
  }
}

async function main() {
  console.log(`[PostSync Healthcheck] Checking ${SITE_URL} ...`);

  const [pages, dbPing, placeRankApi, dbMetrics, githubPrs] = await Promise.all([
    checkLivePages(),
    checkDbKeepalivePing(),
    checkPlaceRankApiSmoke(),
    fetchLeadAndSubscriptionSummary(),
    checkOpenAutoPrs(),
  ]);

  const criticalAlerts = [];
  if (pages.failedCount > 0) {
    const failedPaths = pages.failed.map((f) => `${f.path}(${f.status || "ERR"})`).join(", ");
    criticalAlerts.push(`라이브 페이지 응답 이상: ${failedPaths}`);
  }
  if (!dbPing.ok && !dbPing.skipped) {
    criticalAlerts.push(`Supabase DB 핑 실패: ${dbPing.error}`);
  }
  if (!placeRankApi.ok) {
    criticalAlerts.push(`플레이스 순위 API 스모크 체크 실패: ${placeRankApi.error}`);
  }
  if (dbMetrics.ok && dbMetrics.subscriptions.failingActiveCount > 0) {
    criticalAlerts.push(
      `주간 이메일 리포트 연속 발송 실패 구독자 ${dbMetrics.subscriptions.failingActiveCount}건`
    );
  }

  const report = {
    checkedAt: new Date().toISOString(),
    kstDate: getKstYmd(),
    siteUrl: SITE_URL,
    overallOk: criticalAlerts.length === 0,
    criticalAlerts,
    pages,
    dbPing,
    placeRankApi,
    dbMetrics,
    githubPrs,
  };

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(report, null, 2), "utf8");

  console.log(
    JSON.stringify(
      {
        overallOk: report.overallOk,
        criticalAlerts: report.criticalAlerts,
        pagesOk: `${pages.okCount}/${pages.total}`,
        dbPingOk: dbPing.ok,
        placeRankApiOk: placeRankApi.ok,
        placeRankResults: placeRankApi.resultCount,
        waitlist9900Total: dbMetrics.ok ? dbMetrics.leads.waitlist9900Total : null,
        waitlist9900Last7d: dbMetrics.ok ? dbMetrics.leads.waitlist9900Last7d : null,
        activeWeeklySubs: dbMetrics.ok ? dbMetrics.subscriptions.activeCount : null,
        githubTokenConfigured: githubPrs.githubTokenConfigured,
        openAutoPrCount: githubPrs.openAutoPrs.length,
        outputPath: OUTPUT_PATH,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[PostSync Healthcheck Fatal]:", err);
  process.exit(1);
});
