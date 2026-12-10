import test from "node:test";
import assert from "node:assert/strict";
import "./core.js";

const Core = globalThis.WbTagTransfer;

function makeJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig_test_123456`;
}

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => headers[name] || headers[name.toLowerCase()] || null,
    },
    async text() {
      return body === null ? "" : JSON.stringify(body);
    },
  };
}

test("cleanToken и inspectToken корректно разбирают WB JWT токены", () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 60;

  const rwToken = makeJwt({ sid: "11111111-2222-4333-8444-555555555555", acc: 3, s: 2, exp: futureExp });
  const roToken = makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: (1 << 30) | 2, exp: futureExp });
  const baseToken = makeJwt({ sid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", acc: 1, s: 2, exp: futureExp });
  const expiredToken = makeJwt({ sid: "11111111-2222-4333-8444-555555555555", acc: 3, s: 2, exp: pastExp });

  assert.equal(Core.cleanToken(`  "Bearer ${rwToken}"  `), rwToken);

  const rwInfo = Core.inspectToken(`Bearer ${rwToken}`);
  assert.equal(rwInfo.valid, true);
  assert.equal(rwInfo.sid, "11111111-2222-4333-8444-555555555555");
  assert.equal(rwInfo.tokenType, "персональный");
  assert.equal(rwInfo.isReadOnly, false);
  assert.equal(rwInfo.isBase, false);
  assert.equal(rwInfo.isExpired, false);

  const roInfo = Core.inspectToken(roToken);
  assert.equal(roInfo.isReadOnly, true);

  const baseInfo = Core.inspectToken(baseToken);
  assert.equal(baseInfo.isBase, true);

  const expInfo = Core.inspectToken(expiredToken);
  assert.equal(expInfo.isExpired, true);
  assert.match(expInfo.error, /истёк/i);

  const badInfo = Core.inspectToken("not-a-jwt");
  assert.equal(badInfo.valid, false);
});

test("validateTokenPair блокирует одинаковые магазины и предупреждает о read-only / базовом токене", () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const srcA = Core.inspectToken(makeJwt({ sid: "11111111-2222-4333-8444-555555555555", acc: 3, s: 1 << 30, exp: futureExp }));
  const sameA = Core.inspectToken(makeJwt({ sid: "11111111-2222-4333-8444-555555555555", acc: 3, s: 2, exp: futureExp }));
  const tgtRo = Core.inspectToken(makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 1 << 30, exp: futureExp }));
  const tgtRwBase = Core.inspectToken(makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 1, s: 2, exp: futureExp }));
  const tgtRwPersonal = Core.inspectToken(makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 2, exp: futureExp }));

  const sameRes = Core.validateTokenPair(srcA, sameA);
  assert.equal(sameRes.canScan, false);
  assert.equal(sameRes.canApply, false);

  const roRes = Core.validateTokenPair(srcA, tgtRo);
  assert.equal(roRes.canScan, true);
  assert.equal(roRes.canApply, false);
  assert.ok(roRes.warnings.some(w => /Только чтение/.test(w)));

  const baseRes = Core.validateTokenPair(srcA, tgtRwBase);
  assert.equal(baseRes.canScan, true);
  assert.equal(baseRes.canApply, true);
  assert.ok(baseRes.warnings.some(w => /базовый токен/i.test(w)));

  const okRes = Core.validateTokenPair(srcA, tgtRwPersonal);
  assert.equal(okRes.canScan, true);
  assert.equal(okRes.canApply, true);
  assert.equal(okRes.warnings.length, 0);
});

test("buildTransferPlan точно сопоставляет vendorCode, пропускает уже размеченные и ловит крайние случаи", () => {
  const sourceStore = {
    sid: "src-1",
    sellerName: "Старый",
    tags: [
      { id: 1, name: "Алмазка", color: "ECDAFF" },
      { id: 2, name: "Хит", color: "FEE0E0" },
    ],
    cards: [
      { nmID: 101, vendorCode: "RWA105", title: "Кот", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 1, name: "Алмазка", color: "ECDAFF" }, { id: 2, name: "Хит", color: "FEE0E0" }] },
      { nmID: 102, vendorCode: "RWA106", title: "Уже с тегом", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 2, name: "Хит", color: "FEE0E0" }] },
      { nmID: 103, vendorCode: "RWA210", title: "Регистр", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 1, name: "Алмазка", color: "ECDAFF" }] },
      { nmID: 104, vendorCode: "DUP_SRC", title: "Дубль 1", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 1, name: "Алмазка", color: "ECDAFF" }] },
      { nmID: 105, vendorCode: "DUP_SRC", title: "Дубль 2", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 2, name: "Хит", color: "FEE0E0" }] },
      { nmID: 106, vendorCode: "NO_TAGS", title: "Без ярлыков", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 107, vendorCode: "ONLY_OLD", title: "Только в старом", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 1, name: "Алмазка", color: "ECDAFF" }] },
    ],
  };

  const targetStore = {
    sid: "tgt-1",
    sellerName: "Новый",
    tags: [
      { id: 50, name: "Алмазка", color: "ECDAFF" },
    ],
    cards: [
      { nmID: 201, vendorCode: "RWA105", title: "Кот", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 202, vendorCode: "RWA106", title: "Уже с тегом", subjectName: "Мозаика", photoUrl: "", tags: [{ id: 50, name: "Алмазка", color: "ECDAFF" }] },
      { nmID: 203, vendorCode: "rwa210", title: "Регистр отличается", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 204, vendorCode: "DUP_SRC", title: "Дубль в старом", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 205, vendorCode: "NO_TAGS", title: "Без ярлыков", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 206, vendorCode: "DUP_TGT", title: "Дубль нов 1", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 207, vendorCode: "DUP_TGT", title: "Дубль нов 2", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 208, vendorCode: "", title: "Пустой код", subjectName: "Мозаика", photoUrl: "", tags: [] },
      { nmID: 209, vendorCode: "UNCONFIRMED", title: "Неподтверждён", subjectName: "Мозаика", photoUrl: "", tags: null, hasUnknownExistingTags: true },
    ],
  };

  const plan = Core.buildTransferPlan(sourceStore, targetStore);
  assert.equal(plan.ready.length, 1);
  assert.equal(plan.ready[0].vendorCode, "RWA105");
  assert.deepEqual(plan.ready[0].tagNames, ["Алмазка", "Хит"]);
  assert.deepEqual(plan.ready[0].missingTagNames, ["Хит"]);

  assert.equal(plan.alreadyTagged.length, 1);
  assert.equal(plan.alreadyTagged[0].vendorCode, "RWA106");

  const skippedByNm = new Map(plan.skipped.map(s => [s.nmID, s]));
  assert.equal(skippedByNm.get(203).reasonCode, "not_in_source");
  assert.match(skippedByNm.get(203).hint, /RWA210/);
  assert.equal(skippedByNm.get(204).reasonCode, "duplicate_in_source");
  assert.equal(skippedByNm.get(205).reasonCode, "no_tags_in_source");
  assert.equal(skippedByNm.get(206).reasonCode, "duplicate_in_target");
  assert.equal(skippedByNm.get(207).reasonCode, "duplicate_in_target");
  assert.equal(skippedByNm.get(208).reasonCode, "empty_vendor_code");
  assert.equal(skippedByNm.get(209).reasonCode, "unconfirmed_target_tags");

  assert.equal(plan.sourceOnlyTagged.length, 2);
  assert.deepEqual(plan.sourceOnlyTagged.map(x => x.vendorCode).sort(), ["ONLY_OLD", "RWA210"]);
});

test("summarizeSelection контролирует лимит WB в 15 ярлыков и позволяет отключить лишние", () => {
  const existingTargetTags = Array.from({ length: 14 }, (_, i) => ({
    id: i + 1, name: `Старый_${i + 1}`, color: "D1CFD7",
  }));
  const sourceStore = {
    sid: "s", sellerName: "S",
    tags: [
      { id: 100, name: "Новый_A", color: "FEE0E0" },
      { id: 101, name: "Новый_B", color: "DEF1DD" },
    ],
    cards: [
      { nmID: 1, vendorCode: "RWA1", title: "", subjectName: "", photoUrl: "", tags: [{ id: 100, name: "Новый_A", color: "FEE0E0" }, { id: 101, name: "Новый_B", color: "DEF1DD" }] },
    ],
  };
  const targetStore = {
    sid: "t", sellerName: "T",
    tags: existingTargetTags,
    cards: [{ nmID: 10, vendorCode: "RWA1", title: "", subjectName: "", photoUrl: "", tags: [] }],
  };

  const plan = Core.buildTransferPlan(sourceStore, targetStore);
  const allSel = Core.summarizeSelection(plan, new Set([10]), new Set(["Новый_A", "Новый_B"]));
  assert.equal(allSel.projectedTargetTags, 16);
  assert.equal(allSel.tagLimitExceeded, true);
  assert.equal(allSel.canExecute, false);

  const trimmedSel = Core.summarizeSelection(plan, new Set([10]), new Set(["Новый_A"]));
  assert.equal(trimmedSel.projectedTargetTags, 15);
  assert.equal(trimmedSel.tagLimitExceeded, false);
  assert.equal(trimmedSel.canExecute, true);
  assert.deepEqual(trimmedSel.effectiveItems[0].tagNames, ["Новый_A"]);
});

test("fetchStoreSnapshot перепроверяет карточки с опущенным полем tags через фильтр tagIDs", async () => {
  const token = makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 2, exp: Math.floor(Date.now() / 1000) + 3600 });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, body });
    if (url.endsWith("/content/v2/tags")) {
      return jsonResponse({ data: [{ id: 7, name: "Свой ярлык", color: "DEF1DD" }], error: false });
    }
    if (url.endsWith("/content/v2/get/cards/list")) {
      if (body.settings.filter.tagIDs) {
        // Карточка 302 на самом деле имеет ярлык 7, хотя в общем списке поле tags было опущено!
        return jsonResponse({
          cards: [{ nmID: 302, vendorCode: "RWA302", tags: [{ id: 7, name: "Свой ярлык", color: "DEF1DD" }] }],
          cursor: { total: 1 },
        });
      }
      return jsonResponse({
        cards: [
          { nmID: 301, vendorCode: "RWA301" }, // без tags
          { nmID: 302, vendorCode: "RWA302" }, // tags случайно опущено WB
        ],
        cursor: { total: 2 },
      });
    }
    if (url.endsWith("/api/v1/seller-info")) {
      return jsonResponse({ tradeMark: "Новый магазин" });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const snap = await Core.fetchStoreSnapshot(token, {
    role: "Новый магазин",
    verifyOmittedTags: true,
    fetchImpl,
    pauseMs: 0,
  });

  const byNm = new Map(snap.cards.map(c => [c.nmID, c]));
  assert.deepEqual(byNm.get(301).tags, []);
  assert.equal(byNm.get(302).tags.length, 1);
  assert.equal(byNm.get(302).tags[0].name, "Свой ярлык");
  assert.equal(snap.sellerName, "Новый магазин");
});

test("executeTransfer перепроверяет карточки, создаёт ярлыки, привязывает и подтверждает в WB", async () => {
  const token = makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 2, exp: Math.floor(Date.now() / 1000) + 3600 });

  // Эмулируем живой кабинет WB: у 502 уже появился ярлык до старта переноса!
  const wbState = {
    tags: [{ id: 10, name: "Алмазка", color: "ECDAFF" }],
    nextTagId: 11,
    cards: new Map([
      [501, { nmID: 501, vendorCode: "RWA501", title: "Товар 1", tagIds: [] }],
      [502, { nmID: 502, vendorCode: "RWA502", title: "Товар 2", tagIds: [10] }],
    ]),
    createdRequests: [],
    linkRequests: [],
  };

  const fetchImpl = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (url.endsWith("/content/v2/tags")) {
      return jsonResponse({ data: wbState.tags, error: false });
    }
    if (url.endsWith("/content/v2/tag")) {
      wbState.createdRequests.push(body);
      wbState.tags.push({ id: wbState.nextTagId++, name: body.name, color: body.color });
      return jsonResponse({ data: null, error: false });
    }
    if (url.endsWith("/content/v2/tag/nomenclature/link")) {
      wbState.linkRequests.push(body);
      const card = wbState.cards.get(body.nmID);
      card.tagIds = [...body.tagsIDs];
      return jsonResponse({ data: null, error: false });
    }
    if (url.endsWith("/content/v2/get/cards/list")) {
      const tagById = new Map(wbState.tags.map(t => [t.id, t]));
      const filterIds = body.settings.filter.tagIDs ? new Set(body.settings.filter.tagIDs) : null;
      const rows = [...wbState.cards.values()]
        .filter(c => !filterIds || c.tagIds.some(id => filterIds.has(id)))
        .map(c => ({
          nmID: c.nmID,
          vendorCode: c.vendorCode,
          title: c.title,
          ...(c.tagIds.length ? { tags: c.tagIds.map(id => tagById.get(id)) } : {}),
        }));
      return jsonResponse({ cards: rows, cursor: { total: rows.length } });
    }
    if (url.endsWith("/api/v1/seller-info")) {
      return jsonResponse({ name: "Новый кабинет" });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const sourceStore = {
    sid: "src", sellerName: "Старый",
    tags: [
      { id: 1, name: "Алмазка", color: "ECDAFF" },
      { id: 2, name: "Хит продаж", color: "FEE0E0" },
    ],
    cards: [
      { nmID: 1, vendorCode: "RWA501", title: "Товар 1", subjectName: "", photoUrl: "", tags: [{ id: 1, name: "Алмазка", color: "ECDAFF" }, { id: 2, name: "Хит продаж", color: "FEE0E0" }] },
      { nmID: 2, vendorCode: "RWA502", title: "Товар 2", subjectName: "", photoUrl: "", tags: [{ id: 2, name: "Хит продаж", color: "FEE0E0" }] },
    ],
  };
  // На момент первоначального скана обе карточки казались без ярлыков
  const staleTargetStore = {
    sid: "99999999-8888-4777-8666-555555555555", sellerName: "Новый",
    tags: [{ id: 10, name: "Алмазка", color: "ECDAFF" }],
    cards: [
      { nmID: 501, vendorCode: "RWA501", title: "Товар 1", subjectName: "", photoUrl: "", tags: [] },
      { nmID: 502, vendorCode: "RWA502", title: "Товар 2", subjectName: "", photoUrl: "", tags: [] },
    ],
  };

  const plan = Core.buildTransferPlan(sourceStore, staleTargetStore);
  const result = await Core.executeTransfer({
    plan,
    selectedNmIds: new Set([501, 502]),
    targetToken: token,
    fetchImpl,
    pauseMs: 0,
    verifyDelayMs: 0,
    verifyAttempts: 2,
  });

  // 502 была пропущена при контрольной перепроверке (на ней уже появился ярлык!)
  assert.equal(result.skippedOnRecheck.length, 1);
  assert.equal(result.skippedOnRecheck[0].vendorCode, "RWA502");

  // Создан недостающий ярлык «Хит продаж» с правильным цветом
  assert.equal(wbState.createdRequests.length, 1);
  assert.deepEqual(wbState.createdRequests[0], { name: "Хит продаж", color: "FEE0E0" });

  // Привязка выполнена только для RWA501 (IDs 10 и 11)
  assert.equal(wbState.linkRequests.length, 1);
  assert.deepEqual(wbState.linkRequests[0], { nmID: 501, tagsIDs: [10, 11] });

  assert.equal(result.confirmed.length, 1);
  assert.equal(result.confirmed[0].vendorCode, "RWA501");
  assert.equal(result.failed.length, 0);
  assert.equal(result.unconfirmed.length, 0);
});

test("executeTransfer корректно останавливается по AbortSignal", async () => {
  const token = makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 2, exp: Math.floor(Date.now() / 1000) + 3600 });
  const ac = new AbortController();
  let linked = 0;

  const fetchImpl = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (url.endsWith("/content/v2/tags")) return jsonResponse({ data: [{ id: 10, name: "Хит", color: "FEE0E0" }], error: false });
    if (url.endsWith("/content/v2/get/cards/list")) {
      if (body.settings.filter.tagIDs) return jsonResponse({ cards: [], cursor: { total: 0 } });
      return jsonResponse({
        cards: [
          { nmID: 1, vendorCode: "A1", ...(linked >= 1 ? { tags: [{ id: 10, name: "Хит", color: "FEE0E0" }] } : {}) },
          { nmID: 2, vendorCode: "A2" },
        ],
        cursor: { total: 2 },
      });
    }
    if (url.endsWith("/content/v2/tag/nomenclature/link")) {
      linked += 1;
      ac.abort(); // останавливаем сразу после первой карточки
      return jsonResponse({ data: null, error: false });
    }
    if (url.endsWith("/api/v1/seller-info")) return jsonResponse({ name: "Новый" });
    throw new Error(`Unexpected URL: ${url}`);
  };

  const sourceStore = {
    sid: "s", sellerName: "S",
    tags: [{ id: 1, name: "Хит", color: "FEE0E0" }],
    cards: [
      { nmID: 11, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [{ id: 1, name: "Хит", color: "FEE0E0" }] },
      { nmID: 12, vendorCode: "A2", title: "", subjectName: "", photoUrl: "", tags: [{ id: 1, name: "Хит", color: "FEE0E0" }] },
    ],
  };
  const targetStore = {
    sid: "99999999-8888-4777-8666-555555555555", sellerName: "T",
    tags: [{ id: 10, name: "Хит", color: "FEE0E0" }],
    cards: [
      { nmID: 1, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [] },
      { nmID: 2, vendorCode: "A2", title: "", subjectName: "", photoUrl: "", tags: [] },
    ],
  };

  const plan = Core.buildTransferPlan(sourceStore, targetStore);
  const result = await Core.executeTransfer({
    plan,
    selectedNmIds: new Set([1, 2]),
    targetToken: token,
    fetchImpl,
    signal: ac.signal,
    pauseMs: 0,
    verifyDelayMs: 0,
  });

  assert.equal(result.stopped, true);
  assert.equal(linked, 1);
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.confirmed[0].vendorCode, "A1");
});

test("executeTransfer отклоняет токен от другого кабинета и ярлык длиннее 15 символов", async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const wrongToken = makeJwt({ sid: "11111111-2222-4333-8444-555555555555", acc: 3, s: 2, exp: futureExp });
  const rightToken = makeJwt({ sid: "99999999-8888-4777-8666-555555555555", acc: 3, s: 2, exp: futureExp });

  const plan = Core.buildTransferPlan(
    {
      sid: "11111111-2222-4333-8444-555555555555",
      sellerName: "Старый",
      tags: [{ id: 1, name: "Хит", color: "FEE0E0" }],
      cards: [{ nmID: 1, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [{ id: 1, name: "Хит", color: "FEE0E0" }] }],
    },
    {
      sid: "99999999-8888-4777-8666-555555555555",
      sellerName: "Новый",
      tags: [],
      cards: [{ nmID: 2, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [] }],
    }
  );

  await assert.rejects(
    () => Core.executeTransfer({
      plan,
      selectedNmIds: new Set([2]),
      targetToken: wrongToken,
      fetchImpl: async () => { throw new Error("Не должно вызывать сеть"); },
    }),
    err => err instanceof Core.WBError && /другому кабинету WB/.test(err.message)
  );

  const longTagPlan = Core.buildTransferPlan(
    {
      sid: "11111111-2222-4333-8444-555555555555",
      sellerName: "Старый",
      tags: [{ id: 1, name: "ОченьДлинноеИмяЯрлыка", color: "FEE0E0" }],
      cards: [{ nmID: 1, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [{ id: 1, name: "ОченьДлинноеИмяЯрлыка", color: "FEE0E0" }] }],
    },
    {
      sid: "99999999-8888-4777-8666-555555555555",
      sellerName: "Новый",
      tags: [],
      cards: [{ nmID: 2, vendorCode: "A1", title: "", subjectName: "", photoUrl: "", tags: [] }],
    }
  );

  await assert.rejects(
    () => Core.executeTransfer({
      plan: longTagPlan,
      selectedNmIds: new Set([2]),
      targetToken: rightToken,
      fetchImpl: async () => { throw new Error("Не должно вызывать сеть"); },
    }),
    err => err instanceof Core.WBError && /длиннее 15 символов/.test(err.message)
  );
});

test("демо-данные формируют целостный план со всеми категориями карточек", () => {
  const { sourceStore, targetStore } = Core.createDemoData();
  const plan = Core.buildTransferPlan(sourceStore, targetStore);
  assert.equal(plan.ready.length, 12);
  assert.equal(plan.alreadyTagged.length, 2);
  assert.equal(plan.skipped.length, 4);
  assert.equal(plan.sourceOnlyTagged.length, 2);
  assert.deepEqual(plan.sourceOnlyTagged.map(x => x.vendorCode).sort(), ["RWA210", "RWA999"]);
  assert.equal(plan.initialSummary.tagsToCreate.length, 4);
  assert.equal(plan.initialSummary.tagLimitExceeded, false);
});

test("wbRequest сразу поясняет лимит базового токена на 429 и ретраит 429 для персонального", async () => {
  let calls = 0;
  const baseFetch = async () => {
    calls += 1;
    return jsonResponse({ detail: "too many requests" }, 429);
  };
  await assert.rejects(
    () => Core.wbRequest("GET", `${Core.CONTENT}/content/v2/tags`, "tok", undefined, {
      role: "Новый магазин",
      isBaseTagOp: true,
      fetchImpl: baseFetch,
    }),
    err => err instanceof Core.WBError && err.code === "rate_limit_base" && /2 запроса в час/.test(err.message)
  );
  assert.equal(calls, 1);

  let personalCalls = 0;
  const personalFetch = async () => {
    personalCalls += 1;
    if (personalCalls === 1) return jsonResponse({}, 429, { "X-Ratelimit-Retry": "2" });
    return jsonResponse({ data: [], error: false }, 200);
  };
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => origSetTimeout(fn, 0);
  try {
    const res = await Core.wbRequest("POST", `${Core.CONTENT}/content/v2/tag/nomenclature/link`, "tok", { nmID: 1, tagsIDs: [1] }, {
      role: "Новый магазин",
      isWrite: true,
      fetchImpl: personalFetch,
    });
    assert.equal(res.error, false);
    assert.equal(personalCalls, 2);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});
