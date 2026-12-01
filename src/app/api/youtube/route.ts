// ============================================
// API: YouTube 메타데이터 가져오기 & 언어별 번역
// ============================================
// action: 'fetch'     → YouTube Data API v3로 제목/설명/썸네일 수집
// action: 'translate' → 제목/설명을 한 개 언어로 번역 (브라우저가 언어별로 동시에 호출)

import { NextRequest, NextResponse } from 'next/server';
import { callGemini } from '@/lib/ai-clients';
import { getYouTubeTranslationPrompt } from '@/lib/prompts';
import { YOUTUBE_LANGUAGES } from '@/types';
import { requireSession, readJson, errorResponse, HttpError } from '@/lib/server-utils';

export const maxDuration = 60;

/** YouTube URL에서 Video ID 추출 */
function extractVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/,
    /(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
    /(?:youtube\.com\/live\/)([a-zA-Z0-9_-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) return match[1];
  }
  return null;
}

/** YouTube Data API로 영상 정보 가져오기 */
async function fetchYouTubeMetadata(videoId: string) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new HttpError(500, 'YOUTUBE_API_KEY가 설정되지 않았습니다.');

  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${encodeURIComponent(apiKey)}`;
  // API 키에 "웹사이트(HTTP 리퍼러)" 제한이 걸려 있으면 서버 요청은 리퍼러가 없어 403으로 막힌다.
  // 앱 주소를 Referer로 실어 보내, 키 제한 목록에 앱 도메인이 있으면 통과하도록 한다.
  const appOrigin = getAppOrigin();
  const response = await fetch(url, appOrigin ? { headers: { Referer: `${appOrigin}/` } } : undefined);
  if (!response.ok) throw await youtubeApiError(response);

  const data = await response.json();
  if (!data.items || data.items.length === 0) {
    throw new HttpError(404, '영상을 찾을 수 없습니다. URL을 확인해주세요. (비공개 영상은 가져올 수 없습니다)');
  }

  const snippet = data.items[0].snippet;
  return {
    title: snippet.title || '',
    description: snippet.description || '',
    thumbnailUrl: snippet.thumbnails?.maxres?.url || snippet.thumbnails?.high?.url || '',
  };
}

/** 앱의 공개 주소 (Referer 헤더용) */
function getAppOrigin(): string | null {
  const raw = process.env.NEXTAUTH_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : '');
  try {
    return raw ? new URL(raw).origin : null;
  } catch {
    return null;
  }
}

/** Google이 돌려준 오류 사유를 읽어, 무엇을 고쳐야 하는지 알려주는 오류로 변환 */
async function youtubeApiError(response: Response): Promise<HttpError> {
  const status = response.status;
  let reason = '';
  let message = '';
  try {
    const body = await response.json();
    const err = body?.error;
    message = typeof err?.message === 'string' ? err.message : '';
    reason =
      err?.details?.find((d: any) => d?.reason)?.reason ||
      err?.errors?.find((e: any) => e?.reason)?.reason ||
      err?.status ||
      '';
  } catch {
    // 본문이 JSON이 아니면 상태 코드만으로 안내
  }
  console.error('[YouTube API 오류]', status, reason, message);

  const guides: Record<string, string> = {
    API_KEY_HTTP_REFERRER_BLOCKED:
      'API 키에 "웹사이트" 제한이 걸려 있어 서버 요청이 차단되었습니다. Google Cloud Console > 사용자 인증정보 > 해당 키 > "애플리케이션 제한사항"을 "없음"으로 바꿔주세요. (서버에서 쓰는 키이므로 웹사이트 제한은 맞지 않습니다)',
    API_KEY_IP_ADDRESS_BLOCKED:
      'API 키에 "IP 주소" 제한이 걸려 있습니다. Vercel 서버 IP는 계속 바뀌므로 "애플리케이션 제한사항"을 "없음"으로 바꿔주세요.',
    API_KEY_SERVICE_BLOCKED:
      'API 키의 "API 제한사항"에 YouTube Data API v3가 빠져 있습니다. 해당 키 설정에서 YouTube Data API v3를 허용 목록에 추가해주세요.',
    SERVICE_DISABLED:
      '이 API 키의 Google Cloud 프로젝트에서 YouTube Data API v3가 사용 설정되어 있지 않습니다. "API 및 서비스 > 라이브러리"에서 YouTube Data API v3를 "사용"으로 설정해주세요.',
    accessNotConfigured:
      '이 API 키의 Google Cloud 프로젝트에서 YouTube Data API v3가 사용 설정되어 있지 않습니다. "API 및 서비스 > 라이브러리"에서 YouTube Data API v3를 "사용"으로 설정해주세요.',
    quotaExceeded: 'YouTube API 일일 할당량을 모두 썼습니다. 한국 시간 오후 4~5시(태평양 자정)에 초기화됩니다.',
    dailyLimitExceeded: 'YouTube API 일일 할당량을 모두 썼습니다. 한국 시간 오후 4~5시(태평양 자정)에 초기화됩니다.',
    rateLimitExceeded: 'YouTube API 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
    API_KEY_INVALID: 'YOUTUBE_API_KEY 값이 올바르지 않습니다. Vercel 환경변수의 키를 확인해주세요.',
    keyInvalid: 'YOUTUBE_API_KEY 값이 올바르지 않습니다. Vercel 환경변수의 키를 확인해주세요.',
    ACCESS_DENIED:
      'Google이 이 API 키를 YouTube용으로 인정하지 않았습니다. Google Cloud Console에서 YouTube Data API v3가 "사용" 상태인 프로젝트에 새 API 키를 만들고(서비스 계정 연결 체크 해제, 애플리케이션 제한사항 "없음"), Vercel 환경변수 YOUTUBE_API_KEY에 넣은 뒤 다시 배포(Redeploy)해주세요.',
  };

  const guide =
    guides[reason] ||
    (/referer|referrer/i.test(message) ? guides.API_KEY_HTTP_REFERRER_BLOCKED : '') ||
    (/has not been used|is disabled/i.test(message) ? guides.SERVICE_DISABLED : '') ||
    (/quota/i.test(message) ? guides.quotaExceeded : '');

  const detail =
    guide ||
    (reason === 'forbidden' ? guides.ACCESS_DENIED : '') ||
    'Google이 요청을 거부했습니다. Google Cloud Console에서 YouTube Data API v3 사용 설정과 API 키 제한을 확인해주세요.';
  const code = reason ? `${status}, ${reason}` : String(status);
  // 키 설정·할당량 문제는 재시도해도 풀리지 않으므로, 브라우저가 자동 재시도하는 502/503/504 대신 500으로 돌려준다
  return new HttpError(500, `YouTube API 오류 (${code}) — ${detail}`);
}

/** AI 응답에서 JSON 객체 추출 (코드블록으로 감싼 경우 등 대응) */
function parseJsonObject(text: string): any {
  const cleaned = text.replace(/```(?:json)?/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('번역 결과(JSON)를 해석할 수 없습니다.');
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireSession();
    const body = await readJson(request);

    if (body.action === 'fetch') {
      const videoId = typeof body.youtubeUrl === 'string' ? extractVideoId(body.youtubeUrl) : null;
      if (!videoId) throw new HttpError(400, '올바른 YouTube URL이 아닙니다.');
      const metadata = await fetchYouTubeMetadata(videoId);
      return NextResponse.json({ success: true, data: { metadata, videoId } });
    }

    if (body.action === 'translate') {
      const title = typeof body.title === 'string' ? body.title.slice(0, 500) : '';
      const description = typeof body.description === 'string' ? body.description.slice(0, 10000) : '';
      if (!title && !description) throw new HttpError(400, '번역할 제목/설명이 없습니다.');

      const lang = YOUTUBE_LANGUAGES.find((l) => l.code === body.languageCode);
      if (!lang) throw new HttpError(400, `지원하지 않는 언어 코드: ${body.languageCode}`);

      const prompt = getYouTubeTranslationPrompt(title, description, lang.nameEn, lang.code);
      let parsed: any;
      try {
        parsed = parseJsonObject(await callGemini(prompt, { json: true }));
      } catch (error) {
        if (error instanceof HttpError) throw error; // 요청 한도 등은 그대로 전달
        // JSON이 깨진 경우 1회 재시도
        parsed = parseJsonObject(await callGemini(prompt, { json: true }));
      }

      const translatedTitle = typeof parsed?.title === 'string' ? parsed.title.trim() : '';
      const translatedDesc = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
      if ((title && !translatedTitle) || (description && !translatedDesc)) {
        throw new Error('번역 결과가 비어 있습니다.');
      }

      return NextResponse.json({
        success: true,
        data: {
          languageCode: lang.code,
          languageName: lang.name,
          title: translatedTitle,
          description: translatedDesc,
        },
      });
    }

    throw new HttpError(400, '알 수 없는 요청입니다.');
  } catch (error) {
    return errorResponse(error, 'YouTube 처리 오류');
  }
}
