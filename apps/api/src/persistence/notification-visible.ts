import { NEARBY_DAYS } from '../batch/impact-finder';

/**
 * 지금 보여 줄 알림인가. 알림 목록 · 헤더 배지 · 상품 목록 건수 · 레이더 요약 · 변경 내역이 같이 쓴다 —
 * 한 곳만 고치면 배지는 0 인데 목록에 카드가 남는 식으로 어긋난다. 별칭은 `n`(notification) · `p`(product).
 *
 * ① 여행이 끝나지 않은 상품의 알림만 (FR-MO-018 · #804).
 * ② 알림을 건 근거가 **지금 출발일에도** 맞는 것만 (#1000). 조건 2 는 「여행일이 감지일 ±7일 이내」
 *    (FR-MO-032), 조건 3 은 「행사 기간이 여행일과 겹친다」(FR-MO-030 ③) 를 그때의 출발일로 판정했다.
 *    출발일을 옮기면 근거가 사라진다 — 2026-12-04 심사 계정 상품을 3월로 옮기자 10 ~ 11월에 쌓인
 *    「출발일이 가까워 알려 드립니다」 가 4개월 뒤 출발 상품 다섯에 1,641건 떴다.
 *    감지일은 배치가 알림을 넣은 날(KST)이다 — `matchByRegion(…, today)`.
 *
 * 행사 기간을 남기지 않은 옛 조건 3 알림(#703 전)은 판정하지 않고 둔다. 모르는 것을 근거로 숨기지 않는다.
 * 날짜 모양이 아닌 값도 같다(형 변환이 실패해 목록 전체가 500 이 되지 않게 CASE 로 먼저 거른다).
 * 행은 지우지 않는다 — 출발일을 되돌리면 다시 보인다. 표출 중단 판정(`hiddenContentIds`)은 이걸 쓰지 않는다.
 */
export const VISIBLE_NOTIFICATION = `(
  p.start_date + p.nights >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul')::date
  AND NOT (
    (n.match_condition = 2
      AND (n.created_at AT TIME ZONE 'Asia/Seoul')::date
          NOT BETWEEN p.start_date - ${String(NEARBY_DAYS)} AND p.start_date + p.nights + ${String(NEARBY_DAYS)})
    OR (n.match_condition = 3
      AND CASE WHEN n.body->'eventPeriod'->>'start' ~ '^\\d{4}-\\d{2}-\\d{2}$'
                AND n.body->'eventPeriod'->>'end' ~ '^\\d{4}-\\d{2}-\\d{2}$'
               THEN (n.body->'eventPeriod'->>'end')::date < p.start_date
                 OR (n.body->'eventPeriod'->>'start')::date > p.start_date + p.nights
               ELSE FALSE END)
  )
)`;
