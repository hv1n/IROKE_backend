// 클라이언트 ↔ 서버 API 계약. 필드는 camelCase.
import type { AnalyzedField, Confidence, HairAnalysis, HairProfile, ProfileSource, PromptVersion, StyleSource } from './types.js';

export type AiMode = 'mock' | 'gemini';

/** GET /api/status */
export interface StatusResponse {
  mode: AiMode;
  /** 현재 시안 생성에 쓰는 프롬프트 버전 (브라우저 캐시 키에 포함) */
  promptVersion: PromptVersion;
  /**
   * 모발 분류기를 쓸 때만 (서버 HAIR_CLASSIFIER=on + 활성 분류기 있음).
   * 브라우저는 이 값이 있을 때만 전처리(모델 약 60MB)를 받아 돌린다. embedModel이 자기 설정과 다르면 돌리지 않는다.
   */
  hairClassifier?: { embedModel: string } | null;
}

/** POST /api/analysis/hair, POST /api/analysis/style */
export interface AnalyzeRequest {
  /** data URL */
  image: string;
}

/** 브라우저 전처리 결과 (client/src/embed). 사진은 보내지 않는다 */
export interface HairEmbedding {
  embedModel: string;
  /** 얼굴 피부를 못 찾음 → 분류기를 쓰지 않는다 */
  faceOk: boolean;
  /** 머리끝이 사진 아래로 나감 → 기장 분류기를 쓰지 않는다 */
  undetermined: boolean;
  /** L2 정규화된 벡터 (384) */
  length: number[] | null;
  texture: number[] | null;
  /** 기장 규칙 특징 (얼굴 크기 단위) */
  rule: { hairEnd: number; shoulderGap: number | null } | null;
}

/** POST /api/analysis/hair/merge — Gemini 분석 + 브라우저 전처리 결과 → 병합된 분석 */
export interface HairMergeRequest {
  analysis: HairAnalysis;
  /** 전처리 실패·시간 초과면 null (Gemini 값만 쓰고 기록만 남긴다) */
  embedding: HairEmbedding | null;
}

export type ClassifiedField = 'length' | 'texture';

/** 병합 기록 (analysis_feedback에 남길 값). 프로필 확정 때 그대로 돌려보낸다 */
export interface HairMergeRecord {
  /** 브라우저가 보낸 전처리 식별자 (전처리가 없으면 null) */
  embedModel: string | null;
  lengthClassifierId: string | null;
  textureClassifierId: string | null;
  /** 항목별 클래스 확률. 분류기를 하나도 안 썼으면 null */
  classifierValues: { length?: { probs: Record<string, number>; undetermined: boolean }; texture?: { probs: Record<string, number> } } | null;
  threshold: number;
  gemini: Record<AnalyzedField, { value: string | number; confidence: Confidence }>;
  /** 병합 뒤 화면에 보여 준 값 */
  merged: Record<AnalyzedField, string | number>;
  /** 화면에서 `확인 필요`로 표시한 항목 */
  needsCheck: AnalyzedField[];
}

export interface HairMergeResponse {
  analysis: HairAnalysis;
  record: HairMergeRecord;
}

/** 프로필 확정 때 함께 보내는 분석 피드백 (분류기 기능이 켜졌을 때만) */
export interface AnalysisFeedback {
  captureMethod: 'camera' | 'upload';
  record: HairMergeRecord;
  /** 화면에서 `확인 필요`로 표시한 항목 (record.needsCheck + 프론트 규칙: 최근 3개월 펌 → texture) */
  needsCheck: AnalyzedField[];
}

/** POST /api/profile-confirmations — AI 원본 추정값 + 사용자가 고친 항목 + 확정 프로필 기록 */
export interface ProfileConfirmationRequest {
  profile: HairProfile;
  profileSource: ProfileSource;
  feedback?: AnalysisFeedback;
}

/** POST /api/generations */
export interface GenerationRequest {
  /** 정규화된 셀카 data URL (3:4, 768×1024) */
  selfie: string;
  /** 레퍼런스 data URL (긴 변 1024px). styleSource.chosen === 'similar'이면 생략 가능 (보내도 쓰지 않음) */
  reference?: string;
  styleTag: string;
  /** 비슷한 스타일의 특징 한 줄. styleSource.chosen === 'similar'이면 필수 (최대 100자) */
  styleDescription?: string;
  profile: HairProfile;
  /** 확인 단계를 거쳤다는 증거. confirmedAt이 없으면 서버가 거절한다. */
  profileSource: ProfileSource;
  styleSource: StyleSource;
}

export interface GenerationResponse {
  generationId: string;
  /** 생성 이미지 data URL. 서버에는 저장하지 않는다. */
  image: string;
  model: string;
  promptVersion: PromptVersion;
  /** 서버 측: API 호출 ~ 이미지 수신 */
  latencyMs: number;
}

/** PATCH /api/generations/:generationId */
export interface GenerationTimingRequest {
  /** 클라이언트 측: 요청 ~ 결과 표시 (end-to-end) */
  clientLatencyMs: number;
}

export type ApiErrorCode =
  | 'bad_request'
  | 'payload_too_large'
  | 'profile_not_confirmed'
  | 'limit_reached'
  | 'analysis_failed'
  | 'generation_failed'
  /** 안전 필터 등으로 이미지 없이 응답 */
  | 'no_image'
  /** 이미지 대신 텍스트만 응답 */
  | 'text_only'
  | 'timeout'
  | 'server_error'
  // ── v2 [디자이너 구하기] ──
  /** 401 토큰 없음·만료 */
  | 'unauthorized'
  /** 403 권한 없음, 당사자가 아님, 자기 요청에 응답 */
  | 'forbidden'
  /** 403 미인증 디자이너가 응답·시안 열람 시도 */
  | 'not_verified'
  /** 404 없거나 볼 수 없는 리소스 */
  | 'not_found'
  /** 409 같은 요청에 두 번째 응답, 같은 매칭에 두 번째 후기 */
  | 'already_responded'
  /** 409 상태 전이 규칙 위반 */
  | 'invalid_state'
  /** 410 마감·취소·매칭된 요청에 응답 */
  | 'request_closed'
  /** 422 시안 공개 동의 없이 요청 등록 */
  | 'consent_required'
  /** 422 필드 규칙 위반. fields로 항목 안내 */
  | 'validation_failed';

export interface ApiError {
  error: string;
  code: ApiErrorCode;
  /** validation_failed일 때 항목별 안내 (필드명 → 메시지) */
  fields?: Record<string, string>;
}
