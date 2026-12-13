---
name: harness-orchestration
description: >-
  Run work in separate harness agents and get their results back. Use when you run inside the local agent harness
  (env HARNESS_SESSION_ID is set, an MCP server named "harness" is available, or your first prompt carries a
  "[harness]" preamble or "Ты работаешь внутри harness") and you are about to start a sub-agent (reviewer, explorer,
  implementer), split work between agents or repositories, create worktrees for parallel work, assign board tasks,
  answer a worker, or report your own task. Also use when you ARE a dispatched worker (your prompt names a Task /
  Session / Parent): ask, worker_done. Inside the harness every agent you start gets its own chat in the harness UI;
  never use the built-in agent / fork tool there.
---

# Harness orchestration

The harness is a local UI (chats, task board, agents board, git) modelled on Orca. Every agent session has an MCP
server `harness` with the tools below (`mcp__harness__<tool>`).

### Если MCP harness недоступен

При разрешённой оболочке вызови тот же инструмент из текущего чата. Пути к Node и скрипту уже в окружении. Не копируй токены, не печатай окружение и не подключай дополнительные MCP. После неизвестного результата записи сначала сверь состояние и квитанцию. Не дублируй запрос через другой транспорт.

Windows PowerShell 5.1 передаёт JSON через stdin в UTF-8. Выбери нужную команду.

```powershell
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
& $env:HARNESS_NODE $env:HARNESS_CLI tools
& $env:HARNESS_NODE $env:HARNESS_CLI call whoami
@{to='parent'; body='Проверка завершена'} | ConvertTo-Json -Compress -Depth 20 | & $env:HARNESS_NODE $env:HARNESS_CLI call send_message --stdin
```

Для POSIX-оболочки

```sh
"$HARNESS_NODE" "$HARNESS_CLI" call worktree_peers
printf '%s' '{"question":"Какую ветку проверить?","blocking":false}' | "$HARNESS_NODE" "$HARNESS_CLI" call ask --stdin
```

Координатор проверяет `worker_list`, `worker_inspect` и `question_list`. Для ответа используй `answer_question` с точными `session_id`, `question_id`, `expected_turn` и при необходимости `plan_revision`. Обычное сообщение вопрос не закрывает.

Чат без родителя, запущенный из карточки, ведёт эту задачу. Связанные правки выполняй в одной рабочей копии. В Git-проекте для параллельной записи выдели непересекающиеся пути в разных деревьях от общей базы и добавь узел интеграции. Для передачи принятых незакоммиченных файлов дочернему шагу укажи пути в контрольной точке. Проверь объединённый снимок.

В зарегистрированной папке без Git используй текущий каталог. Не создавай репозиторий. Шаги записи в одну папку связывай последовательными зависимостями. В разных проектах можно работать одновременно. Сверяй назначенные проверки и фактические изменения файлов. У такого снимка `head: null`. У временной папки чата и общей папки нет собственного допуска в план.

В режиме «Только план» представь план в текущем чате. Для продолжения или неоднозначной задачи используй доступный `inspect_context({include_work:true})`. В `assess_work` передай текущий `source_message_id`, вывод `finding` (answer/local_edit/independent_parts), решение `action` (new/continue/rework/clarify) и точный `target_session_id` для продолжения или доработки. При `selection_required` дождись выбора владельца. Старый вызов только с `finding` допустим при `workRun.assessmentPending`.

Для группы сохрани все `workRun.targets`. В `teamRole` укажи ответственность узла. Один исполнитель может совмещать обязанности и сам покрыть изменения тестами. Выделяй отдельного тестировщика, когда нужна независимая или параллельная проверка. Роли могут повторяться и не дают прав.

Текущее поручение важнее привычной зоны работы. Учитывай действующую подсказку проекта из `inspect_context(workspace_id)`, включая унаследованную общую зону. При наличии подсказки передай `workScope` в `workflow_prepare` или обычный `submit_plan` с записью. Если подсказки нет, не требуй описать роль. Свяжи критерии с проектами, обоснуй необходимые записи и укажи точные пути. Остальные части общей спецификации оставь для сверки. Уточнения проводи через `revise_plan` с текущей ревизией.

## Как выбрать исполнение и проверить итог

Подбирай проверки по изменениям и правилам проекта. Запроси `inspect_context({include_checks:true})` при необходимости, добавь `include_git:true` перед порученным коммитом, push или PR. Пользовательский пропуск добровольных тестов укажи в отчёте. Таймаут требует сверки результата и работающих процессов. Не публикуй при неподтверждённой обязательной проверке или неразобранном сбое. Готовность к публикации сама по себе не даёт разрешения публиковать.

Для OpenSpec используй доступный `inspect_context({include_procedures:true})`, передай в `workflow_procedure` точные `stage, kind, name, change, source_message_id`. Загрузка инструкции не подтверждает исполнение. Для sync и archive соблюдай адресное решение владельца. Не обходи `blocked`.

Простой вопрос разбери в текущем чате. Для правки одного сервиса достаточно одного ответственного исполнителя. В группе независимых задач зафиксируй все цели в плане. Не запускай новый экземпляр при потере ответа. Проверь plan_status, затем worker_inspect для конкретной попытки. При получении результата сверь критерии, а не только факт завершения процесса.

Перед действием проверь схему доступного инструмента в нужном проекте. Исправь отсутствующие поля по подсказке INVALID_ARGUMENTS. Для MCP и REST сравни содержание ответа с условием задачи. Проверь результаты каждого элемента пачки. Предупреждения разбери отдельно от ошибок. Если они не мешают приёмке, укажи их влияние в warningReview для worker_done или в items[].note при проверке. При неизвестном результате записи сначала сверь фактическое состояние, не повторяй запись вслепую.

При наличии СА, бизнес-требований или SDD укажи источники. Выполни назначенные процедуры validate и verify для выбранного изменения. Если инструмент недоступен, сохрани предупреждение в результате и выполни доступные проверки кода. Не имитируй OpenSpec и не объявляй пропущенную проверку пройденной.

## Native workflow

Follow the stage and next action returned by Harness. Retain the user's wording through scoped source references. For each requirement, register the expected observation with `workflow_expect` before using the tool and reference the actual tool message in the verification report. After a substantive failure, the responsible writer receives the finding. Repeat that check on the corrected snapshot. An appointed verifier submits `workflow_verify_report`; the coordinator checks the combined result and open findings before final acceptance.

If another session assigned you a part, you are a **worker**: follow "If you are a worker". To ask your
coordinator, call `ask`: the call waits for the answer and returns it. If it returns without one, end your turn; the
harness wakes you with the answer.

In Harness mode, delegate through `mcp__harness__agent` or `worker_start`. If the MCP connection is down,
report the connection problem and keep the existing worker IDs. After reconnect, check `worker_list`,
`worker_inspect` or `plan_status` before dispatching. Only dispatch a replacement for a verified lost or
settled attempt through the corresponding retry or plan path.

## Recipe (coordinator / orchestrator)

```text
agent(subagent_type, prompt)                                      # a helper in YOUR worktree; returns its result
worker_start(task_id | spec, worktree?: "current" | "new-child" | "new-top-level", name?, workspace?, agent?, model?)
```

- **Never pass `model`**: the harness picks the model by the sub-agent type. A reviewer profile (`*reviewer*`,
  `java-reviewer`, a read-only `plan` profile) gets the `review` grade, a search/exploration helper (`*explorer*`,
  `Explore`, `*file-worker`) the `fast` grade, everything else `strong`; a type without a role takes the agent's
  default grade. If a grade's model is missing from the backend catalogue the sub-agent simply runs on the CLI
  default model and its chat says so — that is not an error.
- If a specific model is really needed, pass a **grade name** (`default`, `fast`, `strong`, `review`, `explore` —
  the agent's `modelGrades` in Settings), never a model id: ids change with the backend and a hard-coded one breaks.
- **Helpers** (explore, review, implement one step) in your own working copy: `agent` — same arguments as the built-in
  `agent` tool (`subagent_type` = profile from `~/.gigacode/agents/<name>.md`, `prompt`). It runs as its own chat and
  returns `{ status, summary, sessionId }`. For parallel helpers use run_in_background: true and send one call per step. Helpers do not start
  helpers of their own; finished helpers are archived automatically.
- **Workers** for independent or parallel work: `worker_start`, returns at once. Placement (omit `worktree` and the
  harness picks it: `new-child` in the same Git repository, `current` outside Git, else `new-top-level` in the task's repository;
  the result says which, e.g. `placement: "new-top-level (auto)"`; an explicit `current` in another repository fails):
  - `current` — your working copy (only when nobody else edits the same files);
  - `new-child` — a NEW git worktree of the same repository, nested under yours in the UI; give it a short `name`
    (`ft-core-free`); use it when workers would edit files in parallel;
  - `new-top-level` — a new worktree in ANOTHER repository (`workspace` = repo name from `workspace_list`); one per
    service when a task spans several microservices. A worker there may orchestrate its own helpers.
  New worktrees are added to your readable folders, so you can read their files and diffs directly. On disk they sit next
  to the repository, in `<repo>-worktrees\<name>` (`config.worktreeRoot`, else the repository's parent folder) — not in
  `.gigacode\worktrees`, which belongs to the CLIs; give a reviewer the exact path the result reports.
- Hand independent nodes to the plan scheduler. Continue your own available work. If only dependencies remain, wait for their results.
- В плане сверяйте `inspect_context.team.revision`. Вызов `worktree_peers()` показывает работающих соседей в физическом дереве. Область `scope="team"` показывает участников плана из разных деревьев и репозиториев. В `scope="related"` входят координатор, прямые зависимости и потребители, участники общей интеграции и адресаты общих решений. Продолжайте с `offset=nextOffset`, пока нужны следующие участники.
- Для наблюдения одного дерева передайте `scope="team", session_id`. Поле `planned` содержит назначенные пути, `granted` — действующую физическую резервацию. В `git.changes` находятся записи статуса Git, в `git.committed` — пути между подтверждённой базой и HEAD, в `accepted` — сохранённые снимки принятой попытки. У каждого списка есть предел выдачи. Сверяйте `total`, `observedAt` и ревизию. Значение `null` означает отсутствие подтверждённых сведений. Совпадающий путь в разных деревьях сам по себе допускает параллельную работу.
- Для просмотра прав будущего исполнителя вызовите `inspect_context(include_facilities=true, workspace_id=…, role="worker", read_only=false, mcp_query=…)`. При необходимости добавьте точное имя установленного `profile`. Для исследования или ревью выберите `role="researcher"` или `role="reviewer"` и `read_only=true`. Предпросмотр возвращает расчёт разрешений, подключение подтверждает только наблюдение в фактическом чате.
- Пользуйтесь discovery для любых корпоративных источников. В `facilities.mcp` проверяйте `direct` и `permissionReason`, отдельно `connectionState` и `connectionReason`; разрешённые вызовы через Harness перечислены в `scopedOperations`. Для READ передайте зарегистрированный ID и связанный адрес в workflow_read_source; VALIDATE использует `mode="verify"`, фиксированные аргументы оператора и проверку булева `passed`. При отказе изучите `alternatives` и `next`; имя MCP-инструмента само по себе не подтверждает возможность проверки. Если запрос заблокирован, сохраните `factId` и причину. Вернитесь к нему после изменения факта с `known_fact`; `unchanged` означает, что повторять диагностику или читать личные конфиги не требуется.
- Найдите читателя через `inspect_context(mcp_query=...)` в `facilities.peerReads`. Запросите чтение у действующего участника через `send_message(to=sessionId, subtype="read_request", body, plan_revision)`. Получатель использует разрешённое ему средство чтения и возвращает вывод через `dependency_result`. Передавайте краткий факт и ссылку на его источник. Для повторной отправки используйте тот же `client_op_id`. Служебное сообщение сохраняет исходные права участников.
- Изменение контракта предложите координатору через `send_message(to="parent", subtype="contract_proposal", plan_revision, issue_kind, evidence, producer_ids, consumer_ids, body)`. Допустимы `functional`, `api`, `semantic`. Укажите точные ID узлов и наблюдаемый факт. Подтверждение вызывает координатор через `send_message(to="affected", subtype="contract_confirmation", proposal_id, plan_revision, body)`. Актуальное решение доступно по `inspect_context.team.contracts`. Активные адресаты получают квитанции. Повтор того же факта в ревизии возвращает прежнюю квитанцию. Противоречащие друг другу пользовательские требования по-прежнему требуют адресного `ask`.
- Результаты общей сборки доступны координатору, исходным узлам и прямым потребителям через `team.integrations`. Поле `kind` различает `merged`, `identical_edits`, `text_conflict`, `checks_failed` и `requirement_conflict`. Сверяйте базу и сохранённые свидетельства. Уведомление с тем же результатом и ревизией использует прежнюю квитанцию.
- A finished legacy helper can receive a direct follow-up from its own coordinator. Group messages and automatic reports
  do not reopen finished workers.
- For a task, its PR or a document, call `workflow_read_source` with the exact URL (empty arguments read the assigned task). Harness selects a permitted reader for your role and workspace. For other tools, request a deferred server through `mcp_enable` only if offered. Report the reason if the required source has no authorized reader.
- Чтобы изменить набор MCP, возьмите `mcpAssignmentRevision` из `whoami` или записи исполнителя в `inspect_context.team`. Передайте `mcp_enable(action, servers, expected_revision)`, для узла также `plan_revision`, для прямого исполнителя — `session_id`. При `replace` перечислите все нужные серверы, включая обязательные. После потери ответа повторите тот же запрос. При `limited` сохраните причину, при `pending` дождитесь границы хода. Если доступ закрыт до запуска, координатор может получить допустимые варианты через `inspect_context(assignment_node, plan_revision)` и выбрать профиль в следующей ревизии без повторения принятой работы.
- Groups: `send_message(to: "@all" | "@idle" | "@worktree:<path>", body)` reaches your live workers; use only for
  deliberate fan-out.
- Need their state without waiting: `worker_inspect(session_id)` (status, activity, branch, diff stat, last text,
  report) or `worker_list` (all of yours, incl. other worktrees).
- При `worker_checkpoint` сверьте первоначальное задание, цель, ветку и результат через `worker_inspect`. Пропустите устаревшее сообщение или нормальную работу. Повтор и долгое молчание сами по себе не доказывают ошибку.
- Если курс нужно изменить, отправьте одну конкретную поправку `send_message(to, body, subtype="requirements_clarification", expected_turn=turn, plan_revision=planRevision)`. Для обычного исполнителя без плана опустите `plan_revision`. При явном риске или продолжении ошибочных правок после поправки примените `worker_stop(session_id, expected_turn, plan_revision?)` только к этому исполнителю. Сверьте его состояние и фоновые команды до перераспределения. При 409 обновите сведения.
- `agent` only if the user named one; `model` only as a grade, never as a model id.

Never:
- poll, sleep or loop on `worker_list` / `worker_inspect` — the harness wakes you;
- steer a worker by typing into its terminal — use `send_message`;
- create git worktrees yourself with `git worktree add` — let `worker_start` create them (it names, tracks and shows them);
- use the built-in `agent` / `fork` tool inside the harness;
- mark a reported failure as done.

## When the harness wakes you

- Check the sender, task and revision on incoming messages. A queued receipt confirms storage. Use the actual report and acceptance evidence to decide what is ready.
- Answer a worker with `answer_question` and the origin session ID, question ID and expected turn.
  For a technical decision in a plan, supply the verified answer and plan revision. A user decision stays in the user inbox.
- For a confirmed conflict in managed requirements, use `ask` with `subtype: "requirements_conflict"` and
  `expected_revision` from `inspect_context.workRevision`. The user resolves that exact question before managed work proceeds.
- For recovery, inspect the existing attempt in `plan_status`. Harness resumes eligible attempts and retains accepted work. If an effect is unknown, reconcile it using read-only evidence before any repeat. Escalate only the unresolved dependency.
- A managed `worker_done` submits evidence. Wait for the accepted state in `plan_status`. The scheduler dispatches dependencies automatically. In the legacy board flow, verify results before updating task status and use `task_list(ready: true)`.
- When every worker has settled, report to the user per task: outcome, evidence, open blockers.

## Task spec

Make each spec self-contained: target, change, constraints, files the worker may edit, and the evidence that proves it
is done (tests to run, output to capture). Say whether a non-zero exit means the task failed or capturing it is the
deliverable. Send fixes to the worker that did the work instead of doing them yourself.

**DAG.** Put ordering into `task_create(deps: [...])`, not prose. Workers editing the same files at once need separate
worktrees. **Several repositories:** one subtask per repo (`task_create(parent_id, workspace)`), same key → same branch
`feature/<KEY>` everywhere; `deps` when one service must change first.

**Multiple target branches.** Interpret the genuine request and its follow-ups, including instructions to reuse the same patch. Use inspect_context(include_targets:true, workspace_id) to read exact local and origin-tracking branches and the task’s recorded PR states. Narrow with target_query if matchingCount exceeds the returned list. Copy delivery.proposalBase into task_propose_targets. Check existing PRs before publishing. A branch mentioned in a bug report alone does not request publication. When the latest user message changes the intended targets or publication and Harness has not applied it, use `task_propose_targets` with that message’s ID. Distinguish preparation, creation and updates to existing PRs. Implement once on the primary branch or reuse the verified source. Harness handles the per-target port, checks and authorized PRs. Report each required target’s outcome.

## If you are a worker (or a helper started with `agent`)

- Do only your task, only inside your working directory (and the folders you were given).
- Check the task, repository and accepted decisions before asking. Use `ask(question, options?)` to send a
  blocking question to the coordinator. Include the missing decision, viable options and your recommendation.
  Continue the affected work only after an addressed reply. If the question expires or is cancelled, report the
  blocker. If the call ends and the question is still open, end the turn so the reply can arrive in the chat.
- Need input while independent work can continue? Use `ask({ question, options, blocking: false })`. It returns
  `questionId` and `expectedTurn` immediately. Continue with tasks that do not depend on the response. A reply
  or skip arrives in your chat with the question ID. Keep default blocking `ask` for decisions needed before work
  can continue. Optional questions do not stand in for approvals or the CLI's own held question.
- Do not commit, push, open PRs or change the tracker unless the task says so (the user commits from the harness UI);
  when you must commit, the message is `<KEY> <summary>`.
- Finish with exactly one `worker_done(summary, status: "done" | "failed")`: what changed, the evidence (commands and
  their result), open blockers. Never claim success without evidence. For a helper the summary is what the caller
  receives.
- Ending a turn without `worker_done` is reported to your coordinator as an escalation.

## Tools

| tool | use it to |
|---|---|
| `agent` / `worker_run` | run a helper synchronously in its own chat and get its result (no `model`: the harness picks it by the sub-agent type) |
| `worker_start` | start a worker (task or spec) with placement `current` / `new-child` / `new-top-level`; returns at once |
| `worktree_peers` | see running agents in this tree, including independent chats, their tasks and reserved files |
| `worktree_claim` | before editing, claim paths relative to the worktree root; only edit on ok=true. Claims end with the turn. Coordinate a single committer when sharing a tree. |
| `worker_list`, `worker_inspect` | see your workers: state, activity, branch, diff stat, last text, report |
| `inspect_context` | find the exact linked task, existing worktrees and evidence before planning |
| `submit_plan`, `plan_status` | submit one DAG and view dispatch, verification and acceptance |
| `question_list`, `answer_question` | Resolve an exact question ID. For a managed technical question supply its turn, current `plan_revision`, and the verified answer. |
| `send_message` | submit to a session, `parent`, `user` or group. Check `accepted`, `target` and `receipt` or broadcast `targets`. Inbox `published` confirms publication |
| `ask` | ask your coordinator (or the user) a question, optionally with `options` |
| `worker_stop`, `worker_retry` | stop a worker; retry its task (same placement unless given; circuit breaker after 3) |
| `worker_done` | submit `summary` and `status`, plus `attemptId` and completed `criteria` for a managed node, or `reviewAttempt` and a verdict for harness review |
| `whoami`, `workspace_list` | your session/role/task/cwd; registered repositories |
| `task_list` / `task_get` / `task_create` / `task_update` / `task_port` | the board, DAG, subtasks, ports |

Managed questions require user confirmation by default. Keep approvals and unresolved requirements with the user.
For a bounded technical question, the asking worker calls `ask` with `answer_authority: "technical"`, a `fact_key`,
and `source_nodes` from independent read nodes in its plan. Each source reports one literal `key: value` line in its
accepted `worker_done` summary. Inspect these results through `worker_inspect`. Only consistent evidence can authorize
a coordinator answer. Use `question_list` to reuse a confirmed answer in the same workspace and plan revision.
### Разрешённые операции MCP

Найди разрешённую сессии операцию через `mcp_search`, прочитай схему через `mcp_describe` и передай точный ID в `mcp_call`. Поиск и просмотр схемы работают без запуска внешнего сервера. После отказа сверь рабочую область, роль и ревизию плана. Для проверки файла задай `requiredMcp` с `server`, `tool` и `artifactPath`. Эквивалентная проверка VALIDATE через посредника засчитывается для той же версии файла и аргументов. Для доступа к уже разрешённой операции отдельное назначение MCP не требуется.

## Routing a decision

Use `ask(answer_authority:"coordination")` when you need the coordinator to assign or sequence work **within** the agreed scope. It does not delegate a user's approvals. The coordinator checks the current plan and worker state, then uses `answer_question` with the original session, question, turn and plan revision. If the owner needs a user decision, send `escalate_reason` instead of an answer. Don't guess and don't start a second worker for the same change.

Use verified technical evidence for questions of fact. Use the user channel for permissions, publication, business choices and conflicting requirements. In no_questions mode preserve a required missing decision with `ask(blocking:true)`. Finish independent steps and end the turn with the blocked step still open.
