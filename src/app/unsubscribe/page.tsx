import type { Metadata } from 'next';
import Link from 'next/link';
import { CheckCircle2, AlertCircle, Search } from 'lucide-react';
import GlobalHeader from '@/components/common/GlobalHeader';

export const metadata: Metadata = {
  title: '주간 리포트 수신거부 | PostSync',
  description: 'PostSync 플레이스 주간 순위 변동 리포트 이메일 수신거부 안내 페이지.',
  robots: {
    index: false,
    follow: false,
  },
};

interface UnsubscribePageProps {
  searchParams: Promise<{ status?: string }>;
}

export default async function UnsubscribePage({ searchParams }: UnsubscribePageProps) {
  const resolvedParams = await searchParams;
  const status = resolvedParams.status || 'done';

  const isDone = status === 'done';
  const isInvalid = status === 'invalid';

  const headingText = isDone
    ? '주간 순위 변동 리포트 수신거부가 완료되었습니다'
    : isInvalid
      ? '유효하지 않거나 만료된 수신거부 링크입니다'
      : '수신거부 처리 중 일시적인 오류가 발생했습니다';

  const bodyText = isDone
    ? '신청하신 플레이스 주간 비교 리포트 발송이 즉시 중단되었습니다. 이후 다시 순위 추적 메일을 받고 싶으실 때는 언제든 순위 조회 페이지에서 새로 신청하실 수 있습니다.'
    : isInvalid
      ? '이미 해지된 링크이거나 잘못된 주소입니다. 동일한 이메일로 다른 키워드 리포트가 계속 도착한다면 최근 수신한 메일 하단의 수신거부 버튼을 다시 이용해 주세요.'
      : '잠시 후 메일 하단의 수신거부 링크를 다시 클릭해 주세요. 문제가 반복되면 개인정보 처리방침에 안내된 고객지원 이메일(support@postsyncapp.com)로 요청해 주세요.';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 break-keep break-words">
      <GlobalHeader currentPath="/unsubscribe" />

      <main className="px-5 py-16">
        <div className="max-w-[38rem] mx-auto bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-xs">
          <div
            className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold mb-4 ${
              isDone
                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                : 'bg-amber-50 text-amber-800 border border-amber-200'
            }`}
          >
            {isDone ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            )}
            <span>{isDone ? '수신거부 완료' : '처리 안내'}</span>
          </div>

          <h1 className="text-2xl font-extrabold text-slate-900 leading-[1.35] text-balance mb-3">
            {headingText}
          </h1>

          <p className="text-sm sm:text-base text-slate-600 leading-[1.65] text-pretty mb-6">
            {bodyText}
          </p>

          <div className="flex flex-wrap gap-3">
            <Link
              href="/place"
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
            >
              <Search className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>플레이스 순위 조회로 돌아가기</span>
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
