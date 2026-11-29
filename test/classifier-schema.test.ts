// 003_classifier.sql 검증: PGlite에 001 + 003을 적용하고 제약이 의도대로 막는지 본다.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), 'utf8');
const EMBED = 'dinov2-small@v1+21c740eb';
const CLIENT = '0b6f6c1e-2d0a-4c1e-9a5b-6f1d2c3b4a59';

let db: PGlite;

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(read('001_v2.sql'));
  await db.exec(read('003_classifier.sql'));
}, 30_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec('truncate analysis_feedback, classifier_models, users cascade');
});

const weights = (classes: string[], link = classes.length > 2 ? 'softmax' : 'sigmoid') => ({
  classes,
  coef: [Array(384).fill(0.01)],
  intercept: [0],
  link,
});

async function insertModel(o: { target?: string; embed?: string; version?: number; weights?: unknown; active?: boolean } = {}) {
  const r = await db.query<{ id: string }>(
    `insert into classifier_models (target, embed_model, version, weights, train_size, is_active, trained_at)
     values ($1, $2, $3, $4, 100, $5, now()) returning id`,
    [o.target ?? 'texture', o.embed ?? EMBED, o.version ?? 1, JSON.stringify(o.weights ?? weights(['straight', 'wavy'])), o.active ?? false],
  );
  return r.rows[0]!.id;
}

const feedback = (o: Record<string, unknown> = {}) => ({
  client_id: CLIENT,
  user_id: null,
  capture_method: 'camera',
  prompt_version: 'v1',
  gemini_values: { length: { value: 'bob', confidence: 'high' } },
  embed_model: null,
  classifier_values: null,
  length_classifier_id: null,
  texture_classifier_id: null,
  merged_values: { length: 'bob' },
  final_values: { length: 'bob' },
  needs_check: [],
  edited_fields: [],
  ...o,
});

async function insertFeedback(o: Record<string, unknown> = {}) {
  const f = feedback(o);
  const cols = Object.keys(f);
  const vals = Object.values(f).map((v) => (v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v));
  await db.query(`insert into analysis_feedback (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
}

describe('classifier_models', () => {
  it('항목마다 활성 분류기는 하나만', async () => {
    await insertModel({ version: 1, active: true });
    await expect(insertModel({ version: 2, active: true })).rejects.toThrow(/classifier_models_active_target_idx/);
    await insertModel({ version: 2, active: false });
    await insertModel({ target: 'length', weights: weights(['short', 'bob', 'medium', 'long']), active: true });
  });

  it('같은 항목·전처리·버전은 중복 불가', async () => {
    await insertModel();
    await expect(insertModel()).rejects.toThrow(/unique/i);
    await insertModel({ embed: 'dinov2-small@v2+0123abcd' });
  });

  it('클래스는 항목의 값만', async () => {
    await expect(insertModel({ target: 'length', weights: weights(['straight', 'wavy']) })).rejects.toThrow(/classifier_models_classes/);
    await expect(insertModel({ weights: weights(['straight', 'kinky']) })).rejects.toThrow(/classifier_models_classes/);
  });

  it('가중치 모양과 link 확인', async () => {
    await expect(insertModel({ weights: { ...weights(['straight', 'wavy']), link: 'relu' } })).rejects.toThrow(/weights_shape/);
    await expect(insertModel({ weights: { classes: ['straight', 'wavy'], link: 'sigmoid' } })).rejects.toThrow(/weights_shape/);
    await expect(insertModel({ weights: weights(['straight']) })).rejects.toThrow(/weights_shape/);
  });

  it('embed_model 형식', async () => {
    await expect(insertModel({ embed: 'dinov2-small' })).rejects.toThrow(/embed_model/);
  });
});

describe('analysis_feedback', () => {
  it('분류기 없이 Gemini 값만 남길 수 있다', async () => {
    await insertFeedback();
    await insertFeedback({ client_id: 'anonymous', capture_method: 'upload' });
  });

  it('분류기를 썼으면 embed_model이 있어야 한다', async () => {
    const id = await insertModel({ active: true });
    const classifier_values = { texture: { probs: { straight: 0.8, wavy: 0.2 } } };
    await expect(insertFeedback({ classifier_values, texture_classifier_id: id })).rejects.toThrow(/classifier_needs_embed/);
    await insertFeedback({ classifier_values, texture_classifier_id: id, embed_model: EMBED, merge_threshold: 0.6 });
  });

  it('항목 목록·client_id·촬영 방식 확인', async () => {
    await expect(insertFeedback({ needs_check: ['hairline'] })).rejects.toThrow(/needs_check/);
    await expect(insertFeedback({ edited_fields: ['color'] })).rejects.toThrow(/edited_fields/);
    await expect(insertFeedback({ client_id: 'not-a-uuid' })).rejects.toThrow(/client_id/);
    await expect(insertFeedback({ capture_method: 'gallery' })).rejects.toThrow(/capture_method/);
    await insertFeedback({ needs_check: ['texture'], edited_fields: ['length', 'currentLevel'] });
  });

  it('탈퇴하면 user_id만 비운다', async () => {
    const u = await db.query<{ id: string }>(`insert into users (kakao_id, nickname) values ('k1', 'n') returning id`);
    await insertFeedback({ user_id: u.rows[0]!.id });
    await db.query('delete from users');
    const r = await db.query<{ user_id: string | null }>('select user_id from analysis_feedback');
    expect(r.rows).toEqual([{ user_id: null }]);
  });

  it('RLS가 켜져 있다', async () => {
    const r = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relname in ('classifier_models', 'analysis_feedback') order by relname`,
    );
    expect(r.rows).toEqual([
      { relname: 'analysis_feedback', relrowsecurity: true },
      { relname: 'classifier_models', relrowsecurity: true },
    ]);
  });
});
