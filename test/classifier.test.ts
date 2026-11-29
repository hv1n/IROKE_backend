// 모발 분류기: 확률 계산 · 병합 규칙 · /status · /analysis/hair/merge · 프로필 확정 피드백
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mergeAnalysis, mergeField, parseWeights, predict, type ClassifierRow, type ClassifierWeights } from '../src/analysis/classifier.js';
import { createMemoryClassifierStore } from '../src/analysis/classifierStore.js';
import { createApp } from '../src/createApp.js';
import { EMBED_MODEL, type HairAnalysis, type HairEmbedding, type HairMergeResponse } from '../src/shared/index.js';
import { PROFILE, setup } from './helpers.js';

const LEN_ID = '11111111-1111-4111-8111-111111111111';
const TEX_ID = '22222222-2222-4222-8222-222222222222';

// 3차원 벡터 + 규칙 특징 2개짜리 작은 분류기 (기대값은 손으로 계산)
const lengthWeights: ClassifierWeights = {
  classes: ['bob', 'long', 'medium', 'short'],
  // 입력 [v0, v1, v2, r0, r1]
  coef: [
    [1, 0, 0, 0, 0],
    [0, 1, 0, 1, 0],
    [0, 0, 1, 0, 1],
    [0, 0, 0, 0, 0],
  ],
  intercept: [0, 0, 0, 0],
  link: 'softmax',
  input: { vector: 'length', dim: 3, rule: { names: ['hair_end', 'shoulder_gap'], mean: [2, 0], std: [1, 0.5] } },
};
const textureWeights: ClassifierWeights = {
  classes: ['straight', 'wavy'],
  coef: [[2, 0, 0]],
  intercept: [-1],
  link: 'sigmoid',
  input: { vector: 'texture', dim: 3, rule: null },
};
const CLASSIFIERS: ClassifierRow[] = [
  { id: LEN_ID, target: 'length', embedModel: EMBED_MODEL, weights: lengthWeights },
  { id: TEX_ID, target: 'texture', embedModel: EMBED_MODEL, weights: textureWeights },
];

const ANALYSIS: HairAnalysis = {
  model: 'mock-analyzer',
  analyzedAt: '2026-11-30T00:00:00.000Z',
  length: { value: 'medium', confidence: 'medium', reason: '어깨에 닿아요.' },
  texture: { value: 'straight', confidence: 'medium', reason: '컬이 없어요.' },
  density: { value: 'medium', confidence: 'low', reason: '어두워요.' },
  damage: { value: 3, confidence: 'medium', reason: '보통이에요.' },
  currentLevel: { value: 5, confidence: 'high', reason: '갈색이에요.' },
  colorDescription: '갈색',
  notes: '',
};

const embedding = (o: Partial<HairEmbedding> = {}): HairEmbedding => ({
  embedModel: EMBED_MODEL,
  faceOk: true,
  undetermined: false,
  // long 쪽: v1 = 3, 규칙 hair_end 3 → (3−2)/1 = 1 → z_long = 4
  length: [0, 3, 0],
  // wavy: z = 2·1.5 − 1 = 2 → p(wavy) = 0.881
  texture: [1.5, 0, 0],
  rule: { hairEnd: 3, shoulderGap: null },
  ...o,
});

describe('설정 식별자', () => {
  it('EMBED_MODEL = embed.json 파일 해시', () => {
    const raw = readFileSync(new URL('../src/shared/config/embed.json', import.meta.url));
    const cfg = JSON.parse(raw.toString('utf8')) as { model: { name: string }; version: number };
    const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
    expect(EMBED_MODEL).toBe(`${cfg.model.name}@v${cfg.version}+${hash}`);
  });
});

describe('확률 계산', () => {
  it('softmax + 규칙 특징 표준화 (결측은 0)', () => {
    const p = predict(lengthWeights, [0, 3, 0], { hairEnd: 3, shoulderGap: null });
    const z = [0, 4, 0, 0];
    const e = z.map(Math.exp);
    const sum = e.reduce((a, b) => a + b);
    expect(p.long).toBeCloseTo(e[1]! / sum, 12);
    expect(p.bob).toBeCloseTo(1 / sum, 12);
    // shoulderGap 0.5 → (0.5 − 0)/0.5 = 1 → medium z = 1
    const q = predict(lengthWeights, [0, 0, 0], { hairEnd: 2, shoulderGap: 0.5 });
    expect(q.medium).toBeCloseTo(Math.E / (3 + Math.E), 12);
  });

  it('sigmoid: classes[1]의 확률', () => {
    const p = predict(textureWeights, [1.5, 0, 0], null);
    expect(p.wavy).toBeCloseTo(1 / (1 + Math.exp(-2)), 12);
    expect(p.straight! + p.wavy!).toBeCloseTo(1, 12);
  });

  it('weights 형식이 틀리면 쓰지 않는다', () => {
    expect(parseWeights(lengthWeights, 'length')).not.toBeNull();
    expect(parseWeights(lengthWeights, 'texture')).toBeNull();
    expect(parseWeights({ ...lengthWeights, coef: [[1, 0, 0]] }, 'length')).toBeNull();
    expect(parseWeights({ ...textureWeights, classes: ['straight', 'wavy', 'curly'] }, 'texture')).toBeNull();
    expect(parseWeights({ ...lengthWeights, input: { ...lengthWeights.input, rule: { names: ['x', 'y'], mean: [0, 0], std: [1, 1] } } }, 'length')).toBeNull();
  });
});

describe('병합 규칙', () => {
  const g = (value: string, confidence: 'high' | 'medium' | 'low') => ({ value, confidence, reason: 'Gemini' });
  const probs = { short: 0.05, bob: 0.7, medium: 0.2, long: 0.05 };

  it('0: Gemini 값이 분류기 클래스에 없으면 Gemini 값', () => {
    expect(mergeField('texture', g('curly', 'low'), { straight: 0.9, wavy: 0.1 }, 0.6)).toEqual({ estimate: g('curly', 'low'), needsCheck: false });
  });
  it('1: 같으면 그 값', () => {
    expect(mergeField('length', g('bob', 'low'), probs, 0.6).estimate.value).toBe('bob');
  });
  it('2: 다르고 Gemini high → Gemini 값 + 확인 필요', () => {
    const d = mergeField('length', g('medium', 'high'), probs, 0.6);
    expect(d.estimate).toMatchObject({ value: 'medium', confidence: 'low' });
    expect(d.estimate.reason).toContain('(중단발 · 단발)');
    expect(d.needsCheck).toBe(true);
  });
  it('3: 다르고 점수 ≥ 기준값 → 분류기 값', () => {
    const d = mergeField('length', g('medium', 'medium'), probs, 0.6);
    expect(d.estimate).toMatchObject({ value: 'bob', confidence: 'medium' });
    expect(d.needsCheck).toBe(false);
    expect(mergeField('length', g('medium', 'low'), { ...probs, bob: 0.85, medium: 0.05 }, 0.6).estimate.confidence).toBe('high');
  });
  it('4: 나머지 → Gemini 값 + 확인 필요', () => {
    const d = mergeField('length', g('medium', 'medium'), probs, 0.75);
    expect(d.estimate).toMatchObject({ value: 'medium', confidence: 'low' });
    expect(d.needsCheck).toBe(true);
  });
});

describe('mergeAnalysis', () => {
  const run = (emb: HairEmbedding | null, classifiers = CLASSIFIERS) =>
    mergeAnalysis({ analysis: ANALYSIS, embedding: emb, embedModel: EMBED_MODEL, classifiers, threshold: 0.6 });

  it('분류기 값 적용 + 기록', () => {
    const { analysis, record } = run(embedding());
    expect(analysis.length.value).toBe('long');
    expect(analysis.texture.value).toBe('wavy');
    expect(analysis.density).toEqual(ANALYSIS.density);
    expect(record).toMatchObject({
      embedModel: EMBED_MODEL,
      lengthClassifierId: LEN_ID,
      textureClassifierId: TEX_ID,
      threshold: 0.6,
      merged: { length: 'long', texture: 'wavy', density: 'medium', damage: 3, currentLevel: 5 },
      gemini: { length: { value: 'medium', confidence: 'medium' } },
      needsCheck: ['density'],
    });
    expect(record.classifierValues?.length?.undetermined).toBe(false);
    expect(record.classifierValues?.texture?.probs.wavy).toBeCloseTo(0.8808, 4);
  });

  it('머리끝이 사진 밖 → 기장은 Gemini 값 + 확인 필요 (확률은 기록)', () => {
    const { analysis, record } = run(embedding({ undetermined: true }));
    expect(analysis.length).toMatchObject({ value: 'medium', confidence: 'low' });
    expect(record.classifierValues?.length?.undetermined).toBe(true);
    expect(record.needsCheck).toEqual(['length', 'density']);
    expect(analysis.texture.value).toBe('wavy');
  });

  it('얼굴 못 찾음 · 설정 다름 · 전처리 없음 · 분류기 없음 → Gemini 값 그대로', () => {
    for (const r of [run(embedding({ faceOk: false })), run(embedding({ embedModel: 'dinov2-small@v1+21c740eb' })), run(null), run(embedding(), [])]) {
      expect(r.analysis).toEqual(ANALYSIS);
      expect(r.record.classifierValues).toBeNull();
      expect(r.record.lengthClassifierId).toBeNull();
    }
    expect(run(null).record.embedModel).toBeNull();
  });

  it('벡터 차원이 다르면 그 항목만 뺀다', () => {
    const { record } = run(embedding({ length: [1, 2] }));
    expect(record.lengthClassifierId).toBeNull();
    expect(record.textureClassifierId).toBe(TEX_ID);
  });
});

describe('API', () => {
  const on = (classifiers = CLASSIFIERS) => {
    const store = createMemoryClassifierStore(classifiers);
    return { store, t: setup({ classifiers: store, config: { hairClassifier: { mode: 'on', threshold: 0.6 } } }) };
  };

  it('/status: 플래그가 꺼져 있거나 활성 분류기가 없으면 hairClassifier = null', async () => {
    expect((await setup().call('GET', '/status')).body).toMatchObject({ hairClassifier: null });
    expect((await on([]).t.call('GET', '/status')).body).toMatchObject({ hairClassifier: null });
    const other = CLASSIFIERS.map((c) => ({ ...c, embedModel: 'dinov2-small@v1+21c740eb' }));
    expect((await on(other).t.call('GET', '/status')).body).toMatchObject({ hairClassifier: null });
    expect((await on().t.call('GET', '/status')).body).toMatchObject({ hairClassifier: { embedModel: EMBED_MODEL } });
  });

  it('test 모드: x-iroke-classifier: test 요청에만 켜진다', async () => {
    const store = createMemoryClassifierStore(CLASSIFIERS);
    const t = setup({ classifiers: store, config: { hairClassifier: { mode: 'test', threshold: 0.6 } } });
    const TEST = { 'x-iroke-classifier': 'test' };
    expect((await t.call('GET', '/status')).body).toMatchObject({ hairClassifier: null });
    expect((await t.call('GET', '/status', { headers: TEST })).body).toMatchObject({ hairClassifier: { embedModel: EMBED_MODEL } });
    const body = { analysis: ANALYSIS, embedding: embedding() };
    expect((await t.call('POST', '/analysis/hair/merge', { body })).status).toBe(404);
    const res = await t.call('POST', '/analysis/hair/merge', { body, headers: TEST });
    expect(res.status).toBe(200);
    const { record } = res.body as HairMergeResponse;
    const confirm = (headers: Record<string, string>) =>
      t.call('POST', '/profile-confirmations', {
        headers,
        body: { profile: PROFILE, profileSource: { editedFields: [], confirmedAt: '2026-11-30T00:00:00.000Z' }, feedback: { captureMethod: 'camera', record, needsCheck: [] } },
      });
    await confirm({});
    expect(store.feedback).toHaveLength(0);
    await confirm(TEST);
    expect(store.feedback).toHaveLength(1);
  });

  it('CORS: 테스트 헤더 허용', async () => {
    const app = createApp({ classifiers: createMemoryClassifierStore() });
    const res = await app.request('/api/status', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-iroke-classifier' },
    });
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('x-iroke-classifier');
  });

  it('/analysis/hair/merge: 꺼져 있으면 404', async () => {
    expect((await setup().call('POST', '/analysis/hair/merge', { body: { analysis: ANALYSIS, embedding: null } })).status).toBe(404);
  });

  it('/analysis/hair/merge: 병합 결과', async () => {
    const { t } = on();
    const res = await t.call('POST', '/analysis/hair/merge', { body: { analysis: ANALYSIS, embedding: embedding() } });
    expect(res.status).toBe(200);
    const body = res.body as HairMergeResponse;
    expect(body.analysis.length.value).toBe('long');
    expect(body.record.lengthClassifierId).toBe(LEN_ID);
    const none = (await t.call('POST', '/analysis/hair/merge', { body: { analysis: ANALYSIS, embedding: null } })).body as HairMergeResponse;
    expect(none.analysis).toEqual(ANALYSIS);
  });

  it('/analysis/hair/merge: 형식 검사', async () => {
    const { t } = on();
    const bad = [
      { analysis: { ...ANALYSIS, length: { value: 'giant', confidence: 'high', reason: '' } }, embedding: null },
      { analysis: ANALYSIS },
      { analysis: ANALYSIS, embedding: { ...embedding(), length: ['x'] } },
      { analysis: ANALYSIS, embedding: { ...embedding(), rule: { hairEnd: 'x', shoulderGap: null } } },
      { analysis: ANALYSIS, embedding: { ...embedding(), length: Array(2000).fill(0) } },
    ];
    for (const body of bad) expect((await t.call('POST', '/analysis/hair/merge', { body })).status).toBe(400);
  });

  it('프로필 확정: 피드백 기록 (고친 항목은 병합 값 기준)', async () => {
    const { t, store } = on();
    const { record } = (await t.call('POST', '/analysis/hair/merge', { body: { analysis: ANALYSIS, embedding: embedding() } })).body as HairMergeResponse;
    const profile = { ...PROFILE, length: 'long', texture: 'straight', density: 'medium', damage: 3, currentLevel: 5 };
    const res = await t.call('POST', '/profile-confirmations', {
      headers: { 'x-iroke-client-id': '0b6f6c1e-2d0a-4c1e-9a5b-6f1d2c3b4a59' },
      body: {
        profile,
        profileSource: { editedFields: ['texture'], confirmedAt: '2026-11-30T00:00:00.000Z' },
        feedback: { captureMethod: 'upload', record, needsCheck: [...record.needsCheck, 'texture'] },
      },
    });
    expect(res.status).toBe(204);
    expect(store.feedback).toHaveLength(1);
    expect(store.feedback[0]).toMatchObject({
      clientId: '0b6f6c1e-2d0a-4c1e-9a5b-6f1d2c3b4a59',
      userId: null,
      captureMethod: 'upload',
      embedModel: EMBED_MODEL,
      lengthClassifierId: LEN_ID,
      mergeThreshold: 0.6,
      mergedValues: { length: 'long', texture: 'wavy' },
      finalValues: { length: 'long', texture: 'straight', currentLevel: 5 },
      needsCheck: ['density', 'texture'],
      editedFields: ['texture'],
    });
  });

  it('프로필 확정: 피드백이 틀리거나 플래그가 꺼져 있으면 기록하지 않지만 확정은 된다', async () => {
    const { t, store } = on();
    const body = (feedback: unknown) => ({ profile: PROFILE, profileSource: { editedFields: [], confirmedAt: '2026-11-30T00:00:00.000Z' }, feedback });
    expect((await t.call('POST', '/profile-confirmations', { body: body({ captureMethod: 'fax', record: {}, needsCheck: [] }) })).status).toBe(204);
    expect(store.feedback).toHaveLength(0);

    const offStore = createMemoryClassifierStore(CLASSIFIERS);
    const off = setup({ classifiers: offStore });
    const { record } = (await on().t.call('POST', '/analysis/hair/merge', { body: { analysis: ANALYSIS, embedding: null } })).body as HairMergeResponse;
    expect((await off.call('POST', '/profile-confirmations', { body: body({ captureMethod: 'camera', record, needsCheck: [] }) })).status).toBe(204);
    expect(offStore.feedback).toHaveLength(0);
  });
});
