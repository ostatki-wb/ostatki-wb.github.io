import * as W from "./wb.js";
import { find, index } from "./cards.js";
import { SOURCES, STOCK_TYPE } from "./report.js";
import { parseArticleColumn } from "./excel.js";
import { planFavoriteApplication, planReplacement, sameRecommendations as same, saveRecommendationBatch, withFavorites } from "./recommendation-batch.js";
import { loadAutomaticRecommendations, planAutomaticReview, recheckAutomaticReview } from "./recommendation-auto.js";
import { createRecommendationSchedule } from "./recommendation-schedule.js";

function findArticle(article, catalog) {
  const nmId = /^\d+$/.test(article) ? Number(article) : null;
  return find(article, catalog) || (nmId ? find(nmId, catalog) : null);
}

export function checkAdditions(text, mainId, draft, catalog) {
  const articles = text.trim().split(/[\r\n,;]+/).flatMap(line => {
    const article = line.trim();
    return findArticle(article, catalog) ? [article] : article.split(/\s+/).filter(Boolean);
  });
  const ids = new Set(draft);
  const missing = new Set();
  const errors = [];
  for (const article of articles) {
    const card = findArticle(article, catalog);
    if (!card) missing.add(article);
    else if (card.nmID === mainId) errors.push("Основной товар нельзя рекомендовать в его собственной карточке.");
    else ids.add(card.nmID);
  }
  if (missing.size) errors.push(`В каталоге магазина не найдены: ${[...missing].join(", ")}.`);
  if (ids.size > W.MAX_RECOMMENDATIONS) errors.push(`WB разрешает до ${W.MAX_RECOMMENDATIONS} рекомендаций на товар.`);
  return { ids: [...ids], errors: [...new Set(errors)], missing: missing.size > 0 };
}

export async function saveRecommendations(token, mainId, base, draft, {
  replaceWhole = false, favorites = [], verifyDelays = [0, 1500, 3500], ...options
} = {}) {
  const includeFavorites = ids => favorites.some(id => id !== mainId) ? withFavorites(mainId, ids, favorites) : ids;
  draft = includeFavorites(draft);
  const read = () => W.fetchRecommendations(token, mainId, options);
  const before = await read();
  if (!same(before, base)) {
    if (replaceWhole) return { actual: before, draft, changedOnWB: true };
    const retained = before.filter(id => !base.includes(id) || draft.includes(id));
    const added = draft.filter(id => !base.includes(id));
    return { actual: before, draft: includeFavorites([...new Set([...retained, ...added])]), changedOnWB: true };
  }

  let writeError;
  try {
    await W.replaceRecommendations(token, mainId, draft, options);
  } catch (e) {
    if (e.status >= 400 && e.status < 500) throw e;
    writeError = e;
  }

  let actual, readError;
  for (const delay of verifyDelays) {
    if (delay) await W.sleep(delay);
    try {
      actual = await read();
      readError = null;
      if (same(actual, draft)) break;
    } catch (e) {
      readError = e;
    }
  }
  const replacementUnconfirmed = replaceWhole && writeError && same(before, draft);
  const confirmed = actual != null && same(actual, draft) && !replacementUnconfirmed;
  const error = [writeError?.message, readError?.message].filter(Boolean).join(" ");
  return { actual, draft, confirmed, error };
}

export function createRecommendations({ shop, cache, isBusy, setBusy, esc, workList, favoritesList, orderSelection, orderDatesLabel }) {
  const el = id => document.getElementById(id);
  const mainInput = el("recommendationMain");
  const text = el("recommendationText");
  const list = el("recommendationList");
  const editor = el("recommendationEditor");
  const open = el("recommendationOpen");
  const mainImport = el("recommendationMainImport");
  const check = el("recommendationCheck");
  const replace = el("recommendationReplace");
  const apply = el("recommendationApply");
  const workItems = el("recommendationWorkList");
  const selectAll = el("recommendationSelectAll");
  const removeAll = el("recommendationRemoveAll");
  const batchAuto = el("recommendationBatchAuto");
  const singleAuto = el("recommendationSingleAuto");
  const batchImport = el("recommendationBatchImport");
  const singleImport = el("recommendationSingleImport");
  const batchFile = el("recommendationBatchFile");
  const favoriteInput = el("recommendationFavoriteInput");
  const favoriteAdd = el("recommendationFavoriteAdd");
  const favoriteApply = el("recommendationFavoriteApply");
  const favoriteItems = el("recommendationFavoriteList");
  const previewApply = el("recommendationPreviewApply");
  const clearEmpty = el("recommendationClearEmpty");
  const source = () => shop()?.source || "all";
  const stocks = () => cache()?.stocks?.[source()];
  const working = new Map();
  const selected = new Set();
  let favorites = [];
  let current = null;
  let batch = null;
  let fileTargets = [];
  let previewOpener = null;
  let cachedCards, cachedIndex, freshIndex;

  function catalog() {
    if (cachedCards !== cache()?.cards || !cachedIndex) {
      cachedCards = cache()?.cards;
      cachedIndex = index(cachedCards || []);
      freshIndex = null;
    }
    return freshIndex || cachedIndex;
  }

  function message(id, value = "", error = false) {
    const node = el(id);
    node.textContent = value;
    node.classList.toggle("error", error);
  }

  const lookupMessage = (value, error) => message("recommendationLookupMessage", value, error);
  const editMessage = (value, error) => message("recommendationEditMessage", value, error);
  const batchMessage = (value, error) => message("recommendationBatchMessage", value, error);
  const favoriteMessage = (value, error) => message("recommendationFavoriteMessage", value, error);
  const previewMessage = (value, error) => message("recommendationPreviewMessage", value, error);
  const draftWithFavorites = () => favorites.some(id => id !== current.main.nmID)
    ? withFavorites(current.main.nmID, current.draft, favorites) : current.draft;
  const hasDraft = () => current && (current.replaceWhole || !same(current.base, draftWithFavorites()));
  const pendingEdit = () => !!text.value.trim() || (current && (current.replaceWhole || !same(current.base, current.draft)));
  const editorItems = () => {
    const { base, replaceWhole } = current;
    const draft = draftWithFavorites();
    return [...new Set(replaceWhole || favorites.length ? [...draft, ...base] : [...base, ...draft])];
  };
  const articleLabel = card => card.vendorCode || `WB ${card.nmID}`;
  const selectedMains = () => [...selected].map(id => working.get(id));
  const schedule = createRecommendationSchedule({
    shop, isBusy, selectedMains, orderSelection, orderDatesLabel,
    label: id => articleLabel(working.get(id) || catalog().byNm.get(id) || { nmID: id }),
    favoriteIds: () => favorites, onFavorites: setFavorites,
  });
  const selectedPlan = () => batch?.plan.filter(row =>
    !batch.automatic || row.draft.length || clearEmpty.checked) || [];

  function sync() {
    const busy = isBusy();
    el("recommendationLookupFields").disabled = busy || !shop();
    el("recommendationEditFields").disabled = busy;
    el("recommendationWorkFields").disabled = busy;
    el("recommendationFavoriteFields").disabled = busy || !shop();
    el("recommendationPreviewFields").disabled = busy;
    open.disabled = !mainInput.value.trim();
    check.disabled = replace.disabled = !text.value.trim();
    apply.disabled = !hasDraft() || !!text.value.trim() || draftWithFavorites().length > W.MAX_RECOMMENDATIONS;
    batchAuto.disabled = batchImport.disabled = !selected.size;
    favoriteAdd.disabled = !favoriteInput.value.trim();
    favoriteApply.disabled = !favorites.length || !selected.size;
    el("recommendationFavoriteHint").textContent = selected.size
      ? "Обновляет рекомендации, уже записанные в WB."
      : "Отметьте основные артикулы, чтобы обновить их рекомендации в WB.";
    previewApply.disabled = !selectedPlan().length || !!batch?.results;
    schedule.render();
    selectAll.checked = !!working.size && selected.size === working.size;
    selectAll.indeterminate = !!selected.size && !selectAll.checked;
    el("recommendationSelectionCount").textContent = `Выбрано ${selected.size} из ${working.size}`;
  }

  function renderFavorites() {
    const { byNm } = catalog();
    favoriteItems.hidden = !favorites.length;
    el("recommendationFavoriteCount").textContent = `${favorites.length} из ${W.MAX_RECOMMENDATIONS}`;
    favoriteItems.innerHTML = favorites.map(id => {
      const card = byNm.get(id);
      const label = esc(articleLabel(card || { nmID: id }));
      return `<li class="recommendation-work-item recommendation-favorite-item">
        <span><strong>${label}</strong>${card?.title ? ` <span class="muted">${esc(card.title)}</span>` : ""}</span>
        <button type="button" class="ghost" data-favorite-remove="${id}" aria-label="Убрать ${label} из избранного">Убрать</button>
      </li>`;
    }).join("");
  }

  function setFavorites(ids) {
    if (same(favorites, ids)) return;
    favorites = ids;
    favoritesList(ids);
    if (batch && !batch.results) {
      clearPreview();
      favoriteMessage("Избранное изменилось. Сформируйте предпросмотр заново.");
    }
    render();
  }

  function renderWorking() {
    el("recommendationWork").hidden = !working.size;
    workItems.innerHTML = [...working.values()].map(card => {
      const { nmID, title } = card;
      const label = esc(articleLabel(card));
      return `<li class="recommendation-work-item">
        <label class="recommendation-selection">
          <input type="checkbox" data-main-select="${nmID}"${selected.has(nmID) ? " checked" : ""}>
          <span><strong>${label}</strong>${title ? ` <span class="muted">${esc(title)}</span>` : ""}</span>
        </label>
        <button type="button" class="ghost" data-main-open="${nmID}" aria-label="Открыть ${label}">Открыть</button>
        <button type="button" class="ghost" data-main-remove="${nmID}" aria-label="Убрать ${label} из рабочего списка">Убрать</button>
      </li>`;
    }).join("");
    sync();
  }

  function addToWork(cards) {
    const before = working.size;
    for (const { nmID, vendorCode, title } of cards) {
      if (!working.has(nmID)) working.set(nmID, { nmID, vendorCode, title });
    }
    if (working.size !== before) {
      workList([...working.values()]);
      renderWorking();
    }
    return working.size - before;
  }

  function renderPreview() {
    el("recommendationPreview").hidden = !batch;
    sync();
    if (!batch) return;
    const { plan, excelCards, file, automatic, favoritesOnly, periodLabel, results, skipped = [] } = batch;
    const sourceLabel = automatic ? "Автоподбор" : favoritesOnly ? "Избранные" : file;
    const confirmed = results?.filter(row => row.confirmed).length;
    const empty = automatic ? plan.filter(row => !row.draft.length).length : 0;
    const summary = results
      ? `${sourceLabel} · WB подтвердил ${confirmed} из ${results.length}`
      : `${sourceLabel} · карточек для полной замены — ${selectedPlan().length}`;
    el("recommendationPreviewTitle").textContent = automatic ? "Подбор рекомендаций по заказам" :
      favoritesOnly ? "Применение избранных рекомендаций" : "Замена рекомендаций из Excel";
    el("recommendationPreviewSummary").textContent = summary + (skipped.length ? ` · пропущено ${skipped.length}` : "");
    el("recommendationPreviewArticles").textContent = automatic
      ? `Заказы за ${periodLabel}. Подбираются товары в наличии.`
      : favoritesOnly ? "Избранные займут первые места в текущих списках." :
        `Рекомендации из файла — ${excelCards.map(articleLabel).join(", ")}`;
    previewApply.hidden = !!results;
    el("recommendationClearEmptyLabel").hidden = !empty || !!results;
    el("recommendationPreviewClose").textContent = results ? "Закрыть" : "Отмена";
    el("recommendationPreviewList").setAttribute("aria-label", results ? "Результат по карточкам" : "Что изменится на карточках");
    const commonIds = new Set(excelCards?.map(card => card.nmID));
    const cards = automatic?.catalog.byNm || catalog().byNm;
    const rows = (results || plan).map(row => {
      const { main, base, draft } = row;
      const status = results
        ? (row.confirmed ? "Заменено и проверено в WB" : row.error)
        : `Было ${base.length} → станет ${draft.length}${commonIds.has(main.nmID) ? " · сам товар исключён" : ""}`;
      if (!results && (automatic || favorites.length)) {
        if (!draft.length) return `<li class="recommendation-preview-item">
          <strong>${esc(articleLabel(main))}</strong><span>${automatic ? "Нет подходящих товаров в наличии" : "Итоговый список пуст"} · сейчас ${base.length}</span>
        </li>`;
        const articles = draft.map(id => `<li>${esc(articleLabel(cards.get(id) || { nmID: id }))}</li>`).join("");
        return `<li class="recommendation-preview-item">
          <details${plan.length === 1 ? " open" : ""}>
            <summary><strong>${esc(articleLabel(main))}</strong> · ${esc(status)}</summary>
            <ol>${articles}</ol>
          </details>
        </li>`;
      }
      return `<li class="recommendation-preview-item${results && !row.confirmed ? " error" : ""}">
        <strong>${esc(articleLabel(main))}</strong><span>${esc(status)}</span>
      </li>`;
    });
    const skippedRows = skipped.map(row => `<li class="recommendation-preview-item error">
      <strong>${esc(articleLabel(row.main))}</strong><span>${esc(row.error)}</span>
    </li>`);
    el("recommendationPreviewList").innerHTML = [...rows, ...skippedRows].join("");
  }

  function clearPreview() {
    batch = null;
    clearEmpty.checked = false;
    previewMessage();
    renderPreview();
  }

  function stockFor(id) {
    const snapshot = stocks();
    if (Object.hasOwn(snapshot || {}, id)) return snapshot[id];
    if (snapshot && cachedIndex.byNm.has(id)) return 0;
    return current.stocks.get(id) ?? null;
  }

  function explainPending() {
    let hint = "";
    if (text.value.trim()) hint = "Выберите, как использовать введённые артикулы.";
    else if (current && draftWithFavorites().length > W.MAX_RECOMMENDATIONS) hint = `Оставьте до ${W.MAX_RECOMMENDATIONS} товаров перед применением.`;
    else if (current?.replaceWhole) hint = "После применения весь список будет записан заново в указанном порядке.";
    el("recommendationPending").textContent = hint;
  }

  function render() {
    editor.hidden = !current;
    sync();
    renderFavorites();
    if (!current) return;
    const { main, base } = current;
    const draft = draftWithFavorites();
    const cards = catalog().byNm;
    el("recommendationProduct").textContent = [main.vendorCode, `WB ${main.nmID}`, main.title].filter(Boolean).join(" · ");
    const added = draft.filter(id => !base.includes(id)).length;
    const removed = base.filter(id => !draft.includes(id)).length;
    el("recommendationCount").textContent = hasDraft()
      ? `Было ${base.length} · станет ${draft.length} из ${W.MAX_RECOMMENDATIONS} · добавить ${added} · убрать ${removed}`
      : `${base.length} из ${W.MAX_RECOMMENDATIONS}`;
    const ids = editorItems();
    list.hidden = !ids.length;
    el("recommendationEmpty").hidden = !!ids.length;
    if (ids.every(id => stockFor(id) != null)) message("recommendationStockMessage");
    const snapshotTime = stocks() && cache()?.updated;
    const stockTime = snapshotTime ? ` · данные сайта от ${snapshotTime}` : "";
    el("recommendationStockSource").textContent = ids.length ? `${SOURCES[source()]}${stockTime}` : "";
    list.innerHTML = ids.map(id => {
      const card = cards.get(id);
      const article = card?.vendorCode || `WB ${id}`;
      const detail = [card?.vendorCode ? `WB ${id}` : "", card?.title].filter(Boolean).join(" · ");
      const count = stockFor(id);
      const pendingRemoval = !draft.includes(id);
      const label = pendingRemoval ? "Вернуть" : "Убрать";
      const change = pendingRemoval ? "Будет убран" : (!base.includes(id) ? "Будет добавлен" : "");
      const action = favorites.includes(id) && id !== main.nmID
        ? `<span class="recommendation-change">Избранное</span>`
        : `<button type="button" class="ghost" data-recommendation="${id}" aria-label="${label} ${esc(article)}">${label}</button>`;
      return `<li class="recommendation-item">
        <div class="recommendation-article"><strong>${esc(article)}</strong>${detail ? `<div class="muted">${esc(detail)}</div>` : ""}${change ? `<span class="recommendation-change">${change}</span>` : ""}</div>
        <span class="recommendation-quantity${count === 0 ? " zero" : ""}">${count == null ? "Нет данных" : `${esc(count)} шт.`}</span>
        ${action}
      </li>`;
    }).join("");
    explainPending();
  }

  async function loadStocks() {
    const ids = editorItems().filter(id => stockFor(id) == null);
    const status = "recommendationStockMessage";
    message(status);
    if (!ids.length) return;
    message(status, "Загружаю остатки из WB…");
    try {
      const quantities = await W.fetchStocks(shop().token, STOCK_TYPE[source()], { nmIDs: ids, retries: 0 });
      for (const id of ids) current.stocks.set(id, quantities[id] ?? 0);
      message(status);
    } catch (e) {
      message(status, `Не удалось загрузить часть остатков. ${e.message}`, true);
    }
    render();
  }

  async function refreshCatalog(progress) {
    progress("Загружаю каталог магазина из WB…");
    freshIndex = index(await W.fetchCards(shop().token, { progress }));
    return freshIndex;
  }

  async function importArticles(file, progress) {
    const articles = await parseArticleColumn(await file.arrayBuffer(), window.ExcelJS);
    let cards = articles.map(article => findArticle(article, catalog()));
    if (cards.includes(null) && !freshIndex) {
      const fresh = await refreshCatalog(progress);
      cards = articles.map(article => findArticle(article, fresh));
    }
    const missing = [...new Set(articles.filter((_, i) => !cards[i]))];
    if (missing.length) {
      const shown = missing.slice(0, 10).join(", ");
      const rest = missing.length > 10 ? ` и ещё ${missing.length - 10}` : "";
      throw new Error(`В магазине не найдены артикулы: ${shown}${rest}.`);
    }
    return [...new Map(cards.map(card => [card.nmID, card])).values()];
  }

  async function run(progress, action) {
    if (isBusy() || !shop()) return;
    setBusy(true);
    try { await action(); }
    catch (e) { progress(e.message, true); }
    finally { setBusy(false); }
  }

  function openMain(article, known = null) {
    if (!article || isBusy()) return;
    if (pendingEdit() && !confirm("Открыть список из WB и сбросить несохранённые изменения?")) return;
    run(lookupMessage, async () => {
      const main = known || findArticle(article, catalog()) || findArticle(article, await refreshCatalog(lookupMessage));
      if (!main) throw new Error(`Артикул «${article}» не найден в каталоге этого магазина.`);
      addToWork([main]);
      lookupMessage("Читаю рекомендации из WB…");
      const base = await W.fetchRecommendations(shop().token, main.nmID, { progress: lookupMessage });
      current = { main, base, draft: [...base], replaceWhole: false, stocks: new Map() };
      mainInput.value = article;
      text.value = "";
      text.removeAttribute("aria-invalid");
      lookupMessage();
      editMessage();
      render();
      await loadStocks();
    });
  }

  el("recommendationLookup").onsubmit = event => {
    event.preventDefault();
    openMain(mainInput.value.trim());
  };

  const mainFile = el("recommendationMainFile");
  mainImport.onclick = () => mainFile.click();
  mainFile.onchange = () => {
    const file = mainFile.files[0];
    mainFile.value = "";
    if (!file) return;
    run(lookupMessage, async () => {
      lookupMessage("Читаю основные артикулы из Excel…");
      const cards = await importArticles(file, lookupMessage);
      const added = addToWork(cards);
      lookupMessage(added ? `Добавлено в рабочий список: ${added}.` : "Все артикулы уже в рабочем списке.");
    });
  };

  selectAll.onchange = () => {
    selected.clear();
    if (selectAll.checked) for (const id of working.keys()) selected.add(id);
    clearPreview();
    renderWorking();
  };

  removeAll.onclick = () => {
    if (isBusy() || !working.size) return;
    working.clear();
    selected.clear();
    fileTargets = [];
    workList([]);
    clearPreview();
    batchMessage();
    renderWorking();
    lookupMessage("Рабочий список очищен.");
    mainImport.focus();
  };

  workItems.onchange = event => {
    const input = event.target.closest("[data-main-select]");
    if (!input) return;
    const id = Number(input.dataset.mainSelect);
    if (input.checked) selected.add(id);
    else selected.delete(id);
    clearPreview();
  };

  workItems.onclick = event => {
    const openButton = event.target.closest("[data-main-open]");
    const removeButton = event.target.closest("[data-main-remove]");
    if (openButton) {
      const card = working.get(Number(openButton.dataset.mainOpen));
      openMain(articleLabel(card), card);
    } else if (removeButton) {
      const id = Number(removeButton.dataset.mainRemove);
      working.delete(id);
      selected.delete(id);
      workList([...working.values()]);
      clearPreview();
      renderWorking();
      mainInput.focus();
    }
  };

  el("recommendationFavorites").onsubmit = event => {
    event.preventDefault();
    const article = favoriteInput.value.trim();
    if (!article) return;
    run(favoriteMessage, async () => {
      await schedule.refresh(true);
      let card = findArticle(article, catalog());
      if (!card && !freshIndex) card = findArticle(article, await refreshCatalog(favoriteMessage));
      if (!card) {
        favoriteInput.setAttribute("aria-invalid", "true");
        throw new Error(`Артикул «${article}» не найден в каталоге этого магазина.`);
      }
      if (favorites.includes(card.nmID)) {
        favoriteMessage("Этот артикул уже в избранном.");
        return;
      }
      if (favorites.length >= W.MAX_RECOMMENDATIONS) {
        throw new Error(`В избранное можно добавить до ${W.MAX_RECOMMENDATIONS} товаров.`);
      }
      const next = [...favorites, card.nmID];
      favoriteMessage("Сохраняю избранное…");
      await schedule.saveFavorites(next, favorites);
      favoriteInput.value = "";
      setFavorites(next);
      favoriteMessage("Добавлено в избранное.");
    }).then(() => favoriteInput.focus());
  };

  favoriteItems.onclick = event => {
    const button = event.target.closest("[data-favorite-remove]");
    if (!button) return;
    const id = Number(button.dataset.favoriteRemove);
    run(favoriteMessage, async () => {
      await schedule.refresh(true);
      const next = favorites.filter(item => item !== id);
      favoriteMessage("Сохраняю избранное…");
      await schedule.saveFavorites(next, favorites);
      setFavorites(next);
      favoriteMessage("Убрано из избранного.");
    }).then(() => favoriteInput.focus());
  };

  favoriteApply.onclick = () => {
    const mains = selectedMains();
    if (!mains.length || !favorites.length) return;
    run(favoriteMessage, async () => {
      await schedule.refresh(true);
      if (!favorites.length) return;
      clearPreview();
      previewOpener = favoriteApply;
      favoriteMessage("Читаю текущие рекомендации из WB…");
      const before = await W.fetchRecommendationLists(shop().token, mains.map(card => card.nmID), { progress: favoriteMessage });
      const plan = planFavoriteApplication(mains, before, favorites);
      showPreview({ plan, favoritesOnly: true }, favoriteMessage);
    });
  };

  function chooseReplacementFile(mains, button) {
    if (isBusy() || !mains.length) return;
    fileTargets = mains;
    previewOpener = button;
    batchFile.click();
  }

  batchImport.onclick = () => chooseReplacementFile(selectedMains(), batchImport);
  singleImport.onclick = () => chooseReplacementFile([current.main], singleImport);
  batchAuto.onclick = () => prepareAutomaticPreview(selectedMains(), batchAuto, batchMessage);
  singleAuto.onclick = () => prepareAutomaticPreview([current.main], singleAuto, editMessage);
  batchFile.onchange = () => {
    const file = batchFile.files[0];
    const mains = fileTargets;
    const progress = previewOpener === singleImport ? editMessage : batchMessage;
    batchFile.value = "";
    fileTargets = [];
    if (!file || !mains.length) return;
    run(progress, async () => {
      await schedule.refresh(true);
      clearPreview();
      batchMessage();
      progress("Читаю рекомендации из Excel…");
      const cards = await importArticles(file, progress);
      progress("Читаю текущие рекомендации из WB…");
      const before = await W.fetchRecommendationLists(shop().token, mains.map(card => card.nmID), { progress });
      const plan = planReplacement(mains, cards.map(card => card.nmID), before, favorites);
      showPreview({ plan, excelCards: cards, file: file.name }, progress);
    });
  };

  function showPreview(preview, progress) {
    batch = preview;
    progress();
    renderPreview();
    el("recommendationPreviewTitle").focus();
  }

  function prepareAutomaticPreview(mains, opener, progress) {
    if (!mains.length) return;
    run(progress, async () => {
      await schedule.refresh(true);
      previewOpener = opener;
      clearPreview();
      batchMessage();
      const store = shop();
      const picked = await loadAutomaticRecommendations(store.token, mains, {
        period: orderSelection(store), source: source(), favorites,
      }, { progress });
      freshIndex = picked.input.catalog;
      const review = await planAutomaticReview(store.token, picked, { progress });
      showPreview({ ...review, automatic: picked.input, periodLabel: orderDatesLabel(picked.input.orders) }, progress);
    });
  }

  clearEmpty.onchange = renderPreview;

  el("recommendationPreviewClose").onclick = () => {
    clearPreview();
    if (previewOpener && !previewOpener.disabled) previewOpener.focus();
  };

  previewApply.onclick = () => {
    if (previewApply.disabled || !batch || batch.results || isBusy()) return;
    const reviewed = batch;
    const plan = selectedPlan();
    const replacesOpenCard = current && plan.some(row => row.main.nmID === current.main.nmID);
    if (replacesOpenCard && pendingEdit() && !confirm("Заменить рекомендации и сбросить несохранённые правки открытой карточки?")) return;
    run(previewMessage, async () => {
      await schedule.refresh(true);
      if (batch !== reviewed) return;
      if (batch.automatic) {
        const updated = await recheckAutomaticReview(shop().token, batch.automatic, batch.plan, { progress: previewMessage });
        if (updated) {
          Object.assign(batch, updated);
          clearEmpty.checked = false;
          renderPreview();
          previewMessage("Подбор изменился после проверки остатков. Проверьте новый список перед заменой.");
          el("recommendationPreviewTitle").focus();
          return;
        }
      }
      previewMessage("Сверяю списки с WB, сохраняю и проверяю изменения…");
      const result = await saveRecommendationBatch(shop().token, plan, { progress: previewMessage });
      if (result.changedOnWB) {
        const byMain = new Map(result.plan.map(row => [row.main.nmID, row]));
        batch.plan = batch.plan.map(row => byMain.get(row.main.nmID) || row);
        if (batch.favoritesOnly) {
          const before = new Map(batch.plan.map(row => [row.main.nmID, row.base]));
          batch.plan = planFavoriteApplication(batch.plan.map(row => row.main), before, favorites);
        }
        previewMessage("Списки в WB изменились. Проверьте обновлённый план перед заменой.");
        renderPreview();
        return;
      }

      batch.results = result.results;
      previewMessage();
      renderPreview();
      el("recommendationPreviewTitle").focus();
      const updated = current && result.results.find(row => row.main.nmID === current.main.nmID);
      if (updated?.actual != null && (updated.confirmed || !pendingEdit())) {
        current.base = updated.actual;
        current.draft = [...updated.actual];
        current.replaceWhole = false;
        text.value = "";
        text.removeAttribute("aria-invalid");
        editMessage(updated.confirmed ? "Рекомендации заменены и проверены в WB." : updated.error, !updated.confirmed);
        render();
        await loadStocks();
      }
    });
  };

  el("recommendationEdit").onsubmit = event => {
    event.preventDefault();
    if (!current || !text.value.trim()) return;
    const replaceWhole = event.submitter === replace;
    run(editMessage, async () => {
      const { main, base, draft } = current;
      const start = replaceWhole ? withFavorites(main.nmID, [], favorites) : draftWithFavorites();
      let review = checkAdditions(text.value, main.nmID, start, catalog());
      if (review.missing && !freshIndex) {
        review = checkAdditions(text.value, main.nmID, start, await refreshCatalog(editMessage));
      }
      if (replaceWhole && !review.ids.length && !review.errors.length) review.errors.push("Укажите артикулы для нового списка.");
      if (review.errors.length) {
        text.setAttribute("aria-invalid", "true");
        throw new Error(review.errors.join(" "));
      }
      current.replaceWhole = replaceWhole || current.replaceWhole;
      current.draft = current.replaceWhole
        ? review.ids
        : [...new Set([...base.filter(id => review.ids.includes(id)), ...review.ids])];
      text.value = "";
      text.removeAttribute("aria-invalid");
      editMessage(!replaceWhole && same(draft, current.draft)
        ? "Все указанные товары уже в списке."
        : "Проверьте итоговый список перед применением.");
      render();
      await loadStocks();
    });
  };

  list.onclick = event => {
    const button = event.target.closest("[data-recommendation]");
    if (!button || isBusy()) return;
    const id = Number(button.dataset.recommendation);
    const selected = new Set(draftWithFavorites());
    if (!selected.delete(id)) {
      if (favorites.some(item => item !== current.main.nmID) && selected.size >= W.MAX_RECOMMENDATIONS) {
        editMessage("Уберите одну из обычных рекомендаций, чтобы освободить место.", true);
        return;
      }
      selected.add(id);
    }
    current.draft = editorItems().filter(item => selected.has(item));
    editMessage();
    render();
    (list.querySelector(`[data-recommendation="${id}"]`) || text).focus();
  };

  apply.onclick = () => {
    if (apply.disabled) return;
    run(editMessage, async () => {
      await schedule.refresh(true);
      if (apply.disabled) return;
      editMessage("Сверяю список с WB и применяю изменения…");
      const { main, base, draft, replaceWhole } = current;
      const result = await saveRecommendations(shop().token, main.nmID, base, draft, { replaceWhole, favorites, progress: editMessage });
      current.base = result.actual ?? base;
      current.draft = result.draft;
      if (result.changedOnWB) {
        editMessage(hasDraft()
          ? "Список в WB изменился. Проверьте обновлённый список перед применением."
          : "Список в WB уже совпадает с итоговым.");
      } else if (result.confirmed) {
        current.replaceWhole = false;
        editMessage(result.error ? `Список в WB совпадает с итоговым. WB вернул сообщение об ошибке. ${result.error}` : "Изменения применены. Список проверен в WB.", !!result.error);
      } else {
        editMessage(`WB пока не подтвердил итоговый список. ${result.error || "Сверьте изменения и повторите применение."}`, true);
      }
      render();
      await loadStocks();
    });
  };

  mainInput.oninput = () => { lookupMessage(); sync(); };
  favoriteInput.oninput = () => {
    favoriteInput.removeAttribute("aria-invalid");
    favoriteMessage();
    sync();
  };
  text.oninput = () => {
    text.removeAttribute("aria-invalid");
    editMessage();
    explainPending();
    sync();
  };

  return {
    sync, render, refreshSchedule: schedule.refresh,
    reset() {
      current = cachedCards = cachedIndex = freshIndex = null;
      working.clear();
      selected.clear();
      fileTargets = [];
      previewOpener = null;
      favorites = shop() ? favoritesList() || [] : [];
      if (shop()) for (const card of workList() || []) working.set(card.nmID, card);
      schedule.reset();
      clearPreview();
      renderWorking();
      mainInput.value = text.value = favoriteInput.value = "";
      text.removeAttribute("aria-invalid");
      favoriteInput.removeAttribute("aria-invalid");
      lookupMessage();
      editMessage();
      batchMessage();
      favoriteMessage();
      message("recommendationStockMessage");
      render();
    },
  };
}
