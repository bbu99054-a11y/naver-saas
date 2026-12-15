/**
 * PostSync 운영 지표(ops_daily_metrics) · 수정 이력 및 14일 성적표(ops_change_logs) Supabase DB 헬퍼
 *
 * 원칙:
 * - 모든 함수는 pg 직접 연결(DATABASE_URL || DIRECT_URL)을 사용합니다.
 * - DB 장애 시 상위 운영 브리핑/PR 생성이 멈추지 않도록 호출부에서 안전 폴백할 수 있는 결과 객체를 반환합니다.
 */

const crypto = require("crypto");
const { getKstYmd, daysBetweenYmd } = require("./common");

function generateId(prefix = "ops") {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
}

function getConnectionString() {
  return (process.env.DATABASE_URL || process.env.DIRECT_URL || "").trim();
}

async function withOpsDb(fn) {
  const connectionString = getConnectionString();
  if (!connectionString) {
    return { ok: false, skipped: true, error: "DATABASE_URL 환경변수가 설정되지 않았습니다." };
  }

  let Client;
  try {
    ({ Client } = require("pg"));
  } catch (err) {
    return { ok: false, skipped: true, error: `pg 모듈 로드 실패: ${err.message}` };
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000,
  });

  try {
    await client.connect();
    return await fn(client);
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    await client.end().catch(() => {});
  }
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function nullableNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatDeltaPct(before, after) {
  const b = Number(before || 0);
  const a = Number(after || 0);
  if (b === 0) return a > 0 ? "+100%" : "0%";
  const pct = Math.round(((a - b) / b) * 1000) / 10;
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function toCompactBaseline(rowOrPayload) {
  if (!rowOrPayload) return null;
  return {
    metricDate: rowOrPayload.metricDate || rowOrPayload.metric_date || getKstYmd(),
    ga4Users7d: num(rowOrPayload.ga4Users7d ?? rowOrPayload.ga4_users_7d),
    ga4Views7d: num(rowOrPayload.ga4Views7d ?? rowOrPayload.ga4_views_7d),
    placeSearch7d: num(rowOrPayload.placeSearch7d ?? rowOrPayload.place_search_7d),
    placeSearchUsers7d: num(rowOrPayload.placeSearchUsers7d ?? rowOrPayload.place_search_users_7d),
    placeResultCta7d: num(rowOrPayload.placeResultCta7d ?? rowOrPayload.place_result_cta_7d),
    generateLead7d: num(rowOrPayload.generateLead7d ?? rowOrPayload.generate_lead_7d),
    leadConversionPct: num(rowOrPayload.leadConversionPct ?? rowOrPayload.lead_conversion_pct),
    gscImpressions7d: num(rowOrPayload.gscImpressions7d ?? rowOrPayload.gsc_impressions_7d),
    gscClicks7d: num(rowOrPayload.gscClicks7d ?? rowOrPayload.gsc_clicks_7d),
    naverImpressions30d: nullableNum(rowOrPayload.naverImpressions30d ?? rowOrPayload.naver_impressions_30d),
    naverClicks30d: nullableNum(rowOrPayload.naverClicks30d ?? rowOrPayload.naver_clicks_30d),
    naverCtrPct: nullableNum(rowOrPayload.naverCtrPct ?? rowOrPayload.naver_ctr_pct),
    naverIndexedPages: nullableNum(rowOrPayload.naverIndexedPages ?? rowOrPayload.naver_indexed_pages),
    waitlist9900Total: num(rowOrPayload.waitlist9900Total ?? rowOrPayload.waitlist_9900_total),
    activeWeeklySubs: num(rowOrPayload.activeWeeklySubs ?? rowOrPayload.active_weekly_subs),
    backlinksCompleted: num(rowOrPayload.backlinksCompleted ?? rowOrPayload.backlinks_completed),
  };
}

function buildOutcomeSummary(baseline, current) {
  const b = toCompactBaseline(baseline) || {};
  const c = toCompactBaseline(current) || {};
  const parts = [];

  parts.push(`방문 ${b.ga4Users7d ?? 0}➔${c.ga4Users7d ?? 0}명(${formatDeltaPct(b.ga4Users7d, c.ga4Users7d)})`);
  if ((b.placeSearchUsers7d || 0) > 0 || (c.placeSearchUsers7d || 0) > 0) {
    parts.push(`전환율 ${b.leadConversionPct ?? 0}%➔${c.leadConversionPct ?? 0}%`);
  }
  parts.push(`구글노출 ${b.gscImpressions7d ?? 0}➔${c.gscImpressions7d ?? 0}회(${formatDeltaPct(b.gscImpressions7d, c.gscImpressions7d)})`);
  if (b.naverIndexedPages !== null && c.naverIndexedPages !== null) {
    parts.push(`네이버색인 ${b.naverIndexedPages}➔${c.naverIndexedPages}개`);
  }
  if (b.naverClicks30d !== null && c.naverClicks30d !== null) {
    parts.push(`네이버클릭 ${b.naverClicks30d}➔${c.naverClicks30d}건`);
  }
  parts.push(`주간구독 ${b.activeWeeklySubs ?? 0}➔${c.activeWeeklySubs ?? 0}명 · 대기 ${b.waitlist9900Total ?? 0}➔${c.waitlist9900Total ?? 0}건`);

  return parts.join(" · ");
}

async function upsertDailyMetric(payload) {
  return withOpsDb(async (client) => {
    const metricDate = String(payload.metricDate || getKstYmd()).slice(0, 10);
    const id = generateId("odm");

    const res = await client.query(
      `
      INSERT INTO ops_daily_metrics (
        id, metric_date,
        ga4_users_7d, ga4_views_7d, ga4_avg_duration_sec,
        place_search_7d, place_search_users_7d, place_result_cta_7d,
        place_store_select_7d, place_share_action_7d, waitlist_submit_7d,
        generate_lead_7d, lead_conversion_pct,
        gsc_impressions_7d, gsc_clicks_7d, gsc_top_queries,
        naver_impressions_30d, naver_clicks_30d, naver_ctr_pct,
        naver_indexed_pages, naver_crawl_restricted, naver_seo_warnings, naver_snapshot_date,
        waitlist_9900_total, waitlist_9900_last_7d, active_weekly_subs, weekly_sent_last_7d,
        backlinks_completed, monetization_phase, overall_ok, raw_snapshot,
        created_at, updated_at
      ) VALUES (
        $1, $2,
        $3, $4, $5,
        $6, $7, $8,
        $9, $10, $11,
        $12, $13,
        $14, $15, $16::jsonb,
        $17, $18, $19,
        $20, $21, $22, $23,
        $24, $25, $26, $27,
        $28, $29, $30, $31::jsonb,
        NOW(), NOW()
      )
      ON CONFLICT (metric_date) DO UPDATE SET
        ga4_users_7d = EXCLUDED.ga4_users_7d,
        ga4_views_7d = EXCLUDED.ga4_views_7d,
        ga4_avg_duration_sec = EXCLUDED.ga4_avg_duration_sec,
        place_search_7d = EXCLUDED.place_search_7d,
        place_search_users_7d = EXCLUDED.place_search_users_7d,
        place_result_cta_7d = EXCLUDED.place_result_cta_7d,
        place_store_select_7d = EXCLUDED.place_store_select_7d,
        place_share_action_7d = EXCLUDED.place_share_action_7d,
        waitlist_submit_7d = EXCLUDED.waitlist_submit_7d,
        generate_lead_7d = EXCLUDED.generate_lead_7d,
        lead_conversion_pct = EXCLUDED.lead_conversion_pct,
        gsc_impressions_7d = EXCLUDED.gsc_impressions_7d,
        gsc_clicks_7d = EXCLUDED.gsc_clicks_7d,
        gsc_top_queries = EXCLUDED.gsc_top_queries,
        naver_impressions_30d = EXCLUDED.naver_impressions_30d,
        naver_clicks_30d = EXCLUDED.naver_clicks_30d,
        naver_ctr_pct = EXCLUDED.naver_ctr_pct,
        naver_indexed_pages = EXCLUDED.naver_indexed_pages,
        naver_crawl_restricted = EXCLUDED.naver_crawl_restricted,
        naver_seo_warnings = EXCLUDED.naver_seo_warnings,
        naver_snapshot_date = EXCLUDED.naver_snapshot_date,
        waitlist_9900_total = EXCLUDED.waitlist_9900_total,
        waitlist_9900_last_7d = EXCLUDED.waitlist_9900_last_7d,
        active_weekly_subs = EXCLUDED.active_weekly_subs,
        weekly_sent_last_7d = EXCLUDED.weekly_sent_last_7d,
        backlinks_completed = EXCLUDED.backlinks_completed,
        monetization_phase = EXCLUDED.monetization_phase,
        overall_ok = EXCLUDED.overall_ok,
        raw_snapshot = EXCLUDED.raw_snapshot,
        updated_at = NOW()
      RETURNING id, metric_date
      `,
      [
        id,
        metricDate,
        num(payload.ga4Users7d),
        num(payload.ga4Views7d),
        num(payload.ga4AvgDurationSec),
        num(payload.placeSearch7d),
        num(payload.placeSearchUsers7d),
        num(payload.placeResultCta7d),
        num(payload.placeStoreSelect7d),
        num(payload.placeShareAction7d),
        num(payload.waitlistSubmit7d),
        num(payload.generateLead7d),
        num(payload.leadConversionPct),
        num(payload.gscImpressions7d),
        num(payload.gscClicks7d),
        JSON.stringify(payload.gscTopQueries || []),
        nullableNum(payload.naverImpressions30d),
        nullableNum(payload.naverClicks30d),
        nullableNum(payload.naverCtrPct),
        nullableNum(payload.naverIndexedPages),
        nullableNum(payload.naverCrawlRestricted),
        nullableNum(payload.naverSeoWarnings),
        payload.naverSnapshotDate || null,
        num(payload.waitlist9900Total),
        num(payload.waitlist9900Last7d),
        num(payload.activeWeeklySubs),
        num(payload.weeklySentLast7d),
        num(payload.backlinksCompleted),
        payload.monetizationPhase || null,
        payload.overallOk !== false,
        JSON.stringify(payload.rawSnapshot || null),
      ]
    );

    const countRes = await client.query("SELECT COUNT(*)::int AS cnt FROM ops_daily_metrics");
    return {
      ok: true,
      id: res.rows[0]?.id,
      metricDate: res.rows[0]?.metric_date,
      totalDays: Number(countRes.rows[0]?.cnt || 1),
    };
  });
}

async function recordChangeLog(entry) {
  return withOpsDb(async (client) => {
    const changeDate = String(entry.changeDate || getKstYmd()).slice(0, 10);
    const category = String(entry.category || "SEO").toUpperCase().slice(0, 30);
    const caseCode = entry.caseCode ? String(entry.caseCode).slice(0, 40) : null;
    const title = String(entry.title || "운영 개선").slice(0, 200);
    const summary = String(entry.summary || title).slice(0, 2000);
    const targetPath = entry.targetPath ? String(entry.targetPath).slice(0, 200) : null;
    const filesChanged = Array.isArray(entry.filesChanged)
      ? entry.filesChanged.map((f) => String(f).trim()).filter(Boolean)
      : [];
    const gitCommit = entry.gitCommit ? String(entry.gitCommit).trim().slice(0, 40) : null;
    const prUrl = entry.prUrl ? String(entry.prUrl).trim().slice(0, 300) : null;
    const status = String(entry.status || (prUrl ? "PR_OPEN" : "DEPLOYED")).toUpperCase().slice(0, 20);

    let baseline = entry.baselineMetrics ? toCompactBaseline(entry.baselineMetrics) : null;
    if (!baseline) {
      const latestMetricRes = await client.query(
        "SELECT * FROM ops_daily_metrics ORDER BY metric_date DESC LIMIT 1"
      );
      if (latestMetricRes.rows[0]) {
        baseline = toCompactBaseline(latestMetricRes.rows[0]);
      }
    }

    // 중복 기록 방지: 동일 pr_url 또는 동일 git_commit + change_date가 있으면 업데이트
    let existingId = null;
    if (prUrl) {
      const ex = await client.query("SELECT id FROM ops_change_logs WHERE pr_url = $1 LIMIT 1", [prUrl]);
      existingId = ex.rows[0]?.id || null;
    } else if (gitCommit) {
      const ex = await client.query(
        "SELECT id FROM ops_change_logs WHERE git_commit = $1 AND change_date = $2 LIMIT 1",
        [gitCommit, changeDate]
      );
      existingId = ex.rows[0]?.id || null;
    }

    if (existingId) {
      const upd = await client.query(
        `
        UPDATE ops_change_logs
        SET category = $2,
            case_code = $3,
            title = $4,
            summary = $5,
            target_path = $6,
            files_changed = $7::text[],
            git_commit = COALESCE($8, git_commit),
            status = $9,
            baseline_metrics = COALESCE(baseline_metrics, $10::jsonb),
            updated_at = NOW()
        WHERE id = $1
        RETURNING id, change_date, status
        `,
        [
          existingId,
          category,
          caseCode,
          title,
          summary,
          targetPath,
          filesChanged,
          gitCommit,
          status,
          JSON.stringify(baseline),
        ]
      );
      return { ok: true, action: "updated", row: upd.rows[0] };
    }

    const id = generateId("ocl");
    const ins = await client.query(
      `
      INSERT INTO ops_change_logs (
        id, change_date, category, case_code, title, summary,
        target_path, files_changed, git_commit, pr_url, status,
        baseline_metrics, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8::text[], $9, $10, $11,
        $12::jsonb, NOW(), NOW()
      )
      RETURNING id, change_date, status
      `,
      [
        id,
        changeDate,
        category,
        caseCode,
        title,
        summary,
        targetPath,
        filesChanged,
        gitCommit,
        prUrl,
        status,
        JSON.stringify(baseline),
      ]
    );
    return { ok: true, action: "inserted", row: ins.rows[0] };
  });
}

async function syncOpenPrStatuses({ owner = "bbu99054-a11y", repo = "naver-saas", token = "" } = {}) {
  const ghToken = String(token || process.env.GITHUB_TOKEN || "").trim();
  if (!ghToken) return { ok: true, synced: 0, skipped: true };

  return withOpsDb(async (client) => {
    const openRows = await client.query(
      "SELECT id, pr_url, change_date FROM ops_change_logs WHERE status = 'PR_OPEN' AND pr_url IS NOT NULL"
    );
    let synced = 0;

    for (const row of openRows.rows) {
      const m = String(row.pr_url || "").match(/\/pull\/(\d+)/);
      if (!m) continue;
      const prNum = m[1];
      try {
        const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNum}`, {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "PostSync-Ops-DB/1.0",
          },
        });
        if (!res.ok) continue;
        const pr = await res.json();
        if (pr.merged_at) {
          const mergedKst = new Date(new Date(pr.merged_at).getTime() + 9 * 60 * 60 * 1000)
            .toISOString()
            .slice(0, 10);
          await client.query(
            `UPDATE ops_change_logs
             SET status = 'MERGED',
                 change_date = $2,
                 git_commit = COALESCE($3, git_commit),
                 updated_at = NOW()
             WHERE id = $1`,
            [row.id, mergedKst, pr.merge_commit_sha ? pr.merge_commit_sha.slice(0, 12) : null]
          );
          synced++;
        } else if (pr.state === "closed") {
          await client.query(
            `UPDATE ops_change_logs SET status = 'CLOSED', updated_at = NOW() WHERE id = $1`,
            [row.id]
          );
          synced++;
        }
      } catch {
        // 개별 PR 조회 실패 시 건너뜀
      }
    }

    return { ok: true, synced };
  });
}

async function evaluateMaturedChanges(currentMetrics, todayYmd = getKstYmd()) {
  return withOpsDb(async (client) => {
    const pendingRes = await client.query(
      `SELECT id, change_date, category, case_code, title, target_path, baseline_metrics
       FROM ops_change_logs
       WHERE status IN ('DEPLOYED', 'MERGED') AND evaluated_at IS NULL
       ORDER BY change_date ASC`
    );

    const evaluated = [];
    const compactCurrent = toCompactBaseline(currentMetrics);

    for (const row of pendingRes.rows) {
      const elapsed = daysBetweenYmd(row.change_date, todayYmd);
      if (!Number.isFinite(elapsed) || elapsed < 14) continue;

      let baseline = row.baseline_metrics;
      if (!baseline) {
        const nearestRes = await client.query(
          `SELECT * FROM ops_daily_metrics WHERE metric_date <= $1 ORDER BY metric_date DESC LIMIT 1`,
          [row.change_date]
        );
        baseline = nearestRes.rows[0] ? toCompactBaseline(nearestRes.rows[0]) : compactCurrent;
      }

      const outcomeSummary = buildOutcomeSummary(baseline, compactCurrent);
      await client.query(
        `UPDATE ops_change_logs
         SET baseline_metrics = COALESCE(baseline_metrics, $2::jsonb),
             outcome_14d_metrics = $3::jsonb,
             outcome_summary = $4,
             evaluated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [row.id, JSON.stringify(baseline), JSON.stringify(compactCurrent), outcomeSummary]
      );

      evaluated.push({
        id: row.id,
        changeDate: row.change_date,
        category: row.category,
        caseCode: row.case_code,
        title: row.title,
        targetPath: row.target_path,
        elapsedDays: elapsed,
        outcomeSummary,
      });
    }

    return { ok: true, evaluated };
  });
}

async function getRecentOpsContext({ metricsLimit = 10, changesLimit = 12 } = {}) {
  return withOpsDb(async (client) => {
    const mRes = await client.query(
      `SELECT metric_date, ga4_users_7d, ga4_views_7d, place_search_7d, place_search_users_7d,
              place_result_cta_7d, place_store_select_7d, place_share_action_7d,
              waitlist_submit_7d, generate_lead_7d, lead_conversion_pct,
              gsc_impressions_7d, gsc_clicks_7d,
              naver_impressions_30d, naver_clicks_30d, naver_ctr_pct, naver_indexed_pages,
              waitlist_9900_total, active_weekly_subs, backlinks_completed, monetization_phase, overall_ok
       FROM ops_daily_metrics
       ORDER BY metric_date DESC
       LIMIT $1`,
      [metricsLimit]
    );
    const cRes = await client.query(
      `SELECT id, change_date, category, case_code, title, summary, target_path,
              files_changed, git_commit, pr_url, status,
              outcome_summary, evaluated_at
       FROM ops_change_logs
       ORDER BY change_date DESC, created_at DESC
       LIMIT $1`,
      [changesLimit]
    );
    const totalMRes = await client.query("SELECT COUNT(*)::int AS cnt FROM ops_daily_metrics");

    return {
      ok: true,
      totalMetricDays: Number(totalMRes.rows[0]?.cnt || 0),
      metrics: mRes.rows,
      changes: cRes.rows,
    };
  });
}

module.exports = {
  withOpsDb,
  toCompactBaseline,
  buildOutcomeSummary,
  upsertDailyMetric,
  recordChangeLog,
  syncOpenPrStatuses,
  evaluateMaturedChanges,
  getRecentOpsContext,
};
