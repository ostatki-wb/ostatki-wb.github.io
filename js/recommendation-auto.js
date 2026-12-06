import { index } from "./cards.js";
import { pickRecommendations, readRecommendationPlan, sameRecommendations } from "./recommendation-batch.js";
import { rankRecommendationCandidates, STOCK_TYPE } from "./report.js";
import * as W from "./wb.js";

export async function refreshAutomaticRecommendations(token, input, options = {}) {
  const { mains, catalog, orders, source, favorites } = input;
  options.progress?.("Загружаю актуальные остатки из WB…");
  const quantities = await W.fetchWarehouseStocks(token, STOCK_TYPE[source], [...catalog.byNm.keys()], options);
  const ranked = rankRecommendationCandidates(catalog.byNm.values(), quantities, orders);
  const { drafts, empty, skipped } = pickRecommendations(mains, catalog.byNm, ranked, favorites);
  const withoutOrders = [...catalog.byNm.keys()].filter(id => quantities[id] > 0 && !Object.hasOwn(orders.counts, id));
  const clearable = empty.filter(({ main }) => {
    if (!withoutOrders.some(id => id !== main.nmID)) return true;
    skipped.push({ main, error: "У товаров в наличии нет данных о заказах. Очистка пропущена." });
    return false;
  });
  return { drafts, empty: clearable, skipped };
}

export async function loadAutomaticRecommendations(token, mains, { period, source, favorites = [] }, options = {}) {
  options.progress?.("Загружаю каталог магазина из WB…");
  const catalog = index(await W.fetchCards(token, options));
  options.progress?.("Загружаю заказы для подбора…");
  const orders = await W.fetchOrders(token, { ...options, period, strict: true });
  const input = { mains, catalog, orders, source, favorites };
  return { ...await refreshAutomaticRecommendations(token, input, options), input };
}

export async function planAutomaticReview(token, { drafts, empty, skipped }, options = {}) {
  options.progress?.("Читаю текущие рекомендации из WB…");
  return { plan: await readRecommendationPlan(token, [...drafts, ...empty], options), skipped };
}

export async function recheckAutomaticReview(token, input, previous, options = {}) {
  const picked = await refreshAutomaticRecommendations(token, input, options);
  const next = [...picked.drafts, ...picked.empty];
  const unchanged = next.length === previous.length && next.every((row, i) =>
    row.main.nmID === previous[i].main.nmID && sameRecommendations(row.draft, previous[i].draft));
  return unchanged ? null : planAutomaticReview(token, picked, options);
}
