-- 모발 분석 분류기 (iroke-data docs/SPEC.md "DB"). 001과 같은 규칙: text + CHECK, RLS 켜고 정책 없음(서버만 접근).
-- K-Hairstyle에서 나온 데이터 중 서버에 올라가는 것은 학습된 가중치(classifier_models.weights)뿐이다.
-- 기준 사진 벡터·라벨, 사용자 셀카·벡터는 어느 테이블에도 저장하지 않는다.

begin;

-- 기장·모질 분류기 (sklearn LogisticRegression 가중치). 항목마다 활성 1개.
create table classifier_models (
  id          uuid primary key default gen_random_uuid(),
  target      text not null check (target in ('length', 'texture')),
  -- 전처리 식별자 "dinov2-small@v1+<embed.json sha256 앞 8자리>". 요청의 embed_model과 다르면 쓰지 않는다
  embed_model text not null check (embed_model ~ '^[a-z0-9.-]+@v[0-9]+\+[0-9a-f]{8}$'),
  version     int not null check (version > 0),
  -- { classes: [...], coef: [[...]], intercept: [...], link: 'sigmoid' | 'softmax' } — classes 순서 = sklearn classes_
  weights     jsonb not null,
  -- 오프라인 평가 결과 (정확도·혼동 행렬 등)
  metrics     jsonb not null default '{}',
  train_size  int not null check (train_size > 0),
  is_active   boolean not null default false,
  trained_at  timestamptz not null,
  created_at  timestamptz not null default now(),
  unique (target, embed_model, version),
  -- 키가 없으면 식이 null이 되어 CHECK를 통과하므로 coalesce(…, false)
  constraint classifier_models_weights_shape check (coalesce(
    jsonb_typeof(weights) = 'object'
    and jsonb_typeof(weights -> 'classes') = 'array'
    and jsonb_array_length(weights -> 'classes') >= 2
    and jsonb_typeof(weights -> 'coef') = 'array'
    and jsonb_typeof(weights -> 'intercept') = 'array'
    and weights ->> 'link' in ('sigmoid', 'softmax'), false)
  ),
  -- 클래스는 hair_profiles의 값만 (모질 curly는 1차 분류기에 없지만 값으로는 허용)
  constraint classifier_models_classes check (coalesce(
    case target
      when 'length' then weights -> 'classes' <@ '["short", "bob", "medium", "long"]'::jsonb
      when 'texture' then weights -> 'classes' <@ '["straight", "wavy", "curly"]'::jsonb
    end, false)
  )
);

create unique index classifier_models_active_target_idx on classifier_models (target) where is_active;

-- 분석 1건 = 프로필 확정(ProfileStep) 때 한 줄. 사진·벡터는 남기지 않는다.
create table analysis_feedback (
  id                    uuid primary key default gen_random_uuid(),
  -- 비로그인 흐름의 x-iroke-client-id (형식이 틀리면 서버가 'anonymous'로 바꾼다)
  client_id             text not null check (client_id = 'anonymous' or client_id ~ '^[0-9a-f-]{36}$'),
  -- 로그인한 경우만. 탈퇴하면 연결만 끊는다
  user_id               uuid references users(id) on delete set null,
  -- camera = 화면 안 촬영, upload = 파일 선택
  capture_method        text not null check (capture_method in ('camera', 'upload')),
  prompt_version        text not null,
  -- { length: { value, confidence }, texture: …, density: …, damage: …, currentLevel: … }
  gemini_values         jsonb not null,
  -- 브라우저 전처리를 돌렸을 때만. 결과가 서버 설정과 다르면(embed_model 불일치) 분류기를 쓰지 않는다
  embed_model           text,
  -- { length: { probs: { short: 0.1, … }, undetermined: bool }, texture: { probs: { … } } }. 활성 분류기가 없으면 null
  classifier_values     jsonb,
  length_classifier_id  uuid references classifier_models(id),
  texture_classifier_id uuid references classifier_models(id),
  -- 병합 기준값 (초기 0.6)
  merge_threshold       numeric(3,2) check (merge_threshold between 0 and 1),
  -- 병합 뒤 화면에 보여 준 값 · 사용자가 확정한 값 ({ length, texture, density, damage, currentLevel })
  merged_values         jsonb not null,
  final_values          jsonb not null,
  -- 화면에서 `확인 필요`로 표시한 항목 · 사용자가 병합 값과 다르게 고친 항목
  needs_check           text[] not null default '{}'
    check (needs_check <@ array['length', 'texture', 'density', 'damage', 'currentLevel']),
  edited_fields         text[] not null default '{}'
    check (edited_fields <@ array['length', 'texture', 'density', 'damage', 'currentLevel']),
  created_at            timestamptz not null default now(),
  constraint analysis_feedback_classifier_needs_embed check (
    (classifier_values is null and length_classifier_id is null and texture_classifier_id is null) or embed_model is not null
  )
);

create index analysis_feedback_created_at_idx on analysis_feedback (created_at desc);
create index analysis_feedback_user_id_idx on analysis_feedback (user_id) where user_id is not null;

alter table classifier_models enable row level security;
alter table analysis_feedback enable row level security;

commit;
