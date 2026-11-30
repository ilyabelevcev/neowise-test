import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server.mjs";

/* ───────── Constants (Константы) ───────── */

const HOST = "127.0.0.1";
const RANDOM_PORT = 0; // 0 = операционная система сама выберет свободный порт
const API_PATH = "/api/triage";

/** Ответ, который обязан прийти при любом сбое модели. */
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

/** Имитатор отвечает на [timeout] через 1200 мс; мы обязаны ответить заметно быстрее. */
const MAX_FAST_RESPONSE_MS = 900;

/* ───────── Setup (Подготовка) ───────── */

let server;
let base;

/** Перед тестами: запускаем наш сервер на свободном порту. */
before(async () => {
  server = createApp();

  await new Promise((resolve) => server.listen(RANDOM_PORT, HOST, resolve));
  base = `http://${HOST}:${server.address().port}`;
});

/** После тестов: останавливаем сервер, иначе тест-раннер не завершится. */
after(() => server.close());

/**
 * Отправляет заявку на сервер, как это делает страница.
 * @param {string} text Текст заявки.
 * @returns {Promise<Response>}
 */
function sendTicket(text) {
  return fetch(`${base}${API_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

/* ───────── Tests (Тесты) ───────── */

// Формула теста: подготовить → выполнить → проверить (assert).

test("модель упала ([error]) → manual_review", async () => {
  const response = await sendTicket("Заявка [error]"); // выполняем: метка [error] заставляет имитатор упасть

  assert.equal(response.status, 200); // проверяем: сервер не упал, ответил 200
  assert.deepEqual(await response.json(), MANUAL_REVIEW); // проверяем: тело = «разберите вручную»
});

test("модель слишком медленная ([timeout]) → manual_review без долгого ожидания", async () => {
  const startedAt = Date.now();
  const response = await sendTicket("Заявка [timeout]"); // имитатор отвечает 1200 мс, наш лимит 300 мс
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(await response.json(), MANUAL_REVIEW);
  assert.ok(elapsedMs < MAX_FAST_RESPONSE_MS, `ответ занял ${elapsedMs} мс`); // не ждали модель целиком
});
