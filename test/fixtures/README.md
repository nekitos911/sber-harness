# Fixtures

`mcp-http-initialize.live.json` содержит тип и полное тело ответа на `initialize` установленного MCP-сервера в режиме Streamable HTTP. Сервер запускался на 127.0.0.1 с тестовым ключом и недоступным внешним адресом. Заголовки запроса и идентификатор сеанса не сохранены. Разбиения потока на фрагменты в `test/mcp.test.js` синтетические.

`gigacode.bridge-arguments-26.11.141.live.json` содержит три ответа установленного GigaCode на ошибки формы вызова в учебной папке. Оставлены только имя, статус, отсутствие входных параметров и текст отказа. Запросы в `acp-external-permission.mjs` синтетические.

`gigacode.acp-model-busy-26.11.141.live.json` содержит объекты `error` из ответов реального CLI 26.11.141 на `session/prompt`. HTTP-сервис в проверке локальный и намеренно отвечал 503 или 429. Код 429 клиент преобразовал в сообщение о частоте запросов. Это образцы поведения CLI, не измерение доступности внешних моделей.

`gigacode.background-shell-failed.json` — два поля итоговой квитанции фоновой команды GigaCode от 19 декабря 2026 года. Отдельных полей кода выхода и сигнала не было. Идентификаторы, пути, команда и время исключены. Если нет `exitCode` и `exit_code`, для статуса `failed` Harness читает ненулевой код из точной строки `exited with code N` в поле `error`. Это код завершения фоновой команды. Причину остановки конкретного дочернего процесса по нему установить нельзя.

Для `test/autonomous-team.test.js` в синтетическом процессе `acp-scratch-flow.mjs` включается `acp-team-run.mjs`. У него отдельные тестовые проекты и сеансы. План, файлы и подтверждения проходят через штатный MCP-мост Harness. Это тесты поведения планировщика, реальных внешних вызовов нет.

В `test/external-children.test.js` при импорте истории повторно используются записи `gigacode.subagent.ndjson` и `gigacode.subagent-background.ndjson`. История отображает родителя, вложенные действия и результат без запуска процесса. События симулятора `acp-external-permission.mjs` служат для проверки поведения команды.

## Отказ до вызова инструмента

В `git.push-unknown-option.txt` записаны первые две строки вывода Git для Windows при `git push --ff-only` с кодом 129. Обращения к сети не было. Тесты сверяют имя параметра и команду с квитанцией завершившегося процесса. Для ACP используются поля `shell_result` из `gigacode.acp-toolcall.ndjson`.

В `gigacode.send-missing.txt` сохранены два сообщения GigaCode о пропущенных параметрах `send_message` со снимка экрана от 15 декабря 2026 года. Пользовательский текст и адресаты в фикстуру не входят.

Для проверки остановки между группами `acp-external-permission.mjs` имитирует уже поддерживаемые причины ACP `end_turn` и `max_turn_requests`. Одинаковый текст ответа с упоминанием лимита используется в обоих случаях. Отдельная реплика модели о цикле не доказывает, что сработала защита CLI.

В `gigacode.code-mode-disabled.txt` сохранена строка ошибки `exec` со снимка экрана. В `gigacode.workspace-escape.txt` приведена точная строка отказа редактора из карточки GigaCode по наблюдению оператора 15 декабря. Эти строки не содержат полных транспортных кадров. Тестовый процесс `acp-external-permission.mjs` подставляет их в искусственные сообщения ACP. Коды HTTP и Retry-After в тестах повторного сжатия синтетические. Для фактического сбоя код HTTP не установлен.

В `gigacode.compression-failed.txt` приведён текст сообщения о сбое автоматического сжатия после действий агента со снимка экрана от 14 декабря 2026 года. Оценка числа токенов уже была скрыта в интерфейсе. Тест использует этот текст с синтетическим ответом ACP.

В `gigacode.workspace-extra.txt` сохранён дословный ответ GigaCode при вызове `workspace_ops` со снимка экрана от 14 декабря 2026 года. Имя лишнего поля в ответе отсутствует. События ACP для воспроизведения этого ответа в `acp-external-permission.mjs` синтетические.

В `gigacode.bridge-no-name.txt` дословно сохранён вывод шага без имени инструмента из снимка GigaCode от 14 декабря 2026 года. Это текст ошибки, не запись протокола. В `acp-external-permission.mjs` сообщения ACP синтетические. Клиент имитирует запрос разрешения и ответ на него без обращения к сервису. `git-retry.mjs` выдаёт заданную последовательность результатов инструментов и не исполняет команды Git.

## Форматы 0.1.33

- `onework.getIssue.heading2.json` воспроизводит обезличенную структуру заголовка второго уровня и полей, проверенную на ответе OneWork. Ключ, значения, описание и ссылка заменены примерами.
- `mock-acp.shell-progress.ndjson` содержит три записи `params.update` из вывода локального `scripts/mock-acp-agent.js` при `#streamcommand`. Вариант без промежуточного текста проверяется на сохранённых событиях `call_shell4` из `gigacode.acp-toolcall.ndjson`. Поддержка промежуточного вывода в конкретной версии GigaCode этим не подтверждается.

## Потоковые ответы и интеграции

- `gemini.stream.ndjson`: Gemini-CLI-style stream-json (for the `gemini`/`qwen` launchers' tolerant normalizer).
- `claude.stream.ndjson`: real Claude Code capture (sanitized).
- Unless documented separately below, `gigacode.*` fixtures are GigaCode stream-json **reconstructed** from the target machine's facts (`docs/GIGACODE-FACTS.md`) with
  neutralized ids/paths/project codes. Replace with raw captures from the target machine (`.gigacode-facts/`) when available.
  `gigacode.stream-error.ndjson` is intentionally empty: on a fatal error the CLI writes nothing to stdout, exits 1, and
  the text is in `gigacode.stream-error.stderr.txt`.
  `gigacode.acp-late-input.ndjson` (ACP `session/update` payloads, one per line) is reconstructed from a screenshot: tool
  calls announced with `rawInput: {}` and the real input in a later `tool_call_update`. Replace with a raw capture.
- `onework.*.json`: MCP results of the tracker server (markdown inside `content[0].text`), reconstructed and neutralized.
- `sourcecontrol.*.json`: MCP results of the code-host server (real JSON shape), neutralized.

## GigaCode ACP follow-up

- `gigacode.acp-followup.live.json`: anonymized frames observed on GigaCode 26.11.141 after a completed ACP turn.
  The fixture retains the observed method, field types and frame order. The prompt response is projected to
  `result.stopReason`; session and prompt IDs and the suggestion text are replaced with demos.
- `gigacode.acp-followup.synthetic.ndjson` and `synthetic-followup-peer.mjs`: synthetic protocol fixtures for
  replay, late replies, invalid shapes, turn correlation and expiry. They do not represent additional live captures.
- `test/acp-followup.test.js` validates the observed projection and exercises edge cases against the synthetic peer.
- `gigacode.acp-models.live.json` — проекция фактического `session/new` GigaCode 26.11.141 от 10 декабря 2026 года. Сохранены `models.currentModelId` и шесть записей `availableModels[].modelId` в исходном порядке. Три имени заменены нейтральными метками. Идентификатор сессии, окружение и прочие поля исключены. Проекция подтверждает запись ID без суффикса у двух моделей Qwen. Размер контекстного окна в неё не включён.
- `gigacode-context*-26.11.141.live.txt` и `gigacode-model-cards-26.11.141.live.txt` — обезличенные ручные транскрипции TUI от 11 декабря 2026 года. Отчёты GLM-5.3-Flash сняты в новом сеансе в Safe Mode до первого ответа API. Сохранены подписи, числа и вложенность. Карточки шести моделей просмотрены без переключения. Это проекция экрана, а не схема ACP или доказательство доступности inference.
- `gigacode-context-detail-headless-26.11.141.live.json` — безопасная проекция фактического headless stream-json той же версии. Подтверждает наличие команды и ответ без чисел, без модельных и инструментальных вызовов.
- `gigacode.acp-postcommit.live.json` — обезличенная последовательность двух команд GigaCode ACP. После создания коммита счётчик файлов вывел ноль и вернул код 1. Вторая команда опубликовала коммит и прочитала ветку. Пути и ветка заменены. В тесте Git работает с локальным репозиторием.
