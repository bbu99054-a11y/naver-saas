/**
 * PostSync 주 2회(월 · 목) 통합 운영 브리핑 및 PR 결재 알림 발송 스크립트
 *
 * 사용법:
 *   node scripts/send_ops_briefing.js
 *   node scripts/send_ops_briefing.js --dry-run
 *   node scripts/send_ops_briefing.js --save-metrics-only
 *   node scripts/send_ops_briefing.js --pr-url "https://github.com/..." --action-summary "개선 요약"
 *   node scripts/send_ops_briefing.js --note "네이버 서치어드바이저 재로그인 필요"
 *   node scripts/send_ops_briefing.js --note-file "src/data/ops-note.txt"
 */

const fs = require("fs");
const path = require("path");
const {
  initRuntime,
  createGoogleAuth,
  escapeHtml,
  getKstDate,
  getKstYmd,
  daysBetweenYmd,
  sendTelegramMessage,
} = require("./lib/common");
const {
  upsertDailyMetric,
  syncOpenPrStatuses,
  evaluateMaturedChanges,
  getRecentOpsContext,
} = require("./lib/opsDb");

const ROOT_DIR = path.resolve(__dirname, "..");
initRuntime(ROOT_DIR);

const HEALTH_PATH = path.resolve(ROOT_DIR, "src/data/ops-health-latest.json");
const NAVER_PATH = path.resolve(ROOT_DIR, "src/data/naver-latest.json");
const PENDING_ACTION_PATH = path.resolve(ROOT_DIR, "src/data/pending-seo-action.json");
const BACKLINKS_PATH = path.resolve(ROOT_DIR, "src/data/backlinks.json");
const MONETIZATION_PATH = path.resolve(ROOT_DIR, "src/data/monetization-roadmap.json");
const OPS_STATE_PATH = path.resolve(ROOT_DIR, "src/data/ops-state.json");
const LAST_MSG_PATH = path.resolve(ROOT_DIR, "src/data/last-ops-message.txt");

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

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function formatDuration(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds || 0)));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return mins === 0 ? `${rem}초` : `${mins}분 ${rem}초`;
}

function formatPctChange(current, previous) {
  const cur = Number(current || 0);
  const prev = Number(previous || 0);
  if (prev === 0) return cur > 0 ? "+100%" : "0%";
  const pct = Math.round(((cur - prev) / prev) * 1000) / 10;
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function getKstWeekdayLabel() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  return days[kst.getUTCDay()] || "";
}

async function fetchWeeklyGa4AndGsc() {
  const { google } = require("googleapis");
  const propertyId = process.env.GA4_PROPERTY_ID || "546100897";
  const siteUrl = process.env.GOOGLE_SEARCH_CONSOLE_SITE_URL || "https://www.postsyncapp.com/";

  const auth = createGoogleAuth(google, ROOT_DIR);
  const authClient = await auth.getClient();
  const analyticsdata = google.analyticsdata({ version: "v1beta", auth: authClient });
  const searchconsole = google.searchconsole({ version: "v1", auth: authClient });

  // 1) GA4: 최근 7일(7daysAgo~yesterday) vs 직전 7일(14daysAgo~8daysAgo)
  const ga4 = {
    ok: false,
    usersCur: 0,
    usersPrev: 0,
    viewsCur: 0,
    viewsPrev: 0,
    avgDurationCur: 0,
    funnel7d: {
      place_search: 0,
      place_result_cta_click: 0,
      place_store_select: 0,
      place_share_action: 0,
      submit_waitlist: 0,
      generate_lead: 0,
    },
    funnelUsers7d: {
      place_search: 0,
      place_result_cta_click: 0,
      submit_waitlist: 0,
      generate_lead: 0,
    },
    leadConversionPct: 0,
    error: null,
  };

  try {
    const overviewRes = await analyticsdata.properties.runReport({
      property: `properties/${propertyId}`,
      requestBody: {
        dateRanges: [
          { startDate: "7daysAgo", endDate: "yesterday", name: "cur7d" },
          { startDate: "14daysAgo", endDate: "8daysAgo", name: "prev7d" },
        ],
        metrics: [
          { name: "activeUsers" },
          { name: "screenPageViews" },
          { name: "averageSessionDuration" },
        ],
      },
    });

    const curRow =
      overviewRes.data.rows?.find((r) => r.dimensionValues?.[0]?.value === "cur7d")?.metricValues ||
      [];
    const prevRow =
      overviewRes.data.rows?.find((r) => r.dimensionValues?.[0]?.value === "prev7d")?.metricValues ||
      [];

    ga4.usersCur = parseInt(curRow[0]?.value || "0", 10);
    ga4.usersPrev = parseInt(prevRow[0]?.value || "0", 10);
    ga4.viewsCur = parseInt(curRow[1]?.value || "0", 10);
    ga4.viewsPrev = parseInt(prevRow[1]?.value || "0", 10);
    ga4.avgDurationCur = parseFloat(curRow[2]?.value || "0");

    const funnelRes = await analyticsdata.properties.runReport({
      property: `properties/${propertyId}`,
      requestBody: {
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
        dimensions: [{ name: "eventName" }],
        metrics: [{ name: "eventCount" }, { name: "totalUsers" }],
        dimensionFilter: {
          filter: {
            fieldName: "eventName",
            inListFilter: {
              values: [
                "place_search",
                "place_result_cta_click",
                "place_store_select",
                "place_share_action",
                "submit_waitlist",
                "generate_lead",
              ],
            },
          },
        },
        limit: "15",
      },
    });

    for (const row of funnelRes.data.rows || []) {
      const ev = row.dimensionValues?.[0]?.value;
      const cnt = parseInt(row.metricValues?.[0]?.value || "0", 10);
      const usr = parseInt(row.metricValues?.[1]?.value || "0", 10);
      if (ev && Object.prototype.hasOwnProperty.call(ga4.funnel7d, ev)) {
        ga4.funnel7d[ev] = cnt;
      }
      if (ev && Object.prototype.hasOwnProperty.call(ga4.funnelUsers7d, ev)) {
        ga4.funnelUsers7d[ev] = usr;
      }
    }
    ga4.leadConversionPct =
      ga4.funnelUsers7d.place_search > 0
        ? Math.round((ga4.funnelUsers7d.generate_lead / ga4.funnelUsers7d.place_search) * 1000) / 10
        : 0;
    ga4.ok = true;
  } catch (err) {
    ga4.error = err.message;
  }

  // 2) GSC: 확정 구간 7일(-9~-3) vs 직전 7일(-16~-10) (Lesson 03 & Lesson 10 준수)
  const gsc = {
    ok: false,
    impressionsCur: 0,
    impressionsPrev: 0,
    clicksCur: 0,
    clicksPrev: 0,
    topQueries: [],
    error: null,
  };

  try {
    const curStart = getKstYmd(-9);
    const curEnd = getKstYmd(-3);
    const prevStart = getKstYmd(-16);
    const prevEnd = getKstYmd(-10);

    const [curTotalRes, prevTotalRes, topQueryRes] = await Promise.all([
      searchconsole.searchanalytics.query({
        siteUrl,
        requestBody: { startDate: curStart, endDate: curEnd, dataState: "all" },
      }),
      searchconsole.searchanalytics.query({
        siteUrl,
        requestBody: { startDate: prevStart, endDate: prevEnd, dataState: "all" },
      }),
      searchconsole.searchanalytics.query({
        siteUrl,
        requestBody: {
          startDate: curStart,
          endDate: curEnd,
          dimensions: ["query"],
          dataState: "all",
          rowLimit: 100,
        },
      }),
    ]);

    const curAgg = curTotalRes.data.rows?.[0] || {};
    const prevAgg = prevTotalRes.data.rows?.[0] || {};
    gsc.impressionsCur = Math.round(Number(curAgg.impressions || 0));
    gsc.impressionsPrev = Math.round(Number(prevAgg.impressions || 0));
    gsc.clicksCur = Math.round(Number(curAgg.clicks || 0));
    gsc.clicksPrev = Math.round(Number(prevAgg.clicks || 0));

    gsc.topQueries = (topQueryRes.data.rows || [])
      .slice()
      .sort((a, b) => (b.impressions || 0) - (a.impressions || 0) || (b.clicks || 0) - (a.clicks || 0))
      .slice(0, 3)
      .map((r) => ({
        query: r.keys?.[0] || "",
        impressions: Math.round(Number(r.impressions || 0)),
        clicks: Math.round(Number(r.clicks || 0)),
        position: Math.round(Number(r.position || 0) * 10) / 10,
      }));
    gsc.ok = true;
  } catch (err) {
    gsc.error = err.message;
  }

  return { ga4, gsc };
}

function buildNaverSection(naver, todayYmd) {
  if (!naver || !naver.summary) {
    return "• 네이버 스냅샷 없음 (Chrome 서치어드바이저 로그인 점검 필요)";
  }

  const ageDays = daysBetweenYmd(naver.collectedAt || naver.crawlLastUpdated, todayYmd);
  const staleTag = Number.isFinite(ageDays) && ageDays > 7
    ? ` ⚠️ <b>${ageDays}일 경과 · Chrome 재로그인 필요</b>`
    : Number.isFinite(ageDays)
      ? ` (${ageDays}일 전 수집)`
      : "";

  const clicks = naver.summary.totalClicks ?? 0;
  const impressions = naver.summary.impressionsDisplay || naver.summary.totalImpressions || 0;
  const ctr = naver.summary.avgCtrPercent ?? 0;
  return `• 네이버(30일): 노출 <b>${escapeHtml(impressions)}</b> · 클릭 <b>${clicks}건</b> (CTR ${ctr}%)${staleTag}`;
}

function evaluateMonetizationStatus(roadmap, ga4, health) {
  if (!roadmap) return null;
  const phaseKey = roadmap.currentPhase || "PHASE_1_TRAFFIC_AND_LEAD_SCALING";
  const phaseDef = roadmap.phaseDefinitions?.[phaseKey] || {};
  const label = phaseDef.label || phaseKey;
  const waitlistTotal = health?.dbMetrics?.ok ? Number(health.dbMetrics.leads.waitlist9900Total || 0) : 0;
  const activeSubs = health?.dbMetrics?.ok ? Number(health.dbMetrics.subscriptions.activeCount || 0) : 0;
  const weeklyUsers = ga4?.ok ? Number(ga4.usersCur || 0) : 0;

  if (phaseKey === "PHASE_1_TRAFFIC_AND_LEAD_SCALING") {
    const t = phaseDef.advanceToPhase2Triggers || {
      waitlist9900TotalGte: 15,
      activeWeeklySubsGte: 25,
      weeklyUsersGte: 500,
    };
    const reached = [];
    if (waitlistTotal >= t.waitlist9900TotalGte) reached.push(`9,900원 대기 ${waitlistTotal}/${t.waitlist9900TotalGte}`);
    if (activeSubs >= t.activeWeeklySubsGte) reached.push(`주간구독 ${activeSubs}/${t.activeWeeklySubsGte}`);
    if (weeklyUsers >= t.weeklyUsersGte) reached.push(`주간방문 ${weeklyUsers}/${t.weeklyUsersGte}`);

    return {
      phaseKey,
      label,
      triggerReached: reached.length > 0,
      reachedReasons: reached,
      progressLine: `방문 <b>${weeklyUsers}/${t.weeklyUsersGte}</b> · 9,900원 대기 <b>${waitlistTotal}/${t.waitlist9900TotalGte}</b> · 주간구독 <b>${activeSubs}/${t.activeWeeklySubsGte}</b>`,
    };
  }

  return {
    phaseKey,
    label,
    triggerReached: false,
    reachedReasons: [],
    progressLine: phaseDef.billingPath || "운영 중",
  };
}

function evaluateBacklinkProgress(backlinks, prevOpsState, todayYmd) {
  if (!backlinks || !Array.isArray(backlinks.items)) return null;
  const items = backlinks.items;
  const total = items.length;
  const completed = items.filter((it) => it.status === "done").length;
  const skipped = items.filter((it) => it.status === "skipped").length;
  const todoItems = items.filter((it) => it.status === "todo");
  const targetGoal = Number(backlinks.summary?.targetGoal || 8);

  const lastSuggestedAt = prevOpsState?.lastBacklinkSuggestedAt || backlinks.policy?.lastSuggestedAt || null;
  const daysSinceSuggest = lastSuggestedAt ? daysBetweenYmd(lastSuggestedAt, todayYmd) : Infinity;
  const shouldSuggest =
    completed < targetGoal &&
    todoItems.length > 0 &&
    (!Number.isFinite(daysSinceSuggest) || daysSinceSuggest >= 14);

  return {
    total,
    completed,
    skipped,
    remaining: todoItems.length,
    targetGoal,
    nextItem: shouldSuggest ? todoItems[0] : null,
  };
}

function updateOpsState(summaryPayload, extraMeta = {}) {
  const prev = readJsonSafe(OPS_STATE_PATH) || {
    project: "postsyncapp.com",
    schedule: "Mon/Thu 09:00 Asia/Seoul",
    history: [],
  };

  const nextHistory = Array.isArray(prev.history) ? prev.history.slice(-29) : [];
  nextHistory.push(summaryPayload);

  const nextState = {
    project: "postsyncapp.com",
    schedule: "Mon/Thu 09:00 Asia/Seoul",
    lastRunAt: new Date().toISOString(),
    lastRunDateKst: summaryPayload.date,
    latestMetrics: summaryPayload.metrics,
    lastPrUrl: summaryPayload.prUrl || prev.lastPrUrl || null,
    lastBacklinkSuggestedAt:
      extraMeta.backlinkSuggestedDate || prev.lastBacklinkSuggestedAt || null,
    history: nextHistory,
  };

  fs.mkdirSync(path.dirname(OPS_STATE_PATH), { recursive: true });
  fs.writeFileSync(OPS_STATE_PATH, JSON.stringify(nextState, null, 2), "utf8");
}

async function main() {
  const dryRun = hasFlag("--dry-run");
  const saveMetricsOnly = hasFlag("--save-metrics-only");
  const prUrl = getArg("--pr-url").trim();
  const actionSummary = getArg("--action-summary").trim();
  const noteInline = getArg("--note").trim();
  const noteFile = getArg("--note-file").trim();
  const customAlert = getArg("--alert").trim();

  const noteFromFile =
    noteFile && fs.existsSync(path.resolve(ROOT_DIR, noteFile))
      ? fs.readFileSync(path.resolve(ROOT_DIR, noteFile), "utf8").trim()
      : "";
  const extraNote = [noteInline, noteFromFile].filter(Boolean).join("\n");

  const todayYmd = getKstYmd();
  const { hours, minutes } = getKstDate();
  const timeStr = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")} KST`;
  const weekday = getKstWeekdayLabel();

  const health = readJsonSafe(HEALTH_PATH);
  const naver = readJsonSafe(NAVER_PATH);
  const pending = readJsonSafe(PENDING_ACTION_PATH);
  const backlinks = readJsonSafe(BACKLINKS_PATH);
  const roadmap = readJsonSafe(MONETIZATION_PATH);
  const prevOpsState = readJsonSafe(OPS_STATE_PATH);
  const { ga4, gsc } = await fetchWeeklyGa4AndGsc();
  const monetizationStatus = evaluateMonetizationStatus(roadmap, ga4, health);
  const backlinkStatus = evaluateBacklinkProgress(backlinks, prevOpsState, todayYmd);

  // 긴급 경고 수집
  const alerts = [];
  if (customAlert) alerts.push(customAlert);
  if (health && Array.isArray(health.criticalAlerts)) {
    alerts.push(...health.criticalAlerts);
  }
  if (!ga4.ok) alerts.push(`GA4 조회 실패: ${ga4.error}`);
  if (!gsc.ok) alerts.push(`GSC 조회 실패: ${gsc.error}`);

  // DB 날짜별 지표 페이로드 조립 및 저장/14일 성적표 평가
  const dailyMetricPayload = {
    metricDate: todayYmd,
    ga4Users7d: ga4.usersCur,
    ga4Views7d: ga4.viewsCur,
    ga4AvgDurationSec: Math.round(Number(ga4.avgDurationCur || 0) * 10) / 10,
    placeSearch7d: ga4.funnel7d.place_search,
    placeSearchUsers7d: ga4.funnelUsers7d.place_search,
    placeResultCta7d: ga4.funnel7d.place_result_cta_click,
    placeStoreSelect7d: ga4.funnel7d.place_store_select,
    placeShareAction7d: ga4.funnel7d.place_share_action,
    waitlistSubmit7d: ga4.funnel7d.submit_waitlist,
    generateLead7d: ga4.funnel7d.generate_lead,
    leadConversionPct: ga4.leadConversionPct,
    gscImpressions7d: gsc.impressionsCur,
    gscClicks7d: gsc.clicksCur,
    gscTopQueries: gsc.topQueries,
    naverImpressions30d: naver?.summary?.totalImpressions ?? null,
    naverClicks30d: naver?.summary?.totalClicks ?? null,
    naverCtrPct: naver?.summary?.avgCtrPercent ?? null,
    naverIndexedPages: naver?.diagnosis?.indexed ?? null,
    naverCrawlRestricted: naver?.diagnosis?.crawlRestricted ?? null,
    naverSeoWarnings: naver?.diagnosis?.seoWarnings ?? null,
    naverSnapshotDate: naver?.exposeLastUpdated || (naver?.collectedAt ? String(naver.collectedAt).slice(0, 10) : null),
    waitlist9900Total: health?.dbMetrics?.ok ? health.dbMetrics.leads.waitlist9900Total : 0,
    waitlist9900Last7d: health?.dbMetrics?.ok ? health.dbMetrics.leads.waitlist9900Last7d : 0,
    activeWeeklySubs: health?.dbMetrics?.ok ? health.dbMetrics.subscriptions.activeCount : 0,
    weeklySentLast7d: health?.dbMetrics?.ok ? health.dbMetrics.subscriptions.weeklySentLast7d : 0,
    backlinksCompleted: backlinkStatus ? backlinkStatus.completed : 0,
    monetizationPhase: monetizationStatus ? monetizationStatus.phaseKey : null,
    overallOk: alerts.length === 0,
    rawSnapshot: {
      ga4,
      gsc,
      naverSummary: naver?.summary || null,
      naverDiagnosis: naver?.diagnosis || null,
      caseCode: pending?.selectedAction?.caseCode || "CASE_0",
    },
  };

  let dbSaveResult = null;
  let newlyEvaluatedChanges = [];
  let recentDbContext = null;

  if (!dryRun || saveMetricsOnly) {
    try {
      dbSaveResult = await upsertDailyMetric(dailyMetricPayload);
      await syncOpenPrStatuses();
      const evalRes = await evaluateMaturedChanges(dailyMetricPayload, todayYmd);
      if (evalRes?.ok && Array.isArray(evalRes.evaluated)) {
        newlyEvaluatedChanges = evalRes.evaluated;
      }
      recentDbContext = await getRecentOpsContext({ metricsLimit: 4, changesLimit: 6 });
    } catch (dbErr) {
      console.warn("[send_ops_briefing] opsDb 연동 경고 (브리핑은 정상 계속):", dbErr.message);
    }
  } else {
    try {
      recentDbContext = await getRecentOpsContext({ metricsLimit: 4, changesLimit: 6 });
    } catch {
      // dry-run DB 조회 실패 시 무시
    }
  }

  if (saveMetricsOnly) {
    console.log(
      JSON.stringify(
        {
          mode: "save-metrics-only",
          metricDate: todayYmd,
          dbSaveResult,
          newlyEvaluatedCount: newlyEvaluatedChanges.length,
          summary: {
            ga4Users7d: dailyMetricPayload.ga4Users7d,
            placeSearchUsers7d: dailyMetricPayload.placeSearchUsers7d,
            leadConversionPct: dailyMetricPayload.leadConversionPct,
            gscImpressions7d: dailyMetricPayload.gscImpressions7d,
            naverIndexedPages: dailyMetricPayload.naverIndexedPages,
            waitlist9900Total: dailyMetricPayload.waitlist9900Total,
            activeWeeklySubs: dailyMetricPayload.activeWeeklySubs,
            backlinksCompleted: dailyMetricPayload.backlinksCompleted,
          },
        },
        null,
        2
      )
    );
    return;
  }

  const lines = [];
  lines.push(`📊 <b>[PostSync 주 2회 운영·결재 리포트]</b>`);
  lines.push(`📅 ${todayYmd} (${weekday}) ${timeStr}`);

  if (alerts.length > 0) {
    lines.push("");
    lines.push(`🚨 <b>긴급 확인 필요 (${alerts.length}건)</b>`);
    for (const a of alerts) {
      lines.push(`• ${escapeHtml(a)}`);
    }
  }

  // 1. 핵심 지표 (7일 vs 직전 7일)
  lines.push("");
  lines.push(`1️⃣ <b>핵심 트래픽 · 전환 (최근 7일 vs 직전 7일)</b>`);
  if (ga4.ok) {
    lines.push(
      `• 방문자: <b>${ga4.usersCur}명</b> (${formatPctChange(ga4.usersCur, ga4.usersPrev)}) · PV: <b>${ga4.viewsCur}회</b> (${formatPctChange(ga4.viewsCur, ga4.viewsPrev)}) · 체류 <b>${formatDuration(ga4.avgDurationCur)}</b>`
    );
    lines.push(
      `• 퍼널: 조회 <b>${ga4.funnel7d.place_search}</b>(${ga4.funnelUsers7d.place_search}명) ➔ CTA <b>${ga4.funnel7d.place_result_cta_click}</b> ➔ 대기 <b>${ga4.funnel7d.submit_waitlist}</b> · 리드 <b>${ga4.funnel7d.generate_lead}</b> (조회자 전환 <b>${ga4.leadConversionPct}%</b>)`
    );
  } else {
    lines.push(`• GA4 지표 조회 실패`);
  }

  if (gsc.ok) {
    lines.push(
      `• 구글(확정 7일): 노출 <b>${gsc.impressionsCur}회</b> (${formatPctChange(gsc.impressionsCur, gsc.impressionsPrev)}) · 클릭 <b>${gsc.clicksCur}건</b> (${formatPctChange(gsc.clicksCur, gsc.clicksPrev)})`
    );
    if (gsc.topQueries.length > 0) {
      const topQStr = gsc.topQueries
        .map((q) => `<code>${escapeHtml(q.query)}</code>(${q.impressions}회/${q.position}위)`)
        .join(", ");
      lines.push(`• 상위 검색어: ${topQStr}`);
    }
  } else {
    lines.push(`• 구글 GSC 지표 조회 실패`);
  }
  lines.push(buildNaverSection(naver, todayYmd));

  // 2. 월 9,900원 대기 신청 · 주간 이메일 구독 · 수익화 단계 (Supabase 실집계)
  lines.push("");
  lines.push(`2️⃣ <b>수익화 진행 · 리드/구독 현황 (DB 실집계)</b>`);
  if (health?.dbMetrics?.ok) {
    const ld = health.dbMetrics.leads;
    const sb = health.dbMetrics.subscriptions;
    const latestDate = ld.latestWaitlistAt ? ld.latestWaitlistAt.slice(0, 10) : "없음";
    lines.push(
      `• 9,900원 대기 신청: 7일 <b>+${ld.waitlist9900Last7d}건</b> · 30일 <b>${ld.waitlist9900Last30d}건</b> · <b>누적 ${ld.waitlist9900Total}건</b> (미처리 ${ld.waitlist9900New}건, 최근 ${latestDate})`
    );
    lines.push(
      `• 무료 주간 이메일 리포트: 활성 구독 <b>${sb.activeCount}명</b> · 7일 신규신청 <b>+${ld.emailReportLeadsLast7d}건</b> · 최근 7일 발송 <b>${sb.weeklySentLast7d}건</b>${sb.failingActiveCount > 0 ? ` (⚠️ 실패 ${sb.failingActiveCount}건)` : ""}`
    );
  } else {
    lines.push(`• DB 집계 미수집 (${escapeHtml(health?.dbMetrics?.error || "헬스체크 미실행")})`);
  }
  if (monetizationStatus) {
    lines.push(`• 수익화 단계: <b>${escapeHtml(monetizationStatus.label)}</b> (${monetizationStatus.progressLine})`);
    if (monetizationStatus.triggerReached) {
      lines.push(
        `🚀 <b>[유료화 트리거 도달]</b> ${escapeHtml(monetizationStatus.reachedReasons.join(", "))} ➔ 가입비 0원 결제 링크(분기 24,900원 + 1회성 29,000원 PDF) 오픈 결재 가능!`
      );
    }
  }
  if (backlinkStatus) {
    lines.push(
      `• 백링크 DB: 완료 <b>${backlinkStatus.completed}/${backlinkStatus.total}건</b> (목표 ${backlinkStatus.targetGoal}건)`
    );
    if (backlinkStatus.nextItem) {
      lines.push(
        `  ↳ 2주 추천 1건: <code>${escapeHtml(backlinkStatus.nextItem.id)}</code> ${escapeHtml(backlinkStatus.nextItem.name)} (등록 후 채팅에 "${escapeHtml(backlinkStatus.nextItem.id)} 올렸어" 입력 시 DB 자동 반영)`
      );
    }
  }

  // 3. 사이트 생존 헬스체크
  lines.push("");
  lines.push(`3️⃣ <b>사이트 · API 생존 점검</b>`);
  if (health) {
    const pageTag =
      health.pages.failedCount === 0
        ? `✅ ${health.pages.okCount}/${health.pages.total} 정상`
        : `🚨 ${health.pages.okCount}/${health.pages.total} (실패 ${health.pages.failedCount}건)`;
    const dbTag = health.dbPing.ok ? `✅ 정상(${health.dbPing.latencyMs}ms)` : `🚨 오류`;
    const rankTag = health.placeRankApi.ok
      ? `✅ 정상(${health.placeRankApi.resultCount}건 파싱)`
      : `🚨 오류`;
    lines.push(`• 라이브 페이지: ${pageTag}`);
    lines.push(`• DB 핑: ${dbTag} · 순위 API: ${rankTag}`);
  } else {
    lines.push(`• 헬스체크 파일 없음 (scripts/run_ops_healthcheck.js 실행 필요)`);
  }

  // 4. 이번 회차 SEO 진단 · PR 결재 요청
  lines.push("");
  lines.push(`4️⃣ <b>이번 회차 진단 · 대표님 결재 사항</b>`);
  const sel = pending?.selectedAction;
  if (sel && sel.caseCode && sel.caseCode !== "CASE_0") {
    lines.push(
      `• 판정: <code>[${escapeHtml(sel.caseCode)}] ${escapeHtml(sel.actionType || "")}</code> ➔ <code>${escapeHtml(sel.targetPath || sel.targetSlug || "-")}</code>`
    );
    if (sel.triggerQuery) {
      lines.push(`• 타겟 키워드: <b>${escapeHtml(sel.triggerQuery)}</b>`);
    }
    if (actionSummary || sel.reason) {
      lines.push(`• 요약: ${escapeHtml(actionSummary || sel.reason)}`);
    }
  } else {
    lines.push(`• 판정: <code>[CASE_0]</code> 특이 변동 없음 (안정 구간 관망 유지)`);
  }

  const openAutoPrs = health?.githubPrs?.openAutoPrs || [];
  if (prUrl) {
    lines.push(`✅ <b>신규 결재 PR 생성 완료:</b> <a href="${escapeHtml(prUrl)}">GitHub에서 변경사항 확인 및 Merge</a>`);
    lines.push(`<i>(Merge 시 Vercel 자동 배포 + 네이버·Bing IndexNow 색인 핑 자동 실행 / 원치 않으면 Close)</i>`);
  } else if (openAutoPrs.length > 0) {
    const firstPr = openAutoPrs[0];
    lines.push(
      `⏳ <b>미결재 PR 대기 중 (${openAutoPrs.length}건):</b> <a href="${escapeHtml(firstPr.url)}">#${firstPr.number} ${escapeHtml(firstPr.title)}</a>`
    );
    lines.push(`<i>(기존 PR을 Merge 또는 Close 하셔야 다음 개선 PR이 자동 생성됩니다)</i>`);
  } else if (health?.githubPrs && !health.githubPrs.githubTokenConfigured) {
    lines.push(
      `ℹ️ <code>GITHUB_TOKEN</code> 미등록 상태여서 자동 PR 생성을 건너뛰었습니다. (.env.local에 Fine-grained PAT 추가 시 자동 PR 활성화)`
    );
  } else if (actionSummary && (!sel || sel.caseCode === "CASE_0")) {
    lines.push(`• 메모: ${escapeHtml(actionSummary)}`);
  }

  if (extraNote) {
    lines.push("");
    lines.push(`📝 <b>추가 운영 메모</b>`);
    lines.push(escapeHtml(extraNote));
  }

  // 5. DB 날짜별 누적 및 14일 수정 성적표
  const evaluatedToShow =
    newlyEvaluatedChanges.length > 0
      ? newlyEvaluatedChanges.slice(0, 2)
      : (recentDbContext?.changes || [])
          .filter((c) => c.outcome_summary)
          .slice(0, 1)
          .map((c) => ({
            changeDate: c.change_date,
            title: c.title,
            outcomeSummary: c.outcome_summary,
          }));
  const pendingEvalChanges = (recentDbContext?.changes || []).filter(
    (c) => (c.status === "DEPLOYED" || c.status === "MERGED") && !c.evaluated_at
  );

  if (dbSaveResult?.ok || recentDbContext?.ok) {
    lines.push("");
    lines.push(`5️⃣ <b>DB 지표 누적 · 수정 이력 성적표</b>`);
    const totalDays = dbSaveResult?.totalDays || recentDbContext?.totalMetricDays || 0;
    lines.push(
      `• 지표 DB: ${dbSaveResult?.ok ? `✅ <b>${todayYmd}</b> 저장 완료` : "ℹ️ 조회 전용"} (누적 <b>${totalDays}일</b>)`
    );
    if (evaluatedToShow.length > 0) {
      for (const ev of evaluatedToShow) {
        lines.push(
          `• 14일 성적표(${escapeHtml(ev.changeDate)} · ${escapeHtml(ev.title)}): ${escapeHtml(ev.outcomeSummary)}`
        );
      }
    } else if (pendingEvalChanges.length > 0) {
      const latest = pendingEvalChanges[0];
      const elapsed = Math.max(0, daysBetweenYmd(latest.change_date, todayYmd));
      lines.push(
        `• 관찰 중인 최근 수정: <code>${escapeHtml(latest.change_date)}</code> ${escapeHtml(latest.title)} (${elapsed}/14일 경과)`
      );
    }
  }

  lines.push("");
  lines.push(
    `🔗 <a href="https://www.postsyncapp.com">PostSync</a> · <a href="https://github.com/bbu99054-a11y/naver-saas/pulls">GitHub PR 목록</a>`
  );

  const messageHtml = lines.join("\n");
  fs.mkdirSync(path.dirname(LAST_MSG_PATH), { recursive: true });
  fs.writeFileSync(LAST_MSG_PATH, messageHtml, "utf8");

  updateOpsState(
    {
      date: todayYmd,
      sentAt: new Date().toISOString(),
      dryRun,
      overallOk: alerts.length === 0,
      alertCount: alerts.length,
      caseCode: sel?.caseCode || "CASE_0",
      targetPath: sel?.targetPath || null,
      prUrl: prUrl || openAutoPrs[0]?.url || null,
      metrics: {
        ga4Users7d: ga4.usersCur,
        ga4Views7d: ga4.viewsCur,
        gscImpressions7d: gsc.impressionsCur,
        gscClicks7d: gsc.clicksCur,
        waitlist9900Total: health?.dbMetrics?.ok ? health.dbMetrics.leads.waitlist9900Total : null,
        waitlist9900Last7d: health?.dbMetrics?.ok ? health.dbMetrics.leads.waitlist9900Last7d : null,
        activeWeeklySubs: health?.dbMetrics?.ok ? health.dbMetrics.subscriptions.activeCount : null,
        backlinksCompleted: backlinkStatus ? backlinkStatus.completed : null,
        monetizationPhase: monetizationStatus ? monetizationStatus.phaseKey : null,
      },
    },
    {
      backlinkSuggestedDate: !dryRun && backlinkStatus?.nextItem ? todayYmd : null,
    }
  );

  if (dryRun) {
    console.log("[DRY-RUN] 텔레그램 발송 생략. 생성된 메시지:");
    console.log("--------------------------------------------------");
    console.log(messageHtml);
    console.log("--------------------------------------------------");
    return;
  }

  const msgId = await sendTelegramMessage(messageHtml, { parseMode: "HTML" });
  console.log(`TELEGRAM_SENT message_id=${msgId}`);
}

main().catch((err) => {
  console.error("[send_ops_briefing Error]:", err);
  process.exit(1);
});
