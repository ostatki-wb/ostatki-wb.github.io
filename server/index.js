import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SELLER_ID } from "../js/recommendation-schedule-settings.js";
import { openRecommendationScheduler, ScheduleError } from "./recommendation-scheduler.js";

const types = { html: "text/html", css: "text/css", js: "text/javascript" };
const assets = /^\/(?:index\.html|css\/style\.css|js\/[a-z-]+\.js|vendor\/exceljs\.min\.js|wb-tag-transfer\/(?:index\.html|style\.css|core\.js|app\.js))$/;
const api = /^\/api\/recommendation-schedules\/([\da-f-]+)(?:\/(clear|favorites))?$/;
const digest = value => createHash("sha256").update(value).digest();
const isLocalHttp = url => url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function jsonBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
    throw new ScheduleError(415, "Ожидается запрос в формате JSON.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 512 * 1024) throw new ScheduleError(413, "Слишком большой запрос.");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new ScheduleError(400, "Не удалось прочитать параметры расписания."); }
}

export function createScheduleServer({ scheduler, password, origin, log = console.error }) {
  const url = new URL(origin);
  const localWithoutPassword = scheduler && isLocalHttp(url) && !password;
  if (scheduler && !localWithoutPassword && (!password || password.length < 16)) {
    throw new Error("Укажите пароль WB_SCHEDULE_PASSWORD длиной от 16 символов.");
  }
  const credentials = scheduler && password && digest(`Basic ${Buffer.from(`admin:${password}`).toString("base64")}`);
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (localWithoutPassword && (req.headers.host !== url.host || req.headers.forwarded ||
        req.headers["x-forwarded-host"] || req.headers["x-forwarded-for"] || req.headers["x-forwarded-proto"])) {
      return json(res, 403, { error: "Откройте локальный адрес сайта напрямую." });
    }
    if (credentials && !timingSafeEqual(credentials, digest(req.headers.authorization || ""))) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Ostatki WB", charset="UTF-8"');
      return json(res, 401, { error: "Войдите на сервер расписания." });
    }

    try {
      const { pathname } = new URL(req.url, origin);
      const match = pathname.match(api);
      if (scheduler && match && SELLER_ID.test(match[1])) {
        const [, seller, action] = match;
        if (req.method === "GET" && !action) return json(res, 200, scheduler.view(seller));
        if (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
          throw new ScheduleError(403, "Откройте настройки расписания на адресе сервера.");
        }
        if (req.method === "PUT" && !action) return json(res, 200, await scheduler.save(seller, await jsonBody(req)));
        if (req.method === "DELETE" && !action) return json(res, 200, await scheduler.disable(seller));
        if (req.method === "PUT" && action === "favorites") return json(res, 200, await scheduler.saveFavorites(seller, await jsonBody(req)));
        if (req.method === "POST" && action === "clear") return json(res, 200, await scheduler.approveClear(seller, await jsonBody(req)));
        throw new ScheduleError(405, "Действие недоступно.");
      }

      if (req.method === "GET" && pathname === "/wb-tag-transfer") {
        res.writeHead(302, { Location: "/wb-tag-transfer/" });
        return res.end();
      }
      const path = pathname === "/" ? "/index.html"
        : pathname === "/wb-tag-transfer/" ? "/wb-tag-transfer/index.html"
        : pathname;
      if (req.method === "GET" && assets.test(path)) {
        const content = await readFile(new URL(`..${path}`, import.meta.url));
        res.writeHead(200, { "Content-Type": `${types[path.split(".").at(-1)]}; charset=utf-8` });
        return res.end(content);
      }
      json(res, 404, { error: "Страница не найдена." });
    } catch (error) {
      if (error instanceof ScheduleError) return json(res, error.status, { error: error.message });
      if (error.code === "ENOENT") return json(res, 404, { error: "Страница не найдена." });
      log("Ошибка сервера расписания", error.code || error.name);
      json(res, 500, { error: "Сервер расписания не смог выполнить запрос." });
    }
  });
}

async function main() {
  const port = Number(process.env.WB_SCHEDULE_PORT || 8790);
  if (process.argv.includes("--static")) {
    const origin = `http://127.0.0.1:${port}`;
    createScheduleServer({ origin }).listen(port, "127.0.0.1", () => console.log(`Сайт открыт на ${origin}`));
    return;
  }
  const url = new URL(process.env.WB_SCHEDULE_ORIGIN || `http://127.0.0.1:${port}`);
  if (url.protocol !== "https:" && !isLocalHttp(url)) {
    throw new Error("Для удалённого доступа WB_SCHEDULE_ORIGIN должен начинаться с https://.");
  }
  const scheduler = await openRecommendationScheduler({
    directory: resolve(process.env.WB_SCHEDULE_DATA_DIR || ".schedule-data"),
    wbOptions: { fetchImpl: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(45_000) }) },
  });
  const server = createScheduleServer({ scheduler, password: process.env.WB_SCHEDULE_PASSWORD, origin: url.origin });
  const tick = () => scheduler.tick().catch(error => console.error("Сбой расписания", error.code || error.name));
  server.listen(port, "127.0.0.1", () => {
    console.log(`Сервер расписания запущен на ${url.origin}`);
    setInterval(tick, 15_000);
    tick();
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
