// 사용자별 하루 시안 생성 횟수 제한 + 비로그인 유료 AI 엔드포인트 단기 버스트 제한.
// 단일 인스턴스 메모리 기준이므로, 운영 트래픽이 늘어나면 Redis/Upstash 등으로 이전한다.

const MAX_KEYS = 10_000;

export function createDailyLimiter(limit: number | null, today = () => new Date().toISOString().slice(0, 10)) {
  const counts = new Map<string, number>();
  let lastDay = '';
  const key = (clientId: string) => `${today()}:${clientId}`;
  const sweep = (day: string) => {
    if (lastDay !== day) {
      for (const old of counts.keys()) if (!old.startsWith(`${day}:`)) counts.delete(old);
      lastDay = day;
    }
    if (counts.size > MAX_KEYS) {
      const oldest = counts.keys().next().value;
      if (oldest !== undefined) counts.delete(oldest);
    }
  };
  return {
    /** 한 번 더 생성해도 되는지 */
    allows(clientId: string): boolean {
      return limit == null || (counts.get(key(clientId)) ?? 0) < limit;
    },
    /** provider를 호출할 때마다 센다 (실패·재시도도 과금되므로 포함) */
    record(clientId: string) {
      if (limit == null) return;
      const day = today();
      sweep(day);
      const k = `${day}:${clientId}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    },
  };
}

/** 고정 윈도우 단기 속도 제한 (IP 기반 유료 AI 남용 방지) */
export function createWindowLimiter(maxPerWindow: number, windowMs: number, now = () => Date.now()) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    consume(id: string): boolean {
      const t = now();
      const cur = buckets.get(id);
      if (!cur || cur.resetAt <= t) {
        if (buckets.size >= MAX_KEYS) {
          for (const [k, v] of buckets) if (v.resetAt <= t) buckets.delete(k);
          if (buckets.size >= MAX_KEYS) {
            const first = buckets.keys().next().value;
            if (first !== undefined) buckets.delete(first);
          }
        }
        buckets.set(id, { count: 1, resetAt: t + windowMs });
        return true;
      }
      if (cur.count >= maxPerWindow) return false;
      cur.count += 1;
      return true;
    },
  };
}
