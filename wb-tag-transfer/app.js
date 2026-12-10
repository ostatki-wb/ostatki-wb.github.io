// Интерфейс утилиты «Перенос ярлыков WB».
(function () {
  "use strict";

  const Core = window.WbTagTransfer;
  const STORAGE_KEY = "wb-tag-transfer:tokens:v1";
  const SITE_STORAGE_KEY = "ostatki-wb:v1";

  const $ = sel => document.querySelector(sel);
  const $$ = sel => [...document.querySelectorAll(sel)];
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));

  function plural(n, forms) {
    const abs = Math.abs(n) % 100;
    const mod = abs % 10;
    if (abs > 10 && abs < 20) return forms[2];
    if (mod > 1 && mod < 5) return forms[1];
    if (mod === 1) return forms[0];
    return forms[2];
  }

  function timeNow() {
    const d = new Date();
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  const state = {
    demoMode: false,
    scanning: false,
    transferring: false,
    abortController: null,
    plan: null,
    activeTab: "ready",
    search: "",
    selectedNmIds: new Set(),
    enabledTags: new Set(),
    rowStatuses: new Map(), // nmID -> { status, detail }
    lastResult: null,
    logVisible: true,
    swappedVisual: false,
    tokensExpanded: true,
    scanError: "",
    siteShops: [],
  };

  // ---------- Storage (безопасно для file:// и Safari Private Mode) ----------

  function readSiteShops() {
    try {
      const raw = localStorage.getItem(SITE_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.shops)) return [];
      return parsed.shops
        .filter(s => s && typeof s === "object" && typeof s.token === "string" && s.token.trim())
        .map((s, idx) => {
          const token = Core.cleanToken(s.token);
          return {
            id: String(s.id || `shop-${idx}`),
            name: String(s.name || s.sellerName || "Магазин").trim(),
            sellerName: String(s.sellerName || "").trim(),
            token,
            info: Core.inspectToken(token),
          };
        });
    } catch {
      return [];
    }
  }

  function findSiteShopByToken(rawToken) {
    const cleaned = Core.cleanToken(rawToken);
    if (!cleaned) return null;
    return state.siteShops.find(s => s.token === cleaned) || null;
  }

  function renderSiteShopPickers() {
    state.siteShops = readSiteShops();
    const hasShops = state.siteShops.length > 0;
    $("#sourceShopPicker").hidden = !hasShops;
    $("#targetShopPicker").hidden = !hasShops;
    if (!hasShops) return;

    const optionsHtml = `<option value="">Выбрать магазин из «Остатки WB» (или ввести вручную)</option>` +
      state.siteShops.map(s => {
        const suffix = s.info.valid
          ? ` (${s.info.isReadOnly === true ? "только чтение" : s.info.tokenType} · ${s.info.hint})`
          : "";
        return `<option value="${esc(s.id)}">${esc(s.name)}${esc(suffix)}</option>`;
      }).join("");

    $("#sourceSiteShop").innerHTML = optionsHtml;
    $("#targetSiteShop").innerHTML = optionsHtml;
    syncSiteShopSelects();
  }

  function syncSiteShopSelects() {
    if (!state.siteShops.length) return;
    const srcMatch = findSiteShopByToken($("#sourceToken").value);
    const tgtMatch = findSiteShopByToken($("#targetToken").value);
    $("#sourceSiteShop").value = srcMatch ? srcMatch.id : "";
    $("#targetSiteShop").value = tgtMatch ? tgtMatch.id : "";
  }

  function readSavedTokens() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return {
          remember: Boolean(parsed.remember),
          source: typeof parsed.source === "string" ? parsed.source : "",
          target: typeof parsed.target === "string" ? parsed.target : "",
        };
      }
    } catch {}
    return null;
  }

  function persistTokensIfEnabled() {
    const remember = $("#rememberTokens").checked;
    try {
      if (!remember) {
        localStorage.removeItem(STORAGE_KEY);
        return;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        remember: true,
        source: $("#sourceToken").value,
        target: $("#targetToken").value,
      }));
    } catch {}
  }

  // ---------- Toasts ----------

  function toast(message) {
    const region = $("#toastRegion");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = message;
    region.appendChild(el);
    requestAnimationFrame(() => el.classList.add("is-visible"));
    setTimeout(() => {
      el.classList.remove("is-visible");
      setTimeout(() => el.remove(), 260);
    }, 2600);
  }

  // ---------- Token inputs & live JWT inspection ----------

  function getTokenInfos() {
    const sourceInfo = Core.inspectToken($("#sourceToken").value);
    const targetInfo = Core.inspectToken($("#targetToken").value);
    return {
      sourceInfo,
      targetInfo,
      pair: Core.validateTokenPair(sourceInfo, targetInfo),
    };
  }

  function renderTokenMeta(el, bayEl, info, role) {
    bayEl.classList.remove("is-valid", "is-error");
    el.classList.remove("is-err");

    if (info.empty) {
      el.textContent = role === "source"
        ? "Подойдёт токен категории «Контент» (можно «Только чтение»)."
        : "Нужен персональный токен категории «Контент» с правом записи.";
      return;
    }

    if (!info.valid || info.isExpired) {
      bayEl.classList.add("is-error");
      el.classList.add("is-err");
      el.textContent = info.error;
      return;
    }

    bayEl.classList.add("is-valid");
    const chips = [];

    if (info.isBase) {
      chips.push(`<span class="meta-chip warn">Базовый (лимит 2/час)</span>`);
    } else {
      chips.push(`<span class="meta-chip">${esc(info.tokenType)}</span>`);
    }

    if (info.isReadOnly === true) {
      const cls = role === "target" ? "err" : "ok";
      const label = role === "target" ? "Только чтение — запись недоступна" : "Только чтение";
      chips.push(`<span class="meta-chip ${cls}">${label}</span>`);
    } else if (info.isReadOnly === false) {
      chips.push(`<span class="meta-chip ok">Чтение и запись</span>`);
    }

    chips.push(`<span class="meta-code">ID ${esc(info.sid.slice(0, 8))}… · ${esc(info.hint)}</span>`);
    el.innerHTML = chips.join("");
  }

  function isPlanStaleForTokens(infos = getTokenInfos()) {
    if (!state.plan || state.demoMode) return false;
    const { sourceInfo, targetInfo } = infos;
    return !sourceInfo.valid || !targetInfo.valid
      || sourceInfo.isExpired || targetInfo.isExpired
      || sourceInfo.sid !== state.plan.sourceStore.sid
      || targetInfo.sid !== state.plan.targetStore.sid;
  }

  function syncTokenUI() {
    const sourceVal = $("#sourceToken").value;
    const targetVal = $("#targetToken").value;
    $('[data-clear="sourceToken"]').hidden = !sourceVal;
    $('[data-clear="targetToken"]').hidden = !targetVal;

    const infos = getTokenInfos();
    const { sourceInfo, targetInfo, pair } = infos;
    renderTokenMeta($("#sourceMeta"), $("#sourceBay"), sourceInfo, "source");
    renderTokenMeta($("#targetMeta"), $("#targetBay"), targetInfo, "target");

    const alertsBox = $("#pairAlerts");
    const alertHtml = [];

    if (state.scanError) {
      alertHtml.push(`<div class="inline-alert inline-alert-err">${esc(state.scanError)}</div>`);
    }

    if (sourceInfo.valid && targetInfo.valid && sourceInfo.sid === targetInfo.sid) {
      $("#sourceBay").classList.add("is-error");
      $("#targetBay").classList.add("is-error");
      alertHtml.push(`<div class="inline-alert inline-alert-err">Оба токена относятся к одному и тому же кабинету WB (${esc(sourceInfo.sid.slice(0, 8))}…). Вставьте токены двух разных магазинов.</div>`);
    }

    if (isPlanStaleForTokens(infos)) {
      alertHtml.push(`<div class="inline-alert inline-alert-warn">Токены изменились после последней сверки. Нажмите «Сравнить магазины», чтобы пересчитать план для выбранных кабинетов.</div>`);
    }

    for (const warn of pair.warnings) {
      alertHtml.push(`<div class="inline-alert inline-alert-warn">${esc(warn)}</div>`);
    }

    alertsBox.innerHTML = alertHtml.join("");
    alertsBox.hidden = alertHtml.length === 0;

    const busy = state.scanning || state.transferring;
    $("#btnScan").disabled = busy || !pair.canScan;
    $("#btnSwap").disabled = busy;
    $("#sourceToken").disabled = busy;
    $("#targetToken").disabled = busy;
    $("#sourceSiteShop").disabled = busy;
    $("#targetSiteShop").disabled = busy;
    $("#btnDemo").disabled = busy;
    $("#btnEmptyDemo").disabled = busy;
    syncSiteShopSelects();

    if (state.plan && !state.demoMode) {
      renderDock();
    }
  }

  // ---------- Plan & Selection ----------

  function syncBridgeLayout() {
    const hasPlan = Boolean(state.plan);
    const showExpanded = !hasPlan || state.tokensExpanded || state.scanning || Boolean(state.scanError);
    $("#bridgeCompact").hidden = !hasPlan;
    $("#bridgeExpanded").hidden = !showExpanded;
    $("#bridgePanel").classList.toggle("is-compact", hasPlan && !showExpanded);
    const toggleBtn = $("#btnToggleTokens");
    toggleBtn.textContent = showExpanded ? "Скрыть токены" : "Токены";
    toggleBtn.disabled = state.scanning || state.transferring;
    $("#btnRescan").disabled = state.scanning || state.transferring;
  }

  function applyLoadedPlan(plan, { demo = false } = {}) {
    state.demoMode = demo;
    state.plan = plan;
    state.activeTab = "ready";
    state.search = "";
    $("#searchInput").value = "";
    state.selectedNmIds = new Set(plan.ready.map(item => item.nmID));
    state.enabledTags = new Set(plan.transferableTags.map(t => t.name));
    state.rowStatuses = new Map();
    state.lastResult = null;
    state.tokensExpanded = false;
    state.scanError = "";

    $("#demoPill").hidden = !demo;
    $("#btnDemo").textContent = demo ? "Выйти из демо" : "Попробовать на демо";

    $("#sourceSellerName").textContent = plan.sourceStore.sellerName || `ID ${plan.sourceStore.sid.slice(0, 8)}…`;
    $("#sourceSellerName").hidden = false;
    $("#targetSellerName").textContent = plan.targetStore.sellerName || `ID ${plan.targetStore.sid.slice(0, 8)}…`;
    $("#targetSellerName").hidden = false;

    $("#emptyState").hidden = true;
    $("#workspace").hidden = false;
    $("#executionPanel").hidden = true;
    $("#execLog").replaceChildren();

    syncBridgeLayout();
    renderWorkspace();
  }

  function exitDemoMode() {
    state.demoMode = false;
    state.plan = null;
    state.selectedNmIds.clear();
    state.enabledTags.clear();
    state.rowStatuses.clear();
    state.lastResult = null;
    state.tokensExpanded = true;
    state.scanError = "";
    $("#demoPill").hidden = true;
    $("#btnDemo").textContent = "Попробовать на демо";
    $("#sourceSellerName").hidden = true;
    $("#targetSellerName").hidden = true;
    $("#workspace").hidden = true;
    $("#emptyState").hidden = false;
    $("#actionDock").hidden = true;
    syncBridgeLayout();
    syncTokenUI();
  }

  function currentSelectionSummary() {
    if (!state.plan) return null;
    return Core.summarizeSelection(state.plan, state.selectedNmIds, state.enabledTags);
  }

  function renderWorkspace() {
    if (!state.plan) return;
    const plan = state.plan;
    const summary = currentSelectionSummary();

    $("#summarySourceName").textContent = plan.sourceStore.sellerName || `Кабинет ${plan.sourceStore.sid.slice(0, 8)}…`;
    $("#summarySourceCounts").textContent = `${plan.sourceStore.totalCards} карт., ${plan.sourceStore.totalTags} ярл.`;
    $("#summaryTargetName").textContent = plan.targetStore.sellerName || `Кабинет ${plan.targetStore.sid.slice(0, 8)}…`;
    $("#summaryTargetCounts").textContent = `${plan.targetStore.totalCards} карт., ${plan.targetStore.totalTags} ярл.`;

    // Метрики
    $("#metricReady").textContent = String(summary.selectedCount);
    $("#metricReadySub").textContent = summary.selectedCount === plan.ready.length
      ? `из ${plan.ready.length} найденных`
      : `выбрано из ${plan.ready.length}`;

    $("#metricCreate").textContent = String(summary.tagsToCreate.length);
    const createTile = $("#metricCreateTile");
    createTile.classList.toggle("is-danger", summary.tagLimitExceeded);
    $("#metricCreateSub").textContent = summary.tagLimitExceeded
      ? `станет ${summary.projectedTargetTags} из ${Core.TAG_LIMIT} уникальных (лимит)`
      : `станет ${summary.projectedTargetTags} из ${Core.TAG_LIMIT} уникальных`;

    $("#metricAlready").textContent = String(plan.alreadyTagged.length);
    $("#metricSkipped").textContent = String(plan.skipped.length);

    // Счётчики вкладок
    $("#tabCountReady").textContent = String(plan.ready.length);
    $("#tabCountAlready").textContent = String(plan.alreadyTagged.length);
    $("#tabCountSkipped").textContent = String(plan.skipped.length);
    const hasSourceOnly = plan.sourceOnlyTagged.length > 0;
    $("#tabBtnSourceOnly").hidden = !hasSourceOnly;
    $("#tabCountSourceOnly").textContent = String(plan.sourceOnlyTagged.length);
    if (!hasSourceOnly && state.activeTab === "sourceOnly") {
      state.activeTab = "ready";
    }

    for (const btn of $$(".seg-tab")) {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    }

    renderTagPills(summary);
    renderTable();
    renderDock(summary);
  }

  function tagCssVars(color) {
    const v = Core.resolveTagVisual(color);
    return `--tag-bg:${v.bg};--tag-border:${v.border};--tag-dot:${v.dot};--tag-ink:${v.ink}`;
  }

  function renderTagPills(summary) {
    const section = $("#tagsFilterSection");
    const tags = state.plan.transferableTags;
    section.hidden = tags.length === 0;
    if (!tags.length) return;

    const limitAlert = $("#tagLimitAlert");
    const tagIssues = [];
    if (summary.tagLimitExceeded) {
      const over = summary.projectedTargetTags - Core.TAG_LIMIT;
      tagIssues.push(`В новом магазине уже ${state.plan.targetStore.totalTags} ярлыков, а нужно создать ещё ${summary.tagsToCreate.length} (лимит WB — ${Core.TAG_LIMIT} на магазин). Отключите минимум ${over} ${plural(over, ["новый ярлык", "новых ярлыка", "новых ярлыков"])} ниже.`);
    }
    if (summary.invalidNameTags.length > 0) {
      const names = summary.invalidNameTags.map(t => `«${t.name}»`).join(", ");
      tagIssues.push(`Название ярлыка длиннее ${Core.TAG_NAME_MAX} символов (лимит WB): ${names}. Отключите их ниже, чтобы продолжить.`);
    }
    limitAlert.textContent = tagIssues.join(" ");
    limitAlert.hidden = tagIssues.length === 0;

    const container = $("#tagPills");
    container.innerHTML = tags.map(t => {
      const active = state.enabledTags.has(t.name);
      return `<button type="button" class="tag-pill-btn ${active ? "" : "is-off"}" data-tag-toggle="${esc(t.name)}" style="${tagCssVars(t.color)}" aria-pressed="${active}" ${state.transferring ? "disabled" : ""}>
        <span class="tag-dot"></span>
        <span>${esc(t.name)}</span>
        <span class="tag-pill-count">${t.count}</span>
        ${t.existsInTarget ? "" : `<span class="tag-new-badge">+создать</span>`}
      </button>`;
    }).join("");

    $("#btnTagsAll").disabled = state.transferring;
    $("#btnTagsExisting").disabled = state.transferring;
    $("#btnTagsNone").disabled = state.transferring;
  }

  function matchesSearch(item, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    if (String(item.vendorCode || "").toLowerCase().includes(q)) return true;
    if (String(item.nmID || "").includes(q)) return true;
    if (String(item.title || "").toLowerCase().includes(q)) return true;
    if (String(item.reasonText || "").toLowerCase().includes(q)) return true;
    const tagList = item.tagNames || (item.existingTags || []).map(t => t.name) || [];
    return tagList.some(name => name.toLowerCase().includes(q));
  }

  function renderProductCell(item) {
    const thumb = item.photoUrl
      ? `<img class="thumb" src="${esc(item.photoUrl)}" alt="" loading="lazy">`
      : `<div class="thumb-placeholder" aria-hidden="true">${esc((item.vendorCode || "WB").slice(0, 3))}</div>`;
    return `<div class="product-cell">
      ${thumb}
      <div class="product-info">
        <div class="sku-row">
          <span class="sku-code">${esc(item.vendorCode || "—")}</span>
          <span class="nm-id">WB ${esc(item.nmID)}</span>
        </div>
        ${item.title ? `<div class="product-title" title="${esc(item.title)}">${esc(item.title)}</div>` : ""}
      </div>
    </div>`;
  }

  function renderWbTag(tag, { dimmed = false, showNew = false } = {}) {
    return `<span class="wb-tag ${dimmed ? "is-dim" : ""}" style="${tagCssVars(tag.color)}">
      <span class="tag-dot"></span>
      <span>${esc(tag.name)}</span>
      ${showNew && !tag.existsInTarget ? `<span class="wb-tag-new">+новый</span>` : ""}
    </span>`;
  }

  function renderRowStatus(nmID, hasActiveTags, isChecked) {
    const live = state.rowStatuses.get(nmID);
    if (live) {
      const labels = {
        pending: "В очереди",
        writing: "Запись…",
        sent: "Отправлено",
        confirmed: "Подтверждено",
        unconfirmed: "Не подтверждено",
        skipped: "Пропущено",
        error: "Ошибка",
      };
      const spinner = live.status === "writing" ? `<span class="spinner" aria-hidden="true"></span>` : "";
      return `<span class="row-status ${esc(live.status)}" title="${esc(live.detail || "")}">${spinner}${labels[live.status] || esc(live.status)}</span>`;
    }
    if (!isChecked) {
      return `<span class="row-status skipped">Не выбрана</span>`;
    }
    if (!hasActiveTags) {
      return `<span class="row-status skipped">Ярлыки отключены</span>`;
    }
    return `<span class="row-status pending">Готово</span>`;
  }

  function getVisibleItems() {
    const q = state.search.trim();
    if (state.activeTab === "ready") return state.plan.ready.filter(item => matchesSearch(item, q));
    if (state.activeTab === "already") return state.plan.alreadyTagged.filter(item => matchesSearch(item, q));
    if (state.activeTab === "skipped") return state.plan.skipped.filter(item => matchesSearch(item, q));
    return state.plan.sourceOnlyTagged.filter(item => matchesSearch(item, q));
  }

  function renderTable() {
    const items = getVisibleItems();
    const thead = $("#tableHead");
    const tbody = $("#tableBody");
    const empty = $("#tableEmpty");
    const selectionBar = $("#selectionBar");
    const copyBtn = $("#btnCopyCodes");

    const isReady = state.activeTab === "ready";
    selectionBar.hidden = !isReady || state.plan.ready.length === 0;
    copyBtn.hidden = !(state.activeTab === "skipped" || state.activeTab === "sourceOnly") || items.length === 0;

    if (isReady) {
      const checkedVisible = items.filter(i => state.selectedNmIds.has(i.nmID)).length;
      const checkAll = $("#checkVisible");
      checkAll.checked = items.length > 0 && checkedVisible === items.length;
      checkAll.indeterminate = checkedVisible > 0 && checkedVisible < items.length;
      checkAll.disabled = state.transferring;
      $("#btnSelectAllReady").disabled = state.transferring;
      $("#btnClearReady").disabled = state.transferring;
      $("#selectionInfo").textContent = `Показано: ${items.length} · отмечено: ${state.selectedNmIds.size} из ${state.plan.ready.length}`;

      thead.innerHTML = `<tr>
        <th class="col-check"><span class="sr-only">Выбор</span></th>
        <th>Товар в новом магазине</th>
        <th>Ярлыки из старого магазина</th>
        <th>Статус</th>
      </tr>`;

      if (!items.length) {
        tbody.innerHTML = "";
        empty.textContent = state.search
          ? "По этому запросу ничего не найдено."
          : "Нет карточек для переноса — все совпадающие товары уже размечены или без ярлыков в старом магазине.";
        empty.hidden = false;
        return;
      }
      empty.hidden = true;

      tbody.innerHTML = items.map(item => {
        const checked = state.selectedNmIds.has(item.nmID);
        const activeTags = item.tags.filter(t => state.enabledTags.has(t.name));
        const live = state.rowStatuses.get(item.nmID);
        const rowClass = [
          !checked || activeTags.length === 0 ? "is-unchecked" : "",
          live?.status === "confirmed" ? "is-confirmed" : "",
          live?.status === "error" ? "is-error" : "",
        ].filter(Boolean).join(" ");

        return `<tr class="${rowClass}" data-nm="${item.nmID}">
          <td class="col-check">
            <input type="checkbox" class="row-check" data-row-check="${item.nmID}" ${checked ? "checked" : ""} ${state.transferring ? "disabled" : ""} aria-label="Выбрать ${esc(item.vendorCode)}">
          </td>
          <td>${renderProductCell(item)}</td>
          <td><div class="tags-cell">${item.tags.map(t => renderWbTag(t, { dimmed: !state.enabledTags.has(t.name), showNew: true })).join("")}</div></td>
          <td>${renderRowStatus(item.nmID, activeTags.length > 0, checked)}</td>
        </tr>`;
      }).join("");
      return;
    }

    if (state.activeTab === "already") {
      thead.innerHTML = `<tr>
        <th>Товар в новом магазине</th>
        <th>Уже стоят (не трогаем)</th>
        <th>В старом магазине</th>
      </tr>`;

      if (!items.length) {
        tbody.innerHTML = "";
        empty.textContent = state.search
          ? "По этому запросу ничего не найдено."
          : "В новом магазине пока нет карточек с уже проставленными ярлыками.";
        empty.hidden = false;
        return;
      }
      empty.hidden = true;

      tbody.innerHTML = items.map(item => `<tr>
        <td>${renderProductCell(item)}</td>
        <td><div class="tags-cell">${item.existingTags.map(t => renderWbTag(t)).join("")}</div></td>
        <td><span class="muted">${item.sourceTagNames.length ? esc(item.sourceTagNames.join(", ")) : "—"}</span></td>
      </tr>`).join("");
      return;
    }

    if (state.activeTab === "skipped") {
      thead.innerHTML = `<tr>
        <th>Товар в новом магазине</th>
        <th>Почему пропущен</th>
      </tr>`;

      if (!items.length) {
        tbody.innerHTML = "";
        empty.textContent = state.search ? "По этому запросу ничего не найдено." : "Пропущенных карточек нет.";
        empty.hidden = false;
        return;
      }
      empty.hidden = true;

      tbody.innerHTML = items.map(item => `<tr>
        <td>${renderProductCell(item)}</td>
        <td>
          <div class="reason-box">
            <span class="reason-main">${esc(item.reasonText)}</span>
            ${item.hint ? `<span class="reason-hint">${esc(item.hint)}</span>` : ""}
          </div>
        </td>
      </tr>`).join("");
      return;
    }

    // sourceOnly
    thead.innerHTML = `<tr>
      <th>Товар в старом магазине</th>
      <th>Ярлыки в старом магазине</th>
    </tr>`;
    if (!items.length) {
      tbody.innerHTML = "";
      empty.textContent = state.search ? "По этому запросу ничего не найдено." : "Все размеченные товары старого магазина есть в новом.";
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    const tagByName = new Map(state.plan.sourceStore.tags.map(t => [t.name, t]));
    tbody.innerHTML = items.map(item => `<tr>
      <td>${renderProductCell(item)}</td>
      <td><div class="tags-cell">${item.tagNames.map(name => renderWbTag(tagByName.get(name) || { name, color: "D1CFD7" })).join("")}</div></td>
    </tr>`).join("");
  }

  function renderDock(summary = currentSelectionSummary()) {
    const dock = $("#actionDock");
    if (!state.plan || !summary) {
      dock.hidden = true;
      return;
    }

    dock.hidden = false;
    const btn = $("#btnStartTransfer");

    if (state.transferring) {
      $("#dockHeadline").textContent = "Идёт перенос ярлыков…";
      $("#dockDetail").textContent = "Не закрывайте вкладку до завершения или нажмите «Остановить» выше.";
      btn.disabled = true;
      btn.textContent = "Выполняется…";
      return;
    }

    const infos = state.demoMode ? null : getTokenInfos();
    const pair = state.demoMode ? { canScan: true, canApply: true } : infos.pair;

    if (!state.demoMode && isPlanStaleForTokens(infos)) {
      $("#dockHeadline").textContent = "Токены изменились после сверки";
      $("#dockDetail").textContent = pair.canScan
        ? "План рассчитан для предыдущих кабинетов. Обновите сверку перед переносом."
        : "Проверьте оба токена выше и обновите сверку.";
      btn.disabled = !pair.canScan;
      btn.dataset.mode = "rescan";
      btn.textContent = "Обновить сверку";
      return;
    }

    const cardsText = `${summary.selectedCount} ${plural(summary.selectedCount, ["карточка", "карточки", "карточек"])}`;
    const newTagsText = summary.tagsToCreate.length > 0
      ? `создастся ${summary.tagsToCreate.length} ${plural(summary.tagsToCreate.length, ["новый ярлык", "новых ярлыка", "новых ярлыков"])}`
      : "все нужные ярлыки уже есть в новом магазине";

    if (summary.selectedCount === 0) {
      if (state.lastResult && state.lastResult.confirmed.length > 0 && !state.lastResult.stopped) {
        $("#dockHeadline").textContent = `Перенос выполнен: подтверждено ${state.lastResult.confirmed.length} из ${state.lastResult.requestedCount}`;
        $("#dockDetail").textContent = state.demoMode
          ? "Нажмите «Обновить сверку», чтобы сбросить демо-данные и попробовать ещё раз."
          : "Обновите сверку, чтобы увидеть актуальное состояние нового магазина.";
        btn.disabled = false;
        btn.textContent = "Обновить сверку";
        btn.dataset.mode = "rescan";
        return;
      }
      $("#dockHeadline").textContent = "Ничего не выбрано для переноса";
      $("#dockDetail").textContent = state.plan.ready.length > 0
        ? "Отметьте нужные карточки или включите ярлыки выше."
        : "У всех совпадающих товаров в новом магазине ярлыки уже проставлены.";
      btn.disabled = true;
      btn.dataset.mode = "transfer";
      btn.textContent = state.demoMode ? "Запустить демо-перенос" : "Перенести ярлыки";
      return;
    }

    btn.dataset.mode = "transfer";

    if (summary.tagLimitExceeded) {
      $("#dockHeadline").textContent = `Превышен лимит WB (${Core.TAG_LIMIT} уникальных ярлыков на магазин)`;
      $("#dockDetail").textContent = `Станет ${summary.projectedTargetTags} из ${Core.TAG_LIMIT}. Отключите лишние ярлыки выше.`;
      btn.disabled = true;
      btn.textContent = state.demoMode ? "Запустить демо-перенос" : "Перенести ярлыки";
      return;
    }

    if (summary.invalidNameTags.length > 0) {
      const names = summary.invalidNameTags.map(t => `«${t.name}»`).join(", ");
      $("#dockHeadline").textContent = `Ярлык длиннее ${Core.TAG_NAME_MAX} символов (лимит WB)`;
      $("#dockDetail").textContent = `Отключите выше: ${names}.`;
      btn.disabled = true;
      btn.textContent = state.demoMode ? "Запустить демо-перенос" : "Перенести ярлыки";
      return;
    }

    if (!state.demoMode && !pair.canApply) {
      $("#dockHeadline").textContent = `Выбрано: ${cardsText}`;
      $("#dockDetail").textContent = "Для записи нужен токен нового магазина с правами «Чтение и запись».";
      btn.disabled = true;
      btn.textContent = "Нужен токен с записью";
      return;
    }

    $("#dockHeadline").textContent = state.demoMode
      ? `Демо-перенос: ${cardsText}`
      : `Готово к переносу: ${cardsText}`;
    $("#dockDetail").textContent = `${newTagsText} · в новом магазине станет ${summary.projectedTargetTags} из ${Core.TAG_LIMIT}`;
    btn.disabled = false;
    btn.textContent = state.demoMode
      ? `Запустить демо-перенос (${summary.selectedCount})`
      : `Перенести ярлыки (${summary.selectedCount})`;
  }

  // ---------- Scan real stores ----------

  async function scanStores() {
    if (state.scanning || state.transferring) return;
    const { sourceInfo, targetInfo, pair } = getTokenInfos();
    if (!pair.canScan) {
      syncTokenUI();
      return;
    }

    state.scanning = true;
    state.scanError = "";
    state.abortController = new AbortController();
    const signal = state.abortController.signal;

    $("#btnCancelScan").hidden = false;
    $("#scanBanner").hidden = false;
    $("#scanBannerText").textContent = "Загружаю данные старого магазина…";
    syncBridgeLayout();
    syncTokenUI();

    try {
      const sourceStore = await Core.fetchStoreSnapshot(sourceInfo.token, {
        role: "Старый магазин",
        tokenInfo: sourceInfo,
        verifyOmittedTags: false,
        progress: msg => { $("#scanBannerText").textContent = msg; },
        signal,
      });

      const targetStore = await Core.fetchStoreSnapshot(targetInfo.token, {
        role: "Новый магазин",
        tokenInfo: targetInfo,
        verifyOmittedTags: true,
        progress: msg => { $("#scanBannerText").textContent = msg; },
        signal,
      });

      const plan = Core.buildTransferPlan(sourceStore, targetStore);
      const srcShop = findSiteShopByToken(sourceInfo.token);
      const tgtShop = findSiteShopByToken(targetInfo.token);
      if (!plan.sourceStore.sellerName && srcShop?.name) plan.sourceStore.sellerName = srcShop.name;
      if (!plan.targetStore.sellerName && tgtShop?.name) plan.targetStore.sellerName = tgtShop.name;
      applyLoadedPlan(plan, { demo: false });
      toast(`Сверка завершена: к переносу ${plan.ready.length}`);
    } catch (err) {
      if (err instanceof Core.AbortTransferError) {
        toast("Загрузка отменена");
      } else {
        state.scanError = err.message || String(err);
        state.tokensExpanded = true;
      }
    } finally {
      state.scanning = false;
      state.abortController = null;
      $("#btnCancelScan").hidden = true;
      $("#scanBanner").hidden = true;
      syncBridgeLayout();
      syncTokenUI();
    }
  }

  // ---------- Execution & Confirmation ----------

  function appendLog(level, message) {
    const log = $("#execLog");
    const row = document.createElement("div");
    row.className = `log-line ${level || "info"}`;
    row.innerHTML = `<span class="log-time">${timeNow()}</span><span class="log-msg">${esc(message)}</span>`;
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  function setProgress(ratio, mode = "") {
    const clamped = Math.max(0, Math.min(1, ratio));
    const fill = $("#execProgressFill");
    fill.style.transform = `scaleX(${clamped})`;
    fill.classList.toggle("is-done", mode === "done");
    fill.classList.toggle("is-warn", mode === "warn");
    $("#execProgressTrack").setAttribute("aria-valuenow", String(Math.round(clamped * 100)));
  }

  function openConfirmModal() {
    const summary = currentSelectionSummary();
    if (!summary || !summary.canExecute) return;
    if (!state.demoMode && isPlanStaleForTokens()) {
      toast("Токены изменились — сначала обновите сверку");
      syncTokenUI();
      return;
    }

    if (state.demoMode) {
      runTransfer();
      return;
    }

    const targetName = state.plan.targetStore.sellerName || `кабинет ${state.plan.targetStore.sid.slice(0, 8)}…`;
    $("#confirmIntro").textContent = `Ярлыки будут проставлены на ${summary.selectedCount} ${plural(summary.selectedCount, ["карточку", "карточки", "карточек"])} в магазине «${targetName}».`;

    const newBox = $("#confirmNewTagsBox");
    if (summary.tagsToCreate.length > 0) {
      $("#confirmNewTags").innerHTML = summary.tagsToCreate.map(t => renderWbTag(t)).join("");
      newBox.hidden = false;
    } else {
      newBox.hidden = true;
    }

    $("#confirmModal").hidden = false;
    $("#btnConfirmGo").focus();
  }

  function closeConfirmModal() {
    $("#confirmModal").hidden = true;
  }

  async function runTransfer() {
    if (state.transferring || !state.plan) return;
    closeConfirmModal();

    const summary = currentSelectionSummary();
    if (!summary || !summary.canExecute) return;
    if (!state.demoMode && isPlanStaleForTokens()) {
      toast("Токены изменились — сначала обновите сверку");
      syncTokenUI();
      return;
    }

    state.transferring = true;
    state.abortController = new AbortController();
    state.lastResult = null;
    state.rowStatuses = new Map();
    for (const item of summary.effectiveItems) {
      state.rowStatuses.set(item.nmID, { status: "pending", detail: "" });
    }

    // Показываем вкладку «К переносу» и панель выполнения
    state.activeTab = "ready";
    $("#executionPanel").hidden = false;
    $("#execLog").replaceChildren();
    $("#execLog").hidden = !state.logVisible;
    $("#execSummary").hidden = true;
    $("#execSpinner").hidden = false;
    $("#btnStopTransfer").hidden = false;
    $("#btnStopTransfer").disabled = false;
    $("#btnExecRescan").hidden = true;
    $("#btnDownloadReport").hidden = true;
    $("#execTitle").textContent = state.demoMode ? "Демо-перенос ярлыков" : "Перенос ярлыков в WB";
    $("#execPhase").textContent = "Подготовка…";
    setProgress(0.04);

    syncBridgeLayout();
    syncTokenUI();
    renderWorkspace();
    $("#executionPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });

    let totalItems = summary.effectiveItems.length;
    let doneItems = 0;

    const onEvent = ev => {
      if (ev.type === "phase") {
        $("#execPhase").textContent = ev.message;
        if (ev.phase === "recheck") setProgress(0.08);
        if (ev.phase === "create_tags") setProgress(0.16);
        if (ev.phase === "linking") {
          totalItems = ev.total || totalItems;
          setProgress(0.2);
        }
        if (ev.phase === "verifying") setProgress(0.92);
      } else if (ev.type === "progress_text") {
        $("#execPhase").textContent = ev.message;
      } else if (ev.type === "log") {
        appendLog(ev.level, ev.message);
      } else if (ev.type === "item_status") {
        state.rowStatuses.set(ev.nmID, { status: ev.status, detail: ev.detail || "" });
        if (ev.status === "sent" || ev.status === "error") {
          doneItems += 1;
          setProgress(0.2 + 0.7 * (doneItems / Math.max(1, totalItems)));
        }
        updateRowStatusInDom(ev.nmID);
      }
    };

    try {
      let result;
      if (state.demoMode) {
        result = await Core.executeDemoTransfer({
          plan: state.plan,
          selectedNmIds: state.selectedNmIds,
          enabledTagNames: state.enabledTags,
          signal: state.abortController.signal,
          onEvent,
        });
      } else {
        const { targetInfo } = getTokenInfos();
        result = await Core.executeTransfer({
          plan: state.plan,
          selectedNmIds: state.selectedNmIds,
          enabledTagNames: state.enabledTags,
          targetToken: targetInfo.token,
          targetTokenInfo: targetInfo,
          signal: state.abortController.signal,
          onEvent,
        });
      }

      state.lastResult = result;
      const issues = result.failed.length + result.unconfirmed.length + result.skippedOnRecheck.length + (result.stopped ? 1 : 0);
      setProgress(1, issues ? "warn" : "done");
      $("#execTitle").textContent = result.stopped ? "Перенос остановлен" : "Перенос завершён";
      $("#execPhase").textContent = "";

      const parts = [
        `Подтверждено в WB: ${result.confirmed.length} из ${result.requestedCount}`,
      ];
      if (result.createdTags.length) {
        parts.push(`создано ярлыков: ${result.createdTags.length}`);
      }
      if (result.skippedOnRecheck.length) {
        parts.push(`пропущено при перепроверке: ${result.skippedOnRecheck.length}`);
      }
      if (result.unconfirmed.length) {
        parts.push(`ожидают подтверждения WB: ${result.unconfirmed.length}`);
      }
      if (result.failed.length) {
        parts.push(`ошибок: ${result.failed.length}`);
      }

      const summaryEl = $("#execSummary");
      summaryEl.textContent = parts.join(" · ");
      summaryEl.classList.toggle("has-issues", issues > 0);
      summaryEl.hidden = false;
      $("#btnDownloadReport").hidden = false;
      $("#btnExecRescan").hidden = false;

      // Снимаем галочки с уже подтверждённых карточек, чтобы при повторном запуске не трогать их.
      for (const okItem of result.confirmed) {
        state.selectedNmIds.delete(okItem.nmID);
      }
      toast(result.stopped ? "Перенос остановлен" : `Готово: подтверждено ${result.confirmed.length} из ${result.requestedCount}`);
    } catch (err) {
      if (err instanceof Core.AbortTransferError) {
        setProgress(1, "warn");
        $("#execTitle").textContent = "Перенос остановлен";
        $("#execPhase").textContent = "";
        appendLog("warn", "Операция остановлена пользователем.");
        const summaryEl = $("#execSummary");
        summaryEl.textContent = "Перенос остановлен пользователем.";
        summaryEl.classList.add("has-issues");
        summaryEl.hidden = false;
      } else {
        setProgress(1, "warn");
        $("#execTitle").textContent = "Перенос прерван из-за ошибки";
        $("#execPhase").textContent = "";
        appendLog("err", err.message || String(err));
        const summaryEl = $("#execSummary");
        summaryEl.textContent = err.message || String(err);
        summaryEl.classList.add("has-issues");
        summaryEl.hidden = false;
      }
    } finally {
      state.transferring = false;
      state.abortController = null;
      $("#execSpinner").hidden = true;
      $("#btnStopTransfer").hidden = true;
      syncBridgeLayout();
      syncTokenUI();
      renderWorkspace();
    }
  }

  function updateRowStatusInDom(nmID) {
    const tr = document.querySelector(`tr[data-nm="${nmID}"]`);
    if (!tr) return;
    const item = state.plan?.ready.find(r => r.nmID === nmID);
    if (!item) return;
    const live = state.rowStatuses.get(nmID);
    tr.classList.toggle("is-confirmed", live?.status === "confirmed");
    tr.classList.toggle("is-error", live?.status === "error");
    const lastCell = tr.lastElementChild;
    if (lastCell) {
      const checked = state.selectedNmIds.has(nmID);
      const hasTags = item.tags.some(t => state.enabledTags.has(t.name));
      lastCell.innerHTML = renderRowStatus(nmID, hasTags, checked);
    }
  }

  function downloadJsonReport() {
    if (!state.lastResult) return;
    const payload = JSON.stringify(state.lastResult, null, 2);
    const blob = new Blob([payload], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wb-tags-transfer-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast("Отчёт JSON сохранён");
  }

  // ---------- Event wiring ----------

  function bindEvents() {
    $("#sourceSiteShop").addEventListener("change", e => {
      const shop = state.siteShops.find(s => s.id === e.target.value);
      $("#sourceToken").value = shop ? shop.token : "";
      $("#sourceToken").type = "password";
      state.scanError = "";
      persistTokensIfEnabled();
      syncTokenUI();
      if (!shop) $("#sourceToken").focus();
    });
    $("#targetSiteShop").addEventListener("change", e => {
      const shop = state.siteShops.find(s => s.id === e.target.value);
      $("#targetToken").value = shop ? shop.token : "";
      $("#targetToken").type = "password";
      state.scanError = "";
      persistTokensIfEnabled();
      syncTokenUI();
      if (!shop) $("#targetToken").focus();
    });
    window.addEventListener("storage", e => {
      if (e.key === SITE_STORAGE_KEY) {
        renderSiteShopPickers();
        syncTokenUI();
      }
    });

    $("#sourceToken").addEventListener("input", () => {
      state.scanError = "";
      persistTokensIfEnabled();
      syncTokenUI();
    });
    $("#targetToken").addEventListener("input", () => {
      state.scanError = "";
      persistTokensIfEnabled();
      syncTokenUI();
    });

    $("#rememberTokens").addEventListener("change", () => {
      persistTokensIfEnabled();
      toast($("#rememberTokens").checked ? "Токены сохранены в этом браузере" : "Токены удалены из памяти браузера");
    });

    for (const btn of $$("[data-eye]")) {
      btn.addEventListener("click", () => {
        const input = document.getElementById(btn.dataset.eye);
        input.type = input.type === "password" ? "text" : "password";
        input.focus();
      });
    }

    for (const btn of $$("[data-clear]")) {
      btn.addEventListener("click", () => {
        const input = document.getElementById(btn.dataset.clear);
        input.value = "";
        state.scanError = "";
        persistTokensIfEnabled();
        syncTokenUI();
        input.focus();
      });
    }

    $("#btnSwap").addEventListener("click", () => {
      const src = $("#sourceToken");
      const tgt = $("#targetToken");
      const tmp = src.value;
      src.value = tgt.value;
      tgt.value = tmp;
      state.scanError = "";
      state.swappedVisual = !state.swappedVisual;
      $("#btnSwap").classList.toggle("swapped", state.swappedVisual);
      persistTokensIfEnabled();
      syncTokenUI();
      toast("Магазины поменяны местами");
    });

    // Подсказка «Где взять токены»
    function setGuideOpen(open) {
      $("#guidePopover").hidden = !open;
      $("#btnGuide").setAttribute("aria-expanded", String(open));
    }
    $("#btnGuide").addEventListener("click", () => setGuideOpen($("#guidePopover").hidden));
    $("#btnGuideClose").addEventListener("click", () => setGuideOpen(false));

    // Демо-режим
    function toggleDemo() {
      if (state.demoMode) {
        exitDemoMode();
        toast("Демо-режим выключен");
        return;
      }
      const { sourceStore, targetStore } = Core.createDemoData();
      const plan = Core.buildTransferPlan(sourceStore, targetStore);
      applyLoadedPlan(plan, { demo: true });
      toast("Загружены демо-данные: можно нажимать любые кнопки");
    }
    $("#btnDemo").addEventListener("click", toggleDemo);
    $("#btnEmptyDemo").addEventListener("click", toggleDemo);

    // Сверка и переключение панели токенов
    function handleRescan() {
      if (state.demoMode) {
        const { sourceStore, targetStore } = Core.createDemoData();
        applyLoadedPlan(Core.buildTransferPlan(sourceStore, targetStore), { demo: true });
        toast("Демо-данные сброшены");
      } else {
        scanStores();
      }
    }
    $("#btnToggleTokens").addEventListener("click", () => {
      state.tokensExpanded = !state.tokensExpanded;
      syncBridgeLayout();
    });
    $("#btnScan").addEventListener("click", scanStores);
    $("#btnRescan").addEventListener("click", handleRescan);
    $("#btnExecRescan").addEventListener("click", handleRescan);
    $("#btnCancelScan").addEventListener("click", () => {
      state.abortController?.abort();
    });

    // Клики по метрикам -> переход к вкладке
    for (const tile of $$("[data-jump-tab]")) {
      tile.addEventListener("click", () => {
        state.activeTab = tile.dataset.jumpTab;
        renderWorkspace();
      });
    }

    // Вкладки
    for (const tab of $$(".seg-tab")) {
      tab.addEventListener("click", () => {
        state.activeTab = tab.dataset.tab;
        renderWorkspace();
      });
    }

    // Поиск
    $("#searchInput").addEventListener("input", e => {
      state.search = e.target.value;
      renderTable();
    });

    // Переключение ярлыков-пилюль
    $("#tagPills").addEventListener("click", e => {
      const btn = e.target.closest("[data-tag-toggle]");
      if (!btn || state.transferring) return;
      const name = btn.dataset.tagToggle;
      if (state.enabledTags.has(name)) state.enabledTags.delete(name);
      else state.enabledTags.add(name);
      renderWorkspace();
    });

    $("#btnTagsAll").addEventListener("click", () => {
      if (!state.plan || state.transferring) return;
      state.enabledTags = new Set(state.plan.transferableTags.map(t => t.name));
      renderWorkspace();
    });
    $("#btnTagsExisting").addEventListener("click", () => {
      if (!state.plan || state.transferring) return;
      state.enabledTags = new Set(state.plan.transferableTags.filter(t => t.existsInTarget).map(t => t.name));
      renderWorkspace();
    });
    $("#btnTagsNone").addEventListener("click", () => {
      if (!state.plan || state.transferring) return;
      state.enabledTags.clear();
      renderWorkspace();
    });

    // Выбор строк в таблице
    $("#tableBody").addEventListener("change", e => {
      const box = e.target.closest("[data-row-check]");
      if (!box || state.transferring) return;
      const nmID = Number(box.dataset.rowCheck);
      if (box.checked) state.selectedNmIds.add(nmID);
      else state.selectedNmIds.delete(nmID);
      renderWorkspace();
    });

    $("#checkVisible").addEventListener("change", e => {
      if (!state.plan || state.transferring) return;
      const visible = getVisibleItems();
      for (const item of visible) {
        if (e.target.checked) state.selectedNmIds.add(item.nmID);
        else state.selectedNmIds.delete(item.nmID);
      }
      renderWorkspace();
    });

    $("#btnSelectAllReady").addEventListener("click", () => {
      if (!state.plan || state.transferring) return;
      state.selectedNmIds = new Set(state.plan.ready.map(i => i.nmID));
      renderWorkspace();
    });

    $("#btnClearReady").addEventListener("click", () => {
      if (!state.plan || state.transferring) return;
      state.selectedNmIds.clear();
      renderWorkspace();
    });

    // Копировать артикулы на вкладках «Пропущены» / «Только в старом»
    $("#btnCopyCodes").addEventListener("click", async () => {
      const codes = getVisibleItems().map(i => i.vendorCode).filter(Boolean);
      if (!codes.length) return;
      try {
        await navigator.clipboard.writeText(codes.join("\n"));
        toast(`Скопировано артикулов: ${codes.length}`);
      } catch {
        toast("Не удалось скопировать в буфер обмена");
      }
    });

    // Запуск и остановка переноса
    $("#btnStartTransfer").addEventListener("click", () => {
      if ($("#btnStartTransfer").dataset.mode === "rescan") {
        handleRescan();
        return;
      }
      openConfirmModal();
    });
    $("#btnConfirmCancel").addEventListener("click", closeConfirmModal);
    $("#btnConfirmGo").addEventListener("click", runTransfer);
    $("#confirmModal").addEventListener("click", e => {
      if (e.target === $("#confirmModal")) closeConfirmModal();
    });
    document.addEventListener("keydown", e => {
      if (e.key === "Escape" && !$("#confirmModal").hidden) closeConfirmModal();
    });

    $("#btnStopTransfer").addEventListener("click", () => {
      if (!state.transferring) return;
      $("#btnStopTransfer").disabled = true;
      state.abortController?.abort();
    });

    $("#btnToggleLog").addEventListener("click", () => {
      state.logVisible = !state.logVisible;
      $("#execLog").hidden = !state.logVisible;
      $("#btnToggleLog").textContent = state.logVisible ? "Скрыть журнал" : "Показать журнал";
    });

    $("#btnDownloadReport").addEventListener("click", downloadJsonReport);

    window.addEventListener("beforeunload", e => {
      if (state.transferring) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  // ---------- Init ----------

  const saved = readSavedTokens();
  if (saved?.remember) {
    $("#rememberTokens").checked = true;
    $("#sourceToken").value = saved.source;
    $("#targetToken").value = saved.target;
  }
  renderSiteShopPickers();
  bindEvents();
  syncBridgeLayout();
  syncTokenUI();
})();
