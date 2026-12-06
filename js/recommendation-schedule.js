import { SOURCES } from "./report.js";
import { scheduleSellerId } from "./recommendation-schedule-settings.js";

const dates = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short",
});
const time = value => value == null ? "—" : `${dates.format(value)} (МСК)`;

function runSummary(run, clear = false) {
  if (!run) return "";
  if (run.outcome === "interrupted") return "Сервер перезапустился во время операции. Итог в WB следует проверить.";
  if (run.outcome === "period_error") return "Обновите даты заказов в разделе «Остатки» и сохраните расписание. Запись пропущена.";
  if (run.outcome === "data_error") {
    const hint = run.status === 401 || run.status === 403 ? " Проверьте токен магазина и сохраните расписание заново." : "";
    return `Не удалось загрузить каталог, заказы или остатки WB. Запись пропущена.${hint}`;
  }
  if (run.outcome === "recommendations_error") return "Не удалось прочитать рекомендации WB. Запись пропущена.";
  if (run.outcome === "conflict") return "Списки в WB изменились во время сверки. Запись пропущена.";
  return [
    `${clear ? "Очищено" : "Обновлено"} в WB: ${run.confirmed}`,
    run.unconfirmed && `WB не подтвердил: ${run.unconfirmed}`,
    run.skipped && `пропущено: ${run.skipped}`,
    clear && run.filled && `товары появились в наличии: ${run.filled}`,
  ].filter(Boolean).join(" · ") + ".";
}

export function createRecommendationSchedule({ shop, isBusy, selectedMains, orderSelection, orderDatesLabel, label, favoriteIds, onFavorites }) {
  const el = id => document.getElementById(id);
  const section = el("recommendationSchedule");
  const form = el("recommendationScheduleForm");
  const hours = el("recommendationScheduleHours");
  const save = el("recommendationScheduleSave");
  const disable = el("recommendationScheduleDisable");
  const clear = el("recommendationScheduleClear");
  let schedule = null;
  let availability = "loading";
  let reading = null;
  let sending = false;
  let message = "";
  let generation = 0;
  const seller = () => scheduleSellerId(shop()?.token);
  const active = () => shop() && !document.hidden && !section.closest("[hidden]");
  const writeText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setText = (id, text) => writeText(el(id), text);

  function render() {
    const ready = availability === "ready";
    const locked = !ready || isBusy() || sending || !!schedule?.running;
    const selected = selectedMains().length;
    el("recommendationScheduleFields").hidden = !ready;
    hours.disabled = locked;
    save.disabled = locked || !selected;
    disable.disabled = clear.disabled = locked;
    disable.hidden = !schedule?.enabled;
    const status = {
      loading: "Проверяю состояние расписания…",
      static: "Расписание доступно в серверной версии сайта.",
      error: "Не удалось загрузить состояние расписания.",
      unsupported: "Для расписания нужен персональный или сервисный токен WB.",
      ready: schedule?.enabled ? "Включено" : "Выключено",
    };
    setText("recommendationScheduleStatus", status[availability]);
    el("recommendationScheduleTimes").hidden = !ready;
    setText("recommendationScheduleLast", time(schedule?.lastRun?.startedAt));
    setText("recommendationScheduleNext", time(schedule?.nextRunAt));
    setText("recommendationScheduleHint", selected
      ? `Выбрано карточек: ${selected}. Период заказов и склады сохранятся из раздела «Остатки».`
      : "Для сохранения отметьте основные артикулы в рабочем списке.");
    writeText(save, schedule?.enabled ? "Сохранить расписание" : "Включить расписание");
    const saved = schedule?.enabled &&
      `${schedule.ids.map(label).join(", ")} · ${SOURCES[schedule.source]} · заказы: ${schedule.period.days ? `последние ${schedule.period.days} дн.` : orderDatesLabel(schedule.period)}`;
    setText("recommendationScheduleSaved", saved || "");
    setText("recommendationScheduleResult", schedule?.running
      ? (schedule.running.mode === "clear" ? "Проверяю остатки перед очисткой…" : "Выполняется автоподбор…")
      : [runSummary(schedule?.lastRun), runSummary(schedule?.lastClear, true)].filter(Boolean).join(" "));
    const pending = schedule?.pending || [];
    el("recommendationSchedulePending").hidden = !pending.length;
    setText("recommendationSchedulePendingCards", pending.map(label).join(", "));
    setText("recommendationScheduleMessage", message);
  }

  async function call(id, method = "GET", data, action = "") {
    const version = ++generation;
    const editingFavorites = action === "/favorites";
    if (method !== "GET") {
      sending = true;
      if (!editingFavorites) message = method === "POST" ? "Проверяю остатки перед очисткой…" : "";
      render();
    }
    try {
      const response = await fetch(`/api/recommendation-schedules/${id}${action}`, {
        method, cache: "no-store",
        headers: data ? { "Content-Type": "application/json" } : undefined,
        body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(method === "POST" ? 300_000 : 60_000),
      });
      if (version !== generation) return;
      if ((method === "GET" || editingFavorites) && response.status === 404) {
        availability = "static";
        return;
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Сервер расписания не ответил.");
      if (version !== generation) return;
      const firstRead = availability !== "ready";
      availability = "ready";
      schedule = result.schedule;
      if (schedule && (firstRead || (method === "PUT" && !editingFavorites))) hours.value = schedule.hours;
      if (Array.isArray(result.favorites) && !editingFavorites) onFavorites(result.favorites);
      if (method === "PUT" && !editingFavorites) message = "Расписание сохранено.";
      if (method === "DELETE") message = "Расписание выключено.";
      if (method === "POST") message = "";
    } catch (error) {
      if (version !== generation) return;
      if (editingFavorites) throw error;
      if (method === "GET") availability = "error";
      else message = error.name === "TimeoutError" ? "Сервер ещё обрабатывает запрос. Состояние обновится автоматически." : error.message;
    } finally {
      if (version === generation) {
        sending = false;
        render();
      }
    }
  }

  async function refresh(force = false) {
    if (!active() || (!force && isBusy()) || sending || availability === "static") return;
    if (reading) return reading;
    const id = seller();
    if (!id) {
      availability = "unsupported";
      render();
      return;
    }
    const request = call(id);
    reading = request;
    try { await request; }
    finally { if (reading === request) reading = null; }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (save.disabled) return;
    const current = shop();
    call(seller(), "PUT", {
      ids: selectedMains().map(card => card.nmID), hours: Number(hours.value),
      source: current.source || "all", period: orderSelection(current), token: current.token, favorites: favoriteIds(),
    });
  };
  disable.onclick = () => call(seller(), "DELETE");
  clear.onclick = () => {
    if (clear.disabled || !schedule?.pending.length) return;
    if (!confirm("Очистить блок «Продавец рекомендует» у перечисленных карточек, если после повторной проверки подбор останется пустым?")) return;
    call(seller(), "POST", { ids: schedule.pending, run: schedule.lastRun.startedAt }, "/clear");
  };
  setInterval(() => refresh(), 15_000);
  document.addEventListener("visibilitychange", () => refresh());

  return {
    refresh, render,
    async saveFavorites(ids, expected) {
      const id = seller();
      if (!id || availability === "static") return;
      if (sending) throw new Error("Для этого магазина уже выполняется операция. Повторите после её завершения.");
      try {
        await call(id, "PUT", { ids, expected }, "/favorites");
      } catch (error) {
        await refresh(true);
        throw error;
      }
    },
    reset() {
      generation++;
      schedule = null;
      reading = null;
      sending = false;
      availability = "loading";
      message = "";
      hours.value = "24";
      render();
      refresh(true);
    },
  };
}
