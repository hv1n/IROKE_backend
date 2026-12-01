// Gemini 텍스트 모델에 (이미지 1장 +) 지시를 보내고 JSON 스키마로 답을 받는 공통 호출.
// 과부하(429/5xx)면 1회 재시도 후 대체 모델로 넘어간다.
import { env } from '../env.js';
import { collectTexts } from '../providers/findImagePart.js';
import { ProviderError, type ImageBlob } from '../providers/types.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const RETRYABLE = new Set([429, 500, 503, 504]);

/** 코드펜스를 벗기고 JSON으로 파싱 */
export function parseJsonText(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new ProviderError(`분석 결과가 JSON이 아님: ${text.slice(0, 200)}`);
  }
}

interface Request<T> {
  label: string;
  prompt: string;
  /** 없으면 텍스트만 보낸다 (v2 난이도 산정) */
  image?: ImageBlob;
  schema: Record<string, unknown>;
  /** 모델 출력 텍스트를 검증해 결과로 만든다 (실패 시 throw) */
  parse: (text: string, model: string) => T;
  /** 기본값(env.analysisTimeoutMs)보다 짧게 제한할 때 (예: 요청 생성 시 난이도 산정) */
  timeoutMs?: number;
  /** 기본 3회 (주 모델 2회 + 대체 모델 1회). 빠르게 폴백해야 하면 1로 제한 */
  maxAttempts?: number;
}

async function callOnce<T>(model: string, req: Request<T>): Promise<T> {
  const timeoutMs = req.timeoutMs ?? env.analysisTimeoutMs;
  let res!: Response;
  let json: Record<string, unknown> | null = null;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.gemini.apiKey },
      body: JSON.stringify({
        model,
        input: [
          { type: 'text', text: req.prompt },
          ...(req.image ? [{ type: 'image', mime_type: req.image.mimeType, data: req.image.data.toString('base64') }] : []),
        ],
        response_format: { type: 'text', mime_type: 'application/json', schema: req.schema },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      json = (await res.json()) as Record<string, unknown> | null;
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  } catch (err) {
    const name = (err as Error).name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ProviderError(`gemini ${req.label}: ${timeoutMs}ms 안에 응답 없음`, 504, 'timeout');
    }
    throw err;
  }
  if (env.gemini.debug) console.log(`[gemini ${req.label} ${model}] HTTP`, res.status, JSON.stringify(json?.usage ?? json?.error ?? null));
  if (!res.ok) throw new ProviderError(`gemini ${req.label} ${res.status}: ${JSON.stringify(json?.error ?? json).slice(0, 300)}`, res.status);
  // 뒤에서부터 파싱되는 텍스트를 출력으로 본다 (입력 프롬프트 반사 대비)
  const texts = collectTexts(json).reverse();
  if (!texts.length) throw new ProviderError(`gemini ${req.label}: 응답에 텍스트가 없음`);
  let lastError: unknown;
  for (const text of texts) {
    try {
      return req.parse(text, model);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export async function analyzeImageJson<T>(req: Request<T>): Promise<{ result: T; latencyMs: number }> {
  const started = performance.now();
  const fullPlan = [env.gemini.analyzeModel, env.gemini.analyzeModel, env.gemini.analyzeFallbackModel].filter(Boolean);
  const plan = req.maxAttempts ? fullPlan.slice(0, req.maxAttempts) : fullPlan;
  let lastError: unknown;
  for (const [i, model] of plan.entries()) {
    try {
      const result = await callOnce(model, req);
      return { result, latencyMs: Math.round(performance.now() - started) };
    } catch (err) {
      lastError = err;
      const status = err instanceof ProviderError ? err.status : undefined;
      if (status == null || !RETRYABLE.has(status)) throw err;
      if (i === 0 && plan.length > 1) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}
