import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotificationService } from './notification.service';
import { RadarService } from './radar.service';
import { ProductRepository } from '../product/product.repository';

const url = process.env.TEST_DATABASE_URL;
if (!url && process.env.REQUIRE_DB_TESTS === '1') throw new Error('TEST_DATABASE_URL required');
let sequence = 0;

/**
 * 알림을 건 근거가 지금 출발일에도 맞는가 (#1000).
 *
 * 2026-12-04 심사 계정 상품을 3월로 옮기자 10 ~ 11월에 쌓인 조건 2 「출발일이 가까워 알려 드립니다」
 * 1,641건이 4개월 뒤 출발 상품에 다시 떴다. 조건 2 는 「여행일이 감지일 ±7일 이내」(FR-MO-032),
 * 조건 3 은 「행사 기간이 여행일과 겹친다」 를 그때의 출발일로 판정했다.
 */
describe.skipIf(!url)('출발일을 옮긴 상품의 옛 알림 — 실 DB', () => {
  let pool: Pool;
  let account: number;
  let notifications: NotificationService;
  let radar: RadarService;
  let products: ProductRepository;
  const filter = { unreadOnly: false, includeDismissed: false, page: 0, size: 50 };

  beforeAll(() => {
    pool = new Pool({ connectionString: url });
    notifications = new NotificationService(pool);
    radar = new RadarService(pool);
    products = new ProductRepository(pool);
  });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO account(email,password_hash) VALUES ($1,'x') RETURNING id`,
      [`dates-${process.pid}-${sequence++}@example.com`],
    );
    account = Number(r.rows[0]?.id);
  });
  afterEach(async () => { await pool.query('DELETE FROM account WHERE id=$1', [account]); });

  /** 오늘(KST)에서 `offset` 일 뒤 출발 */
  async function product(offset: number, nights: number): Promise<number> {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO product(account_id,name,ldong_regn_cd,ldong_signgu_cd,start_date,nights,transport,planned_at)
       VALUES ($1,'강릉','51','150',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul')::date + $2::int,$3,'CAR',now())
       RETURNING id`,
      [account, offset, nights],
    );
    return Number(r.rows[0]?.id);
  }

  /** 알림 하나. `createdDaysAgo` 는 배치가 넣은 날(KST 정오)을 오늘에서 며칠 전으로 둔다 */
  async function notify(productId: number, condition: number, body: object = {}, createdDaysAgo = 0): Promise<void> {
    await pool.query(
      `INSERT INTO notification(product_id,kind,match_condition,kto_content_id,change_key,body,created_at)
       VALUES ($1,'RISK',$2,$3,$4,$5::jsonb,
               (((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul')::date - $6::int) + time '12:00') AT TIME ZONE 'Asia/Seoul')`,
      [productId, condition, `c-${sequence++}`, `MT:${sequence++}`, JSON.stringify({ condition, ...body }), createdDaysAgo],
    );
  }

  async function everyCount(productId: number): Promise<Record<string, number>> {
    const list = await notifications.list(account, filter);
    const summary = await radar.summary(account);
    const changes = await radar.changes(account, 0, 50);
    const row = (await products.list(account, 0, 50)).rows.find((r) => r.id === productId);
    return {
      list: Number(list.totalElements), badge: Number(list.unreadCount), summary: Number(summary.risk),
      changes: Number(changes.totalElements), productActive: row?.activeNotifications ?? -1,
      productUnread: row?.unreadNotifications ?? -1, productRisks: row?.risksSinceAudit ?? -1,
    };
  }
  const all = (n: number): Record<string, number> =>
    ({ list: n, badge: n, summary: n, changes: n, productActive: n, productUnread: n, productRisks: n });

  it('🔴 조건 2 — 넣은 날이 지금 여행일 ±7일 밖이면 목록 · 배지 · 요약 · 변경 내역 · 상품 목록 어디에도 안 센다', async () => {
    const id = await product(120, 2);
    await notify(id, 2);
    await notify(id, 1);

    expect(await everyCount(id)).toEqual(all(1));
    const shown = (await notifications.list(account, filter)).content as readonly Record<string, unknown>[];
    expect(shown.map((n) => n.condition)).toEqual([1]);
    // 지우지 않는다
    expect((await pool.query('SELECT id FROM notification WHERE product_id=$1', [id])).rowCount).toBe(2);
  });

  it('🔴 조건 2 의 창은 여행 첫날 7일 전부터 마지막 날 7일 뒤까지다 (FR-MO-032 · NEARBY_DAYS)', async () => {
    // 20일 뒤 출발 1박 2일 — 여행일은 오늘+20 · 오늘+21. 넣은 날을 오늘 뒤로 두어 창의 양 끝을 잰다
    const id = await product(20, 1);
    await notify(id, 2, {}, -12); // 오늘+12 = 첫날 8일 전 → 안 보인다
    await notify(id, 2, {}, -13); // 오늘+13 = 첫날 7일 전 → 보인다
    await notify(id, 2, {}, -28); // 오늘+28 = 마지막 날 7일 뒤 → 보인다
    await notify(id, 2, {}, -29); // 오늘+29 = 마지막 날 8일 뒤 → 안 보인다
    expect(await everyCount(id)).toEqual(all(2));
  });

  it('🔴 출발일을 옮기면 숨고, 되돌리면 다시 보인다', async () => {
    const id = await product(3, 1);
    await notify(id, 2);
    expect(await everyCount(id)).toEqual(all(1));

    await pool.query(`UPDATE product SET start_date = start_date + 126 WHERE id = $1`, [id]);
    expect(await everyCount(id)).toEqual(all(0));

    await pool.query(`UPDATE product SET start_date = start_date - 126 WHERE id = $1`, [id]);
    expect(await everyCount(id)).toEqual(all(1));
  });

  it('🔴 조건 3 — 남겨 둔 행사 기간이 지금 여행일과 안 겹치면 안 센다. 기간이 없으면 판정하지 않고 둔다', async () => {
    const id = await product(100, 1);
    const day = async (offset: number): Promise<string> =>
      (await pool.query<{ d: string }>(
        `SELECT to_char((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul')::date + $1::int, 'YYYY-MM-DD') AS d`, [offset],
      )).rows[0]?.d ?? '';

    await notify(id, 3, { eventPeriod: { start: await day(90), end: await day(99) } }); // 출발 전날 끝남 → 안 보인다
    await notify(id, 3, { eventPeriod: { start: await day(102), end: await day(110) } }); // 마지막 날 다음 날 시작 → 안 보인다
    await notify(id, 3, { eventPeriod: { start: await day(90), end: await day(100) } }); // 출발일에 끝남 → 보인다
    await notify(id, 3, { eventPeriod: { start: await day(101), end: await day(120) } }); // 마지막 날 시작 → 보인다
    await notify(id, 3); // #703 전 알림 — 기간이 없다 → 보인다
    await notify(id, 3, { eventPeriod: { start: 'x', end: 'y' } }); // 모양이 틀려도 목록이 깨지지 않고 보인다

    expect(await everyCount(id)).toEqual(all(4));
  });
});
