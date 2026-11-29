import { escapeHtml } from '@/lib/rateLimit';
import { getConfiguredAffiliateOffer } from '@/lib/monetizationConfig';
import type { PlaceItem, PlaceRankReportResult } from '@/lib/naver/placeRankService';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MIN_NEXT_MONDAY_GAP_MS = 72 * 60 * 60 * 1000; // 최소 3일 경과 후 월요일 오전 발송

export interface SnapshotStoreEntry {
  rank: number;
  id: string;
  name: string;
  visitorReviews: number | null;
  blogReviews: number | null;
  saveCountText: string;
  hasBooking: boolean;
  hasCoupon: boolean;
  introLength: number | null;
}

export interface PlaceWeeklySnapshot {
  capturedAt: string;
  query: string;
  targetName: string;
  targetPlaceId: string | null;
  myRank: number | null;
  myStore: SnapshotStoreEntry | null;
  top5: SnapshotStoreEntry[];
}

export interface BuiltReportEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * 기준 시각으로부터 최소 72시간(3일) 이후에 도래하는 가장 가까운 월요일 오전 10:00 KST (01:00 UTC)를 반환합니다.
 */
export function getNextMondayKst(fromDate: Date = new Date()): Date {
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

function parseNullableMetricInt(raw?: string | number | null): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const str = String(raw).trim();
  if (!str || str === '-' || str === '미집계') return null;
  const digits = str.replace(/[^0-9]/g, '');
  if (!digits) return null;
  const n = parseInt(digits, 10);
  return Number.isFinite(n) ? n : null;
}

function toSnapshotStoreEntry(item: PlaceItem): SnapshotStoreEntry {
  return {
    rank: item.rank,
    id: item.id,
    name: item.name,
    visitorReviews: parseNullableMetricInt(item.visitorReviews),
    blogReviews: parseNullableMetricInt(item.blogReviews),
    saveCountText: item.saveCount && item.saveCount !== '-' ? item.saveCount : '미집계',
    hasBooking: Boolean(item.hasBooking),
    hasCoupon: Boolean(item.hasCoupon),
    introLength: typeof item.introLength === 'number' ? item.introLength : null,
  };
}

export function buildSnapshotFromReport(
  report: PlaceRankReportResult,
  targetNameOverride?: string
): PlaceWeeklySnapshot {
  return {
    capturedAt: report.searchDate,
    query: report.query,
    targetName: (targetNameOverride ?? report.target ?? '').trim(),
    targetPlaceId: report.myPlace?.id || null,
    myRank: report.myPlace ? report.myPlace.rank : null,
    myStore: report.myPlace ? toSnapshotStoreEntry(report.myPlace) : null,
    top5: report.rankingList.slice(0, 5).map(toSnapshotStoreEntry),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSnapshotEntry(raw: unknown): SnapshotStoreEntry | null {
  if (!isRecord(raw)) return null;
  const rank = typeof raw.rank === 'number' ? raw.rank : 0;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!name) return null;
  return {
    rank,
    id,
    name,
    visitorReviews: typeof raw.visitorReviews === 'number' ? raw.visitorReviews : null,
    blogReviews: typeof raw.blogReviews === 'number' ? raw.blogReviews : null,
    saveCountText: typeof raw.saveCountText === 'string' ? raw.saveCountText : '미집계',
    hasBooking: Boolean(raw.hasBooking),
    hasCoupon: Boolean(raw.hasCoupon),
    introLength: typeof raw.introLength === 'number' ? raw.introLength : null,
  };
}

export function parseWeeklySnapshot(raw: unknown): PlaceWeeklySnapshot | null {
  if (!isRecord(raw)) return null;
  const query = typeof raw.query === 'string' ? raw.query : '';
  if (!query) return null;
  const top5Raw = Array.isArray(raw.top5) ? raw.top5 : [];
  const top5 = top5Raw.map(parseSnapshotEntry).filter((x): x is SnapshotStoreEntry => x !== null);
  return {
    capturedAt: typeof raw.capturedAt === 'string' ? raw.capturedAt : '',
    query,
    targetName: typeof raw.targetName === 'string' ? raw.targetName : '',
    targetPlaceId: typeof raw.targetPlaceId === 'string' ? raw.targetPlaceId : null,
    myRank: typeof raw.myRank === 'number' ? raw.myRank : null,
    myStore: parseSnapshotEntry(raw.myStore),
    top5,
  };
}

function formatKstDateTimeLabel(isoStr: string): string {
  const date = isoStr ? new Date(isoStr) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const kst = new Date(safeDate.getTime() + KST_OFFSET_MS);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${y}.${m}.${d} ${hh}:${mm} KST`;
}

function formatCountText(num: number | null): string {
  return num === null ? '미집계' : num.toLocaleString('ko-KR');
}

function formatDeltaBadge(current: number | null, previous: number | null): string {
  if (current === null || previous === null) return '';
  const diff = current - previous;
  if (diff > 0) return ` (+${diff.toLocaleString('ko-KR')})`;
  if (diff < 0) return ` (${diff.toLocaleString('ko-KR')})`;
  return ' (변동 없음)';
}

function formatDeltaHtml(current: number | null, previous: number | null): string {
  if (current === null || previous === null) return '';
  const diff = current - previous;
  if (diff > 0) {
    return ` <span style="color:#059669; font-weight:700; font-size:11px;">(+${diff.toLocaleString('ko-KR')})</span>`;
  }
  if (diff < 0) {
    return ` <span style="color:#dc2626; font-weight:700; font-size:11px;">(${diff.toLocaleString('ko-KR')})</span>`;
  }
  return ' <span style="color:#64748b; font-size:11px;">(변동 없음)</span>';
}

function findPrevMatch(
  store: SnapshotStoreEntry,
  prev: PlaceWeeklySnapshot | null
): SnapshotStoreEntry | null {
  if (!prev) return null;
  if (store.id) {
    const byId = prev.top5.find((item) => item.id && item.id === store.id);
    if (byId) return byId;
    if (prev.myStore && prev.myStore.id === store.id) return prev.myStore;
  }
  const norm = store.name.toLowerCase().replace(/\s+/g, '');
  const byName = prev.top5.find((item) => item.name.toLowerCase().replace(/\s+/g, '') === norm);
  if (byName) return byName;
  if (prev.myStore && prev.myStore.name.toLowerCase().replace(/\s+/g, '') === norm) {
    return prev.myStore;
  }
  return null;
}

function buildRankDeltaSummary(
  currentRank: number | null,
  previousRank: number | null,
  hasTarget: boolean
): { label: string; color: string; bg: string } {
  if (!hasTarget) {
    return {
      label: '상권 상위 1~5위 기준선 추적 중',
      color: '#1e40af',
      bg: '#eff6ff',
    };
  }
  if (previousRank !== null && currentRank !== null) {
    const diff = previousRank - currentRank;
    if (diff > 0) {
      return {
        label: `▲ ${diff}계단 상승 (전주 ${previousRank}위 -> 현재 ${currentRank}위)`,
        color: '#047857',
        bg: '#ecfdf5',
      };
    }
    if (diff < 0) {
      return {
        label: `▼ ${Math.abs(diff)}계단 하락 (전주 ${previousRank}위 -> 현재 ${currentRank}위)`,
        color: '#b91c1c',
        bg: '#fef2f2',
      };
    }
    return {
      label: `순위 유지 (전주와 동일 · 현재 ${currentRank}위)`,
      color: '#1e40af',
      bg: '#eff6ff',
    };
  }
  if (previousRank === null && currentRank !== null) {
    return {
      label: `20위권 신규 진입 (현재 ${currentRank}위)`,
      color: '#047857',
      bg: '#ecfdf5',
    };
  }
  if (previousRank !== null && currentRank === null) {
    return {
      label: `20위권 밖 이탈 (전주 ${previousRank}위 -> 현재 20위권 밖)`,
      color: '#b91c1c',
      bg: '#fef2f2',
    };
  }
  return {
    label: '20위권 밖 유지 (상위 5위 진입 기준 추적 중)',
    color: '#475569',
    bg: '#f1f5f9',
  };
}

function buildRuleBasedChecklist(snapshot: PlaceWeeklySnapshot): string[] {
  const items: string[] = [];
  const top5 = snapshot.top5;
  const top1 = top5[0] || null;
  const rank5 = top5[Math.min(4, top5.length - 1)] || top1;
  const my = snapshot.myStore;

  const bookingTop5Count = top5.filter((x) => x.hasBooking).length;
  const couponTop5Count = top5.filter((x) => x.hasCoupon).length;

  if (my) {
    if (!my.hasBooking && bookingTop5Count > 0) {
      items.push(
        `네이버 예약 미연동 상태입니다. 현재 상위 5곳 중 ${bookingTop5Count}곳이 예약을 연동하고 있어 스마트플레이스 예약 활성화를 우선 권장합니다.`
      );
    }
    if (!my.hasCoupon && couponTop5Count > 0) {
      items.push(
        `발행 중인 네이버 쿠폰이 없습니다. 상위 5곳 중 ${couponTop5Count}곳이 쿠폰을 운영 중이므로 첫 방문·리뷰 알림 쿠폰 세팅을 검토해 보세요.`
      );
    }
    if (my.introLength !== null && my.introLength < 1500) {
      items.push(
        `상세설명이 ${my.introLength.toLocaleString('ko-KR')}자로 짧습니다. 상권 핵심 키워드와 메뉴·이용 안내를 포함해 1,500~2,000자 수준으로 보강하는 편이 유리합니다.`
      );
    }
    if (rank5 && my.visitorReviews !== null && rank5.visitorReviews !== null) {
      if (my.visitorReviews < rank5.visitorReviews) {
        const needed = rank5.visitorReviews - my.visitorReviews;
        items.push(
          `영수증 방문자 리뷰가 ${my.visitorReviews.toLocaleString('ko-KR')}건으로 ${rank5.rank}위(${rank5.name}) 기준 ${rank5.visitorReviews.toLocaleString('ko-KR')}건 대비 ${needed.toLocaleString('ko-KR')}건 부족합니다. 테이블·카운터 QR 안내판으로 꾸준한 누적이 필요합니다.`
        );
      } else {
        items.push(
          `영수증 방문자 리뷰(${my.visitorReviews.toLocaleString('ko-KR')}건)는 ${rank5.rank}위(${rank5.visitorReviews.toLocaleString('ko-KR')}건) 수준을 충족하고 있습니다. 주간 신규 리뷰 유입 속도를 유지하세요.`
        );
      }
    }
    if (rank5 && my.blogReviews !== null && rank5.blogReviews !== null) {
      if (my.blogReviews < rank5.blogReviews) {
        const needed = rank5.blogReviews - my.blogReviews;
        items.push(
          `블로그 리뷰가 ${my.blogReviews.toLocaleString('ko-KR')}건으로 ${rank5.rank}위(${rank5.blogReviews.toLocaleString('ko-KR')}건) 대비 ${needed.toLocaleString('ko-KR')}건 적은 편입니다. 매장 키워드가 반영된 후기 콘텐츠 보강을 권장합니다.`
        );
      } else {
        items.push(
          `블로그 리뷰(${my.blogReviews.toLocaleString('ko-KR')}건)는 이미 ${rank5.rank}위 기준(${rank5.blogReviews.toLocaleString('ko-KR')}건)을 앞서고 있어 긍정적입니다.`
        );
      }
    }
  } else {
    if (rank5) {
      items.push(
        `5위권(${rank5.name}) 진입 기준 실측치: 영수증 리뷰 ${formatCountText(rank5.visitorReviews)}건 · 블로그 리뷰 ${formatCountText(rank5.blogReviews)}건 · 저장수 ${rank5.saveCountText}.`
      );
    }
    if (top1) {
      items.push(
        `1위(${top1.name}) 지표: 영수증 리뷰 ${formatCountText(top1.visitorReviews)}건 · 블로그 리뷰 ${formatCountText(top1.blogReviews)}건 · 예약 ${top1.hasBooking ? '연동' : '미연동'} · 쿠폰 ${top1.hasCoupon ? '운영' : '없음'}.`
      );
    }
    if (snapshot.targetName) {
      items.push(
        `현재 '${snapshot.targetName}' 매장이 상위 20위권 밖으로 조회되었습니다. 스마트플레이스 대표 키워드, 예약·쿠폰 연동, 상세설명 1,500~2,000자 세팅부터 우선 점검해 보세요.`
      );
    }
    items.push(
      `상위 5곳 중 예약 연동 ${bookingTop5Count}곳 · 쿠폰 발행 ${couponTop5Count}곳입니다. 미설정 항목을 우선 보완하고 영수증 리뷰 QR 안내판으로 실방문 리뷰를 누적하세요.`
    );
  }

  if (items.length < 3) {
    items.push(
      '저장하기(즐겨찾기)와 길찾기 지표도 상위권 유지에 중요하므로, 외부 홍보 링크와 매장 QR 안내를 함께 운영해 저장 전환을 늘려보세요.'
    );
  }

  return items.slice(0, 5);
}

function renderEmailShell(params: {
  isWeekly: boolean;
  weekNumber?: number;
  maxWeeklyCount: number;
  report: PlaceRankReportResult;
  snapshot: PlaceWeeklySnapshot;
  previousSnapshot: PlaceWeeklySnapshot | null;
  unsubscribeUrl: string;
}): BuiltReportEmail {
  const { isWeekly, weekNumber, maxWeeklyCount, report, snapshot, previousSnapshot, unsubscribeUrl } = params;
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://www.postsyncapp.com').replace(/\/+$/, '');
  const measuredLabel = formatKstDateTimeLabel(snapshot.capturedAt);
  const storeDisplay = snapshot.targetName || `${snapshot.query} 상권 기준`;
  const hasTarget = Boolean(snapshot.targetName);
  const currentRankLabel = snapshot.myStore
    ? `${snapshot.myStore.rank}위`
    : (hasTarget ? '20위권 밖 (미노출)' : '상호 미지정 (Top 1~5 기준)');

  const subject = isWeekly
    ? `[PostSync 주간 리포트 ${weekNumber || 1}/${maxWeeklyCount}주차] ${snapshot.query}${snapshot.targetName ? ` · ${snapshot.targetName} (${currentRankLabel})` : ' 1~5위 순위 변동 요약'}`
    : `[PostSync] ${snapshot.query}${snapshot.targetName ? ` · ${snapshot.targetName}` : ''} 네이버 플레이스 1~5위 비교 리포트`;

  const deltaBanner = isWeekly
    ? buildRankDeltaSummary(snapshot.myRank, previousSnapshot?.myRank ?? null, hasTarget)
    : null;

  const checklist = buildRuleBasedChecklist(snapshot);
  const affiliateOffer = getConfiguredAffiliateOffer('blog_bottom');

  const searchVolText = report.searchVolume && report.searchVolume.totalQcCnt > 0
    ? `월간 검색량 ${report.searchVolume.totalQcCnt.toLocaleString('ko-KR')}회 (PC ${report.searchVolume.monthlyPcQcCnt.toLocaleString('ko-KR')} · 모바일 ${report.searchVolume.monthlyMobileQcCnt.toLocaleString('ko-KR')} · 경쟁도 ${report.searchVolume.compIdx})`
    : '네이버 검색량 정보 미제공 키워드';

  const compareRowsHtml = snapshot.top5
    .map((row) => {
      const prevRow = isWeekly ? findPrevMatch(row, previousSnapshot) : null;
      const rankShift =
        isWeekly && prevRow
          ? prevRow.rank > row.rank
            ? `<span style="color:#059669; font-size:11px; font-weight:700;"> ▲${prevRow.rank - row.rank}</span>`
            : prevRow.rank < row.rank
            ? `<span style="color:#dc2626; font-size:11px; font-weight:700;"> ▼${row.rank - prevRow.rank}</span>`
            : ''
          : '';
      const isMine = snapshot.myStore && snapshot.myStore.id === row.id;
      const rowBg = isMine ? '#eff6ff' : '#ffffff';

      return `
        <tr style="background:${rowBg};">
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; font-weight:700; color:#0f172a; white-space:nowrap;">${row.rank}위${rankShift}</td>
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; font-weight:${isMine ? '800' : '600'}; color:#0f172a; word-break:keep-all;">${escapeHtml(row.name)}${isMine ? ' <span style="display:inline-block; background:#2563eb; color:#ffffff; font-size:10px; padding:2px 6px; border-radius:4px;">내 매장</span>' : ''}</td>
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; text-align:right; color:#1e293b; white-space:nowrap;">${formatCountText(row.visitorReviews)}${isWeekly ? formatDeltaHtml(row.visitorReviews, prevRow?.visitorReviews ?? null) : ''}</td>
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; text-align:right; color:#1e293b; white-space:nowrap;">${formatCountText(row.blogReviews)}${isWeekly ? formatDeltaHtml(row.blogReviews, prevRow?.blogReviews ?? null) : ''}</td>
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; text-align:right; color:#475569; white-space:nowrap;">${escapeHtml(row.saveCountText)}</td>
          <td style="padding:10px 8px; border-bottom:1px solid #e2e8f0; text-align:center; white-space:nowrap;">${row.hasBooking ? '<span style="color:#059669; font-weight:700;">ON</span>' : '<span style="color:#94a3b8;">OFF</span>'} / ${row.hasCoupon ? '<span style="color:#2563eb; font-weight:700;">ON</span>' : '<span style="color:#94a3b8;">OFF</span>'}</td>
        </tr>
      `;
    })
    .join('');

  let myStoreRowHtml = '';
  if (snapshot.myStore && snapshot.myStore.rank > 5) {
    const my = snapshot.myStore;
    const prevMy = isWeekly ? previousSnapshot?.myStore ?? null : null;
    myStoreRowHtml = `
      <tr style="background:#eff6ff;">
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; font-weight:800; color:#1d4ed8; white-space:nowrap;">${my.rank}위 (내 매장)</td>
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; font-weight:800; color:#0f172a; word-break:keep-all;">${escapeHtml(my.name)}</td>
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; text-align:right; font-weight:700; color:#0f172a; white-space:nowrap;">${formatCountText(my.visitorReviews)}${isWeekly ? formatDeltaHtml(my.visitorReviews, prevMy?.visitorReviews ?? null) : ''}</td>
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; text-align:right; font-weight:700; color:#0f172a; white-space:nowrap;">${formatCountText(my.blogReviews)}${isWeekly ? formatDeltaHtml(my.blogReviews, prevMy?.blogReviews ?? null) : ''}</td>
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; text-align:right; color:#1e293b; white-space:nowrap;">${escapeHtml(my.saveCountText)}</td>
        <td style="padding:10px 8px; border-top:2px solid #2563eb; border-bottom:1px solid #bfdbfe; text-align:center; white-space:nowrap;">${my.hasBooking ? '<span style="color:#059669; font-weight:700;">ON</span>' : '<span style="color:#dc2626; font-weight:700;">OFF</span>'} / ${my.hasCoupon ? '<span style="color:#2563eb; font-weight:700;">ON</span>' : '<span style="color:#dc2626; font-weight:700;">OFF</span>'}</td>
      </tr>
    `;
  }

  const introComparisonHtml = snapshot.myStore
    ? `<p style="margin:10px 0 0 0; font-size:13px; color:#334155; line-height:1.6;">
        <strong>상세설명 글자수 실측:</strong>
        ${escapeHtml(snapshot.myStore.name)} <strong>${snapshot.myStore.introLength !== null ? `${snapshot.myStore.introLength.toLocaleString('ko-KR')}자` : '미측정'}</strong>
        · 1위(${escapeHtml(snapshot.top5[0]?.name || '1위 매장')}) <strong>${snapshot.top5[0]?.introLength !== null && snapshot.top5[0]?.introLength !== undefined ? `${snapshot.top5[0].introLength.toLocaleString('ko-KR')}자` : '미측정'}</strong> (권장 1,500~2,000자)
      </p>`
    : '';

  const checklistHtml = checklist
    .map(
      (line) =>
        `<li style="margin-bottom:8px; line-height:1.65; color:#1e293b; word-break:keep-all;">${escapeHtml(line)}</li>`
    )
    .join('');

  const affiliateHtml = affiliateOffer
    ? `
      <div style="margin-top:20px; padding:16px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px;">
        <div style="font-size:11px; font-weight:700; color:#475569; margin-bottom:4px;">${escapeHtml(affiliateOffer.badge)}</div>
        <div style="font-size:14px; font-weight:800; color:#0f172a; margin-bottom:6px;">${escapeHtml(affiliateOffer.title)}</div>
        <p style="margin:0 0 10px 0; font-size:13px; color:#475569; line-height:1.6; word-break:keep-all;">${escapeHtml(affiliateOffer.description)}</p>
        <a href="${escapeHtml(affiliateOffer.url)}" target="_blank" rel="noopener noreferrer sponsored" style="display:inline-block; padding:8px 14px; background:#0f172a; color:#ffffff; text-decoration:none; border-radius:6px; font-size:12px; font-weight:700;">${escapeHtml(affiliateOffer.ctaLabel)} →</a>
        <p style="margin:8px 0 0 0; font-size:11px; color:#64748b; line-height:1.5;">${escapeHtml(affiliateOffer.disclosure)}</p>
      </div>
    `
    : '';

  const finalWeekNoticeHtml =
    isWeekly && weekNumber !== undefined && weekNumber >= maxWeeklyCount
      ? `
      <div style="margin-top:16px; padding:14px 16px; background:#fffbeb; border:1px solid #fde68a; border-radius:10px; font-size:13px; color:#92400e; line-height:1.6; word-break:keep-all;">
        <strong>안내:</strong> 이번 회차(${weekNumber}/${maxWeeklyCount}주차)로 무료 주간 변동 요약 구독이 자동 종료됩니다. 이후에도 추적을 원하시면 <a href="${escapeHtml(`${siteUrl}/place?query=${encodeURIComponent(snapshot.query)}&target=${encodeURIComponent(snapshot.targetName)}`)}" style="color:#1d4ed8; font-weight:700; text-decoration:underline;">PostSync 플레이스 순위 조회</a>에서 다시 신청해 주세요.
      </div>
    `
      : '';

  const recheckUrl = `${siteUrl}/place?query=${encodeURIComponent(snapshot.query)}${snapshot.targetName ? `&target=${encodeURIComponent(snapshot.targetName)}` : ''}`;

  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0; padding:0; background-color:#f1f5f9; font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif; color:#0f172a;">
  <div style="max-width:600px; margin:0 auto; padding:24px 16px;">
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:14px; overflow:hidden;">
      <div style="background:#0f172a; padding:20px 24px; color:#ffffff;">
        <div style="font-size:12px; font-weight:700; color:#93c5fd; margin-bottom:6px;">PostSync 네이버 플레이스 실측 리포트 · 발신 전용</div>
        <h1 style="margin:0; font-size:20px; font-weight:800; line-height:1.35; word-break:keep-all;">
          [${escapeHtml(snapshot.query)}] ${isWeekly ? `주간 순위 변동 요약 (${weekNumber || 1}/${maxWeeklyCount}주차)` : '1~5위 정량 비교 리포트'}
        </h1>
        <p style="margin:8px 0 0 0; font-size:12px; color:#cbd5e1; line-height:1.5;">
          조회 기준: ${escapeHtml(measuredLabel)} · 대상: ${escapeHtml(storeDisplay)}
        </p>
      </div>

      <div style="padding:24px;">
        ${
          deltaBanner
            ? `<div style="margin-bottom:18px; padding:12px 16px; background:${deltaBanner.bg}; border-radius:10px; font-size:14px; font-weight:800; color:${deltaBanner.color}; line-height:1.5; word-break:keep-all;">${escapeHtml(deltaBanner.label)}</div>`
            : ''
        }

        <div style="padding:16px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; margin-bottom:20px;">
          <div style="font-size:13px; color:#475569; margin-bottom:4px;">조회 키워드 · 현재 순위</div>
          <div style="font-size:18px; font-weight:800; color:#0f172a; word-break:keep-all;">
            ${escapeHtml(snapshot.query)} · ${escapeHtml(storeDisplay)} <span style="color:#2563eb;">(${escapeHtml(currentRankLabel)})</span>
          </div>
          <div style="margin-top:6px; font-size:12px; color:#475569; line-height:1.5;">${escapeHtml(searchVolText)}</div>
          ${introComparisonHtml}
        </div>

        <h2 style="margin:0 0 10px 0; font-size:15px; font-weight:800; color:#0f172a;">1. 상위 1~5위${snapshot.myStore && snapshot.myStore.rank > 5 ? ' 및 내 매장' : ''} 실측 비교표</h2>
        <div style="overflow-x:auto;">
          <table style="width:100%; border-collapse:collapse; font-size:12.5px; line-height:1.45;">
            <thead>
              <tr style="background:#f1f5f9; color:#334155; text-align:left;">
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1; white-space:nowrap;">순위</th>
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1;">매장명</th>
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1; text-align:right; white-space:nowrap;">영수증리뷰</th>
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1; text-align:right; white-space:nowrap;">블로그리뷰</th>
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1; text-align:right; white-space:nowrap;">저장수</th>
                <th style="padding:10px 8px; border-bottom:1px solid #cbd5e1; text-align:center; white-space:nowrap;">예약/쿠폰</th>
              </tr>
            </thead>
            <tbody>
              ${compareRowsHtml}
              ${myStoreRowHtml}
            </tbody>
          </table>
        </div>

        <h2 style="margin:22px 0 10px 0; font-size:15px; font-weight:800; color:#0f172a;">2. 우선 점검 체크리스트</h2>
        <ul style="margin:0; padding-left:18px; font-size:13.5px;">
          ${checklistHtml}
        </ul>

        <div style="margin-top:22px; padding:16px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:10px;">
          <div style="font-size:13.5px; font-weight:800; color:#1e3a8a; margin-bottom:10px;">PostSync 무료 플레이스 관리 도구 (회원가입 없음)</div>
          <div style="font-size:13px; line-height:1.8; word-break:keep-all;">
            • <a href="${escapeHtml(recheckUrl)}" style="color:#1d4ed8; font-weight:700; text-decoration:underline;">실시간 1~20위 순위 재확인 (/place)</a><br/>
            • <a href="${escapeHtml(`${siteUrl}/utm`)}" style="color:#1d4ed8; font-weight:700; text-decoration:underline;">매장 영수증 리뷰 QR 안내판 무료 인쇄 (/utm)</a><br/>
            • <a href="${escapeHtml(`${siteUrl}/adcheck`)}" style="color:#1d4ed8; font-weight:700; text-decoration:underline;">소개글 글자수 · 광고법 금칙어 검사 (/adcheck)</a><br/>
            • <a href="${escapeHtml(`${siteUrl}/reply`)}" style="color:#1d4ed8; font-weight:700; text-decoration:underline;">소개글 1,500~2,000자 · 리뷰 답글 초안 생성 (/reply)</a>
          </div>
        </div>

        ${affiliateHtml}
        ${finalWeekNoticeHtml}
      </div>

      <div style="padding:16px 24px; background:#f8fafc; border-top:1px solid #e2e8f0; font-size:11.5px; color:#64748b; line-height:1.65; word-break:keep-all;">
        <div>본 메일은 PostSync 플레이스 순위 조회 페이지에서 리포트 수신에 동의하신 분들께 발송되는 <strong>발신 전용 자동 리포트</strong>입니다(회신 시 답변이 처리되지 않습니다).</div>
        <div style="margin-top:6px;">
          주간 변동 요약은 매주 월요일 오전 최대 ${maxWeeklyCount}주간 발송되며, 언제든 즉시 중단하실 수 있습니다.
          · <a href="${escapeHtml(unsubscribeUrl)}" style="color:#334155; font-weight:700; text-decoration:underline;">주간 리포트 수신거부</a>
          · <a href="${escapeHtml(`${siteUrl}/privacy`)}" style="color:#475569; text-decoration:underline;">개인정보 처리방침</a>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;

  const top5TextLines = snapshot.top5.map((row) => {
    const prevRow = isWeekly ? findPrevMatch(row, previousSnapshot) : null;
    const rankShiftText =
      isWeekly && prevRow
        ? prevRow.rank > row.rank
          ? ` (▲${prevRow.rank - row.rank})`
          : prevRow.rank < row.rank
          ? ` (▼${row.rank - prevRow.rank})`
          : ''
        : '';
    return `- ${row.rank}위${rankShiftText} ${row.name}: 영수증 ${formatCountText(row.visitorReviews)}${isWeekly ? formatDeltaBadge(row.visitorReviews, prevRow?.visitorReviews ?? null) : ''} / 블로그 ${formatCountText(row.blogReviews)}${isWeekly ? formatDeltaBadge(row.blogReviews, prevRow?.blogReviews ?? null) : ''} / 저장 ${row.saveCountText} / 예약 ${row.hasBooking ? 'ON' : 'OFF'} / 쿠폰 ${row.hasCoupon ? 'ON' : 'OFF'}`;
  });

  if (snapshot.myStore && snapshot.myStore.rank > 5) {
    const my = snapshot.myStore;
    const prevMy = isWeekly ? previousSnapshot?.myStore ?? null : null;
    top5TextLines.push(
      `- [내 매장] ${my.rank}위 ${my.name}: 영수증 ${formatCountText(my.visitorReviews)}${isWeekly ? formatDeltaBadge(my.visitorReviews, prevMy?.visitorReviews ?? null) : ''} / 블로그 ${formatCountText(my.blogReviews)}${isWeekly ? formatDeltaBadge(my.blogReviews, prevMy?.blogReviews ?? null) : ''} / 저장 ${my.saveCountText} / 예약 ${my.hasBooking ? 'ON' : 'OFF'} / 쿠폰 ${my.hasCoupon ? 'ON' : 'OFF'}`
    );
  }

  const text = [
    `[PostSync 네이버 플레이스 실측 리포트 · 발신 전용]`,
    `조회 기준: ${measuredLabel}`,
    `키워드: ${snapshot.query} (${searchVolText})`,
    `대상: ${storeDisplay} (${currentRankLabel})`,
    deltaBanner ? `변동 요약: ${deltaBanner.label}` : '',
    '',
    '1. 상위 1~5위 실측 비교',
    ...top5TextLines,
    '',
    '2. 우선 점검 체크리스트',
    ...checklist.map((c, idx) => `${idx + 1}) ${c}`),
    '',
    '3. PostSync 무료 도구 (회원가입 없음)',
    `- 실시간 순위 확인: ${recheckUrl}`,
    `- 영수증 리뷰 QR 안내판 인쇄: ${siteUrl}/utm`,
    `- 소개글 금칙어·글자수 검사: ${siteUrl}/adcheck`,
    `- AI 소개글·리뷰 답글 생성: ${siteUrl}/reply`,
    '',
    `※ 본 메일은 발신 전용 자동 리포트입니다 (최대 ${maxWeeklyCount}주 · 매주 월요일 오전 발송).`,
    `※ 주간 리포트 수신거부: ${unsubscribeUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

export function buildInitialPlaceReportEmail(params: {
  report: PlaceRankReportResult;
  snapshot: PlaceWeeklySnapshot;
  unsubscribeUrl: string;
  maxWeeklyCount: number;
}): BuiltReportEmail {
  return renderEmailShell({
    isWeekly: false,
    maxWeeklyCount: params.maxWeeklyCount,
    report: params.report,
    snapshot: params.snapshot,
    previousSnapshot: null,
    unsubscribeUrl: params.unsubscribeUrl,
  });
}

export function buildWeeklyPlaceReportEmail(params: {
  report: PlaceRankReportResult;
  currentSnapshot: PlaceWeeklySnapshot;
  previousSnapshot: PlaceWeeklySnapshot | null;
  unsubscribeUrl: string;
  weekNumber: number;
  maxWeeklyCount: number;
}): BuiltReportEmail {
  return renderEmailShell({
    isWeekly: true,
    weekNumber: params.weekNumber,
    maxWeeklyCount: params.maxWeeklyCount,
    report: params.report,
    snapshot: params.currentSnapshot,
    previousSnapshot: params.previousSnapshot,
    unsubscribeUrl: params.unsubscribeUrl,
  });
}
