import { NextResponse } from 'next/server';
import { z } from 'zod';
import prisma from '@/lib/prisma';

const TokenSchema = z.string().regex(/^[a-f0-9]{32,128}$/);

async function markUnsubscribedByToken(
  token: string
): Promise<'done' | 'invalid' | 'error'> {
  const parsed = TokenSchema.safeParse(token.trim().toLowerCase());
  if (!parsed.success) {
    return 'invalid';
  }

  try {
    const existing = await prisma.placeReportSubscription.findUnique({
      where: { unsubscribeToken: parsed.data },
      select: { id: true, unsubscribedAt: true },
    });

    if (!existing) {
      return 'invalid';
    }

    await prisma.placeReportSubscription.update({
      where: { id: existing.id },
      data: {
        status: 'UNSUBSCRIBED',
        unsubscribedAt: existing.unsubscribedAt ?? new Date(),
      },
    });

    return 'done';
  } catch (err) {
    console.error('[Unsubscribe API Error]:', err);
    return 'error';
  }
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const token = searchParams.get('token') || '';
  const result = await markUnsubscribedByToken(token);

  const redirectUrl = new URL(`/unsubscribe?status=${result}`, req.url);
  return NextResponse.redirect(redirectUrl, { status: 302 });
}

export async function POST(req: Request) {
  const { searchParams } = new URL(req.url);
  let token = searchParams.get('token') || '';

  if (!token) {
    const rawBody = await req.text().catch(() => '');
    const formParams = new URLSearchParams(rawBody);
    token = formParams.get('token') || '';
  }

  const result = await markUnsubscribedByToken(token);
  if (result === 'invalid') {
    return NextResponse.json(
      { ok: false, error: '유효하지 않은 수신거부 토큰입니다.' },
      { status: 404 }
    );
  }
  if (result === 'error') {
    return NextResponse.json(
      { ok: false, error: '수신거부 처리 중 오류가 발생했습니다.' },
      { status: 500 }
    );
  }

  return NextResponse.json({ ok: true, status: 'UNSUBSCRIBED' });
}
