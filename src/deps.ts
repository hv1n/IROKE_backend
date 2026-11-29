// 앱이 쓰는 외부 의존성 묶음. 테스트는 createApp(overrides)로 시계·저장소·카카오를 바꿔 끼운다.
import {
  createMemoryClassifierStore,
  createPostgresClassifierStore,
  loadClassifierFiles,
  type ClassifierStore,
} from './analysis/classifierStore.js';
import { geminiTreatmentEstimator } from './analysis/treatmentEstimator.js';
import { createKakaoClient, type KakaoClient } from './auth/kakao.js';
import { env } from './env.js';
import { createMemoryRepo } from './repo/memory.js';
import { createPostgresRepo, createSql } from './repo/postgres.js';
import { SEED } from './repo/seed.js';
import type { Repo } from './repo/types.js';
import { ruleEstimator, type TreatmentEstimator } from './services/treatment.js';
import { createMemoryStorage } from './storage/memory.js';
import { createSupabaseStorage } from './storage/supabase.js';
import type { ImageStorage } from './storage/types.js';

export interface AppConfig {
  jwtSecret: string;
  jwtTtlSec: number;
  /** 비면 배치 호출 불가 */
  cronSecret: string;
  /** 개발용 로그인·dev 업로드 경로 */
  devRoutes: boolean;
  /** 모발 분류기 기능 플래그 · 병합 기준값 */
  hairClassifier: { mode: 'on' | 'test' | 'off'; threshold: number };
}

export interface AppDeps {
  repo: Repo;
  storage: ImageStorage;
  now: () => Date;
  kakao: KakaoClient;
  estimator: TreatmentEstimator;
  /** 모발 분류기 가중치·분석 피드백 */
  classifiers: ClassifierStore;
  config: AppConfig;
}

/** 테스트용 덮어쓰기: config는 일부만 줘도 된다 */
export type DepsOverrides = Partial<Omit<AppDeps, 'config'>> & { config?: Partial<AppConfig> };

export function createDeps(overrides: DepsOverrides = {}): AppDeps {
  const now = overrides.now ?? (() => new Date());
  const config: AppConfig = {
    jwtSecret: env.jwtSecret,
    jwtTtlSec: env.jwtTtlSec,
    cronSecret: env.cronSecret,
    devRoutes: env.devRoutes,
    hairClassifier: { mode: env.hairClassifier.mode, threshold: env.hairClassifier.threshold },
    ...overrides.config,
  };
  let repo = overrides.repo;
  let storage = overrides.storage;
  let classifiers = overrides.classifiers;
  if (!repo || !storage || !classifiers) {
    if (env.dataMode === 'supabase') {
      const sql = createSql(env.databaseUrl);
      repo ??= createPostgresRepo(sql);
      storage ??= createSupabaseStorage({ ...env.supabase, sql });
      classifiers ??= createPostgresClassifierStore(sql);
    } else {
      repo ??= createMemoryRepo(SEED);
      storage ??= createMemoryStorage({ baseUrl: env.publicBaseUrl, secret: config.jwtSecret, now });
      classifiers ??= createMemoryClassifierStore(loadClassifierFiles(env.hairClassifier.devFiles));
    }
  }
  return {
    repo,
    storage,
    now,
    kakao: overrides.kakao ?? createKakaoClient(env.kakao),
    estimator: overrides.estimator ?? (env.aiMode === 'gemini' ? geminiTreatmentEstimator : ruleEstimator),
    classifiers,
    config,
  };
}
