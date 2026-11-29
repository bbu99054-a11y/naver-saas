import { NextResponse } from 'next/server';
import {
  getClientIp,
  checkPersistentIpRateLimit,
  isCrossSiteBrowserRequest,
} from '@/lib/rateLimit';
import { getPlaceRankReport } from '@/lib/naver/placeRankService';

export const maxDuration = 30;

export async function GET(req: Request) {
  try {
    if (isCrossSiteBrowserRequest(req)) {
      return NextResponse.json(
        {
          success: false,
          error: '허용되지 않은 요청 출처입니다.',
        },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const query = searchParams.get('query') || '';
    const target = searchParams.get('target') || '';
    const rawCoordX = searchParams.get('x') || '';
    const rawCoordY = searchParams.get('y') || '';

    const cleanQuery = query.replace(/[.,!?~#*]+$/, '').replace(/<[^>]*>/g, '').trim();
    const cleanTarget = target.replace(/<[^>]*>/g, '').trim();

    if (!cleanQuery) {
      return NextResponse.json(
        {
          success: false,
          error: '검색할 플레이스 키워드를 입력해주세요. 예: 강남역 변호사, 서초동 세무사, 성수동 카페',
        },
        { status: 400 }
      );
    }

    if (cleanQuery.length > 50) {
      return NextResponse.json(
        {
          success: false,
          error: '검색 키워드는 50자 이내로 입력해 주세요.',
        },
        { status: 400 }
      );
    }

    if (cleanTarget.length > 50) {
      return NextResponse.json(
        {
          success: false,
          error: '매장 상호명은 50자 이내로 입력해 주세요.',
        },
        { status: 400 }
      );
    }

    // 🛡️ 서버리스 공용 IP Rate Limiting (1분당 최대 12회 조회 제한 · 네이버 차단 및 서버 남용 방어)
    const clientIp = getClientIp(req);
    const ipCheck = await checkPersistentIpRateLimit('place_rank', clientIp, 12, 60000);
    if (!ipCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: `단시간 내 조회 요청이 너무 많습니다. ${ipCheck.remainingSec}초 후 다시 시도해 주세요.`,
        },
        { status: 429 }
      );
    }

    const report = await getPlaceRankReport({
      query: cleanQuery,
      target: cleanTarget,
      x: rawCoordX,
      y: rawCoordY,
    });

    return NextResponse.json(report);
  } catch (error: unknown) {
    console.error('[Place Rank API Error]:', error);
    return NextResponse.json(
      {
        success: false,
        error: '네이버 플레이스 실시간 순위 조회가 일시적으로 지연되었습니다. 잠시 후 다시 시도해 주세요.',
      },
      { status: 500 }
    );
  }
}
