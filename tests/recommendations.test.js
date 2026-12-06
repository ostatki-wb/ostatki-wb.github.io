import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { index } from "../js/cards.js";
import { parseArticleColumn } from "../js/excel.js";
import { pickRecommendations, planFavoriteApplication, planReplacement, saveRecommendationBatch } from "../js/recommendation-batch.js";
import { checkAdditions, saveRecommendations } from "../js/recommendations.js";
import { rankRecommendationCandidates } from "../js/report.js";
import { CONTENT, ANALYTICS, fetchRecommendationLists, fetchRecommendations, fetchStocks } from "../js/wb.js";

function mockWB(...answers) {
  const calls = [];
  const fetchImpl = async (url, request) => {
    calls.push([url, JSON.parse(request.body)]);
    assert.ok(answers.length, "Неожиданный запрос к WB");
    return new Response(JSON.stringify(answers.shift()));
  };
  return { calls, fetchImpl, retries: 0, verifyDelays: [0, 0] };
}

const list = ids => ({ data: [{ nmId: 101, recomNms: ids, recomCount: ids.length }] });
const lists = (entries, next = 0) => ({
  data: entries.map(([nmId, recomNms]) => ({ nmId, recomNms, recomCount: recomNms.length })),
  next,
});

test("Автоподбор: один лидер на объединённую карточку, мозаики после остальных, подбор под основной товар", () => {
  const cards = [
    { nmID: 1, imtID: 10, vendorCode: "КУКУРУЗА", subjectName: "Декор" },
    { nmID: 2, imtID: 20, vendorCode: "ОБОГРЕВАТЕЛЬ", subjectName: "Обогреватели" },
    { nmID: 3, imtID: 30, vendorCode: "РИСОВАНИЕ-1", subjectName: "Картины по номерам" },
    { nmID: 4, imtID: 30, vendorCode: "РИСОВАНИЕ-2", subjectName: "Картины по номерам" },
    { nmID: 5, imtID: 30, vendorCode: "РИСОВАНИЕ-3", subjectName: "Картины по номерам" },
    { nmID: 6, imtID: 60, vendorCode: "БЕЗ-ДАННЫХ", subjectName: "Декор" },
    { nmID: 7, imtID: 70, vendorCode: "МОЗАИКА-1", subjectName: " Алмазная мозаика " },
    { nmID: 8, imtID: 80, vendorCode: "МОЗАИКА-2", subjectName: "Алмазная мозаика" },
    { nmID: 9, imtID: 80, vendorCode: "МОЗАИКА-3", subjectName: "Алмазная мозаика" },
  ];
  const stocks = Object.fromEntries(cards.map(card => [card.nmID, card.nmID === 5 ? 0 : 9]));
  const orders = { days: 30, counts: { 1: 80, 2: 60, 3: 90, 4: 79, 5: 120, 7: 100, 8: 70, 9: 80 } };
  const ranked = rankRecommendationCandidates(cards, stocks, orders);
  const byId = new Map(cards.map(card => [card.nmID, card]));
  const { drafts, skipped } = pickRecommendations(cards.slice(0, 3), byId, ranked);

  assert.deepEqual(drafts.map(row => row.draft), [[3, 2, 7, 9], [3, 1, 7, 9], [1, 4, 2, 7, 9]]);
  assert.deepEqual(skipped, []);
});

test("Автоподбор: 20 мест, мозаики добираются по заказам, пустой подбор отличается от отсутствующей карточки", () => {
  const main = { nmID: 1, imtID: 1, vendorCode: "MAIN" };
  const cards = Array.from({ length: 25 }, (_, i) => ({
    nmID: i + 2, imtID: i + 2, vendorCode: String(i + 2), subjectName: i < 2 ? "Декор" : "Алмазная мозаика",
  }));
  const stocks = Object.fromEntries(cards.map(card => [card.nmID, 1]));
  const orders = { days: 30, counts: Object.fromEntries(cards.map(card => [card.nmID, card.nmID])) };
  const byId = new Map([[main.nmID, main], ...cards.map(card => [card.nmID, card])]);
  const ranked = rankRecommendationCandidates(cards, stocks, orders);
  const { drafts } = pickRecommendations([main], byId, ranked);
  assert.deepEqual(drafts[0].draft, [3, 2, ...Array.from({ length: 18 }, (_, i) => 26 - i)]);

  const onlyMain = [{ nmID: main.nmID, group: "imt:1" }];
  const missing = { nmID: 100, vendorCode: "UNKNOWN" };
  const empty = pickRecommendations([main, missing], byId, onlyMain);
  assert.deepEqual(empty.drafts, []);
  assert.deepEqual(empty.empty, [{ main, draft: [] }]);
  assert.deepEqual(empty.skipped.map(row => row.main), [missing]);
});

test("Excel: импорт артикулов из именованной колонки в исходном порядке", async () => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Товары");
  sheet.addRows([["Название", "Артикул"], ["Один", " 0012 "], ["Два", 103], [], ["Три", "ДЛИННЫЙ КОД"]]);
  assert.deepEqual(await parseArticleColumn(await wb.xlsx.writeBuffer(), ExcelJS), ["0012", "103", "ДЛИННЫЙ КОД"]);
  sheet.getCell("B6").value = { formula: "1+2" };
  await assert.rejects(parseArticleColumn(await wb.xlsx.writeBuffer(), ExcelJS), /ячейке B6/);
});

test("Избранное: Excel и применение к выбранным ставят избранные первыми и ограничивают список до 20", () => {
  const mains = [{ nmID: 101 }, { nmID: 102 }];
  const ordinary = Array.from({ length: 19 }, (_, i) => 201 + i);
  const before = new Map([[101, ordinary], [102, [302, 301, 302]]]);
  const favorites = [101, 302, 302, 201];

  const excel = planReplacement(mains, [302, ...ordinary], before, favorites);
  assert.deepEqual(excel[0].draft, [302, ...ordinary]);
  assert.deepEqual(excel[1].draft, [101, 302, ...ordinary.slice(0, 18)]);
  const applied = planFavoriteApplication(mains, before, favorites);
  assert.deepEqual(applied.map(row => row.draft), [[302, ...ordinary], [101, 302, 201, 301]]);
  assert.deepEqual(applied[0].base, ordinary);
});

test("Избранное: автоподбор использует избранное без остатков, убирает повторы и сохраняет места для остальных", () => {
  const main = { nmID: 101, imtID: 1 };
  const favorite = { nmID: 201, imtID: 2 };
  const replacement = { nmID: 202, imtID: 2 };
  const ordinary = { nmID: 203, imtID: 3 };
  const cards = [main, favorite, replacement, ordinary];
  const catalog = new Map(cards.map(card => [card.nmID, card]));
  const ranked = rankRecommendationCandidates(cards, { 202: 4, 203: 3 }, { days: 7, counts: { 202: 10, 203: 3 } });
  assert.deepEqual(pickRecommendations([main], catalog, ranked, [101, 201, 201]).drafts[0].draft, [201, 203]);
  const favoritesOnly = pickRecommendations([main], catalog, [], [201]);
  assert.deepEqual(favoritesOnly.drafts[0].draft, [201]);
  assert.deepEqual(favoritesOnly.empty, []);
});

test("Excel: пустой файл не создаёт план очистки рекомендаций", async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Товары").addRow(["Артикул"]);
  await assert.rejects(parseArticleColumn(await wb.xlsx.writeBuffer(), ExcelJS), /нет артикулов/);
});

test("Рекомендации: артикул продавца и WB, дубли, основной товар и лимит", () => {
  const catalog = index([
    { nmID: 101, vendorCode: "ОСНОВНОЙ" },
    { nmID: 102, vendorCode: "PWB0075" },
    { nmID: 103, vendorCode: "ДЛИННЫЙ КОД" },
  ]);
  assert.deepEqual(checkAdditions("pwb0075, 102\nДЛИННЫЙ КОД", 101, [102], catalog), {
    ids: [102, 103], errors: [], missing: false,
  });
  assert.equal(checkAdditions("101, неизвестный", 101, [], catalog).errors.length, 2);
  const full = Array.from({ length: 20 }, (_, i) => i + 200);
  assert.match(checkAdditions("102", 101, full, catalog).errors[0], /до 20/);
});

test("WB: поиск рекомендаций выбирает точный артикул и отличает пустой ответ от неполного", async () => {
  const wb = mockWB({ data: [{ nmId: 105, recomNms: [102] }] }, list([]), {
    data: [{ nmId: 101, recomCount: 2, recomNms: [103] }],
  });
  assert.deepEqual(await fetchRecommendations("test", 101, wb), []);
  assert.deepEqual(await fetchRecommendations("test", 101, wb), []);
  assert.deepEqual(wb.calls[0], [CONTENT + "/api/content/v1/recommendations/list", { search: "101", limit: 20 }]);
  await assert.rejects(fetchRecommendations("test", 101, wb), /неполный список/);
});

test("WB: снять последнюю рекомендацию пустым списком и подтвердить повторным чтением", async () => {
  const wb = mockWB(list([102]), { isError: false, errors: [] }, list([102]), list([]));
  const result = await saveRecommendations("test", 101, [102], [], wb);
  assert.deepEqual(result, { actual: [], draft: [], confirmed: true, error: "" });
  assert.deepEqual(wb.calls[1], [CONTENT + "/api/content/v1/recommendations/set", {
    recList: [{ nmId: 101, recommendations: [] }], replace: true,
  }]);
});

test("WB: при изменении списка в кабинете сначала показать новый план без записи", async () => {
  const wb = mockWB(list([102, 103, 104]));
  const result = await saveRecommendations("test", 101, [102, 103], [102, 105], wb);
  assert.deepEqual(result, { actual: [102, 103, 104], draft: [102, 104, 105], changedOnWB: true });
  assert.equal(wb.calls.length, 1);
});

test("WB: ручная запись оставляет избранные при сверке, исключает основной товар и соблюдает лимит", async () => {
  const existing = Array.from({ length: 20 }, (_, i) => 200 + i);
  const expected = [300, ...existing.slice(0, 19)];
  const wb = mockWB(list(existing), list(existing), { isError: false }, list(expected));
  const favorites = [101, 300];
  const pending = await saveRecommendations("test", 101, [], [], { ...wb, favorites });
  assert.deepEqual(pending, { actual: existing, draft: expected, changedOnWB: true });
  const saved = await saveRecommendations("test", 101, pending.actual, pending.draft, { ...wb, favorites });
  assert.equal(saved.confirmed, true);
  const [, body] = wb.calls.find(([url]) => url.endsWith("/set"));
  assert.deepEqual(body.recList[0].recommendations.map(item => item.recomNm), expected);
});

test("WB: ручная замена сохраняет новый список и его порядок после изменения в кабинете", async () => {
  const base = [102, 103, 104];
  const latest = [102, 103, 109];
  const draft = [103, 105, 102];
  const wb = mockWB(list(latest), list(latest), { isError: false }, list(draft));

  const pending = await saveRecommendations("test", 101, base, draft, { ...wb, replaceWhole: true });
  assert.deepEqual(pending, { actual: latest, draft, changedOnWB: true });
  assert.equal(wb.calls.length, 1);

  const result = await saveRecommendations("test", 101, pending.actual, pending.draft, { ...wb, replaceWhole: true });
  assert.equal(result.confirmed, true);
  assert.deepEqual(wb.calls.filter(([url]) => url.endsWith("/set")).map(([, body]) => body), [{
    replace: true,
    recList: [{
      nmId: 101, recommendations: [{ recomNm: 103, sort: 1 }, { recomNm: 105, sort: 2 }, { recomNm: 102, sort: 3 }],
    }],
  }]);
});

test("WB: ошибка отдельных товаров в HTTP 200 и фактический список после записи", async () => {
  const wb = mockWB(list([102]), {
    isError: true, errors: [{ mainNm: "101", recomNm: "104", message: "Нет фото" }],
  }, list([102, 103]), list([102, 103]));
  const result = await saveRecommendations("test", 101, [102], [102, 103, 104], wb);
  assert.deepEqual(result, {
    actual: [102, 103], draft: [102, 103, 104], confirmed: false, error: "104 — Нет фото",
  });
  assert.deepEqual(wb.calls[1][1].recList[0].recommendations, [
    { recomNm: 102, sort: 1 }, { recomNm: 103, sort: 2 }, { recomNm: 104, sort: 3 },
  ]);
  assert.equal(wb.calls.filter(([url]) => url.endsWith("/set")).length, 1);
});

test("WB: остатки рекомендаций запрашиваются только для нужных артикулов и по складам магазина", async () => {
  const wb = mockWB({ data: { items: [{ nmID: 102, metrics: { stockCount: 12 } }] } });
  assert.deepEqual(await fetchStocks("test", "mp", { ...wb, nmIDs: [102, 103] }), { 102: 12 });
  const [[url, body]] = wb.calls;
  assert.equal(url, ANALYTICS + "/api/v2/stocks-report/products/products");
  assert.deepEqual(body.nmIDs, [102, 103]);
  assert.equal(body.stockType, "mp");
});

test("WB: чтение нескольких списков обходит страницы и различает пустой список и неполную выдачу", async () => {
  const wb = mockWB(lists([[101, [205]]], 101), lists([[102, [205]]]));
  assert.deepEqual(await fetchRecommendationLists("test", [101, 102, 103], { ...wb, pageDelay: 0 }),
    new Map([[101, [205]], [102, [205]], [103, []]]));
  assert.deepEqual(wb.calls.map(([, body]) => body.next), [0, 101]);

  const incomplete = mockWB(lists([[101, [205]]], 101), lists([], 101));
  await assert.rejects(fetchRecommendationLists("test", [101, 102], { ...incomplete, pageDelay: 0 }), /следующую страницу/);
});

test("WB: один Excel заменяет списки 100 карточек одним запросом в порядке файла", async () => {
  const mains = Array.from({ length: 100 }, (_, i) => ({ nmID: 101 + i }));
  const before = mains.map(({ nmID }) => [nmID, [999]]);
  const plan = planReplacement(mains, [250, 101, 250, 251], new Map(before));
  const after = mains.map(({ nmID }) => [nmID, [250, 101, 251].filter(id => id !== nmID)]);
  const wb = mockWB(lists(before), { isError: false }, lists(after));

  const { results } = await saveRecommendationBatch("test", plan, wb);
  assert.equal(results.length, 100);
  assert.ok(results.every(row => row.confirmed));
  const writes = wb.calls.filter(([url]) => url.endsWith("/set"));
  assert.equal(writes.length, 1);
  const [, body] = writes[0];
  assert.equal(body.replace, true);
  assert.deepEqual(body.recList, after.map(([nmId, ids]) => ({
    nmId, recommendations: ids.map((recomNm, i) => ({ recomNm, sort: i + 1 })),
  })));
});

test("WB: пакетная запись сообщает ошибку только для карточки, где замена не подтвердилась", async () => {
  const mains = [{ nmID: 101 }, { nmID: 102 }];
  const before = [[101, [201]], [102, [202]]];
  const plan = planReplacement(mains, [205], new Map(before));
  const wb = mockWB(lists(before),
    { isError: true, errors: [{ mainNm: "102", recomNm: "205", message: "Нет фото" }] },
    lists([[101, [205]], [102, [202]]]), lists([[102, [202]]]));
  const { results } = await saveRecommendationBatch("test", plan, wb);
  assert.deepEqual(results.map(row => [row.confirmed, row.error]), [[true, ""], [false, "205 — Нет фото"]]);
  assert.equal(wb.calls.filter(([url]) => url.endsWith("/set")).length, 1);
  assert.equal(wb.calls.at(-1)[1].search, "102");
});

test("WB: полная замена из Excel отправляет и карточку с полностью совпавшим списком", async () => {
  const before = [[101, [205, 206]], [102, [206, 204, 205]]];
  const plan = planReplacement([{ nmID: 101 }, { nmID: 102 }], [205, 206], new Map(before));
  const wb = mockWB(lists(before),
    { isError: true, errors: [{ mainNm: "101", message: "WB отклонил обновление" }] },
    lists([[101, [205, 206]], [102, [205, 206]]]));

  const { results } = await saveRecommendationBatch("test", plan, wb);
  const [, body] = wb.calls.find(([url]) => url.endsWith("/set"));
  assert.equal(body.replace, true);
  assert.deepEqual(body.recList, [101, 102].map(nmId => ({
    nmId, recommendations: [{ recomNm: 205, sort: 1 }, { recomNm: 206, sort: 2 }],
  })));
  assert.deepEqual(results.map(row => [row.confirmed, row.error]), [[false, "WB отклонил обновление"], [true, ""]]);
});

test("WB: при изменении после предпросмотра пакет обновляет план, сохраняя точный список Excel", async () => {
  const before = [[101, [201]], [102, [202]]];
  const plan = planReplacement([{ nmID: 101 }, { nmID: 102 }], [205], new Map(before));
  const wb = mockWB(lists([[101, [201, 208]], [102, [202]]]));
  const result = await saveRecommendationBatch("test", plan, wb);
  assert.equal(result.changedOnWB, true);
  assert.deepEqual(result.plan.map(row => [row.base, row.draft]), [[[201, 208], [205]], [[202], [205]]]);
  assert.ok(wb.calls.every(([url]) => url.endsWith("/list")));
});
