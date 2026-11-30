import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

/* ───────── Constants (Константы) ───────── */

/** Допустимые темы заявки. Всё остальное от модели считаем мусором. */
const TOPICS = new Set(["delivery", "pricing", "other"]);

/** Сколько максимум ждём ответ модели, мс. */
const MODEL_TIMEOUT_MS = 300;

/** Максимальный размер тела запроса, байт (защита от гигантских запросов). */
const MAX_BODY_BYTES = 1_000_000;

/** Адрес и порт по умолчанию. Порт можно задать через переменную PORT. */
const HOST = "127.0.0.1";
const PORT_DEFAULT = 3000;

/** Кодировка тела запроса. */
const ENCODING = "utf8";

/** Маршруты и HTTP-методы. */
const ROUTE = Object.freeze({ INDEX: "/", TRIAGE: "/api/triage" });
const METHOD = Object.freeze({ GET: "GET", POST: "POST" });

/** HTTP-коды ответов. */
const HTTP = Object.freeze({ OK: 200, BAD_REQUEST: 400, NOT_FOUND: 404, SERVER_ERROR: 500 });

/** Значения поля `status` в ответах API. */
const STATUS = Object.freeze({
  READY: "ready",
  MANUAL_REVIEW: "manual_review",
  INVALID_INPUT: "invalid_input",
  NOT_FOUND: "not_found",
  SERVER_ERROR: "server_error",
});

/** Ответ при любом сбое модели: заявку разбирает человек. */
const MANUAL_REVIEW = Object.freeze({ status: STATUS.MANUAL_REVIEW, topic: null, draft: null });

/** Тексты внутренних ошибок. */
const ERROR = Object.freeze({ BODY_TOO_LARGE: "Body too large", MODEL_TIMEOUT: "Model timeout" });

/** Заголовки ответов. */
const JSON_TYPE = "application/json; charset=utf-8";
const HTML_TYPE = "text/html; charset=utf-8";

/** Страница читается один раз при старте. */
const html = await readFile(new URL("./index.html", import.meta.url));

/* ───────── Helpers (Помощники) ───────── */

/**
 * Отправляет JSON-ответ.
 * @param {import("node:http").ServerResponse} response
 * @param {number} status HTTP-код.
 * @param {object} body Тело ответа (будет превращено в JSON).
 */
function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": JSON_TYPE });
  response.end(JSON.stringify(body));
}

/**
 * Безопасно разбирает JSON.
 * @param {string} raw Строка с JSON.
 * @returns {unknown} Значение или null, если JSON битый.
 */
function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Проверяет, что значение — строка не из одних пробелов.
 * @param {unknown} value
 * @returns {boolean}
 */
function isFilledString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/* ───────── Input (Вход) ───────── */

/**
 * Читает тело запроса целиком.
 * @param {import("node:http").IncomingMessage} request
 * @returns {Promise<string>} Тело как строка.
 * @throws {Error} Если тело больше MAX_BODY_BYTES.
 */
async function readBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error(ERROR.BODY_TOO_LARGE);
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString(ENCODING);
}

/**
 * Достаёт `text` из тела запроса и проверяет его.
 * @param {string} raw Тело запроса.
 * @returns {string | null} Текст заявки или null, если вход некорректен.
 */
function parseInput(raw) {
  const body = parseJson(raw);

  if (!isFilledString(body?.text)) {
    return null;
  }

  return body.text;
}

/* ───────── Model (Модель) ───────── */

/**
 * Запускает таймер: по истечении отменяет модель и отклоняет промис.
 * @param {number} timeoutMs Лимит, мс.
 * @param {AbortController} controller Кнопка отмены для модели.
 * @returns {{promise: Promise<never>, cancel: () => void}} Промис-таймаут и снятие таймера.
 */
function rejectAfter(timeoutMs, controller) {
  let timer;

  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(ERROR.MODEL_TIMEOUT));
    }, timeoutMs);
  });

  return { promise, cancel: () => clearTimeout(timer) };
}

/**
 * Спрашивает модель, но ждёт не дольше MODEL_TIMEOUT_MS.
 * `Promise.race` гарантирует лимит, даже если модель игнорирует сигнал отмены.
 * @param {string} text Текст заявки.
 * @returns {Promise<string>} Сырой ответ модели.
 * @throws {Error} При таймауте или ошибке модели.
 */
async function askModel(text) {
  const controller = new AbortController();
  const timeout = rejectAfter(MODEL_TIMEOUT_MS, controller);

  const call = Promise.resolve().then(() => classify(text, { signal: controller.signal }));
  call.catch(() => {}); // если таймер победил, поздняя ошибка модели не должна ронять процесс

  try {
    return await Promise.race([call, timeout.promise]);
  } finally {
    timeout.cancel();
  }
}

/**
 * Проверяет ответ модели: моделям не доверяем.
 * @param {string} raw Сырой ответ модели.
 * @returns {{topic: string, draft: string} | null} Чистый результат или null, если ответ негодный
 *   (не JSON, тема вне TOPICS, пустой draft).
 */
function validateModelAnswer(raw) {
  const answer = parseJson(raw);

  if (!TOPICS.has(answer?.topic) || !isFilledString(answer?.draft)) {
    return null;
  }

  return { topic: answer.topic, draft: answer.draft };
}

/**
 * Разбирает заявку моделью. Любой сбой (таймаут, ошибка, мусор) даёт null.
 * @param {string} text Текст заявки.
 * @returns {Promise<{topic: string, draft: string} | null>}
 */
async function classifyText(text) {
  try {
    return validateModelAnswer(await askModel(text));
  } catch {
    return null; // таймаут или ошибка модели → ручной разбор
  }
}

/* ───────── Handlers (Обработчики) ───────── */

/**
 * Обрабатывает POST /api/triage: вход → модель → ответ.
 * Плохой вход — 400; любой сбой модели — 200 manual_review.
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
async function handleTriage(request, response) {
  const text = parseInput(await readBody(request));

  if (text === null) {
    return sendJson(response, HTTP.BAD_REQUEST, { status: STATUS.INVALID_INPUT });
  }

  const result = await classifyText(text);

  if (result === null) {
    return sendJson(response, HTTP.OK, MANUAL_REVIEW);
  }

  return sendJson(response, HTTP.OK, { status: STATUS.READY, ...result });
}

/* ───────── Server (Сборка сервера) ───────── */

/**
 * Создаёт HTTP-сервер (не запускает): тест запускает его сам на свободном порту.
 * @returns {import("node:http").Server}
 */
export function createApp() {
  return createServer(async (request, response) => {
    if (request.method === METHOD.GET && request.url === ROUTE.INDEX) {
      response.writeHead(HTTP.OK, { "Content-Type": HTML_TYPE });
      response.end(html);
      return;
    }

    if (request.method !== METHOD.POST || request.url !== ROUTE.TRIAGE) {
      return sendJson(response, HTTP.NOT_FOUND, { status: STATUS.NOT_FOUND });
    }

    try {
      await handleTriage(request, response);
    } catch {
      if (!response.headersSent) {
        sendJson(response, HTTP.SERVER_ERROR, { status: STATUS.SERVER_ERROR });
      }
    }
  });
}

/* Запускаем только при `node server.mjs`, но не при импорте из теста. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(Number(process.env.PORT || PORT_DEFAULT), HOST);
}
