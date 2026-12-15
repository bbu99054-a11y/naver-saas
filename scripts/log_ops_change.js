/**
 * PostSync 운영 수정 이력 기록 및 DB 날짜별 지표 · 14일 성적표 조회 CLI
 *
 * 사용법:
 *   1) 최근 지표 추이 및 수정 이력 조회:
 *      node scripts/log_ops_change.js --report
 *      node scripts/log_ops_change.js --report --json
 *
 *   2) 수동 수정/배포 이력 DB 기록:
 *      node scripts/log_ops_change.js \
 *        --title "/place 인라인 폼 전진 배치 · GA4 분리 · EXP-01 · 10대 업종 링크" \
 *        --category FUNNEL_UX \
 *        --case-code EXP-01 \
 *        --target-path "/place" \
 *        --files "public/place.html,public/place.css,src/app/api/leads/route.ts" \
 *        --commit "01ec5bf" \
 *        --status DEPLOYED \
 *        --summary "상세 요약"
 */

const path = require("path");
const { initRuntime, getKstYmd, daysBetweenYmd } = require("./lib/common");
const { recordChangeLog, getRecentOpsContext } = require("./lib/opsDb");

const ROOT_DIR = path.resolve(__dirname, "..");
initRuntime(ROOT_DIR);

function getArg(flag, defaultVal = "") {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) {
    return process.argv[idx + 1];
  }
  return defaultVal;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

async function runReport(asJson) {
  const metricsLimit = Math.max(1, parseInt(getArg("--metrics-limit", "10"), 10) || 10);
  const changesLimit = Math.max(1, parseInt(getArg("--changes-limit", "12"), 10) || 12);
  const ctx = await getRecentOpsContext({ metricsLimit, changesLimit });
  if (!ctx.ok) {
    console.error(`[opsDb Error] ${ctx.error}`);
    process.exit(1);
  }

  if (asJson) {
    console.log(JSON.stringify(ctx, null, 2));
    return;
  }

  const todayYmd = getKstYmd();
  console.log(`=== PostSync DB 운영 지표 추이 (누적 ${ctx.totalMetricDays}일 · 최근 ${ctx.metrics.length}건) ===`);
  if (ctx.metrics.length === 0) {
    console.log("  (저장된 지표 없음)");
  } else {
    for (const m of ctx.metrics) {
      console.log(
        `  [${m.metric_date}] 방문 ${m.ga4_users_7d}명(PV ${m.ga4_views_7d}) | 조회 ${m.place_search_7d}회(${m.place_search_users_7d}명) ➔ CTA ${m.place_result_cta_7d} ➔ 리드 ${m.generate_lead_7d}(전환 ${m.lead_conversion_pct}%) | 구글 ${m.gsc_impressions_7d}회/${m.gsc_clicks_7d}클릭 | 네이버 ${m.naver_impressions_30d ?? "-"}회/${m.naver_clicks_30d ?? "-"}클릭(색인 ${m.naver_indexed_pages ?? "-"}) | 구독 ${m.active_weekly_subs} · 대기 ${m.waitlist_9900_total} · BL ${m.backlinks_completed}/12`
      );
    }
  }

  console.log(`\n=== PostSync DB 수정 이력 · 14일 성적표 (최근 ${ctx.changes.length}건) ===`);
  if (ctx.changes.length === 0) {
    console.log("  (기록된 수정 이력 없음)");
  } else {
    for (const c of ctx.changes) {
      const elapsed = daysBetweenYmd(c.change_date, todayYmd);
      const evalLabel = c.outcome_summary
        ? `✅ 14일 성적표: ${c.outcome_summary}`
        : c.status === "PR_OPEN"
          ? "⏳ PR 결재 대기 중"
          : c.status === "CLOSED"
            ? "⛔ PR 미반영 종료"
            : `🕒 14일 채점 대기 (${Math.max(0, elapsed)}/14일 경과)`;
      console.log(
        `  [${c.change_date}] [${c.status}] [${c.category}${c.case_code ? `/${c.case_code}` : ""}] ${c.title}`
      );
      if (c.target_path || c.git_commit || c.pr_url) {
        console.log(
          `    ↳ 대상: ${c.target_path || "-"} | 커밋: ${c.git_commit || "-"} | PR: ${c.pr_url || "-"}`
        );
      }
      console.log(`    ↳ ${evalLabel}`);
    }
  }
}

async function main() {
  if (hasFlag("--report") || hasFlag("--history")) {
    await runReport(hasFlag("--json"));
    return;
  }

  const title = getArg("--title").trim();
  if (!title) {
    console.error(
      '사용법: node scripts/log_ops_change.js --report  또는  --title "<제목>" --category "<분류>" --summary "<요약>" [--files "a,b"] [--commit "<sha>"] [--status DEPLOYED]'
    );
    process.exit(1);
  }

  const filesRaw = getArg("--files", "");
  const filesChanged = filesRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const res = await recordChangeLog({
    changeDate: getArg("--date", getKstYmd()),
    category: getArg("--category", "SEO"),
    caseCode: getArg("--case-code", "") || null,
    title,
    summary: getArg("--summary", title),
    targetPath: getArg("--target-path", "") || null,
    filesChanged,
    gitCommit: getArg("--commit", "") || null,
    prUrl: getArg("--pr-url", "") || null,
    status: getArg("--status", "DEPLOYED"),
  });

  if (!res.ok) {
    console.error(`[log_ops_change Error] ${res.error}`);
    process.exit(1);
  }
  console.log(`OPS_CHANGE_LOG_${res.action.toUpperCase()} id=${res.row?.id} date=${res.row?.change_date} status=${res.row?.status}`);
}

main().catch((err) => {
  console.error("[log_ops_change Exception]:", err.message);
  process.exit(1);
});
