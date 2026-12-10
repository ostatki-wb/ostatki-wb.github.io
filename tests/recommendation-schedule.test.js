import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadAutomaticRecommendations, planAutomaticReview, recheckAutomaticReview } from "../js/recommendation-auto.js";
import { saveRecommendationBatch } from "../js/recommendation-batch.js";
import { createScheduleServer } from "../server/index.js";
import { openRecommendationScheduler } from "../server/recommendation-scheduler.js";

const seller = "e8923014-e233-47a8-898e-3cc86d67ea61";
const token = `test.${Buffer.from(JSON.stringify({ sid: seller })).toString("base64url")}.test`;
const hour = 3600_000;
const initialTime = Date.parse("2026-12-04T19:30:00Z");
const settings = { ids: [101, 102], hours: 1, source: "wb", period: { days: 7 }, token };
const mains = settings.ids.map(nmID => ({ nmID }));

function fakeWB() {
  const cards = [
    { nmID: 101, imtID: 1 }, { nmID: 102, imtID: 2 },
    { nmID: 201, imtID: 3 }, { nmID: 202, imtID: 3 },
    { nmID: 203, imtID: 4, subjectName: "Алмазная мозаика" },
  ].map(card => ({ ...card, vendorCode: `WB-${card.nmID}` }));
  const wb = {
    stock: { 201: 5, 202: 3, 203: 1 },
    sellerStock: { 201: 7 },
    counts: { 201: 100, 202: 60, 203: 150 },
    lists: new Map([[101, [203]], [102, [203]]]),
    calls: [],
    writes: [],
  };
  wb.options = {
    retries: 0, pause: 0, verifyDelays: [0],
    fetchImpl: async (url, request) => {
      assert.equal(request.headers.Authorization, token);
      const body = request.body ? JSON.parse(request.body) : null;
      const json = (value, status = 200) => Response.json(value, { status });
      wb.calls.push([new URL(url).pathname, body]);
      if (url.endsWith("/seller-info")) return json({ sid: seller });
      if (url.endsWith("/cards/list")) return json({ cards, cursor: { total: cards.length } });
      if (url.endsWith("/sales-funnel/products")) {
        if (wb.failOrders) return json({}, 503);
        const products = Object.entries(wb.counts).map(([id, orderCount]) => ({
          product: { nmId: Number(id) }, statistic: { selected: { orderCount } },
        }));
        return json({ data: { products } });
      }
      if (url.endsWith("-warehouses")) {
        if (wb.waitForStocks) await wb.waitForStocks;
        if (wb.failStocks || (wb.failSellerStocks && url.endsWith("/seller-warehouses"))) return json({}, 503);
        if (wb.badStocks) return json({ data: { items: [{ nmId: 201 }] } });
        const source = url.endsWith("/wb-warehouses") ? wb.stock : wb.sellerStock;
        const items = Object.entries(source).map(([id, quantity]) => ({ nmId: Number(id), quantity }));
        return items.length ? json({ data: { items } }) : new Response(null, { status: 204 });
      }
      if (url.endsWith("/recommendations/list")) {
        const rows = [...wb.lists].filter(([id]) => !body.search || id === Number(body.search));
        return json({ data: rows.map(([nmId, recomNms]) => ({ nmId, recomNms, recomCount: recomNms.length })), next: 0 });
      }
      assert.ok(url.endsWith("/recommendations/set"), url);
      wb.writes.push(body);
      for (const { nmId, recommendations } of body.recList) {
        wb.lists.set(nmId, recommendations.map(({ recomNm }) => recomNm));
      }
      return json({ isError: false });
    },
  };
  return wb;
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "wb-schedule-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = initialTime;
  const wb = fakeWB();
  const open = () => openRecommendationScheduler({ directory, clock: () => now, wbOptions: wb.options });
  return { wb, open, directory, advance: ms => { now += ms; } };
}

const replacement = ids => ({
  replace: true,
  recList: settings.ids.map(nmId => ({ nmId, recommendations: ids.map((recomNm, i) => ({ recomNm, sort: i + 1 })) })),
});

test("Ручной подбор: при продаже лидера обновляет предпросмотр и записывает товар из той же карточки в наличии", async () => {
  const wb = fakeWB();
  const initial = await loadAutomaticRecommendations(token, mains, settings, wb.options);
  const { plan } = await planAutomaticReview(token, initial, wb.options);
  assert.deepEqual(plan.map(row => row.draft), [[201, 203], [201, 203]]);
  delete wb.stock[201];
  const review = await recheckAutomaticReview(token, initial.input, plan, wb.options);
  assert.deepEqual(review.plan.map(row => row.draft), [[202, 203], [202, 203]]);
  assert.equal(wb.writes.length, 0);
  assert.equal(await recheckAutomaticReview(token, initial.input, review.plan, wb.options), null);
  const saved = await saveRecommendationBatch(token, review.plan, wb.options);
  assert.ok(saved.results.every(row => row.confirmed));
  assert.deepEqual(wb.writes, [replacement([202, 203])]);
  assert.equal(wb.calls.filter(([url]) => url.endsWith("/seller-warehouses")).length, 0);
});

test("Автоподбор: «Все склады» учитывают остаток продавца при пустой выдаче складов WB", async () => {
  const wb = fakeWB();
  wb.stock = {};
  const all = await loadAutomaticRecommendations(token, mains, { ...settings, source: "all" }, wb.options);
  assert.deepEqual(all.drafts.map(row => row.draft), [[201], [201]]);
  const wbOnly = await loadAutomaticRecommendations(token, mains, settings, wb.options);
  assert.deepEqual(wbOnly.empty.map(row => row.main.nmID), settings.ids);
});

test("Расписание: избранное сохраняется отдельно и обновляется для следующего запуска без переноса времени", async t => {
  const { open, wb, advance } = await fixture(t);
  let scheduler = await open();
  const saved = await scheduler.saveFavorites(seller, { ids: [203], expected: [] });
  assert.deepEqual(saved, { schedule: null, favorites: [203] });
  assert.equal(wb.writes.length, 0);

  scheduler = await open();
  const enabled = await scheduler.save(seller, { ...settings, favorites: [] });
  assert.deepEqual(enabled.favorites, [203]);
  wb.stock = {};
  advance(hour);
  await scheduler.tick();
  assert.deepEqual(wb.writes, [replacement([203])]);
  assert.deepEqual(scheduler.view(seller).schedule.pending, []);

  const nextRunAt = scheduler.view(seller).schedule.nextRunAt;
  const updated = await scheduler.saveFavorites(seller, { ids: [202], expected: [203] });
  assert.equal(updated.schedule.nextRunAt, nextRunAt);
  await assert.rejects(scheduler.saveFavorites(seller, { ids: [], expected: [203] }), /уже изменилось/);
  assert.equal(wb.writes.length, 1);

  scheduler = await open();
  advance(hour);
  await scheduler.tick();
  assert.deepEqual(wb.writes, [replacement([203]), replacement([202])]);
  await scheduler.saveFavorites(seller, { ids: [], expected: [202] });
  advance(hour);
  await scheduler.tick();
  assert.deepEqual(scheduler.view(seller).schedule.pending, settings.ids);
  assert.equal(wb.writes.length, 2);
});

test("Расписание: все четыре интервала, первый запуск после интервала, отключение и статус без токена", async t => {
  const { open, wb, advance } = await fixture(t);
  const scheduler = await open();
  for (const hours of [1, 12, 24, 168]) {
    const { schedule } = await scheduler.save(seller, { ...settings, hours });
    assert.equal(schedule.nextRunAt, initialTime + hours * hour);
    assert.equal(schedule.enabled, true);
    assert.equal(Object.hasOwn(schedule, "token"), false);
  }
  await scheduler.tick();
  assert.equal(wb.writes.length, 0);
  await assert.rejects(scheduler.save(seller, { ...settings, hours: 2 }), /частоту/);
  const { schedule } = await scheduler.disable(seller);
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.nextRunAt, null);
  advance(168 * hour);
  await scheduler.tick();
  assert.equal(wb.writes.length, 0);
});

test("Расписание: пересчёт без браузера, повтор полной замены, свежий период и сохранение после перезапуска", async t => {
  const { open, wb, advance, directory } = await fixture(t);
  let scheduler = await open();
  await scheduler.save(seller, settings);
  advance(hour - 1);
  await scheduler.tick();
  assert.equal(wb.writes.length, 0);
  delete wb.stock[201];
  advance(1);
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.deepEqual(wb.writes, [replacement([202, 203])]);
  const { schedule } = scheduler.view(seller);
  assert.equal(schedule.lastRun.confirmed, 2);
  assert.equal(schedule.lastRun.startedAt, initialTime + hour);
  assert.equal(schedule.nextRunAt, initialTime + 2 * hour);
  const file = join(directory, "schedules.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  scheduler = await open();
  assert.deepEqual(scheduler.view(seller).schedule, schedule);
  advance(hour);
  await scheduler.tick();
  assert.deepEqual(wb.writes, [replacement([202, 203]), replacement([202, 203])]);
  const periods = wb.calls.filter(([url]) => url.endsWith("/sales-funnel/products")).map(([, body]) => body.selectedPeriod);
  assert.deepEqual(periods, [
    { start: "2026-11-28", end: "2026-12-04" },
    { start: "2026-11-29", end: "2026-12-05" },
  ]);
  await scheduler.disable(seller);
  assert.equal((await readFile(file, "utf8")).includes(token), false);
});

test("Расписание: ошибка заказов или одного источника остатков и повреждённые данные исключают любую запись", async t => {
  const { open, wb, advance } = await fixture(t);
  const scheduler = await open();
  await scheduler.save(seller, { ...settings, source: "all" });
  for (const failure of ["failOrders", "failSellerStocks", "badStocks"]) {
    wb[failure] = true;
    advance(hour);
    await scheduler.tick();
    const { lastRun, pending } = scheduler.view(seller).schedule;
    assert.equal(lastRun.outcome, "data_error");
    assert.deepEqual(pending, []);
    assert.equal(wb.writes.length, 0);
    assert.deepEqual([...wb.lists.values()], [[203], [203]]);
    wb[failure] = false;
  }
});

test("Расписание: достоверный пустой подбор предлагает очистку и повторно проверяет наличие после подтверждения", async t => {
  const { open, wb, advance } = await fixture(t);
  const scheduler = await open();
  await scheduler.save(seller, settings);
  wb.stock = {};
  advance(hour);
  await scheduler.tick();
  const first = scheduler.view(seller).schedule;
  assert.deepEqual(first.pending, [101, 102]);
  assert.equal(first.lastRun.outcome, "done");
  assert.equal(wb.writes.length, 0);

  const approval = { ids: first.pending, run: first.lastRun.startedAt };
  wb.failStocks = true;
  await scheduler.approveClear(seller, approval);
  assert.deepEqual(scheduler.view(seller).schedule.pending, [101, 102]);
  assert.equal(wb.writes.length, 0);
  wb.failStocks = false;
  wb.stock[202] = 3;
  const restocked = await scheduler.approveClear(seller, approval);
  assert.equal(restocked.schedule.lastClear.filled, 2);
  assert.deepEqual(restocked.schedule.pending, []);
  assert.equal(wb.writes.length, 0);

  wb.stock = {};
  advance(hour);
  await scheduler.tick();
  await assert.rejects(scheduler.approveClear(seller, approval), /список на очистку изменился/i);
  const next = scheduler.view(seller).schedule;
  const cleared = await scheduler.approveClear(seller, { ids: next.pending, run: next.lastRun.startedAt });
  assert.deepEqual(wb.writes, [replacement([])]);
  assert.equal(cleared.schedule.lastClear.confirmed, 2);
  assert.deepEqual(cleared.schedule.pending, []);
  assert.equal(cleared.schedule.nextRunAt, next.nextRunAt);
});

test("Ручной и серверный подбор: товар в наличии без метрики заказов не ведёт к очистке", async t => {
  const { open, wb, advance } = await fixture(t);
  const scheduler = await open();
  await scheduler.save(seller, settings);
  wb.stock = { 201: 10 };
  delete wb.counts[201];
  const picked = await loadAutomaticRecommendations(token, mains, settings, wb.options);
  assert.deepEqual(picked.empty, []);
  assert.equal(picked.skipped.length, 2);
  advance(hour);
  await scheduler.tick();
  assert.deepEqual(scheduler.view(seller).schedule.pending, []);
  assert.equal(scheduler.view(seller).schedule.lastRun.skipped, 2);
  assert.equal(wb.writes.length, 0);
});

test("HTTP: требуется пароль и свой источник запроса, данные расписания и токен не раздаются как статика", async t => {
  const { open } = await fixture(t);
  const scheduler = await open();
  const origin = "https://wb.example";
  const password = "test-password-only";
  const server = createScheduleServer({ scheduler, origin, password });
  const authorization = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const path = `/api/recommendation-schedules/${seller}`;
  async function send(url, method, headers = {}, body = "", target = server) {
    const req = { url, method, headers: { "content-type": "application/json", ...headers }, iterator: () => [Buffer.from(body)] };
    const responseHeaders = {};
    return new Promise(resolve => target.emit("request", req, {
      setHeader: (name, value) => { responseHeaders[name] = value; },
      writeHead: (code, hdrs = {}) => { responseHeaders.status = code; Object.assign(responseHeaders, hdrs); },
      end: data => resolve({ status: responseHeaders.status, data: String(data), headers: responseHeaders }),
    }));
  }
  assert.equal((await send(path, "GET")).status, 401);
  assert.equal((await send(path, "PUT", { authorization, origin: "https://other.example" })).status, 403);
  const favorites = `${path}/favorites`;
  assert.equal((await send(favorites, "PUT", { origin }, JSON.stringify({ ids: [203] }))).status, 401);
  assert.equal((await send(favorites, "PUT", { authorization, origin, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send(favorites, "PUT", { authorization, origin }, JSON.stringify({ ids: [-1] }))).status, 400);
  assert.equal((await send(favorites, "PUT", { authorization, origin }, JSON.stringify({ ids: [203] }))).status, 200);
  const enabled = await send(path, "PUT", { authorization, origin }, JSON.stringify(settings));
  assert.equal(enabled.status, 200);
  assert.equal(JSON.parse(enabled.data).schedule.enabled, true);
  assert.deepEqual(JSON.parse(enabled.data).favorites, [203]);
  assert.equal(enabled.data.includes(token), false);
  assert.equal((await send("/.schedule-data/schedules.json", "GET", { authorization })).status, 404);
  assert.equal((await send("/", "GET", { authorization })).status, 200);
  assert.equal((await send("/js/recommendation-schedule.js", "GET", { authorization })).status, 200);
  assert.equal((await send("/server/index.js", "GET", { authorization })).status, 404);
  const tagRedirect = await send("/wb-tag-transfer", "GET", { authorization });
  assert.equal(tagRedirect.status, 302);
  assert.equal(tagRedirect.headers.Location, "/wb-tag-transfer/");
  assert.equal((await send("/wb-tag-transfer/", "GET", { authorization })).status, 200);
  assert.equal((await send("/wb-tag-transfer/core.js", "GET", { authorization })).status, 200);
  assert.equal((await send("/wb-tag-transfer/core.test.js", "GET", { authorization })).status, 404);
  assert.equal((await send("/wb-tag-transfer/", "GET")).status, 401);

  assert.throws(() => createScheduleServer({ scheduler, origin }), /WB_SCHEDULE_PASSWORD/);
  const localOrigin = "http://127.0.0.1:8790";
  const local = createScheduleServer({ scheduler, origin: localOrigin });
  const host = new URL(localOrigin).host;
  const direct = await send(path, "GET", { host }, "", local);
  assert.equal(direct.status, 200);
  assert.equal(direct.headers["WWW-Authenticate"], undefined);
  assert.equal((await send(path, "GET", { host: "other.example" }, "", local)).status, 403);
  assert.equal((await send(path, "GET", { host, "x-forwarded-for": "192.0.2.5" }, "", local)).status, 403);
  assert.equal((await send(path, "DELETE", { host, origin }, "", local)).status, 403);
  assert.equal((await send(path, "DELETE", { host, origin: localOrigin }, "", local)).status, 200);
});
