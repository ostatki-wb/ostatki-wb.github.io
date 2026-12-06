import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadAutomaticRecommendations } from "../js/recommendation-auto.js";
import { readRecommendationPlan, sameRecommendations, saveRecommendationBatch } from "../js/recommendation-batch.js";
import { scheduleSellerId, SCHEDULE_HOURS } from "../js/recommendation-schedule-settings.js";
import { STOCK_TYPE } from "../js/report.js";
import { COMMON, MAX_RECOMMENDATIONS, orderPeriod, request } from "../js/wb.js";

const HOUR = 60 * 60 * 1000;

export class ScheduleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cardIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new ScheduleError(400, "Выберите основные артикулы в рабочем списке.");
  }
  return [...new Set(ids)];
}

function favoriteIds(ids) {
  if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new ScheduleError(400, "Проверьте артикулы в избранном.");
  }
  const unique = [...new Set(ids)];
  if (unique.length > MAX_RECOMMENDATIONS) {
    throw new ScheduleError(400, `В избранное можно добавить до ${MAX_RECOMMENDATIONS} товаров.`);
  }
  return unique;
}

function scheduleSettings(seller, input, now) {
  const { ids, hours, source, period, token } = input || {};
  if (!SCHEDULE_HOURS.includes(hours) || typeof source !== "string" || !Object.hasOwn(STOCK_TYPE, source)) {
    throw new ScheduleError(400, "Проверьте частоту и склады расписания.");
  }
  if (typeof token !== "string" || scheduleSellerId(token) !== seller) {
    throw new ScheduleError(400, "Для расписания нужен токен выбранного продавца WB.");
  }
  const mains = cardIds(ids);
  if (!period || typeof period !== "object" || Array.isArray(period)) {
    throw new ScheduleError(400, "Укажите период заказов в разделе «Остатки».");
  }
  try {
    const checked = orderPeriod(period, new Date(now));
    const savedPeriod = Object.hasOwn(period, "days") && !Object.hasOwn(period, "start") && !Object.hasOwn(period, "end")
      ? { days: checked.days }
      : { start: checked.start, end: checked.end };
    return { ids: mains, hours, source, period: savedPeriod, token };
  } catch (error) {
    throw new ScheduleError(400, error.message);
  }
}

async function verifySeller(seller, token, options) {
  let info;
  try {
    info = await request("GET", COMMON + "/api/v1/seller-info", token, undefined, { ...options, retries: 0 });
  } catch {
    throw new ScheduleError(422, "WB не подтвердил токен магазина. Проверьте токен или повторите сохранение позже.");
  }
  if (String(info?.sid).toLowerCase() !== seller) {
    throw new ScheduleError(422, "WB вернул данные другого продавца. Проверьте токен магазина.");
  }
}

async function execute(schedule, ids, clear, options) {
  const token = schedule.token;
  const mains = ids.map(nmID => ({ nmID }));
  try { orderPeriod(schedule.period, options.now); }
  catch { return { outcome: "period_error" }; }
  let picked;
  try {
    picked = await loadAutomaticRecommendations(token, mains, schedule, options);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : null;
    return { outcome: "data_error", status };
  }
  const pending = picked.empty.map(row => row.main.nmID);
  const rows = clear ? picked.empty : picked.drafts;
  const counts = { confirmed: 0, unconfirmed: 0, skipped: picked.skipped.length, filled: picked.drafts.length };
  try {
    if (!rows.length) return { outcome: "done", pending: clear ? [] : pending, ...counts };
    const plan = await readRecommendationPlan(token, rows, options);
    const saved = await saveRecommendationBatch(token, plan, options);
    if (saved.changedOnWB) return { outcome: "conflict", pending, ...counts };
    const failed = saved.results.filter(row => !row.confirmed);
    return {
      outcome: "done", ...counts,
      confirmed: rows.length - failed.length,
      unconfirmed: failed.length,
      pending: clear ? failed.map(row => row.main.nmID) : pending,
    };
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : null;
    return { outcome: "recommendations_error", status, pending, ...counts };
  }
}

export async function openRecommendationScheduler({ directory, clock = Date.now, wbOptions = {} }) {
  const file = join(directory, "schedules.json");
  const temporary = join(directory, "schedules.tmp");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let saved;
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    saved = {};
  }
  const schedules = new Map(Object.entries(saved));
  const busy = new Set();
  let changes = Promise.resolve();
  let ticking = false;

  function persist(seller, entry) {
    const writing = changes.then(async () => {
      const state = new Map(schedules).set(seller, entry);
      await writeFile(temporary, JSON.stringify(Object.fromEntries(state)), { mode: 0o600, flush: true });
      await rename(temporary, file);
      schedules.set(seller, entry);
    });
    changes = writing.catch(() => {});
    return writing;
  }

  function view(seller) {
    const entry = schedules.get(seller);
    if (!entry) return { schedule: null };
    const { token, favorites, ...schedule } = entry;
    return { schedule: schedule.ids ? schedule : null, favorites };
  }

  async function exclusive(seller, action) {
    if (busy.has(seller)) throw new ScheduleError(409, "Для этого магазина уже выполняется операция. Повторите после её завершения.");
    busy.add(seller);
    try { return await action(); }
    finally { busy.delete(seller); }
  }

  for (const [seller, entry] of schedules) {
    if (!entry.running) continue;
    const { mode, startedAt } = entry.running;
    await persist(seller, {
      ...entry, running: null, pending: mode === "clear" ? entry.pending : [],
      [mode === "clear" ? "lastClear" : "lastRun"]: { startedAt, finishedAt: clock(), outcome: "interrupted" },
    });
  }

  async function run(seller, ids, mode) {
    const entry = schedules.get(seller);
    const startedAt = clock();
    const clear = mode === "clear";
    const active = {
      ...entry,
      running: { mode, startedAt },
      nextRunAt: clear ? entry.nextRunAt : startedAt + entry.hours * HOUR,
    };
    await persist(seller, active);
    const { pending, ...result } = await execute(entry, ids, clear, { ...wbOptions, now: new Date(startedAt) });
    await persist(seller, {
      ...active, running: null,
      pending: pending ?? (clear ? entry.pending : []),
      lastClear: clear ? { ...result, startedAt, finishedAt: clock() } : null,
      lastRun: clear ? entry.lastRun : { ...result, startedAt, finishedAt: clock() },
    });
    return view(seller);
  }

  return {
    view,
    save: (seller, input) => exclusive(seller, async () => {
      const settings = scheduleSettings(seller, input, clock());
      const previous = schedules.get(seller);
      const favorites = previous?.favorites ?? favoriteIds(input.favorites ?? []);
      if (previous?.token !== settings.token) await verifySeller(seller, settings.token, wbOptions);
      const sameFrequency = previous?.enabled && previous.hours === settings.hours;
      const sameInputs = previous?.enabled && previous.source === settings.source &&
        JSON.stringify(previous.period) === JSON.stringify(settings.period) && sameRecommendations(previous.ids, settings.ids) &&
        sameRecommendations(previous.favorites ?? [], favorites);
      await persist(seller, {
        ...previous, ...settings, favorites, enabled: true, running: null,
        pending: sameInputs ? previous.pending : [],
        nextRunAt: sameFrequency ? previous.nextRunAt : clock() + settings.hours * HOUR,
      });
      return view(seller);
    }),
    saveFavorites: (seller, input) => exclusive(seller, async () => {
      const favorites = favoriteIds(input?.ids);
      const entry = schedules.get(seller);
      if (entry?.favorites && input.expected !== undefined &&
          !sameRecommendations(entry.favorites, favoriteIds(input.expected)) &&
          !sameRecommendations(entry.favorites, favorites)) {
        throw new ScheduleError(409, "Избранное уже изменилось. Проверьте обновлённый список и повторите действие.");
      }
      if (!sameRecommendations(entry?.favorites ?? [], favorites) || !entry?.favorites) {
        await persist(seller, { ...entry, favorites, pending: [] });
      }
      return view(seller);
    }),
    disable: seller => exclusive(seller, async () => {
      const entry = schedules.get(seller);
      if (entry?.enabled) {
        const { token, ...schedule } = entry;
        await persist(seller, { ...schedule, enabled: false, nextRunAt: null, pending: [] });
      }
      return view(seller);
    }),
    approveClear: (seller, input) => exclusive(seller, async () => {
      const entry = schedules.get(seller);
      const ids = cardIds(input?.ids);
      if (!entry?.enabled || input.run !== entry.lastRun?.startedAt || !sameRecommendations(ids, entry.pending)) {
        throw new ScheduleError(409, "Список на очистку изменился. Обновите статус и проверьте артикулы.");
      }
      return run(seller, ids, "clear");
    }),
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        for (const [seller, entry] of schedules) {
          if (!entry.enabled || entry.nextRunAt > clock() || busy.has(seller)) continue;
          await exclusive(seller, () => run(seller, entry.ids, "scheduled"));
        }
      } finally {
        ticking = false;
      }
    },
  };
}
