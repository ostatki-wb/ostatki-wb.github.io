// Ядро утилиты переноса ярлыков WB.
// Работает и в браузере (подключается обычным <script src="./core.js">, в том числе через file://),
// и в Node.js (для автотестов).
// Запросы к WB API адаптированы из js/wb.js основного проекта; токены отправляются только в WB.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.WbTagTransfer = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CONTENT = "https://content-api.wildberries.ru";
  const COMMON = "https://common-api.wildberries.ru";
  const PAGE_SIZE = 100;
  const TAG_LIMIT = 15;
  const TAG_NAME_MAX = 15;
  const DEFAULT_PAUSE_MS = 750;
  const SELLER_UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

  const TOKEN_TYPES = {
    1: "базовый",
    2: "тестовый",
    3: "персональный",
    4: "сервисный",
  };

  // Официальная палитра цветов ярлыков WB (POST /content/v2/tag).
  const WB_COLORS = {
    D1CFD7: { code: "D1CFD7", label: "Серый", bg: "#ECEBF0", border: "#D3D1DB", dot: "#7D788D", ink: "#2F2C38" },
    FEE0E0: { code: "FEE0E0", label: "Красный", bg: "#FEEAEA", border: "#F7C5C5", dot: "#D64545", ink: "#6B1D1D" },
    ECDAFF: { code: "ECDAFF", label: "Фиолетовый", bg: "#F2E7FF", border: "#D7B9FD", dot: "#7A3FF2", ink: "#3D1B82" },
    E4EAFF: { code: "E4EAFF", label: "Синий", bg: "#EBF0FF", border: "#C2D2FF", dot: "#3665E6", ink: "#1B347A" },
    DEF1DD: { code: "DEF1DD", label: "Зелёный", bg: "#E7F6E6", border: "#BBE2B9", dot: "#268C48", ink: "#164E29" },
    FFECC7: { code: "FFECC7", label: "Жёлтый", bg: "#FFF3D6", border: "#F2D28B", dot: "#C78300", ink: "#613F00" },
  };

  const DEFAULT_COLOR = "D1CFD7";

  class WBError extends Error {
    constructor(message, { status = null, body = "", code = "wb_error" } = {}) {
      super(message);
      this.name = "WBError";
      this.status = status;
      this.body = body || "";
      this.code = code;
    }
  }

  class AbortTransferError extends Error {
    constructor(message = "Операция остановлена пользователем.") {
      super(message);
      this.name = "AbortTransferError";
      this.code = "aborted";
    }
  }

  function sleep(ms, signal) {
    if (ms <= 0) {
      if (signal?.aborted) return Promise.reject(new AbortTransferError());
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AbortTransferError());
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new AbortTransferError());
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function normalizeTagColor(color) {
    const raw = String(color || "").trim().replace(/^#/, "").toUpperCase();
    return Object.prototype.hasOwnProperty.call(WB_COLORS, raw) ? raw : DEFAULT_COLOR;
  }

  function resolveTagVisual(color) {
    return WB_COLORS[normalizeTagColor(color)];
  }

  function cleanToken(raw) {
    let token = String(raw || "").trim().replace(/^["']|["']$/g, "");
    if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, "");
    return token.replace(/\s+/g, "").trim();
  }

  function decodeBase64UrlJson(segment) {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    let binary;
    if (typeof atob === "function") {
      binary = atob(padded);
    } else if (typeof Buffer !== "undefined") {
      binary = Buffer.from(padded, "base64").toString("binary");
    } else {
      throw new Error("Base64 недоступен в этой среде.");
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = typeof TextDecoder !== "undefined"
      ? new TextDecoder("utf-8").decode(bytes)
      : decodeURIComponent(escape(binary));
    return JSON.parse(text);
  }

  function inspectToken(rawToken, nowMs = Date.now()) {
    const token = cleanToken(rawToken);
    if (!token) {
      return { empty: true, valid: false, token: "", error: "" };
    }
    if (!/^(?:[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+$/.test(token)) {
      return {
        empty: false,
        valid: false,
        token,
        error: "Непохоже на токен WB (формат JWT). Скопируйте токен целиком без лишних символов.",
      };
    }
    try {
      const payload = decodeBase64UrlJson(token.split(".")[1]);
      if (!payload || typeof payload !== "object") throw new Error("empty");
      const sid = typeof payload.sid === "string" && payload.sid.trim() ? payload.sid.trim().toLowerCase() : null;
      if (!sid) {
        return {
          empty: false,
          valid: false,
          token,
          error: "В токене не найден идентификатор магазина (sid). Проверьте, что это токен WB API.",
        };
      }
      const acc = typeof payload.acc === "number" ? payload.acc : null;
      const tokenType = acc != null && TOKEN_TYPES[acc] ? TOKEN_TYPES[acc] : "тип не определён";
      let isReadOnly = null;
      if (typeof payload.s === "number" && Number.isSafeInteger(payload.s) && payload.s >= 0) {
        isReadOnly = (BigInt(payload.s) & (1n << 30n)) !== 0n;
      }
      const expMs = typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
      const isExpired = expMs !== null && expMs <= nowMs;
      return {
        empty: false,
        valid: true,
        token,
        sid,
        sidValidUuid: SELLER_UUID_RE.test(sid),
        acc,
        tokenType,
        isBase: acc === 1,
        isSandbox: acc === 2,
        isReadOnly,
        expMs,
        isExpired,
        hint: token.length > 12 ? `…${token.slice(-6)}` : "",
        error: isExpired ? "Срок действия этого токена истёк. Создайте новый токен в кабинете WB." : "",
      };
    } catch {
      return {
        empty: false,
        valid: false,
        token,
        error: "Не удалось прочитать токен WB. Проверьте, что он скопирован полностью.",
      };
    }
  }

  function validateTokenPair(sourceInfo, targetInfo) {
    const errors = [];
    const warnings = [];
    let canScan = true;
    let canApply = true;

    if (!sourceInfo || sourceInfo.empty) {
      errors.push("Вставьте токен старого магазина (откуда копируем ярлыки).");
      canScan = false;
      canApply = false;
    } else if (!sourceInfo.valid || sourceInfo.isExpired) {
      errors.push(`Старый магазин: ${sourceInfo.error || "некорректный токен."}`);
      canScan = false;
      canApply = false;
    }

    if (!targetInfo || targetInfo.empty) {
      errors.push("Вставьте токен нового магазина (куда переносим ярлыки).");
      canScan = false;
      canApply = false;
    } else if (!targetInfo.valid || targetInfo.isExpired) {
      errors.push(`Новый магазин: ${targetInfo.error || "некорректный токен."}`);
      canScan = false;
      canApply = false;
    }

    if (canScan && sourceInfo.sid === targetInfo.sid) {
      errors.push("Оба токена относятся к одному и тому же магазину WB. Укажите два разных кабинета.");
      canScan = false;
      canApply = false;
    }

    if (canScan && targetInfo.isReadOnly === true) {
      warnings.push("Токен нового магазина выдан с правом «Только чтение». Сверку сделать можно, но для записи ярлыков нужен токен «Чтение и запись».");
      canApply = false;
    }

    if (canScan && (sourceInfo.isBase || targetInfo.isBase)) {
      const which = sourceInfo.isBase && targetInfo.isBase
        ? "У обоих магазинов указан базовый токен"
        : sourceInfo.isBase
          ? "У старого магазина указан базовый токен"
          : "У нового магазина указан базовый токен";
      warnings.push(`${which}. У WB для базовых токенов на ярлыки действует лимит 2 запроса в час — для переноса лучше использовать персональный токен «Контент».`);
    }

    return { canScan, canApply, errors, warnings };
  }

  function positiveInt(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  }

  function sanitizeDetail(text, token) {
    const raw = String(text || "").trim();
    const cleaned = token ? raw.split(token).join("[токен]") : raw;
    return cleaned.slice(0, 280);
  }

  function humanHttpError(status, url, detail, role) {
    const prefix = role ? `${role}: ` : "";
    let host = url;
    try { host = new URL(url).host; } catch {}
    if (status === 401) {
      return `${prefix}WB не принял токен (401, ${host}). Проверьте, что токен скопирован полностью и не истёк.`;
    }
    if (status === 403) {
      return `${prefix}У токена нет доступа к категории «Контент» или не хватает прав записи (403, ${host}).`;
    }
    if (status === 404) {
      return `${prefix}Метод WB не найден (404, ${host}).`;
    }
    if (status === 429) {
      return `${prefix}WB ограничил частоту запросов (429, ${host}). Повторите чуть позже.`;
    }
    return `${prefix}Ошибка WB (${status}, ${host})${detail ? `: ${detail}` : "."}`;
  }

  function createRateLimiter(minIntervalMs = DEFAULT_PAUSE_MS) {
    let nextAllowedAt = 0;
    return async function pace(signal) {
      const now = Date.now();
      const wait = nextAllowedAt - now;
      if (wait > 0) await sleep(wait, signal);
      nextAllowedAt = Date.now() + minIntervalMs;
    };
  }

  async function wbRequest(method, url, token, body, {
    role = "",
    retries = 3,
    isWrite = false,
    isBaseTagOp = false,
    progress = null,
    fetchImpl = globalThis.fetch,
    signal = null,
    pace = null,
  } = {}) {
    if (signal?.aborted) throw new AbortTransferError();
    const maxAttempts = Math.max(1, retries + 1);

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (pace) await pace(signal);
      let resp;
      try {
        const headers = { Authorization: token };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        resp = await fetchImpl(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: signal || undefined,
        });
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") throw new AbortTransferError();
        if (!isWrite && attempt + 1 < maxAttempts) {
          if (progress) progress(`${role ? role + ": " : ""}Сбой сети, пробую снова…`);
          await sleep(2500, signal);
          continue;
        }
        throw new WBError(
          `${role ? role + ": " : ""}Нет связи с WB (${sanitizeDetail(err?.message || err, token)}). Проверьте интернет.`,
          { code: "network_error" }
        );
      }

      if (resp.status === 204) return null;
      const text = await resp.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = null; }
      }

      if (resp.status === 429) {
        if (isBaseTagOp) {
          throw new WBError(
            `${role ? role + ": " : ""}Лимит WB (429). У базового токена на ярлыки всего 2 запроса в час — замените токен на персональный категории «Контент».`,
            { status: 429, body: sanitizeDetail(text, token), code: "rate_limit_base" }
          );
        }
        const rawRetry = resp.headers?.get?.("X-Ratelimit-Retry") || resp.headers?.get?.("Retry-After") || "";
        const parsedWait = parseInt(rawRetry, 10);
        // В браузере WB не открывает X-Ratelimit-Retry через CORS, поэтому ждём с запасом.
        const waitSec = Number.isFinite(parsedWait) && parsedWait > 0
          ? Math.min(Math.max(parsedWait, 2), 70)
          : 21;
        if (attempt + 1 < maxAttempts) {
          if (progress) progress(`${role ? role + ": " : ""}Лимит WB (429), жду ${waitSec} с и повторяю…`);
          await sleep(waitSec * 1000, signal);
          continue;
        }
        throw new WBError(humanHttpError(429, url, sanitizeDetail(text, token), role), {
          status: 429,
          body: sanitizeDetail(text, token),
          code: "rate_limit",
        });
      }

      if (resp.status >= 500 && !isWrite && attempt + 1 < maxAttempts) {
        if (progress) progress(`${role ? role + ": " : ""}WB временно ответил ${resp.status}, повторяю…`);
        await sleep(2500, signal);
        continue;
      }

      if (!resp.ok) {
        const detail = sanitizeDetail(parsed?.errorText || parsed?.detail || text, token);
        throw new WBError(humanHttpError(resp.status, url, detail, role), {
          status: resp.status,
          body: detail,
          code: resp.status === 401 ? "unauthorized" : resp.status === 403 ? "forbidden" : "http_error",
        });
      }

      if (parsed && typeof parsed === "object" && parsed.error === true) {
        const detail = sanitizeDetail(parsed.errorText || parsed.additionalErrors || text, token);
        throw new WBError(`${role ? role + ": " : ""}WB вернул ошибку: ${detail || "операция отклонена."}`, {
          status: resp.status,
          body: detail,
          code: "wb_api_error",
        });
      }

      if (isWrite && (!parsed || typeof parsed !== "object" || parsed.error !== false)) {
        throw new WBError(`${role ? role + ": " : ""}WB не подтвердил выполнение записи.`, {
          status: resp.status,
          body: sanitizeDetail(text, token),
          code: "unconfirmed_write",
        });
      }

      return parsed;
    }

    throw new WBError(`${role ? role + ": " : ""}Не удалось выполнить запрос к WB.`);
  }

  async function fetchSellerName(token, { fetchImpl = globalThis.fetch, signal = null } = {}) {
    try {
      const res = await wbRequest("GET", `${COMMON}/api/v1/seller-info`, token, undefined, {
        retries: 0,
        fetchImpl,
        signal,
      });
      return String(res?.tradeMark || res?.name || "").trim();
    } catch (err) {
      if (err instanceof AbortTransferError) throw err;
      return "";
    }
  }

  async function fetchTags(token, {
    role = "",
    isBase = false,
    progress = null,
    fetchImpl = globalThis.fetch,
    signal = null,
    pace = null,
  } = {}) {
    const res = await wbRequest("GET", `${CONTENT}/content/v2/tags`, token, undefined, {
      role,
      isBaseTagOp: isBase,
      progress,
      fetchImpl,
      signal,
      pace,
    });
    if (!res || typeof res !== "object") {
      throw new WBError(`${role ? role + ": " : ""}WB вернул справочник ярлыков в неожиданном формате.`);
    }
    const rows = res.data === null || res.data === undefined ? [] : res.data;
    if (!Array.isArray(rows)) {
      throw new WBError(`${role ? role + ": " : ""}WB вернул справочник ярлыков в неожиданном формате.`);
    }
    const tags = [];
    const seenIds = new Set();
    const seenNames = new Set();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const id = row.id;
      const name = typeof row.name === "string" ? row.name : "";
      if (!positiveInt(id) || !name.trim()) {
        throw new WBError(`${role ? role + ": " : ""}WB вернул ярлык с некорректным ID или названием.`);
      }
      if (seenIds.has(id) || seenNames.has(name)) {
        throw new WBError(`${role ? role + ": " : ""}В справочнике WB дублируется ярлык «${name}».`);
      }
      seenIds.add(id);
      seenNames.add(name);
      tags.push({
        id,
        name,
        color: normalizeTagColor(row.color),
      });
    }
    return tags;
  }

  function normalizeCardTags(rawTags, role, nmID) {
    if (rawTags === undefined || rawTags === null) return null;
    if (!Array.isArray(rawTags)) {
      throw new WBError(`${role ? role + ": " : ""}WB вернул некорректное поле ярлыков у карточки ${nmID}.`);
    }
    const out = [];
    const seen = new Set();
    for (const item of rawTags) {
      if (!item || typeof item !== "object" || !positiveInt(item.id)) {
        throw new WBError(`${role ? role + ": " : ""}WB вернул некорректный ярлык у карточки ${nmID}.`);
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({
        id: item.id,
        name: typeof item.name === "string" ? item.name : "",
        color: normalizeTagColor(item.color),
      });
    }
    return out;
  }

  async function fetchCards(token, {
    role = "",
    tagIDs = null,
    progress = null,
    fetchImpl = globalThis.fetch,
    signal = null,
    pace = null,
  } = {}) {
    const cards = [];
    const seenNm = new Set();
    const seenCursors = new Set();
    let cursor = { limit: PAGE_SIZE };
    const filter = { withPhoto: -1 };
    if (Array.isArray(tagIDs) && tagIDs.length) {
      filter.tagIDs = tagIDs;
    }

    for (;;) {
      const res = await wbRequest("POST", `${CONTENT}/content/v2/get/cards/list`, token, {
        settings: {
          sort: { ascending: true },
          cursor,
          filter,
        },
      }, { role, progress, fetchImpl, signal, pace });

      const batch = res?.cards;
      if (!Array.isArray(batch)) {
        throw new WBError(`${role ? role + ": " : ""}WB вернул каталог карточек в неожиданном формате.`);
      }

      for (const row of batch) {
        if (!row || typeof row !== "object") continue;
        const nmID = row.nmID;
        if (!positiveInt(nmID)) {
          throw new WBError(`${role ? role + ": " : ""}WB вернул карточку без корректного nmID.`);
        }
        if (seenNm.has(nmID)) continue;
        seenNm.add(nmID);
        if (row.vendorCode !== undefined && row.vendorCode !== null && typeof row.vendorCode !== "string") {
          throw new WBError(`${role ? role + ": " : ""}WB вернул некорректный артикул продавца для карточки ${nmID}.`);
        }
        const photo = row.photos?.[0];
        cards.push({
          nmID,
          imtID: row.imtID || null,
          vendorCode: row.vendorCode || "",
          subjectName: row.subjectName || "Без категории",
          title: row.title || "",
          photoUrl: photo?.c246x328 || photo?.c516x688 || photo?.big || "",
          tags: normalizeCardTags(row.tags, role, nmID),
        });
      }

      if (progress) {
        const suffix = tagIDs ? " (проверка уже размеченных)" : "";
        progress(`${role ? role + ": " : ""}Загружено карточек: ${cards.length}${suffix}`);
      }

      const next = res?.cursor || {};
      const total = next.total ?? batch.length;
      if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
        throw new WBError(`${role ? role + ": " : ""}WB вернул некорректный размер страницы каталога.`);
      }
      if (total < PAGE_SIZE && batch.length < PAGE_SIZE) {
        break;
      }
      if (!next.updatedAt || !positiveInt(next.nmID)) {
        throw new WBError(`${role ? role + ": " : ""}WB не вернул курсор следующей страницы каталога. Повторите загрузку.`);
      }
      const cursorKey = `${next.updatedAt}|${next.nmID}`;
      if (seenCursors.has(cursorKey)) {
        throw new WBError(`${role ? role + ": " : ""}WB повторил страницу каталога. Повторите загрузку.`);
      }
      seenCursors.add(cursorKey);
      cursor = { limit: PAGE_SIZE, updatedAt: next.updatedAt, nmID: next.nmID };
    }

    return cards;
  }

  function enrichTagDetails(cardTags, tagMapById) {
    if (!Array.isArray(cardTags)) return cardTags;
    return cardTags.map(t => {
      const fromDict = tagMapById.get(t.id);
      return {
        id: t.id,
        name: fromDict ? fromDict.name : t.name,
        color: fromDict ? fromDict.color : normalizeTagColor(t.color),
      };
    }).filter(t => t.name);
  }

  async function fetchStoreSnapshot(token, {
    role = "Магазин",
    tokenInfo = null,
    verifyOmittedTags = false,
    progress = null,
    fetchImpl = globalThis.fetch,
    signal = null,
    pauseMs = DEFAULT_PAUSE_MS,
  } = {}) {
    const info = tokenInfo || inspectToken(token);
    const pace = createRateLimiter(pauseMs);

    if (progress) progress(`${role}: загружаю справочник ярлыков…`);
    const tags = await fetchTags(token, {
      role,
      isBase: Boolean(info?.isBase),
      progress,
      fetchImpl,
      signal,
      pace,
    });
    const tagById = new Map(tags.map(t => [t.id, t]));

    if (progress) progress(`${role}: загружаю карточки товаров…`);
    const cards = await fetchCards(token, {
      role,
      progress,
      fetchImpl,
      signal,
      pace,
    });

    for (const card of cards) {
      if (card.tags !== null) {
        card.tags = enrichTagDetails(card.tags, tagById);
      }
    }

    const omittedCount = cards.filter(c => c.tags === null).length;
    if (omittedCount > 0) {
      if (tags.length === 0) {
        // В магазине вообще нет ни одного ярлыка — значит все карточки точно без ярлыков.
        for (const card of cards) {
          if (card.tags === null) card.tags = [];
        }
      } else if (verifyOmittedTags) {
        // В WB поле tags часто опускается, когда ярлыков нет. Делаем контрольную выборку
        // по фильтру tagIDs (логика OR в WB API), чтобы гарантированно не затереть уже размеченные карточки.
        if (progress) progress(`${role}: перепроверяю карточки с ярлыками в WB…`);
        const taggedRows = await fetchCards(token, {
          role,
          tagIDs: tags.map(t => t.id),
          progress,
          fetchImpl,
          signal,
          pace,
        });
        const taggedByNm = new Map(taggedRows.map(c => [c.nmID, c]));
        for (const card of cards) {
          if (card.tags !== null) continue;
          const matched = taggedByNm.get(card.nmID);
          if (!matched) {
            card.tags = [];
          } else if (Array.isArray(matched.tags) && matched.tags.length > 0) {
            card.tags = enrichTagDetails(matched.tags, tagById);
          } else {
            // Карточка попала в фильтр tagIDs, но WB не прислал массив tags — помечаем как неподтверждённую,
            // чтобы ни при каких обстоятельствах не затереть её существующие ярлыки.
            card.tags = null;
            card.hasUnknownExistingTags = true;
          }
        }
      } else {
        // Для старого магазина (откуда копируем): WB опускает поле tags у неразмеченных карточек.
        for (const card of cards) {
          if (card.tags === null) card.tags = [];
        }
      }
    }

    const sellerName = await fetchSellerName(token, { fetchImpl, signal });

    return {
      sid: info?.sid || "",
      sellerName,
      tokenInfo: info,
      tags,
      cards,
      fetchedAt: new Date().toISOString(),
    };
  }

  function buildTransferPlan(sourceStore, targetStore) {
    const sourceByCode = new Map();
    const sourceByNormalized = new Map();

    for (const card of sourceStore.cards) {
      const code = card.vendorCode || "";
      if (!sourceByCode.has(code)) sourceByCode.set(code, []);
      sourceByCode.get(code).push(card);

      const norm = code.trim().toLowerCase();
      if (norm) {
        if (!sourceByNormalized.has(norm)) sourceByNormalized.set(norm, []);
        sourceByNormalized.get(norm).push(card);
      }
    }

    const targetCodeCounts = new Map();
    const targetCodesSet = new Set();
    for (const card of targetStore.cards) {
      const code = card.vendorCode || "";
      targetCodeCounts.set(code, (targetCodeCounts.get(code) || 0) + 1);
      if (code) targetCodesSet.add(code);
    }

    const sourceTagByName = new Map(sourceStore.tags.map(t => [t.name, t]));
    const targetTagByName = new Map(targetStore.tags.map(t => [t.name, t]));

    const ready = [];
    const alreadyTagged = [];
    const skipped = [];

    const sortedTarget = [...targetStore.cards].sort((a, b) =>
      a.vendorCode.localeCompare(b.vendorCode, "ru", { numeric: true }) || (a.nmID - b.nmID)
    );

    for (const card of sortedTarget) {
      if (card.tags === null) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "unconfirmed_target_tags",
          reasonText: card.hasUnknownExistingTags
            ? "Карточка уже имеет ярлыки в WB, но список не подтверждён — пропущена ради безопасности"
            : "WB не подтвердил отсутствие ярлыков у карточки",
          hint: "",
        });
        continue;
      }

      if (card.tags.length > 0) {
        const srcMatches = sourceByCode.get(card.vendorCode) || [];
        const srcTagNames = srcMatches.length === 1 && Array.isArray(srcMatches[0].tags)
          ? srcMatches[0].tags.map(t => t.name)
          : [];
        alreadyTagged.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          subjectName: card.subjectName,
          photoUrl: card.photoUrl,
          existingTags: card.tags.map(t => ({
            id: t.id,
            name: t.name,
            color: normalizeTagColor(t.color),
          })),
          sourceTagNames: srcTagNames,
        });
        continue;
      }

      if (!card.vendorCode.trim()) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "empty_vendor_code",
          reasonText: "Пустой артикул продавца в новом магазине",
          hint: "",
        });
        continue;
      }

      const targetDupCount = targetCodeCounts.get(card.vendorCode) || 0;
      if (targetDupCount > 1) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "duplicate_in_target",
          reasonText: `Артикул продавца повторяется в новом магазине (${targetDupCount} шт.)`,
          hint: "Пропущено, чтобы не разметить дубль по ошибке.",
        });
        continue;
      }

      const srcMatches = sourceByCode.get(card.vendorCode) || [];
      if (srcMatches.length === 0) {
        const norm = card.vendorCode.trim().toLowerCase();
        const nearMatches = (sourceByNormalized.get(norm) || []).map(c => c.vendorCode);
        const uniqueNear = [...new Set(nearMatches)].filter(v => v !== card.vendorCode);
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "not_in_source",
          reasonText: "Артикул не найден в старом магазине",
          hint: uniqueNear.length
            ? `Похожий артикул в старом магазине (отличается регистр или пробелы): ${uniqueNear.slice(0, 3).join(", ")}`
            : "",
        });
        continue;
      }

      if (srcMatches.length > 1) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "duplicate_in_source",
          reasonText: `Артикул повторяется в старом магазине (${srcMatches.length} шт.)`,
          hint: "Неоднозначное соответствие — проверьте карточки в старом магазине.",
        });
        continue;
      }

      const srcCard = srcMatches[0];
      const srcTags = Array.isArray(srcCard.tags) ? srcCard.tags : [];
      if (srcTags.length === 0) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "no_tags_in_source",
          reasonText: "В старом магазине у этого товара нет ярлыков",
          hint: "",
        });
        continue;
      }

      // Собираем уникальные имена ярлыков из старой карточки.
      const seenTagNames = new Set();
      const tagDetails = [];
      for (const t of srcTags) {
        if (!t.name || seenTagNames.has(t.name)) continue;
        seenTagNames.add(t.name);
        const dictTag = sourceTagByName.get(t.name);
        const targetTag = targetTagByName.get(t.name);
        tagDetails.push({
          name: t.name,
          color: normalizeTagColor(targetTag?.color || dictTag?.color || t.color),
          existsInTarget: Boolean(targetTag),
        });
      }

      if (tagDetails.length > TAG_LIMIT) {
        skipped.push({
          nmID: card.nmID,
          vendorCode: card.vendorCode,
          title: card.title,
          photoUrl: card.photoUrl,
          reasonCode: "too_many_tags",
          reasonText: `Больше ${TAG_LIMIT} ярлыков на карточке (${tagDetails.length})`,
          hint: "",
        });
        continue;
      }

      ready.push({
        nmID: card.nmID,
        vendorCode: card.vendorCode,
        title: card.title || srcCard.title || "",
        subjectName: card.subjectName || srcCard.subjectName || "",
        photoUrl: card.photoUrl || srcCard.photoUrl || "",
        sourceNmID: srcCard.nmID,
        tagNames: tagDetails.map(t => t.name),
        missingTagNames: tagDetails.filter(t => !t.existsInTarget).map(t => t.name),
        tags: tagDetails,
      });
    }

    // Статистика по ярлыкам, участвующим в переносе.
    const tagUsageMap = new Map();
    for (const item of ready) {
      for (const tag of item.tags) {
        if (!tagUsageMap.has(tag.name)) {
          tagUsageMap.set(tag.name, {
            name: tag.name,
            color: tag.color,
            existsInTarget: tag.existsInTarget,
            count: 0,
          });
        }
        tagUsageMap.get(tag.name).count += 1;
      }
    }
    const transferableTags = [...tagUsageMap.values()].sort((a, b) =>
      b.count - a.count || a.name.localeCompare(b.name, "ru")
    );

    // Информационно: размеченные товары старого магазина, которых ещё нет в новом.
    const sourceOnlyTagged = sourceStore.cards
      .filter(c => c.vendorCode && Array.isArray(c.tags) && c.tags.length > 0 && !targetCodesSet.has(c.vendorCode))
      .map(c => ({
        nmID: c.nmID,
        vendorCode: c.vendorCode,
        title: c.title,
        tagNames: c.tags.map(t => t.name),
      }));

    const basePlan = {
      sourceStore: {
        sid: sourceStore.sid,
        sellerName: sourceStore.sellerName,
        totalCards: sourceStore.cards.length,
        totalTags: sourceStore.tags.length,
        tags: sourceStore.tags,
      },
      targetStore: {
        sid: targetStore.sid,
        sellerName: targetStore.sellerName,
        totalCards: targetStore.cards.length,
        totalTags: targetStore.tags.length,
        tags: targetStore.tags,
      },
      ready,
      alreadyTagged,
      skipped,
      transferableTags,
      sourceOnlyTagged,
      createdAt: new Date().toISOString(),
    };

    basePlan.initialSummary = summarizeSelection(basePlan, new Set(ready.map(r => r.nmID)));
    return basePlan;
  }

  function summarizeSelection(plan, selectedNmIds, enabledTagNames = null) {
    const targetTagByName = new Map(plan.targetStore.tags.map(t => [t.name, t]));
    const effectiveItems = [];
    const tagsToCreateMap = new Map();

    for (const item of plan.ready) {
      if (!selectedNmIds.has(item.nmID)) continue;
      const chosenTags = enabledTagNames
        ? item.tags.filter(t => enabledTagNames.has(t.name))
        : item.tags;
      if (!chosenTags.length) continue;
      effectiveItems.push({ ...item, tags: chosenTags, tagNames: chosenTags.map(t => t.name) });
      for (const tag of chosenTags) {
        if (!targetTagByName.has(tag.name)) {
          if (!tagsToCreateMap.has(tag.name)) {
            tagsToCreateMap.set(tag.name, {
              name: tag.name,
              color: tag.color,
              count: 0,
            });
          }
          tagsToCreateMap.get(tag.name).count += 1;
        }
      }
    }

    const tagsToCreate = [...tagsToCreateMap.values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));
    const projectedTargetTags = plan.targetStore.totalTags + tagsToCreate.length;
    const tagLimitExceeded = projectedTargetTags > TAG_LIMIT;
    const invalidNameTags = tagsToCreate.filter(t => t.name.length > TAG_NAME_MAX);

    return {
      effectiveItems,
      selectedCount: effectiveItems.length,
      tagsToCreate,
      projectedTargetTags,
      tagLimitExceeded,
      invalidNameTags,
      canExecute: effectiveItems.length > 0 && !tagLimitExceeded && invalidNameTags.length === 0,
    };
  }

  async function createMissingTags(targetToken, tagsToCreate, {
    role = "Новый магазин",
    isBase = false,
    existingTags = [],
    onEvent = () => {},
    fetchImpl = globalThis.fetch,
    signal = null,
    pace = null,
    pollDelayMs = 1500,
  } = {}) {
    let currentTags = [...existingTags];
    let byName = new Map(currentTags.map(t => [t.name, t]));
    const created = [];

    for (const tag of tagsToCreate) {
      if (signal?.aborted) throw new AbortTransferError();
      if (byName.has(tag.name)) continue;

      onEvent({ type: "log", level: "info", message: `Создаю ярлык «${tag.name}» (${resolveTagVisual(tag.color).label.toLowerCase()})…` });
      let createError = null;
      try {
        await wbRequest("POST", `${CONTENT}/content/v2/tag`, targetToken, {
          name: tag.name,
          color: normalizeTagColor(tag.color),
        }, {
          role,
          isWrite: true,
          isBaseTagOp: isBase,
          progress: msg => onEvent({ type: "log", level: "warn", message: msg }),
          fetchImpl,
          signal,
          pace,
        });
      } catch (err) {
        if (err instanceof AbortTransferError || err?.code === "rate_limit_base" || err?.code === "forbidden" || err?.code === "unauthorized") {
          throw err;
        }
        createError = err;
      }

      // Подтверждаем появление ярлыка в справочнике WB и получаем его реальный id.
      let found = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await sleep(pollDelayMs, signal);
        currentTags = await fetchTags(targetToken, {
          role,
          isBase,
          progress: msg => onEvent({ type: "log", level: "warn", message: msg }),
          fetchImpl,
          signal,
          pace,
        });
        byName = new Map(currentTags.map(t => [t.name, t]));
        if (byName.has(tag.name)) {
          found = byName.get(tag.name);
          break;
        }
      }

      if (!found) {
        throw createError || new WBError(`WB не подтвердил создание ярлыка «${tag.name}».`);
      }

      created.push(found);
      onEvent({ type: "tag_created", tag: found });
      onEvent({ type: "log", level: "ok", message: `Ярлык «${found.name}» создан (ID ${found.id}).` });
    }

    return { tags: currentTags, byName, created };
  }

  async function executeTransfer({
    plan,
    selectedNmIds,
    enabledTagNames = null,
    targetToken,
    targetTokenInfo = null,
    fetchImpl = globalThis.fetch,
    signal = null,
    onEvent = () => {},
    pauseMs = DEFAULT_PAUSE_MS,
    verifyDelayMs = 2000,
    verifyAttempts = 3,
  }) {
    const selection = summarizeSelection(plan, selectedNmIds, enabledTagNames);
    if (!selection.effectiveItems.length) {
      throw new WBError("Не выбрано ни одной карточки для переноса.");
    }
    if (selection.tagLimitExceeded) {
      throw new WBError(`Не хватит места для новых ярлыков: станет ${selection.projectedTargetTags} при лимите WB ${TAG_LIMIT} на магазин.`);
    }
    if (selection.invalidNameTags.length > 0) {
      const names = selection.invalidNameTags.map(t => `«${t.name}»`).join(", ");
      throw new WBError(`Нельзя создать ярлык длиннее ${TAG_NAME_MAX} символов (лимит WB): ${names}. Отключите их перед переносом.`);
    }

    const info = targetTokenInfo || inspectToken(targetToken);
    if (!info || !info.valid || info.isExpired) {
      throw new WBError(info?.error || "Токен нового магазина некорректен или истёк.");
    }
    if (plan.targetStore?.sid && info.sid && info.sid !== plan.targetStore.sid) {
      throw new WBError("Токен нового магазина относится к другому кабинету WB, чем при сверке. Обновите сверку перед переносом.");
    }
    if (info.isReadOnly === true) {
      throw new WBError("У токена нового магазина нет прав записи («Только чтение»).");
    }
    const pace = createRateLimiter(pauseMs);
    const isBase = Boolean(info?.isBase);

    const result = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stopped: false,
      sourceSid: plan.sourceStore.sid,
      targetSid: plan.targetStore.sid,
      requestedCount: selection.effectiveItems.length,
      createdTags: [],
      skippedOnRecheck: [],
      confirmed: [],
      unconfirmed: [],
      failed: [],
    };

    // Шаг 1. Контрольная перепроверка нового магазина перед любой записью.
    onEvent({ type: "phase", phase: "recheck", message: "Перепроверяю новый магазин перед записью…" });
    onEvent({ type: "log", level: "info", message: "Контрольная сверка нового магазина перед записью…" });

    let freshTarget;
    try {
      freshTarget = await fetchStoreSnapshot(targetToken, {
        role: "Новый магазин",
        tokenInfo: info,
        verifyOmittedTags: true,
        progress: msg => onEvent({ type: "progress_text", message: msg }),
        fetchImpl,
        signal,
        pauseMs,
      });
    } catch (err) {
      if (err instanceof AbortTransferError) {
        result.stopped = true;
        result.finishedAt = new Date().toISOString();
        onEvent({ type: "log", level: "warn", message: "Остановлено пользователем до начала записи." });
        onEvent({ type: "phase", phase: "done", message: "Остановлено" });
        return result;
      }
      throw err;
    }

    const freshByNm = new Map(freshTarget.cards.map(c => [c.nmID, c]));
    const freshCodeCounts = new Map();
    for (const c of freshTarget.cards) {
      freshCodeCounts.set(c.vendorCode, (freshCodeCounts.get(c.vendorCode) || 0) + 1);
    }

    const eligible = [];
    for (const item of selection.effectiveItems) {
      const latest = freshByNm.get(item.nmID);
      let skipReason = "";
      if (!latest) {
        skipReason = "Карточка исчезла из каталога нового магазина";
      } else if (latest.vendorCode !== item.vendorCode || freshCodeCounts.get(item.vendorCode) !== 1) {
        skipReason = "Артикул продавца изменился или стал дублем";
      } else if (latest.tags === null) {
        skipReason = "WB не подтвердил отсутствие ярлыков у карточки";
      } else if (latest.tags.length > 0) {
        skipReason = "На карточке в новом магазине уже появились ярлыки";
      }
      if (skipReason) {
        result.skippedOnRecheck.push({ nmID: item.nmID, vendorCode: item.vendorCode, reason: skipReason });
        onEvent({ type: "item_status", nmID: item.nmID, status: "skipped", detail: skipReason });
        onEvent({ type: "log", level: "warn", message: `Пропущен ${item.vendorCode}: ${skipReason}.` });
      } else {
        eligible.push(item);
      }
    }

    if (!eligible.length) {
      result.finishedAt = new Date().toISOString();
      onEvent({ type: "log", level: "warn", message: "После перепроверки не осталось карточек для записи." });
      return result;
    }

    // Шаг 2. Создание недостающих ярлыков в новом магазине.
    const freshTagByName = new Map(freshTarget.tags.map(t => [t.name, t]));
    const missingMap = new Map();
    for (const item of eligible) {
      for (const tag of item.tags) {
        if (!freshTagByName.has(tag.name) && !missingMap.has(tag.name)) {
          missingMap.set(tag.name, tag);
        }
      }
    }
    const missingTags = [...missingMap.values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));
    if (freshTarget.tags.length + missingTags.length > TAG_LIMIT) {
      throw new WBError(
        `После сверки в новом магазине ${freshTarget.tags.length} ярлыков, нужно создать ещё ${missingTags.length} — превышен лимит WB (${TAG_LIMIT}).`
      );
    }

    let tagMap = freshTagByName;
    if (missingTags.length > 0) {
      onEvent({ type: "phase", phase: "create_tags", message: `Создаю недостающие ярлыки (${missingTags.length})…` });
      try {
        const createdRes = await createMissingTags(targetToken, missingTags, {
          role: "Новый магазин",
          isBase,
          existingTags: freshTarget.tags,
          onEvent: ev => {
            if (ev.type === "tag_created") result.createdTags.push(ev.tag);
            onEvent(ev);
          },
          fetchImpl,
          signal,
          pace,
          pollDelayMs: Math.min(verifyDelayMs, 2000),
        });
        tagMap = createdRes.byName;
      } catch (err) {
        if (err instanceof AbortTransferError) {
          result.stopped = true;
          result.finishedAt = new Date().toISOString();
          onEvent({ type: "log", level: "warn", message: "Остановлено пользователем на этапе создания ярлыков." });
          onEvent({ type: "phase", phase: "done", message: "Остановлено" });
          return result;
        }
        throw err;
      }
    }

    // Шаг 3. Проставляем ярлыки на карточки.
    onEvent({ type: "phase", phase: "linking", message: `Проставляю ярлыки (${eligible.length} карточек)…`, total: eligible.length });
    const attempted = [];

    for (let i = 0; i < eligible.length; i += 1) {
      if (signal?.aborted) {
        result.stopped = true;
        onEvent({ type: "log", level: "warn", message: `Остановлено пользователем после ${attempted.length} из ${eligible.length} карточек.` });
        break;
      }

      const item = eligible[i];
      const tagIds = [];
      for (const tag of item.tags) {
        const targetTag = tagMap.get(tag.name);
        if (targetTag) tagIds.push(targetTag.id);
      }
      const uniqueIds = [...new Set(tagIds)].sort((a, b) => a - b);
      if (!uniqueIds.length || uniqueIds.length > TAG_LIMIT) {
        result.failed.push({ nmID: item.nmID, vendorCode: item.vendorCode, error: "Некорректный набор ярлыков." });
        onEvent({ type: "item_status", nmID: item.nmID, status: "error", detail: "Некорректный набор ярлыков" });
        continue;
      }

      onEvent({ type: "item_status", nmID: item.nmID, status: "writing", index: i + 1, total: eligible.length });

      try {
        await wbRequest("POST", `${CONTENT}/content/v2/tag/nomenclature/link`, targetToken, {
          nmID: item.nmID,
          tagsIDs: uniqueIds,
        }, {
          role: "Новый магазин",
          isWrite: true,
          isBaseTagOp: isBase,
          progress: msg => onEvent({ type: "log", level: "warn", message: msg }),
          fetchImpl,
          signal,
          pace,
        });
        attempted.push({ item, tagIds: uniqueIds });
        onEvent({ type: "item_status", nmID: item.nmID, status: "sent", index: i + 1, total: eligible.length });
        onEvent({
          type: "log",
          level: "info",
          message: `[${i + 1}/${eligible.length}] ${item.vendorCode} → ${item.tagNames.join(", ")}`,
        });
      } catch (err) {
        if (err instanceof AbortTransferError) {
          result.stopped = true;
          onEvent({ type: "item_status", nmID: item.nmID, status: "pending" });
          onEvent({ type: "log", level: "warn", message: `Остановлено на карточке ${item.vendorCode}.` });
          break;
        }
        result.failed.push({ nmID: item.nmID, vendorCode: item.vendorCode, error: err.message });
        onEvent({ type: "item_status", nmID: item.nmID, status: "error", detail: err.message });
        onEvent({ type: "log", level: "err", message: `Ошибка на ${item.vendorCode}: ${err.message}` });

        // При критической ошибке авторизации или базового лимита останавливаем серию сразу.
        if (err.code === "unauthorized" || err.code === "forbidden" || err.code === "rate_limit_base") {
          break;
        }
      }
    }

    // Шаг 4. Финальная сверка применённых карточек в WB.
    if (attempted.length > 0) {
      onEvent({ type: "phase", phase: "verifying", message: "Проверяю сохранённые ярлыки в WB…" });
      onEvent({ type: "log", level: "info", message: `Проверяю результат в WB для ${attempted.length} карточек…` });

      let pending = new Map(attempted.map(a => [a.item.nmID, a]));
      for (let attempt = 0; attempt < verifyAttempts && pending.size > 0; attempt += 1) {
        try {
          await sleep(verifyDelayMs, null);
          const verifiedSnapshot = await fetchStoreSnapshot(targetToken, {
            role: "Новый магазин (проверка)",
            tokenInfo: info,
            verifyOmittedTags: false,
            progress: msg => onEvent({ type: "progress_text", message: msg }),
            fetchImpl,
            signal: null,
            pauseMs,
          });
          const verifiedByNm = new Map(verifiedSnapshot.cards.map(c => [c.nmID, c]));
          for (const [nmID, entry] of [...pending.entries()]) {
            const current = verifiedByNm.get(nmID);
            const currentIds = new Set((current?.tags || []).map(t => t.id));
            if (current && current.vendorCode === entry.item.vendorCode && entry.tagIds.every(id => currentIds.has(id))) {
              result.confirmed.push({
                nmID,
                vendorCode: entry.item.vendorCode,
                tagNames: entry.item.tagNames,
              });
              onEvent({ type: "item_status", nmID, status: "confirmed" });
              pending.delete(nmID);
            }
          }
        } catch (verifyErr) {
          onEvent({ type: "log", level: "warn", message: `Не удалось перечитать каталог при проверке: ${verifyErr.message}` });
          break;
        }
      }

      for (const [nmID, entry] of pending.entries()) {
        result.unconfirmed.push({
          nmID,
          vendorCode: entry.item.vendorCode,
          tagNames: entry.item.tagNames,
        });
        onEvent({ type: "item_status", nmID, status: "unconfirmed", detail: "Запрос отправлен, но WB ещё не обновил карточку" });
        onEvent({ type: "log", level: "warn", message: `WB пока не подтвердил ярлыки у ${entry.item.vendorCode} (возможно, задержка индексации).` });
      }
    }

    result.finishedAt = new Date().toISOString();
    onEvent({ type: "phase", phase: "done", message: "Готово" });
    return result;
  }

  // ---------- Реалистичный демо-набор для проверки интерфейса без реальных токенов ----------

  function createDemoData() {
    const sourceTags = [
      { id: 101, name: "Алмазка 40x50", color: "ECDAFF" },
      { id: 102, name: "Хит продаж", color: "FEE0E0" },
      { id: 103, name: "Новинка", color: "DEF1DD" },
      { id: 104, name: "Картина 40x50", color: "E4EAFF" },
      { id: 105, name: "Подарок", color: "FFECC7" },
      { id: 106, name: "Сезон весна", color: "D1CFD7" },
    ];
    const targetTags = [
      { id: 501, name: "Алмазка 40x50", color: "ECDAFF" },
      { id: 502, name: "Картина 40x50", color: "E4EAFF" },
    ];

    const byId = Object.fromEntries(sourceTags.map(t => [t.id, t]));
    const tById = Object.fromEntries(targetTags.map(t => [t.id, t]));

    const sourceCards = [
      { nmID: 14820105, vendorCode: "RWA105", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Рыжий кот у окна» 40×50", photoUrl: "", tags: [byId[101], byId[102]] },
      { nmID: 14820108, vendorCode: "RWA108", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Ночной Токио» 40×50", photoUrl: "", tags: [byId[101], byId[103]] },
      { nmID: 14820112, vendorCode: "RWA112", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Горное озеро» 40×50", photoUrl: "", tags: [byId[101], byId[105]] },
      { nmID: 14820119, vendorCode: "RWA119", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Пионы в вазе» 40×50", photoUrl: "", tags: [byId[101], byId[106], byId[105]] },
      { nmID: 14820124, vendorCode: "RWA124", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Маяк на рассвете» 40×50", photoUrl: "", tags: [byId[101]] },
      { nmID: 14820131, vendorCode: "RWA131", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Волк в лесу» 40×50", photoUrl: "", tags: [byId[101], byId[102], byId[105]] },
      { nmID: 15100139, vendorCode: "CN0139", subjectName: "Картины по номерам", title: "Картина по номерам «Лавандовое поле» 40×50", photoUrl: "", tags: [byId[104], byId[102]] },
      { nmID: 15100144, vendorCode: "CN0144", subjectName: "Картины по номерам", title: "Картина по номерам «Итальянский дворик» 40×50", photoUrl: "", tags: [byId[104], byId[103]] },
      { nmID: 15100151, vendorCode: "CN0151", subjectName: "Картины по номерам", title: "Картина по номерам «Морской бриз» 40×50", photoUrl: "", tags: [byId[104], byId[106]] },
      { nmID: 16200075, vendorCode: "PWB0075", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Кофейный аромат» 40×50", photoUrl: "", tags: [byId[101], byId[105]] },
      { nmID: 16200082, vendorCode: "PWB0082", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Северное сияние» 40×50", photoUrl: "", tags: [byId[101], byId[103]] },
      { nmID: 16200090, vendorCode: "PWB0090", subjectName: "Картины по номерам", title: "Картина по номерам «Тёплый вечер» 40×50", photoUrl: "", tags: [byId[104]] },
      // Уже размеченные в новом магазине (не трогаем)
      { nmID: 14820101, vendorCode: "RWA101", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Подсолнухи» 40×50", photoUrl: "", tags: [byId[101], byId[102]] },
      { nmID: 15100120, vendorCode: "CN0120", subjectName: "Картины по номерам", title: "Картина по номерам «Утро в сосновом лесу» 40×50", photoUrl: "", tags: [byId[104], byId[105]] },
      // В старом магазине без ярлыков
      { nmID: 16200099, vendorCode: "PWB0099", subjectName: "Вышивка", title: "Набор для вышивки «Ромашки»", photoUrl: "", tags: [] },
      // Почти совпадение (отличается регистр)
      { nmID: 16200110, vendorCode: "RWA210", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Закат над морем» 40×50", photoUrl: "", tags: [byId[101]] },
      // Дубль в старом магазине
      { nmID: 16200201, vendorCode: "CWA8612", subjectName: "Картины по номерам", title: "Картина по номерам «Осенний парк» (вариант 1)", photoUrl: "", tags: [byId[104]] },
      { nmID: 16200202, vendorCode: "CWA8612", subjectName: "Картины по номерам", title: "Картина по номерам «Осенний парк» (вариант 2)", photoUrl: "", tags: [byId[104], byId[105]] },
      // Есть только в старом магазине
      { nmID: 16200300, vendorCode: "RWA999", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Зимняя сказка» 40×50", photoUrl: "", tags: [byId[101], byId[105]] },
    ];

    const targetCards = [
      { nmID: 29100105, vendorCode: "RWA105", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Рыжий кот у окна» 40×50", photoUrl: "", tags: [] },
      { nmID: 29100108, vendorCode: "RWA108", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Ночной Токио» 40×50", photoUrl: "", tags: [] },
      { nmID: 29100112, vendorCode: "RWA112", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Горное озеро» 40×50", photoUrl: "", tags: [] },
      { nmID: 29100119, vendorCode: "RWA119", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Пионы в вазе» 40×50", photoUrl: "", tags: [] },
      { nmID: 29100124, vendorCode: "RWA124", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Маяк на рассвете» 40×50", photoUrl: "", tags: [] },
      { nmID: 29100131, vendorCode: "RWA131", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Волк в лесу» 40×50", photoUrl: "", tags: [] },
      { nmID: 29200139, vendorCode: "CN0139", subjectName: "Картины по номерам", title: "Картина по номерам «Лавандовое поле» 40×50", photoUrl: "", tags: [] },
      { nmID: 29200144, vendorCode: "CN0144", subjectName: "Картины по номерам", title: "Картина по номерам «Итальянский дворик» 40×50", photoUrl: "", tags: [] },
      { nmID: 29200151, vendorCode: "CN0151", subjectName: "Картины по номерам", title: "Картина по номерам «Морской бриз» 40×50", photoUrl: "", tags: [] },
      { nmID: 29300075, vendorCode: "PWB0075", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Кофейный аромат» 40×50", photoUrl: "", tags: [] },
      { nmID: 29300082, vendorCode: "PWB0082", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Северное сияние» 40×50", photoUrl: "", tags: [] },
      { nmID: 29300090, vendorCode: "PWB0090", subjectName: "Картины по номерам", title: "Картина по номерам «Тёплый вечер» 40×50", photoUrl: "", tags: [] },
      // Уже размечены в новом магазине — не трогаем
      { nmID: 29100101, vendorCode: "RWA101", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Подсолнухи» 40×50", photoUrl: "", tags: [tById[501]] },
      { nmID: 29200120, vendorCode: "CN0120", subjectName: "Картины по номерам", title: "Картина по номерам «Утро в сосновом лесу» 40×50", photoUrl: "", tags: [tById[502]] },
      // Пропуски по разным причинам
      { nmID: 29300099, vendorCode: "PWB0099", subjectName: "Вышивка", title: "Набор для вышивки «Ромашки»", photoUrl: "", tags: [] },
      { nmID: 29300110, vendorCode: "rwa210", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Закат над морем» 40×50", photoUrl: "", tags: [] },
      { nmID: 29300201, vendorCode: "CWA8612", subjectName: "Картины по номерам", title: "Картина по номерам «Осенний парк»", photoUrl: "", tags: [] },
      { nmID: 29300404, vendorCode: "NEW0404", subjectName: "Алмазная мозаика", title: "Алмазная мозаика «Новая коллекция» 40×50", photoUrl: "", tags: [] },
    ];

    const sourceStore = {
      sid: "11111111-2222-4333-8444-555555555555",
      sellerName: "ИП Мозаика (старый магазин)",
      tokenInfo: { valid: true, sid: "11111111-2222-4333-8444-555555555555", tokenType: "персональный", isBase: false, isReadOnly: true },
      tags: sourceTags,
      cards: sourceCards,
      fetchedAt: new Date().toISOString(),
    };

    const targetStore = {
      sid: "99999999-8888-4777-8666-555555555555",
      sellerName: "ООО Мозаика Плюс (новый магазин)",
      tokenInfo: { valid: true, sid: "99999999-8888-4777-8666-555555555555", tokenType: "персональный", isBase: false, isReadOnly: false },
      tags: targetTags,
      cards: targetCards,
      fetchedAt: new Date().toISOString(),
    };

    return { sourceStore, targetStore };
  }

  async function executeDemoTransfer({
    plan,
    selectedNmIds,
    enabledTagNames = null,
    signal = null,
    onEvent = () => {},
  }) {
    const selection = summarizeSelection(plan, selectedNmIds, enabledTagNames);
    const result = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stopped: false,
      demo: true,
      sourceSid: plan.sourceStore.sid,
      targetSid: plan.targetStore.sid,
      requestedCount: selection.effectiveItems.length,
      createdTags: [],
      skippedOnRecheck: [],
      confirmed: [],
      unconfirmed: [],
      failed: [],
    };

    onEvent({ type: "phase", phase: "recheck", message: "Перепроверяю новый магазин (демо)…" });
    onEvent({ type: "log", level: "info", message: "Демо-режим: реальные запросы в WB не отправляются." });
    try {
      await sleep(350, signal);

      if (selection.tagsToCreate.length > 0) {
        onEvent({ type: "phase", phase: "create_tags", message: `Создаю ярлыки (${selection.tagsToCreate.length})…` });
        let nextId = 510;
        for (const tag of selection.tagsToCreate) {
          await sleep(220, signal);
          const created = { id: nextId++, name: tag.name, color: tag.color };
          result.createdTags.push(created);
          onEvent({ type: "tag_created", tag: created });
          onEvent({ type: "log", level: "ok", message: `Создан ярлык «${created.name}» (демо ID ${created.id}).` });
        }
      }
    } catch (err) {
      if (err instanceof AbortTransferError) {
        result.stopped = true;
        result.finishedAt = new Date().toISOString();
        onEvent({ type: "log", level: "warn", message: "Остановлено пользователем." });
        onEvent({ type: "phase", phase: "done", message: "Остановлено" });
        return result;
      }
      throw err;
    }

    onEvent({ type: "phase", phase: "linking", message: `Проставляю ярлыки (${selection.effectiveItems.length})…`, total: selection.effectiveItems.length });
    const sent = [];
    for (let i = 0; i < selection.effectiveItems.length; i += 1) {
      if (signal?.aborted) {
        result.stopped = true;
        onEvent({ type: "log", level: "warn", message: `Остановлено после ${sent.length} из ${selection.effectiveItems.length} карточек.` });
        break;
      }
      const item = selection.effectiveItems[i];
      onEvent({ type: "item_status", nmID: item.nmID, status: "writing", index: i + 1, total: selection.effectiveItems.length });
      try {
        await sleep(170, signal);
      } catch (err) {
        if (err instanceof AbortTransferError) {
          result.stopped = true;
          onEvent({ type: "item_status", nmID: item.nmID, status: "pending" });
          break;
        }
        throw err;
      }
      sent.push(item);
      onEvent({ type: "item_status", nmID: item.nmID, status: "sent", index: i + 1, total: selection.effectiveItems.length });
      onEvent({ type: "log", level: "info", message: `[${i + 1}/${selection.effectiveItems.length}] ${item.vendorCode} → ${item.tagNames.join(", ")}` });
    }

    if (sent.length > 0) {
      onEvent({ type: "phase", phase: "verifying", message: "Сверяю результат в новом магазине (демо)…" });
      await sleep(320, null);
      for (const item of sent) {
        result.confirmed.push({ nmID: item.nmID, vendorCode: item.vendorCode, tagNames: item.tagNames });
        onEvent({ type: "item_status", nmID: item.nmID, status: "confirmed" });
      }
      onEvent({ type: "log", level: "ok", message: `Подтверждено карточек: ${result.confirmed.length} из ${selection.effectiveItems.length}.` });
    }

    result.finishedAt = new Date().toISOString();
    onEvent({ type: "phase", phase: "done", message: "Готово (демо)" });
    return result;
  }

  return {
    CONTENT,
    COMMON,
    PAGE_SIZE,
    TAG_LIMIT,
    TAG_NAME_MAX,
    DEFAULT_PAUSE_MS,
    TOKEN_TYPES,
    WB_COLORS,
    WBError,
    AbortTransferError,
    sleep,
    normalizeTagColor,
    resolveTagVisual,
    cleanToken,
    inspectToken,
    validateTokenPair,
    wbRequest,
    fetchSellerName,
    fetchTags,
    fetchCards,
    fetchStoreSnapshot,
    buildTransferPlan,
    summarizeSelection,
    createMissingTags,
    executeTransfer,
    createDemoData,
    executeDemoTransfer,
  };
});
