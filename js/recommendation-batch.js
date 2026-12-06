import * as W from "./wb.js";
import { recommendationGroup } from "./report.js";

export const sameRecommendations = (left, right) =>
  left.length === right.length && left.every((id, i) => id === right[i]);

export function withFavorites(mainId, recommendations, favorites) {
  return [...new Set([...favorites, ...recommendations])]
    .filter(id => id !== mainId).slice(0, W.MAX_RECOMMENDATIONS);
}

export function planReplacement(mains, recommendations, current, favorites = []) {
  const ids = [...new Set(recommendations)];
  const plan = mains.map(main => ({
    main,
    base: current.get(main.nmID),
    draft: ids.filter(id => id !== main.nmID),
  }));
  if (plan.some(row => row.draft.length > W.MAX_RECOMMENDATIONS)) {
    throw new Error(`WB разрешает до ${W.MAX_RECOMMENDATIONS} рекомендаций на товар.`);
  }
  return plan.map(row => ({ ...row, draft: withFavorites(row.main.nmID, row.draft, favorites) }));
}

export function planFavoriteApplication(mains, current, favorites) {
  return mains.map(main => {
    const base = current.get(main.nmID);
    return { main, base, draft: withFavorites(main.nmID, base, favorites) };
  });
}

export function pickRecommendations(mains, catalog, ranked, favorites = []) {
  const drafts = [];
  const empty = [];
  const skipped = [];
  for (const main of mains) {
    if (!catalog.has(main.nmID)) {
      skipped.push({ main, error: "Основной товар не найден в актуальном каталоге WB." });
      continue;
    }

    const draft = withFavorites(main.nmID, [], favorites);
    const groups = new Set(draft.filter(id => catalog.has(id)).map(id => recommendationGroup(catalog.get(id))));
    for (const item of ranked) {
      if (draft.length === W.MAX_RECOMMENDATIONS) break;
      if (item.nmID === main.nmID || draft.includes(item.nmID) || groups.has(item.group)) continue;
      groups.add(item.group);
      draft.push(item.nmID);
    }
    (draft.length ? drafts : empty).push({ main, draft });
  }
  return { drafts, empty, skipped };
}

export async function readRecommendationPlan(token, drafts, options) {
  const before = await W.fetchRecommendationLists(token, drafts.map(row => row.main.nmID), options);
  return drafts.map(row => ({ ...row, base: before.get(row.main.nmID) }));
}

export async function saveRecommendationBatch(token, plan, { verifyDelays = [0, 1500, 3500], ...options } = {}) {
  const read = rows => W.fetchRecommendationLists(token, rows.map(row => row.main.nmID), options);
  const before = await read(plan);
  if (plan.some(row => !sameRecommendations(before.get(row.main.nmID), row.base))) {
    return {
      changedOnWB: true,
      plan: plan.map(row => ({ ...row, base: before.get(row.main.nmID) })),
    };
  }

  const errors = new Map();
  for (let offset = 0; offset < plan.length; offset += W.MAX_RECOMMENDATION_BATCH) {
    const batch = plan.slice(offset, offset + W.MAX_RECOMMENDATION_BATCH);
    try {
      const lists = batch.map(row => ({ nmId: row.main.nmID, ids: row.draft }));
      const response = await W.replaceRecommendationLists(token, lists, options);
      const affected = new Set(lists.map(row => row.nmId));
      const general = [];
      for (const error of response?.errors || []) {
        const id = Number(error.mainNm);
        const detail = W.recommendationError(error) || "WB сообщил об ошибке обновления.";
        if (affected.has(id)) errors.set(id, [...(errors.get(id) || []), detail]);
        else general.push(detail);
      }
      if (response?.isError && !response.errors?.length) general.push("WB сообщил об ошибке обновления.");
      if (general.length) {
        for (const { nmId } of lists) errors.set(nmId, [...(errors.get(nmId) || []), ...general]);
      }
    } catch (error) {
      for (const row of batch) errors.set(row.main.nmID, [error.message]);
    }
  }

  let pending = plan;
  let readError = "";
  const actual = new Map();
  for (const delay of verifyDelays) {
    if (!pending.length) break;
    if (delay) await W.sleep(delay);
    try {
      for (const [id, ids] of await read(pending)) actual.set(id, ids);
      pending = pending.filter(row => !sameRecommendations(actual.get(row.main.nmID), row.draft));
      readError = "";
    } catch (error) {
      readError = error.message;
    }
  }

  return {
    results: plan.map(row => {
      const id = row.main.nmID;
      const ids = actual.get(id);
      const writeErrors = errors.get(id) || [];
      const replacementUnconfirmed = writeErrors.length && sameRecommendations(row.base, row.draft);
      const confirmed = ids != null && sameRecommendations(ids, row.draft) && !replacementUnconfirmed;
      const detail = [...writeErrors, readError].filter(Boolean).join(" · ");
      return {
        ...row,
        actual: ids,
        confirmed,
        error: confirmed ? "" : detail || "WB пока не подтвердил новый список.",
      };
    }),
  };
}
