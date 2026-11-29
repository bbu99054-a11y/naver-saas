import { NextResponse } from 'next/server';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { verifyTimingSafeSecret } from '@/lib/rateLimit';
import { safeDecrypt } from '@/lib/crypto';
import { getPlaceRankReport } from '@/lib/naver/placeRankService';
import {
  buildSnapshotFromReport,
  buildWeeklyPlaceReportEmail,
  getNextMondayKst,
  parseWeeklySnapshot,
} from '@/lib/reports/placeReportEmail';
import { sendResendEmail } from '@/lib/reports/resendClient';

export const maxDuration = 60;

const CronBodySchema = z.object({
  batchSize: z.number().int().min(1).max(8).optional().default(5),
  dryRun: z.boolean().optional().default(false),
});

function isAuthorizedCron(req: Request): boolean {
  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return verifyTimingSafeSecret(process.env.CRON_SECRET, bearerToken);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  if (searchParams.get('ping') === '1') {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return NextResponse.json({
        ok: true,
        db: 'alive',
        ts: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'DB ping failed';
      return NextResponse.json({ ok: false, db: 'error', error: msg }, { status: 500 });
    }
  }

  return NextResponse.json({
    ok: true,
    message: 'Weekly place report cron endpoint ready.',
  });
}

export async function POST(req: Request) {
  if (!isAuthorizedCron(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const rawBody: unknown = await req.json().catch(() => ({}));
  const parsed = CronBodySchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: '잘못된 배치 파라미터입니다.' },
      { status: 400 }
    );
  }

  const { batchSize, dryRun } = parsed.data;
  const now = new Date();
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://www.postsyncapp.com').replace(/\/+$/, '');

  let processed = 0;
  let sent = 0;
  let failed = 0;
  let expired = 0;
  const errors: string[] = [];

  try {
    const candidates = await prisma.placeReportSubscription.findMany({
      where: {
        status: 'ACTIVE',
        nextRunAt: { lte: now },
      },
      orderBy: { nextRunAt: 'asc' },
      take: batchSize,
    });

    let lastFetchedKeyword = '';

    for (const sub of candidates) {
      if (!dryRun) {
        const claimUntil = new Date(Date.now() + 30 * 60 * 1000);
        const claimed = await prisma.placeReportSubscription.updateMany({
          where: {
            id: sub.id,
            status: 'ACTIVE',
            nextRunAt: sub.nextRunAt,
          },
          data: { nextRunAt: claimUntil },
        });
        if (claimed.count === 0) {
          continue;
        }
      }

      processed += 1;

      try {
        const recipientEmail = safeDecrypt(sub.emailEncrypted).trim().toLowerCase();
        if (!recipientEmail || !recipientEmail.includes('@')) {
          throw new Error('이메일 복호화 실패 또는 잘못된 주소');
        }

        if (lastFetchedKeyword && lastFetchedKeyword !== sub.keyword) {
          const jitterMs = 1200 + Math.floor(Math.random() * 800);
          await sleep(jitterMs);
        }
        lastFetchedKeyword = sub.keyword;

        const report = await getPlaceRankReport({
          query: sub.keyword,
          target: sub.targetName,
          targetPlaceId: sub.targetPlaceId,
        });

        const currentSnapshot = buildSnapshotFromReport(report, sub.targetName);
        const previousSnapshot = parseWeeklySnapshot(sub.lastSnapshot);
        const nextWeekNumber = sub.weeklySentCount + 1;
        const unsubscribeUrl = `${siteUrl}/api/reports/unsubscribe?token=${sub.unsubscribeToken}`;

        const builtEmail = buildWeeklyPlaceReportEmail({
          report,
          currentSnapshot,
          previousSnapshot,
          unsubscribeUrl,
          weekNumber: nextWeekNumber,
          maxWeeklyCount: sub.maxWeeklyCount,
        });

        if (dryRun) {
          sent += 1;
          continue;
        }

        const sendResult = await sendResendEmail({
          to: recipientEmail,
          subject: builtEmail.subject,
          html: builtEmail.html,
          text: builtEmail.text,
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        });

        if (!sendResult.ok) {
          throw new Error(sendResult.error || `Resend HTTP ${sendResult.status}`);
        }

        const isFinalWeek = nextWeekNumber >= sub.maxWeeklyCount;
        const jsonSnapshot = JSON.parse(JSON.stringify(currentSnapshot)) as Prisma.InputJsonValue;

        await prisma.placeReportSubscription.update({
          where: { id: sub.id },
          data: {
            targetPlaceId: currentSnapshot.targetPlaceId || sub.targetPlaceId,
            lastRank: currentSnapshot.myRank,
            lastSnapshot: jsonSnapshot,
            lastWeeklySentAt: new Date(),
            weeklySentCount: nextWeekNumber,
            consecutiveFailures: 0,
            status: isFinalWeek ? 'EXPIRED' : 'ACTIVE',
            nextRunAt: getNextMondayKst(now),
          },
        });

        sent += 1;
        if (isFinalWeek) {
          expired += 1;
        }
      } catch (itemErr: unknown) {
        failed += 1;
        const errMsg = itemErr instanceof Error ? itemErr.message : '알 수 없는 오류';
        errors.push(`[${sub.keyword}${sub.targetName ? ` · ${sub.targetName}` : ''}] ${errMsg.slice(0, 120)}`);

        if (!dryRun) {
          const nextFailCount = sub.consecutiveFailures + 1;
          const shouldPause = nextFailCount >= 3;
          await prisma.placeReportSubscription
            .update({
              where: { id: sub.id },
              data: {
                consecutiveFailures: nextFailCount,
                status: shouldPause ? 'PAUSED_ERROR' : 'ACTIVE',
                nextRunAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
              },
            })
            .catch((updErr) => {
              console.error('[Cron] Failed status update error:', updErr);
            });
        }
      }
    }

    const remaining = dryRun
      ? 0
      : await prisma.placeReportSubscription.count({
          where: {
            status: 'ACTIVE',
            nextRunAt: { lte: new Date() },
          },
        });

    return NextResponse.json({
      ok: true,
      dryRun,
      processed,
      sent,
      failed,
      expired,
      remaining,
      hasMore: remaining > 0,
      errors,
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : '주간 배치 실행 오류';
    console.error('[Cron Weekly Place Report Exception]:', err);
    return NextResponse.json(
      {
        ok: false,
        processed,
        sent,
        failed,
        expired,
        remaining: 0,
        hasMore: false,
        errors: [...errors, errMsg],
      },
      { status: 500 }
    );
  }
}
