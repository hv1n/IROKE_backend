// classifierStore의 Postgres 구현: PGlite에 001 + 003을 적용하고 postgres.js로 붙어서 읽기·쓰기를 확인한다.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresClassifierStore, type AnalysisFeedbackRow } from '../src/analysis/classifierStore.js';
import { createSql } from '../src/repo/postgres.js';
import { EMBED_MODEL } from '../src/shared/index.js';

const read = (name: string) => readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), 'utf8');
const weights = {
  classes: ['straight', 'wavy'],
  coef: [[2, 0, 0]],
  intercept: [-1],
  link: 'sigmoid',
  input: { vector: 'texture', dim: 3, rule: null },
};

let db: PGlite;
let server: PGLiteSocketServer;
let sql: Sql;

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(read('001_v2.sql'));
  await db.exec(read('003_classifier.sql'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  server = new PGLiteSocketServer({ db, port, maxConnections: 4 });
  await server.start();
  sql = createSql(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, { max: 1 });
}, 30_000);

afterAll(async () => {
  await sql?.end({ timeout: 1 });
  await server?.stop();
  await db?.close();
});

describe('Postgres classifierStore', () => {
  it('활성 분류기만, 형식이 틀린 행은 빼고 읽는다 · 피드백을 쓴다', async () => {
    const ins = (target: string, version: number, w: unknown, active: boolean) =>
      db.query<{ id: string }>(
        `insert into classifier_models (target, embed_model, version, weights, train_size, is_active, trained_at)
         values ($1, $2, $3, $4, 100, $5, now()) returning id`,
        [target, EMBED_MODEL, version, JSON.stringify(w), active],
      );
    const good = (await ins('texture', 1, weights, true)).rows[0]!.id;
    await ins('texture', 2, weights, false);
    // CHECK는 통과하지만 coef 차원이 틀린 행 → 서버가 뺀다
    await ins('length', 1, { ...weights, classes: ['bob', 'long'], input: { ...weights.input, vector: 'length' }, coef: [[1]] }, true);

    const store = createPostgresClassifierStore(sql);
    const rows = await store.listActive();
    expect(rows.map((r) => [r.id, r.target, r.embedModel])).toEqual([[good, 'texture', EMBED_MODEL]]);
    expect(rows[0]!.weights.coef).toEqual([[2, 0, 0]]);

    const row: AnalysisFeedbackRow = {
      clientId: '0b6f6c1e-2d0a-4c1e-9a5b-6f1d2c3b4a59',
      userId: null,
      captureMethod: 'camera',
      promptVersion: 'v1',
      geminiValues: {
        length: { value: 'bob', confidence: 'high' },
        texture: { value: 'straight', confidence: 'medium' },
        density: { value: 'medium', confidence: 'low' },
        damage: { value: 2, confidence: 'medium' },
        currentLevel: { value: 4, confidence: 'high' },
      },
      embedModel: EMBED_MODEL,
      classifierValues: { texture: { probs: { straight: 0.3, wavy: 0.7 } } },
      lengthClassifierId: null,
      textureClassifierId: good,
      mergeThreshold: 0.6,
      mergedValues: { length: 'bob', texture: 'wavy', density: 'medium', damage: 2, currentLevel: 4 },
      finalValues: { length: 'bob', texture: 'straight', density: 'medium', damage: 2, currentLevel: 4 },
      needsCheck: ['density'],
      editedFields: ['texture'],
    };
    await store.insertFeedback(row);
    const saved = await db.query<Record<string, unknown>>('select * from analysis_feedback');
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]).toMatchObject({
      client_id: row.clientId,
      capture_method: 'camera',
      embed_model: EMBED_MODEL,
      texture_classifier_id: good,
      needs_check: ['density'],
      edited_fields: ['texture'],
      classifier_values: { texture: { probs: { straight: 0.3, wavy: 0.7 } } },
      final_values: row.finalValues,
    });
    expect(Number(saved.rows[0]!.merge_threshold)).toBe(0.6);
  });
});
