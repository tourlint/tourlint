import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KOREAN_HOLIDAYS } from '../engine/calendar/holidays';
import { parseOperatingInfo } from '../engine/normalize/parse';
import { R01OperatingRule } from '../engine/rules/r01-operating';
import { DEFAULT_AUDIT_SETTINGS } from '../engine/rules/types';
import type { AuditItem, Finding } from '../engine/rules/types';
import { InMemoryApiCallLogger } from '../external/api-call-log';
import { createKtoClient } from '../external/kto';
import { MIN_TRANSFER_MINUTES, lastRepeated, planInsertion, planNightInsertion, proposeLocalPatches } from './patch-local';
import { proposeEventReplacements, proposeInsertions, proposeReplacements, rankCandidates } from './patch-remote';
import { rainyOutdoorTarget } from './audit-runner';
import { MAX_PATCHES_PER_FINDING, type ReplaceContentPayload } from './patch-types';
import { opensDuring } from './patch-verify';

const FIXTURE_ENV = { KTO_MODE: 'fixture', KTO_FIXTURE_DIR: join(__dirname, '../../../../fixtures/kto') };

let nextId = 1;
interface Spec {
  readonly day?: number; readonly start?: string; readonly end?: string | null;
  readonly type?: AuditItem['itemType']; readonly label?: string;
  readonly rest?: string; readonly use?: string;
  readonly mapX?: number | null; readonly mapY?: number | null;
  readonly contentId?: string;
}
function item(s: Spec = {}): AuditItem {
  const normalized = s.rest === undefined && s.use === undefined
    ? null
    : parseOperatingInfo({ contentTypeId: 12, raw: { restdate: s.rest ?? '', usetime: s.use ?? '' } });
  return {
    id: nextId++, dayNo: s.day ?? 1, seq: nextId, date: `2026-10-${String(21 + (s.day ?? 1)).padStart(2, '0')}`,
    startTime: s.start ?? '10:00', endTime: s.end === undefined ? '11:00' : s.end,
    endTimeSource: 'INPUT', lclsSystm1: null, lclsSystm2: null, lclsSystm3: null,
    mapX: s.mapX === undefined ? 128.8961 : s.mapX, mapY: s.mapY === undefined ? 37.7952 : s.mapY,
    itemType: s.type ?? 'SIGHT', placeLabel: s.label ?? '장소', matchStatus: 'CONFIRMED',
    content: {
      ktoContentId: s.contentId ?? String(nextId), contentTypeId: 12,
      normalized, showFlag: 1, eventPeriod: null, changeVerdict: null,
    },
  };
}

const finding = (over: Partial<Finding>): Finding => ({
  ruleCode: 'R01', ruleVersion: '1.0.0', severity: 'BLOCKER', reasonCode: 'REST_DAY_CONFLICT',
  targetItemId: 1, message: '', evidence: {}, requiresExternal: false, externalSource: null,
  needsConfirmation: false, ...over,
});

describe('수정안은 표시 문구를 담지 않는다 (DR-PR-001)', () => {
  it('payload 에 명칭이 없다', async () => {
    const target = item({ rest: '연중무휴', use: '09:00~18:00' });
    const patches = await proposeReplacements(target, {
      kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV),
    });
    expect(patches.length).toBeGreaterThan(0);
    for (const p of patches) {
      const s = JSON.stringify(p);
      expect(s).not.toContain('title');
      expect(s).not.toContain('label');
      expect(p.payload).toHaveProperty('ktoContentId');
    }
  });
});

describe('R01 — 수정안 종류 (FR-RU-013 · #877)', () => {
  // item() 의 날짜: 1일차 10/22(목) · 2일차 10/23(금) · 3일차 10/24(토)
  it('🔴 휴무 충돌은 그곳이 여는 다른 날의 같은 종류 일정과 맞바꾼다 — 둘 다 옮겨 간 자리에서 열 때만', () => {
    const target = item({ day: 1, start: '12:00', end: '13:00', type: 'MEAL', rest: '매주 목요일', use: '10:00~20:00' });
    const other = item({ day: 2, start: '12:00', end: '13:00', type: 'MEAL', rest: '연중무휴', use: '10:00~20:00' });
    const patches = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.find((p) => p.type === 'REORDER')?.payload).toEqual({ swapWithItemId: other.id });
  });

  it('🔴 상대가 이쪽 날에 쉬면 맞바꾸지 않는다', () => {
    const target = item({ day: 1, start: '12:00', end: '13:00', type: 'MEAL', rest: '매주 목요일', use: '10:00~20:00' });
    const other = item({ day: 2, start: '12:00', end: '13:00', type: 'MEAL', rest: '매주 목요일', use: '10:00~20:00' });
    const patches = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.map((p) => p.type)).not.toContain('REORDER');
  });

  it('🔴 옮겨 간 시각에 이쪽이 문을 닫았으면 맞바꾸지 않는다', () => {
    const target = item({ day: 1, start: '12:00', end: '13:00', type: 'MEAL', rest: '매주 목요일', use: '17:00~22:00' });
    const other = item({ day: 2, start: '12:00', end: '13:00', type: 'MEAL', rest: '연중무휴', use: '10:00~20:00' });
    const patches = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.map((p) => p.type)).not.toContain('REORDER');
  });

  it('🔴 옮기는 날의 첫 빈 자리가 운영시간 밖이면 다음 빈 자리로 옮긴다', () => {
    const target = item({ day: 1, start: '15:00', end: '16:00', rest: '매주 목요일', use: '14:00~20:00' });
    const morning = item({ day: 2, start: '09:00', end: '10:00' });
    const afternoon = item({ day: 2, start: '16:00', end: '17:00' });
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, morning, afternoon], holidays: KOREAN_HOLIDAYS,
    });
    // 10:30 은 빈 자리지만 14:00 전이다 — 17:30 으로 옮긴다
    expect(p).toMatchObject({ type: 'TIME_SHIFT', payload: { newDayNo: 2, newStartTime: '17:30', newEndTime: '18:30' } });
  });

  it('🔴 시각 충돌은 그 시각에 여는 다른 날로 옮기는 안도 낸다', () => {
    const target = item({ day: 1, start: '19:00', end: '20:00', rest: '매주 금요일', use: '09:00~18:00' });
    const day2 = item({ day: 2, start: '09:00', end: '10:00' });
    const day3 = item({ day: 3, start: '09:00', end: '10:00' });
    const patches = proposeLocalPatches({
      finding: finding({ targetItemId: target.id, reasonCode: 'OPEN_HOUR_CONFLICT' }),
      items: [target, day2, day3], holidays: KOREAN_HOLIDAYS,
    });
    const shift = patches.find((p) => p.type === 'TIME_SHIFT');
    // 2일차(금)는 쉬는 날이라 3일차(토) 운영시간 안으로
    expect(shift?.payload).toMatchObject({ newDayNo: 3 });
    const start = (shift?.payload as { newStartTime: string }).newStartTime;
    expect(start >= '09:00' && start <= '17:00').toBe(true);
  });
});

describe('R07 — 식사 길이는 판정의 기준을 따른다 (FR-RU-073 · #877)', () => {
  it('🔴 회사 기준이 90분이면 90분을 넣는다 — 60분을 넣으면 반영 뒤 다시 걸린다', () => {
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 1, start: '14:00', end: '15:00' });
    const [p] = proposeLocalPatches({
      finding: finding({ ruleCode: 'R07', reasonCode: 'MEAL_REST_MISSING', targetItemId: null, evidence: { dayNo: 1, thresholds: { mealMinutes: 90 } } }),
      items: [a, b], holidays: KOREAN_HOLIDAYS,
    });
    expect(p?.payload).toMatchObject({ startTime: '11:00', endTime: '12:30', itemType: 'MEAL' });
  });

  it('기준이 없으면 표준 60분이다', () => {
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 1, start: '14:00', end: '15:00' });
    const [p] = proposeLocalPatches({
      finding: finding({ ruleCode: 'R07', reasonCode: 'MEAL_REST_MISSING', targetItemId: null, evidence: { dayNo: 1 } }),
      items: [a, b], holidays: KOREAN_HOLIDAYS,
    });
    expect(p?.payload).toMatchObject({ endTime: '12:00' });
  });
});

describe('R01 — 숙박 입실 판정에는 수정안이 없다 (#875)', () => {
  it('🔴 이른 도착(L-1)에 순서 교체 · 날짜 변경을 내지 않는다 — 숙소를 옮기는 것은 답이 아니다', () => {
    const hotel = item({ day: 1, start: '14:00', end: null, type: 'LODGING' });
    // 같은 날 · 같은 유형의 줄이 있으면 종전 코드는 둘을 맞바꾸는 수정안을 냈다
    const other = item({ day: 1, start: '09:00', end: '10:00', type: 'LODGING' });
    const patches = proposeLocalPatches({
      finding: finding({
        targetItemId: hotel.id, severity: 'WARNING', reasonCode: 'OPEN_HOUR_CONFLICT', evidence: { step: 'L-1' },
      }),
      items: [hotel, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches).toEqual([]);
  });
});

describe('R01 — 확인 불가는 옮긴 자리에서 풀릴 때만 옮긴다 (#888)', () => {
  // item() 의 날짜: 1일차 10/22(목) · 2일차 10/23(금) · 3일차 10/24(토). 판정은 R01 을 실제로 돌려 얻는다
  const r01Of = (items: readonly AuditItem[], id: number): Finding => {
    const found = new R01OperatingRule()
      .evaluate({ productId: 0, items, holidays: KOREAN_HOLIDAYS, settings: DEFAULT_AUDIT_SETTINGS })
      .find((f) => f.targetItemId === id);
    if (found === undefined) throw new Error('R01 이 판정을 내지 않았다');
    return found;
  };

  it('🔴 운영시간이 두 가지로 안내된 곳을 운영시간을 모르는 다른 날 · 다른 시각으로 옮기지 않는다', () => {
    // 운영 #885 검수 206 의 주문진 등대 원문. 어느 날로 옮겨도 PARSE_CONDITIONAL 이다
    const use = '- 야외공간 개방시간 09:00~18:00 - 실내시설 개방시간 09:00~17:00 ※ 야간출입 금지';
    const target = item({ day: 3, start: '14:30', end: '15:30', rest: '연중무휴', use });
    const sameDay = item({ day: 3, start: '10:00', end: '11:00', rest: '연중무휴', use: '09:00~18:00' });
    const day2 = item({ day: 2, start: '09:00', end: '10:00', rest: '연중무휴', use: '09:00~18:00' });
    const items = [target, sameDay, day2];
    const f = r01Of(items, target.id);
    expect([f.severity, f.reasonCode]).toEqual(['UNVERIFIED', 'PARSE_CONDITIONAL']);
    expect(proposeLocalPatches({ finding: f, items, holidays: KOREAN_HOLIDAYS })).toEqual([]);
  });

  it('운영시간을 아는 날로 옮기면 풀리는 확인 불가는 옮긴다', () => {
    // 평일 운영시간만 있어 토요일(3일차)은 모른다. 목요일(1일차)로 옮기면 R01 이 아무것도 내지 않는다
    const target = item({ day: 3, start: '10:00', end: '11:00', rest: '연중무휴', use: '평일 09:00~18:00' });
    const day1 = item({ day: 1, start: '09:00', end: '10:00' });
    const items = [target, day1];
    const f = r01Of(items, target.id);
    expect([f.severity, f.reasonCode]).toEqual(['UNVERIFIED', 'PARSE_MISSING']);
    const shift = proposeLocalPatches({ finding: f, items, holidays: KOREAN_HOLIDAYS }).find((p) => p.type === 'TIME_SHIFT');
    expect(shift?.payload).toMatchObject({ newDayNo: 1 });
  });

  it('차단은 지금처럼 운영시간을 모르는 날로도 옮긴다 — 차단이 확인 불가로 내려가는 것도 개선이다', () => {
    const target = item({ day: 1, start: '10:00', end: '11:00', rest: '매주 목요일', use: '전화 문의' });
    const day2 = item({ day: 2, start: '09:00', end: '10:00' });
    const items = [target, day2];
    const f = r01Of(items, target.id);
    expect([f.severity, f.reasonCode]).toEqual(['BLOCKER', 'REST_DAY_CONFLICT']);
    const shift = proposeLocalPatches({ finding: f, items, holidays: KOREAN_HOLIDAYS }).find((p) => p.type === 'TIME_SHIFT');
    expect(shift?.payload).toMatchObject({ newDayNo: 2 });
  });
});

describe('R01 — 휴무를 몰라서 낸 확인 불가(1-7)는 휴무 쪽 수정안이다 (#855)', () => {
  it('🔴 사유가 PARSE_* 여도 같은 날 순서 교체를 내지 않는다 — 순서를 바꿔도 휴무는 안 풀린다', () => {
    const target = item({ day: 1, start: '10:00', end: '11:00', rest: '※ 점포별 상이함', use: '09:00~18:00' });
    const other = item({ day: 1, start: '12:00', end: '13:00', rest: '연중무휴', use: '09:00~18:00' });
    const patches = proposeLocalPatches({
      finding: finding({
        targetItemId: target.id, severity: 'UNVERIFIED', reasonCode: 'PARSE_TARGET_VARIES', evidence: { step: '1-7' },
      }),
      items: [target, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.map((p) => p.type)).not.toContain('REORDER');
  });
});

describe('R01 — 휴무 충돌이면 날짜를 바꾼다 (FR-RU-013①)', () => {
  it('그 콘텐츠가 열려 있는 다른 일차를 고른다', () => {
    // 매주 화요일 휴무. 1일차(10/22 목)는 열려 있다
    const target = item({ day: 2, rest: '매주 수요일', use: '09:00~18:00', label: '오죽헌' });
    const other = item({ day: 1 });
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }),
      items: [target, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(p).toMatchObject({ type: 'TIME_SHIFT', targetItemId: target.id });
    expect((p?.payload as { newDayNo: number }).newDayNo).toBe(1);
  });

  it('🔴 옮긴 날의 다른 항목에 맞붙여 놓지 않는다', () => {
    /*
     * 실제로 그렇게 냈다 — 화요일 휴무인 식사를 2일차 12:00 으로 옮겨 앞 식사(11:30~12:00)에
     * 맞붙였고, 반영 후 재검수에서 「이동에 10분이 걸리는데 배정된 시간은 0분」 오류가 났다.
     * 날짜만 보고 시각을 그대로 들고 간 것이 원인이다.
     */
    const target = item({ day: 1, start: '12:00', end: '13:00', type: 'MEAL',
                          rest: '매주 화요일', use: '09:00~21:00', label: '가람집옹심이' });
    const before = item({ day: 2, start: '11:30', end: '12:00', type: 'MEAL', label: '감천골' });
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }),
      items: [target, before], holidays: KOREAN_HOLIDAYS,
    });

    const payload = p?.payload as { newDayNo: number; newStartTime: string; newEndTime?: string };
    expect(payload.newDayNo).toBe(2);
    // 소요시간(1시간)은 유지된다
    expect(payload.newEndTime).toBeDefined();

    /*
     * 어디에 놓든 상관없다. **그 날의 다른 항목과 최소 여유만큼 떨어져 있으면** 된다 —
     * 앞이든 뒤든. 자리를 특정 시각으로 못 박으면 배치 규칙을 바꿀 때마다 검사가 깨진다.
     */
    const min = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const from = min(payload.newStartTime);
    const to = min(payload.newEndTime as string);
    // 앞에 놓였으면 왼쪽 간격이, 뒤에 놓였으면 오른쪽 간격이 양수다. 겹치면 둘 다 음수다
    const gap = Math.max(min(before.startTime) - to, from - min(before.endTime as string));
    expect(gap, `${payload.newStartTime}~${payload.newEndTime} vs 11:30~12:00`)
      .toBeGreaterThanOrEqual(MIN_TRANSFER_MINUTES);
  });

  it('🔴 좁은 틈에 억지로 끼워 넣지 않는다', () => {
    /*
     * 소요시간만큼만 보고 자리를 잡으면, 앞 여유를 두는 순간 뒤가 밀려 다음 항목을 덮는다.
     * 앞뒤 여유까지 들어가는 틈만 자리로 친다.
     */
    const target = item({ day: 1, start: '12:00', end: '13:00',
                          rest: '매주 화요일', use: '09:00~21:00' });
    const a = item({ day: 2, start: '09:00', end: '10:00' });
    const b = item({ day: 2, start: '11:00', end: '12:00' }); // a 와 60분 틈뿐이다
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }),
      items: [target, a, b], holidays: KOREAN_HOLIDAYS,
    });

    const payload = p?.payload as { newStartTime: string; newEndTime?: string };
    const min = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const from = min(payload.newStartTime);
    const to = min(payload.newEndTime as string);
    // 그 날 어느 항목과도 겹치지 않는다
    for (const other of [a, b]) {
      const gap = Math.max(min(other.startTime) - to, from - min(other.endTime as string));
      expect(gap, `${payload.newStartTime}~${payload.newEndTime} vs ${other.startTime}~${String(other.endTime)}`)
        .toBeGreaterThanOrEqual(MIN_TRANSFER_MINUTES);
    }
  });

  it('🔴 숙박 뒤로는 넣지 않는다', () => {
    // 체크인은 그 날 일정의 끝이다 (R07 `daySpan`). 그 뒤에 관광을 넣으면 밤에 나가란 말이 된다
    const target = item({ day: 1, start: '12:00', end: '13:00',
                          rest: '매주 화요일', use: '09:00~21:00' });
    const lodging = item({ day: 2, start: '17:30', end: null, type: 'LODGING', label: '강릉강변스테이' });
    const morning = item({ day: 2, start: '09:00', end: '17:00' });
    expect(proposeLocalPatches({
      finding: finding({ targetItemId: target.id }),
      items: [target, morning, lodging], holidays: KOREAN_HOLIDAYS,
    })).toHaveLength(0);
  });

  it('🔴 들어갈 자리가 없으면 제안하지 않는다', () => {
    // 옮길 날이 하루 종일 차 있으면 어디에 넣어도 겹친다. 억지로 넣느니 안 내는 게 낫다
    const target = item({ day: 1, start: '12:00', end: '13:00',
                          rest: '매주 화요일', use: '09:00~21:00' });
    const packed = item({ day: 2, start: '09:00', end: '20:59' });
    expect(proposeLocalPatches({
      finding: finding({ targetItemId: target.id }),
      items: [target, packed], holidays: KOREAN_HOLIDAYS,
    })).toHaveLength(0);
  });

  it('옮길 날도 휴무면 제안하지 않는다', () => {
    // 목·금 둘 다 휴무라 갈 날이 없다
    const target = item({ day: 2, rest: '매주 목요일, 금요일', use: '09:00~18:00' });
    const other = item({ day: 1 });
    expect(proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, other], holidays: KOREAN_HOLIDAYS,
    })).toHaveLength(0);
  });

  it('시각 충돌이면 순서 교체를 낸다 — 날짜는 무의미하다', () => {
    const target = item({ rest: '연중무휴', use: '09:00~18:00', label: 'A' });
    const sameDay = item({ rest: '연중무휴', use: '09:00~18:00', label: 'B' });
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id, reasonCode: 'OPEN_HOUR_CONFLICT' }),
      items: [target, sameDay], holidays: KOREAN_HOLIDAYS,
    });
    expect(p).toMatchObject({ type: 'REORDER' });
    expect((p?.payload as { swapWithItemId: number }).swapWithItemId).toBe(sameDay.id);
  });
});

describe('R02 — 해당 일정 제거 (FR-RU-022②)', () => {
  it('끝난 행사는 빼는 수정안을 낸다', () => {
    const target = item({ label: '경포벚꽃축제' });
    const [p] = proposeLocalPatches({
      finding: finding({ ruleCode: 'R02', reasonCode: 'EVENT_ENDED', targetItemId: target.id }),
      items: [target], holidays: KOREAN_HOLIDAYS,
    });
    expect(p).toMatchObject({ type: 'REMOVE_ITEM', targetItemId: target.id, payload: {} });
  });
});

describe('R03 — 뒤를 미루거나 앞을 줄인다 (FR-RU-033)', () => {
  it('두 가지를 다 제시한다', () => {
    const a = item({ start: '12:00', end: '13:00', label: '가람집' });
    const b = item({ start: '12:30', end: '14:00', label: '오죽헌' });
    const patches = proposeLocalPatches({
      finding: finding({ ruleCode: 'R03', reasonCode: 'TIME_OVERLAP', targetItemId: a.id, targetItemId2: b.id }),
      items: [a, b], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches).toHaveLength(2);
    // ① 뒤 일정을 겹친 30분만큼 민다
    expect(patches[0]).toMatchObject({ type: 'TIME_SHIFT', targetItemId: b.id });
    // 이동시간을 조회하지 않은 구간이라 겹침만 풀고 그 사실을 싣는다 (FR-RU-033 · #877)
    expect(patches[0]?.payload).toEqual({ newStartTime: '13:00', newEndTime: '14:30', travelUnchecked: true });
    // ② 앞 일정을 뒤 시작까지로 줄인다
    expect(patches[1]?.payload).toEqual({ newEndTime: '12:30', travelUnchecked: true });
  });

  it('겹치지 않으면 제안하지 않는다', () => {
    const a = item({ start: '12:00', end: '13:00' });
    const b = item({ start: '13:00', end: '14:00' });
    expect(proposeLocalPatches({
      finding: finding({ ruleCode: 'R03', targetItemId: a.id, targetItemId2: b.id }),
      items: [a, b], holidays: KOREAN_HOLIDAYS,
    })).toHaveLength(0);
  });
});

describe('R07 — 공백에 식사를 넣는다 (FR-RU-073)', () => {
  it('가장 긴 공백을 고른다', () => {
    const a = item({ start: '09:00', end: '10:00' });
    const b = item({ start: '10:30', end: '11:00' });
    const c = item({ start: '15:00', end: '18:00' });
    const [p] = proposeLocalPatches({
      finding: finding({ ruleCode: 'R07', reasonCode: 'MEAL_REST_MISSING', targetItemId: a.id, evidence: { dayNo: 1 } }),
      items: [a, b, c], holidays: KOREAN_HOLIDAYS,
    });
    // 11:00~15:00 이 가장 길다
    expect(p).toMatchObject({ type: 'INSERT_ITEM' });
    expect(p?.payload).toMatchObject({ dayNo: 1, afterItemId: b.id, startTime: '11:00', endTime: '12:00', itemType: 'MEAL' });
  });

  it('공백이 최소 식사 시간보다 짧으면 제안하지 않는다', () => {
    // 넣자마자 R03 시간 중복이 날 수정안을 낼 수는 없다
    const a = item({ start: '09:00', end: '10:00' });
    const b = item({ start: '10:30', end: '18:00' });
    expect(proposeLocalPatches({
      finding: finding({ ruleCode: 'R07', targetItemId: a.id, evidence: { dayNo: 1 } }),
      items: [a, b], holidays: KOREAN_HOLIDAYS,
    })).toHaveLength(0);
  });
});

describe('대체 후보 정렬 (FR-PA-003)', () => {
  const target = item({ contentId: '999' });
  const raw = (id: string, type: string, dist: string, l2 = 'AA01'): Record<string, unknown> =>
    ({ contentid: id, contenttypeid: type, dist, mapx: '128.9', mapy: '37.8', lclsSystm2: l2 });

  it('① 같은 유형이 먼저다', () => {
    const ranked = rankCandidates([raw('1', '39', '100'), raw('2', '12', '900')], target, new Map());
    expect(ranked[0]?.ktoContentId).toBe('2');
  });

  it('② 같은 유형끼리는 가까운 순이다', () => {
    const ranked = rankCandidates([raw('1', '12', '900'), raw('2', '12', '100')], target, new Map());
    expect(ranked.map((c) => c.ktoContentId)).toEqual(['2', '1']);
  });

  it('③ 거리가 같으면 해석이 확정된 것이 먼저다', () => {
    const known = new Map([['1', 'CONFIRMED' as const]]);
    const ranked = rankCandidates([raw('2', '12', '100'), raw('1', '12', '100')], target, known);
    expect(ranked[0]?.ktoContentId).toBe('1');
  });

  it('자기 자신은 후보에서 뺀다', () => {
    const ranked = rankCandidates([raw('999', '12', '0'), raw('1', '12', '100')], target, new Map());
    expect(ranked.map((c) => c.ktoContentId)).toEqual(['1']);
  });

  it('중복 contentid 를 한 번만 담는다', () => {
    const ranked = rankCandidates([raw('1', '12', '100'), raw('1', '12', '200')], target, new Map());
    expect(ranked).toHaveLength(1);
  });

  it('평점 정렬을 쓰지 않는다 — 공사 데이터에 평점이 없다', () => {
    const ranked = rankCandidates([raw('1', '12', '100')], target, new Map());
    expect(Object.keys(ranked[0] ?? {})).not.toContain('rating');
  });

  it('동률에서 순서가 흔들리지 않는다 (NF-MT-001)', () => {
    const rows = [raw('b', '12', '100'), raw('a', '12', '100')];
    expect(rankCandidates(rows, target, new Map())).toEqual(rankCandidates([...rows].reverse(), target, new Map()));
  });
});

describe('대체 후보의 종류 (#728)', () => {
  const row = (id: string, type: string, dist: string, l2: string, l3 = ''): Record<string, unknown> =>
    ({ contentid: id, contenttypeid: type, dist, mapx: '128.9', mapy: '37.8', lclsSystm2: l2, lclsSystm3: l3 });
  /** 목록 한 장만 돌려주는 공사 클라이언트. 무엇으로 불렀는지 남긴다 */
  const listing = (rows: readonly Record<string, unknown>[]) => {
    const seen: Record<string, unknown>[] = [];
    const kto = {
      locationBasedList: async (params: Record<string, unknown>) => {
        seen.push(params);
        return { items: rows, totalCount: rows.length };
      },
    } as unknown as ReturnType<typeof createKtoClient>;
    return { kto, seen };
  };
  const meal = (): AuditItem => ({
    ...item({ type: 'MEAL', label: '점심' }),
    lclsSystm2: 'FD01',
    content: { ktoContentId: '500', contentTypeId: 39, normalized: null, showFlag: 1, eventPeriod: null, changeVerdict: null },
  });

  it('🔴 ①-2 같은 중분류가 가까운 다른 중분류보다 먼저다 — 한식당의 대체는 한식당부터', () => {
    const ranked = rankCandidates([row('1', '39', '100', 'FD02'), row('2', '39', '500', 'FD01')], meal(), new Map());
    expect(ranked.map((c) => c.ktoContentId)).toEqual(['2', '1']);
  });

  it('대상의 중분류를 모르면 종전대로 가까운 순이다', () => {
    const unknown = { ...meal(), lclsSystm2: null };
    const ranked = rankCandidates([row('1', '39', '100', 'FD02'), row('2', '39', '500', 'FD01')], unknown, new Map());
    expect(ranked.map((c) => c.ktoContentId)).toEqual(['1', '2']);
  });

  it('🔴 식사 자리에는 카페 · 찻집과 주점을 권하지 않는다', async () => {
    const { kto } = listing([row('1', '39', '50', 'FD05'), row('2', '39', '80', 'FD04'), row('3', '39', '900', 'FD03')]);
    const patches = await proposeReplacements(meal(), { kto });
    expect(patches.map((p) => (p.payload as { ktoContentId: string }).ktoContentId)).toEqual(['3']);
  });

  it('원래 카페였던 식사 항목은 카페로 바꿀 수 있다', async () => {
    const cafe = { ...meal(), lclsSystm2: 'FD05' };
    const { kto } = listing([row('1', '39', '50', 'FD05')]);
    expect(await proposeReplacements(cafe, { kto })).toHaveLength(1);
  });

  it('관광 항목은 카페를 막지 않는다 — 식사 자리만의 규칙이다', async () => {
    const { kto } = listing([row('1', '12', '50', 'FD05')]);
    expect(await proposeReplacements(item(), { kto })).toHaveLength(1);
  });

  it('🔴 R04 소분류 축 — 반복된 소분류와 같은 곳 · 소분류를 모르는 곳은 뺀다', async () => {
    const { kto, seen } = listing([
      row('1', '12', '100', 'NA02', 'NA020400'),
      row('2', '12', '200', 'NA02', ''),
      row('3', '12', '900', 'HS01', 'HS010100'),
    ]);
    const patches = await proposeReplacements(item(), { kto, avoid: { axis: 'lclsSystm3', key: 'NA020400' } });
    expect(patches.map((p) => (p.payload as { ktoContentId: string }).ktoContentId)).toEqual(['3']);
    // 소분류 축은 같은 유형 안에서 찾는다
    expect(seen[0]).toMatchObject({ contentTypeId: 12 });
  });

  it('🔴 R04 유형 축 — 유형 제한 없이 조회해 다른 관광 유형만 남긴다', async () => {
    const { kto, seen } = listing([
      row('1', '12', '100', 'NA02', 'NA020400'),
      row('2', '39', '150', 'FD01', 'FD010100'),
      row('3', '32', '200', 'AC03', 'AC030100'),
      // 쇼핑(38)은 마트 · 회센터가 섞여 있어 관광지 자리의 대체로 권하지 않는다 (#748)
      row('5', '38', '300', 'SH01', 'SH010100'),
      row('4', '14', '700', 'VE07', 'VE070100'),
    ]);
    const patches = await proposeReplacements(item(), { kto, avoid: { axis: 'contentTypeId', key: '12' } });
    expect(patches.map((p) => (p.payload as { ktoContentId: string }).ktoContentId)).toEqual(['4']);
    expect(seen[0]).not.toHaveProperty('contentTypeId');
  });

  it('🔴 앞 일정에서 찾았으면 payload 에 기준 항목을 싣는다 — 거리가 어디서부터인지 (R08)', async () => {
    const { kto } = listing([row('1', '12', '400', 'NA02')]);
    const [fromPrev] = await proposeReplacements(item(), { kto, center: { x: 128.9, y: 37.8 }, centerItemId: 77 });
    expect(fromPrev?.payload).toMatchObject({ distanceMeters: 400, fromItemId: 77 });
    const [fromSelf] = await proposeReplacements(item(), { kto });
    expect(fromSelf?.payload).not.toHaveProperty('fromItemId');
  });

  it('화장실은 대체 장소로도 권하지 않는다', async () => {
    const { kto } = listing([{ ...row('1', '12', '50', 'VE01'), title: '강문해변화장실' }, row('2', '12', '300', 'VE01')]);
    const patches = await proposeReplacements(item(), { kto });
    expect(patches.map((p) => (p.payload as { ktoContentId: string }).ktoContentId)).toEqual(['2']);
    expect(JSON.stringify(patches)).not.toContain('화장실');
  });
});

describe('대체 관광지 탐색', () => {
  const kto = (): ReturnType<typeof createKtoClient> => createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);

  it('좌표가 없으면 찾지 않는다 — 엉뚱한 지역을 제안하느니 없는 편이 낫다', async () => {
    const target = item({ mapX: null, mapY: null });
    expect(await proposeReplacements(target, { kto: kto() })).toHaveLength(0);
  });

  it('반경 상한 20km 를 넘기지 않는다', async () => {
    const logger = new InMemoryApiCallLogger();
    await proposeReplacements(item(), { kto: createKtoClient(logger, FIXTURE_ENV), radiusMeters: 999_999 });
    // 상한을 넘겼다면 어댑터가 던졌을 것이다 (EI-KT-008)
    expect(logger.entries.every((e) => e.status === 'OK')).toBe(true);
  });

  it('조회에 실패해도 검수를 세우지 않는다', async () => {
    const target = item({ mapX: 0, mapY: 0 });
    await expect(proposeReplacements(target, { kto: kto() })).resolves.toBeDefined();
  });

  it('finding 당 3개를 넘지 않는다 (FR-PA-002)', async () => {
    const patches = await proposeReplacements(item(), { kto: kto() });
    expect(patches.length).toBeLessThanOrEqual(MAX_PATCHES_PER_FINDING);
  });
});

describe('R08 — 이동시간 부족 (FR-RU-083)', () => {
  const r08 = (over: Partial<Finding> = {}): Finding => finding({
    ruleCode: 'R08', severity: 'ERROR', reasonCode: 'TRAVEL_TIME_SHORT',
    evidence: { shortfallMinutes: 13 }, requiresExternal: true, ...over,
  });

  const shiftOf = (start: string, end: string | null, shortfall: number) => {
    const from = item({ start: '12:30', end: start, label: '오죽헌' });
    const to = item({ start, end, label: '농산물도매시장' });
    const patches = proposeLocalPatches({
      finding: r08({ targetItemId: from.id, targetItemId2: to.id, evidence: { shortfallMinutes: shortfall } }),
      items: [from, to], holidays: KOREAN_HOLIDAYS,
    });
    return patches[0];
  };

  it('① 뒤 일정을 뒤로 밀되 시각을 30분 단위로 올린다', () => {
    // 부족분 13분이면 15:13 인데, 사람이 맞출 수 있는 시각이 아니고 여유가 0이라
    // 1분만 밀려도 다시 모자란다 (FR-RU-083 · 이슈 #307)
    const patch = shiftOf('15:00', '16:00', 13);
    expect(patch).toMatchObject({ type: 'TIME_SHIFT' });
    expect(patch?.payload).toEqual({ newStartTime: '15:30', newEndTime: '16:30' });
  });

  it('🔴 종료 시각도 같은 폭으로 민다 — 체류시간이 바뀌면 안 된다', () => {
    // 시작만 올리고 종료를 부족분만큼만 밀면 체류가 17분 줄어든다
    const patch = shiftOf('15:00', '16:00', 13);
    const { newStartTime, newEndTime } = patch?.payload as { newStartTime: string; newEndTime: string };
    const span = (a: string, b: string) =>
      (Number(b.slice(0, 2)) * 60 + Number(b.slice(3))) - (Number(a.slice(0, 2)) * 60 + Number(a.slice(3)));
    expect(span(newStartTime, newEndTime)).toBe(60);
  });

  it('🔴 이미 30분 단위면 올리지 않는다 — 부족분은 이미 채워졌다', () => {
    // 15:00 + 30분 = 15:30 이라 더 밀 이유가 없다
    expect(shiftOf('15:00', '16:00', 30)?.payload)
      .toEqual({ newStartTime: '15:30', newEndTime: '16:30' });
  });

  it('🔴 자정을 넘기면 올리지 않는다 — 24:00 은 유효한 시각이 아니다', () => {
    // 23:40 + 5분 = 23:45 → 올리면 24:00 이고, addMinutes 가 그대로 자른다.
    // 그 값은 시각 형식(`[01]\d|2[0-3]`)을 통과하지 못해 저장 단계에서 걸린다
    expect(shiftOf('23:40', '23:50', 5)?.payload)
      .toEqual({ newStartTime: '23:45', newEndTime: '23:55' });
  });

  it('종료 시각이 없으면 시작만 낸다', () => {
    expect(shiftOf('15:00', null, 13)?.payload).toEqual({ newStartTime: '15:30' });
  });

  it('🔴 부족분을 모르면 아무것도 내지 않는다', () => {
    // 얼마나 밀어야 하는지 모르는 채로 시간을 옮기면 그만큼 또 모자란다
    const from = item({ start: '12:30', end: '15:00' });
    const to = item({ start: '15:00', end: '16:00' });
    for (const bad of [undefined, 0, -5, 'x']) {
      expect(proposeLocalPatches({
        finding: r08({ targetItemId: from.id, targetItemId2: to.id, evidence: { shortfallMinutes: bad } }),
        items: [from, to], holidays: KOREAN_HOLIDAYS,
      }), String(bad)).toHaveLength(0);
    }
  });

  it('② 바꿔 놓으면 더 가까워지는 항목만 낸다', () => {
    // 경포대(from) 기준 — 오죽헌이 훨씬 가깝다
    const from = item({ mapX: 128.8961, mapY: 37.7955, label: '경포대' });
    const far = item({ start: '15:00', end: '16:00', mapX: 129.05, mapY: 37.55, label: '먼 곳' });
    const near = item({ start: '17:00', end: '18:00', mapX: 128.8779, mapY: 37.7793, label: '오죽헌' });

    const patches = proposeLocalPatches({
      finding: r08({ targetItemId: from.id, targetItemId2: far.id }),
      items: [from, far, near], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches).toContainEqual(expect.objectContaining({
      type: 'REORDER', targetItemId: far.id, payload: { swapWithItemId: near.id },
    }));
  });

  it('🔴 더 멀어지는 교체는 내지 않는다', () => {
    // 순서를 바꿔 봤자 더 멀어지는 제안은 낼 수 없다
    const from = item({ mapX: 128.8961, mapY: 37.7955 });
    const near = item({ start: '15:00', end: '16:00', mapX: 128.8779, mapY: 37.7793 });
    const far = item({ start: '17:00', end: '18:00', mapX: 129.05, mapY: 37.55 });

    const patches = proposeLocalPatches({
      finding: r08({ targetItemId: from.id, targetItemId2: near.id }),
      items: [from, near, far], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.filter((p) => p.type === 'REORDER')).toHaveLength(0);
  });

  it('🔴 좌표를 모르면 순서 교체를 내지 않는다', () => {
    // 0 으로 치면 적도 앞바다가 기준이 되어 아무거나 「가깝다」가 된다
    const from = item({ mapX: null, mapY: null });
    const to = item({ start: '15:00', end: '16:00' });
    const other = item({ start: '17:00', end: '18:00' });
    const patches = proposeLocalPatches({
      finding: r08({ targetItemId: from.id, targetItemId2: to.id }),
      items: [from, to, other], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches.filter((p) => p.type === 'REORDER')).toHaveLength(0);
  });

  it('🔴 ③ 대체 후보는 앞 항목 주변에서 찾는다', async () => {
    /*
     * 너무 먼 것이 문제인데 그 자리에서 찾으면 여전히 먼 것들만 나온다. 앞 항목을 중심으로
     * 찾아야 실제로 가까워진다 (FR-RU-083 ③).
     */
    const origin = { x: 128.898632, y: 37.753996 };
    const far = item({ mapX: 129.2, mapY: 37.2, rest: '연중무휴', use: '09:00~18:00' });
    const patches = await proposeReplacements(far, {
      kto: createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV),
      center: origin,
    });
    expect(patches.length).toBeGreaterThan(0);
    // 픽스처는 앞 항목 좌표 기준 위치기반 목록이다 — 그 후보들이 나와야 한다
    for (const p of patches) {
      expect(String((p.payload as { ktoContentId: string }).ktoContentId)).toMatch(/^\d+$/);
    }
  });
});

describe('R04 — 반복 유형 (FR-RU-043)', () => {
  const r04 = (itemIds: unknown): Finding => finding({
    ruleCode: 'R04', severity: 'WARNING', reasonCode: 'CONTENT_IMBALANCE',
    targetItemId: null, evidence: { itemIds, axis: 'lclsSystm2', key: 'VE07', count: 3 },
  });

  it('반복된 것 중 마지막 하나를 뺀다', () => {
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 1, start: '13:00', end: '14:00' });
    const c = item({ day: 2, start: '10:00', end: '11:00' });
    const patches = proposeLocalPatches({
      finding: r04([a.id, b.id, c.id]), items: [a, b, c], holidays: KOREAN_HOLIDAYS,
    });
    expect(patches).toEqual([{ patchId: 'p-1', type: 'REMOVE_ITEM', targetItemId: c.id, payload: {} }]);
  });

  it('🔴 대상 항목이 없어도 진입한다 — 상품 단위 판정이다', () => {
    /*
     * R04 · R09 · R10 은 `targetItemId` 가 null 이다. 대상 항목을 먼저 찾고 없으면 돌아가던
     * 구조라 이 셋은 수정안이 하나도 안 나왔다.
     */
    const a = item(); const b = item();
    expect(r04([a.id, b.id]).targetItemId).toBeNull();
    expect(proposeLocalPatches({ finding: r04([a.id, b.id]), items: [a, b], holidays: KOREAN_HOLIDAYS }))
      .toHaveLength(1);
  });

  it('🔴 순서가 흔들리지 않는다 (NF-MT-001)', () => {
    // 같은 검수가 실행마다 다른 항목을 빼면 안 된다
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 2, start: '09:00', end: '10:00' });
    const forward = proposeLocalPatches({ finding: r04([a.id, b.id]), items: [a, b], holidays: KOREAN_HOLIDAYS });
    const backward = proposeLocalPatches({ finding: r04([b.id, a.id]), items: [b, a], holidays: KOREAN_HOLIDAYS });
    expect(forward).toEqual(backward);
    expect(lastRepeated(r04([b.id, a.id]), [a, b])?.id).toBe(b.id);
  });

  it('🔴 근거가 없으면 아무것도 안 낸다', () => {
    const a = item();
    for (const bad of [undefined, [], [a.id], 'x']) {
      expect(proposeLocalPatches({ finding: r04(bad), items: [a], holidays: KOREAN_HOLIDAYS }), String(bad))
        .toHaveLength(0);
    }
  });
});

describe('R09 — 실내·야외 순서 교체 (FR-RU-093 ②)', () => {
  const MAP = { VE07: 'INDOOR', LS01: 'OUTDOOR' } as const;
  const r09 = (date = '2026-10-22'): Finding => finding({
    ruleCode: 'R09', severity: 'WARNING', reasonCode: 'RAIN_RISK',
    targetItemId: null, evidence: { date, outdoorRatio: 0.8 }, requiresExternal: true,
  });

  const withLcls = (base: AuditItem, lcls2: string): AuditItem => ({ ...base, lclsSystm2: lcls2 });

  it('앞쪽 실내와 뒤쪽 야외를 바꾼다', () => {
    const indoor = withLcls(item({ start: '10:00', end: '11:00' }), 'VE07');
    const outdoor = withLcls(item({ start: '14:00', end: '15:00' }), 'LS01');
    const patches = proposeLocalPatches({
      finding: r09(indoor.date), items: [indoor, outdoor], holidays: KOREAN_HOLIDAYS, indoorOutdoor: MAP,
    });
    expect(patches).toEqual([{
      patchId: 'p-1', type: 'REORDER', targetItemId: indoor.id, payload: { swapWithItemId: outdoor.id },
    }]);
  });

  it('🔴 이미 실내가 뒤면 바꾸지 않는다', () => {
    // 바꿔 봤자 더 나빠진다
    const outdoor = withLcls(item({ start: '10:00', end: '11:00' }), 'LS01');
    const indoor = withLcls(item({ start: '14:00', end: '15:00' }), 'VE07');
    expect(proposeLocalPatches({
      finding: r09(outdoor.date), items: [outdoor, indoor], holidays: KOREAN_HOLIDAYS, indoorOutdoor: MAP,
    })).toHaveLength(0);
  });

  it('🔴 구분을 모르는 중분류는 건드리지 않는다', () => {
    /*
     * 실내인지 야외인지 모르는 것을 옮기면 더 나빠질 수도 있다 (FR-RU-051). 모르는 것을
     * 야외로 쳐 버리면 **실내를 그 뒤로 보내는** 엉뚱한 제안이 나간다.
     */
    const indoor = withLcls(item({ start: '10:00', end: '11:00' }), 'VE07');
    const unknown = withLcls(item({ start: '14:00', end: '15:00' }), 'ZZ99');
    expect(proposeLocalPatches({
      finding: r09(indoor.date), items: [indoor, unknown], holidays: KOREAN_HOLIDAYS, indoorOutdoor: MAP,
    })).toHaveLength(0);

    // 둘 다 모르는 경우도 마찬가지다
    const a = withLcls(item({ start: '10:00', end: '11:00' }), 'ZZ98');
    const b = withLcls(item({ start: '14:00', end: '15:00' }), 'ZZ97');
    expect(proposeLocalPatches({
      finding: r09(a.date), items: [a, b], holidays: KOREAN_HOLIDAYS, indoorOutdoor: MAP,
    })).toHaveLength(0);
  });

  it('🔴 다른 날 항목은 섞지 않는다', () => {
    const indoor = withLcls(item({ day: 1, start: '10:00', end: '11:00' }), 'VE07');
    const outdoor = withLcls(item({ day: 2, start: '14:00', end: '15:00' }), 'LS01');
    expect(proposeLocalPatches({
      finding: r09(indoor.date), items: [indoor, outdoor], holidays: KOREAN_HOLIDAYS, indoorOutdoor: MAP,
    })).toHaveLength(0);
  });
});

describe('넣을 자리 계산 (R09 ① · R10 · FR-RU-103)', () => {
  const r10 = (missing: unknown): Finding => finding({
    ruleCode: 'R10', severity: 'WARNING', reasonCode: 'TARGET_MISMATCH',
    targetItemId: null, evidence: { missingLcls2: missing },
  });

  it('가장 넉넉한 빈 구간에 앞뒤 여유를 두고 자리를 잡는다', () => {
    const a = item({ start: '10:00', end: '11:00' });
    const b = item({ start: '16:00', end: '17:00' });
    const plan = planInsertion(r10(['VE07']), [a, b], {}, 90);

    expect(plan?.slot.afterItemId).toBe(a.id);
    expect(plan?.slot.startTime).toBe('11:30');
    expect(plan?.slot.endTime).toBe('13:00');
    expect(plan?.wantLcls2).toEqual(['VE07']);
  });

  it('🔴 결손 유형을 모르면 자리를 잡지 않는다', () => {
    // 무엇을 넣을지 모르는 채로 자리만 비워 두면 제안이 아니다 (FR-RU-051)
    const a = item({ start: '10:00', end: '11:00' });
    const b = item({ start: '16:00', end: '17:00' });
    for (const bad of [undefined, [], 'x']) {
      expect(planInsertion(r10(bad), [a, b], {}, 90), String(bad)).toBeNull();
    }
  });

  it('🔴 소요시간은 되는데 여유가 모자라면 잡지 않는다', () => {
    /*
     * 앞뒤 여유까지 들어가야 자리다. 소요시간만 보고 끼우면 앞뒤 항목에 맞붙어, 반영 후
     * 재검수에서 「이동에 N분이 걸리는데 배정된 시간은 0분」 오류가 난다 (R08).
     */
    const a = item({ start: '10:00', end: '11:00' });
    // 마지막 일정 뒤는 곧바로 입실이라 자리가 아니다. 사이 공백만 남긴다
    const checkIn = item({ start: '15:30', end: null, type: 'LODGING' });
    // 120분 틈. 소요 90분은 들어가지만 앞뒤 30분씩(총 150분)은 못 들어간다
    const tight = item({ start: '13:00', end: '14:00' });
    expect(planInsertion(r10(['VE07']), [a, tight, checkIn], {}, 90)).toBeNull();

    const roomy = item({ start: '14:00', end: '15:00' });
    expect(planInsertion(r10(['VE07']), [a, roomy, checkIn], {}, 90)).not.toBeNull();
  });

  it('🔴 사이 공백이 다 좁으면 마지막 일정 뒤를 쓴다 (#579)', () => {
    /*
     * 제보된 2박 3일의 모양이다 — 사이 공백이 30 ~ 60분뿐이라 자리가 하나도 안 나왔고
     * R10 이 수정안 없이 떴다. 1 · 2일차는 입실이 바로 뒤라 막히고 3일차 뒤가 비어 있다.
     */
    const day1 = [
      item({ day: 1, start: '10:00', end: '11:30' }), item({ day: 1, start: '12:30', end: '13:30', type: 'MEAL' }),
      item({ day: 1, start: '14:00', end: '16:00' }), item({ day: 1, start: '17:00', end: null, type: 'LODGING' }),
    ];
    const day3 = [
      item({ day: 3, start: '10:00', end: '11:30' }), item({ day: 3, start: '12:00', end: '13:30', type: 'MEAL' }),
    ];
    const last = item({ day: 3, start: '14:00', end: '15:30' });

    const plan = planInsertion(r10(['EX02']), [...day1, ...day3, last], {}, 90);
    expect(plan?.slot).toEqual({ dayNo: 3, afterItemId: last.id, startTime: '16:00', endTime: '17:30' });
    // 낮 자리도 늦은 오후다. 17:00 에 닫는 곳이 들어가 차단이 났다 (#988)
    expect(plan?.verifyOpen).toBe(true);

    // 입실이 마지막 일정 뒤를 막는다. 16:00 ~ 17:00 은 60분이라 150분이 안 들어간다
    expect(planInsertion(r10(['EX02']), day1, {}, 90)).toBeNull();
  });

  it('🔴 다른 자리가 채운 중분류는 빼고, 남은 것이 없으면 자리를 잡지 않는다 (#589)', () => {
    /*
     * 야간 자리를 먼저 잡는다. 카페가 결손일 때 낮 자리가 먼저 가져가면 18:00 에 들어가
     * 「19:00 이후 없음」 이 남는다. 야간이 카페를 채웠으면 낮 자리는 나머지 결손만 맡는다.
     */
    const a = item({ start: '10:00', end: '11:00' });
    const b = item({ start: '16:00', end: '17:00' });
    expect(planInsertion(r10(['EX02', 'FD05']), [a, b], {}, 90, new Set(['FD05']))?.wantLcls2).toEqual(['EX02']);
    // 비면 「아무 중분류나」 로 읽힌다. 그렇게 넘기지 않고 자리를 접는다
    expect(planInsertion(r10(['FD05']), [a, b], {}, 90, new Set(['FD05']))).toBeNull();
  });

  it('🔴 비 판정을 못 한 날에는 실내 관광지를 넣자고 하지 않는다', () => {
    // 예보를 못 받아 확인 불가로 남은 R09 다. 판정하지 않은 것을 고치라고 할 수 없다 (FR-RU-051)
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 1, start: '16:00', end: '17:00' });
    const unverified = finding({
      ruleCode: 'R09', severity: 'UNVERIFIED', reasonCode: 'NOT_FOUND', targetItemId: null,
      evidence: { date: a.date, unverified: true },
    });
    expect(planInsertion(unverified, [a, b], { VE07: 'INDOOR' }, 90)).toBeNull();
  });

  it('🔴 R09 는 그 날 안에서만, 실내 중분류만 채운다', () => {
    const a = item({ day: 1, start: '10:00', end: '11:00' });
    const b = item({ day: 1, start: '16:00', end: '17:00' });
    const other = item({ day: 2, start: '10:00', end: '11:00' });
    const r09 = finding({
      ruleCode: 'R09', reasonCode: 'RAIN_RISK', targetItemId: null,
      evidence: { date: a.date }, requiresExternal: true,
    });
    const plan = planInsertion(r09, [a, b, other], { VE07: 'INDOOR', LS01: 'OUTDOOR' }, 90);
    expect(plan?.wantLcls2).toEqual(['VE07']);
    expect(plan?.slot.dayNo).toBe(1);
  });
});

describe('야간 자리 계산 (R10 · FR-RU-101 · 103 · #579)', () => {
  const r10 = (evidence: Record<string, unknown>): Finding => finding({
    ruleCode: 'R10', severity: 'WARNING', reasonCode: 'TARGET_MISMATCH', targetItemId: null,
    evidence: { expectedLcls2: ['EX02', 'FD05', 'VE01'], missingLcls2: ['EX02'], expectsNight: true, hasNight: false, ...evidence },
  });

  it('숙박하는 첫 날 19:00 에 숙소 근처로 잡는다', () => {
    const sight = item({ day: 1, start: '14:00', end: '16:00' });
    const hotel = item({ day: 1, start: '17:00', end: null, type: 'LODGING', mapX: 128.9, mapY: 37.8 });
    const lastDay = item({ day: 2, start: '10:00', end: '11:30' });

    const plan = planNightInsertion(r10({}), [lastDay, sight, hotel], new Set(), 90);
    expect(plan?.slot).toEqual({ dayNo: 1, afterItemId: hotel.id, startTime: '19:00', endTime: '20:30' });
    expect(plan?.anchor.id).toBe(hotel.id);
    // 그 시각에 여는 것이 확인된 곳만 넣는다
    expect(plan?.verifyOpen).toBe(true);
    // 낮 자리가 없으면 결손 중분류부터 찾는다
    expect(plan?.wantLcls2).toEqual(['EX02', 'FD05', 'VE01']);
    // 낮 자리가 결손을 이미 채우면 나머지 기대 유형부터다
    expect(planNightInsertion(r10({}), [lastDay, sight, hotel], new Set(['EX02']), 90)?.wantLcls2)
      .toEqual(['FD05', 'VE01', 'EX02']);
  });

  it('🔴 낮 자리가 못 채운 결손 중분류가 나머지 기대 유형보다 먼저다 (#584)', () => {
    /*
     * 공예체험 · 카페가 둘 다 결손이고 낮 자리는 공예체험 하나만 채운다. 카페가 남았는데 나머지
     * 유형(랜드마크)부터 찾아서 숙소 옆 「강문해변화장실」 을 19:00 일정으로 냈다. 카페를 넣으면
     * 「카페 없음」 과 「19:00 이후 없음」 이 같이 풀린다.
     */
    const items = [item({ day: 1, start: '14:00', end: '16:00' }), item({ day: 1, start: '17:00', end: null, type: 'LODGING' })];
    const both = r10({ missingLcls2: ['EX02', 'FD05'] });
    expect(planNightInsertion(both, items, new Set(['EX02']), 90)?.wantLcls2).toEqual(['FD05', 'VE01', 'EX02']);
  });

  it('🔴 같은 묶음 안에서는 음식 분류부터 찾는다 — 야간 자리에 돌아오는 조회는 한두 콜이다 (#592)', () => {
    /*
     * 운영에서 다른 finding 이 위치기반 1콜을 먼저 써서 야간 자리에 1콜만 남았다. 그 한 콜을
     * 기대 프로파일 순서대로 공예체험에 썼고, 찾은 곳은 이용시간이 「체험에 따라 상이함」 이라
     * 떨어졌다. 카페를 먼저 찾았으면 19:00 수정안이 나왔다.
     */
    const items = [item({ day: 1, start: '14:00', end: '16:00' }), item({ day: 1, start: '17:00', end: null, type: 'LODGING' })];
    const both = r10({ missingLcls2: ['EX02', 'FD05'] });
    expect(planNightInsertion(both, items, new Set(), 90)?.wantLcls2).toEqual(['FD05', 'EX02', 'VE01']);
    // 결손이 아닌 나머지 묶음도 같다. 결손 묶음이 여전히 먼저다
    const craftOnly = r10({ expectedLcls2: ['EX02', 'VE01', 'FD01'], missingLcls2: ['EX02'] });
    expect(planNightInsertion(craftOnly, items, new Set(), 90)?.wantLcls2).toEqual(['EX02', 'FD01', 'VE01']);
  });

  it('🔴 야간 결손이 아니면 잡지 않는다', () => {
    const items = [item({ day: 1, start: '14:00', end: '16:00' })];
    for (const evidence of [{ expectsNight: false }, { hasNight: true }, { expectedLcls2: [] }, { expectedLcls2: undefined }]) {
      expect(planNightInsertion(r10(evidence), items, new Set(), 90), JSON.stringify(evidence)).toBeNull();
    }
    // R10 이 아닌 판정에는 야간 자리가 없다
    expect(planNightInsertion(finding({ ruleCode: 'R04', evidence: r10({}).evidence }), items, new Set(), 90)).toBeNull();
  });

  it('🔴 앞 일정이 늦게 끝나면 여유를 두고, 하루 끝을 넘기면 다른 날을 본다', () => {
    // 18:00 ~ 19:30 은 19:00 전에 시작해 야간 일정으로 안 세지만 자리는 막는다
    const late = item({ day: 1, start: '18:00', end: '19:30' });
    const hotel1 = item({ day: 1, start: '17:00', end: null, type: 'LODGING' });
    expect(planNightInsertion(r10({}), [late, hotel1], new Set(), 60)?.slot)
      .toMatchObject({ dayNo: 1, startTime: '20:00', endTime: '21:00' });

    // 90분은 21:00 을 넘긴다 — 그 날은 접고 다음 날로 간다
    const free = item({ day: 2, start: '10:00', end: '11:00' });
    expect(planNightInsertion(r10({}), [late, hotel1, free], new Set(), 90)?.slot)
      .toMatchObject({ dayNo: 2, startTime: '19:00' });
  });
});

describe('넣을 관광지 조회 (FR-RU-103 · #579)', () => {
  const kto = () => createKtoClient(new InMemoryApiCallLogger(), FIXTURE_ENV);
  const SLOT = { dayNo: 1, afterItemId: 1, startTime: '19:00', endTime: '20:30' };
  const idsOf = (patches: readonly { payload: unknown }[]): string[] =>
    patches.map((p) => (p.payload as { content: { ktoContentId: string } }).content.ktoContentId);

  it('🔴 결손 중분류로 좁혀 부른다 — 분류 없는 목록에는 찾는 유형이 없다', async () => {
    /*
     * 분류 없이 받은 30건은 가까운 식당 · 숙박으로 찬다. 실호출(주문진 기준)에서 `FD01` 21 ·
     * `AC03` 4 · `AC04` 2 였고 `EX02` 는 0건이었다. 좁히면 반경 20km 에 1건이 나온다.
     * 픽스처도 같다 — `06`(분류 없음)에는 EX02 가 없고 `29_..._EX_EX02` 에 있다.
     */
    const seen: unknown[] = [];
    const real = kto();
    const spy = { ...real, locationBasedList: async (p: Record<string, unknown>) => { seen.push(p); return real.locationBasedList(p as never); } };

    const found = await proposeInsertions(item({}), SLOT, { kto: spy as never, wantLcls2: ['EX02'] });
    expect(seen[0]).toMatchObject({ lclsSystm1: 'EX', lclsSystm2: 'EX02' });
    expect(idsOf(found.patches)).toEqual(['2925502']);
    expect(found.listCalls).toBe(1);
  });

  it('🔴 R09 ① 은 실내여도 식당 · 숙소를 넣지 않는다 — 관광 유형(12 · 14 · 28)만 (FR-RU-094 · #961)', async () => {
    const near = (id: string, type: string, lcls2: string, dist: string): Record<string, string> =>
      ({ contentid: id, contenttypeid: type, lclsSystm2: lcls2, mapx: '128.9', mapy: '37.8', dist });
    const stub = {
      locationBasedList: async () => ({ items: [
        near('restaurant', '39', 'FD01', '50'), near('hostel', '32', 'AC06', '80'), near('museum', '14', 'VE07', '300'),
      ], totalCount: 3 }),
    } as never;
    // 실내 중분류는 넷이라 분류 없이 한 번 받아 거른다 — 매핑표는 식당 · 숙소도 실내로 본다
    const found = await proposeInsertions(item({}), SLOT, { kto: stub, wantLcls2: ['FD01', 'AC06', 'VE07', 'SH01'], sightOnly: true });
    expect(idsOf(found.patches)).toEqual(['museum']);
  });

  it('🔴 목록 조회 수를 넘기지 않고, 채워지면 더 부르지 않는다', async () => {
    const one = await proposeInsertions(item({}), SLOT, { kto: kto(), wantLcls2: ['EX02', 'FD05'], maxListCalls: 1 });
    expect(one.listCalls).toBe(1);

    // EX02 는 1건뿐이라 둘째 분류까지 간다. 둘이 차면 셋째는 안 부른다
    const two = await proposeInsertions(item({}), SLOT, { kto: kto(), wantLcls2: ['EX02', 'FD05', 'VE01'], maxListCalls: 3 });
    expect(two.listCalls).toBe(2);
    expect(two.patches).toHaveLength(2);
  });

  it('🔴 야간 자리에는 그 시각에 여는 것이 확인된 곳만 넣는다', async () => {
    /*
     * 가까운 순으로 3532680(12:00~18:00) · 2891773(11:00~20:00, 주문 마감 19:30) · 3537206
     * (12:00~20:00). 19:00 자리에 첫째는 닫혀 있다. 카페 체류 60분으로 당긴 19:00~20:00 이라
     * 둘째가 들어간다 — 90분 그대로면 20:30 이라 둘째 · 셋째도 떨어진다.
     */
    const asked: string[] = [];
    const verify = (date: string) => async (c: ReplaceContentPayload, slot: { dayNo: number; startTime: string; endTime: string }) => {
      asked.push(`${c.ktoContentId}@${slot.endTime}`);
      return opensDuring({ kto: kto(), candidate: c, date, slot, holidays: KOREAN_HOLIDAYS, settings: DEFAULT_AUDIT_SETTINGS });
    };

    // 2026-11-06 은 금요일
    const friday = await proposeInsertions(item({}), SLOT, {
      kto: kto(), wantLcls2: ['FD05'], limit: 1, maxVerifications: 3,
      verify: verify('2026-11-06'), dwellOf: () => 60,
    });
    expect(asked).toEqual(['3532680@20:00', '2891773@20:00']);
    expect(friday.patches[0]?.payload).toMatchObject({ startTime: '19:00', endTime: '20:00', content: { ktoContentId: '2891773' } });
    expect(friday.verifications).toBe(2);

    // 2891773 은 매주 수요일 휴무다. 11-04(수)에는 셋째로 넘어간다
    const wednesday = await proposeInsertions(item({}), SLOT, {
      kto: kto(), wantLcls2: ['FD05'], limit: 1, maxVerifications: 3,
      verify: verify('2026-11-04'), dwellOf: () => 60,
    });
    expect(idsOf(wednesday.patches)).toEqual(['3537206']);

    // 물어볼 수 있는 횟수를 다 쓰면 내지 않는다. 확인 못 한 곳을 끼워 넣지 않는다
    const capped = await proposeInsertions(item({}), SLOT, {
      kto: kto(), wantLcls2: ['FD05'], limit: 1, maxVerifications: 1,
      verify: verify('2026-11-06'), dwellOf: () => 60,
    });
    expect(capped.patches).toHaveLength(0);
  });

  it('🔴 화장실은 방문 일정으로 내지 않는다 (#584)', async () => {
    /*
     * 공사가 `강문해변화장실`(3547899)을 랜드마크관광으로 분류해 두었다. 분류로는 못 거르고
     * 상시 개방이라 운영시간 확인도 통과한다. 실호출로 뜬 VE01 스냅샷에 그대로 들어 있다.
     */
    const found = await proposeInsertions(item({}), SLOT, { kto: kto(), wantLcls2: ['VE01'] });
    expect(idsOf(found.patches)).toEqual(['2753136']);
  });

  it('🔴 운영시간을 못 읽는 곳 · R01 대상이 아닌 유형은 야간 후보가 아니다', async () => {
    const candidate = (ktoContentId: string, contentTypeId: 12 | 15): ReplaceContentPayload => ({
      ktoContentId, contentTypeId, lclsSystm2: null, mapx: null, mapy: null, distanceMeters: 0, parseConfidence: null,
    });
    const check = (c: ReplaceContentPayload) => opensDuring({
      kto: kto(), candidate: c, date: '2026-11-06', slot: SLOT, holidays: KOREAN_HOLIDAYS, settings: DEFAULT_AUDIT_SETTINGS,
    });
    // 2925502 — 이용시간 원문이 「체험에 따라 상이함(전화 문의)」. 모르는 곳을 밤 일정으로 권하지 않는다
    expect(await check(candidate('2925502', 12))).toBe(false);
    // 축제는 R01 이 아무 말도 안 한다. 그게 「연다」는 뜻이 아니다
    expect(await check(candidate('695592', 15))).toBe(false);
  });
});

describe('R07 — 식사가 아예 없을 때 (FR-RU-073)', () => {
  const r07 = (dayNo: number): Finding => finding({
    ruleCode: 'R07', severity: 'WARNING', reasonCode: 'MEAL_REST_MISSING',
    // 식사가 없으니 지목할 항목도 없다
    targetItemId: null, evidence: { dayNo, span: { from: '10:00', to: '18:00', minutes: 480 } },
  });

  it('🔴 지목할 항목이 없어도 공백에 식사를 넣는다', () => {
    /*
     * `MEAL_TIME_SHORT` 는 짧은 식사 항목을 지목하지만 `MEAL_REST_MISSING` 은 지목할 것이
     * 없어 `targetItemId` 가 null 이다. 대상 항목을 먼저 찾는 자리에 두면 **정작 넣어 줘야
     * 할 때만** 수정안이 사라진다.
     */
    const a = item({ day: 1, start: '10:00', end: '11:30' });
    const b = item({ day: 1, start: '12:30', end: '15:00' });
    const patches = proposeLocalPatches({
      finding: r07(1), items: [a, b], holidays: KOREAN_HOLIDAYS,
    });

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ type: 'INSERT_ITEM' });
    expect(patches[0]?.payload).toMatchObject({ dayNo: 1, startTime: '11:30', itemType: 'MEAL' });
  });

  it('공백이 모자라면 제안하지 않는다', () => {
    // 넣자마자 시간 중복이 날 수정안을 낼 수는 없다
    const a = item({ day: 1, start: '10:00', end: '11:30' });
    const b = item({ day: 1, start: '12:00', end: '15:00' });
    expect(proposeLocalPatches({ finding: r07(1), items: [a, b], holidays: KOREAN_HOLIDAYS }))
      .toHaveLength(0);
  });
});

describe('R03 수정안의 이동 여유 (#554)', () => {
  function proposals(a: AuditItem, b: AuditItem, seconds: number) {
    return proposeLocalPatches({
      finding: finding({ ruleCode: 'R03', targetItemId: a.id, targetItemId2: b.id }),
      items: [a,b], holidays: KOREAN_HOLIDAYS,
      travelTimes: new Map([[`${a.id}-${b.id}`, {ok:true, durationSeconds:seconds, distanceMeters:2000, futureBased:true}]]),
    });
  }
  it('미루기와 단축 모두 조회한 이동시간을 확보한다', () => {
    const a = item({start:'10:00',end:'11:30'});
    const b = item({start:'11:00',end:'12:30'});
    const patches = proposals(a,b,300);
    expect(patches.map(p=>p.payload)).toEqual([
      {newStartTime:'12:00',newEndTime:'13:30'}, {newEndTime:'10:55'},
    ]);
  });
  it('초 단위 이동시간을 내림하지 않는다', () => {
    const a = item({start:'10:00',end:'11:30'});
    const b = item({start:'11:00',end:'12:30'});
    expect(proposals(a,b,301)[1]?.payload).toEqual({newEndTime:'10:54'});
  });
  it('앞 일정이 0분 이하로 줄어드는 안은 제외한다', () => {
    const a = item({start:'11:00',end:'11:30'});
    const b = item({start:'11:00',end:'12:30'});
    expect(proposals(a,b,300)).toHaveLength(1);
    expect(proposals(a,b,300)[0]?.targetItemId).toBe(b.id);
  });
  it('뒤 일정이 자정을 넘는 안은 제외한다', () => {
    const a = item({start:'22:00',end:'23:30'});
    const b = item({start:'23:00',end:'23:50'});
    const patches = proposals(a,b,300);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.payload).toEqual({newEndTime:'22:55'});
  });
});

describe('R02 — 여행일에 열리는 같은 지역 행사로 교체 (FR-RU-022 ① · #880)', () => {
  // item() 1일차 = 2026-10-22
  const festival = (id: string, start: string, end: string, x = 128.90, y = 37.80) =>
    ({ contentid: id, contenttypeid: '15', eventstartdate: start, eventenddate: end, mapx: String(x), mapy: String(y), lclsSystm2: 'EV01' });
  const stub = (items: Record<string, unknown>[]) => {
    const calls: Record<string, unknown>[] = [];
    return {
      calls,
      kto: { searchFestival: async (p: Record<string, unknown>) => { calls.push(p); return { items, totalCount: items.length }; } } as never,
    };
  };

  it('🔴 여행일이 기간 안인 행사만, 가까운 순으로 낸다 — 끝났거나 아직 안 한 행사는 빼고', async () => {
    const target = item({ day: 1, contentId: 'old-fest', mapX: 128.90, mapY: 37.80 });
    const { kto, calls } = stub([
      festival('far', '20261020', '20261025', 129.10, 37.90),
      festival('near', '20261022', '20261022', 128.901, 37.801),
      festival('ended', '20261001', '20261021'),
      festival('later', '20261023', '20261030'),
    ]);
    const { patches } = await proposeEventReplacements(target, { kto, region: { regnCd: '51', signguCd: '150' }, exclude: new Set() });
    expect(patches.map((p) => (p.payload as ReplaceContentPayload).ktoContentId)).toEqual(['near', 'far']);
    expect(patches.every((p) => p.type === 'REPLACE_CONTENT' && (p.payload as ReplaceContentPayload).contentTypeId === 15)).toBe(true);
    expect(calls[0]).toMatchObject({ eventStartDate: '20261022', lDongRegnCd: '51', lDongSignguCd: '150' });
  });

  it('일정에 이미 있는 행사 · 좌표 없는 행사는 빼고, 대상 좌표나 지역을 모르면 부르지 않는다', async () => {
    const target = item({ day: 1, mapX: 128.90, mapY: 37.80 });
    const { kto } = stub([festival('dup', '20261020', '20261025'), { ...festival('nocoord', '20261020', '20261025'), mapx: '' }]);
    expect((await proposeEventReplacements(target, { kto, region: { regnCd: '51', signguCd: null }, exclude: new Set(['dup']) })).patches).toEqual([]);

    const none = stub([]);
    const noCoord = item({ day: 1, mapX: null, mapY: null });
    expect(await proposeEventReplacements(noCoord, { kto: none.kto, region: { regnCd: '51', signguCd: null }, exclude: new Set() }))
      .toEqual({ patches: [], called: false });
    expect(await proposeEventReplacements(target, { kto: none.kto, region: { regnCd: null, signguCd: null }, exclude: new Set() }))
      .toEqual({ patches: [], called: false });
    expect(none.calls).toEqual([]);
  });
});

describe('R09 ③ — 실내 관광지로 바꾸기 (FR-RU-094 · #880)', () => {
  it('🔴 실내 중분류의 관광 유형만 후보가 된다 — 유형은 대상과 맞추지 않는다', async () => {
    const target = item({ day: 1, mapX: 128.9, mapY: 37.8 });
    const asked: Record<string, unknown>[] = [];
    const kto = {
      locationBasedList: async (p: Record<string, unknown>) => {
        asked.push(p);
        return { items: [
          { contentid: 'beach', contenttypeid: '12', lclsSystm2: 'NA02', mapx: '128.9', mapy: '37.8', dist: '100' },
          { contentid: 'museum', contenttypeid: '14', lclsSystm2: 'VE07', mapx: '128.9', mapy: '37.8', dist: '300' },
          { contentid: 'mart', contenttypeid: '38', lclsSystm2: 'SH01', mapx: '128.9', mapy: '37.8', dist: '50' },
        ], totalCount: 3 };
      },
    } as never;
    const patches = await proposeReplacements(target, { kto, indoorLcls2: new Set(['VE07', 'SH01']), limit: 1 });
    expect(patches.map((p) => (p.payload as ReplaceContentPayload).ktoContentId)).toEqual(['museum']);
    expect(asked[0]).not.toHaveProperty('contentTypeId');
  });

  it('비 오는 날의 가장 이른 야외 일정을 바꿀 대상으로 고른다', () => {
    const settings = { r09IndoorOutdoor: { NA02: 'OUTDOOR', VE07: 'INDOOR' } } as never;
    const morning = { ...item({ day: 1, start: '09:00' }), lclsSystm2: 'NA02' };
    const noon = { ...item({ day: 1, start: '12:00' }), lclsSystm2: 'NA02' };
    const museum = { ...item({ day: 1, start: '08:00' }), lclsSystm2: 'VE07' };
    const other = { ...item({ day: 2, start: '08:00' }), lclsSystm2: 'NA02' };
    const got = rainyOutdoorTarget({ evidence: { date: morning.date } }, { items: [noon, museum, other, morning], settings });
    expect(got?.id).toBe(morning.id);
  });
});

describe('직접 정한 곳도 시간을 차지한다 — 수정안이 그 시간에 넣지 않는다 (#941)', () => {
  // 걷기 길 · 집결지. 규칙은 이 줄을 보지 않는다(FR-IN-025) — 수정안이 겹쳐 넣으면 재검수도 못 잡는다
  const excluded = (s: Spec): AuditItem => ({
    ...item(s), matchStatus: 'EXCLUDED', content: null, mapX: null, mapY: null,
  });

  it('🔴 상품 구성 낮 자리는 걷기 길이 끝난 뒤다 — 조회 기준은 좌표 있는 앞 줄이다', () => {
    const a = item({ start: '09:00', end: '10:00' });
    const b = item({ start: '12:00', end: '13:00' });
    const walk = excluded({ start: '13:00', end: '17:00' });
    const r10 = finding({ ruleCode: 'R10', severity: 'WARNING', reasonCode: 'TARGET_MISMATCH', targetItemId: null, evidence: { missingLcls2: ['EX02'] } });

    // 10:00 ~ 12:00 은 120분이라 여유까지 150분이 안 들어간다. 13:00 뒤는 걷기 길이 17:00 까지다
    const plan = planInsertion(r10, [a, b], {}, 90, new Set(), [a, b, walk]);
    expect(plan?.slot).toEqual({ dayNo: 1, afterItemId: walk.id, startTime: '17:30', endTime: '19:00' });
    expect(plan?.anchor.id).toBe(b.id);
  });

  it('🔴 야간 자리는 그 날 마지막 직접 정한 곳 뒤에 여유를 두고 잡는다', () => {
    const sight = item({ day: 1, start: '15:00', end: '16:00' });
    const hotel = item({ day: 1, start: '17:00', end: null, type: 'LODGING', mapX: 128.9, mapY: 37.8 });
    const walk = excluded({ day: 1, start: '18:00', end: '19:10' });
    const r10 = finding({
      ruleCode: 'R10', severity: 'WARNING', reasonCode: 'TARGET_MISMATCH', targetItemId: null,
      evidence: { expectedLcls2: ['FD05'], missingLcls2: [], expectsNight: true, hasNight: false },
    });
    const plan = planNightInsertion(r10, [sight, hotel], new Set(), 60, [sight, hotel, walk]);
    expect(plan?.slot).toEqual({ dayNo: 1, afterItemId: walk.id, startTime: '19:40', endTime: '20:40' });
    expect(plan?.anchor.id).toBe(hotel.id);
  });

  it('🔴 식사는 걷기 길이 차지한 공백에 넣지 않는다', () => {
    const a = item({ start: '09:00', end: '11:00' });
    const walk = excluded({ start: '11:00', end: '13:00' });
    const b = item({ start: '15:00', end: '16:00' });
    const [p] = proposeLocalPatches({
      finding: finding({ ruleCode: 'R07', reasonCode: 'MEAL_REST_MISSING', targetItemId: a.id, evidence: { dayNo: 1 } }),
      items: [a, b], occupied: [a, walk, b], holidays: KOREAN_HOLIDAYS,
    });
    expect(p?.payload).toMatchObject({ afterItemId: walk.id, startTime: '13:00', endTime: '14:00', itemType: 'MEAL' });
  });

  it('🔴 휴무라 다른 날로 옮길 때 그 날 직접 정한 곳의 시간은 빈 자리가 아니다', () => {
    // item() 의 1일차는 10/22(목)
    const target = item({ day: 1, start: '10:00', end: '11:00', rest: '매주 목요일', use: '09:00~18:00' });
    const walk = excluded({ day: 2, start: '09:00', end: '12:00' });
    const lunch = item({ day: 2, start: '12:30', end: '13:30', type: 'MEAL' });
    const [p] = proposeLocalPatches({
      finding: finding({ targetItemId: target.id }), items: [target, lunch], occupied: [target, walk, lunch], holidays: KOREAN_HOLIDAYS,
    });
    // 걷기 길 뒤 12:00 ~ 12:30 은 좁고, 점심 뒤 14:00 이 첫 자리다
    expect(p).toMatchObject({ type: 'TIME_SHIFT', payload: { newDayNo: 2, newStartTime: '14:00', newEndTime: '15:00' } });
  });

  it('🔴 뒤 일정을 미는 안이 직접 정한 곳과 새로 겹치면 내지 않는다 — 남은 안의 번호는 다시 매긴다', () => {
    const from = item({ start: '10:00', end: '11:00', mapX: 128.90, mapY: 37.79 });
    const to = item({ start: '11:00', end: '12:00', mapX: 129.00, mapY: 37.79 });
    const closer = item({ start: '15:00', end: '16:00', mapX: 128.905, mapY: 37.79 });
    const walk = excluded({ start: '12:15', end: '14:00' });
    const patches = proposeLocalPatches({
      finding: finding({ ruleCode: 'R08', severity: 'ERROR', reasonCode: 'TRAVEL_TIME_SHORT', targetItemId: from.id, targetItemId2: to.id, evidence: { shortfallMinutes: 20 } }),
      items: [from, to, closer], occupied: [from, to, closer, walk], holidays: KOREAN_HOLIDAYS,
    });
    // 11:30 ~ 12:30 으로 밀면 걷기 길(12:15 ~)과 겹친다. 순서 교체만 남는다
    expect(patches.map((p) => [p.patchId, p.type])).toEqual([['p-1', 'REORDER']]);
  });

  it('직접 정한 곳이 없으면 전과 같다 — occupied 를 안 주면 items 다', () => {
    const a = item({ start: '10:00', end: '11:00' });
    const b = item({ start: '16:00', end: '17:00' });
    const r10 = finding({ ruleCode: 'R10', severity: 'WARNING', reasonCode: 'TARGET_MISMATCH', targetItemId: null, evidence: { missingLcls2: ['VE07'] } });
    expect(planInsertion(r10, [a, b], {}, 90)?.slot).toEqual(planInsertion(r10, [a, b], {}, 90, new Set(), [a, b])?.slot);
  });
});
