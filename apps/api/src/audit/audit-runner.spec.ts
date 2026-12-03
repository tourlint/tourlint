import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { STANDARD_VERSION, type TargetProfileSeed } from '@tourlint/shared';
import { InMemoryApiCallLogger } from '../external/api-call-log';
import { DEFAULT_AUDIT_SETTINGS } from '../engine/rules/types';
import {
  ContentNotFoundError, createKtoClient, FixtureKtoTransport, KtoAuthError, KtoClient, KtoQuotaExceededError,
} from '../external/kto';
import {
  AuditRunner, DEFAULT_AUDIT_CONCURRENCY, concurrencyFromEnv, departureStamp,
  replacementRule, uniqueContentIds, withConcurrency,
  type ClimateNormalLookup, type ItineraryItemRow, type ProductRow,
  type TargetProfileLookup,
} from './audit-runner';
import { FixtureKmaTransport, ForecastProviderError, KmaClient } from '../external/kma';
import { FixtureKakaoTransport, KakaoMobilityClient, RouteProviderError } from '../external/kakao';
import { RULESET_VERSION } from './rule-registry';
import { R03TimeOverlapRule } from '../engine/rules/r03-overlap';

/**
 * 파이프라인 관통 — **픽스처 리플레이로 공사 호출 0건**이다.
 *
 * D2 에서 리플레이를 넣은 이유가 여기 있다. 파이프라인을 고칠 때마다 실호출을 하면
 * 하루 예산 800건이 금방 마른다.
 */
const FIXTURE_ENV = {
  KTO_MODE: 'fixture',
  KTO_FIXTURE_DIR: join(__dirname, '../../../../fixtures/kto'),
};

const clock = (): Date => new Date('2026-10-01T09:00:00Z');

function runner(over: Partial<Parameters<typeof makeRunner>[0]> = {}): AuditRunner {
  return makeRunner({ ...over });
}

function makeRunner(opts: {
  concurrency?: number;
  onProgress?: (d: number, t: number) => void;
  kma?: KmaClient;
  climate?: ClimateNormalLookup;
  clock?: () => Date;
  profileOf?: TargetProfileLookup;
  maxReplacementCalls?: number;
  settings?: typeof DEFAULT_AUDIT_SETTINGS;
}): AuditRunner {
  return new AuditRunner({
    kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV),
    clock: opts.clock ?? clock,
    concurrency: opts.concurrency,
    onProgress: opts.onProgress,
    kma: opts.kma,
    climate: opts.climate,
    profileOf: opts.profileOf,
    maxReplacementCalls: opts.maxReplacementCalls,
    settings: opts.settings,
  });
}

const KMA_FIXTURES = join(__dirname, '../../../../fixtures/kma');
const kmaClient = (): KmaClient =>
  new KmaClient({ transport: new FixtureKmaTransport(KMA_FIXTURES), logger: new InMemoryApiCallLogger() });

const product: ProductRow = { id: 31, startDate: '2026-10-13', nights: 1, transport: 'CAR' };

const item = (over: Partial<ItineraryItemRow> & Pick<ItineraryItemRow, 'id' | 'dayNo' | 'seq'>): ItineraryItemRow => ({
  startTime: '10:00', endTime: '11:00', endTimeSource: 'INPUT',
  placeLabel: '테스트', itemType: 'SIGHT', ktoContentId: null, contentTypeId: null,
  lclsSystm1: null, lclsSystm2: null, lclsSystm3: null, mapX: null, mapY: null, matchStatus: 'CONFIRMED', ...over,
});

/** TP-03 의 축약판 — 실제 픽스처가 있는 콘텐츠만 골랐다 */
const TP03_LIKE: readonly ItineraryItemRow[] = [
  // 가람집옹심이(2868839, 음식점) — 매주 화요일 휴무 · 10/13 은 화요일 → 차단
  item({ id: 2, dayNo: 1, seq: 2, startTime: '12:00', endTime: '13:00', itemType: 'MEAL',
         placeLabel: '가람집옹심이', ktoContentId: '2868839', contentTypeId: 39, lclsSystm2: 'FD01' }),
  // 오죽헌(129784, 문화시설) — 가람집과 30분 중복 → 오류
  item({ id: 3, dayNo: 1, seq: 3, startTime: '12:30', endTime: '14:00',
         placeLabel: '오죽헌·시립박물관', ktoContentId: '129784', contentTypeId: 14, lclsSystm2: 'VE07' }),
  // 경포벚꽃축제(695592, 행사) — 2026-04-04~04-11 · 2일차 10/14 방문 → 차단
  item({ id: 5, dayNo: 2, seq: 1, startTime: '09:00', endTime: '10:00',
         placeLabel: '경포벚꽃축제', ktoContentId: '695592', contentTypeId: 15, lclsSystm2: 'EV01' }),
];

describe('uniqueContentIds — 같은 곳을 두 번 조회하지 않는다', () => {
  it('중복을 걷어낸다', () => {
    const targets = uniqueContentIds([
      item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '125769', contentTypeId: 12 }),
      item({ id: 2, dayNo: 2, seq: 1, ktoContentId: '125769', contentTypeId: 12 }),
    ]);
    expect(targets).toHaveLength(1);
  });

  it('확정되지 않은 항목은 대상이 아니다', () => {
    expect(uniqueContentIds([
      item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '125769', contentTypeId: 12, matchStatus: 'PENDING' }),
      item({ id: 2, dayNo: 1, seq: 2, ktoContentId: null, contentTypeId: null, matchStatus: 'EXCLUDED' }),
    ])).toHaveLength(0);
  });

  it('조회 순서를 고정한다 — 흔들리면 호출 로그와 진행률이 실행마다 달라진다', () => {
    const a = uniqueContentIds([
      item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '999', contentTypeId: 12 }),
      item({ id: 2, dayNo: 1, seq: 2, ktoContentId: '1000', contentTypeId: 12 }),
    ]);
    const b = uniqueContentIds([
      item({ id: 2, dayNo: 1, seq: 1, ktoContentId: '1000', contentTypeId: 12 }),
      item({ id: 1, dayNo: 1, seq: 2, ktoContentId: '999', contentTypeId: 12 }),
    ]);
    expect(a).toEqual(b);
  });

  it('지원하지 않는 유형은 조회하지 않는다', () => {
    expect(uniqueContentIds([item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '1', contentTypeId: 25 })])).toHaveLength(0);
  });
});

describe('AuditRunner — 관통', () => {
  it('TP-03 축약판에서 세 규칙이 모두 발동한다', async () => {
    const result = await runner().run(product, TP03_LIKE);

    const codes = result.findings.map((f) => f.reasonCode).sort();
    expect(codes).toContain('REST_DAY_CONFLICT'); // R01 — 가람집 화요일 휴무
    expect(codes).toContain('TIME_OVERLAP');      // R03 — 30분 중복
    expect(codes).toContain('EVENT_ENDED');       // R02 — 끝난 축제

    expect(result.targetCount).toBe(3);
    expect(result.failedCount).toBe(0);
    expect(result.rulesetVersion).toBe(RULESET_VERSION);
  });

  it('🔴 출발 1일 이내면 검수 날짜를 한국 날짜로 넘겨 「출발 전 운영기관 최종 확인」 이 뜬다 (FR-AU-085 · #808)', async () => {
    const departure = (r: Awaited<ReturnType<AuditRunner['run']>>) =>
      r.findings.filter((f) => f.reasonCode === 'PRE_DEPARTURE_CHECK');
    // 출발(10/13) 전날 한국 시각 01:00 — UTC 로는 아직 10/11 이라 UTC 날짜를 쓰면 이틀 전으로 센다
    const eve = await runner({ clock: () => new Date('2026-10-11T16:00:00Z') }).run(product, TP03_LIKE);
    expect(departure(eve)).toHaveLength(1);
    expect(departure(eve)[0]).toMatchObject({ ruleCode: 'R05', targetItemId: null, needsConfirmation: true });
    // 감점하지 않는다 — 같은 일정을 멀리서 검수한 점수와 같다
    const far = await runner().run(product, TP03_LIKE);
    expect(departure(far)).toHaveLength(0);
    expect(eve.score.score).toBe(far.score.score);
  });

  it('🔴 적용한 기준을 실행 결과에 남긴다 — 표준 버전과 회사 기준 두 값 (DR-CF-009)', async () => {
    const standard = await runner().run(product, TP03_LIKE);
    expect(standard.settingSnapshot).toEqual({ standardVersion: STANDARD_VERSION, r07SpanHours: 6, r07MealMinutes: 60 });

    const company = await runner({ settings: { ...DEFAULT_AUDIT_SETTINGS, r07MealMinutes: 90 } }).run(product, TP03_LIKE);
    expect(company.settingSnapshot).toEqual({ standardVersion: STANDARD_VERSION, r07SpanHours: 6, r07MealMinutes: 90 });
  });

  it('일차별 방문일을 출발일에서 계산한다', async () => {
    const result = await runner().run(product, TP03_LIKE);
    const overlap = result.findings.find((f) => f.reasonCode === 'REST_DAY_CONFLICT');
    // 1일차 = 2026-10-13(화)
    expect(overlap?.evidence.date).toBe('2026-10-13');
    const ended = result.findings.find((f) => f.reasonCode === 'EVENT_ENDED');
    // 2일차 = 2026-10-14
    expect(ended?.evidence.visitDate).toBe('2026-10-14');
  });

  it('콘텐츠마다 지문을 하나씩 만든다 (DR-FP-007)', async () => {
    const result = await runner().run(product, TP03_LIKE);
    expect(result.fingerprints).toHaveLength(3);
    for (const fp of result.fingerprints) {
      expect(fp.fieldHash).toMatch(/^[0-9a-f]{64}$/);
      expect(fp.fieldNames.length).toBeGreaterThan(0);
    }
    expect(result.runFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('점수를 산식대로 낸다', async () => {
    const result = await runner().run(product, TP03_LIKE);
    const c = result.score.counts;
    expect(result.score.score).toBe(
      Math.max(0, 100 - c.BLOCKER * 25 - c.ERROR * 10 - c.WARNING * 4 - c.UNVERIFIED * 3),
    );
    expect(result.score.releaseBlocked).toBe(true);
  });

  it('진행률을 갱신한다 — 폴링 응답에 쓰인다', async () => {
    const seen: string[] = [];
    await runner({ onProgress: (d, t) => seen.push(`${d}/${t}`) }).run(product, TP03_LIKE);
    expect(seen[0]).toBe('0/3');
    expect(seen[seen.length - 1]).toBe('3/3');
  });

  describe('검수 제외 (FR-IN-025 · 026)', () => {
    const excluded = TP03_LIKE.map((i) => ({ ...i, matchStatus: 'EXCLUDED' as const, ktoContentId: null }));

    it('🔴 전 규칙의 판정 대상에서 빠진다 — 감점도 없다', async () => {
      const result = await runner().run(product, excluded);
      expect(result.findings).toEqual([]);
      expect(result.score.score).toBe(100);
    });

    it('🔴 이동 구간도 만들지 않는다 — 좌표가 없어 말할 근거가 없다', async () => {
      // R08 이 제외 항목 사이에 확인 불가를 내고 3점을 깎았다 (이슈 #348)
      const result = await runner().run(product, excluded);
      expect(result.findings.filter((f) => f.ruleCode === 'R08')).toEqual([]);
    });

    it('섞여 있으면 남은 것만 판정한다', async () => {
      const mixed = TP03_LIKE.map((i, idx) =>
        idx === 0 ? { ...i, matchStatus: 'EXCLUDED' as const } : i);
      const result = await runner().run(product, mixed);
      const excludedId = TP03_LIKE[0]?.id;
      expect(result.findings.some((f) => f.targetItemId === excludedId)).toBe(false);
      expect(result.findings.length).toBeGreaterThan(0);
    });
  });

  it('공사 호출을 한 곳당 한 번만 한다 — 같은 관광지가 두 번 나와도', async () => {
    // 리플레이는 호출 로그를 남기지 않으므로(FR-OP-007) transport 에서 센다
    const transport = new FixtureKtoTransport(FIXTURE_ENV.KTO_FIXTURE_DIR);
    const kto = new KtoClient({ transport, logger: new InMemoryApiCallLogger() });
    const r = new AuditRunner({ kto, clock });
    await r.run(product, [
      item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '2868839', contentTypeId: 39 }),
      item({ id: 2, dayNo: 2, seq: 1, ktoContentId: '2868839', contentTypeId: 39 }),
    ]);
    expect(transport.replayCounts.get('detailIntro2')).toBe(1);
  });

  /*
   * 길찾기 제공자 전면 장애 (EX-EI-022 · #795). 한 구간이 재시도까지 다 실패하면 남은 구간은
   * 부르지 않고 같은 사유로 둔다. 그 구간만의 실패(4xx)는 다른 구간을 막지 않는다.
   */
  describe('길찾기 제공자가 내려가면 남은 구간은 부르지 않는다 (EX-EI-022 · #795)', () => {
    // 네 곳 · 세 구간. 길찾기는 좌표만 있으면 부른다
    const places = [1, 2, 3, 4].map((n) => item({
      id: n, dayNo: 1, seq: n, startTime: `${String(9 + n * 2).padStart(2, '0')}:00`, endTime: `${String(10 + n * 2).padStart(2, '0')}:00`,
      placeLabel: `곳${n}`, mapX: 128.85 + n / 100, mapY: 37.77,
    }));

    it('🔴 재시도까지 다 실패한 일시 장애 뒤로는 부르지 않는다 — 남은 구간도 같은 사유다', async () => {
      let calls = 0;
      const kakao = { route: async () => { calls++; throw new RouteProviderError('HTTP 503', 503); } };
      const r = new AuditRunner({ kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV), clock, kakao: kakao as never, concurrency: 1 });
      const result = await r.run(product, places);

      expect(calls).toBe(1);
      const r08 = result.findings.filter((f) => f.ruleCode === 'R08');
      expect(r08).toHaveLength(3);
      expect(r08.every((f) => f.reasonCode === 'ROUTE_PROVIDER_FAILED')).toBe(true);
    });

    it('그 구간만의 실패(4xx)는 다른 구간을 막지 않는다', async () => {
      let calls = 0;
      const kakao = { route: async () => { calls++; throw new RouteProviderError('HTTP 400', 400); } };
      const r = new AuditRunner({ kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV), clock, kakao: kakao as never, concurrency: 1 });
      await r.run(product, places);
      expect(calls).toBe(3);
    });
  });

  describe('부분 성공 격리 (EX-CM 원칙 ①)', () => {
    it('🔴 예외로 끝난 규칙은 확인 불가로 남는다 — 0건과 같아 보이면 안 된다 (EX-AU-006 · #774)', async () => {
      const boom = vi.spyOn(R03TimeOverlapRule.prototype, 'evaluate').mockImplementation(() => {
        throw new Error('규칙 내부 오류');
      });
      try {
        const result = await runner().run(product, TP03_LIKE);

        expect(result.failedRules).toEqual(['R03']);
        expect(result.findings.some((f) => f.reasonCode === 'TIME_OVERLAP')).toBe(false);
        expect(result.findings).toContainEqual(expect.objectContaining({
          ruleCode: 'R03', severity: 'UNVERIFIED', reasonCode: 'INTERNAL_ERROR', targetItemId: null,
        }));
        // 확인 불가로 센다 — 점수가 그만큼 내려간다
        expect(result.score.counts.UNVERIFIED).toBeGreaterThanOrEqual(1);
        // 나머지 규칙은 그대로 판정된다
        expect(result.findings.some((f) => f.reasonCode === 'EVENT_ENDED')).toBe(true);
      } finally {
        boom.mockRestore();
      }
    });

    it('조회 실패한 곳은 확인 불가로 남고 나머지는 정상 판정된다', async () => {
      const withMissing = [
        ...TP03_LIKE,
        item({ id: 9, dayNo: 1, seq: 9, placeLabel: '없는 관광지', ktoContentId: '99999999', contentTypeId: 12 }),
      ];
      const result = await runner().run(product, withMissing);

      expect(result.failedCount).toBe(1);
      const isolated = result.findings.find((f) => f.evidence.isolated === true);
      // 조회가 안 된 것이라 휴무 판정과 무관하다. 사유는 실패한 이유 그대로 단다
      expect(isolated).toMatchObject({
        severity: 'UNVERIFIED', targetItemId: 9, needsConfirmation: true,
        // 리플레이에서 스냅샷이 없는 건 조회 실패다. 실호출에서 공사가 없다고 답하면
        // `CONTENT_NOT_FOUND` 가 온다 — 둘을 뭉뚱그리지 않는다
        ruleCode: 'R05', reasonCode: 'KTO_FETCH_FAILED',
      });
      // 실패한 곳을 결과에서 지우지 않는다 (EX-CM-003)
      expect(isolated?.message).toContain('없는 관광지');
      // 나머지는 그대로 판정된다
      expect(result.findings.some((f) => f.reasonCode === 'EVENT_ENDED')).toBe(true);
    });

    /*
     * 공사가 인증 오류 · 한도 초과를 답하면 멈춘다 (EX-EI-002 · 003 · EX-QT-003 · #793).
     * 첫째 곳은 정상(가람집옹심이 · 10/13 화요일 휴무 → 차단 · 대체 관광지를 찾으러 목록을 부른다),
     * 둘째 곳에서 공사가 거절하고, 셋째 곳은 부르지 않아야 한다. 동시 조회 1 로 순서를 고정한다.
     */
    describe('공사가 인증 오류 · 한도 초과를 답하면 멈춘다 (EX-EI-002 · 003 · #793)', () => {
      const ktoRefusing = (refusedId: string, error: Error, calls: string[]): ReturnType<typeof createKtoClient> => {
        const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
        return {
          ...real,
          detailCommon: async (contentId: string) => { calls.push(`common:${contentId}`); return real.detailCommon(contentId); },
          detailIntro: async (contentId: string, contentTypeId: number) => {
            calls.push(`intro:${contentId}`);
            if (contentId === refusedId) throw error;
            return real.detailIntro(contentId, contentTypeId as never);
          },
          locationBasedList: async (...args: Parameters<typeof real.locationBasedList>) => {
            calls.push('list');
            return real.locationBasedList(...args);
          },
        } as unknown as ReturnType<typeof createKtoClient>;
      };
      const items = [
        item({ id: 1, dayNo: 1, seq: 1, placeLabel: '가람집옹심이', ktoContentId: '2868839', contentTypeId: 39, itemType: 'MEAL',
               startTime: '12:00', endTime: '13:00', lclsSystm2: 'FD01', mapX: 128.8935, mapY: 37.7719 }),
        // 조회는 관광지 번호 순이다 — 2868839 → 3536916 → 695592
        item({ id: 2, dayNo: 1, seq: 2, placeLabel: '거절된 곳', ktoContentId: '3536916', contentTypeId: 12, startTime: '14:00', endTime: '15:00' }),
        item({ id: 3, dayNo: 1, seq: 3, placeLabel: '부르지 않은 곳', ktoContentId: '695592', contentTypeId: 12, startTime: '16:00', endTime: '17:00' }),
      ];

      it('🔴 한도 초과를 답하면 남은 곳을 부르지 않고 수정안용 조회도 하지 않는다 — 재개 시점을 적는다', async () => {
        const calls: string[] = [];
        const quota = new KtoQuotaExceededError('detailIntro2', '22', 'LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR');
        const r = new AuditRunner({ kto: ktoRefusing('3536916', quota, calls), clock, concurrency: 1 });
        const result = await r.run(product, items);

        expect(calls.filter((c) => c.startsWith('intro:'))).toEqual(['intro:2868839', 'intro:3536916']);
        expect(calls).not.toContain('list');
        expect(result.ktoHalt).toBe('KTO_QUOTA_EXCEEDED');

        // 조회 실패 격리는 R05 로 남는다. 같은 곳의 다른 규칙(이동시간 등)은 따로다
        const refused = result.findings.filter((f) => f.ruleCode === 'R05');
        expect(refused.map((f) => [f.targetItemId, f.severity, f.reasonCode])).toEqual([
          [2, 'UNVERIFIED', 'KTO_QUOTA_EXCEEDED'], [3, 'UNVERIFIED', 'KTO_QUOTA_EXCEEDED'],
        ]);
        expect(refused[0]?.message).toContain('내일 0시 이후 다시 검수해 주세요');
        // 멈추기 전에 받은 곳은 그대로 판정한다 — 가람집 휴무 차단은 남는다
        expect(result.findings.some((f) => f.targetItemId === 1 && f.severity === 'BLOCKER')).toBe(true);
      });

      it('🔴 인증 오류도 멈춘다 — 사용자에게는 기다려 달라고만 한다', async () => {
        const calls: string[] = [];
        const auth = new KtoAuthError('detailIntro2', '30', 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR');
        const r = new AuditRunner({ kto: ktoRefusing('3536916', auth, calls), clock, concurrency: 1 });
        const result = await r.run(product, items);

        expect(calls).not.toContain('intro:695592');
        expect(result.ktoHalt).toBe('KTO_AUTH_ERROR');
        const third = result.findings.find((f) => f.ruleCode === 'R05' && f.targetItemId === 3);
        expect(third).toMatchObject({ severity: 'UNVERIFIED', reasonCode: 'KTO_AUTH_ERROR' });
        expect(third?.message).toContain('잠시 뒤 다시 검수해 주세요');
      });

      it('다른 실패는 멈추지 않는다 — 한 곳이 없어도 나머지를 부른다', async () => {
        const calls: string[] = [];
        const r = new AuditRunner({ kto: ktoRefusing('3536916', new ContentNotFoundError('detailIntro2', '3536916'), calls), clock, concurrency: 1 });
        const result = await r.run(product, items);
        expect(calls).toContain('intro:695592');
        expect(result.ktoHalt).toBeNull();
      });
    });

    describe('표출이 중단된 곳 (FR-RU-065 · 068 · #745)', () => {
      /** 실호출처럼 숨은 곳을 「없는 곳」 으로 답하는 공사 클라이언트. 나머지는 픽스처다 */
      const ktoHiding = (hiddenId: string): ReturnType<typeof createKtoClient> => {
        const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
        return {
          ...real,
          detailCommon: real.detailCommon.bind(real),
          locationBasedList: real.locationBasedList.bind(real),
          // 러너는 공통정보 실패를 삼키고 소개정보 실패로 그 곳을 격리한다
          detailIntro: async (contentId: string, contentTypeId: number) => {
            if (contentId === hiddenId) throw new ContentNotFoundError('detailIntro2', contentId);
            return real.detailIntro(contentId, contentTypeId as never);
          },
        } as unknown as ReturnType<typeof createKtoClient>;
      };
      const items = [
        item({ id: 1, dayNo: 1, seq: 1, placeLabel: '가람집옹심이', ktoContentId: '2868839', contentTypeId: 39, itemType: 'MEAL',
               startTime: '12:00', endTime: '13:00' }),
        item({ id: 2, dayNo: 2, seq: 1, placeLabel: '숨은 곳', ktoContentId: '3536916', contentTypeId: 12 }),
      ];

      it('🔴 배치가 표출 중단으로 기록한 곳은 확인 불가가 아니라 차단이다 — 출시할 수 없다', async () => {
        const r = new AuditRunner({ kto: ktoHiding('3536916'), clock, hiddenContentIds: new Set(['3536916']) });
        const result = await r.run(product, items);

        const hidden = result.findings.filter((f) => f.targetItemId === 2);
        expect(hidden).toHaveLength(1);
        expect(hidden[0]).toMatchObject({
          ruleCode: 'R06', severity: 'BLOCKER', reasonCode: 'CONTENT_HIDDEN', needsConfirmation: false,
          evidence: { showFlagTurnedOff: true, ktoContentId: '3536916', detectedBy: 'BATCH' },
        });
        // 명칭을 다시 적지 않는다 (FR-AU-071)
        expect(hidden[0]?.message).not.toContain('숨은 곳');
        // 판정한 것이라 조회 실패로 세지 않는다 — 부분 검수로 빠지면 안 된다
        expect(result.failedCount).toBe(0);
        expect(result.score.isPartial).toBe(false);
      });

      it('🔴 배치 기록이 없는 「없는 곳」 은 그대로 확인 불가다 — 모르는 것을 차단으로 올리지 않는다', async () => {
        const r = new AuditRunner({ kto: ktoHiding('3536916'), clock });
        const result = await r.run(product, items);
        const finding = result.findings.find((f) => f.targetItemId === 2);
        expect(finding).toMatchObject({ severity: 'UNVERIFIED', reasonCode: 'CONTENT_NOT_FOUND', ruleCode: 'R05' });
        expect(result.failedCount).toBe(1);
      });

      it('기록이 있어도 조회에 성공하면(다시 표출) 평소대로 판정한다', async () => {
        const r = new AuditRunner({ kto: ktoHiding('0'), clock, hiddenContentIds: new Set(['2868839']) });
        const result = await r.run(product, [items[0] as ItineraryItemRow]);
        expect(result.findings.some((f) => f.reasonCode === 'CONTENT_HIDDEN')).toBe(false);
        expect(result.failedCount).toBe(0);
      });
    });

    it('실패가 50% 를 넘으면 점수를 내지 않는다 (FR-AU-029)', async () => {
      const items = [
        item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '2868839', contentTypeId: 39 }),
        item({ id: 2, dayNo: 1, seq: 2, ktoContentId: '90000001', contentTypeId: 12 }),
        item({ id: 3, dayNo: 1, seq: 3, ktoContentId: '90000002', contentTypeId: 12 }),
      ];
      const result = await runner().run(product, items);
      expect(result.failedCount).toBe(2);
      expect(result.score.isPartial).toBe(true);
      expect(result.score.score).toBeNull();
    });

    it('실패한 콘텐츠는 지문을 만들지 않는다', async () => {
      const result = await runner().run(product, [
        item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '90000001', contentTypeId: 12 }),
      ]);
      expect(result.fingerprints).toHaveLength(0);
      expect(result.runFingerprint).toBeNull();
    });
  });

  it('대상이 없으면 빈 결과를 낸다 — 던지지 않는다', async () => {
    const result = await runner().run(product, [
      item({ id: 1, dayNo: 1, seq: 1, matchStatus: 'EXCLUDED', ktoContentId: null }),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.score.score).toBe(100);
  });

  describe('R05 — 아무도 안 보던 항목 (FR-RU-050 ~ 052)', () => {
    it('매칭이 확정되지 않은 항목이 결과에 남는다', async () => {
      /*
       * 이 항목은 R01 · R02 · R06 이 모두 물러난다. R05 가 없으면 결과에 한 줄도 안 남고
       * 화면에서는 검수를 통과한 것처럼 보인다 — 픽스처에 PENDING 항목이 하나도 없어
       * 정답셋으로는 이 경로가 안 돈다. 여기서 돌린다
       */
      const result = await runner().run(product, [
        ...TP03_LIKE,
        item({ id: 9, dayNo: 1, seq: 9, placeLabel: '이름만 적힌 곳', matchStatus: 'PENDING', ktoContentId: null }),
      ]);

      const f = result.findings.find((x) => x.targetItemId === 9);
      expect(f).toMatchObject({
        ruleCode: 'R05', severity: 'UNVERIFIED', reasonCode: 'PLACE_UNRESOLVED', needsConfirmation: true,
      });
      expect(f?.message).toContain('이름만 적힌 곳');
    });

    it('수정안을 만들지 않는다 (FR-RU-052) — 무엇을 고칠지 우리가 모른다', async () => {
      const result = await runner().run(product, [
        item({ id: 9, dayNo: 1, seq: 9, matchStatus: 'PENDING', ktoContentId: null }),
      ]);
      const f = result.findings.find((x) => x.ruleCode === 'R05');
      expect(f).toBeDefined();
      expect(f?.patches ?? []).toHaveLength(0);
    });

    it('확인 불가도 감점이다 — 모른다고 만점을 주지 않는다 (FR-RU-051)', async () => {
      const result = await runner().run(product, [
        item({ id: 1, dayNo: 1, seq: 1, ktoContentId: '2868839', contentTypeId: 39 }),
        item({ id: 9, dayNo: 1, seq: 9, matchStatus: 'PENDING', ktoContentId: null }),
      ]);
      expect(result.score.counts.UNVERIFIED).toBeGreaterThan(0);
      expect(result.score.score).not.toBe(100);
    });
  });

  it('결정론성 — 같은 입력이면 같은 결과다 (NF-MT-001)', async () => {
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await runner().run(product, TP03_LIKE));
    for (const r of runs) {
      expect(r.findings).toEqual(runs[0]?.findings);
      expect(r.runFingerprint).toBe(runs[0]?.runFingerprint);
      expect(r.score).toEqual(runs[0]?.score);
    }
  });

  it('동시 실행 수를 바꿔도 결과가 같다', async () => {
    const one = await runner({ concurrency: 1 }).run(product, TP03_LIKE);
    const eight = await runner({ concurrency: 8 }).run(product, TP03_LIKE);
    expect(one.findings).toEqual(eight.findings);
    expect(one.runFingerprint).toBe(eight.runFingerprint);
  });
});

describe('출발시각 조립 (EI-KM-003)', () => {
  it('YYYYMMDDHHMM 12자리를 만든다', () => {
    expect(departureStamp('2026-10-22', '13:00')).toBe('202610221300');
  });

  it('초가 붙어 와도 12자리다 — 여기서 틀리면 다른 시간대 소요시간이 온다', () => {
    // DB 의 time 타입은 HH:MM:SS 로 온다. 위층이 자르는 데 기대면 안 된다
    expect(departureStamp('2026-10-22', '13:00:00')).toBe('202610221300');
  });

  it('자정 넘김도 자리수를 지킨다', () => {
    expect(departureStamp('2026-01-05', '09:05')).toBe('202601050905');
  });

  it('시각이 깨져 있으면 붙이지 않는다 — 지어낸 시각으로 부르지 않는다', () => {
    expect(departureStamp('2026-10-22', '13')).toBeNull();
  });
});

describe('R09 — 강수 근거 수집 (FR-RU-091 · EI-WX-006)', () => {
  /** 강릉 좌표를 붙인 야외 항목. 격자 변환이 되어야 예보를 조회한다 */
  const outdoor = (id: number, dayNo: number): ItineraryItemRow =>
    item({ id, dayNo, seq: 1, placeLabel: '경포대', lclsSystm2: 'HS01', mapX: 128.8961, mapY: 37.7952 });

  /** 검수 시각(10-01) 기준 D+2. 단기예보 구간이라 기상청과 격자가 실제로 필요하다 */
  const soon: ProductRow = { ...product, startDate: '2026-10-03' };

  it('기상청 클라이언트가 없으면 확인 불가로 남는다 — 정상이 아니다', async () => {
    // 조용히 넘기면 「우천 위험 없음」 으로 읽힌다
    const result = await runner().run(soon, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('UNVERIFIED');
    expect(f?.reasonCode).toBe('FORECAST_UNAVAILABLE');
  });

  it('🔴 좌표가 하나도 없으면 좌표 없음으로 남는다', async () => {
    // 단기예보는 격자가 있어야 부른다. 평년 경로는 격자를 안 쓰므로 근거리로 본다
    const result = await runner({ kma: kmaClient() }).run(soon, [
      item({ id: 1, dayNo: 1, seq: 1, lclsSystm2: 'HS01' }),
    ]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.reasonCode).toBe('COORD_MISSING');
  });

  it('평년 테이블이 없으면 D+11 이상은 확인 불가다 (이슈 #7)', async () => {
    // 검수 시각 2026-10-01, 출발 2026-10-13 → 전 일자가 D+11 이상이라 평년 경로다
    const result = await runner({ kma: kmaClient() }).run(product, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('UNVERIFIED');
    expect(f?.reasonCode).toBe('CLIMATE_DATA_MISSING');
  });

  it('🔴 기상청이 없어도 평년값으로는 판정한다', async () => {
    /*
     * 필요한 것이 날짜마다 다르다 — 평년 경로(D+11 이상)는 기상청도 격자도 안 쓰고 표만 본다.
     * 그런데 기상청 클라이언트가 없으면 **여행일 전부**를 확인 불가로 돌리고 있었다.
     * 필요 없는 것이 없다는 이유로 판정을 포기하면 안 된다.
     */
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };
    // kma 를 안 넘긴다
    const result = await runner({ climate }).run(withRegion, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.reasonCode).not.toBe('FORECAST_UNAVAILABLE');
  });

  it('🔴 좌표가 없어도 평년값으로는 판정한다', async () => {
    // 격자는 단기예보만 쓴다. 좌표가 없다고 두 달 뒤 일정까지 못 볼 이유가 없다
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };
    const noCoords = { ...outdoor(1, 1), mapX: null, mapY: null };
    const result = await runner({ kma: kmaClient(), climate }).run(withRegion, [noCoords]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.reasonCode).not.toBe('COORD_MISSING');
  });

  /*
   * 예보를 못 받은 날은 평년표로 내려 판정한다 (EI-WX-006 · EX-EI-024 · #797). 전에는 가까운 날
   * (단기 · 중기)이 기상청 없음 · 장애 · 격자 없음이면 확인 불가(−3)로 끝났다.
   */
  it('🔴 기상청이 없으면 가까운 날도 평년으로 판정하고, 예보를 받지 못했다고 적는다 (#797)', async () => {
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const nearWithRegion: ProductRow = { ...soon, ldongRegnCd: '51', ldongSignguCd: '150' };
    const result = await runner({ climate }).run(nearWithRegion, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.message).toContain('예보를 받지 못해 평년(1991~2020) 기준 — 10월 강릉 강수일수 9.2일 (31%)');
    expect(f?.evidence).toMatchObject({ rainSource: 'CLIMATE', forecastDowngradedFrom: 'SHORT' });
  });

  it('🔴 기상청이 재시도까지 실패한 중기 날짜도 평년으로 판정한다 (#797)', async () => {
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    let calls = 0;
    const down = new KmaClient({
      transport: { kind: 'http', request: async () => { calls++; throw new ForecastProviderError('HTTP 503', 503); } },
      logger: new InMemoryApiCallLogger(), sleep: async () => undefined,
    });
    // 검수 시각 2026-10-01 · 출발 10-06 → D+5 · 6 이 중기 경로다
    const midWithRegion: ProductRow = { ...product, startDate: '2026-10-06', ldongRegnCd: '51', ldongSignguCd: '150' };
    const result = await runner({ kma: down, climate }).run(midWithRegion, [outdoor(1, 1)]);

    expect(calls).toBe(3);
    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.evidence).toMatchObject({ forecastDowngradedFrom: 'MID' });
  });

  it('🔴 ① 실내 관광지 추가는 관광 유형만 넣는다 — 실내로 분류된 식당 · 숙소가 가까워도 (FR-RU-094 · #961)', async () => {
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
    const near = (id: string, type: string, lcls2: string, dist: string): Record<string, string> =>
      ({ contentid: id, contenttypeid: type, lclsSystm2: lcls2, mapx: '128.9', mapy: '37.79', dist });
    const kto = {
      ...real,
      detailCommon: real.detailCommon.bind(real),
      // 넣는 곳은 그 시각에 여는 것이 확인돼야 한다 (#988). 녹화가 없는 가짜 후보라 소개정보를 준다
      detailIntro: async (contentId: string, contentTypeId: number) => (contentId === 'museum'
        ? { usetimeculture: '09:00~21:00', restdateculture: '연중무휴' }
        : real.detailIntro(contentId, contentTypeId as never)),
      locationBasedList: async () => ({ items: [
        near('restaurant', '39', 'FD01', '50'), near('hostel', '32', 'AC06', '80'), near('museum', '14', 'VE07', '300'),
      ], totalCount: 3 }),
    } as unknown as ReturnType<typeof createKtoClient>;
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };

    const result = await new AuditRunner({ kto, clock, kma: kmaClient(), climate }).run(withRegion, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    const inserted = (f?.patches ?? []).filter((p) => p.type === 'INSERT_ITEM')
      .map((p) => (p.payload as { content: { ktoContentId: string } }).content.ktoContentId);
    expect(inserted).toEqual(['museum']);
  });

  it('평년 테이블이 있으면 그것으로 판정한다', async () => {
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };
    const result = await runner({ kma: kmaClient(), climate }).run(withRegion, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.message).toContain('예보가 아직 없는 날이라 평년(1991~2020) 기준 — 10월 강릉 강수일수 9.2일 (31%)');
    // 표에 저장된 기준 평년 · 출처가 근거까지 온다 — 기능설명서 「기준 평년과 출처를 화면에 함께 표기」 (#849)
    expect(f?.evidence).toMatchObject({ normalPeriod: '1991~2020', normalSource: '기상청 기상자료개방포털 · 대표지점 강릉' });
  });

  /**
   * 픽스처 스냅샷을 뜬 날. 예보 날짜가 2026-08-26 ~ 08-30 이라 검수 시각을 그 근처로
   * 옮겨야 단기 · 중기 경로가 실제로 돈다. 기본 시계(2026-10-01)로는 전부 평년으로 빠진다.
   */
  const atSnapshot = (kstDate: string) => (): Date => new Date(`${kstDate}T09:00:00+09:00`);

  it('🔴 D+3 은 단기예보로 판정한다 — 중기에는 그 날 필드가 없다 (FR-RU-091)', async () => {
    // 2026-08-26 기준 D+3 = 08-29. 픽스처 단기예보의 그 날 15시 이후 강수확률이 60% 다
    const d3: ProductRow = { ...product, startDate: '2026-08-29', nights: 0 };
    const result = await runner({ kma: kmaClient(), clock: atSnapshot('2026-08-26') })
      .run(d3, [item({ id: 1, dayNo: 1, seq: 1, startTime: '15:00', endTime: '17:00',
                       placeLabel: '경포대', lclsSystm2: 'HS01', mapX: 128.8961, mapY: 37.7952 })]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('WARNING');
    expect(f?.evidence).toMatchObject({ rainSource: 'SHORT', rainProbability: 0.6 });
  });

  it('🔴 발표분이 담지 않은 날짜를 0% 로 읽지 않는다', async () => {
    /*
     * 픽스처는 08-26 발표분 고정이라 08-25 를 담고 있지 않다. 실호출이라면 어댑터의
     * 발표분 확인이 먼저 걸리지만, 발표분이 하루의 일부만 담는 경우는 실제로 있다 —
     * 그때 없는 날짜를 0% 로 읽으면 비 오는 날이 정상 판정된다.
     */
    const past: ProductRow = { ...product, startDate: '2026-08-25', nights: 0 };
    const result = await runner({ kma: kmaClient(), clock: atSnapshot('2026-08-25') })
      .run(past, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('UNVERIFIED');
    expect(f?.reasonCode).toBe('FORECAST_UNAVAILABLE');
    /*
     * 문장까지 본다. 빈 예보를 넘겨도 규칙이 "덮는 칸이 없다" 로 걸러 주기 때문에
     * 등급과 사유코드만 보면 러너가 손을 놔도 초록이 나온다. 사용자에게 할 말은 다르다 —
     * 조회 실패는 다시 시도할 일이고, 시간대 미커버는 일정을 옮길 일이다
     */
    expect(f?.message).toContain('강수 정보를 조회하지 못했습니다');
  });

  it('🔴 평년 테이블에 그 지역 · 월이 없으면 확인 불가다', async () => {
    // 조회기를 붙였는데 값이 없는 경우다. 조회기 자체가 없는 경우와 다른 갈래를 탄다
    const empty: ClimateNormalLookup = { find: async () => null };
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };
    const result = await runner({ kma: kmaClient(), climate: empty }).run(withRegion, [outdoor(1, 1)]);

    const f = result.findings.find((x) => x.ruleCode === 'R09');
    expect(f?.severity).toBe('UNVERIFIED');
    expect(f?.reasonCode).toBe('CLIMATE_DATA_MISSING');
  });

  it('일차마다 날짜가 다르므로 근거도 따로 잡힌다', async () => {
    const climate: ClimateNormalLookup = {
      find: async () => ({ rainDays: 9.2, rainRatio: 0.31, regionName: '강릉', normalPeriod: '1991-2020', sourceNote: '출처: 기상청 기상자료개방포털 · 대표지점 강릉' }),
    };
    const withRegion: ProductRow = { ...product, ldongRegnCd: '51', ldongSignguCd: '150' };
    const result = await runner({ kma: kmaClient(), climate }).run(withRegion, [outdoor(1, 1), outdoor(2, 2)]);

    const dates = result.findings.filter((x) => x.ruleCode === 'R09').map((x) => x.evidence.date);
    expect(dates).toEqual(['2026-10-13', '2026-10-14']);
  });
});

describe('R10 — 기대 프로파일 조회 (FR-RU-100)', () => {
  const sight = (id: number, lcls2: string): ItineraryItemRow =>
    item({ id, dayNo: 1, seq: id, placeLabel: '오죽헌·시립박물관', ktoContentId: '129784',
           contentTypeId: 14, lclsSystm2: lcls2 });

  const found = (expectedLcls2: string[], expectsNight = false): TargetProfileLookup =>
    (targetKey, conceptKey): TargetProfileSeed =>
      ({ targetKey, conceptKey, expectedLcls2, expectsNight } as TargetProfileSeed);

  it('🔴 타깃 · 콘셉트를 안 적은 상품은 R10 이 확인 불가를 낸다 — 조용히 물러나지 않는다 (#776)', async () => {
    // 조회할 키가 없으니 조회는 하지 않는다. 그래도 「구성이 맞다」가 아니라 「모른다」다
    let called = 0;
    const spy: TargetProfileLookup = () => { called++; return null; };
    const result = await runner({ profileOf: spy }).run(product, [sight(1, 'VE07')]);

    expect(called).toBe(0);
    const r10 = result.findings.filter((f) => f.ruleCode === 'R10');
    expect(r10).toHaveLength(1);
    expect(r10[0]).toMatchObject({ severity: 'UNVERIFIED', reasonCode: 'NOT_FOUND', targetItemId: null });
    expect(r10[0]!.message).toContain('타깃 · 콘셉트가 정해지지 않아');
  });

  it('🔴 조회기를 주지 않으면 표준 63행으로 판정한다 — 계정 표를 읽지 않는다', async () => {
    // 커플 · 감성 표준 = 카페/ 찻집(FD05) · 랜드마크(VE01) · 바다 · 강 풍경(NA02) · 저녁 일정
    const withTarget: ProductRow = { ...product, targetKey: 'COUPLE', conceptKey: 'EMOTIONAL', accountId: 7 };
    const result = await runner().run(withTarget, [sight(1, 'VE07')]);

    const f = result.findings.find((x) => x.ruleCode === 'R10');
    expect(f?.severity).toBe('WARNING');
    expect(f?.evidence).toMatchObject({
      expectedLcls2: ['FD05', 'VE01', 'NA02'], missingLcls2: ['FD05', 'VE01', 'NA02'], expectsNight: true,
    });
  });

  it('🔴 결손 유형을 빈 시간대에 넣는 수정안이 붙는다 (FR-RU-103)', async () => {
    /*
     * 「무엇을」 넣을지가 제안의 전부다. 자리만 비워 주면 사용자가 할 일이 안 준다.
     * 자리 계산은 0콜이고 콘텐츠만 위치기반 조회로 찾는다.
     */
    const withTarget: ProductRow = { ...product, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7 };
    // 오전 · 오후 사이를 넉넉히 비워 둔다
    const morning = item({ id: 1, dayNo: 1, seq: 1, startTime: '09:00', endTime: '10:00',
                           placeLabel: '오죽헌', ktoContentId: '129784', contentTypeId: 14,
                           lclsSystm2: 'VE07', mapX: 128.898632, mapY: 37.753996 });
    const evening = item({ id: 2, dayNo: 1, seq: 2, startTime: '17:00', endTime: '18:00',
                           placeLabel: '경포대', ktoContentId: '125790', contentTypeId: 12,
                           lclsSystm2: 'VE07', mapX: 128.8961, mapY: 37.7955 });

    // 분류로 좁힌 위치기반 스냅샷이 있는 중분류를 결손으로 둔다 (`29_locationBasedList2_FD_FD05`)
    const lcls2 = 'FD05';
    const result = await runner({ profileOf: found(['VE07', lcls2]) })
      .run(withTarget, [morning, evening]);

    const r10 = result.findings.find((f) => f.ruleCode === 'R10');
    expect(r10?.evidence).toMatchObject({ missingLcls2: [lcls2] });
    const inserts = (r10?.patches ?? []).filter((p) => p.type === 'INSERT_ITEM');
    expect(inserts.length, '넣기 수정안이 안 붙었다').toBeGreaterThan(0);

    const payload = inserts[0]?.payload as { content?: { lclsSystm2: string | null }; startTime: string };
    // 결손 중분류로 채운다. 아무거나 넣는 제안이 아니다
    expect(payload.content?.lclsSystm2).toBe(lcls2);
    expect(payload.startTime).toBe('10:30');
  });

  it('🔴 직접 정한 곳이 차지한 시간에는 넣지 않는다 — 러너가 그 줄을 수정안에 넘긴다 (#941)', async () => {
    // 바로 위와 같은 상품에 10:00 ~ 16:00 걷기 길(직접 정한 곳)을 둔다. 규칙은 이 줄을 안 보지만 시간은 차 있다
    const withTarget: ProductRow = { ...product, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7 };
    const morning = item({ id: 1, dayNo: 1, seq: 1, startTime: '09:00', endTime: '10:00',
                           placeLabel: '오죽헌', ktoContentId: '129784', contentTypeId: 14,
                           lclsSystm2: 'VE07', mapX: 128.898632, mapY: 37.753996 });
    const walk = item({ id: 3, dayNo: 1, seq: 2, startTime: '10:00', endTime: '16:00',
                        placeLabel: '해파랑길', matchStatus: 'EXCLUDED' });
    const evening = item({ id: 2, dayNo: 1, seq: 3, startTime: '17:00', endTime: '18:00',
                           placeLabel: '경포대', ktoContentId: '125790', contentTypeId: 12,
                           lclsSystm2: 'VE07', mapX: 128.8961, mapY: 37.7955 });

    const result = await runner({ profileOf: found(['VE07', 'FD05']) }).run(withTarget, [morning, walk, evening]);
    const r10 = result.findings.find((f) => f.ruleCode === 'R10');
    const inserts = (r10?.patches ?? []).filter((p) => p.type === 'INSERT_ITEM');
    expect(inserts.length, '넣기 수정안이 안 붙었다').toBeGreaterThan(0);
    // 걷기 길 뒤 16:00 ~ 17:00 은 좁다. 경포대 뒤 18:30 이다 — 10:30 이면 걷기 길 한가운데다
    for (const p of inserts) expect((p.payload as { startTime: string }).startTime).toBe('18:30');
  });

  it('🔴 제보된 일정 — 사이 공백이 좁고 야간이 빈 2박 3일에도 수정안이 붙는다 (#579)', async () => {
    /*
     * 「강릉 바다 2박 3일」 검수 #96 의 모양 그대로다. 항목 사이 공백이 30 ~ 60분뿐이고
     * 19:00 이후가 비어 있다. 「공예체험, 19:00 이후 일정이 없습니다」 에 수정안이 하나도 안 붙었다.
     *
     *   낮 자리  3일차 마지막 일정 뒤 — 결손 중분류(EX02)로 좁혀 찾는다
     *   야간 자리 1일차 19:00 — 숙소 근처에서 찾고, **그 시각에 여는 것이 확인된 곳만** 넣는다
     */
    const withTarget: ProductRow = {
      ...product, startDate: '2026-11-06', nights: 2, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7,
    };
    const at = { mapX: 128.898632, mapY: 37.753996 };
    const place = (id: number, dayNo: number, seq: number, startTime: string, endTime: string | null,
                   over: Partial<ItineraryItemRow> = {}): ItineraryItemRow =>
      item({ id, dayNo, seq, startTime, endTime, placeLabel: `장소${String(id)}`, ktoContentId: '125790',
             contentTypeId: 12, lclsSystm2: 'NA02', ...at, ...over });
    const meal = { itemType: 'MEAL' as const, ktoContentId: '2868869', contentTypeId: 39 as const, lclsSystm2: 'FD01' };
    const hotel = { itemType: 'LODGING' as const, ktoContentId: '4074363', contentTypeId: 32 as const, lclsSystm2: 'AC01' };

    const itinerary = [
      place(1, 1, 1, '10:00', '11:30'), place(2, 1, 2, '12:30', '13:30', meal),
      place(3, 1, 3, '14:00', '16:00', { ktoContentId: '129784', contentTypeId: 14, lclsSystm2: 'VE07' }),
      place(4, 1, 4, '17:00', null, hotel),
      place(5, 2, 1, '10:00', '11:30'), place(6, 2, 2, '12:00', '13:00', meal),
      // 랜드마크는 있고 카페가 없다 — 공예체험 · 카페가 같이 결손이다 (#584 의 모양)
      place(7, 2, 3, '13:30', '14:30', { ktoContentId: '3022373', lclsSystm2: 'VE01' }),
      place(8, 2, 4, '15:00', '17:00'), place(9, 2, 5, '18:00', null, hotel),
      place(10, 3, 1, '10:00', '11:30'), place(11, 3, 2, '12:00', '13:30', meal),
      place(12, 3, 3, '14:00', '15:30', { ktoContentId: '3022373' }),
    ];
    const result = await runner().run(withTarget, itinerary);

    const r10 = result.findings.find((f) => f.ruleCode === 'R10');
    expect(r10?.evidence).toMatchObject({ missingLcls2: ['EX02', 'FD05'], expectsNight: true, hasNight: false });

    const inserts = (r10?.patches ?? []).map((p) => p.payload as {
      dayNo: number; startTime: string; endTime: string; content?: { ktoContentId: string; lclsSystm2: string | null };
    });
    /*
     * 야간이 먼저다 (#589) — 1일차 19:00. 결손인 공예체험부터 찾지만 그곳(2925502)은 이용시간이
     * 「체험에 따라 상이함」 이라 밤에 여는지 알 수 없어 떨어진다. 다음 결손인 카페로 넘어가
     * 가장 가까운 3532680 은 18:00 에 닫아 떨어지고 11:00~20:00 인 2891773 이 들어간다.
     * 카페 체류는 60분이라 20:00 에 끝난다. 이 하나로 「카페 없음」 과 「19:00 이후 없음」 이 풀린다.
     */
    expect(inserts[0]).toMatchObject({
      dayNo: 1, startTime: '19:00', endTime: '20:00', content: { ktoContentId: '2891773', lclsSystm2: 'FD05' },
    });
    /*
     * 낮 — 야간이 못 채운 공예체험을 3일차 16:00 에 넣으려 하지만, 반경 안 공예체험은 2925502
     * 하나이고 그곳은 낮에도 여는지 알 수 없다. 넣지 않는다 (#988). 예전에는 낮 자리를 재검수의
     * R01 에 맡겨 그대로 냈고, 확정하면 확인 불가가 하나 늘었다.
     */
    expect(inserts).toHaveLength(1);

    /*
     * 위치기반 조회가 2콜만 남은 검수 (#592). 운영에서 다른 finding 이 1콜을 먼저 썼다. 낮 자리
     * 몫 1콜을 빼면 야간은 1콜이다 — 그 한 콜을 공예체험에 쓰면 야간 수정안이 안 나온다.
     */
    const tight = await runner({ maxReplacementCalls: 2 }).run(withTarget, itinerary);
    const tightInserts = (tight.findings.find((f) => f.ruleCode === 'R10')?.patches ?? [])
      .map((p) => (p.payload as { startTime: string; content?: { lclsSystm2: string | null } }));
    expect(tightInserts.map((p) => [p.startTime, p.content?.lclsSystm2])).toEqual([['19:00', 'FD05']]);
  });

  it('🔴 낮 자리에도 그 시각에 여는 곳만 넣는다 — 17:00 에 닫는 공예체험을 16:00 – 17:30 에 넣지 않는다 (#988)', async () => {
    /*
     * 운영 12-04 의 모양이다. 마지막 일정 뒤 16:00 – 17:30 에 공예체험을 넣자고 했는데 그곳이
     * 10:00 ~ 17:00 이라, 확정하자 R01 차단이 나 85점이 60점이 됐다. 낮 자리를 재검수에 맡긴 탓이다.
     */
    const withTarget: ProductRow = { ...product, nights: 0, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7 };
    const visit = item({ id: 1, dayNo: 1, seq: 1, startTime: '10:00', endTime: '15:30', placeLabel: '오죽헌',
                         ktoContentId: '129784', contentTypeId: 14, lclsSystm2: 'VE07',
                         mapX: 128.898632, mapY: 37.753996 });
    const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
    const withHours = (usetime: string) => ({
      ...real,
      detailCommon: real.detailCommon.bind(real),
      detailIntro: async (contentId: string, contentTypeId: number) => (contentId === 'craft'
        ? { usetime, restdate: '연중무휴' }
        : real.detailIntro(contentId, contentTypeId as never)),
      locationBasedList: async () => ({ items: [
        { contentid: 'craft', contenttypeid: '12', lclsSystm2: 'EX02', mapx: '128.9', mapy: '37.76', dist: '900' },
      ], totalCount: 1 }),
    }) as unknown as ReturnType<typeof createKtoClient>;
    const insertsWith = async (usetime: string) => {
      const result = await new AuditRunner({ kto: withHours(usetime), clock, profileOf: found(['VE07', 'EX02']) })
        .run(withTarget, [visit]);
      return (result.findings.find((f) => f.ruleCode === 'R10')?.patches ?? [])
        .filter((p) => p.type === 'INSERT_ITEM')
        .map((p) => p.payload as { startTime: string; endTime: string; content: { ktoContentId: string } });
    };

    expect(await insertsWith('10:00~17:00')).toEqual([]);
    expect(await insertsWith('10:00~18:00')).toMatchObject([
      { startTime: '16:00', endTime: '17:30', content: { ktoContentId: 'craft' } },
    ]);
  });

  it('🔴 표준 목록에 없는 타깃 · 콘셉트(옛 자유 입력)면 확인 불가다', async () => {
    const withTarget: ProductRow = { ...product, targetKey: '20대 커플', conceptKey: '감성', accountId: 7 };
    const result = await runner().run(withTarget, [sight(1, 'VE07')]);

    const f = result.findings.find((x) => x.ruleCode === 'R10');
    expect(f?.severity).toBe('UNVERIFIED');
    expect(f?.evidence).toMatchObject({ targetKey: '20대 커플', conceptKey: '감성' });
  });

  it('🔴 조회가 깨져도 검수를 세우지 않는다 — 그 규칙만 확인 불가다', async () => {
    const withTarget: ProductRow = { ...product, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7 };
    const broken: TargetProfileLookup = () => { throw new Error('표를 못 읽음'); };
    const result = await runner({ profileOf: broken }).run(withTarget, [sight(1, 'VE07')]);

    expect(result.findings.find((x) => x.ruleCode === 'R10')?.severity).toBe('UNVERIFIED');
    // 나머지 규칙은 그대로 돈다
    expect(result.score.score).toBeGreaterThan(0);
  });
});

describe('동시 실행 제한 (NF-PF-010)', () => {
  it('AUDIT_CONCURRENCY 로 조정된다 — 명세가 환경변수 조정을 요구한다', () => {
    expect(concurrencyFromEnv({ AUDIT_CONCURRENCY: '4' })).toBe(4);
    expect(concurrencyFromEnv({})).toBe(DEFAULT_AUDIT_CONCURRENCY);
  });

  it('🔴 러너가 실제로 환경변수를 읽는다', () => {
    // 함수만 맞고 배선이 안 돼 있으면, 값을 넣어도 조용히 기본값으로 돈다
    const saved = process.env.AUDIT_CONCURRENCY;
    process.env.AUDIT_CONCURRENCY = '3';
    try {
      expect(makeRunner({}).concurrency).toBe(3);
      // 넘겨준 값이 있으면 그게 이긴다
      expect(makeRunner({ concurrency: 5 }).concurrency).toBe(5);
    } finally {
      if (saved === undefined) delete process.env.AUDIT_CONCURRENCY;
      else process.env.AUDIT_CONCURRENCY = saved;
    }
  });

  it('🔴 0 이나 말이 안 되는 값은 기본값으로 간다', () => {
    // 0 을 그대로 받으면 조회가 한 건도 안 나가고 검수가 멈춘 것처럼 보인다
    for (const bad of ['0', '-2', '', 'eight', '3.5']) {
      expect(concurrencyFromEnv({ AUDIT_CONCURRENCY: bad }), bad).toBe(DEFAULT_AUDIT_CONCURRENCY);
    }
  });

  it('🔴 느린 하나가 나머지를 붙잡지 않는다 — 묶음이 아니라 미끄러지는 창이다', async () => {
    /*
     * `size` 개씩 잘라 `Promise.all` 로 기다리면 묶음의 가장 느린 호출이 끝날 때까지
     * 나머지 일꾼이 논다. 여기서는 느린 것 하나가 도는 동안 뒤의 것들이 먼저 끝나야 한다.
     */
    const started: number[] = [];
    const finished: number[] = [];
    let release = (): void => {};
    const blocked = new Promise<void>((r) => { release = r; });

    const work = withConcurrency([0, 1, 2, 3, 4], 2, async (i) => {
      started.push(i);
      if (i === 0) await blocked;
      finished.push(i);
    });

    // 0 이 막혀 있는 동안 1 이 끝나고 2 · 3 · 4 까지 들어간다
    await new Promise((r) => setImmediate(r));
    expect(finished).toContain(4);
    expect(finished).not.toContain(0);

    release();
    await work;
    expect(finished.sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('동시 실행 수를 넘겨 돌리지 않는다', async () => {
    let running = 0;
    let peak = 0;
    await withConcurrency(Array.from({ length: 20 }, (_, i) => i), 3, async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setImmediate(r));
      running--;
    });
    expect(peak).toBe(3);
  });
});

describe('구간 캐시 (NF-PF-012 · EI-KM-006)', () => {
  /** 같은 좌표 · 같은 출발 시각으로 두 구간이 동시에 들어오는 상황 */
  const twoSamePlaces: readonly ItineraryItemRow[] = [
    item({ id: 1, dayNo: 1, seq: 1, startTime: '10:00', endTime: '11:00',
           placeLabel: 'A', mapX: 128.8, mapY: 37.7 }),
    item({ id: 2, dayNo: 1, seq: 2, startTime: '11:00', endTime: '12:00',
           placeLabel: 'B', mapX: 128.9, mapY: 37.8 }),
    // 같은 좌표 쌍이 같은 출발 시각으로 한 번 더 — 구간 2개가 같은 캐시 키를 문다
    item({ id: 3, dayNo: 1, seq: 3, startTime: '12:00', endTime: '11:00',
           placeLabel: 'A2', mapX: 128.8, mapY: 37.7 }),
    item({ id: 4, dayNo: 1, seq: 4, startTime: '13:00', endTime: '14:00',
           placeLabel: 'B2', mapX: 128.9, mapY: 37.8 }),
  ];

  /** 응답을 붙잡아 두는 카카오 스텁. 병렬로 들어온 것을 셀 수 있게 한다 */
  function slowKakao() {
    const calls: string[] = [];
    let release = (): void => {};
    const held = new Promise<void>((r) => { release = r; });
    const client = {
      route: async (o: { x: number; y: number }, d: { x: number; y: number }, at: string | null) => {
        calls.push(`${o.x},${o.y}>${d.x},${d.y}@${at ?? ''}`);
        await held;
        return { durationSeconds: 600, distanceMeters: 12000, futureBased: true };
      },
    };
    return { client, calls, release };
  }

  it('🔴 같은 구간이 동시에 들어와도 한 번만 부른다', async () => {
    /*
     * 결과만 캐시하면 둘 다 캐시를 못 보고 각자 호출한다 — 결과가 들어오기 전에 둘 다
     * 출발하기 때문이다. 병렬로 도는 이상 그게 정상 경로다 (NF-PF-010 과 함께 본다).
     */
    const { client, calls, release } = slowKakao();
    const runner = new AuditRunner({
      kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV),
      clock,
      kakao: client as never,
    });

    const running = runner.run(product, twoSamePlaces);
    await new Promise((r) => setImmediate(r));
    release();
    await running;

    const same = calls.filter((c) => c === calls[0]);
    expect(same).toHaveLength(1);
  });
});

describe('R08 구간의 출발 시각 (FR-RU-085 · #956)', () => {
  it('🔴 끝을 비운 줄은 기본 체류시간으로 채운 끝에, 숙소는 입실 시각에 떠나는 길로 잰다 — 지금 교통이 아니다', async () => {
    /*
     * 판정은 채운 끝(숙소는 입실 시각)부터 간격을 잰다. 길찾기를 저장된 끝으로만 부르면 끝이 빈
     * 줄은 출발 시각이 없어 검수하는 시각의 교통으로 재고, 모자라면 「현재 시각 기준」 이 붙었다.
     */
    const legs: string[] = [];
    const kakao = {
      route: async (o: { x: number }, d: { x: number }, at: string | null) => {
        legs.push(`${String(o.x)}>${String(d.x)}@${at ?? '지금'}`);
        return { durationSeconds: 300, distanceMeters: 2000, futureBased: at !== null };
      },
    };
    const runner = new AuditRunner({
      kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV),
      clock,
      kakao: kakao as never,
    });

    await runner.run(product, [
      // 1일차(10-13) 18:00 입실 숙소 → 19:00 카페
      item({ id: 1, dayNo: 1, seq: 1, startTime: '18:00', endTime: null, endTimeSource: 'INPUT', itemType: 'LODGING',
             placeLabel: '숙소', mapX: 128.1, mapY: 37.1 }),
      item({ id: 2, dayNo: 1, seq: 2, startTime: '19:00', endTime: '20:00', itemType: 'REST',
             placeLabel: '카페', mapX: 128.2, mapY: 37.2 }),
      // 2일차(10-14) 14:30 에 시작해 끝을 비운 역사관광지(HS01 · 60분) → 16:00 공방
      item({ id: 3, dayNo: 2, seq: 1, startTime: '14:30', endTime: null, endTimeSource: 'DWELL_DEFAULT', lclsSystm2: 'HS01',
             placeLabel: '등대', mapX: 128.3, mapY: 37.3 }),
      item({ id: 4, dayNo: 2, seq: 2, startTime: '16:00', endTime: '17:30',
             placeLabel: '공방', mapX: 128.4, mapY: 37.4 }),
    ]);

    const itinerary = legs.filter((l) => l.startsWith('128.1>128.2@') || l.startsWith('128.3>128.4@'));
    expect(itinerary.sort()).toEqual(['128.1>128.2@202610131800', '128.3>128.4@202610141530']);
  });
});

describe('R08 대체 후보는 앞 항목 주변에서 찾는다 (FR-RU-083 ③)', () => {
  const GYEONGPO = { x: 128.898632, y: 37.753996 };
  const FAR = { x: 129.2, y: 37.2 };

  it('🔴 위치기반 조회 중심이 뒤 항목이 아니라 앞 항목이다', async () => {
    /*
     * 너무 먼 것이 문제인데 그 자리에서 찾으면 여전히 먼 것들만 나온다. 러너가 중심을
     * 안 넘기면 `proposeReplacements` 가 대체 대상 자리에서 찾는다 — 함수만 맞고 배선이
     * 빠지면 화면은 그대로다.
     */
    const centers: { x: number; y: number }[] = [];
    const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
    const kto = {
      ...real,
      detailCommon: real.detailCommon.bind(real),
      detailIntro: real.detailIntro.bind(real),
      locationBasedList: async (p: { mapX: number; mapY: number; radius: number }) => {
        centers.push({ x: p.mapX, y: p.mapY });
        return real.locationBasedList(p as never);
      },
    } as unknown as ReturnType<typeof createKtoClient>;

    // 이동에 아주 오래 걸린다고 답하는 지도 스텁 — R08 오류를 만든다
    const kakao = {
      route: async () => ({ durationSeconds: 7200, distanceMeters: 90_000, futureBased: true }),
    };

    const from = item({ id: 1, dayNo: 1, seq: 1, startTime: '10:00', endTime: '11:00',
                        placeLabel: '경포대', ktoContentId: '125790', contentTypeId: 12,
                        mapX: GYEONGPO.x, mapY: GYEONGPO.y });
    const to = item({ id: 2, dayNo: 1, seq: 2, startTime: '11:00', endTime: '12:00',
                      placeLabel: '먼 곳', ktoContentId: '129784', contentTypeId: 14,
                      mapX: FAR.x, mapY: FAR.y });

    const runner = new AuditRunner({ kto, clock, kakao: kakao as never });
    const result = await runner.run(product, [from, to]);

    const r08 = result.findings.filter((f) => f.ruleCode === 'R08' && f.reasonCode === 'TRAVEL_TIME_SHORT');
    const first = r08[0];
    expect(first, 'R08 이 안 났다').toBeDefined();
    expect((first?.patches ?? []).map((p) => p.type)).toContain('TIME_SHIFT');

    expect(centers.length, '위치기반 조회를 안 했다').toBeGreaterThan(0);
    expect(centers[0]?.x).toBeCloseTo(GYEONGPO.x, 4);
    expect(centers[0]?.y).toBeCloseTo(GYEONGPO.y, 4);

    // 거리를 앞 일정에서 쟀다고 payload 가 말한다 — 화면이 「앞 일정 ○○에서」 로 적는다 (#728)
    const replaces = (first?.patches ?? []).filter((p) => p.type === 'REPLACE_CONTENT');
    expect(replaces.length, '대체 후보가 안 나왔다').toBeGreaterThan(0);
    for (const p of replaces) expect(p.payload).toMatchObject({ fromItemId: 1 });
  });
});

describe('R04 대체 후보는 반복된 분류가 아닌 곳이다 (FR-RU-043 · #728)', () => {
  it('🔴 같은 소분류가 몰렸다는 지적에 같은 소분류를 또 권하지 않는다', async () => {
    const real = createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
    const row = (id: string, l3: string, dist: string): Record<string, unknown> =>
      ({ contentid: id, contenttypeid: '12', dist, mapx: '128.9', mapy: '37.8', lclsSystm2: l3.slice(0, 4), lclsSystm3: l3 });
    const kto = {
      ...real,
      detailCommon: real.detailCommon.bind(real),
      detailIntro: real.detailIntro.bind(real),
      locationBasedList: async () => ({
        items: [row('9001', 'NA020400', '100'), row('9002', 'HS010100', '800')], totalCount: 2,
      }),
    } as unknown as ReturnType<typeof createKtoClient>;

    const beach = (id: number, contentId: string, start: string): ItineraryItemRow => item({
      id, dayNo: 1, seq: id, startTime: start, endTime: `${start.slice(0, 2)}:50`, placeLabel: `해변 ${String(id)}`,
      ktoContentId: contentId, contentTypeId: 12, lclsSystm1: 'NA', lclsSystm2: 'NA02', lclsSystm3: 'NA020400',
      mapX: 128.9, mapY: 37.8,
    });
    const runner = new AuditRunner({ kto, clock });
    const result = await runner.run(product, [beach(1, '125790', '09:00'), beach(2, '125769', '11:00'), beach(3, '2465063', '14:00')]);

    const r04 = result.findings.find((f) => f.ruleCode === 'R04' && f.evidence.axis === 'lclsSystm3');
    expect(r04, 'R04 소분류 편중이 안 났다').toBeDefined();
    const ids = (r04?.patches ?? [])
      .filter((p) => p.type === 'REPLACE_CONTENT')
      .map((p) => (p.payload as { ktoContentId: string }).ktoContentId);
    expect(ids).toEqual(['9002']);
  });
});

describe('외부 조회 상한은 차단부터 쓴다 (#602 · NF-PF-014)', () => {
  const withTarget: ProductRow = { ...product, targetKey: 'YOUTH_20S', conceptKey: 'EMOTIONAL', accountId: 7 };
  const profileOf: TargetProfileLookup = (targetKey, conceptKey) =>
    ({ targetKey, conceptKey, expectedLcls2: ['FD01', 'FD05'], expectsNight: false } as TargetProfileSeed);

  /** 좌표는 픽스처 `detailCommon2` 의 실제 값이다 — 없으면 대체 후보를 못 찾는다 */
  // 10/13 은 화요일 — 가람집옹심이가 매주 화요일 휴무다. 2일차로 옮길 수 있어 0콜 수정안이 있다
  const restDay = item({ id: 1, dayNo: 1, seq: 1, startTime: '12:00', endTime: '13:00', itemType: 'MEAL',
                         placeLabel: '가람집옹심이', ktoContentId: '2868839', contentTypeId: 39, lclsSystm2: 'FD01',
                         mapX: 128.9393320379, mapY: 37.7611934162 });
  // 농산물도매시장은 18:00 에 닫는다 — 17:30~18:30 방문은 운영시간 차단이다
  const afterClose = item({ id: 2, dayNo: 1, seq: 2, startTime: '17:30', endTime: '18:30',
                            placeLabel: '농산물도매시장', ktoContentId: '1756581', contentTypeId: 38,
                            mapX: 128.9182652483, mapY: 37.7367152805 });
  const sightDay2 = item({ id: 3, dayNo: 2, seq: 1, startTime: '10:00', endTime: '11:00', placeLabel: '오죽헌',
                           ktoContentId: '129784', contentTypeId: 14, lclsSystm2: 'VE07',
                           mapX: 128.8797, mapY: 37.7791 });
  // 갈골한과체험전시관은 휴무일 정보가 없어 확인 불가다 — 0콜로 낼 것이 없어 굶는 쪽이다
  const uncertain = item({ id: 4, dayNo: 2, seq: 2, startTime: '13:00', endTime: '14:00',
                           placeLabel: '갈골한과체험전시관', ktoContentId: '3539725', contentTypeId: 14,
                           lclsSystm2: 'VE05', mapX: 128.8433165066, mapY: 37.8245592109 });

  it('🔴 한 콜뿐이면 차단이 쓴다 — 주의가 먼저 가져가면 차단에 대체가 안 붙는다', async () => {
    /*
     * 원래 순서는 규칙 번호 순이고 상한은 굶는 finding 부터 썼다. 그래서 **차단인 휴무일은
     * 0콜 수정안(날짜 이동)이 있다는 이유로 뒤로 밀려** 대체를 못 받았다 — 사용자는 다른 것을
     * 고치고 재검수해야 대체를 봤다 (#602). 차단이 먼저다.
     */
    const result = await runner({ profileOf, maxReplacementCalls: 1 }).run(withTarget, [restDay, sightDay2]);

    const r01 = result.findings.find((f) => f.reasonCode === 'REST_DAY_CONFLICT');
    expect(r01?.severity, 'R01 차단이 안 났다').toBe('BLOCKER');
    expect((r01?.patches ?? []).map((p) => p.type), '차단에 대체가 안 붙었다')
      .toEqual(expect.arrayContaining(['TIME_SHIFT', 'REPLACE_CONTENT']));
    // 한 콜을 차단이 썼으니 주의(R10)는 이번 검수에 못 받는다
    expect(result.findings.find((f) => f.ruleCode === 'R10')?.patches ?? []).toHaveLength(0);
  });

  it('🔴 기본 상한이면 차단 둘 · 확인 불가 · R10 이 모두 수정안을 받는다', async () => {
    /*
     * 상한을 앞에서부터 쓰던 때 **차단 두 건이 3콜을 소진해 R10 이 수정안 하나 없이** 떴다.
     * 등급 순으로 바꾼 뒤에도 그 일이 다시 나면 안 된다.
     *
     * **기본 상한이 4콜인 이유가 여기 있다** (#602). 3콜이면 마지막 순서인 확인 불가가 굶는다 —
     * 차단이 대체를 얻는 대신 확인 불가가 갖고 있던 대체를 잃으면 고친 것이 아니다.
     */
    const result = await runner({ profileOf }).run(withTarget, [restDay, afterClose, uncertain, sightDay2]);

    const blockers = result.findings.filter((f) => f.ruleCode === 'R01' && f.severity === 'BLOCKER');
    expect(blockers.length, '차단 두 건이 안 났다').toBe(2);
    for (const f of blockers) {
      expect((f.patches ?? []).map((p) => p.type), `${f.reasonCode} 에 대체가 없다`).toContain('REPLACE_CONTENT');
    }
    // 사유코드는 남은 조각의 사유를 따른다(#855) — 등급으로 찾는다
    const unsure = result.findings.find((f) => f.ruleCode === 'R01' && f.severity === 'UNVERIFIED');
    expect((unsure?.patches ?? []).map((p) => p.type), '확인 불가가 굶었다').toContain('REPLACE_CONTENT');
    expect((result.findings.find((f) => f.ruleCode === 'R10')?.patches ?? []).length,
      'R10 이 수정안 없이 남았다').toBeGreaterThan(0);
  });
});


describe('이동 조회 → 겹침 수정안 관통 (#554)', () => {
  it('조회된 이동 분이 R08과 R03 수정안 모두에 전달된다', async () => {
    const r = new AuditRunner({
      kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV), clock,
      kakao: new KakaoMobilityClient({
        transport: new FixtureKakaoTransport(join(__dirname, '../../../../fixtures/kakao')),
        logger: new InMemoryApiCallLogger(),
      }),
    });
    const result = await r.run({ ...product, startDate: '2026-11-12', nights: 0 }, [
      item({ id: 501, dayNo: 1, seq: 1, startTime: '10:00', endTime: '11:30',
        placeLabel: '경포대', ktoContentId: '125790', contentTypeId: 12, mapX: 128.89648, mapY: 37.79551 }),
      item({ id: 502, dayNo: 1, seq: 2, startTime: '11:00', endTime: '12:30',
        placeLabel: '오죽헌', ktoContentId: '129784', contentTypeId: 14, mapX: 128.87966, mapY: 37.77913 }),
    ]);
    const travel = result.findings.find(f => f.ruleCode === 'R08');
    expect(travel?.evidence).toMatchObject({neededMinutes: 6, shortfallMinutes: 36});
    const overlap = result.findings.find(f => f.ruleCode === 'R03');
    expect(overlap?.patches?.map(p => p.payload)).toEqual([
      {newStartTime: '12:00', newEndTime: '13:30'}, {newEndTime: '10:54'},
    ]);
  });
});

describe('대체 관광지를 찾는 판정 (UI-S3-019 · #877)', () => {
  it('🔴 R06 은 표출 중단만 대체한다 — 정보 변경 안내 · 확인 불가에는 수정안이 없다', () => {
    expect(replacementRule({ ruleCode: 'R06', reasonCode: 'CONTENT_HIDDEN' }, false)).toBe(true);
    expect(replacementRule({ ruleCode: 'R06', reasonCode: 'PARSE_SCHEMA_INVALID' }, false)).toBe(false);
  });

  it('R01 · R08 이동 부족 · R04 반복은 그대로 대체를 찾는다', () => {
    expect(replacementRule({ ruleCode: 'R01', reasonCode: 'REST_DAY_CONFLICT' }, false)).toBe(true);
    expect(replacementRule({ ruleCode: 'R08', reasonCode: 'TRAVEL_TIME_SHORT' }, false)).toBe(true);
    expect(replacementRule({ ruleCode: 'R08', reasonCode: 'ROUTE_PROVIDER_FAILED' }, false)).toBe(false);
    expect(replacementRule({ ruleCode: 'R04', reasonCode: 'CONTENT_IMBALANCE' }, true)).toBe(true);
  });
});
