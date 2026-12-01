// 요청 본문 검증. 프롬프트는 이 값들로 서버에서 만들기 때문에 형식을 엄격하게 본다.
import {
  SIMILAR_STYLE_MAX,
  type AnalysisFeedback,
  type AnalyzedField,
  type HairAnalysis,
  type HairEmbedding,
  type HairMergeRecord,
  type HairProfile,
  type ProfileSource,
  type StyleSource,
  type Treatment,
} from '../shared/index.js';

const LENGTHS = ['short', 'bob', 'medium', 'long'];
const TEXTURES = ['straight', 'wavy', 'curly'];
const DENSITIES = ['low', 'medium', 'high'];
const TREATMENTS = ['cut', 'perm', 'color', 'bleach'];
const ANALYZED_FIELDS: AnalyzedField[] = ['length', 'texture', 'density', 'damage', 'currentLevel'];
const MAX_HISTORY = 20;
export const STYLE_TAG_MAX = 30;
export const STYLE_DESCRIPTION_MAX = 100;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const isIsoDate = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

function parseTreatment(v: unknown): Treatment | null {
  if (!isObj(v) || !TREATMENTS.includes(v.type as string) || !isIsoDate(v.date)) return null;
  return { type: v.type as Treatment['type'], date: v.date };
}

/** 알 수 없는 필드는 버리고 HairProfile만 남긴다. 형식이 틀리면 null. */
export function parseProfile(v: unknown): HairProfile | null {
  if (!isObj(v)) return null;
  if (!LENGTHS.includes(v.length as string) || !TEXTURES.includes(v.texture as string) || !DENSITIES.includes(v.density as string)) return null;
  if (!isIntIn(v.damage, 1, 5)) return null;
  if (v.currentLevel != null && !isIntIn(v.currentLevel, 1, 10)) return null;
  if (!Array.isArray(v.history) || v.history.length > MAX_HISTORY) return null;
  const history = v.history.map(parseTreatment);
  if (history.some((t) => t === null)) return null;
  return {
    length: v.length as HairProfile['length'],
    texture: v.texture as HairProfile['texture'],
    density: v.density as HairProfile['density'],
    damage: v.damage as HairProfile['damage'],
    ...(v.currentLevel != null ? { currentLevel: v.currentLevel as number } : {}),
    history: history as Treatment[],
  };
}

/** 확인 단계를 거쳤는지(confirmedAt) 확인한다. analysis는 스키마를 통과한 것만 보관해 DB/로그 비대화를 막는다. */
export function parseProfileSource(v: unknown): ProfileSource | null {
  if (!isObj(v) || typeof v.confirmedAt !== 'string' || v.confirmedAt.length > 40 || Number.isNaN(Date.parse(v.confirmedAt))) return null;
  if (!Array.isArray(v.editedFields) || !v.editedFields.every((f) => ANALYZED_FIELDS.includes(f as AnalyzedField))) return null;
  const editedFields = [...new Set(v.editedFields as AnalyzedField[])];
  const analysis = v.analysis != null ? parseHairAnalysis(v.analysis) : null;
  return {
    ...(analysis ? { analysis } : {}),
    editedFields,
    confirmedAt: v.confirmedAt,
  };
}

function parseStyleAnalysisCompact(v: unknown): StyleSource['analysis'] | undefined {
  if (!isObj(v) || !shortText(v.model, 100) || !shortText(v.analyzedAt, 40) || !Array.isArray(v.suggestions)) return undefined;
  const suggestions = v.suggestions
    .slice(0, 10)
    .filter(
      (s): s is { tag: string; description: string; confidence: 'high' | 'medium' | 'low' } =>
        isObj(s) && shortText(s.tag, 60) && shortText(s.description, 300) && CONFIDENCES.includes(s.confidence as string),
    )
    .map((s) => ({ tag: s.tag, description: s.description, confidence: s.confidence }));
  const similarStyles = Array.isArray(v.similarStyles)
    ? v.similarStyles
        .slice(0, SIMILAR_STYLE_MAX)
        .filter((s): s is { tag: string; description: string; diffFromReference: string } => isObj(s) && shortText(s.tag, 60) && shortText(s.description, 300) && shortText(s.diffFromReference, 300))
        .map((s) => ({ tag: s.tag, description: s.description, diffFromReference: s.diffFromReference }))
    : [];
  return {
    model: v.model,
    analyzedAt: v.analyzedAt,
    suggestions,
    similarStyles,
    ...(finite(v.latencyMs) ? { latencyMs: v.latencyMs } : {}),
  };
}

export function parseStyleSource(v: unknown): StyleSource | null {
  if (!isObj(v) || (v.chosen !== 'suggestion' && v.chosen !== 'custom' && v.chosen !== 'similar')) return null;
  if (v.suggestionIndex != null && !isIntIn(v.suggestionIndex, 0, 9)) return null;
  // v2: 비슷한 스타일을 골랐으면 몇 번째인지 필수
  if (v.chosen === 'similar' && !isIntIn(v.similarIndex, 0, SIMILAR_STYLE_MAX - 1)) return null;
  const analysis = v.analysis != null ? parseStyleAnalysisCompact(v.analysis) : undefined;
  return {
    ...(analysis ? { analysis } : {}),
    chosen: v.chosen,
    ...(v.suggestionIndex != null ? { suggestionIndex: v.suggestionIndex as number } : {}),
    ...(v.chosen === 'similar' ? { similarIndex: v.similarIndex as number } : {}),
  };
}

/** 프롬프트에 넣을 짧은 텍스트 정리: 따옴표·제어문자 제거, 공백 정리, max자로 자름. 비면 null. */
function sanitizePromptText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const text = v
    .replace(/[\u0000-\u001f\u007f"“”`\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return text || null;
}

/** 사용자가 입력한 스타일명이 프롬프트 문법을 깨지 않도록 정리한다. 비면 null. */
export function sanitizeStyleTag(v: unknown): string | null {
  return sanitizePromptText(v, STYLE_TAG_MAX);
}

/** v2: 비슷한 스타일의 특징 한 줄 (레퍼런스 대신 프롬프트에 들어간다). 비면 null. */
export function sanitizeStyleDescription(v: unknown): string | null {
  return sanitizePromptText(v, STYLE_DESCRIPTION_MAX);
}

// ── 모발 분류기 (POST /analysis/hair/merge, /profile-confirmations의 feedback) ──

const CONFIDENCES = ['high', 'medium', 'low'];
const EMBED_DIM_MAX = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const shortText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

function validFieldValue(f: AnalyzedField, v: unknown): boolean {
  if (f === 'length') return LENGTHS.includes(v as string);
  if (f === 'texture') return TEXTURES.includes(v as string);
  if (f === 'density') return DENSITIES.includes(v as string);
  if (f === 'damage') return isIntIn(v, 1, 5);
  return isIntIn(v, 1, 10);
}

/** 서버가 돌려준 HairAnalysis를 클라이언트가 다시 보낸 것. 형식이 틀리면 null */
export function parseHairAnalysis(v: unknown): HairAnalysis | null {
  if (!isObj(v)) return null;
  for (const f of ANALYZED_FIELDS) {
    const e = v[f];
    if (!isObj(e) || !validFieldValue(f, e.value) || !CONFIDENCES.includes(e.confidence as string) || !shortText(e.reason, 300)) return null;
  }
  if (!shortText(v.model, 100) || !shortText(v.analyzedAt, 40) || !shortText(v.colorDescription, 200) || !shortText(v.notes, 1000)) return null;
  const est = (f: AnalyzedField) => {
    const e = v[f] as Record<string, unknown>;
    return {
      value: e.value,
      confidence: e.confidence,
      reason: e.reason,
      ...(e.undetermined === true ? { undetermined: true } : {}),
    };
  };
  return {
    model: v.model,
    analyzedAt: v.analyzedAt,
    length: est('length'),
    texture: est('texture'),
    density: est('density'),
    damage: est('damage'),
    currentLevel: est('currentLevel'),
    colorDescription: v.colorDescription,
    notes: v.notes,
    ...(finite(v.latencyMs) ? { latencyMs: v.latencyMs } : {}),
  } as HairAnalysis;
}

const vector = (v: unknown): v is number[] | null => v === null || (Array.isArray(v) && v.length <= EMBED_DIM_MAX && v.every(finite));

export function parseEmbedding(v: unknown): HairEmbedding | null {
  if (!isObj(v) || !shortText(v.embedModel, 64) || typeof v.faceOk !== 'boolean' || typeof v.undetermined !== 'boolean') return null;
  if (!vector(v.length) || !vector(v.texture)) return null;
  const r = v.rule;
  if (r !== null && !(isObj(r) && finite(r.hairEnd) && (r.shoulderGap === null || finite(r.shoulderGap)))) return null;
  return {
    embedModel: v.embedModel,
    faceOk: v.faceOk,
    undetermined: v.undetermined,
    length: v.length,
    texture: v.texture,
    rule: r === null ? null : { hairEnd: (r as Record<string, number>).hairEnd!, shoulderGap: (r as Record<string, number | null>).shoulderGap ?? null },
  };
}

const fieldList = (v: unknown): v is AnalyzedField[] =>
  Array.isArray(v) && v.length <= ANALYZED_FIELDS.length && v.every((f) => ANALYZED_FIELDS.includes(f as AnalyzedField));

function parseProbs(v: unknown): Record<string, number> | null {
  if (!isObj(v)) return null;
  const entries = Object.entries(v);
  if (entries.length < 2 || entries.length > 5 || !entries.every(([k, p]) => k.length <= 20 && finite(p) && p >= 0 && p <= 1)) return null;
  return Object.fromEntries(entries) as Record<string, number>;
}

/** 서버가 만든 병합 기록을 클라이언트가 다시 보낸 것 (분석 피드백용). 형식만 본다 */
export function parseMergeRecord(v: unknown): HairMergeRecord | null {
  if (!isObj(v)) return null;
  if (!(v.embedModel === null || shortText(v.embedModel, 64))) return null;
  for (const k of ['lengthClassifierId', 'textureClassifierId'] as const) if (!(v[k] === null || (typeof v[k] === 'string' && UUID.test(v[k] as string)))) return null;
  // 분류기 ID가 있으면 전처리 식별자가 있어야 한다 (DB CHECK 제약과 같음)
  if ((v.lengthClassifierId !== null || v.textureClassifierId !== null) && v.embedModel === null) return null;
  if (!finite(v.threshold) || v.threshold < 0 || v.threshold > 1) return null;
  if (!isObj(v.gemini) || !isObj(v.merged)) return null;
  for (const f of ANALYZED_FIELDS) {
    const g = (v.gemini as Record<string, unknown>)[f];
    if (!isObj(g) || !validFieldValue(f, g.value) || !CONFIDENCES.includes(g.confidence as string)) return null;
    if (!validFieldValue(f, (v.merged as Record<string, unknown>)[f])) return null;
  }
  if (!fieldList(v.needsCheck)) return null;
  let classifierValues: HairMergeRecord['classifierValues'] = null;
  if (v.classifierValues !== null) {
    const cv = v.classifierValues;
    if (!isObj(cv)) return null;
    classifierValues = {};
    if (cv.length !== undefined) {
      const l = cv.length;
      const probs = isObj(l) ? parseProbs(l.probs) : null;
      if (!probs || typeof (l as Record<string, unknown>).undetermined !== 'boolean') return null;
      classifierValues.length = { probs, undetermined: (l as Record<string, boolean>).undetermined! };
    }
    if (cv.texture !== undefined) {
      const probs = isObj(cv.texture) ? parseProbs(cv.texture.probs) : null;
      if (!probs) return null;
      classifierValues.texture = { probs };
    }
    // 분류기 값이 있으면 전처리 식별자가 있어야 한다 (DB 제약과 같음)
    if (v.embedModel === null) return null;
  }
  const pick = (o: unknown) => Object.fromEntries(ANALYZED_FIELDS.map((f) => [f, (o as Record<string, unknown>)[f]]));
  return {
    embedModel: v.embedModel as string | null,
    lengthClassifierId: v.lengthClassifierId as string | null,
    textureClassifierId: v.textureClassifierId as string | null,
    classifierValues,
    threshold: v.threshold,
    gemini: Object.fromEntries(
      ANALYZED_FIELDS.map((f) => {
        const g = (v.gemini as Record<string, Record<string, unknown>>)[f]!;
        return [f, { value: g.value, confidence: g.confidence }];
      }),
    ) as HairMergeRecord['gemini'],
    merged: pick(v.merged) as HairMergeRecord['merged'],
    needsCheck: v.needsCheck,
  };
}

export function parseFeedback(v: unknown): AnalysisFeedback | null {
  if (!isObj(v) || (v.captureMethod !== 'camera' && v.captureMethod !== 'upload') || !fieldList(v.needsCheck)) return null;
  const record = parseMergeRecord(v.record);
  return record ? { captureMethod: v.captureMethod, record, needsCheck: [...new Set(v.needsCheck)] } : null;
}
