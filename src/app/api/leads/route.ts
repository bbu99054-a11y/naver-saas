import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import prisma from '@/lib/prisma'
import {
  getClientIp,
  checkPersistentIpRateLimit,
  checkEmailCoolDown,
  isCrossSiteBrowserRequest,
  escapeHtml,
} from '@/lib/rateLimit'
import { safeEncrypt, hashEmailForLookup, generateSecureToken } from '@/lib/crypto'
import { isDisposableEmail } from '@/lib/disposableEmailBlocker'
import { getPlaceRankReport } from '@/lib/naver/placeRankService'
import {
  buildInitialPlaceReportEmail,
  buildSnapshotFromReport,
  getNextMondayKst,
} from '@/lib/reports/placeReportEmail'
import { sendResendEmail, sendTelegramAdminAlert } from '@/lib/reports/resendClient'

const EMAIL_REPORT_STATUS = {
  SENT: 'SENT',
  COOLDOWN: 'COOLDOWN',
  LIMIT_REACHED: 'LIMIT_REACHED',
  QUEUED_FALLBACK: 'QUEUED_FALLBACK',
} as const

type EmailReportStatus = (typeof EMAIL_REPORT_STATUS)[keyof typeof EMAIL_REPORT_STATUS]

const MAX_ACTIVE_KEYWORDS_PER_EMAIL = 3
const MAX_WEEKLY_REPORTS = 12
const EMAIL_REPORT_COOLDOWN_MS = 24 * 60 * 60 * 1000

const LeadRequestSchema = z.object({
  toolSource: z.string().optional(),
  sourceTool: z.string().optional(),
  leadType: z.string().optional().default('inquiry'),
  email: z.string().optional().default(''),
  phone: z.string().optional().default(''),
  name: z.string().optional().default(''),
  industry: z.string().optional().default(''),
  businessName: z.string().optional().default(''),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
  targetUserId: z.string().nullable().optional().default(null),
  ref: z.string().nullable().optional().default(null),
})

export async function POST(req: Request) {
  try {
    if (isCrossSiteBrowserRequest(req)) {
      return NextResponse.json(
        { error: '허용되지 않은 요청 출처입니다.' },
        { status: 403 }
      )
    }

    // 🛡️ 분산 IP Rate Limiting (1분당 최대 5회 신청 제한 · 매크로 및 서버 자원 남용 방어)
    const clientIp = getClientIp(req)
    const ipCheck = await checkPersistentIpRateLimit('leads', clientIp, 5, 60000)
    if (!ipCheck.allowed) {
      return NextResponse.json(
        { error: `신청 요청이 너무 빈번합니다. ${ipCheck.remainingSec}초 후 다시 시도해 주세요.` },
        { status: 429 }
      )
    }

    const rawBody: unknown = await req.json().catch(() => null)
    const parsed = LeadRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return NextResponse.json(
        { error: '입력 데이터 형식이 올바르지 않습니다. 다시 확인해 주세요.' },
        { status: 400 }
      )
    }

    const {
      toolSource: rawToolSource,
      sourceTool: rawSourceTool,
      leadType,
      email,
      phone,
      name,
      industry,
      businessName,
      metadata,
      targetUserId,
      ref,
    } = parsed.data

    const toolSource = String(rawToolSource || rawSourceTool || 'contact').trim().slice(0, 50)
    const metaTargetUserId = typeof metadata.targetUserId === 'string' ? metadata.targetUserId : null
    const resolvedTargetUserId = targetUserId || metaTargetUserId || ref || null

    const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 100)
    const cleanPhone = String(phone || '').trim().slice(0, 30)
    const phoneDigits = cleanPhone.replace(/[^0-9]/g, '')

    const hasValidEmail = cleanEmail.length >= 5 && cleanEmail.includes('@')
    const hasValidPhone = phoneDigits.length >= 9 && phoneDigits.length <= 12

    if (!hasValidEmail && !hasValidPhone) {
      return NextResponse.json(
        { error: '연락받으실 휴대폰 번호(또는 이메일 주소)를 정확히 입력해 주세요.' },
        { status: 400 }
      )
    }

    if (hasValidEmail) {
      const disposableCheck = isDisposableEmail(cleanEmail)
      if (disposableCheck.isDisposable) {
        return NextResponse.json(
          { error: disposableCheck.reason || '일회용 이메일 주소는 사용할 수 없습니다.' },
          { status: 400 }
        )
      }
    }

    const cleanName = String(name || businessName || '').trim().slice(0, 50) || '매장 대표님'
    const cleanBusinessName = String(businessName || name || '').trim().slice(0, 100) || null
    const cleanMessage = typeof metadata.message === 'string' ? metadata.message.trim().slice(0, 2000) : ''
    const inquiryTypeStr = typeof metadata.inquiryType === 'string' ? metadata.inquiryType : ''
    const specialtyStr = typeof metadata.specialty === 'string' ? metadata.specialty : ''
    const locationStr = typeof metadata.location === 'string' ? metadata.location : ''
    const budgetRangeStr = typeof metadata.budgetRange === 'string' ? metadata.budgetRange : ''
    const storeStatusStr = typeof metadata.storeStatus === 'string' ? metadata.storeStatus : ''
    const callbackTimeStr = typeof metadata.callbackTime === 'string' ? metadata.callbackTime : ''
    const isKakaoSub = leadType === 'kakao_daily_alert_waitlist' || leadType === 'kakao_daily_alert_9900'
    const isEmailReportLead = leadType === 'place_report_email'
    const now = new Date()
    const nowTime = now.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })

    // ✉️ 이메일 비교 리포트 · 주간 순위 변동 신청 사전 검증 및 발송 준비
    let emailStatus: EmailReportStatus | null = null
    let subscriptionId: string | null = null
    let emailSendError: string | null = null
    let emailNotice: string | null = null
    let cleanKeyword = ''
    let normalizedTargetName = ''
    let cleanTargetPlaceId: string | null = null
    let emailHash = ''

    const rawKeyword =
      typeof metadata.keyword === 'string'
        ? metadata.keyword
        : typeof metadata.location === 'string'
          ? metadata.location
          : ''
    cleanKeyword = rawKeyword
      .replace(/[.,!?~#*]+$/, '')
      .replace(/<[^>]*>/g, '')
      .trim()
      .slice(0, 50)

    const rawTarget =
      typeof metadata.target === 'string'
        ? metadata.target
        : cleanBusinessName || ''
    normalizedTargetName = rawTarget.replace(/<[^>]*>/g, '').trim().slice(0, 80)
    if (normalizedTargetName === `${cleanKeyword} 상권 진단`) {
      normalizedTargetName = ''
    }

    const rawPlaceId = typeof metadata.targetPlaceId === 'string' ? metadata.targetPlaceId : ''
    cleanTargetPlaceId = rawPlaceId.replace(/[^0-9]/g, '').slice(0, 30) || null

    const shouldAutoLinkWeeklyEmail =
      isKakaoSub &&
      hasValidEmail &&
      cleanKeyword.length > 0 &&
      metadata.subscribeWeeklyReport !== false

    const checkWeeklyReportGuards = async (): Promise<{
      allowed: boolean
      status?: EmailReportStatus
      error?: string
    }> => {
      const dailyIpCheck = await checkPersistentIpRateLimit(
        'leads_email_daily',
        clientIp,
        5,
        EMAIL_REPORT_COOLDOWN_MS
      )
      if (!dailyIpCheck.allowed) {
        return {
          allowed: false,
          status: EMAIL_REPORT_STATUS.COOLDOWN,
          error: '동일 네트워크에서 하루 최대 5건까지 리포트 신청이 가능합니다. 내일 다시 이용해 주세요.',
        }
      }

      emailHash = hashEmailForLookup(cleanEmail)
      const cooldownCutoff = new Date(Date.now() - EMAIL_REPORT_COOLDOWN_MS)
      let dbGuardsChecked = false

      try {
        const recentSent = await prisma.placeReportSubscription.findFirst({
          where: {
            emailHash,
            initialSentAt: { gte: cooldownCutoff },
          },
          select: { id: true },
        })
        if (recentSent) {
          return {
            allowed: false,
            status: EMAIL_REPORT_STATUS.COOLDOWN,
            error: '해당 이메일로 최근 24시간 내 이미 비교 리포트가 발송되었습니다. 기존 메일을 확인하거나 내일 다시 신청해 주세요.',
          }
        }

        const activeSubs = await prisma.placeReportSubscription.findMany({
          where: {
            emailHash,
            status: 'ACTIVE',
          },
          select: { keyword: true, targetName: true },
        })

        const otherActiveCount = activeSubs.filter(
          (s) => !(s.keyword === cleanKeyword && s.targetName === normalizedTargetName)
        ).length

        if (otherActiveCount >= MAX_ACTIVE_KEYWORDS_PER_EMAIL) {
          return {
            allowed: false,
            status: EMAIL_REPORT_STATUS.LIMIT_REACHED,
            error: `무료 주간 리포트는 이메일당 최대 ${MAX_ACTIVE_KEYWORDS_PER_EMAIL}개 키워드까지 동시 구독할 수 있습니다. 기존 메일 하단 수신거부 후 새로 신청해 주세요.`,
          }
        }
        dbGuardsChecked = true
      } catch (guardErr) {
        console.warn('[Leads API] Subscription guard DB check failed (falling back to memory):', guardErr)
      }

      if (!dbGuardsChecked) {
        const memCooldown = checkEmailCoolDown(cleanEmail, EMAIL_REPORT_COOLDOWN_MS)
        if (!memCooldown.allowed) {
          return {
            allowed: false,
            status: EMAIL_REPORT_STATUS.COOLDOWN,
            error: '해당 이메일로 최근 24시간 내 이미 비교 리포트가 발송되었습니다. 내일 다시 시도해 주세요.',
          }
        }
      }

      return { allowed: true }
    }

    if (isEmailReportLead) {
      if (!hasValidEmail) {
        return NextResponse.json(
          { error: '리포트를 받으실 정확한 이메일 주소를 입력해 주세요.' },
          { status: 400 }
        )
      }

      if (!cleanKeyword) {
        return NextResponse.json(
          { error: '조회 키워드 정보가 필요합니다. 순위 조회 후 다시 신청해 주세요.' },
          { status: 400 }
        )
      }

      const guardResult = await checkWeeklyReportGuards()
      if (!guardResult.allowed) {
        return NextResponse.json(
          {
            success: false,
            emailStatus: guardResult.status || EMAIL_REPORT_STATUS.COOLDOWN,
            error: guardResult.error || '리포트 신청 제한에 도달했습니다.',
          },
          { status: 429 }
        )
      }
    }

    // 1. PostgreSQL leads 테이블에 암호화 보존
    let savedLeadId: string | null = null
    let dbErrorReason: string | null = null
    const encryptedEmail = hasValidEmail ? (safeEncrypt(cleanEmail) || cleanEmail) : null
    const encryptedPhone = hasValidPhone ? (safeEncrypt(cleanPhone) || cleanPhone) : null

    try {
      const createdLead = await prisma.lead.create({
        data: {
          toolSource,
          leadType: String(leadType).slice(0, 50),
          email: encryptedEmail,
          phone: encryptedPhone,
          businessName: cleanBusinessName,
          industry: (specialtyStr || industry || null)?.slice(0, 100) || null,
          location: (cleanKeyword || locationStr || null)?.slice(0, 100) || null,
          status: 'NEW',
          metadata: {
            ...metadata,
            targetUserId: resolvedTargetUserId,
            clientName: cleanName,
            clientBusinessName: cleanBusinessName,
            clientPhone: encryptedPhone,
            cleanEmail: encryptedEmail,
          },
        },
      })
      savedLeadId = createdLead.id
    } catch (dbErr) {
      dbErrorReason = dbErr instanceof Error ? dbErr.message : 'DB 저장 오류'
      console.error('[Leads API] DB save error (continuing response):', dbErr)
    }

    // 2. place_report_email 및 카톡 대기 선택 이메일 연동(EXP-01): 서버 실측 조회 + 구독 등록 + 1차 비교 리포트 즉시 발송
    let shouldEnrollAndSend = isEmailReportLead
    if (shouldAutoLinkWeeklyEmail) {
      const autoGuard = await checkWeeklyReportGuards()
      if (autoGuard.allowed) {
        shouldEnrollAndSend = true
      } else {
        emailStatus = autoGuard.status || EMAIL_REPORT_STATUS.COOLDOWN
        emailNotice = autoGuard.error || '기존 주간 리포트 발송 제한으로 대기 신청만 우선 접수되었습니다.'
      }
    }

    if (shouldEnrollAndSend) {
      try {
        if (!emailHash) {
          emailHash = hashEmailForLookup(cleanEmail)
        }
        const report = await getPlaceRankReport({
          query: cleanKeyword,
          target: normalizedTargetName,
          targetPlaceId: cleanTargetPlaceId,
        })
        const snapshot = buildSnapshotFromReport(report, normalizedTargetName)

        let subToken = generateSecureToken(32)
        const nextRunAt = getNextMondayKst(now)

        try {
          const existingSub = await prisma.placeReportSubscription.findUnique({
            where: {
              emailHash_keyword_targetName: {
                emailHash,
                keyword: cleanKeyword,
                targetName: normalizedTargetName,
              },
            },
            select: { id: true, unsubscribeToken: true },
          })
          if (existingSub?.unsubscribeToken) {
            subToken = existingSub.unsubscribeToken
          }

          const jsonSnapshot = JSON.parse(JSON.stringify(snapshot)) as Prisma.InputJsonValue
          const upserted = await prisma.placeReportSubscription.upsert({
            where: {
              emailHash_keyword_targetName: {
                emailHash,
                keyword: cleanKeyword,
                targetName: normalizedTargetName,
              },
            },
            create: {
              emailHash,
              emailEncrypted: encryptedEmail || cleanEmail,
              keyword: cleanKeyword,
              targetName: normalizedTargetName,
              targetPlaceId: snapshot.targetPlaceId || cleanTargetPlaceId,
              status: 'ACTIVE',
              unsubscribeToken: subToken,
              lastRank: snapshot.myRank,
              lastSnapshot: jsonSnapshot,
              weeklySentCount: 0,
              maxWeeklyCount: MAX_WEEKLY_REPORTS,
              nextRunAt,
              consecutiveFailures: 0,
            },
            update: {
              emailEncrypted: encryptedEmail || cleanEmail,
              targetPlaceId: snapshot.targetPlaceId || cleanTargetPlaceId,
              status: 'ACTIVE',
              lastRank: snapshot.myRank,
              lastSnapshot: jsonSnapshot,
              weeklySentCount: 0,
              maxWeeklyCount: MAX_WEEKLY_REPORTS,
              nextRunAt,
              consecutiveFailures: 0,
              unsubscribedAt: null,
            },
          })
          subscriptionId = upserted.id
        } catch (subDbErr) {
          if (!dbErrorReason) {
            dbErrorReason = subDbErr instanceof Error ? subDbErr.message : '구독 DB 저장 오류'
          }
          console.error('[Leads API] PlaceReportSubscription upsert error:', subDbErr)
        }

        const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://www.postsyncapp.com').replace(/\/+$/, '')
        const unsubscribeUrl = `${siteUrl}/api/reports/unsubscribe?token=${subToken}`
        const builtEmail = buildInitialPlaceReportEmail({
          report,
          snapshot,
          unsubscribeUrl,
          maxWeeklyCount: MAX_WEEKLY_REPORTS,
        })

        const sendResult = await sendResendEmail({
          to: cleanEmail,
          subject: builtEmail.subject,
          html: builtEmail.html,
          text: builtEmail.text,
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        })

        if (sendResult.ok) {
          emailStatus = EMAIL_REPORT_STATUS.SENT
          if (subscriptionId) {
            await prisma.placeReportSubscription
              .update({
                where: { id: subscriptionId },
                data: { initialSentAt: new Date() },
              })
              .catch((updErr) => {
                console.warn('[Leads API] initialSentAt update error:', updErr)
              })
          }
        } else {
          emailStatus = EMAIL_REPORT_STATUS.QUEUED_FALLBACK
          emailSendError = sendResult.error || `HTTP ${sendResult.status}`
        }
      } catch (reportErr) {
        emailStatus = EMAIL_REPORT_STATUS.QUEUED_FALLBACK
        emailSendError = reportErr instanceof Error ? reportErr.message : '순위 실측 조회 지연'
        console.error('[Leads API] Initial place report build/send error:', reportErr)
      }
    }

    // 3. 외부 관리자 알림 병렬 발송 (Telegram + Resend 관리자 알림)
    const adminEmail = process.env.ADMIN_EMAIL || 'support@postsyncapp.com'
    const notificationTasks: Promise<unknown>[] = []

    const dbStatusLine = savedLeadId
      ? `✅ DB 암호화 저장 완료 (ID: ${savedLeadId})`
      : `⚠️ DB 저장 실패 (Supabase 연결 점검 필요${dbErrorReason ? ` · ${dbErrorReason.slice(0, 80)}` : ''})`

    const emailStatusLine =
      isEmailReportLead || shouldAutoLinkWeeklyEmail
        ? emailStatus === EMAIL_REPORT_STATUS.SENT
          ? `📬 고객 1차 비교 리포트 자동 발송 완료 (구독 ID: ${subscriptionId || '미저장'})`
          : `⚠️ 고객 리포트 자동 발송 미실행 (${emailNotice || emailSendError || '원인 미상'})`
        : ''

    const headerLabel = isKakaoSub
      ? `💬 [플레이스 일일 순위·경쟁사 알림 출시 사전 대기 신청]`
      : `📩 [플레이스 사전·문의 접수 · ${toolSource.toUpperCase()}]`
    const tgMsg =
      `${headerLabel}\n\n` +
      `🏪 상호/성함: ${cleanBusinessName || cleanName}\n` +
      `📱 휴대폰: ${cleanPhone || '미기재'}\n` +
      (hasValidEmail ? `📧 이메일: ${cleanEmail}\n` : '') +
      (budgetRangeStr ? `💰 월 가용 예산: ${budgetRangeStr}\n` : '') +
      (storeStatusStr ? `📊 매장 상태: ${storeStatusStr}\n` : '') +
      (callbackTimeStr ? `⏰ 희망 연락시간: ${callbackTimeStr}\n` : '') +
      `📌 신청 유형: ${inquiryTypeStr || leadType || '출시 사전 알림 신청'}\n` +
      `📝 상세 진단/요청 내역:\n${cleanMessage || '상세 내용 없음'}\n\n` +
      `⏱ 접수일시: ${nowTime}\n` +
      dbStatusLine +
      (emailStatusLine ? `\n${emailStatusLine}` : '')

    notificationTasks.push(sendTelegramAdminAlert(tgMsg))

    if (process.env.RESEND_API_KEY) {
      notificationTasks.push(
        sendResendEmail({
          to: [adminEmail],
          from: 'PostSync 알림 <support@postsyncapp.com>',
          subject: `📩 [${isKakaoSub ? '사전 알림 대기' : '문의 접수'}] ${cleanBusinessName || cleanName} · ${inquiryTypeStr || leadType}`,
          html: `
            <div style="font-family: sans-serif; font-size: 15px; line-height: 1.7; color: #334155; padding: 20px;">
              <h2 style="color: #1e3a8a;">🔔 PostSync ${isKakaoSub ? '출시 사전 알림 대기 신청' : '문의 접수'}</h2>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin: 16px 0;">
                <p><strong>유입 출처:</strong> ${escapeHtml(toolSource)}</p>
                <p><strong>상호명/성함:</strong> ${escapeHtml(cleanBusinessName || cleanName)}</p>
                <p><strong>휴대폰 번호:</strong> ${escapeHtml(cleanPhone || '미기재')}</p>
                <p><strong>이메일:</strong> ${escapeHtml(cleanEmail || '미기재')}</p>
                ${inquiryTypeStr ? `<p><strong>신청 유형:</strong> ${escapeHtml(inquiryTypeStr)}</p>` : ''}
                ${cleanMessage ? `<div style="margin-top:12px; padding:12px; background:#ffffff; border:1px solid #cbd5e1; border-radius:6px; font-size:14px; white-space:pre-wrap;"><strong>진단 데이터 및 요청 내용:</strong><br/>${escapeHtml(cleanMessage)}</div>` : ''}
                <p><strong>DB 저장:</strong> ${escapeHtml(dbStatusLine)}</p>
                ${emailStatusLine ? `<p><strong>고객 메일 발송:</strong> ${escapeHtml(emailStatusLine)}</p>` : ''}
                <p><strong>접수 일시:</strong> ${escapeHtml(nowTime)}</p>
              </div>
            </div>
          `,
        })
      )
    }

    if (notificationTasks.length > 0) {
      await Promise.allSettled(notificationTasks)
    }

    const weeklyReportLinked = Boolean(
      shouldAutoLinkWeeklyEmail && (emailStatus === EMAIL_REPORT_STATUS.SENT || subscriptionId)
    )

    return NextResponse.json({
      success: true,
      message: isKakaoSub
        ? weeklyReportLinked
          ? '출시 사전 알림 신청과 무료 주간 이메일 리포트 연동이 완료되었습니다.'
          : '출시 사전 알림 신청이 접수되었습니다.'
        : isEmailReportLead
          ? emailStatus === EMAIL_REPORT_STATUS.SENT
            ? '비교 리포트가 이메일로 발송되었습니다.'
            : '리포트 신청이 접수되었습니다.'
          : '문의가 정상 접수되었습니다.',
      email: cleanEmail || null,
      phone: cleanPhone || null,
      leadType,
      leadId: savedLeadId,
      ...(isEmailReportLead || shouldAutoLinkWeeklyEmail
        ? { emailStatus, subscriptionId, weeklyReportLinked, emailNotice }
        : {}),
    })
  } catch (err: unknown) {
    console.error('[Leads API Exception]:', err)
    return NextResponse.json(
      { error: '요청 처리 중 서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' },
      { status: 500 }
    )
  }
}
