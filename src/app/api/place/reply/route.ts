import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  getClientIp,
  checkPersistentIpRateLimit,
  isCrossSiteBrowserRequest,
} from '@/lib/rateLimit';

export const maxDuration = 30;

const ReplyRequestSchema = z.object({
  storeName: z.string().optional().default(''),
  customerReview: z.string().optional().default(''),
  keyword: z.string().optional().default(''),
  tone: z.enum(['friendly', 'polite', 'witty', 'complaint']).optional().default('friendly'),
  mode: z.enum(['review', 'news', 'intro']).optional().default('review'),
});

type JosaPair = '을/를' | '이/가' | '은/는' | '과/와';
type ReplyMode = 'review' | 'news' | 'intro';
type ReplyTone = 'friendly' | 'polite' | 'witty' | 'complaint';
type ReplySource = 'gemini' | 'openai' | 'template';

interface ReplyCardItem {
  type: string;
  text: string;
}

interface NewsDraftResult {
  title: string;
  content: string;
  hashtags: string[];
}

interface IntroDraftResult {
  oneLineIntro: string;
  fullDescription: string;
  charCount: number;
  recommendedKeywords: string[];
}

function hasBatchim(word: string): boolean {
  const cleaned = word.trim().replace(/[\s"'`)\]}.,!?]+$/g, '');
  if (!cleaned) return false;
  const lastChar = cleaned.slice(-1);
  const code = lastChar.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) {
    return (code - 0xac00) % 28 !== 0;
  }
  if (/[013678lmnrLMNR]/.test(lastChar)) {
    return true;
  }
  return false;
}

function withJosa(word: string, pair: JosaPair): string {
  const trimmed = word.trim();
  if (!trimmed) return '';
  const [consonantForm, vowelForm] = pair.split('/') as [string, string];
  return `${trimmed}${hasBatchim(trimmed) ? consonantForm : vowelForm}`;
}

function generateFallbackReplies(
  store: string,
  review: string,
  kw: string,
  tone: ReplyTone
): ReplyCardItem[] {
  const storeLabel = store || '저희 매장';
  const kwSnippet = kw ? `${withJosa(kw, '을/를')} 기억하고 ` : '';
  const reviewTopic = review
    ? `"${review.slice(0, 32)}${review.length > 32 ? '...' : ''}"라고 남겨주신 말씀`
    : '정성 어린 리뷰';

  if (tone === 'complaint') {
    return [
      {
        type: '정중·사과형',
        text: `안녕하세요 고객님, ${storeLabel}입니다.\n소중한 발걸음을 해주셨는데 기대에 못 미치는 경험을 드려 진심으로 사과드립니다. ${reviewTopic}은 내부에서 무겁게 확인했으며, 재발하지 않도록 현장 기준을 즉시 다시 점검하겠습니다. 다음에는 한층 나아진 모습으로 인사드리겠습니다.`,
      },
      {
        type: '원인점검·개선형',
        text: `고객님 안녕하세요, ${storeLabel}입니다.\n솔직한 의견 남겨주셔서 감사합니다. 말씀해 주신 불편 사항은 운영 전반을 돌아보는 계기로 삼아 순차 개선하고 있습니다. 너그러운 양해를 부탁드리며, 다시 방문하실 때 더 편안한 시간 보내실 수 있도록 세심히 살피겠습니다.`,
      },
      {
        type: '경청·책임응대형',
        text: `안녕하세요, ${storeLabel} 매니저입니다.\n방문 중 아쉽고 불편한 점을 겪으신 점 깊이 사과드립니다. 고객님께서 짚어주신 부분은 담당 스태프와 바로 공유해 시정 조치를 진행하겠습니다. 소중한 시간 내어 피드백을 주셔서 감사드립니다.`,
      },
    ];
  }

  if (tone === 'witty') {
    return [
      {
        type: '센스·유쾌형',
        text: `우와 고객님! 남겨주신 리뷰 읽고 ${storeLabel} 식구들 모두 기분이 한껏 올라갔습니다! 😊 ${kwSnippet}찾아주신 것도 반가운데 ${reviewTopic}까지 더해져 큰 힘이 됩니다. 다음 방문에도 기분 좋은 에너지로 맞이할게요!`,
      },
      {
        type: '친근·공감형',
        text: `칭찬은 ${storeLabel}도 힘내게 만듭니다! 🙌 소중한 시간을 내어 생생한 후기를 남겨주셔서 감사해요. 기분 좋게 기억해 주신 만큼 다음에도 후회 없는 시간으로 보답하겠습니다. 조만간 또 뵙길 기다릴게요!`,
      },
      {
        type: '담백·유머형',
        text: `정성스러운 리뷰 덕분에 오늘 하루 피로가 싹 풀렸습니다! ${kw ? `${withJosa(kw, '을/를')} 떠올릴 때 가장 먼저 생각나는 ` : ''}${storeLabel} 되도록 초심 잃지 않고 꼼꼼하게 준비하고 있겠습니다. 오늘도 좋은 하루 보내세요!`,
      },
    ];
  }

  if (tone === 'polite') {
    return [
      {
        type: '정중·격조형',
        text: `안녕하십니까, ${storeLabel}입니다.\n귀한 시간 내어 방문해 주시고 ${reviewTopic}까지 남겨주셔서 깊이 감사드립니다. ${kwSnippet}저희 공간을 선택해 주신 만큼 늘 일관된 품질과 정중한 응대로 보답하겠습니다. 늘 평안하시길 바랍니다.`,
      },
      {
        type: '신뢰·단정형',
        text: `안녕하세요, ${storeLabel}입니다.\n머무르신 시간이 기분 좋은 기억으로 남으신 것 같아 큰 보람을 느낍니다. 앞으로도 ${kw ? `${kw} 상권에서 믿고 찾을 수 있는 매장으로서 ` : ''}기본과 정성을 지키겠습니다. 소중한 후기에 다시 한번 감사드립니다.`,
      },
      {
        type: '정성·감사형',
        text: `소중한 방문자 리뷰를 남겨주셔서 감사드립니다.\n${withJosa(storeLabel, '을/를')} 찾아주신 믿음에 부응할 수 있도록 매 순간 세심하게 준비하겠습니다. 편안한 시간이 필요하실 때 언제든 다시 들러주십시오. 정성을 다해 모시겠습니다.`,
      },
    ];
  }

  return [
    {
      type: '정성·감동형',
      text: `안녕하세요 고객님, ${storeLabel}입니다 😊\n소중한 방문에 이어 따뜻한 리뷰까지 남겨주셔서 정말 큰 힘이 됩니다! ${kwSnippet}찾아주신 발걸음이 아깝지 않도록 언제 오셔도 만족스러운 품질과 서비스로 준비하고 있겠습니다. 늘 건강하고 기분 좋은 하루 보내세요!`,
    },
    {
      type: '친근·재방문형',
      text: `방문해 주셔서 진심으로 감사드려요, 고객님! 🥰\n${reviewTopic}을 읽으며 저희도 무척 뿌듯했습니다. 다음 방문 시에도 편안하고 만족스러운 시간을 보내실 수 있도록 꼼꼼히 챙기겠습니다. 조만간 반가운 얼굴로 다시 뵙겠습니다!`,
    },
    {
      type: '간결·임팩트형',
      text: `감사합니다 고객님! 남겨주신 소중한 후기에 보답할 수 있도록 ${kw ? `${kw} 대표 매장에 걸맞은 ` : ''}신선한 준비와 친절한 응대로 늘 기다리고 있겠습니다. 기분 좋은 하루 보내세요!`,
    },
  ];
}

function generateFallbackNews(store: string, topic: string, kw: string): NewsDraftResult {
  const storeLabel = store || '저희 매장';
  const topicLabel = topic || '이번 주 매장 안내 및 이용 소식';
  const kwSnippet = kw ? ` [${kw}]` : '';
  const cleanStoreTag = storeLabel.replace(/\s+/g, '');
  const cleanKwTag = kw ? kw.replace(/\s+/g, '') : '동네추천';

  return {
    title: `${storeLabel}${kwSnippet} ${topicLabel.slice(0, 26)}`,
    content: [
      `안녕하세요, ${storeLabel}입니다.`,
      '',
      `새로운 한 주를 맞아 ${withJosa(storeLabel, '을/를')} 찾아주시는 고객분들께 소식을 전해드립니다.`,
      '',
      `[안내 내용]`,
      `• ${topicLabel}`,
      `• 방문 전 영업시간 및 휴무일을 플레이스 정보 탭에서 먼저 확인하시면 보다 편하게 이용하실 수 있습니다.`,
      `• 단체 방문이나 문의 사항은 매장 대표번호로 미리 연락 주시면 원활히 안내해 드리겠습니다.`,
      '',
      `늘 정성을 다해 준비하겠습니다. ${kw ? `${kw} 방문 시 편하게 들러주세요.` : '편안한 시간 보내러 오세요.'}`,
    ].join('\n'),
    hashtags: ['스마트플레이스', cleanStoreTag, cleanKwTag, '매장소식', '방문안내'],
  };
}

function generateFallbackIntro(store: string, strengths: string, kw: string): IntroDraftResult {
  const storeLabel = store || '우리 매장';
  const kwLabel = kw || '지역 대표 매장';
  const customPoints = strengths
    ? strengths
        .split(/\n|,|·/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [
        '당일 준비한 신선한 재료와 정직한 조리·관리 원칙',
        '혼자 방문부터 지인·가족 모임까지 편안하게 머물 수 있는 공간 구성',
        '방문 전 확인하기 쉬운 명확한 메뉴·이용 안내',
      ];

  const fullText = [
    `[${kwLabel}] 정직한 기본과 세심한 응대로 보답하는 '${storeLabel}'입니다.`,
    `${withJosa(kwLabel, '을/를')} 검색해 ${withJosa(storeLabel, '을/를')} 찾아주신 모든 고객분께 기분 좋은 방문 경험이 될 수 있도록 매일 현장을 꼼꼼히 챙기고 있습니다.`,
    '',
    '────────────────────',
    `1. '${storeLabel}'만의 핵심 강점`,
    '────────────────────',
    ...customPoints.map((pt, i) => `• [포인트 0${i + 1}] ${pt}`),
    `일시적인 유행이나 과장된 문구보다 한 번 방문하신 분이 다시 찾고 싶은 '${kwLabel}'의 기준점이 되는 것을 목표로 운영합니다.`,
    '',
    '────────────────────',
    `2. 이런 분들께 '${storeLabel}' 방문을 추천합니다`,
    '────────────────────',
    `• ${kwLabel} 인근에서 기본기가 탄탄하고 편안한 매장을 찾으시는 분`,
    '• 가족 외식, 지인 모임, 데이트 등 다양한 방문 목적에 맞는 공간을 원하시는 분',
    '• 명확한 이용 안내와 깔끔한 매장 환경에서 기분 좋은 시간을 보내고 싶으신 분',
    '',
    '────────────────────',
    '3. 방문 전 체크 및 이용 안내',
    '────────────────────',
    `• 상호명: ${storeLabel} (${kwLabel})`,
    '• 오시는 길: 네이버 지도에서 매장명을 검색하시면 도보·차량 길찾기를 바로 확인하실 수 있습니다.',
    '• [안내: 영업시간 · 브레이크타임 · 주차 가능 여부 · 예약/쿠폰 운영 여부를 매장 실제 기준에 맞게 수정해 주세요]',
    '',
    `오늘도 ${withJosa(storeLabel, '을/를')} 찾아주시는 발걸음에 진심으로 감사드리며, 언제 오셔도 변함없는 정성으로 맞이하겠습니다.`,
  ].join('\n');

  const baseKw = kw ? kw.replace(/\s+/g, '') : '플레이스추천';
  const cleanStore = storeLabel.replace(/\s+/g, '');

  return {
    oneLineIntro: `${kwLabel} 정직한 품질과 세심한 서비스로 인사드리는 ${storeLabel}입니다.`,
    fullDescription: fullText,
    charCount: fullText.length,
    recommendedKeywords: [
      kw || storeLabel,
      `${baseKw}추천`,
      `${baseKw}맛집`,
      cleanStore,
      `${baseKw}모임`,
    ].slice(0, 5),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateAndNormalizeResult(
  mode: ReplyMode,
  rawJsonText: string
): ReplyCardItem[] | NewsDraftResult | IntroDraftResult | null {
  const cleaned = rawJsonText.replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!cleaned) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (mode === 'review') {
    const arrCandidate = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.replies)
        ? parsed.replies
        : null;
    if (!arrCandidate || arrCandidate.length === 0) return null;

    const normalized: ReplyCardItem[] = [];
    for (let i = 0; i < arrCandidate.length; i += 1) {
      const item = arrCandidate[i];
      if (!isRecord(item)) continue;
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      const type = typeof item.type === 'string' ? item.type.trim() : `스타일 ${i + 1}`;
      if (text) {
        normalized.push({ type, text });
      }
    }
    return normalized.length > 0 ? normalized : null;
  }

  if (mode === 'news') {
    if (!isRecord(parsed)) return null;
    const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
    const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
    if (!title || !content) return null;
    const hashtags = Array.isArray(parsed.hashtags)
      ? parsed.hashtags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : [];
    return { title, content, hashtags };
  }

  if (!isRecord(parsed)) return null;
  const fullDescription =
    typeof parsed.fullDescription === 'string' ? parsed.fullDescription.trim() : '';
  if (!fullDescription) return null;
  const oneLineIntro = typeof parsed.oneLineIntro === 'string' ? parsed.oneLineIntro.trim() : '';
  const recommendedKeywords = Array.isArray(parsed.recommendedKeywords)
    ? parsed.recommendedKeywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : [];
  return {
    oneLineIntro,
    fullDescription,
    charCount: fullDescription.length,
    recommendedKeywords,
  };
}

function buildPrompt(
  mode: ReplyMode,
  store: string,
  review: string,
  kw: string,
  tone: ReplyTone,
  requireObjectWrapper: boolean
): string {
  if (mode === 'intro') {
    return `너는 대한민국 네이버 스마트플레이스 SEO 카피라이터다.
매장명: "${store || '우리 매장'}"
타깃 검색 키워드: "${kw || '지역 대표 매장'}"
매장 강점/정보: "${review || '정직한 품질과 편안한 이용 환경'}"

조건:
1. 첫 3줄 안에 타깃 검색 키워드와 매장명을 자연스럽게 배치하고, 한국어 조사(은/는, 이/가, 을/를)를 정확히 맞춘다.
2. 입력되지 않은 예약·쿠폰·주차·할인 혜택을 사실인 것처럼 지어내지 않는다. 필요한 영업정보는 [영업시간·주차 안내 입력]처럼 표시한다.
3. 과장·절대 표현(최고, 1위, 최초, 100%, 무조건, 완치)과 영문 엠대시를 사용하지 않는다.
4. 공백 포함 1,200~1,800자 내외로 가독성 있게 작성한다.
5. 아래 JSON 객체만 반환하라:
{"oneLineIntro":"한줄 소개(120자 이내)","fullDescription":"상세설명 본문","recommendedKeywords":["키워드1","키워드2","키워드3","키워드4","키워드5"]}`;
  }

  if (mode === 'news') {
    return `너는 대한민국 네이버 스마트플레이스 운영 카피라이터다.
매장명: "${store || '우리 매장'}"
새소식 주제/내용: "${review || '이번 주 매장 안내 소식'}"
타깃 검색 키워드: "${kw || '지역 매장'}"

조건:
1. 입력되지 않은 무료 쿠폰·할인을 임의로 지어내지 않는다.
2. 한국어 조사(은/는, 이/가, 을/를)를 정확히 맞추고 과장 표현(최고, 1위, 100%)을 쓰지 않는다.
3. 모바일에서 읽기 좋게 본문 300~500자로 작성한다.
4. 아래 JSON 객체만 반환하라:
{"title":"제목(30자 이내)","content":"본문(300~500자)","hashtags":["태그1","태그2","태그3"]}`;
  }

  const reviewFormat = requireObjectWrapper
    ? '{"replies":[{"type":"정성·감동형","text":"답글 내용"},{"type":"친근·재방문형","text":"답글 내용"},{"type":"간결·임팩트형","text":"답글 내용"}]}'
    : '[{"type":"정성·감동형","text":"답글 내용"},{"type":"친근·재방문형","text":"답글 내용"},{"type":"간결·임팩트형","text":"답글 내용"}]';

  return `너는 대한민국 네이버 스마트플레이스 고객 응대 카피라이터다.
매장명: "${store || '우리 매장'}"
고객 영수증 리뷰: "${review || '음식도 맛있고 직원분들도 친절해서 좋았습니다.'}"
타깃 키워드(자연스럽게 1회 반영): "${kw || ''}"
답변 톤: "${tone}" (friendly: 친근·다정, polite: 정중·격조, witty: 센스·위트, complaint: 불만·정중사과)

조건:
1. 고객 리뷰의 핵심 내용을 자연스럽게 받아주고 복사-붙여넣기 느낌을 피한다.
2. 한국어 조사(은/는, 이/가, 을/를)를 정확히 맞추고, 매장이 제공하지 않는 쿠폰/예약 혜택을 임의로 지어내지 않는다.
3. 서로 다른 3가지 스타일의 답글을 아래 JSON 형식으로만 순수 반환하라:
${reviewFormat}`;
}

export async function POST(req: Request) {
  try {
    if (isCrossSiteBrowserRequest(req)) {
      return NextResponse.json(
        { error: '허용되지 않은 요청 출처입니다.' },
        { status: 403 }
      );
    }

    const clientIp = getClientIp(req);
    const minCheck = await checkPersistentIpRateLimit('reply_min', clientIp, 8, 60000);
    if (!minCheck.allowed) {
      return NextResponse.json(
        { error: `요청이 너무 빈번합니다. ${minCheck.remainingSec}초 후 다시 시도해 주세요.` },
        { status: 429 }
      );
    }

    const dayCheck = await checkPersistentIpRateLimit('reply_day', clientIp, 40, 24 * 60 * 60 * 1000);
    if (!dayCheck.allowed) {
      return NextResponse.json(
        { error: '일일 AI 답글·소개글 생성 한도(40회)를 초과했습니다. 내일 다시 이용해 주세요.' },
        { status: 429 }
      );
    }

    const rawBody: unknown = await req.json().catch(() => null);
    const parsedBody = ReplyRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: '입력 형식이 올바르지 않습니다. 선택 옵션과 텍스트 길이를 확인해 주세요.' },
        { status: 400 }
      );
    }

    const body = parsedBody.data;
    const store = body.storeName.trim().slice(0, 50);
    const review = body.customerReview.trim().slice(0, 500);
    const kw = body.keyword.trim().slice(0, 40);
    const tone = body.tone;
    const mode = body.mode;

    const geminiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
    const openAiKey = (process.env.OPENAI_API_KEY || '').trim();

    let source: ReplySource = 'template';
    let aiResult: ReplyCardItem[] | NewsDraftResult | IntroDraftResult | null = null;

    // 1차 엔진: Gemini 2.5 Flash (thinking off · JSON 강제)
    if (geminiKey) {
      try {
        const prompt = buildPrompt(mode, store, review, kw, tone, false);
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.7,
                maxOutputTokens: mode === 'intro' ? 2500 : 1200,
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingBudget: 0 },
              },
            }),
            signal: AbortSignal.timeout(15000),
          }
        );

        if (geminiRes.ok) {
          const geminiData = (await geminiRes.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const textOut = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const validated = validateAndNormalizeResult(mode, textOut);
          if (validated) {
            aiResult = validated;
            source = 'gemini';
          }
        } else {
          console.warn(`[Reply API Gemini HTTP ${geminiRes.status}]`);
        }
      } catch (geminiErr) {
        console.warn('[Reply API Gemini error]:', geminiErr);
      }
    }

    // 2차 엔진: OpenAI gpt-4o-mini 폴백
    if (!aiResult && openAiKey) {
      try {
        const prompt = buildPrompt(mode, store, review, kw, tone, true);
        const openAiRes = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openAiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            temperature: 0.7,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'user', content: prompt },
            ],
          }),
          signal: AbortSignal.timeout(12000),
        });

        if (openAiRes.ok) {
          const openAiData = (await openAiRes.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const textOut = openAiData.choices?.[0]?.message?.content || '';
          const validated = validateAndNormalizeResult(mode, textOut);
          if (validated) {
            aiResult = validated;
            source = 'openai';
          }
        } else {
          console.warn(`[Reply API OpenAI HTTP ${openAiRes.status}]`);
        }
      } catch (openAiErr) {
        console.warn('[Reply API OpenAI error]:', openAiErr);
      }
    }

    if (aiResult) {
      return NextResponse.json({ success: true, mode, source, data: aiResult });
    }

    // 3차 엔진: 조사 정합성·금칙어 안전성을 보장하는 템플릿 폴백
    if (mode === 'intro') {
      return NextResponse.json({
        success: true,
        mode: 'intro',
        source: 'template',
        data: generateFallbackIntro(store, review, kw),
      });
    }
    if (mode === 'news') {
      return NextResponse.json({
        success: true,
        mode: 'news',
        source: 'template',
        data: generateFallbackNews(store, review, kw),
      });
    }
    return NextResponse.json({
      success: true,
      mode: 'review',
      source: 'template',
      data: generateFallbackReplies(store, review, kw, tone),
    });
  } catch (err: unknown) {
    console.error('[Reply API Exception]:', err);
    return NextResponse.json(
      { error: '답글 생성 중 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' },
      { status: 500 }
    );
  }
}
