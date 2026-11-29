export interface ResendEmailParams {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
  headers?: Record<string, string>;
}

export interface ResendSendResult {
  ok: boolean;
  id: string | null;
  status: number;
  error: string | null;
  skippedNoKey?: boolean;
}

export async function sendResendEmail(params: ResendEmailParams): Promise<ResendSendResult> {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      id: null,
      status: 0,
      error: 'RESEND_API_KEY 미설정',
      skippedNoKey: true,
    };
  }

  const fromAddress =
    params.from?.trim() ||
    process.env.REPORT_FROM_EMAIL?.trim() ||
    'PostSync 리포트 <support@postsyncapp.com>';

  const recipients = Array.isArray(params.to) ? params.to : [params.to];

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress,
        to: recipients,
        subject: params.subject,
        html: params.html,
        ...(params.text ? { text: params.text } : {}),
        ...(params.headers ? { headers: params.headers } : {}),
      }),
      signal: AbortSignal.timeout(12000),
    });

    const rawText = await res.text();
    let parsed: { id?: string; message?: string; name?: string } | null = null;
    try {
      parsed = JSON.parse(rawText) as { id?: string; message?: string; name?: string };
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const errDetail = parsed?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
      console.error(`[Resend API Error] status=${res.status}: ${errDetail}`);
      return {
        ok: false,
        id: null,
        status: res.status,
        error: errDetail,
      };
    }

    return {
      ok: true,
      id: parsed?.id || null,
      status: res.status,
      error: null,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Resend 요청 네트워크 오류';
    console.error('[Resend API Exception]:', err);
    return {
      ok: false,
      id: null,
      status: 0,
      error: message,
    };
  }
}

export async function sendTelegramAdminAlert(text: string): Promise<{ ok: boolean; error: string | null }> {
  const tgToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!tgToken || !tgChatId) {
    return { ok: false, error: 'TELEGRAM 환경변수 미설정' };
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: tgChatId,
        text,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const errMsg = `Telegram HTTP ${res.status}: ${body.slice(0, 200)}`;
      console.error('[Telegram Admin Alert Error]:', errMsg);
      return { ok: false, error: errMsg };
    }
    return { ok: true, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Telegram 네트워크 오류';
    console.error('[Telegram Admin Alert Exception]:', err);
    return { ok: false, error: message };
  }
}
