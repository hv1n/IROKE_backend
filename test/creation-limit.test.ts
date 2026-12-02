// 하루 생성 한도는 브라우저(clientId) 기준이다: IP를 바꿔도 초기화되지 않는다.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { createApp as CreateApp } from '../src/createApp.js';

// env는 import 시점에 읽으므로 먼저 설정한다
Object.assign(process.env, {
  AI_MODE: 'mock',
  LOG_DIR: mkdtempSync(path.join(tmpdir(), 'iroke-log-')),
  MOCK_DELAY_MIN_MS: '0',
  MOCK_DELAY_MAX_MS: '0',
  GENERATION_DAILY_LIMIT: '1',
});

let app: ReturnType<typeof CreateApp>;
beforeAll(async () => {
  app = (await import('../src/createApp.js')).createApp();
});

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const body = JSON.stringify({
  selfie: PNG,
  reference: PNG,
  styleTag: '레이어드컷',
  profile: { length: 'medium', texture: 'wavy', density: 'medium', damage: 3, currentLevel: 5, history: [] },
  profileSource: { editedFields: [], confirmedAt: '2026-10-08T10:00:00.000Z' },
  styleSource: { chosen: 'suggestion', suggestionIndex: 0 },
});
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const generate = (clientId: string, ip: string) =>
  app.request('/api/generations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-iroke-client-id': clientId, 'x-forwarded-for': ip },
    body,
  });

describe('하루 생성 한도 (GENERATION_DAILY_LIMIT)', () => {
  it('같은 브라우저는 IP가 바뀌어도 한도를 공유하고, 다른 브라우저는 따로 센다', async () => {
    expect((await generate(A, '1.1.1.1')).status).toBe(200);
    expect((await generate(A, '1.1.1.1')).status).toBe(429);
    expect((await generate(A, '2.2.2.2')).status).toBe(429);
    expect((await generate(B, '1.1.1.1')).status).toBe(200);
  });

  it('브라우저 ID가 없는 요청은 IP별로 센다', async () => {
    expect((await generate('', '3.3.3.3')).status).toBe(200);
    expect((await generate('', '3.3.3.3')).status).toBe(429);
    expect((await generate('', '4.4.4.4')).status).toBe(200);
  });
});
