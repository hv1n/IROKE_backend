// 시안 만들기 (S-00~S-07): 로그인·DB 없이 동작한다. 비로그인 구분은 x-iroke-client-id.
// 기존 IROKE server/src/app.ts에서 옮긴 그대로 (v2 변경 1·2만 추가).
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  EMBED_MODEL,
  SELFIE_INPUT,
  buildPrompt,
  type AnalyzedField,
  type GenerationResponse,
  type HairMergeResponse,
  type StatusResponse,
} from '../shared/index.js';
import { mergeAnalysis } from '../analysis/classifier.js';
import { cachedClassifiers } from '../analysis/classifierStore.js';
import type { AppDeps } from '../deps.js';
import { analyzers } from '../analysis/index.js';
import { env } from '../env.js';
import { type AppEnv, readJson } from '../http/context.js';
import { fail } from '../http/errors.js';
import { parseImageDataUrl, toDataUrl } from '../lib/dataUrl.js';
import { createDailyLimiter, createWindowLimiter } from '../lib/limit.js';
import { logEvent } from '../lib/log.js';
import {
  parseEmbedding,
  parseFeedback,
  parseHairAnalysis,
  parseProfile,
  parseProfileSource,
  parseStyleSource,
  sanitizeStyleDescription,
  sanitizeStyleTag,
} from '../lib/validate.js';
import { getImageProvider } from '../providers/index.js';
import { ProviderError } from '../providers/types.js';

const ANALYZED: AnalyzedField[] = ['length', 'texture', 'density', 'damage', 'currentLevel'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 클라이언트 IP (Vercel/프록시 헤더 우선). 비로그인 AI 호출 남용 제한 키에 쓴다 */
function callerIp(c: Context<AppEnv>): string {
  const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return fwd || c.req.header('x-real-ip')?.trim() || 'unknown';
}

function safeProviderMessage(err: unknown, fallback: string): string {
  return env.isProduction ? fallback : (err as Error).message;
}

export function creationRoutes(app: Hono<AppEnv>, deps: AppDeps) {
  const limiter = createDailyLimiter(env.generationDailyLimit);
  // 유료 Gemini 모드에서 IP당 분당 버스트 제한 (분석 20회/분, 생성 10회/분)
  const analysisBurst = createWindowLimiter(20, 60_000);
  const generationBurst = createWindowLimiter(10, 60_000);
  const activeClassifiers = cachedClassifiers(deps.classifiers);
  /** on이면 모두, test면 테스트 기기(x-iroke-classifier: test)만 */
  const classifierOn = (c: Context<AppEnv>) => {
    const mode = deps.config.hairClassifier.mode;
    return mode === 'on' || (mode === 'test' && c.req.header('x-iroke-classifier') === 'test');
  };
  /** 지금 전처리 설정에 맞는 활성 분류기 (이 요청에 꺼져 있으면 빈 목록) */
  const usableClassifiers = async (c: Context<AppEnv>) =>
    classifierOn(c) ? (await activeClassifiers()).filter((x) => x.embedModel === EMBED_MODEL) : [];

  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/status', async (c) => {
    const hairClassifier = (await usableClassifiers(c)).length ? { embedModel: EMBED_MODEL } : null;
    return c.json<StatusResponse>({ mode: env.aiMode, promptVersion: env.promptVersion, hairClassifier });
  });

  /** 셀카 모발 분석: 기장·모질·숱·손상도·현재 명도 추정 (사용자 확인용 초안) */
  app.post('/analysis/hair', async (c) => {
    if (env.aiMode === 'gemini' && !analysisBurst.consume(callerIp(c))) {
      return fail(c, 429, 'limit_reached', '잠시 요청이 너무 많음');
    }
    const image = parseImageDataUrl((await readJson(c))?.image);
    if (!image) return fail(c, 400, 'bad_request', 'image(data URL)가 필요함');
    try {
      const analysis = await analyzers.hair(image);
      void logEvent('hair_analysis', { clientId: c.get('clientId'), analysis });
      return c.json(analysis);
    } catch (err) {
      const isTimeout = err instanceof ProviderError && err.code === 'timeout';
      void logEvent('hair_analysis_failed', { clientId: c.get('clientId'), error: (err as Error).message });
      return fail(c, isTimeout ? 504 : 502, isTimeout ? 'timeout' : 'analysis_failed', safeProviderMessage(err, '모발 분석에 실패함'));
    }
  });

  /**
   * Gemini 분석 + 브라우저 전처리 결과(벡터·규칙 특징) → 분류기 확률과 병합한 분석 (기능 플래그 뒤).
   * 사진은 받지 않는다. 벡터는 저장하지 않는다.
   */
  app.post('/analysis/hair/merge', async (c) => {
    if (!classifierOn(c)) return fail(c, 404, 'not_found', '모발 분류기가 꺼져 있음');
    const body = await readJson(c);
    const analysis = parseHairAnalysis(body?.analysis);
    const embedding = body?.embedding === null ? null : parseEmbedding(body?.embedding);
    if (!analysis || embedding === undefined || (body?.embedding !== null && !embedding)) {
      return fail(c, 400, 'bad_request', 'analysis·embedding 형식이 올바르지 않음');
    }
    const merged = mergeAnalysis({
      analysis,
      embedding,
      embedModel: EMBED_MODEL,
      classifiers: await usableClassifiers(c),
      threshold: deps.config.hairClassifier.threshold,
    });
    return c.json<HairMergeResponse>(merged);
  });

  /** 레퍼런스 사진에서 스타일명 3개 추천 + 비슷한 스타일 최대 4개(v2) */
  app.post('/analysis/style', async (c) => {
    if (env.aiMode === 'gemini' && !analysisBurst.consume(callerIp(c))) {
      return fail(c, 429, 'limit_reached', '잠시 요청이 너무 많음');
    }
    const image = parseImageDataUrl((await readJson(c))?.image);
    if (!image) return fail(c, 400, 'bad_request', 'image(data URL)가 필요함');
    try {
      const analysis = await analyzers.style(image);
      void logEvent('style_analysis', { clientId: c.get('clientId'), analysis });
      return c.json(analysis);
    } catch (err) {
      const isTimeout = err instanceof ProviderError && err.code === 'timeout';
      void logEvent('style_analysis_failed', { clientId: c.get('clientId'), error: (err as Error).message });
      return fail(c, isTimeout ? 504 : 502, isTimeout ? 'timeout' : 'analysis_failed', safeProviderMessage(err, '스타일 분석에 실패함'));
    }
  });

  /** 확정 프로필 기록: AI 원본 추정값 + 사용자가 고친 항목 (정확도 집계·파인튜닝용) */
  app.post('/profile-confirmations', async (c) => {
    const body = await readJson(c);
    const profile = parseProfile(body?.profile);
    const profileSource = parseProfileSource(body?.profileSource);
    if (!profile || !profileSource) return fail(c, 400, 'bad_request', 'profile·profileSource 형식이 올바르지 않음');
    await logEvent('profile_confirmed', { clientId: c.get('clientId'), profile, profileSource });
    // 분석 피드백 (분류기 기능이 켜졌을 때만). 실패해도 확정은 막지 않는다
    const feedback = classifierOn(c) && body?.feedback != null ? parseFeedback(body.feedback) : null;
    if (feedback) {
      const { record } = feedback;
      const finalValues = Object.fromEntries(ANALYZED.map((f) => [f, profile[f] ?? null])) as Record<AnalyzedField, string | number | null>;
      try {
        await deps.classifiers.insertFeedback({
          clientId: c.get('clientId'),
          userId: null,
          captureMethod: feedback.captureMethod,
          promptVersion: env.promptVersion,
          geminiValues: record.gemini,
          embedModel: record.embedModel,
          classifierValues: record.classifierValues,
          lengthClassifierId: record.lengthClassifierId,
          textureClassifierId: record.textureClassifierId,
          mergeThreshold: record.threshold,
          mergedValues: record.merged,
          finalValues,
          needsCheck: feedback.needsCheck,
          editedFields: ANALYZED.filter((f) => finalValues[f] !== record.merged[f]),
        });
      } catch (err) {
        console.error('[feedback] 기록 실패', (err as Error).message);
      }
    }
    return c.body(null, 204);
  });

  /** 시안 생성. 프롬프트는 서버에서 만든다 (클라이언트가 임의 프롬프트를 보낼 수 없음). 자동 재시도 없음. */
  app.post('/generations', async (c) => {
    const body = await readJson(c);
    const selfie = parseImageDataUrl(body?.selfie);
    const profile = parseProfile(body?.profile);
    const styleTag = sanitizeStyleTag(body?.styleTag);
    const styleSource = parseStyleSource(body?.styleSource);
    if (!selfie || !profile || !styleTag || !styleSource) {
      return fail(c, 400, 'bad_request', 'selfie·reference·profile·styleTag·styleSource 형식이 올바르지 않음');
    }
    // v2: 비슷한 스타일을 고르면 레퍼런스 사진 대신 특징 한 줄로 만든다 (레퍼런스는 보내도 쓰지 않음)
    const fromSimilar = styleSource.chosen === 'similar';
    const reference = fromSimilar ? undefined : parseImageDataUrl(body?.reference);
    const styleDescription = fromSimilar ? sanitizeStyleDescription(body?.styleDescription) : null;
    if (fromSimilar ? !styleDescription : !reference) {
      return fail(c, 400, 'bad_request', fromSimilar ? '비슷한 스타일은 styleDescription이 필요함' : 'selfie·reference·profile·styleTag·styleSource 형식이 올바르지 않음');
    }
    const profileSource = parseProfileSource(body?.profileSource);
    if (!profileSource) return fail(c, 400, 'profile_not_confirmed', '모발 프로필 확인 단계를 거치지 않음');

    const clientId = c.get('clientId');
    const ip = callerIp(c);
    if (env.aiMode === 'gemini' && !generationBurst.consume(ip)) return fail(c, 429, 'limit_reached', '잠시 요청이 너무 많음');
    // 하루 한도는 브라우저(clientId) 기준. IP를 섞으면 IP나 clientId 중 하나만 바꿔도 횟수가 초기화된다 (IP 폭주는 위 burst가 막음).
    // ID가 없는 요청은 모두 'anonymous'라 서로 한도를 나눠 쓰지 않도록 IP로 구분한다.
    const dailyKey = clientId === 'anonymous' ? `anonymous:${ip}` : clientId;
    if (!limiter.allows(dailyKey)) return fail(c, 429, 'limit_reached', '오늘 생성 횟수를 모두 사용함');

    const { text: prompt, promptVersion } = buildPrompt(
      profile,
      styleTag,
      fromSimilar ? { task: 'style', hasReference: false, styleDescription: styleDescription! } : { task: 'style', hasReference: true },
      env.promptVersion,
    );
    const provider = getImageProvider();
    const generationId = randomUUID();
    const record = {
      generationId, clientId, mode: env.aiMode, model: provider.model, promptVersion, styleTag,
      ...(styleDescription ? { styleDescription } : {}),
      styleSource, profile, profileSource,
    };
    limiter.record(dailyKey);

    try {
      // 이미지 입력 순서: 1) 셀카 2) 레퍼런스(있을 때). 셀카와 같은 3:4 비율을 요청해야 구도가 유지된다.
      const out = await provider.generate({ selfie, ...(reference ? { reference } : {}), prompt, aspectRatio: SELFIE_INPUT.aspectRatio });
      void logEvent('generation', { ...record, model: out.model, status: 'done', latencyMs: out.latencyMs });
      return c.json<GenerationResponse>({
        generationId,
        image: toDataUrl(out.image),
        model: out.model,
        promptVersion,
        latencyMs: out.latencyMs,
      });
    } catch (err) {
      const code = err instanceof ProviderError ? err.code : 'generation_failed';
      void logEvent('generation', { ...record, status: 'failed', errorCode: code, error: (err as Error).message });
      return fail(c, code === 'timeout' ? 504 : 502, code, safeProviderMessage(err, '시안 생성에 실패함'));
    }
  });

  /** 클라이언트 측 end-to-end 시간 기록 */
  app.patch('/generations/:generationId', async (c) => {
    const generationId = c.req.param('generationId');
    if (!UUID.test(generationId)) return fail(c, 400, 'bad_request', 'generationId 형식이 올바르지 않음');
    const clientLatencyMs = (await readJson(c))?.clientLatencyMs;
    if (typeof clientLatencyMs !== 'number' || !Number.isFinite(clientLatencyMs) || clientLatencyMs < 0) {
      return fail(c, 400, 'bad_request', 'clientLatencyMs가 필요함');
    }
    await logEvent('generation_client_latency', {
      generationId,
      clientId: c.get('clientId'),
      clientLatencyMs: Math.round(clientLatencyMs),
    });
    return c.body(null, 204);
  });

}
