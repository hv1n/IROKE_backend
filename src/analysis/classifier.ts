// 모발 분류기 (기장·모질): classifier_models.weights로 확률 계산 + Gemini 값과 병합.
// 계산식은 iroke-data scripts/k_hair_train.py predict_from_weights와 같다. 병합 규칙은 iroke-data docs/SPEC.md "판정 병합 규칙".
import {
  LENGTH_LABELS,
  TEXTURE_LABELS,
  type AnalyzedField,
  type ClassifiedField,
  type FieldEstimate,
  type HairAnalysis,
  type HairEmbedding,
  type HairMergeRecord,
} from '../shared/index.js';

export interface ClassifierWeights {
  classes: string[];
  coef: number[][];
  intercept: number[];
  link: 'sigmoid' | 'softmax';
  input: {
    vector: ClassifiedField;
    dim: number;
    rule: { names: string[]; mean: number[]; std: number[] } | null;
  };
}

export interface ClassifierRow {
  id: string;
  target: ClassifiedField;
  embedModel: string;
  weights: ClassifierWeights;
}

const ANALYZED: AnalyzedField[] = ['length', 'texture', 'density', 'damage', 'currentLevel'];
const RULE_NAMES = ['hair_end', 'shoulder_gap'];
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const finiteArray = (v: unknown, n?: number): v is number[] => Array.isArray(v) && (n == null || v.length === n) && v.every(finite);

/** DB에서 읽은 weights 형식 확인. 틀리면 null (그 분류기는 쓰지 않는다) */
export function parseWeights(v: unknown, target: ClassifiedField): ClassifierWeights | null {
  if (typeof v !== 'object' || v === null) return null;
  const w = v as Record<string, unknown>;
  const input = w.input as Record<string, unknown> | undefined;
  const classes = w.classes;
  if (!Array.isArray(classes) || classes.length < 2 || !classes.every((c) => typeof c === 'string')) return null;
  if (w.link !== 'sigmoid' && w.link !== 'softmax') return null;
  if (!input || input.vector !== target || !Number.isInteger(input.dim) || (input.dim as number) < 1) return null;
  const rule = input.rule as Record<string, unknown> | null | undefined;
  let ruleDim = 0;
  if (rule != null) {
    if (!Array.isArray(rule.names) || rule.names.join() !== RULE_NAMES.join()) return null;
    if (!finiteArray(rule.mean, 2) || !finiteArray(rule.std, 2) || (rule.std as number[]).some((s) => s <= 0)) return null;
    ruleDim = 2;
  }
  const rows = w.link === 'sigmoid' ? 1 : classes.length;
  if (w.link === 'sigmoid' && classes.length !== 2) return null;
  const dim = (input.dim as number) + ruleDim;
  if (!Array.isArray(w.coef) || w.coef.length !== rows || !w.coef.every((r) => finiteArray(r, dim))) return null;
  if (!finiteArray(w.intercept, rows)) return null;
  return {
    classes: classes as string[],
    coef: w.coef as number[][],
    intercept: w.intercept as number[],
    link: w.link,
    input: { vector: target, dim: input.dim as number, rule: rule == null ? null : (rule as ClassifierWeights['input']['rule']) },
  };
}

/** 클래스별 확률. 입력 = [벡터, (규칙 특징 − mean)/std (결측은 0)] */
export function predict(w: ClassifierWeights, vec: number[], rule: HairEmbedding['rule']): Record<string, number> {
  const x = [...vec];
  if (w.input.rule) {
    const raw = [rule?.hairEnd ?? NaN, rule?.shoulderGap ?? NaN];
    raw.forEach((r, i) => x.push(Number.isFinite(r) ? (r - w.input.rule!.mean[i]!) / w.input.rule!.std[i]! : 0));
  }
  const z = w.coef.map((row, k) => row.reduce((s, c, i) => s + c * x[i]!, w.intercept[k]!));
  let probs: number[];
  if (w.link === 'sigmoid') {
    const p1 = 1 / (1 + Math.exp(-z[0]!));
    probs = [1 - p1, p1];
  } else {
    const m = Math.max(...z);
    const e = z.map((v) => Math.exp(v - m));
    const sum = e.reduce((a, b) => a + b, 0);
    probs = e.map((v) => v / sum);
  }
  return Object.fromEntries(w.classes.map((c, i) => [c, probs[i]!]));
}

const short = (label: string) => label.replace(/\s*\(.*\)$/, '');
const LABEL: Record<ClassifiedField, Record<string, string>> = {
  length: Object.fromEntries(Object.entries(LENGTH_LABELS).map(([k, v]) => [k, short(v)])),
  texture: TEXTURE_LABELS,
};
const DECIDED_REASON: Record<ClassifiedField, string> = {
  length: '머리끝과 어깨 위치를 기준으로 판단했어요.',
  texture: '사진 속 컬 모양을 기준으로 판단했어요.',
};

interface FieldDecision {
  estimate: FieldEstimate<string>;
  needsCheck: boolean;
}

/**
 * 한 항목 병합 (SPEC 규칙 0~4).
 * 0. Gemini 값이 분류기 클래스에 없으면 Gemini 값  1. 같으면 그 값
 * 2. 다르고 Gemini 확신 high → Gemini 값 + 확인 필요  3. 다르고 점수 ≥ 기준값 → 분류기 값  4. 나머지 → Gemini 값 + 확인 필요
 */
export function mergeField(field: ClassifiedField, gemini: FieldEstimate<string>, probs: Record<string, number>, threshold: number): FieldDecision {
  const classes = Object.keys(probs);
  if (!classes.includes(gemini.value)) return { estimate: gemini, needsCheck: false };
  const candidate = classes.reduce((a, b) => (probs[b]! > probs[a]! ? b : a));
  const score = probs[candidate]!;
  if (candidate === gemini.value) return { estimate: gemini, needsCheck: false };
  if (gemini.confidence !== 'high' && score >= threshold) {
    return { estimate: { value: candidate, confidence: score >= 0.8 ? 'high' : 'medium', reason: DECIDED_REASON[field] }, needsCheck: false };
  }
  const a = LABEL[field][gemini.value] ?? gemini.value;
  const b = LABEL[field][candidate] ?? candidate;
  return { estimate: { value: gemini.value, confidence: 'low', reason: `분석 결과가 엇갈려요 (${a} · ${b}). 맞는 쪽을 골라 주세요.` }, needsCheck: true };
}

export interface MergeInput {
  analysis: HairAnalysis;
  embedding: HairEmbedding | null;
  /** 지금 서버 설정의 전처리 식별자 */
  embedModel: string;
  classifiers: ClassifierRow[];
  threshold: number;
}

/** Gemini 분석 + 분류기 → 화면에 보여 줄 분석과 기록 */
export function mergeAnalysis({ analysis, embedding, embedModel, classifiers, threshold }: MergeInput): { analysis: HairAnalysis; record: HairMergeRecord } {
  const out: HairAnalysis = { ...analysis };
  const record: HairMergeRecord = {
    embedModel: embedding?.embedModel ?? null,
    lengthClassifierId: null,
    textureClassifierId: null,
    classifierValues: null,
    threshold,
    gemini: Object.fromEntries(ANALYZED.map((f) => [f, { value: analysis[f].value, confidence: analysis[f].confidence }])) as HairMergeRecord['gemini'],
    merged: {} as HairMergeRecord['merged'],
    needsCheck: [],
  };
  const usable = embedding && embedding.faceOk && embedding.embedModel === embedModel;
  if (usable) {
    const values: NonNullable<HairMergeRecord['classifierValues']> = {};
    for (const field of ['length', 'texture'] as const) {
      const c = classifiers.find((x) => x.target === field && x.embedModel === embedModel);
      const vec = embedding[field];
      if (!c || !vec || vec.length !== c.weights.input.dim) continue;
      const probs = predict(c.weights, vec, embedding.rule);
      if (field === 'length') {
        record.lengthClassifierId = c.id;
        values.length = { probs, undetermined: embedding.undetermined };
        // 머리끝이 사진 밖 → 분류기 결과를 쓰지 않고 확인을 부탁한다
        if (embedding.undetermined) {
          out.length = { ...analysis.length, confidence: 'low', undetermined: true, reason: '머리끝이 사진 밖으로 나가 기장을 확인해 주세요.' };
          continue;
        }
      } else {
        record.textureClassifierId = c.id;
        values.texture = { probs };
      }
      const d = mergeField(field, analysis[field] as FieldEstimate<string>, probs, threshold);
      (out as unknown as Record<string, FieldEstimate<string>>)[field] = d.estimate;
    }
    // 기장 벡터가 없거나 활성 분류기가 없어도 프레임 밖 판별 불가는 반드시 표시한다
    if (embedding.undetermined && !out.length.undetermined) {
      out.length = { ...analysis.length, confidence: 'low', undetermined: true, reason: '머리끝이 사진 밖으로 나가 기장을 확인해 주세요.' };
    }
    if (values.length || values.texture) record.classifierValues = values;
  }
  record.merged = Object.fromEntries(ANALYZED.map((f) => [f, out[f].value])) as HairMergeRecord['merged'];
  // 화면은 확신도 low인 항목에 `확인 필요`를 띄운다 (Gemini 자체 low 포함)
  record.needsCheck = ANALYZED.filter((f) => out[f].confidence === 'low');
  return { analysis: out, record };
}
