// 분류기 가중치 읽기 · 분석 피드백 쓰기 (classifier_models · analysis_feedback, db/migrations/003).
// 다른 저장소(Repo)와 분리: 시안 만들기 흐름은 로그인·트랜잭션이 필요 없고, 이 두 테이블만 쓴다.
import { readFileSync } from 'node:fs';
import type { Sql } from 'postgres';
import type { AnalyzedField, ClassifiedField, HairMergeRecord } from '../shared/index.js';
import { parseWeights, type ClassifierRow } from './classifier.js';

export interface AnalysisFeedbackRow {
  clientId: string;
  userId: string | null;
  captureMethod: 'camera' | 'upload';
  promptVersion: string;
  geminiValues: HairMergeRecord['gemini'];
  embedModel: string | null;
  classifierValues: HairMergeRecord['classifierValues'];
  lengthClassifierId: string | null;
  textureClassifierId: string | null;
  mergeThreshold: number;
  mergedValues: HairMergeRecord['merged'];
  finalValues: Record<AnalyzedField, string | number | null>;
  needsCheck: AnalyzedField[];
  editedFields: AnalyzedField[];
}

export interface ClassifierStore {
  /** is_active인 분류기 (형식이 틀린 행은 뺀다) */
  listActive(): Promise<ClassifierRow[]>;
  insertFeedback(row: AnalysisFeedbackRow): Promise<void>;
}

function toRows(rows: { id: string; target: string; embedModel: string; weights: unknown }[]): ClassifierRow[] {
  return rows.flatMap((r) => {
    if (r.target !== 'length' && r.target !== 'texture') return [];
    const weights = parseWeights(r.weights, r.target as ClassifiedField);
    if (!weights) {
      console.error(`[classifier] ${r.id} weights 형식이 틀려 쓰지 않음`);
      return [];
    }
    return [{ id: r.id, target: r.target as ClassifiedField, embedModel: r.embedModel, weights }];
  });
}

export function createPostgresClassifierStore(sql: Sql): ClassifierStore {
  return {
    async listActive() {
      const rows = await sql<{ id: string; target: string; embedModel: string; weights: unknown }[]>`
        select id, target, embed_model, weights from classifier_models where is_active`;
      // createSql은 json 변환을 끄므로 jsonb가 문자열로 올 수 있다
      return toRows(rows.map((r) => ({ ...r, weights: typeof r.weights === 'string' ? JSON.parse(r.weights) : r.weights })));
    },
    async insertFeedback(f) {
      await sql`
        insert into analysis_feedback (
          client_id, user_id, capture_method, prompt_version, gemini_values, embed_model, classifier_values,
          length_classifier_id, texture_classifier_id, merge_threshold, merged_values, final_values, needs_check, edited_fields
        ) values (
          ${f.clientId}, ${f.userId}, ${f.captureMethod}, ${f.promptVersion}, ${sql.json(f.geminiValues)}, ${f.embedModel},
          ${f.classifierValues ? sql.json(f.classifierValues) : null}, ${f.lengthClassifierId}, ${f.textureClassifierId},
          ${f.mergeThreshold}, ${sql.json(f.mergedValues)}, ${sql.json(f.finalValues)}, ${f.needsCheck}, ${f.editedFields}
        )`;
    },
  };
}

export interface MemoryClassifierStore extends ClassifierStore {
  feedback: AnalysisFeedbackRow[];
}

export function createMemoryClassifierStore(classifiers: ClassifierRow[] = []): MemoryClassifierStore {
  const feedback: AnalysisFeedbackRow[] = [];
  return {
    feedback,
    async listActive() {
      return classifiers;
    },
    async insertFeedback(row) {
      feedback.push(row);
    },
  };
}

/** 로컬 개발용: iroke-data k_hair_train.py 출력 JSON 파일들을 활성 분류기로 읽는다 (memory 모드 전용) */
export function loadClassifierFiles(paths: string[]): ClassifierRow[] {
  return toRows(
    paths.map((p, i) => {
      const j = JSON.parse(readFileSync(p, 'utf8')) as { target: string; embed_model: string; weights: unknown };
      return { id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, target: j.target, embedModel: j.embed_model, weights: j.weights };
    }),
  );
}

/**
 * 활성 분류기 목록을 잠깐(ttlMs) 기억한다. 동시 호출은 한 번만 조회하고,
 * DB 오류 시 기존 캐시(없으면 빈 목록)를 retryMs 동안 그대로 써서 장애 중 요청마다 DB를 다시 두드리지 않는다.
 */
export function cachedClassifiers(store: ClassifierStore, ttlMs = 60_000, now = () => Date.now(), retryMs = 10_000) {
  let cache: { at: number; rows: ClassifierRow[] } | null = null;
  let inflight: Promise<ClassifierRow[]> | null = null;
  return async (): Promise<ClassifierRow[]> => {
    if (cache && now() - cache.at < ttlMs) return cache.rows;
    if (inflight) return inflight;
    inflight = store
      .listActive()
      .then((rows) => {
        cache = { at: now(), rows };
        return rows;
      })
      .catch((err: unknown) => {
        console.error('[classifier] 활성 분류기 읽기 실패', (err as Error).message);
        const rows = cache?.rows ?? [];
        // retryMs 뒤에 만료되도록 기록 시각을 당겨 둔다
        cache = { at: now() - ttlMs + Math.min(retryMs, ttlMs), rows };
        return rows;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}
