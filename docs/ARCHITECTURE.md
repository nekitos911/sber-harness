# Архитектурный контракт

## Изменения 0.1.50

### Обмен сообщениями и приёмка

- Координатор видит `retry_plan_nodes` до отправки плана, чтобы подключение ACP могло закешировать каталог. Запуск проверяет поручение пользователя, текущую роль, ревизию и выбранные узлы. `plan_status.retry` появляется только при наличии действующего основания для повтора. Статус `nodes[].retryable` описывает состояние узла независимо от текущего хода координатора.
- Уведомление о завершении без отчёта продолжает поручение только у работающего координатора с полным доступом. Проверяются связь с исполнителем, текущая попытка, ревизия, состояние `blocked` и внутренний ключ доставки `no-report`. Произвольный текст исполнителя не даёт такого права. Неизвестные исходы сохраняют требование сверки.
- Простаивающий исполнитель повторяемого заблокированного шага освобождает независимый путь записи в Git. Проверки фоновых процессов, активных резервов, пересечения путей и занятых попыток сохраняются. При `DIRTY_PARENT` приём плана перечисляет затронутые проекты до старта исполнителей.
- В `message.runInfo` передаются `rootShell`, `rootEditors`, `hooksDisabled`, `autoSkills` и список `skillEvents` с именем, источником и состоянием передачи. Сведения о фактических вызовах строятся по сообщениям инструментов.

В `lastAcpTurn` у чата сохраняются номер хода `turn`, подтверждённый код завершения `stopReason`, число наблюдаемых вызовов `toolCalls`, при наличии — `httpStatus` и признак сформированной рекомендации `repeatAdvice`. Неподтверждённая причина имеет значение null. `lastAcpLimit` удерживает сведения о последнем ходе с кодом `max_turn_requests` после успешного продолжения. Заявления в тексте ответа не являются кодами протокола.

При [`max_turn_requests` от ACP](https://agentclientprotocol.com/protocol/v1/prompt-turn#stop-reasons) текст после успешных инструментов считается промежуточным. В обычном чате при включённом продолжении, отсутствии незавершённых действий и новой очереди допускается до двух служебных подсказок сверить результат. Упоминание лимита в тексте само по себе продолжение не запускает.

### Продолжение командной работы

В адаптивном режиме запрос на одинаковый результат для всех сервисов или на несколько явно перечисленных частей одного изменения может выбрать `team`. Это выбор способа выполнения. Регистрация проектов, права и проверка критериев остаются отдельными. В управляемой разработке до начала реализации `plan_status.nextAction` направляет координатора в `workflow_prepare`. Составной план требует `coverage`, даже если проект один. Обычная команда сохраняет прежний путь через `submit_plan`.

При включённом продолжении в полном доступе второе и последующие напоминания исполнителю требуют измеримого прогресса той же попытки и редакции. Подходят выполненные пункты текущего списка либо новые пути в той же папке результата при подтверждённом лимите хода и успешных действиях. Перечитывание или перезапись одного и того же пути не добавляет файлов. Предел цепочки для исполнителя — 16 служебных продолжений. Незавершённые вызовы, работа в фоне, остановка, вопрос и новая очередь имеют приоритет. Итог по-прежнему требует `worker_done` и проверки сохранённых версий.

### Объём сообщений ACP

`lastAcpPayload` указывает `turn`, `promptBytes`, `toolBytes`, `largestToolBytes`, `repeatedToolBytes` и `omittedHintBytes`. Это байты UTF-8 исходящего текста Harness, видимых текстовых результатов, наибольшего результата, повторов и исключённых служебных подсказок. Дубли от 4 КиБ сверяются по SHA-256 с последними 64 уникальными крупными ответами текущего подключения. Отпечатки существуют только в памяти подключения. Результаты не отбрасываются по этому признаку.

В уже подключённой ACP-сессии при служебном продолжении можно опустить неизменившиеся инструкции о доступных операциях и рабочих папках. Новый текст пользователя, изменившиеся условия, команды восстановления, критерии и фактические ответы не сокращаются этой оптимизацией.

### Сжатие GigaCode в ACP

При явном ответе `session/prompt` о сбое автоматического сжатия из-за ошибки API или при временном отказе команды сжатия клиент может отправить до двух `/compress` в той же сессии. Задержки составляют 2 и 5 секунд с учётом `Retry-After`. При ожидании свыше минуты автоматический повтор пропускается. Коды 401, 403, нераспознанный отказ, смена сессии, активный вопрос и остановка исключают автоматическое продолжение. Операции отслеживаются по идентификаторам до ответа. Завершённая команда, сохранённый файл и ответ MCP с замечаниями допускают повтор сжатия. При неизвестном результате, ошибке инструмента, конфликте идентификаторов или неподтверждённом запросе нужна сверка. Поле `lastCompression.blocker` уточняет причину пропуска. Обычная обработка неизвестного исхода сохраняется.

Состояние `session.compression` дополнено `retryAttempt`, `retryLimit`, `retryAt` в миллисекундах Unix. `lastCompression` хранит `state`, `turn`, `at`, `attempts`, `retryLimit`, подтверждённый `httpStatus` либо null и результат `before/after` или `reason`. Системное сообщение об успехе имеет `compressionReceipt`. Условие успеха повтора — `end_turn` и явное подтверждение уменьшения числа токенов. После сжатия по автоматическому отказу отправляется только короткая просьба сверить и продолжить, если очередь пуста. При ручном сжатии очередь дожидается подтверждения, дополнительной просьбы нет. При невозможности восстановить контекст появляется `acpRecovery.reason=compression_failed`, для сомнительной доставки сохраняется `unknown_delivery`.

После двух ответов о невозможности автоматического сжатия без HTTP-статуса или отложенного повтора в обычном пользовательском чате допускается один переход через `session/new` в том же процессе, в том же ходе с прежним доступом и моделью. Для перехода нужны неизменная активная сессия, пустая очередь, отсутствие незавершённых операций, полный набор требований в пределах 10 000 символов и подтверждённые результаты вызовов. В фазе подготовки `session.compression.freshContext` равен true. После перехода `lastCompression.freshContext` фиксирует продолжение в новом контексте. Внешние действия и первоначальный запрос повторно не отправляются. Краткая сводка содержит требования и сведения о выполненных операциях без тел инструментов. Повторный отказ обрабатывается обычным восстановлением. Автоматический переход не применяется к шагам плана, ручному сжатию или запросу с неподтверждённым результатом.

Во время сверки короткий набор требований и ответов включается в контекст локально без обязательного вызова `read_chat_history`. Для длинной истории доступны страницы, при отказе чтения сохраняется возможность проверить имеющиеся результаты. Поле `lastRecovery.turn` отмечает номер хода сверки, чтобы на следующем пользовательском ходе уточнить актуальные условия доступа.

### Большие результаты

- В `workspace_ops` операции `read` и `artifact_read` по умолчанию отдают до 16 000 единиц UTF-16. В ответе длинной страницы есть `length` и `nextOffset`. Ровно на границе суррогатной пары используйте возвращённое смещение. Чтение Base64 без диапазона сохраняет полный ответ.
- В общей папке с доступом к терминалу `list`, `stat`, `read` и `search` принимают полный путь к разрешённым объектам. Перед чтением действуют те же проверки компонентов пути и выбора проектов, что при относительном пути. Для `git_status` обязателен точный путь к корню доступного зарегистрированного Git-проекта. Статус проверяется без переключения веток, право доступа проверяется повторно перед выдачей ответа. При отсутствии выбранной области отказ до запуска содержит `ACCESS_DENIED`, `execution: "not_executed"` и подсказку по выбору проекта. Права записи остаются прежними.
- У `search` смещение измеряется строками. Страница ограничена 100 совпадениями и объёмом текста. Фрагмент длинной строки содержит искомый текст. У `zip_list` смещение измеряется записями, `zip_read` использует текстовое смещение.
- `replace` требует `zone="output"`, `path`, непустой `find`, `text` и точную `version` назначения. Изменение версии, отсутствие фрагмента или несколько вхождений дают HTTP 409. Файл результата сохраняется с резервом и проверяется тем же способом, что при `write`.

## Изменения 0.1.49

- В `plan_status` у начатых шагов есть `attemptId`. У замены есть `retryOfAttempt`. Список доступных повторов текущего поручения содержится в `retry.node_ids`. Без изменения критериев возобновляются только выбранные попытки и их ожидающие зависимости.
- Для получения уже записанных результатов в `workspace_ops` ведущий передаёт `source_node` и `source_attempt` завершённого шага. Его замена может получить результаты непосредственно предыдущей попытки. `list_results` поддерживает `offset`, `limit` до 50 и `nextOffset`. `save_result` сохраняет полный доступный ответ по `message_id`. `export` с указанием источника копирует точный объявленный неотслеживаемый отчёт из прежнего рабочего дерева. Приёмка и доказательство нового внешнего вызова при этом не создаются.
- В `output` чтение, `stat` и `verify_files` подтверждают версии назначенных файлов. Дополнительные записанные результаты передаются зависимому ревьюеру с проверкой версии. Лимит документа в назначенной файловой проверке составляет 2 МиБ. Правила привязки к конкретному файлу и вызову сохраняются.
- `canManagePlan` отделено от `canSelectOutput`. Координатор обычного плана в проекте может повторять и закрывать шаги независимо от выбора папки. При досрочной остановке после изучения проектов допускается одно напоминание о распределении работы.
- У дочернего чата из записи внешнего CLI есть `virtual:true`, `cliRecorded:true` и при отсутствии результата `cliPending:true`. Наличие записи не подтверждает работающий процесс. Новые строки сверяются с идентификатором исходного вызова и его непосредственного родителя. Файлы с неизменившейся меткой пропускаются до чтения тела.

## Инструменты команды и результаты в 0.1.48

При `scopeFromNodes:true` автор и ревьюер могут работать в одном проекте. Для смешанной группы строка `workScope` содержит общие `criteria` и подмножество `readCriteria` для шагов чтения. Ревизия сохраняет привязку критерия к уровню доступа. Ревьюер или аудитор читает в `zone="output"` принятые файлы прямых зависимостей, включая дополнительные результаты. При чтении сверяются назначение папки и версия файла. Изменение после сдачи даёт ошибку 409.

У обязательного вызова `requiredMcp` без дополнительных полей нужен успешный результат. Для отчёта о текущем состоянии можно объявить `{server, tool, purpose:"report"}`. Такой шаг требует полного структурированного ответа точного инструмента в этой попытке. Успешная доставка возвращает `state:"reported"` с отдельным `verdict`. Найденные нарушения имеют `verdict:"failed"` и сохраняются в сводке. Ошибка транспорта, обрыв результата и отсутствие вызова не подтверждают аудит. Режим отчёта несовместим с `expect` и `artifactPath`. Пересмотр плана сохраняет обязательность положительной проверки.

1. В обычной команде общей папки выбор полного доступа проверяется до запуска и при выдаче разрешения. Рабочий план и ответ на вопрос сохраняют у координатора доступные нативные инструменты. Действие `workspace_ops(action="areas")` показывает координатору и исполнителю доступность терминала в `shellAvailable` и имя включённого инструмента в `shellTool`. Обычный исполнитель записи может пользоваться терминалом и редакторами. Проверки принадлежности попытки, доверия, ограничений профиля, независимого ревью и восстановления остаются в силе.
2. Для обычного исполнителя чтения доступны общие разрешённые MCP профиля GigaCode ACP с совпадающими определениями. При проверке обязательного инструмента принимаются короткое имя и полное имя с тем же сервером. В `inspect_context` можно задать `workspace_id`, `role`, `read_only`, `requiredMcp`. Назначенные инструменты видны в `facilities.mcp[].assignedTools`. Операция из другого инструмента не подтверждает обязательную проверку. Недопустимый для режима шаг отклоняется до принятия плана. Временное отключение сервера остаётся причиной ожидания `required_mcp`.
3. В полном доступе `workspace_ops` принимает абсолютные пути к обычным файлам на локальном диске. Назначение папки результатов необязательно. Указанный каталог задаёт базу `output`, без него используется общая папка. Вспомогательные файлы доступны вне перечня ожидаемых результатов. Сдача отчёта сверяет объявленные пути, версии сохранённых дополнительных файлов и неизменность дерева. Для недостающего файла шаг получает подсказку перед ограниченным продолжением. Повторяемые шаги с неподтверждённым прямым MCP доступны через `retry_plan_nodes`. При полном доступе сообщение о завершении исполнителя текущей попытки и итоговая сводка планировщика продолжают исходное поручение. Координатор может повторить неудачный шаг один раз по тому же поручению, пока независимые шаги работают. Обычная переписка, старый исполнитель и отменённый шаг такого права не дают. Неизвестные внешние эффекты и привязанные к файлу проверки не повторяются автоматически.
4. `list_results` возвращает до 50 ссылок на доступные результаты внешних MCP в своём чате. `save_result` получает `message_id`, `path`, при необходимости `zone` и `version`. Сохраняется фактически полученный текст до 2 МБ. Учитываются принадлежность попытке и ограничения на защищённые результаты. Чтение `read` и `zip_read` поддерживает смещение `offset`, длину `limit` и возвращает `nextOffset`. Для ZIP-вложений служат `zip_list`, `zip_read` с полем `entry` и `zip_extract` в отдельную папку текущей попытки. Распаковка проверяет относительные имена, типы записей, объём и контрольные суммы.
5. Для выбора способа выполнения в `ask` предусмотрено `answer_authority="execution"`. В полном доступе технический выбор возвращает `state="continue"` без пользовательской карточки. Решения по требованиям помечаются `answer_authority="user"`. Для `send_message` требуются `to` и `body`. Тип `info` разрешает указать точный ход и ревизию действующего исполнителя. Устаревший адресат не пробуждается.

## Работа после завершения плана и копирование в 0.1.47

1. Новый пользовательский ход координатора в общей папке получает разрешённые профилем инструменты после завершения всех попыток. Для этого проверяются привязка плана, автоматически созданная карточка, отсутствие незавершённых работ, проверок и неподтверждённых результатов. Доступ проверяется при запуске и при вызове инструмента. Права служебных сообщений и активных исполнителей сохраняются. Закрытие плана остаётся отдельным решением пользователя.
2. При коротком запросе продолжения после закрытия плана с несколькими непринятыми шагами координатор в адаптивном режиме получает командный маршрут и указание подготовить новый `submit_plan`. Архивные попытки не запускаются автоматически. Режимы одного исполнителя и планирования имеют приоритет.
3. `workspace_ops({action:"copy",zone:"output",path,destination})` копирует файл внутри выбранной папки результатов. Условие `version` относится к файлу назначения. В ответе есть `sourceZone`, `sourcePath`, `path`, `bytes` и `version`. Повтор с идентичным содержимым возвращает `unchanged:true`. Для исполнителя приёмка учитывает только назначенный файл.
4. Для `artifact_copy` с `source_node` обязательна проверка принятого шага. Без этого аргумента при явном `zone:"output"` доступна локальная копия. У `export` приоритет всегда у файла из `temp`. Если его там нет и временный файл не зарегистрирован, явные `zone:"output"` и другой `destination` допускают копию внутри `output`. Удалённый зарегистрированный файл, отказ доступа и конфликт версии не переключают источник. Для отсутствующего источника ответ содержит `execution:"not_executed"` и подсказку.
5. Точный отказ GigaCode по лишнему полю `workspace_ops` допускает ограниченное продолжение после подтверждённого конца запроса без заключительного ответа. Вложение и команда повторно не отправляются. Если после ошибки агент продолжил, поступило сообщение пользователя или исход передачи неизвестен, повторная подсказка не нужна.
6. После ошибки сжатия, оставившей контекст сверх лимита, представление сессии добавляет `acpRecovery.contextTooLarge: true` по тексту сохранённой диагностики. Это пояснение для интерфейса. Исход `unknown_delivery` по-прежнему требует явного восстановления с краткой сводкой и сверкой до продолжения работы.

## Управление завершённым планом в 0.1.46

1. Пользовательский интерфейс запрашивает `GET /api/sessions/:id/plan-actions`. Ответ содержит `planId`, `revision`, `turn`, список доступных для повтора ID в `retryable`, признаки `canRetire` и `shellAfter`. При автоматическом создании основной карточки указывается `trackingTaskId`. Действия доступны в исходном ведущем чате общей папки. Учитываются занятость, очереди, запущенные проверки и состояние попыток.
2. Пользователь подтверждает действие через `POST /api/sessions/:id/plan-actions` с точными `planId`, `revision`, `turn` и `action`. Для `retry` нужен массив `nodeIds`. Новая ревизия запускает выбранные попытки, сохраняя зависимости и критерии. Запрос по устаревшей ревизии возвращает 409. Инструмент координатора `retry_plan_nodes` использует общую проверку. После удаления чата повтор записи требует подтверждённого завершения старой попытки, сохранённой привязки карточки и базы Git. Неподтверждённые операции повторять нельзя.
3. Действие `retire` доступно через интерфейс владельца, когда все узлы завершены, нет активной работы и неизвестных результатов плана. При одном сохранении БД план перемещается в `closedTeamPlans` вместе с результатами. Чат получает квитанцию `lastTeamPlan`. С созданной самим координатором служебной карточки снимается назначение. Статусы задач и история шагов сохраняются. Повтор уже принятого закрытия до следующего плана возвращает ту же квитанцию. Уже открытый новый план защищён от старого действия.
4. `whoami` и `workspace_ops(action="areas")` сообщают состояние терминала координатора. Закреплённый план ограничивает его инструменты. После закрытия следующие ходы используют штатную проверку режима доступа, профиля и проекта. Выбор папки результатов сохраняется, временная область принимает также абсолютный путь к собственному файлу текущей попытки.

## Управление чатами, повторы и результаты в 0.1.45

1. Ведущий чат по текущему запросу пользователя вызывает `manage_chats`. Действие `list` принимает `scope` со значениями `workers`, `chats` или `all`, фильтры `query`, `archived` и смещение `offset`. В ответе до 50 записей с ID, заголовком и состоянием, без текста переписки. Выбор ограничен прямыми исполнителями и самостоятельными чатами того же проекта и задания. Действия `archive`, `restore`, `hide`, `show`, `delete` требуют `session_ids` из списка. Одинаковое предложение в текущем запросе не создаёт вторую карточку. Статус можно получить через `status`.
2. Пользователь подтверждает точный набор через `POST /api/sessions/:id/chat-management` с `proposalId`, `decision` (`apply` либо `cancel`) и выбранными `sessionIds`. В течение 30 минут сервер повторно проверяет принадлежность, снимок и состояние каждого выбранного чата перед первым действием. Изменение набора или статуса приводит к 409. Решение сохраняется до применения. Результат содержит `completed` и `failed`. Повтор того же решения возвращает сохранённый результат. Для прерванного решения со статусом `applying` требуется сверка, автоматического повтора удаления нет. Чаты с текущей работой и открытыми вопросами не останавливаются. Скрытие сохраняет связь с планом и снимается при следующем запуске.
3. `retry_plan_nodes({revision,node_ids})` использует определения и границы принятого плана. В `plan_status` у узла есть `canMessage` и `retryable`. Получение новой попытки сохраняет прошлую в истории, оставляет нетронутыми независимые узлы и открывает пропущенные из-за зависимости шаги. Для нового повтора требуется актуальное поручение человека. Неизвестный исход требует сверки. У интеграции и обязательного MCP остаются собственные проверки.
4. `workspace_ops(action="request_output",path=...)` предлагает существующую отдельную папку в общей папке проектов. Закрепить каталог может только пользователь через `PUT /api/sessions/:id/output-folder`. Поля решения — `decision` (`approve`, `cancel`, `revoke`), `path`, для карточки `proposalId`, при наличии старой привязки `expectedId`. При замене каталога привязка становится недействительной. Прямой доступ к терминалу и право записи по произвольным абсолютным путям не выдаются.
5. В зоне `output` доступны `list`, `read`, `stat`, `search`, `write` и `verify_files` для каталога. `export` копирует указанный файл из своей зоны `temp`, `artifact_copy` получает сохранённый файл принятого узла. Путь назначения `destination` относительный. Идентичная запись безопасна при повторе. Для замены необходимы предыдущая версия из `read` и проверенная резервная копия. Перечень `writePaths` ограничивает исполнителя. Для отдельного задания на отчёты без изменений репозитория и без обязательной проектной проверки приёмка сверяет хеши всех запрошенных файлов конкретной попытки. Синтаксическая проверка JSON не заменяет внешний валидатор.

## Команда, файлы и подключения в 0.1.44

1. До принятия плана `plan_status` возвращает `hasPlan:false`, доступный `executionMode` и, когда можно отправить командный план, `nextAction:"submit_plan"`. Принятый план сохраняет прежнюю форму. В новом обычном плане `submit_plan({nodes,scopeFromNodes:true})` строит одну строку `workScope` на проект по точным `writePaths`, `checkpointPaths` и `acceptance`. Сохраняются проверки допустимых путей, готовых границ и зависимостей. Для разных уровней доступа в одном проекте, интеграции и подготовленного процесса используйте явные границы.
2. При проверке разрешения ACP учитываются настройки запуска и актуальные настройки. У исполнителя проверяются назначение, родитель, роль, рабочая папка, право записи, состояние попытки и инструмент. Полный доступ обеих сторон позволяет выполнить точный заявленный вызов или использовать одинаковое активное подключение при отсутствии требований к этому серверу. Сами требования не включают отключённый MCP. Проверка привязанного артефакта остаётся в управляемом маршруте. Ручной выбор одноразовый. Папки, физически вложенные в общую рабочую папку координатора GigaCode, не дублируются в параметрах процесса. `acpConnection.reloadReason` при изменении параметров принимает значения `access`, `directories`, `settings` или `launch`.
3. `workspace_ops(write)` проверяет полный путь перед созданием недостающих каталогов. `areas` показывает точные `writePaths` при их наличии. Для итогов в зоне `temp` требуются `write` и `keep`. Координатор или прямая зависимость читают сохранённый результат принятой попытки по `source_node`. Доступны `artifact_list`, `artifact_read` и `artifact_copy` с исходным `path` и новым относительным `destination` в собственной зоне `temp`. При передаче сверяются владелец, файл и версия. Копирование не публикует результат в проект.
4. `question_list` возвращает для адресата поля `reply` и состояние доставки ответа в `delivery`. Для организационного вопроса действующей попытки обработчик восстанавливает пропущенные ход и ревизию по точному ID. Переданные значения сверяются. Для технических решений по-прежнему требуются ход, ревизия и подтверждения от источников. В режиме ожидания организационный вопрос использует `ask_wait` в текущем ходе до передачи пользователю, не дольше 120 секунд. При завершении попытки недоставленный ответ координатора остаётся в истории с `answerDelivery:"cancelled"`. Очередь человека сохраняется.
5. Обычный прогресс узла плана виден без дополнительного хода координатора. Сообщения о зависании, вопросы и отчёты передаются как раньше. Прерванный исполнитель с неподтверждённым исходом переходит в `recovering`, сохраняя попытку и дерево до сверки. Команда обновления установленного навыка при замене возвращает `backupPath`. Разница только в BOM или CRLF не требует замены.

## Уточнения и квитанции в 0.1.43

В обычном ходе ACP с одним прямым сообщением Harness добавляет исходное поручение после контекста и инструкций методов. Команды, ответы на вопросы и служебные передачи сохраняют собственный формат. В GigaCode при сравнении файла запуска допускается только дополнительный верхнеуровневый `$version` с целым неотрицательным значением, если поле не задано в профиле. Сверка и подготовка запуска используют одно правило.

Модель сообщает явную просьбу о тестах через `set_test_policy({mode, instruction, source_message_id?})`. Режимы `skip` и `allow` требуют дословную фразу из последнего прямого обращения в этом ходе. Повтор с другим решением по тому же сообщению запрещён. Решение не разрешает публикацию и не подтверждает прохождение обязательных проверок. Вызов доступен ведущему независимо от настроек умных функций.

Подтверждённая доставка сообщения не означает успех всех команд. Для ранее прерванного одиночного чата с одной неудачной отправкой и совпадающим последовательным повтором с кодом 0 может вернуться `pushReviewRevision`. После ручной проверки пользователь вызывает `POST /api/recovery/confirm` с `sessionId`, `revision`, `pushOnly:true` и `confirmed:true`. Наличие очереди, активного хода или несовпадение ревизии запрещают подтверждение. Запуск нового хода и повтор команды исключены.

В одном окне `harness.outbox` удерживает последующие отправки того же чата до подтверждения приёма предыдущей. Учитывается преемственность сессий. Квитанция и появление `clientMessageId` в очереди или истории равноправны. Записи `localOnly` ещё не передавались. После перезагрузки для такой записи нужна явная отправка. При отмене попытки без квитанции сначала проверяется отсутствие сообщения на сервере. Сетевой сбой и отсутствие самого чата этого не доказывают.

После исчерпания интерактивной сверки без квитанции окно запрашивает статус ещё до трёх раз с паузами 2, 5 и 12 секунд. Эти GET выполняются по одному на окно с таймаутом 2 секунды. Фоновая сверка не повторяет POST исходного сообщения. Для принятия результата нужны совпадающий идентификатор и известный статус. Изменение карточки или ручное действие отменяет применение запоздалого ответа. При `unknown_delivery` последующие сообщения остаются в ожидании.

Для создания PR учитывается последующий подтверждённый ответ сервиса о создании или чтении списка. Сопоставляются сервер, проект, репозиторий, исходная и целевая ветки. Статус открытого PR, его номер и путь в ссылке должны совпасть. Ошибка сохраняется у исходного вызова. Текст модели, ответ с другой целевой веткой и параллельный вызов не закрывают неопределённый результат.

Если ход обычного чата завершился и остались только неподтверждённые создания PR, Runtime хранит набор ожидаемых пар веток до смены хода. При следующем чтении списка PR используются только данные запроса, начатого после завершения хода. Сверка не запрашивает сеть отдельно. Нужны совпадения всех пар. При появлении очереди, смене ревизии или возобновлении чата автоматическое снятие отметки исключено. Проверка не провоцирует повтор вызовов и не меняет результаты проверок проекта. После перезапуска при отсутствии данных действует обычная процедура сверки.

Этот файл — единственный источник истины о границах модулей, формах данных, HTTP/WS API и
API оркестрации для агентов. Бэкенд (`server/`, `mcp/`) и фронтенд (`web/`) строятся по нему.
Если вы меняете форму данных здесь, меняйте обе стороны.

## Цели и жёсткие ограничения

При добавлении действий, доступных из обычного текста, используйте структурированное предложение текущего агента. Быстрый разбор однозначной фразы может подготовить то же действие. Для обоих путей сервер проверяет область, актуальность состояния и полномочия автора. Основанием для публикации служит исходное поручение пользователя или его сохранённое решение. При неоднозначности сохраняйте предложение для адресного уточнения.

- Только локально. Сервер слушает `127.0.0.1`. Никакого CDN, телеметрии и исходящих запросов от самого
  harness. Единственный сетевой трафик — то, что агентские CLI и настроенные MCP-серверы делают сами.
- Node.js >= 22, чистый ESM JavaScript на сервере (сборки для сервера нет). Фронтенд: React + Vite + TS,
  собирается в `web/dist` и раздаётся сервером.
- Сначала Windows (оболочка по умолчанию — PowerShell), но работает и на Linux/macOS.
- Агентские CLI запускаются **без оболочки**, промпт — отдельный элемент argv.
- Всё, что зависит от конкретного агентского CLI, живёт в `server/launchers.js`.
  Всё, что зависит от конкретных внешних сервисов (трекер задач, сервис пулл-реквестов (PR)), живёт в
  `server/integrations/`. Остальной код ничего не знает о GigaCode, onework и т. д.

## Структура

```
harness.config.json            committed defaults
harness.config.local.json      gitignored overrides (deep-merged on top)
server/
  index.js                     http server: static web/dist, REST router, WS, security (host + token)
  config.js                    load + deep-merge config, resolve dataDir
  store.js                     JSON persistence (db.json, transcripts, terminal logs), atomic writes
  bus.js                       tiny EventEmitter used to broadcast to WS clients
  launchers.js                 AgentLauncher definitions (gigacode, qwen, gemini, claude, mock) + stream-json normalizer
  runner.js                    runs ONE agent turn: resolve exe, spawn, NDJSON line buffer, first-event timeout, kill tree
  sessions.js                  session manager: chat turns + queue (wake), terminal PTYs, status, transcripts
  orchestration.js             agent-facing API: tasks, worker_start, send, ask, worker_done (+ tool schemas)
  tasks.js                     task CRUD, ordering, deps/ready computation, locks
  git.js                       git CLI wrappers: status, diff, commit, push, log, worktrees
  fs.js                        workspace file list/read/write with path-inside-cwd guard
  mcp-client.js                console-level MCP client (stdio + streamable HTTP), per-call timeout
  integrations/
    tasks.js                   importTasks(): external tracker -> board tasks   (INTEGRATION SEAM)
    pr.js                      createPullRequest(): branch -> PR in code host    (INTEGRATION SEAM)
mcp/harness-mcp.js             stdio MCP server exposing orchestration tools to agents; also a CLI
scripts/mock-agent.js          fake stream-json agent CLI (tests + demo without GigaCode)
scripts/mock-mcp.js            fake MCP server (tracker + PR tools) for tests + demo
skills/harness-orchestration/SKILL.md   protocol for coordinator/worker agents
test/                          node:test suites + fixtures
web/                           React UI (Vite root)
data/                          runtime state (gitignored)
```

## Конфигурация (`harness.config.json`, переопределяется через `harness.config.local.json`)

```jsonc
{
  "host": "127.0.0.1",
  "port": 4777,
  "dataDir": "./data",
  "shell": { "command": "powershell.exe",                // non-win default: $SHELL or /bin/bash
             "args": ["-NoLogo", "-NoExit", "-Command", "[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.Encoding]::UTF8"] },
  "defaultAgent": "gigacode",
  "workspaces": { "root": null, "repos": [] },          // auto-registered on start
  "worktreeRoot": null,                                  // null => <repoParent>/<repoName>-worktrees
  "git": { ... },                                        // see "Branches, commits, PRs"
  "tasks": { "promptTemplate": "..." },                  // see "Prompt templates"
  "session": { "idleWindowSec": 90 },
  "orchestration": { "workerMayCommit": false },
  "agents": {                                            // key = agent id used everywhere (session.agent)
    "gigacode": {
      "launcher": "gigacode",                            // implementation in server/launchers.js
      "label": "GigaCode",
      "command": "C:/Program Files/.gigacode/bin/gigacode.cmd",   // the shim; see "GigaCode launcher"
      "node": null, "cliEntry": null,                    // optional explicit pair (both or neither)
      "nodeArgs": ["--max-old-space-size=6144"],
      "approvalMode": "auto", "approvalModes": ["plan", "default", "auto-edit", "auto"],
      "model": null,
      "models": [],                                      // model catalogue for the UI dropdown (filled locally)
      "settingsEnv": "GIGACODE_SYSTEM_SETTINGS_PATH",
      "settings": { "agents": { "modelGrades": {}, "allowedGrades": [] }, "chatRecording": true },
      "taskPromptTemplate": "/full-task {taskUrl}{notes}",
      "firstEventTimeoutMs": 120000,                     // cold start with ~9 MCP servers takes 30-60 s
      "env": {}
    },
    "claude": { "launcher": "claude", "command": "claude", "approvalMode": "acceptEdits", "enabled": false, ... },
    "mock":   { "launcher": "mock", "label": "Mock agent (demo)", ... }
  },
  "agentMcpServers": {},                  // extra MCP servers injected into every agent run (gemini/qwen mcpServers format)
  "mcpServersFrom": "~/.gigacode/settings.json",   // console MCP servers (config.mcpServers merged over these)
  "mcpServers": { },                      // console-level MCP clients (the harness itself calls them), see "Console MCP"
  "mcpSecretsFile": null,
  "integrations": {
    "tasks": { "enabled": false, "format": "onework-markdown", "server": "onework", "space": "PROJ",
               "tools": { "find": "sbertrack_findIssues", "get": "sbertrack_getIssue", "meta": "sbertrack_getIssueMeta",
                          "transition": "sbertrack_updateIssueStatus", "links": "sbertrack_listLinks", "me": "sbertrack_getUser" },
               "limit": 100, "refreshSec": 0, "urlTemplate": "",            // e.g. "https://<tracker>/swtr/units/all/unit/{key}"
               "statusMap": { "todo": "todo", "development": "in_progress", "qa": "review", "done": "done", ... },
               "priorityMap": { "low": "low", "mid": "medium", "high": "high" },
               "closedStatuses": ["done", "closed", "cancelled", "canceled", "declined", "resolved", "rejected"] },
               // format "json" (other providers): "itemsPath", "map", "transition": { "args": {...} } — see server/integrations/tasks.js
    "pr":    { "enabled": false, "server": "sourcecontrol", "tool": "git_create_pull_request",
               "args": { "project": "{project}", "repository": "{repository}", "head": "{branch}", "base": "{base}", "title": "{title}", "body": "{body}" },
               "urlPath": "html_url",
               "listTool": "git_list_pull_requests", "listArgs": { ... "state": "OPEN" }, "listItemsPath": "pulls",
               "limits": { "titleBytes": 100, "bodyBytes": 512 } }
  }
}
```

## Модель данных (всё в JSON, id — строки)

```ts
type TaskStatus = 'backlog' | 'todo' | 'in_progress' | 'review' | 'done'

interface Task {
  id: string                 // "T-1", "T-2", ... (monotonic counter in db)
  title: string
  description: string        // markdown
  status: TaskStatus
  order: number              // float; sort ascending within a column
  priority: 'low' | 'medium' | 'high' | null
  deps: string[]             // task ids that must be 'done' before this one is ready
  labels: string[]
  workspaceId: string | null         // the repository this task is done in (one repo per task; multi-repo = subtasks)
  parentId: string | null            // subtask of another task (e.g. one subtask per microservice repo)
  targets: string[]                  // base branches to deliver into; [0] = primary (work happens here), rest = ports
                                     // default [git.defaultBase]; hotfix example: ["develop", "release/1.54.0"] (ports pick only missing commits)
  branch: string | null              // work branch of this task (set when a worktree/branch is created or on assign)
  ports: { target: string, branch: string, cwd: string, status: 'clean' | 'conflict' | 'done' | 'failed',
           sessionId: string | null }[]   // deliveries into targets[1..] (cherry-pick)
  assigneeSessionId: string | null   // the worker session currently/last working on it
  externalId: string | null  // id in external tracker (import dedupe key with `source`)
  externalUrl: string | null
  source: string | null      // integration name, e.g. "onework"
  externalStatus: string | null      // raw tracker status   } see "Board <-> tracker semantics"
  statusManual: boolean              // a human moved the card
  hidden: boolean
  takenAt: number | null
  snapshot: { title, description, externalStatus, at } | null
  log: { at: number, by: string, text: string }[]   // by = "user" | session id | "harness"
  createdAt: number
  updatedAt: number
}

interface Workspace {          // a registered folder, usually a git repo root
  id: string                   // "w_xxxx"
  name: string
  path: string                 // absolute
  isGit: boolean
}
interface Worktree { path: string, branch: string | null, head: string, main: boolean }

type SessionKind = 'chat' | 'terminal'
type SessionStatus =
  'idle'        // chat: waiting for input;  terminal: process alive
  | 'running'   // chat: a turn is in progress
  | 'done'      // worker reported worker_done(status=done)
  | 'failed'    // worker reported failed, or turn crashed
  | 'exited'    // terminal: process exited
  | 'stopped'   // chat: stopped by the user (the next message resumes)
  | 'error'     // could not start (bad command, timeout before first event, no output at all)

interface Session {
  id: string                   // "s_xxxxxx"
  kind: SessionKind
  title: string
  agent: string                // chat: key in config.agents; terminal: "shell" or an agent key (interactive TUI)
  launcherId: string | null    // chat only; frozen at creation, a session never switches CLI
  cwd: string                  // frozen at creation (resume depends on it)
  workspaceId: string | null
  branch: string | null        // informative, refreshed on git ops
  role: 'solo' | 'coordinator' | 'worker'
  parentId: string | null      // coordinator session id for workers
  taskId: string | null
  status: SessionStatus
  externalSessionId: string | null   // CLI session id captured from the stream; used for --resume
  settingsPath: string | null        // per-session settings.json; must stay the same across turns
  model: string | null
  approvalMode: string | null
  autoReport: boolean          // worker: escalate to parent if a turn ends without worker_done
  queued: number               // pending deliveries waiting for the current turn to end
  openQuestionRefs?: { sessionId: string; questionId: string; turn: number }[] // исходные адреса открытых вопросов, включая зеркальные
  preview: string              // last ~200 chars of agent text, for boards
  command: string | null       // terminal: initial command typed into the shell (e.g. "gigacode")
  pid: number | null
  phase: 'starting' | 'streaming' | null   // chat turn: spawned without output yet ("starting / waiting for MCP") | output flows
  tokensIn: number             // cumulative over turns, from each run's result usage (0 when unknown)
  tokensOut: number
  tokensCacheInput?: number // вход с явно указанным объёмом чтения из кэша
  tokensCacheRead?: number // часть tokensCacheInput, прочитанная из кэша
  liveTokenDays?: Record<string, { input: number, output: number, cacheInput?: number, cacheRead?: number }> // предварительные суммы текущего хода, только в проекции
  createdAt: number
  lastActivityAt: number
}

type MessageKind = 'user' | 'assistant' | 'thought' | 'tool' | 'error' | 'system'
interface Message {
  id: string                   // "m_xxxxxx"; upserted by id (streaming text updates the same message)
  sessionId: string
  at: number
  kind: MessageKind
  text: string                 // markdown for user/assistant/system; plain for error
  from: string | null          // user messages: "user" | sender session id (delivered by orchestration)
  tool: null | {               // kind === 'tool'
    id: string, name: string, input: unknown, output: string | null,
    status: 'running' | 'ok' | 'error',
    progress?: string[]        // built-in sub-agent activity under this call (agent tool): compact lines, last 50
  }
  options?: string[]           // user message carrying a question from `ask`: suggested answers (buttons)
  turn: number                 // turn counter within the session
}

interface Notification {
  id: string, at: number, read: boolean,
  kind: 'question' | 'done' | 'failed' | 'escalation' | 'info' | 'error',
  sessionId: string | null, taskId: string | null,
  text: string,
  options?: string[]           // kind 'question': suggested answers
}
```

Хранение (`<dataDir>`): `db.json` = `{ seq: {task}, tasks, workspaces, sessions, notifications }`,
`transcripts/<sessionId>.json` = `Message[]`, `terms/<sessionId>.log` = сырой вывод терминала (кольцевой буфер, последние 2 МБ),
`runs/<sessionId>/settings.json` (+ `mcp.json` для claude), `runs/<sessionId>/stderr.log`, `token`.
Запись отложенная и атомарная (запись во временный файл + переименование). При старте сессии со статусом `running` становятся `idle`
(чат) или `exited` (терминал) и получают системное сообщение «harness restarted». Системные сообщения, начинающиеся с `⚠`, —
предупреждения (например, stderr успешного запуска); системное сообщение «Model: … · MCP: onework ✓, java-lsp ✗» добавляется один раз
на сессию из init-события CLI.

## Агентские лаунчеры (`server/launchers.js`)

```js
/** @typedef {{ prompt: string, session: Session, agentCfg: object, settingsPath: string, mcpConfigPath: string, harnessMcp: {command: string, args: string[], env: Record<string,string>} }} TurnCtx */
/** @typedef {{
 *   id: string,
 *   resolve(agentCfg): { file, args, env },      // executable (+ leading args, env); runs before anything is created
 *   buildArgs(ctx: TurnCtx): string[],          // argv after resolve().args; prompt is ONE element
 *   env(ctx: TurnCtx): Record<string,string>,    // extra env (e.g. settings path var)
 *   prepare(ctx: TurnCtx): void,                 // write per-session settings/mcp config files (idempotent)
 *   parse(line: any, state: object): NormalizedEvent[]   // one parsed NDJSON object -> 0..n events
 * }} AgentLauncher */

type NormalizedEvent =
  | { type: 'session', id: string }                       // CLI session id (for --resume)
  | { type: 'text', text: string, delta: boolean }        // delta=true: append to current assistant msg; false: full message
  | { type: 'thought', text: string, delta: boolean }
  | { type: 'tool_call', id: string, name: string, input: unknown }
  | { type: 'tool_result', id: string, output: string, isError: boolean }
  | { type: 'error', text: string }
  | { type: 'init', model: string | null, mcpServers: { name, status }[] }   // CLI start (system/init)
  | { type: 'usage', contextTokens, input, output, cacheRead }   // the context after one model step (assistant.message.usage)
  | { type: 'result', text: string | null, isError: boolean, tokensIn?, tokensOut? }   // end of turn; usage of the whole run
  | { type: 'meta', raw: unknown }                       // anything unknown; kept in stderr.log only
// text/thought/tool_call/tool_result/error may carry parentToolId: the event belongs to a built-in sub-agent started by
// that tool call (stream-json parent_tool_use_id) and is shown as tool.progress of the parent call, never in the main chat.
// runner.js adds { type: 'raw', text } for each non-JSON stdout line.
```

Лаунчеры: `gigacode`, `qwen`, `gemini` (одно семейство argv: `[--resume <id>] -p <prompt> --approval-mode <mode>
--output-format stream-json [--model <m>]`, настройки сессии передаются через переменную окружения), `claude` (`-p <prompt> --output-format
stream-json --verbose --permission-mode <mode> [--model] [--resume <id>] --mcp-config <file> --allowedTools mcp__harness
--disallowedTools Task Agent`), `mock` (`node scripts/mock-agent.js` с argv как у gigacode). Один общий терпимый
нормализатор обрабатывает стиль Claude/Qwen (`system/assistant/user/result`, `stream_event` — живые дельты текста и рассуждений;
безголовый GigaCode запускается с `partialMessagesFlag` (необязательный: `agents.gigacode.partialMessagesFlag: "--include-partial-messages"`;
по умолчанию выключен — когда он был включён на целевой машине, вызовы инструментов приходили без аргументов), а CLI, который
отвергает его до любого вывода, запоминается в `agentMeta.<id>.partialUnsupported`, и тот же ход запускается заново без него; GigaCode и claude)
и стиль Gemini (`init/message/tool_use/tool_result/error/result`; gemini). Любой объект с `session_id`/`sessionId`
порождает событие `session`. Токены берутся только из события `result` (usage по шагам ассистента в сумме с ним не сходится).

Разрешение исполняемого файла (runner.js) — никогда через оболочку: массив argv используется как есть; строка ищется
в PATH (+PATHEXT в Windows); `.exe` запускается напрямую; npm-шимы `.cmd` разбираются в `node <entry.js>`;
всё остальное завершается понятным сообщением с просьбой задать `command` массивом argv.

## Жизненный цикл хода (sessions.js + runner.js)

1. `deliver(sessionId, {from, text})` кладёт сообщение в очередь сессии. Если сессия не `running`, начинается ход.
2. Ход: добавляется сообщение `user`, статус `running` + `phase: 'starting'`, `launcher.prepare()`, запуск процесса, чтение stdout
   построчно (неполные строки буферизуются, лимит 8 МБ), `phase: 'streaming'` при первом выводе, события применяются к транскрипту.
   Слэш-команду с файлом харнес разворачивает сам, как интерактивный CLI (`launcher.expandCommand`, `agents.<id>.expandCommands`,
   по умолчанию `true`): текст `<cwd>/.gigacode/commands/<имя>.md` (сначала проектный), иначе `agents.<id>.commandsDir` или
   `~/.gigacode/commands/<имя>.md`; frontmatter отбрасывается, `{{args}}` / `$ARGUMENTS` заменяются аргументами, без них вызов
   добавляется после текста; `a:b` — `a/b.md`. Агент получает этот текст вместо `/имя …` (без шага `skill`, одноимённый скилл не
   мешает). Сообщение человека остаётся как набрано, а `message.command = { name, file, text }` — то, что ушло агенту (в чате свёрнуто
   под сообщением). CLI оставлена команда без файла (встроенная, навык), `.toml`, текст с `!{…}` / `@{…}`, а в headless — текст
   длиннее `ARGV_PROMPT_MAX − 8000` (иначе он ушёл бы файлом, который модель читает кусками).
   Первый промпт сессии CLI = преамбула + текст; если текст начинается с `/` (слэш-команда, например `/full-task <url>`),
   то вместо этого текст + "\n\n" + подсказка лаунчера `commandHint(<имя>)` (gigacode: «твой первый шаг — загрузить команду
   инструментом skill») + "\n\n" + преамбула. Слэш-команда работает только как первое слово, а шаги преамбулы («сначала найди
   инструменты harness») без подсказки занимали место загрузки команды.
3. Нет ни одной строки stdout за `firstEventTimeoutMs` → убивается дерево процессов, сообщение `error` «Нет вывода за N с — ход остановлен.»
   с хвостом stderr, статус `error`. `session.errorKind` (при статусе `error`): `'not_started'`, пока ни один ход
   сессии не выдал событие (`session.everStarted`; только тогда UI пишет «Агент не запустился. Проверьте команду…»),
   иначе `'turn'`; в остальных случаях null. Коды выхода читаются со знаком: 4294967295 / -1 → «Процесс агента завершён
   принудительно (код -1)».
4. Выход (`phase` снова null): код != 0 без `result` → сообщение `error`, начинающееся со stderr (фатальная ошибка CLI оставляет
   stdout пустым); код 0 без единого события → `error` "exited without any output" + stderr, статус `error` (например, проверка
   идентичности GigaCode); текст stderr после успешного запуска → сообщение `system` с префиксом `⚠` (предупреждение).
   Статус возвращается в `idle`, если исполнитель (worker) уже не выставил `done`/`failed` (или пользователь не остановил его: `stopped`).
5. После хода: если это исполнитель с `autoReport`, за этот ход не было `worker_done` и очередь пуста →
   эскалация доставляется родительскому агенту (с подсказкой для агента: send_message / worker_inspect / worker_retry),
   а без родителя — пользователю; никогда — для собственного уточнения пользователя (ход после первого, все сообщения которого
   пришли от пользователя). На сессию не больше одного открытого (непрочитанного) уведомления об эскалации: повтор обновляет его `text`,
   `at` и `count`; обычный текст «Агент <KEY> закончил ход без отчёта — откройте чат, чтобы продолжить или принять
   результат» (или «…остановился с ошибкой…»), `actions: ['open', 'rework', 'accept']` (`['open']` без задачи).
   Затем, если очередь не пуста → следующий ход.
6. `stop` убивает дерево процессов (`taskkill /T /F` в Windows) и очищает очередь.
7. Текст, доставленный из другой сессии, получает префикс: `[harness] Message from <title> (<id>):\n<text>`.

Терминальные сессии: PTY (`@lydell/node-pty`) запускает `config.shell`; если задан `command`, он записывается в
оболочку после запуска. В окружении всегда есть `HARNESS_URL`, `HARNESS_TOKEN`, `HARNESS_SESSION_ID`.
Вывод идёт в кольцевой буфер + файл журнала + WS. Доставки в терминальную сессию записываются как текст + `\r`.

## Оркестрация (API для агентов) — `server/orchestration.js`

HTTP: `POST /api/agent/<tool>` с заголовками `x-harness-token`, `x-harness-session: <id сессии вызывающего>`
(может отсутствовать → вызывающий «внешний» и обрабатывается как пользователь), тело JSON = аргументы инструмента → результат JSON или
`{ error }` с 4xx. `GET /api/agent/tools` возвращает `[{ name, description, inputSchema }]` (формат MCP).
Сервер проверяет окончательные аргументы по схеме доступного инструмента перед вызовом обработчика. При ошибке схемы возвращает `code: INVALID_ARGUMENTS`, `execution: not_executed`, списки `missing` и `invalid`, а также подсказку `hint`. Stdio-мост передаёт ошибку модели в `content` с `isError: true`. Для неизвестного исхода записи мост возвращает `UNKNOWN_OUTCOME` и предлагает сверить состояние и квитанцию. Автоматический повтор после потери ответа доступен для чтения и сообщений с устойчивой квитанцией доставки.

| инструмент | аргументы | действие |
|---|---|---|
| `whoami` | – | сессия вызывающего: id, role, parentId, taskId, cwd, branch |
| `task_list` | `status?`, `ready?: boolean` | задачи (ready = todo/backlog, у которых все зависимости выполнены) |
| `task_get` | `id` | задача |
| `workspace_list` | – | рабочие области `[{ id, name, path, isGit, kind? }]`. В план можно включить зарегистрированные проекты с Git и без него. Общая и временные папки имеют отдельный `kind`. |
| `task_create` | `title`, `description?`, `deps?`, `status?`, `priority?`, `labels?`, `parent_id?`, `workspace?` (id или имя), `targets?` | новая задача (подзадача наследует targets/workspace родителя, если они не указаны) |
| `task_port` | `task_id`, `target`, `workspace_id?`, `agent?` | явный перенос проверенных коммитов вне Native Workflow. В управляемой задаче переносы запускает Harness после приёмки оригинала |
| `task_propose_targets` | ID пользовательского сообщения, репозиторий, ревизия, исходный HEAD, основная и дополнительные цели, действие с PR | предложение текущего агента. Сервер сверяет происхождение поручения, Git refs и действующую область публикации. При необходимости конкретные ветки подтверждает пользователь |
| `task_update` | `id`, `title?`, `description?`, `status?`, `priority?`, `comment?` | обновлённая задача (`comment` дописывается в журнал) |
| `worker_start` | `task_id?` или `spec` (+`title?`, `task?: true`), `agent?`, `workspace?`, `worktree?: 'current' \| 'new'`, `branch?`, `model?` | создаёт чат-сессию исполнителя (дочернюю к вызывающему), задача → `in_progress`, запускает первый ход с преамбулой исполнителя + spec. 409, если у задачи уже есть активный исполнитель или зависимости не выполнены. `spec` без `task_id` НЕ создаёт задачу на доске (если не указано `task: true` или нет вызывающей сессии): постоянный дочерний исполнитель (`taskId: null`), который отчитывается перед вызывающим; название = `title` или первая строка spec; worker_retry работает и для него. Если агент не указал размещение — выбирается автоматически: `current`, когда вызывающий работает в репозитории задачи (`caller.workspaceId` = workspace задачи), иначе `new-top-level` в workspace задачи (для не-git workspace — его папка); нет workspace → `current`. `current` запускает исполнителя там, где работает вызывающий (`caller.worktreePath || caller.cwd`), но никогда в основной рабочей копии репозитория; ЯВНЫЙ `current` с задачей (или `workspace`) в другом репозитории → 400 с советом использовать `new-top-level`. Результат содержит `placement` (`"new-top-level (auto)"`, если выбрано автоматически) |
| `worktree_peers` | – | корень рабочего дерева и работающие в нём соседи, включая независимые чаты, с задачами и резервами файлов |
| `worktree_claim` | paths: string[] | Атомарно резервирует или расширяет набор относительных путей. Пересечение в одном физическом дереве возвращает `{ok:false,kind:"physical_collision",file}`; поле `owner` видно участникам своей команды. В разных деревьях одного репозитория запрос проходит с предупреждением `path_overlap`. Отношение `common_integration` означает общий узел проверки, `common_target` и `independent_targets` — проверенные целевые ветки карточек, `unknown` — недостаточно данных. Резерв хранится в БД до завершения хода и известной фоновой записи или разрешения неизвестного исхода. |
| `worker_list` | – | дочерние сессии вызывающего со статусом/задачей/preview |
| `mcp_enable` | `server`, для назначения также `session_id` и `plan_revision` | Субагент запрашивает отложенный MCP для себя. Координатор плана может назначить разрешённый сервер своему действующему исполнителю. В режиме consult предложение попадает во входящие (`proposed`). В independent и no_questions занятый исполнитель возвращает `pending`. На безопасной границе `requested` означает настройку для следующего хода в том же чате. Соединение подтверждает CLI. При невозможности продолжить ту же сессию ответ содержит `limited` и причину. |
| `send_message` | `to`, `body`, `subtype?`, `client_op_id?` | `{accepted, target, receipt, queued}`; для группы массив `targets` с квитанцией или отказом для каждого чата. `to: 'user'` возвращает `receipt.state: 'published'` после публикации во «Входящих». |
| `ask` | `question`, `options?`, `blocking?`, `answer_authority?`; для противоречия `subtype: 'requirements_conflict'` и `expected_revision` | создаёт адресный вопрос. Для ответа используйте `answer_question` с исходными `session_id`, `question_id`, `expected_turn`. Синхронный MCP-вызов опрашивает `ask_wait` до `orchestration.askWaitMin`. Адресный ответ возвращается в текущем вызове либо в следующем ходе. |
| `worker_done` | `summary`, `status: 'done' \| 'failed'` | задача → `review` (done) / `todo` (failed) + запись в журнал; статус сессии done/failed; родитель получает доставку с summary и теперь готовыми задачами; пользователь получает уведомление |

`mcp/harness-mcp.js`: stdio MCP-сервер (JSON-RPC 2.0, строки через перевод строки), реализует `initialize`,
`tools/list` (проксируется из `GET /api/agent/tools`), `tools/call` (проксируется в `POST /api/agent/<name>`).
Читает `HARNESS_URL`, `HARNESS_TOKEN`, `HARNESS_SESSION_ID` из окружения; запасной вариант — `<repo>/data/server.json`
(`{url}`) и `<repo>/data/token`. Режим CLI: `node mcp/harness-mcp.js call <tool> '<json>'` печатает результат.

В каждую чат-сессию внедряется MCP-сервер harness (`mcpServers.harness` в settings.json или `--mcp-config`).

В Harness типы `dependency_result`, `blocking_finding`, `requirements_clarification`, `proposed_change` и `critical_error`
помечают приоритет в общей работе. Обычная переписка (`info`) и обычные отчёты сохраняют FIFO. Сервер вычисляет автора,
роль, задачу и ревизию, сохраняет исходный текст и использует существующую очередь. Квитанция сообщает состояние доставки,
включая ожидание активной команды. Повтор с тем же `client_op_id` и адресатом читает квитанцию той же операции.
Для вызова через stdio MCP мост сохраняет идентичность запроса при повторе HTTP. Новый вызов с тем же текстом остаётся отдельной операцией. Если сохранение отчёта у адресата прервалось, Harness сверяет привязку задачи и квитанцию при восстановлении. Неизвестный исход удерживается до сверки.
Групповые сообщения обходят закрытые чаты. Поздний результат исполнителя сохраняется в истории закрытого координатора
без запуска хода. Слепой ревьюер получает постановку от Harness и адресует вопросы пользователю.

`inspect_context.team` показывает владельца плана и текущие попытки его участников, включая узлы других репозиториев.
Для отправки можно передать `plan_revision` из этого результата. Владелец плана может отправлять сообщения активным узлам
группой. Повтор групповой отправки использует исходный состав адресатов, каждый новый эффект проходит повторную проверку области.

`inspect_context(include_facilities:true, workspace_id, agent, mcp_query)` показывает профили и разрешённые маршруты MCP
выбранной области. Состояние из CLI указывается только для текущего чата. Разрешение, конфигурация и фактическое наблюдение
выдаются отдельно. Опечатка в явном профиле блокирует узел до старта, а действующий план и независимые узлы сохраняются.

Прямое поручение пользователя о самостоятельности применяется в ведущем чате при принятии сообщения. Участники видят
режим ведущего во время текущего хода. `autonomy_propose` сверяет точную инструкцию, ID и ход последнего исходного сообщения;
новое сообщение или смена режима защищают от устаревшего предложения. Настройки доступа и подтверждений этим действием не меняются.

При автоматическом чтении точного источника Harness может перейти с операции ресурса на единственный доступный и уже
одобренный маршрут чтения для того же чата, если первая операция подтвердила отсутствие возможности или сетевой сбой.
Выбор конкретной операции, отказ в доступе и смена области сохраняют собственный исход.

`ask` с `requirements_conflict` проверяет текущую ревизию владельца работы (`inspect_context.workRevision`), фиксирует противоречие
и приостанавливает допуск управляемой записи и приёмку. Адресное решение пользователя возвращает постановку в подготовку.
Уже запущенная команда продолжает работу. Границы для встроенных инструментов CLI определяет также транспорт и его режим доступа.

**Исполнители и встроенные помощники.** Параллельная работа над задачами, которую должен видеть пользователь, идёт через `worker_start` (от
координатора) или `POST /api/tasks/:id/assign|start` (из UI, тот же путь в коде): каждый исполнитель — это сессия harness
со своим чатом. Встроенный инструмент `agent` GigaCode нельзя отключить, а `/full-task` опирается на него для ревью, поэтому он
разрешён для внутренних помощников (ревью, разведка); их активность показывается только для чтения (tool.progress родительского
вызова и реестр ниже). claude запускается с `--disallowedTools Task Agent`. Заранее созданных агентов нет.

Преамбулы (строятся в `orchestration.js`, добавляются перед первым промптом сессии):
- координатор (`role: 'coordinator'`): вы координируете; разбейте работу на задачи (`task_create` с deps), запускайте исполнителей
  через `worker_start`, после их запуска ЗАВЕРШИТЕ СВОЙ ХОД — harness разбудит вас с каждым отчётом исполнителя; на вопросы
  исполнителей отвечайте через `answer_question` по исходному вопросу и ходу; правила для нескольких репозиториев и нескольких целевых веток; встроенный инструмент agent — только для помощников.
- исполнитель (worker): ключ/название задачи, id сессии, родитель, cwd/ветка, base = targets[0]; делайте только эту задачу внутри cwd; оставайтесь на
  ветке; для вопросов `ask` (вызов ждёт ответа и возвращает его); завершайте через `worker_done(summary, status)`. Если не включено
  `orchestration.workerMayCommit`: НЕ делайте commit/push/merge, не создавайте PR (пулл-реквесты) и не пишите в трекер, пока задача этого не требует
  и нет явного разрешения. Учитывайте правила конкретного проекта. Резервный формат сообщения коммита — `<KEY> <summary>`.
  Исполнители конфликтов переноса могут выполнять `git cherry-pick --continue`.
- обе: `Registry dir: <registryDir>` — туда записываются встроенные субагенты-помощники (см. раздел о реестре).

### Передача исходных требований исполнителям

Обычная инженерная постановка открывает встроенный процесс Harness. Явная слеш-команда остаётся отдельной точкой входа CLI. Старый автоматический префикс `/full-task` снимается при подготовке шаблона, слова пользователя и параметры веток остаются в задании. Источники и критерии сохраняются по ID работы и ревизии. Готовность шага опирается на снимок рабочего дерева, вывод проверки и вердикт относящейся к нему попытки. Изменение снимка делает ранее выданное подтверждение непригодным для завершения.

В задаче с СА и SDD координатор сопоставляет требования источников и текущее поведение кода до правок. Однозначное техническое решение фиксируется с привязкой к коду в audit. При неподтверждённом содержательном противоречии сохраняется блокировка до ответа пользователя. Обычный Markdown, корпоративный или удалённый SDD даёт критерии разработки. OpenSpec verify обязателен для выбранного change или явного `verifyRequired`. Проверяется точное принятое дерево с соответствующими артефактами. Именованная обязательная процедура `verifyProcedure` должна быть установлена и подтверждена отдельно. Назначенный проверяющий получает точную методологию через `workflow_skill` текущей попытки и связывает факты о реализации с каждым критерием. Для процедуры чтения подходят наблюдения кода без shell-команды. Если именованная процедура отсутствует или не выполнена, задача остаётся открытой. Когда точное имя процедуры не задано и установленной процедуры нет, `openspec validate <change> --strict` подтверждает только валидацию артефактов. Успешная итоговая проверка в этом режиме требует независимых наблюдений реализации для каждого критерия и возвращает `spec-validation-and-observed-tools`.

`readIssueSnapshot` читает актуальное описание, поля, связи и источники через настроенную интеграцию OneWork. Явно обозначенные СА и SDD входят в `workflow_prepare` даже без повторного перечисления агентом. Справочные ссылки показываются отдельно с причиной. Перед подготовкой и итоговой приёмкой Harness обновляет сведения о привязанной задаче. Для удалённого документа фиксируется время фактического чтения и хеш. После перезапуска, нового уточнения или замеченного изменения старого результата инструмента недостаточно. Локальный материал остаётся привязан к проверенной папке и хешу файла.

Для документационного поручения по ссылке на одну задачу из настроенного OneWork три HTTP-входа используют тот же read-only снимок в `workflow.taskSnapshot`. Просмотр и чтение не меняют статус в трекере. Неподтверждённый ответ сервиса помечается как недоступный.

`GET /api/sessions/:id/workflow` отдаёт текущую ревизию и строки требований с результатом и ссылкой на свидетельство. Основной снимок сессии содержит только фазу, профиль, счётчики требований и причину остановки. Для обычного чата без такого процесса endpoint возвращает 404.

Для одного этапа Harness может рекомендовать несколько навыков из локальных `SKILL.md`. Назначение сопоставляется по `purpose`, `name` и `description`, а `stage`, `role` и настройки отключения ограничивают выбор. Каталог читает до 4 КиБ метаданных на файл. Установка и обновление остаются ручными.

При входе в этап Harness начинает передачу до трёх выбранных навыков с разным назначением в общем бюджете до 4 КиБ. Если GigaCode в текущем ходе объявил штатный `skill` и источник подходит для такого вызова, Harness предлагает загрузить его в том же процессе. Иначе агент получает полный текст или первую часть. Следующий ход текущего этапа или обычный `inspect_context` может продолжить передачу с сохранённого смещения либо передать текст, если штатная загрузка ещё не наблюдалась. Агент также может явно продолжить через `workflow_skill`, передав имя, этап, `nextOffset` и `digest`. Поддерживаются файлы до 64 КиБ. Указания о делегировании, рабочих деревьях и приёмке выполняются через доступные текущей роли средства Harness.

В деталях процесса `skills` сообщает источник, версию и состояние доставки. `recommended` означает рекомендацию, `excerpt` означает выдержку, `partial` означает начатую передачу полного файла, `full` означает передачу всех частей. `native-observed` фиксируется после успешного наблюдаемого результата штатного инструмента для того же навыка. Состояние доставки само по себе не является доказательством применения методологии.

В обычной делегированной работе GigaCode ответ `inspect_context` может содержать `briefSources` с ID пользовательских сообщений и числом строк. Каждый рабочий узел `submit_plan` или `revise_plan` может указать `sourceRefs: [{messageId, fromLine, toLine}]` и `hypotheses`. Нумерация строк начинается с единицы, обе границы включены. Ссылки действуют только внутри чата владельца. Сервер сверяет диапазон, ограничивает объём цитат и сохраняет SHA-256 текста. При запуске исполнитель получает проверенные строки для своей ревизии. Исходные сообщения, команды CLI и текст прямых запросов сохраняются. План без ссылок остаётся допустимым.

## HTTP API для UI (всё под `/api`, обязателен заголовок `x-harness-token`)

Весь текст, который сервер генерирует для людей, — на русском: системные сообщения и сообщения об ошибках в транскриптах, уведомления, записи журнала
задач и строки `error` в ответах 4xx/5xx (идентификаторы кода, флаги, пути и вывод git/CLI остаются как есть;
консольные логи и преамбулы/описания инструментов для агентов остаются на английском).

```
GET    /api/state                         -> { tasks, workspaces, sessions, notifications, agents: [{id,label,launcher,approvalModes,approvalMode,enabled,models,model}],
                                              defaultAgent, shell: {command, profiles}, integrations: {tasks: bool, pr: bool, tasksProblem: {error, at} | null} }
POST   /api/workspaces          {path, name?}            -> Workspace
DELETE /api/workspaces/:id
GET    /api/workspaces/:id/worktrees                     -> Worktree[]
GET    /api/projects/settings?workspaceId=<id>            -> { projects: [ProjectSettingsSummary] }
GET    /api/projects/:id/hooks                            -> { trusted: boolean, hooks: "inherit" | "off" }
PUT    /api/projects/:id/hooks {trusted?, hooks?}         -> { trusted, hooks }
POST   /api/workspaces/:id/worktrees {name, base?}       -> Worktree   (branch = name)
       Новая ветка начинается с base или с базы проекта при пустом base. HEAD выбирается явно.
       Существующая ветка открывается с её текущим коммитом. Ручное создание дерева сохраняет meta.createdFrom {ref, commit}.
DELETE /api/workspaces/:id/worktrees  {path, force?}

POST   /api/tasks               {title, description?, status?, priority?, deps?, labels?, workspaceId?, parentId?, targets?} -> Task
PATCH  /api/tasks/:id           partial Task fields (+ comment?)                                   -> Task
DELETE /api/tasks/:id
POST   /api/tasks/:id/move      {status, beforeId?: string|null}   -> Task  (DnD: put before beforeId, or at end)
POST   /api/tasks/:id/assign    {agent?, workspaceId?, cwd?, worktree?: 'current'|'new', sessionId?} -> Session
                                 (sessionId given => deliver the task to that existing session instead of creating one)
POST   /api/tasks/:id/start     {agent?, notes?} -> Session (+ jumped: true when the task already had a live worker)
                                 ("Взять в работу": default agent, worktree 'new' in task's workspace, task prompt template)
                                 A parent task (has subtasks), or a task without a workspace while ≥ 2 workspaces exist,
                                 starts a COORDINATOR instead (role 'coordinator', taskId = the task, cwd =
                                 workspaces.root, else the common parent folder of the subtasks' repos, else
                                 <dataDir>/chats/<sid>); its preamble carries a plan: the subtasks (id, key, title,
                                 workspace, deps, ready) and "worker_start({task_id, worktree: 'new'}) per ready subtask,
                                 same branch feature/<KEY> in every repo; create missing ones via workspace_list +
                                 task_create({parent_id, workspace})". The task gets in_progress/assignee/takenAt as usual.
                                 integrations.tasks.onStartTransition (transition id, default null): after a new session
                                 for an imported task, transitionTask(…, comment "Взято в работу через harness") — best
                                 effort: a failure adds a ⚠ line to the task log + an error notification, never fails.
POST   /api/tasks/:id/port      {target, workspaceId?, agent?, source?} -> запись task.ports
POST   /api/tasks/sync                                   -> { imported, updated }   (integrations.tasks)
GET    /api/tasks/:id/external                           -> { key, title, fields: {Status, Priority, …}, description, attributes, attachments, externalLinks, documentSources, links, … }
                                 (OneWork: свежий снимок, поля, источники и связанные задачи)
GET    /api/tasks/:id/transitions                        -> { current, transitions: [{ id, label }] }   (onework getIssueMeta)
POST   /api/tasks/:id/tracker-status {transition, comment?} -> Task   (onework: transition id from /transitions;
                                 "json" format: {status, comment?}); 501 when not configured

POST   /api/sessions            {kind, agent?, cwd?, workspaceId?, title?, prompt?, role?, approvalMode?, model?, command?} -> Session
PATCH  /api/sessions/:id        {title?, approvalMode?, model?, autoReport?}            -> Session
DELETE /api/sessions/:id        (stops, removes session + transcript; 409 for a CLI chat live in its terminal unless ?force=1)
GET    /api/sessions/:id/messages                         -> Message[]
POST   /api/sessions/:id/messages {text, cut?, force?}    -> { queued: boolean }   (409 for a CLI chat live in its terminal unless force)
POST   /api/sessions/:id/stop
POST   /api/sessions/:id/restart {keepContext?}           (terminal: respawn; chat: new CLI session, status idle;
                                                           keepContext: true = «Переподключить MCP» — new process, same CLI session)
GET    /api/sessions/:id/log                              -> { text }   (stderr/raw tail)
GET    /api/sessions/:id/subagents                        -> { items, problems }   (registry, read-only)
GET    /api/work-runs/:id                                 -> WorkRun

GET    /api/git/status?cwd=     -> { branch, upstream, ahead, behind, files: [{ path, x, y, status: 'M'|'A'|'D'|'R'|'?'|'U',
                                     staged: boolean (index side changed), added, removed (lines; null = binary/too big),
                                     service? }], totals: { added, removed } (non-service files), webUrl: string|null }
                                 (one `git diff HEAD --numstat`; an untracked file's lines count as added — ≤ 200 files of
                                  ≤ 1 MB; webUrl = integrations.pr.webUrlTemplate ({project} {repository} {branch}, default ""
                                  → null) for a code-host origin only)
POST   /api/git/stage           {cwd, paths | all: true} -> { ok } (точные пути; одновременно зарезервированные пути защищены)
POST   /api/git/unstage         {cwd, paths | all: true} -> { ok } (частичный или общий индекс требует выбора отдельных файлов)
POST   /api/git/discard         {cwd, paths, confirm: true} -> { ok } (400 without confirm; 409 while a chat in that worktree
                                 runs; tracked → git restore --source=HEAD --staged --worktree; untracked / just added →
                                 the file is deleted (files only, inside cwd). Feature `git-stage`.)
GET    /api/git/file-target?cwd=&path= -> { cwd, path }   (для файла из чата: корень его рабочего дерева и путь относительно корня)
GET    /api/git/diff?cwd=&path=&rev= -> { diff }   (unified; path optional = whole tree; untracked files shown as added; rev = a commit hash (7-40 hex, else 400; unknown 404): that commit's own changes, first parent for a merge)
       scope=staged показывает индекс; scope=base показывает коммиты ветки от общей истории с её базой и возвращает { diff, base }.
GET    /api/git/log?cwd=&n=     -> [{ hash, subject, author, at }]
GET    /api/git/suggest?cwd=&view=base -> { branch, base }
GET    /api/git/branches?cwd=   -> { current, branches: [{ name, remote: boolean, current: boolean, upstream: string|null,
                                     lastCommitAt: number, worktree: string|null }] }
                                 (local refs/heads + origin/* without a local twin; `worktree` = path of the worktree that
                                  has it checked out, if any — such a branch cannot be switched to here)
                                 При allRemotes=1 список содержит локальные ветки и все известные удалённые ссылки с именем
                                 remote, включая origin/develop при наличии локальной develop. Используется для выбора базы дерева.
POST   /api/git/checkout        {cwd, branch, create?: boolean, from?: string} -> { branch }
                                 (create: `git switch -c <branch> <from|HEAD>`; remote-only: `git switch --track origin/<b>`;
                                  409 when a chat session in this cwd is running or the branch is checked out in another
                                  worktree; 400 with git's message on dirty-tree conflicts; refreshes session.branch)
GET    /api/git/suggest?cwd=…[&base=…] -> { taskId, key, branch, base,
                                     commit: { title, body },        (prefill for the commit box, user edits before commit)
                                     pr: { title, body, base } }     (base обновляет шаблон и список коммитов для выбранной цели)
POST   /api/git/commit-preview  {cwd} -> {snapshot, repository, worktreeLabel, branch, requiresSelection,
                                 files:[{path, x, y, staged, worktree, source, blocked, group, ownerIds, indexStat, worktreeStat}]}
                                 repository и worktreeLabel — короткие имена репозитория и физической копии; branch — имя ветки или null при detached HEAD.
                                 group: available | reserved | artifact | unknown | conflict. ownerIds содержит подтверждённые ID сессий; запись редактора даёт [].
                                 Индекс сравнивается с HEAD, рабочий файл — с индексом. Для неизменённой стороны {added:0,removed:0}.
                                 Для бинарной, заблокированной или слишком большой дельты статистика null. x и y — символы Git porcelain.
POST   /api/git/commit-preview/diff {cwd,snapshot,path,staged} -> {diff}
                                 staged:true выбирает HEAD→индекс; false выбирает индекс→рабочую версию. Без изменений diff пустой.
                                 Только точный путь из действующего снимка. Смена содержимого, состояния владения, ветки или индекса возвращает 409.
                                 Заблокированные пути недоступны. Вывод ограничен 64 КиБ, распознаваемые секреты маскируются, управляющие символы удаляются.
                                 Для больших версий (4 МиБ) или вывода сверх лимита возвращается короткое пояснение. Рабочие версии для статистики
                                 записываются только во временное объектное хранилище, до 32 МиБ входных данных на предпросмотр.
POST   /api/git/commit          {cwd, message, snapshot?, paths?, staged?, push?, via?} -> {hash, push?} или {via:"agent", sessionId, job}
                                 snapshot привязан к физическому дереву, репозиторию, ветке, HEAD, индексным и рабочим версиям.
                                 Для каждого unknown интерфейс требует явного выбора. При requiresSelection клиент показывает незаполненный выбор и передаёт точные paths вместе со snapshot.
                                 Явный список paths поддерживается и без snapshot: сервер проверяет версии и резервирования для этого запроса.
                                 staged:true берёт только выбранные записи индекса; файл с частичной индексацией доступен в этом режиме.
                                 409 при устаревшем снимке, занятом пути или неоднозначном составе. Файлы вне выбора остаются на месте.
POST   /api/git/push            {cwd}                    -> { summary, output }  (summary: «Отправлено в origin/<b>» |
                                                             «Новая ветка <b> в origin» | «Уже в origin/<b> — нечего отправлять»; output = raw git)
POST   /api/git/pr              {cwd, title, body, base?} -> { url, existing }   (400 для PR из ветки в себя в одном репозитории,
                                      integrations.pr; 501 if disabled;
                                 existing: an OPEN PR with the same head+base already existed and is returned instead —
                                 with via "agent" too: the harness looks first and the agent gets no turn; a second call
                                 for the same repo+head+base while the first is in flight gets the first one's answer;
                                 400 with byte counts when title/body exceed integrations.pr.limits — UTF-8 BYTES)

POST   /api/git/pr/decline  { cwd, index } -> { ok: true }   (sourcecontrol decline via integrations.pr.declineTool,
                                 default "git_decline_pull_request" with {project, repository, pullRequestIndex}; feature `pr-decline`)
GET    /api/fs/search?cwd=&q=&limit=  -> [{ path, score }]   (for @-mentions: `git ls-files --cached --others --exclude-standard`
                                 (fallback: recursive walk skipping .git/node_modules), cached per cwd ~10 s, fuzzy subsequence
                                 match on the path with a bonus for basename hits; default limit 30, max 100)
GET    /api/git/pr-status?cwd=  -> { pr: { index, title, state: 'open'|'merged'|'declined', url, mergeable: boolean|null,
                                     reviewers: [{ status }], base, updatedAt } | null, error?: string }
                                 (observe-only, via integrations.pr.listTool for the current branch: OPEN first, else the
                                  most recent MERGED/DECLINED with that head; 501 when integrations.pr is disabled)
POST   /api/prs/merge|decline { workspaceId, index } -> { ok, index, result }   (feature `pr-actions`: влить / закрыть PR
                                 зарегистрированного репозитория; merge — integrations.pr.mergeTool (git_merge_pull_request), аргументы
                                 mergeArgs, по умолчанию как у decline {project, repository, pullRequestIndex} — VERIFY; кэш списка
                                 сбрасывается, PR задач перечитываются)
GET    /api/prs/detail?workspaceId&index&head&base -> { diff: { text?, error?, local?, hostError? },
                                     comments: { items?: [{ author, text, at, path, line }], error? } }
                                 (feature `pr-detail`: страница PR на экране «Пулл-реквесты». diff — integrations.pr.diffTool
                                  (git_get_pull_request_diff), comments — commentsTool (git_list_pull_request_comments), аргументы
                                  detailArgs, по умолчанию как у decline — VERIFY. Каждая часть сообщает свою ошибку. Если сервис
                                  не отдал дифф, а head/base известны — локальный `git diff base...head` (сначала origin/<ветка>,
                                  без fetch), `local: true`; head/base, начинающиеся с «-», отклоняются)
GET    /api/prs?scope=mine|tracked&refresh=1 -> { me, items: [{ workspaceId, repo, project, index, title, state, url,
                                     head, base, author, reviewers: [{ name, status }], mergeable, updatedAt, createdAt,
                                     taskId, taskKey, sessionId, byAgent }], errors: [{ repo, error }], at }
                                 (feature `prs-mine`; every registered git repository with a parseable origin, listTool
                                  { project, repository, state: 'OPEN', author: me, page: 1, limit: 100 } — a server that
                                  rejects `author` is asked without it — and the items' pr_creator/author must be me;
                                  me = integrations.pr.meTool (default git_get_user, args {}, login|username|name, cached
                                  24 h, VERIFY the args/shape); 4 repositories at a time, per-repo errors collected; a
                                  repository registered several times (worktrees, other clones, origin in another case:
                                  …/PROJ/x and …/scm/proj/x) is asked once, and each PR is one item (by its url, else
                                  repo#index, case-insensitive); the
                                  whole answer cached 3 min, refresh=1 bypasses, refreshed every integrations.pr.refreshSec
                                  while a UI client is connected. taskId/taskKey: a task of that repo whose branch (or
                                  task.worktrees branch) is the head, else whose key (externalId or id) is a token in the
                                  head name; sessionId/byAgent: the head is a worktree createdBy 'agent' (its session) or
                                  the task has an assignee. scope=tracked: every author, only heads that are task
                                  branches or worktrees of the repo.)
                                 Флаг `prs-filters`: `scope=review` — PR любых авторов, где я в reviewers (логин без учёта
                                 регистра), `scope=all` — все PR репозиториев; `state=open|merged|declined|all` (по умолчанию open)
                                 передаётся в listTool как OPEN/MERGED/DECLINED, all = три вызова, PR дедуплицируются. Кэш — на пару
                                 scope+state; фоновое обновление — только списки open, остальные по запросу.
                                 integrations.pr.enabled: true | false | "auto" (default): "auto" = on when a console MCP
                                 server named integrations.pr.server exists (and, once its tools were listed, offers
                                 `tool`); /api/settings shows `{ enabled, active }`, /api/state integrations.pr = active.
GET    /api/fs/list?cwd=&path=  -> [{ name, path, dir: boolean, size }]   (path relative to cwd; '' = root; dirs first; skips .git and node_modules)
GET    /api/fs/file?cwd=&path=  -> { path, content, size, binary, version? }   (текст до 2 МБ; version — SHA-256 исходных байтов)
PUT    /api/fs/file             { cwd, path, content, version? } -> { ok: true, version }
                                Для записи существующего файла нужна версия из GET. Изменение или удаление файла возвращает 409 { fileConflict: true }.
                                Без версии создаётся только новый файл. Проверка и запись выполняются подряд внутри сервера.
                                Внешний процесс может записать файл между проверкой и записью.
       (all fs paths are resolved against cwd and must stay inside it, else 400)

DELETE /api/sessions/:id/queue/:qid -> Session: a queued message taken back (404 once the agent got it); the session's
                                    `queue` [{ id, from, text, at, recorded? }] is what the composer lists
POST   /api/sessions/:id/queue/send  { interrupt?, targetId?, expectedTurn?, manualSend? } → Session. Без ID — вся очередь.
POST   /api/sessions/:id/attachments?name=  (raw bytes, any type, ≤10 MB) -> { path }: a file attached with the
                                    composer's «+» (the system file dialog: the browser gives bytes, never a path) or a
                                    pasted screenshot, saved as <stamp>-<name> in <dataDir>/runs/<id>/attachments (the
                                    name sanitized, never leaving the folder). Direct ACP chats use a separate sent folder
                                    for delivered files in includeDirs and ACP filesystem roots.
GET    /api/mcp/config          -> { servers: [{ name, enabled, transport, local, editable, credentials: [{key, variable?, bearer?}] }], secretsFile }
POST   /api/mcp/servers         { name, transport, url | command + args } -> { name }
PUT    /api/mcp/servers/:name   { enabled } | { transport, url | command + args } -> { enabled } | { name }
PUT    /api/mcp/secrets/:name   { key, value } | { key, source: 'env', variable, bearer? } | { key, source: 'none' } -> { saved: true }
POST   /api/mcp/servers/:name/reconnect -> состояние одного сервиса после нового initialize и tools/list
GET    /api/mcp/servers         -> [{ name, roles: ("tasks" | "pr")[], enabled, transport, ok, error?, problem?, tools: [{name, description}] }]
GET    /api/integrations/check  -> { tasks: Check, pr: Check, servers: string[] }   // флаг integrations-check
GET    /api/integrations/check?kind=tasks|pr&candidate=имя  -> { candidate: Check }
       // Проверка доступного подключения до смены назначения. Только список инструментов выбранного сервера,
       // без вызова бизнес-операций или сохранения настроек. Для PR проверяет и listTool, если он задан.
POST   /api/checks/run { workspaceId, command } -> { ok, code, output, ms, timedOut }   // флаг checks: «Проверить сейчас» в папке проекта
POST   /api/sessions/:id/revive  -> Session   // флаг revive: «Повторить» — продолжить оборвавшийся чат сейчас (409, если он работает)
POST   /api/fs/pick-folder { title?, initial? } -> { path | null }   // флаг pick-folder: системное окно выбора папки на этой машине; null — отмена
       // Check = { server, found, ok, missing: string[], error? }: найден ли MCP-сервер трекера / PR (конфиг харнесса или
       // ~/.gigacode/settings.json агента), отвечает ли, есть ли у него инструменты, которые вызывает харнесс
       // (tasks.tools.find/get, pr.tool). Сервер меняется в PUT /api/settings: integrations.tasks.server / integrations.pr.server.
                                    (only the servers the harness calls: integrations.tasks/pr.server and its own
                                    config.mcpServers — servers that come only from mcpServersFrom are not started)
GET    /api/mcp/config          -> { secrets: { path, source, exists, names, writable }, serversFrom: { path, names, error },
                                     custom: [{ name, enabled, transport, url, command, args, headers, env, fromFile? }] }
PUT    /api/mcp/secrets/:name   { value } -> { name, names }: writes one secret into the secrets file (400 on a bad name,
                                    an empty value or broken JSON — that file is never overwritten)
DELETE /api/mcp/secrets/:name   -> { names }
POST   /api/mcp/check           { name, transport?, url?, command?, args?, timeoutMs? } -> { name, ok: true, tools }
                                    (a server as typed in the form, not necessarily saved: initialize + tools/list)

GET    /api/settings            -> { agents: { <id>: { approvalMode, approvalModes, approvalModeLabels, model, models,
                                     modelGrades: { default?, fast?, strong?, review?, explore? }, modelGradeFallbacks, allowedGrades, taskPromptTemplate,
                                     taskPromptPresets, freePromptTemplate, firstEventTimeoutMs, enabled } },
                                     defaultAgent, git: {...}, tasks: { refreshSec }, user: { setupDone: boolean },
                                     mcpDisabled: string[], mcpServers: [{ name, enabled, transport, url, command, args,
                                                     headers, env, fromFile? }], mcpSecretNames: string[],
                                     integrations: { tasks: { enabled, space, urlTemplate, statusMap, closedStatuses },
                                                     pr: { enabled, limits } } }
                                 Model entries everywhere (config, /api/state agents[].models, /api/settings) are objects
                                 `{ id, label?, context?, description? }` (a plain string in config is normalized to {id}).
                                 `user.setupDone` — первичная настройка пройдена или пропущена (GET/PUT); `agents.<id>.freePromptTemplate`
                                 редактируется (null или строка с `{text}`): промпт для предложения вместо задачи на «Главной».
GET    /api/agents/:id/workflow-tools  -> { resources: { explore, propose, continue, update, apply, verify, validate }, scopeLabel }
                                    validate — дополнительная процедура. Отсутствие её файла не снижает доступность шести основных этапов.
                                    Параметр catalog=1 добавляет catalog — найденные файлы по виду, имени и этапу. Каталог включает ручные команды. Список resources сохраняет прежний приоритет одного ресурса на этап.
                                    Для sessionId выбранного агента catalog=1 также возвращает facilities: объявленные события hooks, наблюдавшиеся в этом чате команды и состояние MCP. Регистрация обработчика не подтверждает его запуск. Тела команд, URL серверов и значения переменных окружения в эту проекцию не входят.
                                    Флаг workflow-tools. Ресурс — { kind: 'skill'|'command', name, file } или null.
                                    Область выбирается в порядке sessionId, cwd, workspaceId. cwd — абсолютный локальный
                                    путь зарегистрированной папки или её связанного дерева. Без области видны только
                                    источники агента и пользователя. Ответ содержит метаданные, CLI и MCP не запускаются.
GET    /api/agents/:id/access-rules → { state: "ok", allow, ask, deny, exclude } либо { state: "missing" | "unreadable" | "unsupported" }
                                    Флаг agent-access-rules. Только файл пользовательских настроек GigaCode, без запуска CLI.
                                    permissions.allow, permissions.ask, permissions.deny, tools.exclude — только явные массивы.
                                    Для каждого поля null означает отсутствие данных или неизвестный формат.
                                    { entries: string[], hidden: number } содержит уникальные безопасные названия и число скрытых записей.
                                    Аргументы, прочие настройки и содержимое секретов не выдаются. Это не расчёт прав текущей сессии.
GET    /api/agents/:id/info     -> { id, resolved: { ok, found, command?, node?, entry?, identity: boolean, error? },
                                     connection: { probe, transports }, auth,
                                     seen: { models: string[], slashCommands: string[], mcpServers: [{name, status}],
                                             agents: string[], version: string|null, at: number } | null,
                                     userCommands: string[] }
                                 (`userCommands` — имена собственных слэш-команд пользователя (`<commandsDir>/<name>.md|.toml`) и навыков
                                  (`<skillsDir>/<name>/SKILL.md`); собственные команды/навыки harness (`full-task-harness`,
                                  `harness-orchestration`) не входят; их предлагает первичная настройка)
                                 (`seen` is captured from the last `system/init` event of any session of that agent and
                                  persisted in db.agentMeta; `resolved` = launcher resolution like --print-config, no spawn)
POST   /api/agents/:id/connection { command?: string|null, save?: boolean }
                                 -> { resolved, probe, saved, info? }
                                 Для GigaCode запускает только CLI с --version. При save меняет путь после успешной проверки.
PUT    /api/settings            same shape (partial) -> saved into harness.config.local.json (never secrets; approvalMode validated)
                                 modelGrades, modelGradeFallbacks и allowedGrades хранятся в agents.<id>.settings.agents.
                                 Без allowedGrades возвращаются уровни с основными или резервными назначениями.
                                 Явный [] запрещает все уровни. Модель основного чата сама по себе прав исполнителям не даёт.
                                 В обычном чате GigaCode выбор основной модели профиля, совпадающей с основной моделью
                                 разрешённого уровня default, сохраняет его настроенную последовательность резервов.
                                 Прочие явно выбранные модели остаются закреплёнными.
POST   /api/notifications/:id/read
POST   /api/notifications/read-all
```

Ошибки: `{ error: string }` с 4xx/5xx. 404 для неизвестных id, 409 для блокировок/конфликтов, 501 для отключённых интеграций.

### Управление фоновым Runtime

Один процесс Node обслуживает каталог данных независимо от числа окон. `scripts/background.js`
запускает его с отдельным журналом `harness.log`. Перед присоединением клиент проверяет адрес
loopback, PID и одноразовый challenge в `GET /api/health`. Ответ подписан HMAC по challenge,
PID, идентификатору запуска, каталогу и URL. Готовность к присоединению обозначена `ready: true`.

Для маршрутов ниже нужен локальный запрос с `x-harness-token` владельца. Токен попытки агента
получает 401. Каждый POST принимает `{instanceId}` из статуса. Если сервер сменился, он вернёт 409.

После перезапуска на том же адресе Electron проверяет подпись и каталог данных нового экземпляра. Для команды закрытия проверка начинается при первом нажатии на закрытие окна. Если сервер сменился во время выбора действия, старое подтверждение на него не переносится. Повторно допускается только запрос статуса. Неподтверждённому экземпляру команда завершения не передаётся.

| Метод и путь | Поведение |
|---|---|
| GET `/api/runtime/status` | Возвращает `pid, instanceId, dataDir, url, mode, active, queued, unknown, blockedReason, attention`. С `?notifications=1` добавляет до 50 уведомлений, начиная с последних. |
| POST `/api/runtime/pause`, `/api/runtime/resume` | Сохраняет настройку допуска в базе. Фоновые запуски и проверки ждут, текущие ходы продолжаются. Локальная ручная отправка может запустить свой ход. Resume пробуждает общую очередь. |
| POST `/api/runtime/drain` | Завершает принятую работу. Зависимые ходы агентов, очередь, ответы на вопросы и разрешения могут продолжаться. Новая самостоятельная задача получает 409. Незавершённый план, очередь, ожидание человека, восстановление и неопределённый результат видны через `blockedReason`. Когда работа закончена, Runtime сохраняет состояние и закрывается. |
| POST `/api/runtime/cancel-drain` | Отменяет ожидание и возвращает режим допуска, действовавший до drain. Вне режима drain возвращает 409. |
| POST `/api/runtime/shutdown` | При активной работе возвращает 409. Для явного «остановить и выйти» нужны `stopActive: true, confirmed: true`. Runtime приостанавливает новые ходы, вызывает штатный Stop активных чатов и ждёт окончания операций. При выходе сохраняются очереди, транскрипты и записи, требующие сверки. |

`mode` принимает `running`, `paused`, `draining` или `shutting_down`. `active` учитывает
ходы, открытые терминалы, проверки, выполняющиеся изменяющие запросы и активные квитанции интеграций. `queued`
считает сообщения в очередях, `unknown` — сессии и внешние операции, требующие сверки.
`attention` — число непрочитанных уведомлений. Восстановление ранее прерванной работы учитывает
настройку `recovery.autoResume`.

## WebSocket `/ws?token=...`

Сервер → клиент (JSON в каждом кадре):
```
{ t: 'task', task }            { t: 'task.del', id }
{ t: 'session', session }      { t: 'session.del', id }
{ t: 'msg', sessionId, msg }   (upsert by msg.id)
{ t: 'notify', n }             (upsert by n.id)
{ t: 'workspaces', workspaces }
{ t: 'term', id, data }        (only to sockets attached to that terminal)
{ t: 'term.replay', id, data } (full buffer, sent on attach)
{ t: 'subagents', sessionId, items }   (registry rows, while the session runs, on change)
```
Клиент → сервер: `{ t: 'term.attach', id }`, `{ t: 'term.detach', id }`, `{ t: 'term.in', id, data }`,
`{ t: 'term.resize', id, cols, rows }`.

## Ветки, коммиты, PR: именование и предзаполнение

Конфигурация (раздел `git`):
```jsonc
"git": {
  "defaultBase": "develop",
  "branchTemplate": "feature/{key}",            // auto-created branches (worker_start/assign with worktree "new")
  "portBranchTemplate": "{branch}-{targetSlug}",   // feature/PROJ-14822-rel154 for release/1.54.0
  "commitTitleTemplate": "{key} {title}",        // team convention: key, space, summary (no colon, no feat:/fix:)
  "prTitleTemplate": "{key} {title}"
},
"tasks": {
  "promptTemplate": "{key}: {title}\n\n{description}\n\nСсылка: {taskUrl}{notes}"
  // per agent override: agents.<id>.taskPromptTemplate (gigacode: "/full-task {taskUrl}{notes}"); see "Prompt templates"
}
```
- Ключ задачи `{key}` = `externalId` КОРНЕВОЙ задачи (поднимаясь по parentId), если она пришла из трекера (например,
  `JIRA-1234`, префикс пространства берётся из трекера), иначе локальный id корня (`T-12`). Подзадачи используют
  ключ корня, поэтому одно и то же имя ветки `feature/JIRA-1234` применяется в каждом репозитории микросервисов.
  Имена веток очищаются (`[^A-Za-z0-9._/-]` → `-`); если ветка в этом репозитории уже существует (и это не
  собственная ветка этой задачи), добавляется суффикс `-2`, `-3`…. Каталоги рабочего дерева (worktree) остаются короткими (MAX_PATH):
  `<repoParent>/<repoName>-worktrees/<KEY>` для рабочих деревьев задач, `…/<хвост ветки>` в остальных случаях (суффикс -2…, если занято).
  `{targetSlug}`: `release/x.y.z` → `rel<x><y>` (release/1.54.0 → rel154), всё остальное → очищенная целевая ветка.
- Новое рабочее дерево для задачи: `git worktree add -b <branch> <dir> <start>`, где `<start>` = `targets[0]`, если
  она есть локально, иначе `origin/<targets[0]>`, иначе HEAD. `task.branch` сохраняется.
- Первый промпт исполнителя = преамбула исполнителя + промпт задачи, построенный из `agents.<id>.taskPromptTemplate` ??
  `tasks.promptTemplate`.

### Несколько целевых веток (хотфикс в release + develop)

Работа выполняется в рабочей ветке задачи от `targets[0]`. При создании нового дерева от основной цели Harness фиксирует исходный
коммит (`anchor`). Коммиты, выполненные через `POST /api/git/commit` с `via: "harness"` в этом дереве, получают подтверждение
по точному SHA и его родителю. Манифест хранит репозиторий, исходную ветку, основание, HEAD, отпечаток снимка и упорядоченные SHA задачи.
Если проверенный результат в исходном дереве задачи содержит незакоммиченные правки, Harness фиксирует только файлы этого
снимка во временном индексе и обновляет рабочую ветку при совпадении ожидаемого HEAD. Служебные файлы в обычном индексе
сохраняются. Обязательная нативная проверка после фиксации проходит уже на записанном SHA.

Перенос запускается через `POST /api/tasks/:id/port {target, workspaceId?, agent?, source?}` или `task_port({task_id, target, workspace_id?, agent?})`.
Пользователь может подтвердить коммиты, созданные другим способом, после проверки каждого патча через `git show <sha>`. Передайте
`source: {anchor, head, commits: [<sha>, ...]}` c полными SHA в порядке от старого к новому. `head` должен совпадать с текущим HEAD чистого
исходного дерева, `anchor` должен принадлежать основной цели. Если в линейной истории есть посторонние коммиты, оставьте в списке только
проверенные коммиты задачи. При merge, переписанной или разошедшейся истории перенос останавливается с указанием коммита или основания.
Для восстановления после переписывания создайте в исходном дереве новую ветку от сохранённого HEAD, внесите нужные правки обычными
коммитами и передайте её имя в `source.branch`. Новый список SHA должен начинаться с прежнего подтверждённого списка.

Для каждой цели Harness фиксирует актуальный коммит базы в origin или локальной ветке, если целевая ветка существует только локально.
В отдельном рабочем дереве Harness применяет именно манифест через `git cherry-pick -x` и записывает соответствия `mapping: [{source, picked}]`.
`picked: null` означает, что патч уже присутствовал. Журнал в `task.ports` привязан к репозиторию, цели и отпечатку манифеста.
Повтор с тем же манифестом продолжает прерванный перенос или возвращает подтверждённый результат. Новые проверенные коммиты дополняют
существующую ветку переноса, пока её HEAD и база совпадают с журналом. При конфликте исполнитель исправляет и индексирует только
конфликтные пути, затем вызывает `worker_done`. Harness проверяет индекс, фиксирует разрешение и продолжает перенос.

Если после успешного переноса проверка выявила ошибку, назначение на адаптацию относится к конкретной записи цели и её HEAD. Исполнитель возвращает `worker_done` с выданным `repairId` и классификацией `repairScope`. Для `target` перепроверяется изменённая цель, для `source` общий дефект возвращается владельцу оригинала. Сбой окружения фиксируется как `infrastructure`. Когда политика допускает проверку через агента, свидетельства должны относиться к назначенной проверяющей сессии, попытке и снимку.

`status: "clean"` подтверждает перенос на точный `head`. В обычной работе Harness использует этот же перенос после проверки оригинала,
требуемого ревью и фиксации манифеста. В `task.ports` есть также запись основной цели (`primary: true`). Для каждой цели `check`
сохраняет команду, исход выполнения и проверенный HEAD. Если команды нет, настройте «Проверку перед готово» для проекта и нажмите
«Повторить проверки» (`POST /api/tasks/:id/target-checks`).

После успешных проверок Harness отправляет проверенные SHA и создаёт отдельные PR только для подтверждённых `publishTargets`.
`task.ports[].pull` сохраняет ссылку, репозиторий, head, base и подтверждённое состояние. При неизвестном исходе Harness сверяет
сохранённый PR через SourceControl (`POST /api/tasks/:id/target-pr-status {cwd, base}`), без повторного создания или автоматического слияния.
Для перехода в «Готово» нужны актуальные проверки всех целей и подтверждённые запрошенные PR. Новый исходный коммит требует
повторной приёмки оригинала и проверки целей на новых HEAD.

### Несколько репозиториев (микросервисы)

Одна задача = один репозиторий (`workspaceId`). Спецификация, затрагивающая несколько репозиториев, становится родительской задачей с одной подзадачей на репозиторий
(`parentId`, собственный `workspaceId`, наследует `targets` и ключ). Координаторы видят репозитории через инструмент `workspace_list` и
создают подзадачи через `task_create({ parent_id, workspace, ... })`; `worker_start` запускает исполнителя в репозитории
подзадачи (`worktree: 'new'` → ветка `feature/<key>` в этом репозитории). Статусом родительской задачи управляют
координатор/пользователь; доска показывает прогресс подзадач (выполнено/всего).
- К какой задаче относится cwd: задача сессии (сессий), у которых cwd совпадает с ним, иначе задача, ключ которой встречается в
  имени текущей ветки, иначе никакая (`taskId: null`, `key: null`; тогда шаблоны используют имя ветки / первый
  изменённый файл).
- `commit.title` = `commitTitleTemplate`; `commit.body` = последний summary `worker_done` для этой задачи (если есть) +
  маркированный список изменённых файлов. `pr.title` = `prTitleTemplate`; `pr.body` = фрагмент описания задачи + внешний URL +
  `Target: <base>` + последний summary исполнителя + `git log <base>..HEAD --oneline` маркированным списком; `base` = целевая ветка переноса, когда cwd —
  рабочее дерево переноса, иначе `targets[0]`. Предложения заголовка/тела PR обрезаются до `integrations.pr.limits` (UTF-8 байты, по
  границе кодовой точки, с «…»); сам вызов создания никогда не обрезает (вместо этого 400 с числом байтов).
- Преамбула исполнителя сообщает агентам формат коммита `<KEY> <summary>` и что исполнитель остаётся на своей ветке.

## Лаунчер GigaCode: известные факты с целевой машины (не «упрощать»)

Авторитетные подробности: `docs/GIGACODE-FACTS.md`; фикстуры: `test/fixtures/gigacode.*`.
- Установка: `ROOT\bin\gigacode.cmd` (шим, `agents.gigacode.command` по умолчанию), `ROOT\runtime\node\node.exe` (встроенный Node —
  системный Node не должен запускать cli-entry), `ROOT\lib\cli-entry.js`. Шим задаёт `ROOT=%~dp0..`.
- Разрешение (до создания чего-либо ещё, например рабочего дерева): явные `agents.gigacode.node` + `cliEntry` (оба или
  ни одного, оба должны существовать) → разбор из шима (`set "ROOT=…"` + строка вызова в кавычках, `%~dp0`/`%ROOT%` раскрываются) →
  `<shimDir>/../runtime/node/node.exe` + `<shimDir>/../lib/cli-entry.js` → то же под `<shimDir>` → понятная ошибка.
  Сам `.cmd` никогда не запускается (нет честных кодов выхода). Никогда не переключаться на другой лаунчер или на системный node.
- argv: `[--max-old-space-size=6144, cli-entry.js, (--resume <id>)?, -p, <prompt>, --approval-mode, <mode>, --output-format, stream-json, (--model <m>)?]`.
- Окружение (задаётся только runner): `GIGACODE_SYSTEM_SETTINGS_PATH`, `GIGACODE_PACKAGE_IDENTITY` (64 hex из
  `set "GIGACODE_PACKAGE_IDENTITY=…"` шима; нет → сразу ошибка), `GIGACODE_PACKAGE_LAUNCHER` (путь к шиму),
  `MCP_SECRET_<NAME>` для каждого секрета, `HARNESS_URL`, `HARNESS_TOKEN`, `HARNESS_SESSION_ID`; у субагента харнесса ещё
  `HARNESS_AGENT_TYPE` (его профиль — то же, что `agent_type` встроенного субагента), `HARNESS_PARENT_SESSION_ID` и
  `HARNESS_PARENT_CLI_SESSION_ID` (`session_id` родителя в его хуках): `SubagentStart`/`SubagentStop` GigaCode шлёт только
  для своего встроенного `agent`, а субагент харнесса — отдельный процесс CLI, и его хуки (метрики) узнают себя по ним. Без окружения identity
  CLI пишет только в stderr и завершается с кодом 0 → сообщается как «exited without any output».
- Настройки сессии `<dataDir>/runs/<sid>/settings.json` (UTF-8, один и тот же путь на каждом ходе, удаляется вместе с сессией):
  `{ "chatRecording": true, "mcpServers": { harness, ...agentMcpServers } }` (форк: `agents.modelGrades`/`allowedGrades`
  сюда никогда не попадают — CLI сверяет эти id с собственным каталогом и падает с кодом 1 при расхождении; уровни —
  собственная таблица harness, `server/models.js`). ACP: модель ставится через `session/set_model` из каталога, который
  возвращает `session/new`, а не через argv `--model`.
  Никогда `permissions`. Серверы пользователя из `~/.gigacode/settings.json` в файл запуска **не копируются**: CLI сливает их
  сам (подтверждено), а файл запуска — системные настройки, они выше `.gigacode/settings.json` рабочей папки, и копия
  перебила бы настройки проекта. В файл идут только `harness` и серверы, которые харнес добавил или изменил
  (`config.mcpServers`; `agentMcpServersFor(config, { cliReadsFile })`). Списки `mcp.excluded` и `tools.exclude`, которые
  пишет харнес, включают списки пользователя и рабочей папки, а не заменяют их. Итог: запуск из харнесса видит те же
  серверы, хуки и исключения, что CLI в терминале в той же папке. Ошибка записи → error, и рабочее дерево, созданное для
  этого запуска, удаляется.
- Режимы подтверждения `plan | default | auto-edit | auto` (проверяются). Для возобновления нужны `chatRecording`, тот же cwd, путь к
  настройкам и лаунчер (смена лаунчера отвергается).
- Поток: стиль Qwen-Code / Claude; холодный старт (`system/init`) может занимать 30–60 с → `firstEventTimeoutMs` 120000 и
  `session.phase: 'starting'` для UI. Фатальные ошибки: пустой stdout + код 1 + stderr. Предупреждения: stderr при коде 0.
- Команда задачи: `taskPromptTemplate: "/full-task {taskUrl}{notes}"` — слэш-команды работают только как первое слово.

### Шаблоны промптов
Один проход с заменяющей ФУНКЦИЕЙ (текст задачи может содержать `$&`, `$'`, `$$`); подставленный текст больше не раскрывается;
неизвестные `{плейсхолдеры}` остаются как есть; шаблон задачи без единого из `{taskUrl} {key} {id} {description}`
считается ошибкой конфигурации (агент запустился бы без задачи); пустые notes допустимы.
Переменные: `{key} {id} {title} {description} {url} {taskUrl} {targets} {branch} {repo} {notes} {runId} {registryDir}
{settingsPath} {approvalMode}`. `{taskUrl}` = `externalUrl` (из `integrations.tasks.urlTemplate`) или ключ, если
его нет. `{notes}` = `" " + notes`, когда пользователь ввёл заметки при запуске, иначе `""`.
`{runId}` = id сессии, `{registryDir}` = `<dataDir>/runs/<sid>/registry`.

### Надёжность запусков
- Остановка = `taskkill /PID <pid> /T /F` (массив argv, только наш собственный pid), и сессия сразу становится `stopped`;
  запоздалый `exit` никогда не перезаписывает `stopped`. Следующее сообщение возобновляет работу как обычно.
- `POST /api/tasks/:id/start` для задачи, у которой уже есть живой исполнитель, возвращает эту сессию с `jumped: true`
  (ни второго процесса, ни второго рабочего дерева). Одновременные запуски одной задачи → один процесс.
- stdout: построчный буфер с лимитом (строки > 8 МБ обрезаются с маркером); не-JSON строки НЕ отбрасываются:
  идущие подряд показываются в ленте как одно сообщение `system` (моноширинное). stderr → `runs/<sid>/stderr.log`; его хвост
  попадает в сообщение об ошибке, когда процесс умирает до первого события.
- Счётчики `session.tokensIn` и `session.tokensOut` накапливают известный расход по ходам. В headless источником служит `result.usage` или `result.stats`. Для ACP приоритет у итогового `session/prompt.usage`. Если итог отсутствует, учитываются последние замеры отдельных шагов, разделённых результатами инструментов. Повторные замеры внутри шага заменяют предыдущий. Попадания в кеш отдельно не прибавляются. Кольцо контекста остаётся на последнем замере шага.
- Внутри одного хода запросы ACP к модели и команды сжатия учитываются отдельно. Итог последнего запроса не заменяет расход предыдущих запросов до сжатия. Кэш читается из `cachedReadTokens` или `cacheReadTokens`. В сумму с известным кэшем попадают только замеры с явным целым значением от нуля до размера входа. На каждый день из `cacheInput` вычитается `cacheRead` для получения подтверждённого входа без кэша. Остаток входа относится к данным без разбивки. Старые дни не пересчитываются по последнему размеру контекста.
- При обрыве запроса ACP внутреннее событие `token_usage` сохраняет доступную часть расхода без подтверждения результата работы. Метки `session.tokenUsagePartial` и `tokenDays[day].partial` указывают на неполную статистику. Загрузка прошлой сессии не добавляет расход повторно.
- В `/api/state` и кадрах `session` активный ход получает `liveTokenDays` по локальным суткам. Повторный замер шага заменяет предыдущий. При отсутствии основных замеров берётся только последний дополнительный замер ACP. После получения итога предварительная сумма исчезает в том же обновлении, в котором меняются подтверждённые счётчики. Предварительные числа не сохраняются в БД и не включают предупреждение о пороге.
- `session.tokenDays` хранит суммы `{ input, output, partial?, cacheInput?, cacheRead? }` по местным датам `YYYY-MM-DD`. При записи новой даты исключаются записи старше семи календарных дней. Время начала учёта `tokenTrackingSince` хранится в миллисекундах Unix. Существующие недатированные суммы не распределяются по дате последней активности. Если весь чат создан в периоде, его общий расход относится к этому периоду.
- Порог в клиенте применяется к выбранному периоду и области. Ключ `harness.tokenWarning` сохранён для всех чатов за всё время. Остальные ключи содержат период, вид области и для отдельных проектов и чатов их ID.
- `tool.liveOutput` содержит до 16 384 последних символов промежуточного снимка работающей команды ACP. Событие `tool_progress` не меняет статус, не подтверждает результат и не служит доказательством проверки. Финальный ответ заменяет снимок. Событие `systemInfo: 'auto-permission'` с `autoPermissionToolId` сохраняется в истории. Интерфейс объединяет его с подтверждённым `tool.autoApproved` того же хода.
- Эксплуатация: один harness на `dataDir` (живой pid в `<dataDir>/server.json`, не наш → отказ запускаться); занятый порт →
  ошибка с названием порта и `netstat -ano | findstr :<port>`; папки `*.stale-*` в `data/` и корнях рабочих деревьев
  удаляются при старте (по возможности); папки удаляются сначала переименованием в `<dir>.stale-<ts>` (файлы удерживаются антивирусом/индексатором).
- Чат без репозитория: cwd = `<dataDir>/chats/<sid>` (создаётся, переживает перезапуски), без рабочего дерева.
- Рабочие деревья: рабочее дерево задачи в этом репозитории переиспользуется, если существует; удаление = `git worktree remove --force` +
  `git worktree prune --expire now`, затем каталог: в Windows сначала переименование в `.stale-<ts>`, затем
  `fs.rm(..., { recursive, force, maxRetries })`.
- Запуск: сессии, оставшиеся `running`, становятся `idle` с системным сообщением («harness restarted, the turn was interrupted;
  send a message to continue — context is kept by --resume»); потерянные блокировки снимаются.

## Работа с `/full-task` (команда задачи пользователя сама является оркестратором)

`/full-task` (см. `docs/GIGACODE-FACTS.md` §4) классифицирует задачу, работает в `..\<repo>-worktrees\<task-id>`, никогда не коммитит,
запускает субагентов-реализаторов и ревьюеров с перекрёстным ревью по разным моделям и пишет журнал + файлы вердиктов. harness подстраивается:
- Преамбула исполнителя для задачи, запущенной в рабочем дереве harness, добавляет: «Ты уже в рабочем дереве задачи `<cwd>` (ветка
  `<branch>`) — это и есть worktree задачи; не создавай другой. Коммиты/пуш/PR/трекер — только пользователь из UI.
  После финального сообщения твоей команды вызови worker_done с тем же текстом.» (поле сессии `inWorktree: true`: исполнитель
  запущен в связанном рабочем дереве; фраза про коммиты опускается при `orchestration.workerMayCommit`.)
- Просмотр SDD-артефактов: `GET /api/sdd?cwd=&sessionId=` → `{ plans: [{ name, dir, modifiedAt, progress: { raw, items: [{ title, status }], total, done },
  verdicts: [{ n, file, status: 'PASS'|'FAIL'|'ESCALATION_REQUIRED'|'INDEPENDENT_VERIFICATION_REQUIRED'|null,
  filesChanged: string[], commands: [{ cmd, result }], openQuestions, implementerModel, reviewerModel, secondReviewModel,
  notes, raw }] }] }` из `<cwd>/.superpowers/sdd/*/progress.md` и `verdicts/task-*.md` (терпимый разбор блока
  `key: value` и элементов списка; неразобранное → только `raw`). С `sessionId` — только планы этой сессии: название плана
  содержит ключ её задачи, либо файлы прогресса/вердиктов плана изменились после `createdAt` сессии (старый журнал
  другого запуска в корне проектов не показывается); без него — все планы (кнопка панели «показать все»). Статус элемента
  берётся только из явного маркера (`[x]`/`[ ]`/`[~]`, ✅/❌/⏳, `status: DONE|PASS|FAIL|…`); `done` — это
  число выполненных элементов, либо null, если ни у одного элемента нет маркера (`total` = число элементов; тогда UI не показывает дробь).
  Пока сессия работает, сервер опрашивает (раз в 3 с) и при изменении рассылает `{ t: 'sdd', cwd, sessionId, plans }` (планы
  этой сессии).
- `git.excludeFromCommit` (по умолчанию `[".superpowers/", ".gigacode/tmp/", "*.class", "*.log"]`; `dir/` — папка от корня репозитория,
  `*.ext` — такие файлы в любой папке: сборка и логи агента в рабочем дереве): `GET /api/git/status` помечает подходящие файлы `service: true`;
  commit-all и предлагаемый список файлов их пропускают (pathspec `:(top,exclude)<pattern>`, поэтому ранее добавленные в индекс файлы тоже
  пропускаются); явные `paths` их отбрасывают (400, если остались только служебные файлы); harness их никогда не отправляет.
- Проверка ссылок на модели: `GET /api/agents/:id/info` добавляет `modelRefs: [{ file, model, available }]` из
  `agents.<id>.modelRefsScan` (по умолчанию для gigacode `["~/.gigacode/agents/*.md", "~/.gigacode/commands/*.md"]`; frontmatter
  `model:` и токены, похожие на id моделей по именованию каталога), `available` — по обнаруженному каталогу
  (сравнение по префиксу допускает суффикс `-262k`). Только чтение; harness никогда не правит эти файлы.
- Названия чатов: чат, созданный без `title` (`session.autoTitle`), берёт первую строку первого сообщения пользователя
  (≤ 60 символов, ведущий `/` отбрасывается: «/full-task PROJ-1» → «full-task PROJ-1»); PATCH с title это прекращает.
- `GET /api/tasks/:id/rework-preview?notes=&agent=` → `{ text, agent, sessionId }`: именно то сообщение, которое доработка
  отправила бы сейчас (её исполнителю или исполнителю, которого она запустила бы), так что предпросмотр в UI равен отправленному тексту.
- Доработка (форма FOLLOW_UP пользователя `/full-task <url> Задача готова, но нужны правки: <text>`):
  `POST /api/tasks/:id/rework { notes, agent? }` (флаг `rework`). Промпт = `agents.<id>.reworkPromptTemplate` (gigacode
  `"/full-task {taskUrl} Задача готова, но нужны правки: {notes}"`, общий по умолчанию `"{key} {title}: нужны правки: {notes}"`;
  `{notes}` — текст как введён, отрисовка за один проход; задаётся в /api/settings, должен содержать `{notes}`; значение по умолчанию
  лаунчера gigacode — форма /full-task даже без значения в конфиге). `/api/settings` → `agents.<id>.reworkPromptPresets`:
  сначала действующее значение по умолчанию, затем `agents.<id>.reworkPromptPresets` из конфига, затем общий шаблон
  (без дублей); PUT принимает `reworkPromptPresets` (строки с `{notes}`). Адресат: неархивный
  исполнитель задачи (`assigneeSessionId`) → доставляется (в очередь, если он работает; `--resume` продолжает сессию
  CLI); нет такого → новый исполнитель в существующем рабочем дереве задачи (или заново извлечённой ветке задачи, но никогда не новая ветка)
  с промптом доработки вместо промпта задачи; никогда не запускалась (нет ветки) → 409. Эффекты: статус → in_progress
  (при `board.moveSyncsTracker` обычная синхронизация перемещения), запись в журнале «Доработка: <notes>», без уведомления. Возвращает сессию.
- «Повторить ревью»: `POST /api/tasks/:id/review` (флаг `review-retry`) — ревью силами harness ещё раз для исполнителя задачи
  (`review.workerSessionId`, иначе `assigneeSessionId`). Нужен активный чат исполнителя, повтор во время ревью возвращает 409.
  Для старого процесса также нужен `orchestration.reviewMode: "harness"`; после `review_stopped` повторяется тот же раунд.
  Native-процесс использует собственные требования к ревью и заменяет остановленного ревьюера новой сессией.
  Команда или навык в чате исполнителя может запросить независимую проверку через `workflow_begin_verify({ reviewOnly: true })`.
  Один принятый раунд применяется при совпадении политики, критериев, ревизии и снимка дерева. Финальная верификация выполняется отдельно.

## Субагенты как чаты

### Уровень 1 — виртуальные чаты только для чтения из потока (работает с неизменным `/full-task`)
Каждый вызов встроенного субагента (`agent` / `fork` tool_use в основном потоке) становится **виртуальной сессией**:
`{ id: '<parentSid>~<toolUseId>', kind: 'chat', virtual: true, parentId: <parentSid>, role: 'subagent', agent,
title: '<subagent_type> · <model|grade>', status: running|done|failed, model, cwd: parent's }` — сохраняется так же, как сессии,
перечисляется в `/api/state`, во вложении под родителем в UI. Её транскрипт строится из событий с
`parent_tool_use_id === toolUseId` (текст, вызовы/результаты инструментов — те же формы Message) плюс промпт вызова как
первое сообщение `user` и tool_result как финальное сообщение ассистента; `GET /api/sessions/<virtualId>/messages` работает,
для неё отправляются WS-события `msg`. `POST …/messages` в виртуальную сессию → 409 «внутренний субагент — писать можно
только в родительский чат». Карточка инструмента родителя хранит ссылку на неё (`tool.subSessionId`).

**Фоновый встроенный субагент** (`run_in_background: true` у того же `agent`) — особый случай: вызов отвечает сразу
(«Background agent launched successfully … output_file: <путь>.jsonl», разбор — `server/background-agents.js`), шаги
субагента идут не в поток родителя, а в этот файл, и в поток родителя он больше не попадает. Поэтому виртуальная сессия
получает `background: true, backgroundFile` и **не** закрывается концом хода родителя: заметка о запуске — строка
`system`, а чат остаётся `running`, пока в его файле не появится итог: строка `{"type":"result",…}` или (GigaCode такую не пишет)
последний `assistant` с текстом и без вызова инструмента, после которого файл не меняется 15 с. Файл опрашивает одна
таймер-проверка на родителя (раз в несколько секунд, плюс сразу при запуске и при завершении хода: `watchBackground`);
результат становится сообщением `assistant` (или `error`) в чате субагента, карточка родителя получает ответ и
`stillRunning: false`, а чат уходит в архив как любой закрытый (`orchestration.subagentRetention`) — карточка продолжает
его открывать. Пока субагент работает, его шаги (тексты и вызовы инструментов из строк `assistant` файла) переносятся в
его чат по мере записи (`backgroundSteps`, смещение — `bgOffset`).
Такой субагент живёт внутри процесса CLI родителя, поэтому: задержавшийся после ответа процесс не завершается, пока у чата
есть живые фоновые субагенты (проверка раз в 30 с, не дольше 2 ч); ACP-процесс не выгружается по простою
(`keepAlive`). Новое сообщение идёт сразу: задержавшийся процесс с живыми фоновыми субагентами откладывается в сторону
(`keepBackgroundHost`) и живёт, пока они не закончат, в чат родителя — заметка. «Остановить» на чате родителя помечает их `stopped` и завершает процесс. Процесс завершился
(задержавшийся процесс ушёл или ACP-процесс выгружен), а итога в файле нет — `failed` («Оборвался: …»), а не `running`
навсегда. Простой без новых строк сам по себе субагента не обрывает.

**Фоновая команда оболочки** (`run_in_background` у команды оболочки): ответ «Background shell started … status file: …»
(`backgroundShell` в `server/background-agents.js`) даёт карточке `tool.bgShell = { id, command, outputFile, statusFile,
state, exitCode?, startedAt, endedAt?, pidStartedAt?, verifiedAt?, tail }`, а сессии — `bgShells: [id сообщения]` (переживает перезапуск харнеса).
Раз в 5 с харнес читает status-файл (`shellStatus`) и хвост вывода (`tail`, последние 15 строк). Работа подтверждается по статусу и времени создания живого процесса. После перезапуска подтверждение запрашивается заново. Только при известном конечном статусе
карточка получает `state` и `exitCode`; процесса с `pid` нет, а статус так и не сменился — через ещё одну проверку
`state: "lost"`. Конец команды будит агента сообщением `from: "harness"` («Фоновая команда `…` закончилась, код выхода N»
и хвост вывода): чат простаивает — сразу (в ACP — если за 30 с GigaCode не разбудил агента сам), идёт ход — в его конце и
только если ход кончился ожиданием («жду …»). Пока у чата есть такая команда, напоминание `chat.waitNudgeMin` не
приходит.

### Автоматически: оркестратор сам использует субагентов harness (без ручной команды)
`orchestration.subagents: "harness" | "builtin"` (по умолчанию `"harness"`, отдаётся в /api/settings). В режиме `"harness"`:
- MCP-сервер harness предоставляет инструмент **`agent`** с ТОЙ ЖЕ входной схемой, что у встроенного `agent` GigaCode
  (`subagent_type`, `prompt`, `model?`, `description?`, плюс необязательные `approvalMode`, `worktree`, `timeoutMin`), так что
  модель вызывает `mcp__harness__agent` так же, как встроенный. Это `worker_run` с
  `profile = subagent_type`, `spec = prompt` (оба имени остаются псевдонимами).
- КАЖДАЯ сессия gigacode/qwen/gemini в harness (одиночная, координатор, исполнитель, ревьюер) получает короткий контекстный блок в
  первом промпте (после ведущей слэш-команды, иначе в начале): «Ты работаешь внутри harness. Субагентов запускай
  инструментом mcp__harness__agent с теми же аргументами, что у встроенного agent (subagent_type, prompt, model) —
  harness откроет каждого субагента отдельным чатом и вернёт тебе его результат так же.» И запасной путь: если
  `mcp__harness__agent` не находится (`tool_search` по «harness» пуст), агент запускает встроенный `agent` и пишет об этом
  одной строкой, а не отказывается от субагентов и ревьюеров (так было: агент сделал всё сам и пропустил ревью).
- Навык `skills/harness-orchestration/SKILL.md` написан так, что работает и как навык GigaCode (frontmatter
  `name`/`description` с триггером "starting a sub-agent inside the harness"); `POST /api/agents/:id/skills/install`
  копирует его в `~/.gigacode/skills/harness-orchestration/SKILL.md` только по явному запросу; `/api/agents/:id/info` сообщает
  `skills: { 'harness-orchestration': 'installed' | 'missing' | 'different' }`. Промпт настройки просит агента на целевой машине
  установить его (с согласия пользователя).
- Если модель всё же вызывает встроенный `agent`, Уровень 1 показывает его как чат только для чтения — ничего не теряется.
- ПРОВЕРИТЬ на целевой машине: если GigaCode поддерживает хуки типа PreToolUse в настройках, `agents.gigacode.agentToolHook` (по
  умолчанию null) хранит конфигурацию хука, которую harness записывает в settings.json запуска, чтобы запретить встроенный `agent` с подсказкой
  «use mcp__harness__agent» (жёсткое принуждение). Формат неизвестен → не реализовано до проверки.
Режим `"builtin"`: без контекстного блока, без объявления инструмента `agent` harness (worker_run по-прежнему доступен).

### Уровень 2 — настоящие сессии субагентов через `worker_run` / `agent` harness («режим Orca»)
Агентский инструмент `worker_run { profile?: string, spec: string, model?: string, approvalMode?: string, title?: string,
worktree?: 'current' | 'new' (опущено = авто: 'new', когда `workspace` — другой репозиторий, иначе 'current'; явный
'current' в другом репозитории → 400; результат содержит `placement`, например "new (auto)"), timeoutMin?: number (по умолчанию 60) }` (и его совместимый со встроенным псевдоним `agent`):
синхронная замена встроенного инструмента `agent` GigaCode. Создаёт ВРЕМЕННУЮ сессию исполнителя (дочернюю к вызывающему, со своим чатом, без задачи на доске; название
«<profile> · <description или первая строка spec, ≤ 50>», как для чатов встроенных субагентов); если задан `profile`, читает
`~/.gigacode/agents/<profile>.md` (YAML-frontmatter `model`, `approvalMode`, `tools`, `description`; тело = промпт роли):
model/approvalMode по умолчанию берутся из frontmatter (явные аргументы приоритетнее), первый промпт = тело роли + «\n\n## Задание\n» + spec +
короткая преамбула исполнителя (отчитаться через worker_done). Возвращает управление, когда исполнитель вызывает `worker_done`
(`{ status, summary, sessionId }`), или когда его ход заканчивается без этого (`{ status: 'no_report', summary: <последний текст
ассистента>, sessionId }`), или по таймауту (`{ status: 'timeout', sessionId }`, исполнитель продолжает работать). Пользователь может наблюдать за этим исполнителем,
писать ему и останавливать его; сообщения от пользователя ставятся ему в очередь как обычно.
Субагент задачи в другом репозитории (`workspace` ≠ репозиторий вызывающего, у вызывающего есть `taskId`, размещение `new`
или авто) работает в рабочем дереве ЗАДАЧИ в этом репозитории: `<repo>-worktrees/<KEY>`, ветка из `git.branchTemplate` от
`targets[0]`, как у `worker_start`. Если дерево уже есть, оно переиспользуется: ревьюер с тем же `workspace` попадает в дерево
разработчика. Дерево добавляется в `task.worktrees` (один раз), при сбое запуска удаляется только созданное сейчас. Так работает
главный агент задачи из папки проектов: он раздаёт репозитории разработчикам и ревьюерам, а не правит код и не создаёт деревья сам
(это написано в его преамбуле). Без задачи — как раньше, ветка `sub/<profile>-<id>`.
Фон: `agent { run_in_background: true }` (или `worker_run { background: true }`) — вызов сразу возвращает `{ sessionId, background: true }`,
`harness-mcp` не ждёт (`{ status: 'started', … }`). Субагент работает своим чатом с `awaitedBy: null, askedParent: true`, а его итог
(done / failed / no_report / stopped) приходит вызвавшему сообщением «Result (…)» через `reportToAsker`: сразу, если тот свободен, иначе
в сохраняемую очередь. Пока субагент работает, вызвавший свободен, и человек может ему писать (как фоновые субагенты в CLI, но видимые).
Встроенный `agent` с `run_in_background` харнес не видит, поэтому преамбула направляет фоновую работу сюда.
Человек пишет, пока агент синхронно ждёт субагентов (`awaitedBy` = он, отчёта нет): сообщение встаёт в его очередь как обычно
(сохраняется), а каждый такой субагент получает `awaitedBy: null, askedParent: true, released: true`. Ожидающий `worker_wait` сразу
возвращает `{ done: true, status: 'background' }`. Мост может приложить к этому результату уточнение пользователя. Субагент
продолжает работу, его итог придёт сообщением через `reportToAsker`. Ответ человека на `ask` самого агента использует отдельный путь.
Важное сообщение тоже может снять ожидание вызова субагента. Обычная реплика или отчёт остаются в очереди до конца активного хода.
Адресный ответ на вопрос проходит через `answer_question`.
У старого клиентского вызова из UI для вопроса в управляемом плане сервер восстанавливает ход по точному ID.
MCP-агент передаёт исходный номер хода явно.
Ход, который держится только ожиданием субагентов, не тянется до их конца и по таймеру `chat.steerAfterMs` (по умолчанию 30 с,
0 — выключено; в /api/settings как `chat: { steerAfterMs }`, 0..600000). Таймер позволяет снять ожидание, начавшееся после
поступления уточнения. Работа исполнителя и текущий ход агента продолжаются. При отсутствии подходящего результата Harness
приоритетное уточнение ждёт ближайшей подтверждённой границы действий или завершения текущего хода.
Синхронное ожидание ограничено: `harness-mcp` ждёт не дольше `HARNESS_SYNC_WAIT_MIN` (по умолчанию 5 мин, меньше таймаута вызова
у CLI), затем `worker_wait?release=1` переводит субагента в фон (`status: 'background'`, итог придёт сообщением). Если CLI всё же
оборвал вызов раньше (`tool_result` с ошибкой у `agent` / `worker_run`, например «Request timed out»; GigaCode пишет вызов
`mcp__harness__agent` в поток как `agent`), его ожидаемые субагенты переводятся в фон так же (`waitAbandoned`). Без этого итог
субагента уходил в оборванный вызов и до агента не доходил.

Ручное прерывание запрашивается через `POST /api/sessions/:id/messages { text, cut: true }` или `POST /api/sessions/:id/queue/send { interrupt: true }`.
При флаге `queue-send-one` для отдельного пользовательского сообщения или уточнения в `queue/send` передаются
`targetId` (ID записи очереди) и `expectedTurn` (номер хода). Кнопка «Сейчас» передаёт `manualSend: true`, `interrupt: false`. У занятого агента запись с `priorityTurn` может прийти с ближайшим допустимым ответом MCP через `inBandTurn`. Если этого не произошло, она передаётся отдельным ходом после естественного завершения текущего. Кнопка не вызывает отмену CLI и не снимает общую паузу. Сервер выделяет одно сообщение,
не меняя вложения, идентификатор доставки и взаимный порядок остальных записей. Неполная пара параметров даёт 400.
Устаревший ход, отменённый ID или незавершённое восстановление блокируют выбор с 409. При паузе такой выбор доступен локальному владельцу с `manualSend: true` для обычного сообщения без прерывания.
Пока передача ожидает безопасной границы, повтор того же запроса не запускает вторую отправку.

Формы чата и Главной передают `manualSend: true` в запросах `POST /api/sessions/:id/messages`, `POST /api/sessions` и `POST /api/handoff`. При паузе разрешение связано с конкретным объектом сообщения в памяти и не переживает перезапуск. Оно не распространяется на соседние сообщения, фоновые проверки или другие чаты. Сохраняются ограничения памяти, параллелизма, доступности провайдера и сверки неизвестного результата. Отсутствие флага сохраняет прежнюю семантику API.

В Windows `bgShell.canStop` может быть подтверждён для отдельного запуска `node --test` через одну системную оболочку или напрямую. Проверяются связь с процессом агента, время запуска, пользователь, программа, аргументы и допустимые потомки. На остановке повторяется сверка открытых дескрипторов. Внешние и неподтверждённые процессы остаются заблокированными. Опциональный `bgShell.stopReason` поясняет отказ.

Координатор в общей папке сохраняет параметры одобренной встроенной фоновой команды из запроса разрешения ACP. Для одиночного локального `.cmd` или `.bat` в Windows допустима проверенная цепочка системной оболочки, локального Node и поддерживаемых JVM-сборщиков. Переход в каталог может предшествовать запуску. При изменении состава цепочки, выходе за пределы того же пользователя или неоднозначности запуска остановка отклоняется. Право на остановку не восстанавливается из истории.

В адаптивном режиме явная просьба распределить работу между агентами учитывается отдельно от разрешений на изменение кода. Обычный вопрос, исследование и явно заданные режимы сохраняют приоритет. Ответ на адресный вопрос текущего чата сохраняет связь с исходным поручением при отсутствии новых сообщений. Для `assess_work` с `action=new` и `finding=independent_parts` в общей папке можно опустить ID только при подтверждённом текущем источнике. Для чужого ID и новой очереди сохраняется отказ.

У существующего координатора явная просьба о распределении в новом сообщении пользователя повторно определяет режим до допуска плана, даже если на предыдущем ходе агент не вызвал `assess_work`. Одна и та же область сохраняется в WorkRun и чате. Возобновлённая сессия получает актуальную инструкцию по распределению, поскольку исходная преамбула могла описывать одиночную работу.

Для самостоятельных чатов с включённым «Контекстом запроса» предусмотрены два отдельных инструмента. `search_chats({query})` ищет до пяти совпадений, возвращает ID, заголовок, статус и до двух коротких выдержек на чат. Поиск охватывает до 16 подходящих чатов, до 80 последних видимых реплик каждого и до 24 МиБ холодной истории. `partial` отмечает ограничение выборки. Проверяются область проекта и привязка задачи. Содержимое инструмента, служебные события, импортированные сообщения и вложения исключены. Поиск не запускает процессы.

`ask_chat({session_id})` получает адрес и текст из текущего прямого вопроса пользователя. Имя в кавычках должно быть уникальным. Один ID исходного сообщения порождает одну квитанцию доставки. Вопрос передаётся отдельным ходом чтения через обычную очередь. На нём из инструментов Harness доступны только `whoami` и `read_chat_history`. Ответ возвращается через ожидающий вызов в течение 15 секунд и сохраняется в исходной ленте как системная запись с `peerReply`. После таймаута возвращается `pending`, поздний ответ не создаёт новый ход. Связи родителей, исполнителей и адресаты `send_message` остаются прежними.

В общей папке совместный запрос `inspect_context` с `include_work` и флагами Git или проверок без путей возвращает `workAssessment` и `unavailable`. Отдельный запрос Git или проверок по-прежнему требует назначенный проект. Проверка границ `submit_plan` и `revise_plan` до запуска объясняет ошибки путей, доступа узла, привязки карточки и профиля через `ADMISSION_REJECTED` с `execution=not_executed`. Попытки расширить права узла не допускаются.
В обычном плане координатора общей папки единственный пишущий узел проекта без `kind` может опустить `writePaths`, если в `workScope` ровно одна строка этого проекта с правом записи и тем же набором критериев. Тогда узел получает ровно пути из этой строки и проходит все проверки плана. При нескольких пишущих узлах пути задаются отдельно. Явно переданные границы сохраняются и проверяются. Указание профиля самого координатора эквивалентно выбору по умолчанию.

При готовности подходящего результата Harness уточнение может уйти с ним в текущем ходе. Иначе на границе выбранное
уточнение получает отдельный следующий ход.
Оно ждёт паузы в выводе или ответа работающего инструмента. При активном вопросе, разрешении или сжатии действует их штатный порядок.
Перед остановкой Harness сохраняет квитанцию и наблюдаемый контекст. Следующий ход получает исходный текст уточнения и указание
сверить незавершённые эффекты. Отчёты и обычные уточнения сами ход не прерывают.
Транспорт: `POST /api/agent/worker_run` сразу возвращает `{ sessionId }`; затем `mcp/harness-mcp.js` длинным опросом вызывает
`GET /api/agent/worker_wait?sessionId=&timeoutMs=25000`, пока исполнитель не завершится, и на каждом опросе отправляет MCP `notifications/progress` (когда
клиент передал progressToken), чтобы вызов инструмента не истёк по таймауту; settings.json сессии задаёт
`mcpServers.harness.timeout = 3600000` (мс).
`commands/full-task-harness.md` (поставляется в репозитории): тонкая обёртка — загрузить `full-task` через инструмент навыков и выполнять его
полностью, кроме: каждый запуск субагента из §6/§8 (и разведчиков) идёт через `worker_run` harness с `profile` = именем
агента и `model` = моделью из таблицы §8 вместо инструмента `agent`; параллельные субагенты = несколько
вызовов `worker_run` за один ход; всё остальное без изменений; задача = `{{args}}`.
`POST /api/agents/:id/commands/install { name: 'full-task-harness' }` копирует её в `~/.gigacode/commands/` только по этому
явному запросу (отказывается перезаписывать другой существующий файл без `force`); `/api/agents/:id/info` сообщает
`commands: { 'full-task-harness': 'installed' | 'missing' | 'different' }`. Пресет `/full-task-harness {taskUrl}{notes}`
добавляется в `taskPromptPresets`.

### Очистка субагентов и глубина

- `orchestration.subagentRetention`: `"archive"` (по умолчанию) | `"keep"`; `orchestration.maxSubagentDepth` (по умолчанию 1); оба в
  /api/settings. Помощник в том же рабочем дереве (worker_run / `agent` harness в рабочем дереве вызывающего) временный: как только
  он завершился (done/failed/stopped/no_report) и его результат доставлен, он архивируется (`archived`, `archivedAt`; по id
  всё ещё открывается) — работающий ход, когда его процесс завершается. Сообщение в архивный чат (или в чат с отложенной архивацией
  `archiveOnSettle`) возвращает его из архива: так он виден, пока работает, и его очередь не теряется. `send_message` родителя своему
  завершившемуся помощнику — перепоручение: `report` сбрасывается, `askedParent: true`, и следующий результат (worker_done или ход без
  него) приходит родителю сообщением «Result (…)»; потом помощник снова архивируется. Чат встроенного (виртуального) субагента остаётся рядом с родителем
  (боковая панель, панель исполнителей, доска агентов в дорожке родителя), пока не закончится ход родителя, затем он архивируется
  (как в Orca); панель перечисляет только неархивные. При `init` CLI, у которого в `mcp_servers` нет подключённого `harness`, получает
  одноразовую заметку «⚠ MCP-сервер harness …» в чате (там нет субагентов harness и вопросов). Его открытые
  вопросы/карточки разрешений (и его карточки, повторно выданные в родителе) закрываются как «отменено». Помощник на пределе глубины
  не может запускать помощников: worker_run/agent → 409 «Субагенты не запускают своих субагентов: выполни это сам или верни запрос
  оркестратору», его контекстный блок говорит то же, а в его tools/list нет `agent` (tools/list строится для каждой вызывающей сессии).
- Дочерний исполнитель в ДРУГОМ рабочем дереве или репозитории (`worktree: "new"`, аргумент `workspace` или другой корень рабочих деревьев)
  получает `persistent: true`: никогда не архивируется автоматически, его глубина сбрасывается в 0 (он может запускать собственных помощников в том же рабочем дереве), он отчитывается
  через worker_done как обычно. Исполнителей задач, координаторов и ревьюеров это не касается.

### Исполнители в стиле Orca: размещение, осмотр, повторы, группы

- Дочерний исполнитель, запущенный через worker_run/agent, получает `awaitedBy` = вызывающий. Его `ask` тогда не ставит сообщение в очередь за
  заблокированным вызовом вызывающего: он выставляет `pendingQuestion`, и ожидание возвращает `{ status: "asked", summary: "Субагент спрашивает: …
Ответь через answer_question с ID исходного чата, вопроса и хода…" }`; дочерний остаётся живым (`waitingFor: answer`, не считается завершённым как no_report), а его
  результат позже доходит до вызывающего сообщением («Result (done): …», `askedParent`). Если за 60 с вопрос не подобран (вызов
  истёк по таймауту), он уходит как обычный вопрос в очереди.
- Если режим не задан, исполнитель наследует разрешения вызывающего чата. Явное более строгое ограничение профиля или задания сохраняется. В режиме автоматических подтверждений Harness отвечает на разрешённые запросы ACP с учётом роли и рабочей области.
- Профиль `plan` запускается как `default` + `readOnly` (белый список `READ_ONLY_ALLOWED_TOOLS`: git status/diff/log/show…,
  dir/type/rg) и у вызывающего с полным доступом тоже: иначе помощник «в плане» получил бы разрешения вызывающего и каждый
  его шаг стал бы карточкой разрешения у человека. Режим plan в GigaCode отказывается от инструментов harness («Plan mode is active. The tool "mcp__harness__worker_done"
  cannot be executed because it modifies the system»). tools/list помечает не изменяющие инструменты `annotations.readOnlyHint`.
- Панель исполнителей чата перечисляет каждого неархивного дочернего, пока идёт ход чата; после него — только тех, кто ещё
  работает или ждёт (завершённый в своём рабочем дереве остаётся в боковой панели неархивированным).

- `worker_start(..., worktree: current | new-child | new-top-level, name?, workspace?)` (`new` = `new-child`): new-child = новое
  рабочее дерево репозитория вызывающего (`<repo>-worktrees/<name>`, ветка по ключу задачи), `meta.parentWorktree` = рабочее дерево
  вызывающего (UI вкладывает его под него); new-top-level = новое рабочее дерево в репозитории `workspace` (без него 400). Оба варианта
  дают `persistent` исполнителя и добавляют его рабочее дерево в `includeDirs` вызывающего (убирается при удалении этого рабочего дерева);
  `meta.label` = name. `worker_run` / `agent` принимают `name` для `worktree: "new"` (папка и ветка = name).
- `worker_inspect { session_id }` (только собственные потомки, иначе 403): `{ turn, planRevision?, status, state, title, cwd, branch, dirty, ahead,
  diffStat (git diff --stat относительно base + число неотслеживаемых), lastAssistant (2000 символов), report, waitingFor, updatedAt }`.
  Элементы `worker_list` добавляют `worktreePath`, `persistent`. `worker_stop { session_id }` → `{ stopped: true }` или
  `{ stopped: false, status: "stop_unknown" }`. `worker_retry { session_id, worktree? }` заново запускает ту же задачу (spec) в
  том же размещении (цепочка `retryOf`); 3 неудачных запуска в цепочке → 409 «Задача <key>: 3 неудачных запуска — сообщи
  пользователю» + уведомление. Группы `send_message`: `@all` (неархивные потомки), `@idle` (те, что не работают),
  `@worktree:<path>` (чаты в дереве в пределах полномочий отправителя) → `{ accepted, target, targets }`.
- Для работающего исполнителя Harness адресует прямому координатору сообщение `worker_checkpoint` с `expectedTurn`, `planRevision` при наличии и причиной `status` (`step`, `repeat`, `stall`). Сигнал хода приходит после 12 результатов инструментов либо начиная с четвёртого результата через 45 секунд от начала хода. Обнаруженный цикл или длительный простой может вызвать предупреждение раньше. За ход приходит максимум один обычный сигнал и одно предупреждение, без фонового опроса. Независимые проверки и устаревшие назначения исключены.
- Для поправки по сигналу используйте `send_message(to, body, subtype="requirements_clarification", expected_turn, plan_revision?)`, для остановки — `worker_stop(session_id, expected_turn, plan_revision?)`. Сервер проверяет прямого руководителя, ход и актуальность плана. Опоздавшая команда возвращает 409. Перепоручение завершённому исполнителю выполняется отдельно, без `expected_turn`.
- Эскалации координатору содержат причину остановки (последняя ошибка) и инструменты, которые можно использовать (send_message / worker_inspect /
  worker_stop + worker_retry / сообщить пользователю).
- Элементы списка рабочих деревьев: `createdBy: user | agent | external` (db.worktreeMeta[path].createdBy: создание из UI / «Взять в работу» →
  user; worker_start/worker_run/agent/port из сессии агента → agent + `createdBySession`; связанные рабочие деревья, запущенные от корня →
  agent; всё остальное → external) и `detached`. Неудавшиеся операции с рабочими деревьями сохраняют `meta.lastError { text, at }`
  (создание → в основном рабочем дереве репозитория; очищается при следующем успехе); изменения meta рассылаются как
  `{ t: "worktree.meta", path, meta }`.

## Подсказка «где это в коде» и привязка задачи к чату

- Задача или фраза, переданная в папку проектов: пути API из её текста (`/api/task/api/v1/templates/employee` → ищется
  `templates/employee`) ищутся `git grep` во всех зарегистрированных репозиториях (`server/hints.js`). Найденное —
  `session.repoHints` → строка в преамбуле агента «Подсказка харнесса (поиск по коду): … Начни с этого сервиса, но проверь сам»
  и та же заметка в чате.
- Harness фиксирует создателя при успешном создании дерева через оркестрацию. Для наблюдаемого вызова `git worktree add` проверяются исходный репозиторий, отсутствие целевого каталога до вызова, нулевой код завершения и новая запись Git. Рабочая папка исполнителя и родитель его команды учитываются отдельно.
- При загрузке старого хранилища записи с журналом автоматической привязки по имени и без подтверждения переносятся в `task.unconfirmedWorktrees`. Явно выбранные связи и пометки пользователя сохраняются. Групповое удаление проверяет создателя при предварительном просмотре и при применении.
- `POST /api/sessions/:id/task { ref, rename? }` (флаг `bind-task`, меню чата «Привязать задачу…») связывает чат с задачей и сохраняет ранее выбранные деревья. При `rename` переименование возможно у подтверждённого дочернего дерева текущей команды с локальной веткой без upstream. Старые метки создателя без подтверждения не дают права на переименование.
  `gitSuggest` находит задачу и по `task.worktrees` — коммит начинается с ключа («PROJ-77 текст коммита»).

## Проверка перед «готово» (флаг `checks`)

Команда проверки проекта (тесты, линтер, типы) хранится по проекту в `db.prefs.checksByWorkspace` (`PUT /api/settings`
`checks.byWorkspace: { <id проекта>: команда | null }`; `GET` отдаёт ещё `suggested` — что предлагают файлы репозитория:
`npm test && npm run lint`, `mvn -q test`, `gradlew test`, `go test ./...` …). `checks.maxRounds` (1..5, по умолчанию 2) и
`checks.timeoutMin` (1..180, по умолчанию 15) — в конфиге.

- Когда исполнитель задачи вызывает `worker_done(status: "done")`, а у его рабочего дерева есть проверка (у исполнителя в папке
  проектов — у рабочих деревьев задачи из `task.worktrees`), harness сам запускает команду в рабочем дереве (системная оболочка,
  `CI=1`) — `server/checks.js`. Пока идёт: `task.checks = { workerSessionId, round, state: "running" }`, `agentState: "checking"`.
- Прошла — `checks.state: "passed"`, дальше как обычно: ревью harness (если включено), иначе отчёт координатору и уведомление.
- Не прошла — вывод (хвост до 4000 символов) уходит исполнителю: «Проверка проекта не прошла (раунд N из M) … Исправь причину —
  не отключай и не пропускай проверки — и снова вызови worker_done». После последнего раунда — `agentState: "failed"`, уведомление
  `failed`, координатору — отчёт с тем, что упало.
- Каждый раунд пишется в журнал задачи (`type: "checks"`, `data: { round, ok, results }`) и заметкой в чат исполнителя.
- Исполнитель знает о проверке заранее: в его преамбуле строка «Проверка проекта: `<команда>` — запусти её сам перед worker_done».
- После перезапуска проверка в состоянии `running` помечается `interrupted`. Перед повторным запуском требуется сверка результата.

## Рабочие ходы и предпочтения оркестрации

Для нового плана без карточек трекера можно передать до 50 узлов. Для больших планов сохраняется проверка привязки каждого узла к существующей карточке. Полный набор целей и зависимостей сохраняется до первого запуска. Сессии и рабочие деревья создаются по мере выдачи мест. Если работают несколько планов, планировщик обходит их по кругу. Завершение отдельного запуска или узла пробуждает очередь, даже когда создание другого исполнителя ещё продолжается.

В разделе «Оркестрация» задаются два дополнительных ограничения.

- `maxConcurrentChecks` — от 1 до 50, по умолчанию 1. Запущенная Harness проверка проекта, интеграции, SDD или `workspace_ops.check_start` занимает один общий слот и одно место проверки. Для переноса Git используется общий слот. Для `POST /api/checks/run` сохраняются права локального владельца, а агент в `workspace_ops` может вызвать только разрешённую проектную команду. Произвольные команды, запущенные самим CLI или в пользовательском терминале, находятся вне этого механизма допуска.
- `minFreeMemoryMiB` задаёт дополнительный резерв, по умолчанию 0. Для нового хода и управляемой проверки всегда действует аварийный минимум: меньшее из 512 МиБ и 8% памяти хоста с учётом известного Node ограничения процесса. Порог допуска — большее из аварийного минимума и дополнительного резерва. После нехватки памяти работа возобновляется при достижении порога плюс 128 МиБ. Повторный замер раз в секунду нужен только пока запуск ожидает память. Уже начатый ход продолжает работу; ACP может освободить безопасные для точной перезагрузки простаивающие соединения.

`GET /api/runtime/status` возвращает `acceptedGoals` (все цели незавершённых планов), `waitingTasks` (узлы в состоянии pending) и прежнее `queued` (сообщения сессий). Для бюджета исполнения используются отдельные поля `activeWorkers` и `activeOperations`; их сумма `usedSlots` — число занятых слотов. `activeBuilds` входит в `activeOperations`. `executionQueued` считает ожидающие заявки, `waitingForBuild` и `waitingForMemory` показывают, сколько из них сейчас удерживает соответствующий предел. Счётчики бюджета исполнения и текущие причины ожидания доступны в поле `executionBudget` ответа `GET /api/state` и обновляются событием WebSocket `execution.budget`.

`orchestration.maxActiveWorkers` (4) и `maxWorkersPerTask` (3) ограничивают реальные рабочие ходы Harness, в том числе узлы DAG, явных и эфемерных исполнителей, ревьюеров, отдельные verifier-сессии и проверку объединённого результата. Ожидающие ходы остаются в штатной очереди сессии. Прогретый ACP-клиент в простое освобождает слот. Родитель, который заблокирован в `worker_wait`, освобождает слот до выдачи результата и перед возвратом получает его обратно. Лизы записи при этом сохраняются. Очередь пропускает задачу, упёршуюся в собственный предел, чтобы другие задачи могли продолжать. Изменения применяются к новым ходам, уже начатые не прерываются. Запуски, которыми владеет только внешний CLI, не учитываются в лимите Harness.

`strategy` по умолчанию `adaptive`. `solo` предлагает вести работу одним исполнителем и устанавливает предел в один активный ход на задачу, включая обязательные проверки. `team` предлагает разбивать действительно независимые части штатным планом, сохраняя проверку границ и зависимостей. `depthPreference` (`auto`, `fast`, `standard`, `thorough`) применяет существующие FAST / STANDARD / STRICT. Быстрый режим требует подтверждённого узкого объёма, а риски и действующий профиль могут повысить глубину.

В режиме `plan` новые и возобновлённые ходы работают на чтение. Ранее выбранный режим подтверждений сохраняется. В `workRoute.executionMode` сервер возвращает выбранное исполнение (`solo`, `team`, `plan`), в `reason` — причину. Для неоднозначного WorkRun в `adaptive` текущий координатор может один раз передать `assess_work({finding})` со значением `answer`, `local_edit` или `independent_parts`. Оценка сама по себе исполнителей не запускает.

С флагом `handoff-task-ids` доска передаёт `POST /api/handoff` с `input` и массивом уникальных локальных `taskIds`. Выбор целиком проверяется до запуска. В `routing.targets`, затем в `session.orchestrationPlan.targets`, сохраняются `taskId`, исходный `externalId` и `workspaceId` каждой карточки. Узлы ссылаются на карточки по `taskId`. Повтор той же передачи переиспользует координатора. Число свободных слотов определяет только очередность старта.

`reviewPreference` (`auto`, `substantial`, `requested`) управляет выбором необязательного независимого ревью нативной работы. Явное требование `workflow_prepare.reviewRequired`, OpenSpec и существенные риски включают обязательное ревью согласно профилю. Глубина `maxSubagentDepth` ограничивает вложенность пользовательского делегирования. Обязательные ревьюеры и верификаторы используют общий лимит активных исполнителей. `review.maxRounds`, автоматическое восстановление и повторное исправление остаются отдельными ограничениями.

## Оживление оборвавшегося хода (флаг `revive`)

Старт, столкнувшийся с другим процессом того же агента (`ExtensionStoreBusyError`, «store is busy», `EBUSY`), не считается
«Агент не запустился»: те же сообщения уходят снова через несколько секунд (до 4 раз; в чате — «Агент был занят другим
запуском … повторяю через N с»). Процессы одного агента стартуют не чаще раза в `agents.<id>.spawnGapMs` (1200 мс).
Число одновременных холодных стартов задаёт `agents.<id>.maxStarting`. Для GigaCode автоматически выбирается 1 или 2, для остальных профилей — 4. Явный `0` снимает это ограничение. Для GigaCode лимит ожидающих подключений ACP по умолчанию равен половине автоматического общего лимита с округлением вниз, минимум одно. Явный `acpMaxWarm: 0` сохраняется.
Это предел только на момент запуска, а не на число работающих агентов: каждый старт GigaCode поднимает все MCP-серверы
пользователя, и много разом перегружали машину (тайм-ауты `initialize`, хуков, блокировки хранилища расширений).
Остальные ждут слота (`session.startWait` — место в очереди, в UI «ждёт запуска»); слот
освобождается на первом событии процесса или в конце хода, самое позднее через 3 мин.
До отправки промпта Harness повторяет подтверждённый обрыв транспорта ACP, временный сбой запуска (500, 502, 503, 504) или ограничение 429.
Обычные задержки составляют 20 с, 1 мин и 3 мин. Если ACP передал `Retry-After`, запуск ждёт как минимум до указанного срока.
`session.startRetryAt` и `session.startRetryCount` сохраняются при перезапуске. Stop и отмена отключают таймер.
Неизменный 400 требует исправления запроса, 401 требует входа, а 403 требует проверки полномочий.
Старт ACP (`initialize`, `session/new`) и первое событие headless-хода ждут дольше `firstEventTimeoutMs`, пока stderr
процесса растёт (загрузка MCP, «event loop stall»), но не дольше 2× лимита; молчащий процесс останавливается на
лимите, как раньше. Пока агент стартует, последняя строка его stderr с начала этого старта — `session.startNote`
(UI: «Запуск · 40 с — MCP server(s) failed to start: …»).
Неудачные старты подряд (ни одного события: ошибка, тайм-аут, код выхода ≠ 0) считаются одним счётчиком
`session.startFailStreak` на все виды повторов (занятое хранилище, повтор старта, автопродолжение). На 4-м харнес больше
не повторяет сам: сообщение в чате и одно уведомление; «Повторить» или новое сообщение пробуют ещё раз. Первое событие
обнуляет счётчик.
Хук GigaCode, не ответивший вовремя («Request timed out waiting for hook-execution-response» в `data.details` ошибки
JSON-RPC): в чат — какой хук (строка stderr о нём, если есть) и где хуки задаются, ход повторяется один раз на новом
процессе агента. Повторилось — ошибка с тем же объяснением. Сам харнес хуки не отключает; `agents.<id>.userHooks: false`
пишет `disableAllHooks: true` в файл настроек запусков харнеса.

## Чаты CLI, которые ведутся в терминале (флаг `cli-live`)

У импортированного чата с нативным ID владение остаётся за CLI. Время последней записи не подтверждает освобождение.
Harness принимает сообщения в очередь со статусом `cli_ownership` и отклоняет принудительную передачу и удаление.
Независимое ответвление получает новый контекст провайдера и сохраняет исходную очередь. Для передачи своего
простаивающего чата Harness сначала закрывает принадлежащий ему ACP-процесс, ждёт его завершения и сверяет запись
истории с нативным ID и папкой. API возвращает аргументы CLI с точным ID и количество сохранённых сообщений.
Субагент (`worker_run` / `agent`), который так и не запустился или упал без продолжения, завершает ожидание вызывающего с
`status: "failed"` и причиной — координатор не висит до `timeoutMin`.

После подтверждённого обрыва процесса Harness продолжает ход без повторной отправки исходного сообщения. По умолчанию
есть до пяти попыток с задержками 30 с, 2, 5, 15 и 30 мин. При неизвестном результате инструмента, после ручного Stop
или во время ожидания пользователя автоматическое продолжение не запускается. Прерванная при перезапуске команда
проектной проверки получает состояние «interrupted» и требует сверки. Отсутствие событий 5 минут показывает
предупреждение. Параметр session.revive.stallWakeMin (по умолчанию 15 минут, 0 выключает уведомление) определяет срок
до уведомления о тишине. Живой процесс не останавливается по этому таймеру. GET /api/diagnostics возвращает версии,
наблюдаемые состояния, числовые сводки и типы источников конфигурации без содержимого чатов, путей или ключей.

## Цикл ревью, который ведёт harness (`orchestration.reviewMode: "harness"`)

Не зависит от того, что говорит команда задачи (`/full-task`). Конфигурация:
```jsonc
"orchestration": {
  "reviewMode": "builtin",               // "builtin": the agent's own command reviews (as in the CLI); "harness": below
  "review": { "grade": "review", "approvalMode": "plan", "maxRounds": 2, "agent": null,
              "promptTemplate": "<default reviewer prompt with {key} {title} {description} {branch} {base} {cwd} {round} {previous}>" }
}
```
1. Исполнитель задачи (не ревьюер, не временный) вызывает `worker_done(status: 'done')` → вместо завершения у задачи
   `agentState = 'reviewing'`, и harness запускает (раунд 1) или переиспользует (раунд > 1) сессию РЕВЬЮЕРА: роль `reviewer`,
   родитель = исполнитель, тот же cwd, `model` = `settings.agents.modelGrades[review.grade]` агента ревьюера (пропускается, когда
   неизвестна/недоступна → значение CLI по умолчанию), `approvalMode` выбирается политикой `review.approvalMode` (в публичной конфигурации `inherit`; роль ограничена чтением), название `Ревью <KEY>`,
   временная (без задачи на доске). Её промпт = отрисованный `review.promptTemplate` (по умолчанию: проверить `git diff <base>...HEAD`
   плюс незакоммиченные изменения задачи; перечислить замечания с CRITICAL/HIGH/MEDIUM/LOW; закончить `worker_done`, summary которого
   заканчивается на `VERDICT: APPROVED` или `VERDICT: CHANGES_REQUESTED`). Раунд > 1 отправляет в тот же чат ревьюера «Повторное ревью после
   исправлений» + прежние замечания.
2. `worker_done` ревьюера → вердикт = явная строка `VERDICT:`, иначе CHANGES_REQUESTED, если summary содержит CRITICAL
   или HIGH, иначе APPROVED. APPROVED → `agentState = 'approved'`, исполнитель получает информационное сообщение, родительский
   координатор (если есть) получает исходный отчёт исполнителя + «ревью: APPROVED», пользователь — уведомление.
   CHANGES_REQUESTED и раунд < maxRounds → `agentState = 'changes_requested'`, замечания доставляются исполнителю
   («Ревью, раунд n: … Исправь CRITICAL/HIGH и снова вызови worker_done»); раунд == maxRounds → уведомление «ревью не
   сошлось за N раундов» с замечаниями, `agentState = 'changes_requested'`.
3. В этом режиме преамбула исполнителя говорит: «Ревью выполняет harness другой моделью после твоего worker_done; пропусти шаги
   внутреннего ревью твоей команды (не запускай встроенных субагентов-ревьюеров)». Если агент всё равно ревьюит внутри себя,
   ничего не ломается — ревью harness всё равно выполняется.
4. `reviewMode: "builtin"` = прежнее поведение (без ревью harness; внутренние субагенты только визуализируются).
Роль сессии `reviewer`; ревьюеры вложены под своего исполнителя в UI; их транскрипты сохраняются.

## Каталог моделей, переживающий переименования (без правок кода при смене id моделей)

- Точный ID из каталога имеет приоритет. Если один источник даёт ID без суффикса окна, Harness связывает его с настроенным ID
  с суффиксом только при однозначном совпадении. Два явно доступных варианта вроде `Model-128k` и `Model-262k` остаются
  отдельными строками. В ACP выбранный ID передаётся в `session/set_model`. Правило GigaCode 26.11 для headless argv сохраняется.
  Окно привязано к модели. Поле `contextSource` помечает известное значение (`known`) или явно настроенное (`configured`);
  неизвестное окно остаётся пустым.

- Режимы подтверждения: `agents.<id>.approvalModeMap` (по умолчанию для gigacode/qwen `{ "auto": "auto-edit" }`, безголовый GigaCode
  отказывается от простого `auto` без песочницы действий) применяется к argv безголового запуска и ACP; сессия хранит
  выбранный режим и получает `effectiveApprovalMode` (режим, переданный при попытке запуска CLI).
  В снимке и WS-событии чата `approvalPolicy` содержит область выбора (`session`, `restricted` или `delegated`),
  выбранный режим (`requested`), режим политики чата (`mode`) и доступные для сохранения значения (`options`).
  Координатор маршрута хранит выбор для исполнителей в `delegatedApprovalMode`, а сам запускается в ограниченном режиме.
  Профили с ограничениями принимают только разрешённые для своей роли режимы. Для исследования Harness временно
  принуждает `plan` независимо от списка доступных пользователю режимов. Явное поручение правок возвращает выбранный режим.
  `agents.<id>.autoSandbox`:
  `null | "workspace" | "workspace-offline"` — при включённой песочнице CLI получает `auto`, а настройки запуска получают
  `{ tools: { sandbox } }` (ПРОВЕРИТЬ: песочница ограничивает инструменты рабочим пространством, поэтому includeDirs/рабочие деревья вне
  cwd могут блокироваться). Оба параметра есть в `/api/settings`. `GET /api/agents/:id/info` и `--print-config` добавляют
  `identity: { found, source }` (шим, из которого взят identity; само значение — никогда).

- GigaCode ACP сохраняет полный снимок из штатных `session/new` и `session/load`. Служебный опрос в тёплом процессе
  использует отдельный `session/new` и завершает его без `session/prompt`. Запасной headless-опрос использует
  `/model harness-catalogue-probe` с подтверждённым ответом `Available models: …`. Пустой чат CLI не запускает.
  Реальный ход headless или тёплого ACP использует общий single-flight и TTL. Неудачный опрос оставляет прежний список и окно,
  а поздний ответ более раннего запроса не заменяет принятый новый снимок.
- Публичные ответы `GET /api/agents/:id/info` и `POST /api/agents/:id/models/refresh` возвращают `catalog.revision`,
  `catalog.change`, `models` и `defaultModel`. Начальный `/api/state` содержит `agents[].catalogRevision` и `models`.
  Активные клиенты получают `{t:"agent.models", agent, models, catalog, defaultModel}`. Исчезнувшая модель сохраняется
  с `available:false`, чтобы причина была видна. `catalog.change` содержит `id, added, removed, affectedGrades, fallback?, at`.
  При первом подтверждении отсутствующего назначения есть `missing:[{grade,id}]` и пустые списки изменений.
  Уведомление `kind:"info"` с `modelCatalog` сохраняется один раз на ID изменения.
- Закреплённая пользователем модель при подтверждённом отказе оставляет исходные сообщения в очереди и предлагает выбор
  через `action:"pick-model"`. Подтверждённое исчезновение модели роли разрешает запуск с проверенной настройкой или
  с умолчанием CLI. Headless повторяется один раз только после отказа при запуске до первого события. Ход с неопределённой
  доставкой после `session/prompt` не переотправляется. Независимое ревью требует подтверждённой альтернативы модели исполнителя.

## Авторизация GigaCode (первый запуск на машине)

GigaCode просит войти через браузер / по ссылке при первом использовании. Поведение безголового `-p` без входа
НЕ подтверждено (он может напечатать URL / код устройства и ждать обратного вызова браузера или завершиться ошибкой). Поэтому runner:
- сканирует не-JSON строки stdout и stderr (до первого JSON-события) на URL в строке, которая также совпадает с
  `/auth|login|oauth|device|verif|sign.?in|авториз|войд|вход/i` (или следующая строка содержит короткий код вроде `ABCD-EFGH`);
- при обнаружении: `session.phase = 'auth'`, системное сообщение `{ kind: 'system', text: '🔑 GigaCode ждёт авторизацию…', link: <url> }`
  (поле `link` у Message), уведомление `{ kind: 'info', text, sessionId, link }`, статус транспорта `auth = 'required'`;
  таймаут первого события приостанавливается и заменяется на `agents.<id>.authTimeoutMs` (по умолчанию 600000) — после входа запуск
  продолжается сам. Успешный результат с токенами ответа подтверждает вход для наблюдавшегося транспорта.
- `GET /api/agents/:id/info` сообщает `auth: 'ok' | 'required' | 'unknown'` для текущего режима новых чатов.
  Проверка `--version`, identity из лаунчера и инициализация сессии служат отдельными сигналами.
- Вход из UI: Настройки → «Войти в CLI» = `POST /api/sessions { kind: 'terminal', agent: 'gigacode', title:
  'Вход в GigaCode', cwd: <dataDir>/chats/login }` — интерактивный CLI в PTY (ссылки кликабельны через xterm web-links).

## Управление рабочими деревьями и очистка (контекстное меню как в Orca)

- Элементы `GET /api/workspaces/:id/worktrees` дополняются: `{ path, branch, head, main, dirty: number (изменённых файлов),
  ahead: number (коммитов, которых нет в git.defaultBase / targets[0] задачи), taskId: string|null, taskStatus, pr: {state,url}|null,
  sessions: number, running: number, lastActivityAt: number|null, meta: { label?, note?, pinned?: boolean,
  sleeping?: boolean } }` (данные git считаются параллельно с коротким кэшем; meta из `db.worktreeMeta[path]`).
- При группировке деревьев в боковой панели приоритет у сохранённого `meta.createdFrom.ref`. Ответ для доступного дополнительного дерева передаёт `comparisonBase` из цели задачи или ранее рассчитанной базы Git. При отсутствии значения клиент не считает текущую ветку основной рабочей копии источником. Число обращений к Git не меняется.
- Масштаб (≈10 репозиториев × 10–20 рабочих деревьев): по умолчанию список дешёвый — один `git worktree list` + meta + число сессий +
  задача/PR из db; `dirty`/`ahead` равны `null`, а `enriched: false`, если нет `?enrich=1` (или свежей записи в кэше).
  `GET /api/worktrees/info?path=` дополняет одно зарегистрированное рабочее дерево. Дополнение: кэш по пути 30 с, не более 4
  вычислений (процессов git) одновременно; при старте ничего не дополняется; обновление PR обходит задачи по одной.
  `lastActivityAt` = самое позднее из: активность сессий рабочего дерева, mtime его рефлога `logs/HEAD` (иначе `HEAD`) и
  — при дополнении или наличии в кэше — время его последнего коммита (`git log -1 --format=%ct`); никогда не mtime индекса. Каждый дочерний процесс git
  запускается с `GIT_OPTIONAL_LOCKS=0`, поэтому чтения (status, diff, log, …) никогда не обновляют/не переписывают индекс. `workspaceId`
  сессии = git-репозиторий, чей список рабочих деревьев содержит её cwd (рабочие деревья обычно лежат вне папки
  репозитория), иначе самая глубокая зарегистрированная папка; при старте один проход (с кэшированными списками рабочих деревьев) переносит существующие
  неархивные сессии, привязанные к папке-workspace, в репозиторий, которому принадлежит их рабочее дерево (число записывается в лог).
  У каждой сессии также есть `worktreePath` (корень рабочего дерева, содержащий её cwd — включая подпапку — по самому длинному префиксу
  среди списков рабочих деревьев зарегистрированных репозиториев, без учёта регистра в Windows; null для папки проектов или обычной
  папки) и `system: true` для всего, что находится в собственных папках harness `<dataDir>/chats` (папки чатов по умолчанию,
  терминал входа, обнаружение моделей), `<dataDir>/terms`, `<dataDir>/runs`: без workspace, без рабочего дерева, никогда не группируется под
  проектом (папка проектов внутри каталога данных, как `<dataDir>/projects` в демо, не является системной). Проход при старте
  пересчитывает все три поля.
  Флаг возможности `worktree-lazy`.
- `PATCH /api/worktrees/meta { path, label?, note?, pinned?, sleeping? }` → meta, рассылается как `{ t: "worktree.meta" }`.
  Ход, начинающийся в «спящем» рабочем дереве, будит его (`sleeping: false`, рассылка).
  `sleeping: true` останавливает терминальные PTY в этом cwd (чат-сессии и так простаивают между ходами; работающий ход НЕ
  убивается — 409, если нет `force`). «Сессии в рабочем дереве» (здесь, DELETE, checkout, счётчики в списке) = сессии, у которых
  `worktreePath` — это рабочее дерево, или (без worktreePath) чей cwd внутри него — агент в подпапке тоже считается.
- `DELETE /api/workspaces/:id/worktrees { path, force?, deleteBranch?: 'no'|'safe'|'force' }`: отказывает для основного рабочего дерева
  (400); отказывает с 409 `{ dirty, ahead, running }`, когда есть незакоммиченные изменения, неотправленные/неслитые коммиты или
  работающий ход и `force` не задан; иначе останавливает все сессии в этом cwd (терминалы закрываются, работающие ходы убиваются),
  помечает их `archived: true` (скрыты из боковой панели, транскрипты сохраняются; `GET /api/state` их по-прежнему возвращает),
  безопасно удаляет рабочее дерево (`git worktree remove --force`; если git завершился ошибкой и всё ещё перечисляет его — заблокировано, … — 400,
  и папка НЕ трогается; иначе то, что осталось → переименование в `.stale-<ts>` → rm, затем `prune --expire now`),
  затем при необходимости `git branch -d` (`safe`) / `-D` (`force`); задача сохраняет свой журнал, `task.branch` остаётся для истории.
  → `{ removed: true, branchDeleted: boolean, archivedSessions: n }`. Сбой выставляет `meta.lastError` (+ `meta.repo`).
- Сироты: папка в корне рабочих деревьев репозитория, которую git больше не перечисляет, но для которой есть запись meta harness (удаление,
  прерванное на полпути: git снял регистрацию, удерживаемый файл сохранил папку), перечисляется в `GET …/worktrees` как
  `{ path, branch: null, head: null, orphan: true, meta, … }` (meta.repo относит её к репозиторию при общем worktreeRoot).
  «Удалить папку» = `DELETE /api/workspaces/:id/worktrees { path, orphan: true }`: архивирует её сессии, переименование + rm
  только самой папки (без команд git над ней), удаляет meta, выполняет prune → `{ removed: true, orphan: true }`; 404 для пути,
  который не является такой сиротой, 409, если папку всё ещё нельзя удалить (выставляется lastError).
- `POST /api/open { cwd, target: 'explorer' | 'ide' }`: запускает файловый менеджер ОС (`explorer.exe` / `open` / `xdg-open`)
  или `config.ide = { command, args: ["{path}"] }` (по умолчанию null → пункт IDE скрыт), без оболочки, путь проверяется:
  это должен быть зарегистрированный workspace или одно из его рабочих деревьев. Команда разрешается так же, как CLI агента (поиск в PATH;
  лаунчер `.cmd` вроде `code.cmd` → его цель); команда, которую не удалось найти или запустить → 400
  «Не удалось запустить «…»: …» (никогда не `ok: true` для неудавшегося запуска).
- `POST /api/open { path, target: 'file' | 'reveal', cwd? }` (флаг `open-file`): файл из чата. `file` открывает его программой по
  умолчанию (`explorer.exe <файл>` / `open` / `xdg-open`), `reveal` показывает его папку с выделенным файлом
  (`explorer.exe /select, <файл>` / `open -R` / `xdg-open <папка>`). Относительный `path` разрешается от `cwd`. Разрешены только файлы
  внутри зарегистрированной папки, её рабочих деревьев или папки вложений чата (`<dataDir>/runs/<sid>/attachments`), иначе 400;
  нет файла → 404. Программа или скрипт (`.exe`, `.bat`, `.cmd`, `.ps1`, `.js`, `.vbs`, `.msi`, `.lnk` и т. п.) по клику не
  запускается: вместо этого показывается папка → `{ ok: true, revealed: true }`.
- Поле сессии `archived: boolean`.
- Поле сессии `dismissedAt: number | null`: `PATCH /api/sessions/:id { dismissed: true | false }` («×» в блоке «Ждут вас» боковой
  панели). Упавший или прерванный чат, у которого `dismissedAt >= lastActivityAt`, в блок не попадает; новая активность возвращает его.
- Поле сессии `finishedAt: number | null` — конец последнего хода (при result или выходе процесса). Чат человека (не помощник, не
  виртуальный, не в архиве) в состоянии idle/done с `finishedAt > dismissedAt` — «ответил, вы не смотрели»: блок «Ждут вас» и выделенная
  строка в дереве. Открытый на экране чат сразу шлёт `{ dismissed: true }` (и при возврате во вкладку браузера).
- Поле сессии `pinnedAt: number | null` (feature `pin`): `PATCH /api/sessions/:id { pinned: true | false }` (меню чата «Закрепить
  вверху» / «Открепить»). Неархивные закреплённые чаты — блок «Закреплённые» вверху боковой панели, в порядке закрепления.

## Запуски переживают перезапуск harness

Ход агента запускается отсоединённым (`detached: true`, `windowsHide: true`), stdout/stderr перенаправляются в файлы
`runs/<sid>/turn-<n>.out.ndjson` / `.err.txt` (не в каналы), а harness читает хвост файла stdout (fs.watch + опрос,
буфер неполной строки, смещение в байтах сохраняется в сессии как `turnOffset`). pid сохраняется. При старте сессия,
оставшаяся `running`, у которой pid ещё жив и файл хода существует, переподключается (чтение хвоста продолжается с сохранённого смещения;
добавляется системная заметка «переподключено после перезапуска»); живость опрашивается (process.kill(pid, 0)), поскольку переподключённый
процесс не наш дочерний — ход завершается по событию `result` или когда pid исчезает (нет result → ошибка из
хвоста файла .err). Если pid исчез, оставшийся файл вычитывается один раз и ход завершается. Остановка harness никогда не
убивает ходы агентов (терминальные PTY всё же закрываются). Stop по-прежнему убивает дерево по pid. Файлы хода удаляются вместе с сессией.

Поле задачи `pr: { index, state, url, updatedAt } | null` обновляется для задач, у которых есть `branch` и workspace, когда
`integrations.pr.refreshSec` > 0 (минимум 30) и подключён клиент UI; рассылаются только изменения.

Поле `attachments: [{ name, url? }]` формируется из явно обозначенных вложений в полях, атрибутах или разделе Markdown ответа `getIssue`. Обычная ссылка в описании остаётся ссылкой, даже если адрес заканчивается на `.pdf`. Для файла без адреса клиент показывает имя и при наличии ссылки открывает исходную карточку. Содержимое вложений не запрашивается. Метаданные сохраняются при импорте и чтении подробностей. Смена внешнего ключа или источника сбрасывает сохранённые вложения и делает запоздавший ответ недействительным.

`GET /api/tasks/:id/external` также возвращает `links: [{ type, from, to }]` (onework `listLinks`; одна запись на связанную задачу —
`decomposition` приоритетнее других типов —, связи, не затрагивающие этот ключ или указывающие на себя, отбрасываются); связи `decomposition`, у которых
`from` — эта задача, — её дочерние. `POST /api/tasks/:id/import-children` импортирует эти дочерние ключи (getIssue для каждого) как задачи
с `parentId` = эта задача и workspace/targets родителя, с дедупликацией по externalId → `{ imported, updated }`.

## Внутренний реестр субагентов агента (совместимость, только чтение)

Некоторые команды задач (например, `/full-task-ui`) запускают собственных внутренних субагентов и пишут реестр в
`{registryDir}`: `<registryDir>/<agentId>/agent.json` (один объект) + `log.jsonl` (события только на добавление).
harness только ЧИТАЕТ его (опрос каждые 2 с, пока сессия работает, иначе по запросу) и показывает их как
строки только для чтения, вложенные под сессию (`GET /api/sessions/:id/subagents`, WS `{ t: 'subagents', sessionId, items }`).
`agent.json`: обязательные `id, name, startedAt, state`; `state` ∈ `queued working restarting compacting waiting blocked
idle done failed interrupted unverifiable`; необязательные `model role parentId worktree lastText lastActivity
activity{tool,since} tokensIn tokensOut settledAt`. Правила чтения: битая запись → пропускается (считается в списке
`problems`, никогда не падает); `working`, у которого `lastActivity` (или `startedAt`, если null) старше
`session.idleWindowSec` (по умолчанию 90), → показывается как `unverifiable` (файл никогда не переписывается); конечные состояния без
`settledAt` помечаются; токены по умолчанию 0. Метки времени — строки ISO-8601 (принимаются и числа epoch). Хвост
`log.jsonl` даёт `lastEvent: { ts, event, state, note, tool }`, а `lastText` берёт запасное значение из его `note`. Поля элемента:
поля agent.json + `flags: string[]` + `lastEvent`. Эти строки отделены от исполнителей harness (которые — настоящие
сессии со своими чатами).

## Доска ↔ трекер: семантика

- Добавленные поля задачи: `externalStatus: string | null` (сырой статус трекера), `statusManual: boolean` (выставляется, когда
  человек двигает карточку; тогда импорт никогда не перезаписывает `status`), `hidden: boolean`, `takenAt: number | null`,
  `snapshot: { title, description, externalStatus, at } | null` (замораживается при взятии в работу).
- Доска = (импортированные, открытые, назначенные на меня) ∪ (взятые в работу через harness, остаются, даже если трекер перестаёт
  их возвращать) ∪ локальные задачи, за вычетом `hidden`. Импортированные задачи, чей статус входит в `integrations.tasks.closedStatuses`,
  не добавляются; известная задача, чей статус в трекере стал закрытым: никогда не бравшаяся в работу (нет takenAt, нет исполнителя, нет
  рабочих деревьев (worktree)) → `hidden: true` + запись в журнале «Закрыта в трекере — скрыта с доски» (один раз); бравшаяся в работу → статус `done` + запись в журнале
  «Закрыта в трекере — перенесена в «Готово»» даже при `statusManual` (закрытие приоритетнее; остальные статусы трекера по-прежнему уважают
  вручную выбранную колонку), никогда не скрывается автоматически. То же правило один раз выполняется при каждом старте для ранее импортированных задач. Значение
  closedStatuses по умолчанию (когда не задано): done, closed, cancelled, canceled, declined, resolved, rejected; колонка «К работе» сопоставляется со статусами
  todo, created, new, open. `DELETE` импортированной задачи = `hidden: true` (повторный импорт оставляет её скрытой);
  локальные задачи удаляются по-настоящему. Поиск по ключу находит и скрытые/закрытые; в UI есть переключатель «показать скрытые».
- Колонка берётся из `statusMap(externalStatus)` при импорте, если нет `statusManual`. Перемещение карточки НИКОГДА не меняет
  трекер; смена статуса в трекере — явное действие: `GET /api/tasks/:id/transitions`, затем
  `POST /api/tasks/:id/tracker-status { transition, comment? }` → `transitionTask()` в `server/integrations/tasks.js`.
- onework (`format: "onework-markdown"`): инструменты отвечают MARKDOWN. Импорт = `tools.find` с
  `{space_code: <space>, assignee: "me", page_size: 100, page_number: n}`, пока `has_next` (≤ 20 страниц, останавливается на `limit`),
  строки `N. **<KEY>** — <summary> [<status> | <priority>] @<assignee>`; закрытые статусы фильтруются на нашей стороне; описания
  в списке нет → `GET /api/tasks/:id/external` получает его лениво. Ошибки инструментов приходят текстом
  (`reported tool error`, `{"error":"…"}`) и становятся ошибками с внутренним сообщением.
### Колонки доски следуют рабочему процессу команды (настраивается)

Внутренние статусы остаются 5 смысловыми значениями (`backlog todo in_progress review done`); доска показывает настроенное
подмножество с метками команды и владеет сопоставлением с трекером. По умолчанию (процесс пользователя: взять → в работе → тестирование и обратно
на доработку):
```jsonc
"board": {
  "columns": [
    { "status": "todo",        "label": "К работе",     "trackerStatuses": ["todo"] },
    { "status": "in_progress", "label": "В работе",     "trackerStatuses": ["development", "to_code_review", "code_review", "discover_issue"] },
    { "status": "review",      "label": "Тестирование", "trackerStatuses": ["qa", "ready_for_ift", "ift", "ready_for_uat"] }
  ],
  "onWorkerDone": "stay",          // "stay": the task keeps its column, card gets an agent badge; "review": move to review
  "moveSyncsTracker": false,       // when true, dropping a card into a column (and "take into work") transitions the tracker
  "columnTransitions": {}          // optional explicit transition id per status, e.g. { "review": "qa" }
}
```
- Статусы, не перечисленные в `columns` (по умолчанию backlog, done), скрыты за «Показать все статусы»; импорт сопоставляет
  статусы трекера через `columns[].trackerStatuses` (это заменяет `integrations.tasks.statusMap`, который остаётся
  запасным вариантом для неизвестных статусов → `todo`); закрытые статусы по-прежнему не импортируются.
- Значок агента у задачи: `task.agentState: 'running' | 'waiting' | 'done' | 'failed' | 'reviewing' | 'approved' |
  'changes_requested' | null` (выводится из сессии исполнителя и цикла ревью harness, рассылается вместе с задачей).
  `worker_done` при `onWorkerDone: "stay"` оставляет колонку (failed тоже больше не возвращает задачу в todo).
- Синхронизация трекера при перемещении (по желанию, `moveSyncsTracker`): после перемещения импортированной задачи в колонку C (пользователем или
  в in_progress через «Взять в работу» — это заменяет `integrations.tasks.onStartTransition`, который остаётся как псевдоним)
  harness загружает доступные для задачи переходы (`getIssueMeta`) и выбирает `columnTransitions[C.status]`, если он доступен,
  иначе первый переход, чей ЦЕЛЕВОЙ статус (статус в скобках в `- \`id\` → name (\`status\`)`) входит в
  `C.trackerStatuses`; вызывает `updateIssueStatus`; при «нет подходящего перехода» или ошибке перемещение на доске остаётся, строка ⚠
  попадает в журнал задачи и отправляется уведомление с причиной (никаких тихих записей в трекер, без отката карточки).
- `/api/settings` отдаёт и принимает `board` (проверяется: статусы ∈ 5 значений, уникальны, ≥ 1 колонка, метки непустые).

- Периодическая синхронизация: `integrations.tasks.refreshSec` (0 = выкл., минимум 10), пока подключён хотя бы один клиент UI;
  рассылаются только изменившиеся задачи (подпись = ключ + статус + название). При сбое доска сохраняет локальный снимок,
  а `GET /api/state` → `integrations.tasksProblem: { error, at } | null` показывается баннером («трекер недоступен,
  показан снимок на HH:MM»). Формат JSON: `limit` передаётся в аргументы инструмента (ограничение на стороне сервера).
- `integrations.tasks.space` — код пространства или массив кодов: синхронизация обходит каждое пространство (`assignee: "me"`, постранично)
  и объединяет по ключу; /api/settings принимает обе формы (ключ остаётся `space`).
- `POST /api/tasks/import { ref }` (флаг `tracker-import`): `ref` = ключ (`PROJ-1234`) или любая ссылка трекера, содержащая
  его (`/([A-Z][A-Z0-9_]+-\d+)/`) → `tools.get` → добавляется как импортированная задача (дедупликация по externalId, статус через
  columns/statusMap, описание из markdown задачи, externalUrl из `urlTemplate`, иначе переданная ссылка), в том числе
  когда она не назначена на меня; возвращает задачу. Только onework-markdown (иначе 501).

## MCP: подключения, права и состояние

- `mcpServersFrom` (либо `CONSOLE_MCP_SETTINGS`) импортирует определения GigaCode. Локальная запись с адресом или командой выбирается целиком при совпадении имён. Локальная запись с переключателем оставляет определение в исходном файле.
- Приложение выбирает существующие подключения для OneWork и SourceControl через integrations.tasks.server и integrations.pr.server. Сопоставления инструментов и полей сохраняются. Роль интеграции и backendEnabled не управляют доступом из чатов. Настройки приложения и профиля можно менять независимо. Старые явные agentEnabled, backendEnabled и глобальный mcpDisabled продолжают действовать.
- GigaCode наследует собственные пользовательские и проектные определения MCP. Совместимые определения используют одну запись, а при конфликте адреса или авторизации исходная запись GigaCode остаётся доступной приложению под отдельной ссылкой user:<имя>. Конфигурация запуска GigaCode не подменяет одноимённый пользовательский сервер. Приватные ключи и привязки приложения остаются на стороне приложения. Для приватного серверного доступа из CLI требуется отдельное явное определение агента. Управляемый канал Harness добавляется отдельно и неотключаем.
- Системный `harness` выдаётся автоматически. Сессионный ключ действует на путях `/api/agent/*` и связан с идентификатором сессии. Права на инструменты проверяются при вызове, включая ограничения ревьюера и принадлежность команды. Изоляция файлов и процессов с одним пользователем ОС определяется настройками песочницы.
- `worker_start` и `worker_run` используют общие разрешения профиля агента и назначенного проекта. Допуск к режиму подтверждений наследуется от ведущего чата с учётом явных ограничений роли и области. Разрешения одного хода и отдельного чата остаются в выдавшем их чате. Ограничения маршрутизированного координатора действуют по его роли и режиму чтения.
- `mcp_enable` переподключает разрешённый dev MCP на границе хода. `configured` означает наличие определения. Работу подтверждает сигнал CLI или успешный вызов. При `session.startupTiming: true` в локальном конфиге лог включает время очереди, `initialize`, загрузки или создания ACP-сессии и первого события.
- Для атомарного изменения используйте `mcp_enable({action, servers, expected_revision})`. `enable` добавляет перечисленные серверы, `disable` выключает их, `replace` задаёт полный набор доступных прикладных серверов. Пустой список для `replace` допустим, если нет обязательных серверов. Системный MCP Harness сохраняется. `whoami.mcpAssignmentRevision` или `inspect_context.team.members[].mcpAssignmentRevision` дают ревизию назначения. Для узла передайте также `plan_revision`; координатор указывает точный `session_id`. Разрешения каждой записи и весь `requiredMcp` проверяются до подтверждения и на границе хода. После потери ответа повторите исходный запрос с той же ревизией. Последняя квитанция доступна повторно, устаревшая операция получает 409.
- Перед запуском координатор может вызвать `inspect_context({assignment_node, plan_revision})`. `assignmentPreview.profiles` содержит имена подходящих локальных профилей, `agents` — настроенных альтернативных агентов, которым разрешено то же определение обязательного MCP в этом workspace. Подбор не запускает процессы и не меняет сессию. Выбор требует явного `revise_plan` с полем узла `profile` либо `agent` и сохранёнными критериями. Для узла с существующей сессией ответ помечен `next_revision`. Приёмку по-прежнему подтверждает вызов требуемого инструмента в назначенной попытке.

### Чтение источников текущей задачи

`workflow_read_source` читает один объект в области текущего чата. `kind: "task"` выбирает привязанную задачу OneWork, `kind: "pr"` выбирает PR привязанной карточки. Оператор явно разрешает посреднику использовать указанный backend через `integrations.tasks.scopedRead: true` или `integrations.pr.scopedRead: true`. Этот доступ действует независимо от переключателей работы с доской и PR. Прямое подключение CLI использует свою конфигурацию. `kind: "document"` требует точный `address` из подтверждённого снимка задачи. Аналитик без карточки может читать ссылки из снимка своего черновика или черновика родителя.

Для явно объявленных `integrations.scopedOperations` доступны три команды.

| Команда | Вход | Результат |
|---|---|---|
| `mcp_search` | `query?` (подстрока ID или READ/VALIDATE), `offset?`, `limit?` (1–40, по умолчанию 20) | `operations:[{id,effect}]` текущей сессии и `nextOffset`. Поиск работает локально. |
| `mcp_describe` | `operation` — точный ID | `id,effect,inputSchema,evidence`. Схема задаёт аргументы публичного вызова. |
| `mcp_call` | `operation`, для READ также `address` | Чтение возвращает `status: "read"` и подтверждённое наблюдение. VALIDATE возвращает `status: "verified"` и предметное булево `passed`. При таймауте выбранной операции — `status: "unavailable"` и `reasonCode: "timeout"`. |

При каждом запросе Harness сверяет текущее разрешение и привязку подключения. READ использует точный адрес из привязки задачи или разрешения на ресурс, VALIDATE — фиксированные аргументы оператора. При изменении разрешения или credentials во время запроса результат отбрасывается. В ACP recovery действуют его собственные ограничения. Для проверки конкретного файла укажите в requiredMcp сервер, инструмент и artifactPath. Доверенная операция VALIDATE задаёт разрешённые пути, поля для пути и содержимого, фиксированные аргументы и путь к предметному вердикту. Harness сам читает файл из рабочей копии. При однозначной привязке посреднический и нативный вызовы могут подтвердить один критерий. При приёмке сверяются текущие права, вход, версия файла, попытка и ревизия. Простой ответ посредника для старого требования без artifactPath не является нативной квитанцией.

Оператор указывает доверенного читателя в локальной настройке `integrations.documentReaders`. Например, `[{ "enabled": true, "server": "docs-reader", "tool": "get_page", "urlArg": "pageUrl", "urlPrefix": "https://docs.example.invalid/specs/" }]`. Одобренная операция должна возвращать `{address, status:"read", body, readAt?}`. `tool` и `urlArg` по умолчанию имеют значения `read_document` и `url`. Префикс ограничивает область разрешённых документов. При нескольких совпавших читателях Harness возвращает недоступность. Выключатели backend и исключения роли действуют и на это чтение.

Harness записывает результат и идентификатор наблюдения с адресом, временем, сессией, задачей, ревизией и дайджестом снимка. Недоступный источник получает отдельный статус. Данные не дают права на вызов другого инструмента или запись. Если роль не имеет доступа к чтению, координатор может передать точную ссылку уже уполномоченному исполнителю своей команды и запросить подтверждённое резюме. Само резюме не заменяет наблюдение для проверки требования.

Объявленные MCP-ресурсы можно читать через разрешение `integrations.scopedOperations` в режиме `resource`. Harness проверяет назначенную роль, профиль, проект и идентичность подключения. Для точного адреса документа посредник выбирает единственный доступный `resource`, затем существующее разрешение `read` или `documentReaders`. Для подтверждённой привязанной карточки `kind: "task"` может выбрать закреплённый ресурс по её точному URL. Режим `allowUnbound` разрешает запрос точного объявленного URL из чата без карточки. Канал посредника доступен независимо от права агента менять код. [Настройка разрешений](SETTINGS.md#чтение-объявленных-ресурсов-без-регистрации-инструментов).

`inspect_context` возвращает `facilities` по запросу. `workspace_id`, `agent`, `role` (worker/researcher/reviewer), `profile` и `read_only` выбирают контекст будущего исполнителя. Роль, профиль или явный режим чтения включают предпросмотр даже в том же репозитории. Предпросмотр ограничен областью работы и режимом, допустимым при запуске. `direct` и `permissionReason` описывают разрешение, `connectionState` и `connectionSource` — отдельное наблюдение. Разрешённые серверные операции перечислены в `scopedOperations`, маршруты чтения через действующих участников — в `peerReads`. При передаче `known_fact` равного текущему `factId` сервер возвращает компактное `unchanged: true`. Повтор последнего заблокированного запроса в этой сессии даёт тот же результат до изменения видимых фактов. Недоступный маршрут (`blocked: true`) имеет машинную причину в `reason`.

`inspect_context(mcp_query)` ищет также по именам инструментов, которые CLI объявил в текущей сессии. Поле `observedTools` помогает запросить схему через `tool_search`. При отсутствии строки состояния соединение остаётся `unknown`. Пустой поиск возвращает `catalogMatch: false`. Для отложенного подключения `enableRequest` содержит параметры `mcp_enable` с действующими ревизиями. Поле `workerRoute` указывает проверенную область будущего исполнителя. ACP подключает разрешённые серверы при старте исполнителя, поскольку возможность возобновления становится известна только после запуска CLI. В Headless отложенные серверы подключаются на границе хода.

Для окна MCP текущего чата используется `GET /api/sessions/:id/mcp-discovery`. При `?nodeId=…` сервер проверяет принадлежность узла текущему плану координатора и возвращает ту же проекцию для назначенной сессии либо предпросмотр до запуска. Получение сведений не запускает CLI, MCP или worker.

### Секреты и транспорт

- Порядок выбора файла секретов: `HARNESS_MCP_SECRETS`, `CONSOLE_MCP_SECRETS`, `mcpSecretsFile`, затем `<dataDir>/mcp-secrets.json`. Поддерживаются JSON, `server/Name=value` и прежнее одиночное значение OneWork. Файлы, назначенные через env, меняет оператор.
- В HTTP-заголовках и окружении stdio действуют ссылки `${env:NAME}`, `$secret:scope/header` и `${secret:scope/header}`. Прежний экспорт `MCP_SECRET_<имя>` получает только stdio-сервер, которому принадлежит секрет. Управляемые чаты и терминалы не получают весь файл секретов.
- На Windows явный `mcp.protectSecrets: true` использует DPAPI CurrentUser при следующей записи локального файла. Его нужно читать из той же учётной записи Windows. Для отката сохраните исходный файл в защищённом месте до первой защищённой записи. На других ОС используйте файл с ограниченными правами доступа.
- Чтения и `tools/list` переиспользуют соединение до смены credentials или конфигурации, переподключения или 30 секунд простоя. Для HTTP без ID сессии соединение закрывается по завершении чтений. Мутации используют отдельный вызов. Маркеры незавершённых изменений PR и трекера блокируют повтор, если результат неизвестен. Создание PR сначала ищет уже открытый PR с той же парой веток.
- HTTPS использует доверенные корни Node по умолчанию. Явные `mcpCa` / `mcpCaFile` (либо `ca` / `caFile` сервера) дополняются корнями Node и ОС. Редиректы HTTP отключены для соединений MCP.

### Экран «Настройки» → «MCP-серверы»

Читает `GET /api/mcp/config`: путь файла секретов, откуда он взят (`env:HARNESS_MCP_SECRETS` | `env:CONSOLE_MCP_SECRETS` |
`config:mcpSecretsFile` | `default`), существует ли он, имена секретов (никогда значения), `writable` (false при пути из env),
путь и имена файла `mcpServersFrom`, и список серверов. Секреты: `PUT` / `DELETE /api/mcp/secrets/:name` — `setSecret` /
`deleteSecret` в `server/mcp-client.js` держат формат файла (JSON остаётся JSON, строки `name=value` остаются строками) и не
перезаписывают битый JSON; имя — `[\w.\-/]{1,80}`.

Список серверов = `customServers(config)`: свои серверы (`config.mcpServers`) как есть плюс серверы из `mcpServersFrom` с
`fromFile: true`. Сохранение идёт общим `PUT /api/settings` полем `mcpServers`: запись сервера из файла настроек агента сводится
к `{ enabled }` (подключение остаётся в том файле, копия бы от него отстала), своя — `{ transport, command, url, ... }`.
Литералы, похожие на креды (`findLiteralSecrets`), отклоняются с 400: значение идёт в файл секретов, в конфиг — `$secret:<имя>`.
`POST /api/mcp/check` проверяет сервер как он введён в форме (ещё не сохранён): `initialize` + `tools/list`.

## Где работает чат: папка проектов, любая папка, дополнительные каталоги

- **Папка проектов** (`workspaces.root`): если null, определяется автоматически как самый глубокий общий родитель ≥ 2 зарегистрированных
  workspace (в Настройках показывается как «Авто»). Это полноценный *workspace-папка* (`{ id, name, path, isGit: false,
  kind: 'root' }`, создаётся/обновляется при старте), стоящий первым в боковой панели как «Все проекты (<dirname>)». Чат там
  видит каждый проект под ней (типичное использование CLI «запуск в папке проектов»). Место по умолчанию для «Новый чат»,
  когда ничего не выбрано.
- **Любая папка**: `GET /api/fs/dirs?path=` → `{ path, parent, entries: [{ name, path }], roots: string[] }` (Windows:
  буквы дисков как корни; POSIX: `/` и `~`; только каталоги; скрытые каталоги пропускаются, если нет `?hidden=1`; защищено токеном,
  как и всё остальное). `POST /api/workspaces { path, kind: 'folder' }` регистрирует её (не-git допустимо), и чат
  запускается там. `db.prefs.recentFolders` (последние 10) возвращается `/api/state` как `recentFolders`.
- **Дополнительные каталоги** (GigaCode `--include-directories` / `--add-dir`, безголовая форма интерактивной `/dir add`):
  поле сессии `includeDirs: string[]` (абсолютные существующие каталоги, без дублей, исключая cwd и его предков).
  Лаунчеры gigacode/qwen/gemini добавляют `--include-directories <dir>` по разу на каталог на КАЖДОМ ходе (каждый ход — новый
  процесс, поэтому изменения применяются со следующего сообщения; лаунчер claude: `--add-dir <dir>`). Редактируется через
  `PATCH /api/sessions/:id { includeDirs }`. Автозаполнение: `includeDirs` исполнителя задачи = репозитории (или существующие рабочие деревья задач)
  остальных подзадач той же родительской задачи + явные `includeDirs` родительской задачи; координатору в
  папке проектов они не нужны. Терминальные сессии с CLI агента получают те же флаги при запуске.
  `POST /api/sessions` принимает `includeDirs`. Флаги возможностей: `folders`, `include-dirs`.
- Текст без единой буквы и с несколькими группами «??» (кириллица потеряна клиентом не в UTF-8, например Windows PowerShell 5.1
  `Invoke-RestMethod`) отвергается с 400 в `POST /api/sessions` (title, prompt), `/api/sessions/:id/messages` и
  `/api/handoff` (input, notes); одиночное «???» проходит.
- Заметки по реализации: `name` корневого workspace — имя папки (UI добавляет «Все проекты»); автоопределение использует
  только workspace-репозитории (не `kind: 'folder'`) и повторяется при добавлении/удалении workspace; `workspaceId`
  сессии — САМАЯ ГЛУБОКАЯ зарегистрированная папка, содержащая её cwd. Скрытые = имена, начинающиеся с `.` или `$`.
  `recentFolders` обновляется через `POST /api/workspaces { kind: 'folder' }` и через `POST /api/sessions` с явным
  cwd. Собственные дополнительные папки родительской задачи: `PATCH /api/tasks/:id { includeDirs }`. Некорректные `includeDirs` из API →
  400; автозаполненные, которых больше нет, отбрасываются молча, так же как устаревшие записи, когда сам harness
  правит список сессии (добавленное worker_start/worker_run дочернее рабочее дерево, удалённое рабочее дерево): это никогда
  не приводит к ошибке. worker_start / worker_run никогда не оставляют сирот: сбой после создания сессии (или рабочего дерева) удаляет её.
  Параметр маршрута с некорректной %-последовательностью → 400.
- `/api/settings` возвращает и принимает `workspaces: { root, repos }` (root: существующая абсолютная папка или null = авто;
  repos: string[]) и возвращает `rootResolved` (используемая папка проектов) + `rootAuto`; сохранение заново регистрирует
  настроенные репозитории, заново запускает определение папки проектов и рассылает `workspaces`.

## Покрытие требований и технические вопросы

Узел передаёт `worker_done` с `attemptId` и выполненными `criteria`. Native-узел записи подтверждает выполнение по фактическим результатам проверок и соблюдает явные ограничения проекта. Независимое ревью определяется требованиями и профилем риска. Для legacy-узла записи нужны настроенная проверка проекта и ревью Harness. Проверка и ревью прикреплены к снимку Git. Идентификатор раунда передаётся в `reviewAttempt`. Ревьюер может указать `verdict` и список `findings` с полями `severity` и `message`. Для совместимости принимается одна точная финальная строка `VERDICT: APPROVED` или `VERDICT: CHANGES_REQUESTED` в отчёте. Незавершённое или противоречивое ревью требует устранить причину и повторить раунд.

Сложный нативный план готовится через `workflow_prepare.coverage`. Координатор указывает `requirements: [{id, criterion, sourceRefs}]` и объясняет строки контекста через `context: [{ref, reason}]`. Непокрытые строки и `unknown` блокируют допуск. Узел `submit_plan` или `revise_plan` перечисляет свои `requirementIds` и соответствующие критерии в `acceptance`. Исполнитель получает фрагменты только назначенных ему требований. Уточнения сохраняют принятый перечень, а `retire: [{id, messageId}]` требует новое однозначное решение владельца. Он может назвать критерий или процитировать исходную строку в явной просьбе отменить пункт. Он также может ответить «Да» на адресный вопрос `Отменить требование «точная формулировка»?`. ID в `retire` подставляет координатор.

Для нескольких репозиториев `coverage.compatibility` фиксирует `mode: independent | required` и `reason`. Сопоставленный с несколькими репозиториями критерий или зависимость записи между репозиториями требуют режима `required`. Для этого режима владелец заранее задаёт команду в локальной настройке `checks.compatibility[workspaceId]`, а координатор указывает отвечающий `workspaceId`. Команда запускается в проверенном итоговом дереве этой ветки, получает список точных снимков через `HARNESS_COMPATIBILITY_CANDIDATES` и их digest через `HARNESS_COMPATIBILITY_DIGEST`. Команда проверяет переданные снимки и при успехе выводит строку `HARNESS_COMPATIBILITY_OK <digest>`. Для машинно проверяемого равенства артефактов координатор может вместо команды заранее указать `comparisons: [{requirementId, left: {workspaceId, path}, right: {workspaceId, path}}]`. Harness открывает независимый чат только для чтения и требует наблюдения чтения обоих файлов по критерию. Затем он сам сравнивает байты на принятых снимках. Результат подтверждает равенство объявленных файлов. Если доказательств совместимости нет или равенство не выражает нужное свойство, проверка блокируется. После проверки Harness повторно сверяет деревья и ревизию плана. Для одного репозитория с несколькими writer итогом служит принятый проверенный integration-снимок или его подтверждённая производная.

**Исходная цель и обязательные условия.** Harness сохраняет в плане `goalConditions` из исходной задачи и собственных сообщений пользователя. Это отдельные строки с явным заголовком («Обязательно:», «Критерий приёмки:», «Required:», «Must:») и текстовые условия, уже дословно привязанные к критериям узла. Цитаты и примеры внутри ограждённых блоков кода пропускаются. Остальной текст остаётся в исходном задании. Сопоставление формулировок не вызывает модель.

При финальном `worker_done` координатора проверяются обязательные результаты, текущие снимки и квитанции. Отчёт узла чтения, в котором исполнитель лишь перечислил критерии, не подтверждает обязательную проверку. В нативном процессе сохраняется связь проверки с ревизией, попыткой и полным набором условий. Открытое противоречие, непроверенный пункт или устаревший результат удерживают финальную приёмку. Независимые узлы продолжают работу.

`revise_plan` позволяет перенести обязательный MCP-вызов на другой узел того же проекта с сохранением цепочки до потребителя. Замена обязательного вызова необязательным, ослабление проверки ответа или исключение узла с подтверждённым дефектом требуют устранения проблемы либо адресного решения пользователя. Для отмены применяется существующая форма «Отмени требование «…»» или утвердительный ответ пользователя на соответствующий вопрос. Явная замена «Замени требование «старое» на «новое»» привязывает новое условие к сообщению пользователя; работа по нему должна получить своё подтверждение. При одинаковых метках используйте `ID узла: условие`. Для MCP метка имеет вид `сервер/инструмент путь=значение`; отказ `revise_plan` показывает точную метку. Обычная смена реализации или повтор проверки сохраняет исходное условие. Результаты независимых узлов остаются привязаны к прежним попыткам.

**Проверка внешнего инструмента.** `worker_start`, а также узлы исполнителей в `submit_plan` и `revise_plan` принимают `requiredMcp` и `optionalMcp` — массивы до 16 записей `{server, tool?, expect?}`. Имена относятся к подключениям CLI исполнителя. При одном `server` достаточно подходящего вызова любого его инструмента. Например, `{"server":"validator","tool":"validate","expect":{"path":["valid"],"op":"equals","value":true}}` требует соответствующего значения из структурированного результата. Отсутствующий показатель оставляет состояние `unknown`. Явные отрицательные поля результата (`valid:false`, `ok:false`, `passed:false`, отрицательный `verdict`) и ошибка инструмента дают `failed`. Harness проверяет также `structuredContent` и JSON в текстовых блоках MCP. Отчёт работника и само наличие имени в каталоге не служат свидетельством. В доказательстве сохраняются ID наблюдения, ход и попытка.

Доступ вычисляется для роли, режима и каталога конкретного исполнителя. Явно запрошенный ресурс с режимом `on_request` включается только с разрешения политики. Необязательный ресурс не удерживает узел и не участвует в приёмке. У планового узла при запрете обязательного ресурса будет `pending`, `waitReason: required_mcp` и запись `mcpRequirements` с причиной. Изменение настроек MCP или повторная отправка того же плана инициирует сверку. Предварительная сверка не подключается к MCP. Неизвестный статус разрешает попытку, приёмке нужен успешный вызов.

Чтобы сохранить результат генерации при недоступности валидатора, выделите генерацию и проверку в два узла. Укажите генерацию как зависимость валидатора и назначьте `requiredMcp` проверяющему узлу с подходящими полномочиями. Независимые узлы продолжают работу. Если единый узел успел создать файлы, его дерево сохраняется, а `mcpCheckpoint` отмечает проверенный локальный снимок без приёмки результата. После исправления доступа в текущей попытке можно повторить вызов и `worker_done`. Для уже остановленной проверки `revise_plan` с текущей `revision`, узлами и `retryMcp` с ID узла создаёт новую попытку с пересмотром зависимостей. Неизменившиеся независимые результаты сохраняются.

**Общие файлы в узле интеграции.** Узел `integration` учитывает пересечение объявленных областей и фактическую правку одного файла разными авторами. Учёт фактических совпадений без `writePaths` действует у новых узлов с `integrationVersion: 2`. Harness сверяет базу, принадлежность физических деревьев, исходные HEAD и отпечатки принятых правок. В отдельном detached worktree он строит для каждого автора снимок из допущенных файлов. Чистый разрешённый коммит используется по исходному SHA. Для незакоммиченных правок создаётся коммит-снимок с исходным HEAD в родителях.

Harness использует локальный Git с `merge-tree --write-tree --merge-base` и `check-attr --source`. Для трёх и более исполнителей каждая пара объединяется относительно исходной общей базы. Исполнитель интеграции получает цели, критерии, базу, все SHA и пути конфликта. Проверка проекта и ревью привязаны к общему HEAD. При неудаче действуют бюджеты раундов проверки и ревью. Зависимый узел с `checkpointPaths` может получить проверенные файлы в новом дереве. Публикация этого HEAD требует отдельного действия пользователя.

В `plan_status.nodes[].integrationOutcome` поля `base`, `head`, `contributors[{nodeId,head,snapshot}]`, `paths` и `conflicts` описывают входы и результат. Поле `mergeKind` сохраняет первичный результат Git, `kind` отражает состояние проверки. При точных совпадениях есть `identicalPaths`, при неуспехе команды — `failedCheck` с HEAD и кодом. В состоянии `requirement_conflict` поле `assertions` содержит ссылки на наблюдения несовместимых проверок равенства одного требования с одним инструментом, входом и полем результата. При перезапуске Harness сверяет дерево, HEAD и владельца попытки. Неизвестный исход удерживает узел до сверки.

Git сопоставляет строки. Похожие методы, одинаковый путь, сходные формулировки и успешное текстовое слияние сами по себе не подтверждают поведение. Идентичность байтов относится только к конкретному файлу. Смысл остальных требований устанавливают функциональные проверки, наблюдения, ревью и при необходимости уточнение у владельца требований. Вызовы обычных инструментов не запускают дополнительную модель для такого анализа.

Обычный `ask` управляемого узла требует ответа пользователя. Для необязательного вопроса `blocking: false` сохраняет адресную карточку и сразу возвращает ID, а независимая работа продолжается. Несвязанные сообщения остаются в очереди.
Технический вопрос с `answer_authority: "technical"`, `fact_key` и `source_nodes` привязывается к независимым узлам чтения и конкретной ревизии плана. Координатор сверяет принятые отчёты через `worker_inspect` и передаёт дословное согласованное значение в `answer_question` вместе с `plan_revision`. Противоречие, незавершённый источник и изменившееся дерево блокируют такой ответ. `question_list` показывает подтверждённое решение с ID источников и попыток в пределах рабочей области и актуальной ревизии. Нативный ACP-вопрос при необходимости закрывается на стороне провайдера и ответ передаётся текстом в следующий ход. Владелец может поручить координатору одноразовые разрешения на чтение в рабочем дереве управляемой попытки. Координатор использует `approval_list` и `resolve_approval`, а решение о доступности операции по-прежнему принимает провайдер.

## Вопросы агента и запросы разрешений

**Вопросы.** (а) `ask` harness (MCP) — уже есть: вопрос + `options`, `waitingFor: 'answer'`, ответ доставляется следующим
сообщением. (б) Собственный структурированный инструмент вопросов CLI: имена tool_use, перечисленные в `agents.<id>.questionTools` (по умолчанию для gigacode
`["ask_user_question", "ask_user", "AskUserQuestion"]`, ПРОВЕРИТЬ настоящее имя), нормализуются в Message
`{ kind: 'question', question: { id, text, options: [{label, description?}], multiSelect } }` + `waitingFor: 'answer'`;
всё, что CLI возвращает на этот вызов в безголовом режиме, скрывается; выбор пользователя доставляется как «Ответ на вопрос «…»: …».
(в) Контекстный блок harness говорит агенту: «вопросы человеку — через mcp__harness__ask (варианты в options): вызов ждёт ответа и возвращает его; если вернулся без ответа — заверши ход».

Сессия передаёт `openQuestionRefs` с адресом исходного вопроса `sessionId + questionId + turn`, даже если сообщение показано в чате координатора. Входящие и их счётчики учитывают один запрос на адрес. Отметка уведомления о прочтении не закрывает вопрос или запрос разрешения.

**Разрешения, безголовый транспорт (по умолчанию).** CLI не может ждать подтверждения в режиме `-p`, поэтому отказывает. Нормализатор
обнаруживает отклонённый вызов инструмента (tool_result `is_error`, текст которого соответствует `agents.<id>.denialPattern`, по умолчанию
`/(requires? (user )?(approval|confirmation)|not allowed|denied|permission|подтвержд|запрещ)/i`, ПРОВЕРИТЬ настоящую формулировку) и
выдаёт Message `{ kind: 'permission', permission: { id, tool, input, reason, transport: 'headless',
options: [{id:'allow_once',label:'Разрешить один раз'}, {id:'allow_session',label:'Разрешать в этой сессии'},
{id:'reject',label:'Запретить'}] } }`, у сессии `waitingFor: 'permission'`. `POST /api/sessions/:id/permission
{ permissionId, optionId, note? }`: allow_once → следующий ход с режимом подтверждения на один шаг мягче
(`plan→default→auto-edit→auto`, по порядку `approvalModes`) только на этот ход + сообщение «Разрешаю: выполни <tool> <input
summary>»; allow_session → PATCH session.approvalMode на этот режим + то же сообщение; reject → сообщение «Не выполняй это
(<tool>); найди другой путь или спроси». После этого карточка показывает принятое решение.
**Заменено на целевой машине (подтверждено: `auto` работает как `auto-edit`, который никогда не разрешает `run_shell_command`, поэтому эскалации
некуда идти) — безголовые разрешения теперь строятся на белом списке:** текст отказа `requires permission to use "<tool>"`
называет инструмент; карточка несёт `permission.pattern` (shell → `run_shell_command(<первое слово команды, не cd>)`, например
`cd /d X && git status` → `run_shell_command(git)`; другие инструменты → имя инструмента), `answered`/`resolved`/`resolvedAt`.
allow_once → разрешение на один ход (`session.grantsOnce`, расходуется следующим ходом); allow_project («Разрешать всегда в этом
проекте», предлагается только для сессии с `workspaceId`) → `db.prefs.allowedToolsByWorkspace[workspaceId]`, подмешивается в
каждый ход каждой сессии этого проекта; `/api/settings` возвращает, а PUT заменяет `permissions: {
allowedToolsByWorkspace: { <workspaceId>: string[] } }` (неизвестные id workspace → 400); allow_session → `session.allowedTools`
(PATCH `/api/sessions/:id { allowedTools }` правит его); обе доставляют «Разрешено: повтори <tool> <input summary>» (в очередь, если
ход ещё идёт). Каждый безголовый ход передаёт `agents.<id>.allowedTools` (Настройки «Разрешённые команды») ∪
`session.allowedTools` ∪ разовые разрешения как `agents.<id>.allowedToolsFlag` (по умолчанию для gigacode/qwen `--allowed-tools`,
ПРОВЕРИТЬ), повторяемый для каждой записи (`allowedToolsJoin: "comma"` соединяет их через запятую). Режим подтверждения повышается только для инструмента
редактирования в режиме plan/default. Отказ субагента повторно выдаётся в РОДИТЕЛЬСКОМ чате (`from` = сессия субагента,
`permission.fromSubSessionId`, текст «субагент <type>: <tool>»); разрешение применяется к следующему ходу родителя. Повторяющееся
предупреждение stderr — одно сообщение ⚠ на сессию со `count`; статусы MCP из init сохраняются как `session.mcpStatus`. В ACP init со статусами нет: в начале хода `session.mcpStatus` — серверы, переданные запуску (`runMcpNames` в `server/launchers.js`: `~/.gigacode/settings.json`, `.gigacode/settings.json` рабочей папки и файл запуска, без `mcp.excluded`), со `status: "configured"`; сервер становится `"connected"`, когда его инструмент ответил без ошибки (для harness — и когда CLI запросил его инструменты). Тёплый процесс сохраняет увиденное, новый начинает заново.

**Разрешения, транспорт ACP (`agents.<id>.transport: "acp"`, ПРОВЕРИТЬ для GigaCode `--acp`).** Один долгоживущий процесс на
сессию (`<cli> --acp [--approval-mode m] [--model m] [--include-directories …]`), JSON-RPC 2.0 поверх stdio (ndjson):
`initialize` (clientCapabilities fs.read/write true, terminal false) → `session/new {cwd, mcpServers:[harness + agentMcpServers]}`
(или `session/load {sessionId}`, когда агент поддерживает loadSession и у нас есть externalSessionId). Чат начинает работу с одним
сервером `harness`: трекер и PR ему не нужны, чтобы открыться, а `harness` несёт `timeoutMs` — сколько CLI готов ждать ответа
инструмента (`mcp.harnessTimeoutMs`, по умолчанию 3600000, 0 — без таймаута). Свои MCP-серверы человек подключает в
`~/.gigacode/settings.json`: их читает сам CLI. Дальше на каждое сообщение
`session/prompt {sessionId, prompt:[{type:'text',text}]}`; уведомления `session/update` отображаются в те же Message
(agent_message_chunk → дельта текста ассистента, agent_thought_chunk → рассуждение, tool_call/tool_call_update → инструмент (вызов может прийти с rawInput {}, а его настоящий ввод — в более позднем
tool_call_update: карточка, а для вызовов agent — название чата субагента и сообщение задачи, заполняются тогда), plan →
системная заметка о плане); в режиме «Полный доступ» (approvalMode auto/yolo/bypassPermissions) harness сам отвечает на каждый
`session/request_permission` вариантом «разрешить один раз» (никогда «всегда»: это пишет настройки CLI), без карточки; запрос,
несущий собственный вопрос CLI (его toolCallId — вызов инструмента вопроса, или rawInput.questions), — ОДНА
карточка вопроса: запрос остаётся удержанным (агент ждёт), ответ человека отклоняет его, тихо завершает ход (без
«Остановлено») и уходит следующим сообщением; иначе `session/request_permission {toolCall, options[{optionId,name,kind}]}` → Message `permission` с
вариантами агента (`transport: 'acp'`), JSON-RPC запрос удерживается, пока `POST /api/sessions/:id/permission`
не ответит `{outcome:{outcome:'selected', optionId}}` (или `cancelled` по Stop); `fs/read_text_file` / `fs/write_text_file`
обслуживаются внутри cwd/includeDirs; Stop → `session/cancel`; процесс лениво перезапускается, если умирает (load или новая сессия +
системная заметка). То же разрешение identity/лаунчера, что и в безголовом режиме. Тесты покрывает мок ACP-агента (`scripts/mock-acp-agent.js`).
`session/load` пробуется 3 раза с паузой 3 с; новая сессия на месте незагрузившейся получает с первым промптом преамбулу харнесса и
`recapText` (задача, изменённые файлы, последние реплики; слэш-команда остаётся первой). ACP ничего не сообщает о MCP-серверах
агента: харнесс отмечает `GET /api/agent/tools` от моста `harness-mcp` с заголовком сессии (`mcpSeen`); процесс ACP, проработавший
`session.mcpGraceSec` (по умолчанию 60) без такого запроса, получает одну на процесс системную заметку «не подключились MCP-серверы»
(проверка в конце хода и при `result`). «Сбросить статус» у неработающего чата отпускает его процесс ACP: следующее сообщение
запустит новый (MCP заново, контекст через `session/load`). Очередь склеивается `promptOf`: сообщение со слэш-командой идёт первым.
Флаги возможностей: `questions`, `permissions`, `acp`.
Два таймаута MCP настраиваются в «Настройки → Подключения» (`mcp.acpStartTimeoutMs`, по умолчанию 30000, — сколько ждать первых
событий от `initialize` нового процесса ACP; `mcp.harnessTimeoutMs`, по умолчанию 3600000, — `timeoutMs` сервера `harness`,
сколько CLI ждёт ответа инструмента; оба обязаны быть положительными числами, PUT `/api/settings` возвращает их в `mcp`).

Состояние реализации: вопросы (а–в), безголовые разрешения и транспорт ACP реализованы (флаги `questions`,
`permissions`, `acp`; `server/acp.js`, `scripts/mock-acp-agent.js`). Замечания по ACP: процесс запускается со stdio-каналами
(не может пережить harness), stderr идёт в `runs/<sid>/acp.err.txt`, `initialize` должен ответить за
`firstEventTimeoutMs`; повторы `session/update` во время `session/load` отбрасываются (в транскрипте они уже есть); неудавшийся
load или агент без `loadSession` → `session/new` + системная заметка; содержимое diff становится `--- path / +++ path`
с полным старым/новым текстом (без минимальных блоков); Stop помечает открытые карточки ACP как `resolved: 'cancelled'`; ответ ACP — не
новое сообщение (агент продолжает тот же промпт), а запоздалый ответ → 409. `session.pid` остаётся null для ходов ACP, поэтому
`stalled` к ним не применяется. Работающий ход ACP при перезапуске harness получает `interrupted` (восстановление); следующее сообщение
снова запускает процесс через `session/load`.

В `/api/settings` профиль агента задаёт `acpMaxLoaded` (1–50, по умолчанию 8 процессов с учётом запуска и завершения),
`acpMaxWarm` (0–50, по умолчанию 2 простаивающих процесса) и `acpIdleMin` (30 минут по умолчанию).
Значение 0 или null у `acpIdleMin` отключает таймер. Прежнее имя `acpIdleTimeoutMin` также поддерживается.
Для освобождения памяти пул сначала выбирает давно простаивающий процесс с подтверждённой поддержкой `session/load`.
Работающий запрос, разрешение, фоновая команда или неопределённый результат операции удерживают процесс.
После успешной сверки в новой сессии ACP старая квитанция `unknown_delivery` перестаёт удерживать новый процесс.
Для этого нужны одна снятая с работы сессия провайдера на исходном ходу, совпадение попытки сверки,
идентификаторов сообщения и очереди, а также прямая запись пользователя в истории того же чата.
Внутреннее поле квитанции `retiredAcp` хранит чат и прежний ID сессии провайдера.
Для прежней базы при первой загрузке подтверждённой сессии дополнительно сверяются
номер прерванного хода из контрольной точки, непосредственно следующий успешный ход
и порядок временных отметок. При неполных данных квитанция продолжает удерживать процесс.
Статус квитанции, счётчик неизвестных исходов и защита от повторной доставки сохраняются.
Незавершённые внешние операции, отсутствие `session/load` и другие причины удержания проверяются отдельно.
При нехватке безопасных кандидатов новые чаты остаются в очереди до появления места.
После автоматической выгрузки сообщение отправляется только после загрузки того же ID сессии у того же провайдера.
Ошибка загрузки оставляет ввод в очереди. В состоянии чата `acpConnection` показывает состояние подключения, PID,
причину удержания, ожидание места и причину последней выгрузки.

В `GET /api/runtime/resources` счётчики очереди и подключений читаются после замера памяти и обновляются даже при повторном использовании замера ОС. У профиля с очередью из-за ACP появляются поля `waiting` (сколько запусков ждут подключения), `occupied` (занято с учётом запуска и завершения) и `held` (число простаивающих подключений по причинам удержания). `warm` включает защищённые от выгрузки подключения. В `held` попадают только фиксированные категории. Неизвестная ошибка попадает в `protected` без текста диагностики. Когда ожидания нет, дополнительные поля отсутствуют.

Поставляемый профиль GigaCode предпочитает ACP через `defaultTransport`. Явный `transport` имеет приоритет. Начатый чат сохраняет свой `session.transport`, интерфейс чата показывает это значение. При восстановлении старого чата Harness берёт транспорт из предыдущего запуска или из ранее действовавшей настройки. Обнаружение моделей агента ACP спрашивает тёплый процесс в скрытой дополнительной сессии
(без холодного старта); если его нет, работает в безголовом режиме, как раньше. Исключения MCP для запусков harness: `agents.<id>.mcpExclude`
(никогда не `harness`) записываются в настройки запуска под ключом `agents.<id>.mcpExcludeKey` (по умолчанию `mcp.excluded` —
GigaCode читает только его, верхнеуровневый `excludeMCPServers` игнорирует; старый ключ можно задать явно); `GET /api/agents/:id/info` → `mcpServers: [{ name, status,
excluded }]` из последнего init для переключателей. Замечания: ответ карточки вопроса — обычное сообщение
(`POST /api/sessions/:id/messages` с «Ответ на вопрос «…»: …»); любая доставка в сессию снимает `waitingFor`
'answer'/'permission'; открытая карточка вопроса сессии получает `question.answered: true, answer, answeredAt` (текст
после префикса «Ответ на вопрос «…»: »), а её уведомления `question` получают `answered: true, read: true`
(повторно отправляются кадрами `notify`). Ответ на разрешение также выставляет на карточке `permission.resolved` + `permission.choice` (id
выбранного пользователем варианта; у отменённых карточек `resolved: 'cancelled'` и нет choice) (+ `resolvedAt`). Архивирование
сессии отменяет только карточки внутри неё; карточка субагента, повторно выданная в родителе, остаётся открытой (разрешённая там,
она применяется к следующему ходу родителя). Второй ответ →
409; `note` добавляется к доставленному сообщению. allow_once выставляет `session.approvalOnce` (расходуется следующим ходом).
У мок-агента есть `#deny <tool>` и `#question <q> | <option> | …`.

## История сессий CLI (сессии, начатые вне harness)

В заголовке, тексте, аргументах и выводе инструментов просмотр и импорт маскируют распознаваемые учётные данные. Исходная запись CLI остаётся в исходном виде.

GigaCode записывает чаты (`chatRecording: true`) — ПРОВЕРИТЬ расположение/формат; ожидается стиль Gemini/Qwen
`~/.gigacode/tmp/<projectHash>/chats/*.json` (`{ sessionId, projectHash, startTime, lastUpdated, messages: [{ id,
timestamp, type: 'user'|'gemini'|'assistant'|…, content, toolCalls?, thoughts?, model?, tokens? }] }`, projectHash = sha256
пути корня проекта), либо через `gigacode sessions …` (ПРОВЕРИТЬ подкоманды, например список в JSON).
- Конфигурация `agents.<id>.history: { dirs: ["~/.gigacode/tmp/*/chats"], command: null }` (glob каталогов чатов; или команда CLI,
  возвращающая JSON); терпимый читатель: любой файл JSON/JSONL с id сессии + массивом сообщений; неизвестные формы перечисляются с
  `raw: true` (название из имени файла) вместо ошибки.
- `GET /api/history?cwd=` → `[{ id, agent, cwd, title (первое сообщение пользователя, 80 символов), startedAt, updatedAt, messages,
  model, file, linkedSessionId }]` для сессий, чей путь проекта (из записи или projectHash = sha256(path) от
  cwd и корня его рабочего дерева) совпадает; кэшируется по mtime файла; читается асинхронно и только из папок
  `<hash>/chats` этого проекта плюс папок, чьи записи явно называют этот cwd (индекс явных cwd для каждой папки,
  перестраивается при изменении mtime папки); `GET /api/history/:agent/:id/messages?cwd=…` (необязательная подсказка для поиска сначала в папках проекта) → Messages (те же
  формы, что у транскриптов; user/assistant/thought/tool, только чтение).
  С параметрами `offset` (с нуля) или `limit` (1–200, по умолчанию 80) ответ содержит `{ items, total }`.
  Нумерация и идентификаторы соответствуют полному транскрипту. Импорт берёт всю запись.
- `POST /api/history/:agent/:id/continue { cwd }` → создаёт (или возвращает уже связанную) чат-сессию harness с
  `externalSessionId = id`, этим cwd и агентом, транскрипт предзаполнен из истории (помечен как импортированный), поэтому следующее
  сообщение запускает `--resume <id>`; выставляется `linkedSessionId`. Флаг возможности `cli-history`.
- Реализация (`server/history.js`): globs в `dirs` допускают `*` в любом сегменте папки; читаются файлы `*.json`/`*.jsonl`;
  собственные `cwd`/`projectRoot` записи приоритетнее хэша; хэш проверяется для cwd и его основного рабочего дерева (в
  Windows с обоими регистрами буквы диска); у JSON-записи без `projectHash` берётся имя её папки `<hash>/chats`. Записи CLI
  `info`/`error` пропускаются; рассуждения `{ subject, description }` становятся по одному сообщению-рассуждению; вызовы инструментов используют
  `displayName`/`args`/`resultDisplay`. Импортированные сообщения несут `imported: true` и ход 0; у чата выставляется `historyId`.
  `history.command` (список через CLI) принимается в конфигурации, но пока не запускается — ожидается настоящий вывод
  `gigacode sessions` (ПРОВЕРИТЬ, открытый вопрос 12 в GIGACODE-FACTS).

## Стратегия разрешений для GigaCode (без yolo): работать без постоянных запросов

В GigaCode нет yolo; безголовый режим отказывает во всём, что не разрешено заранее. Три слоя, чтобы задача выполнялась от начала до конца без присмотра:
1. **«Полный доступ» = auto-edit + белый список по умолчанию; `auto` + песочница рабочего пространства — ПО ЖЕЛАНИЮ**
   (`agents.gigacode.autoSandbox: null` по умолчанию — песочница заметно замедляла запуски на реальной машине;
   Настройки → «Песочница для «Полного доступа»» задаёт `"workspace"`, задокументированный в CLI `settings.tools.sandbox`).
   Когда песочница включена, её область — cwd сессии (+ includeDirs); поэтому задача, запущенная в
   корне проектов, охватывает каждый репозиторий и `<repo>-worktrees`. При отказе песочницы выбранные параметры запуска сохраняются.
   Подтверждённый отказ до отправки сохраняет исходные сообщения в очереди до явного повтора. Ошибка инструмента
   «GigaCode sandbox: …» (например, `acl-object-hardlink (Win32 50)`) записывается в диагностику. Если ход прервался уже после
   отправки, доставка остаётся неопределённой и исходное сообщение не повторяется.
2. **Белый список по умолчанию** (`agents.gigacode.allowedTools` по умолчанию): `run_shell_command(git)`, `(mvn)`, `(mvnw)`, `(gradle)`,
   `(gradlew)`, `(npm)`, `(npx)`, `(node)`, `(java)`, `(python)`, `(py)`, `(pytest)`, `(dir)`, `(ls)`, `(type)`, `(cat)`,
   `(findstr)`, `(rg)`, `(where)`, `(echo)` — передаётся на каждом ходе в auto-edit/default (не в plan), чтобы привычные команды
   никогда не запрашивали подтверждение. Пользователи правят его в Настройках.
3. Оставшиеся отказы → «Разрешить и повторить» (разовые / на сессию разрешения в белом списке) или ACP (настоящее ожидание), если он включён.
Действующий режим + песочница + белый список, использованные ходом, записываются в пользовательское сообщение хода (`runInfo`) и показываются
во всплывающем окне заголовка чата без подсказок «Как запущен агент».
Реализация: значения по умолчанию лаунчера gigacode — `autoSandbox: null`, `approvalModeMap: { auto: "auto-edit" }`
(применяется только без песочницы) и `allowedTools` = список выше (qwen: тот же список, без песочницы); значение в конфигурации агента
переопределяет их (`autoSandbox: null` = без песочницы). Список по умолчанию попадает только в ходы auto-edit/default (auto
под песочницей в нём не нуждается, plan только читает); `allowedTools` чата и разовые разрешения добавляются в любом режиме.
Диагностика `sandboxBroken` (`at`, `phase`, `error`) доступна в `GET /api/agents/:id/info` и `/api/settings`.
`POST /api/agents/:id/sandbox/recheck` сбрасывает диагностику. Отправка очереди остаётся отдельным действием.
`runInfo` = `{ cliMode, sandbox, allowedTools, model, transport,
includeDirs }` в последнем пользовательском сообщении хода.

## Состояния активности сессии (что показывает UI)

Сессия получает `lastEventAt: number | null` (последнее событие stdout текущего хода), `waitingFor: 'answer' | 'auth' | null`
(выставляется, когда сессия вызвала `ask` и ответ ещё не доставлен, либо при фазе auth) и `stalled: boolean` (на стороне сервера:
running И phase !== 'auth' И нет событий в течение `session.stallSec` (по умолчанию 300, в /api/settings), пока pid жив;
пересчитывается каждые 15 с; переключения рассылаются). Производное состояние UI в порядке приоритета:
`waiting_answer` (waitingFor) → `stalled` → `starting` (phase starting/auth) → `running` → `error`/`failed` → `stopped` →
`done` (worker_done done) → `exited` (терминал) → `idle` (ход закончен, готов к следующему сообщению).
Реализация: `waitingFor` может также быть `'permission'` (карточка безголового отказа); `/api/settings` отдаёт и принимает
`session: { stallSec }` (целое ≥ 30); период перепроверки — `session.stallCheckSec` (только в конфигурации, по умолчанию 15); любое событие
сбрасывает `stalled`; `lastEventAt` сам по себе не рассылается (он едет со следующим кадром сессии). Флаг возможности `activity`.
- Для пользователя ход заканчивается на `result`, а не на выходе процесса (GigaCode задерживается на много секунд после `result`: MCP-серверы
  завершаются, запись чата, телеметрия): статус → idle (или done/failed, как раньше), phase null,
  `turnClosing: true`, пока процесс ещё жив; логика после хода (эскалация автоотчёта, цикл ревью) выполняется
  тогда. Процесс остаётся под наблюдением не дольше `agents.<id>.exitGraceMs` (по умолчанию 8000) после `result` — независимо от того, есть ли
  сообщение в очереди, — затем дерево убивается (с защитой, killReason `post_result_linger`); сообщение в очереди запускает
  следующий ход, когда процесс завершился; длительность задержки пишется в `runs/<sid>/stderr.log`. Stop для задержавшегося процесса только
  завершает его (без «Остановлено»); архивирование / DELETE сессии, процесс которой только задерживается, не отклоняются (он завершается).
  `turnClosing` сбрасывается при запуске хода и при каждом старте harness (задержавшийся процесс не отслеживается через
  перезапуск). Ошибка, пришедшая вместе с result (причина остановки ACP `max_tokens`, …), всё равно показывается (сообщение error,
  статус `error`), когда процесс завершается.
- `lastEventKind`: `text_delta` | `assistant_final` | `thought` | `tool_running` | `tool_done` | `result` (кадры сессии
  отправляются при его изменении) — UI пишет «Завершает ход…» вместо «Пишет ответ».
- Кольцо контекста: `session.context = { tokens, at, model, lastTurn: { input, output, cacheRead } }` из usage последнего шага
  главного агента (перезаписывается на каждом шаге, сохраняется, кадр сессии не чаще раза в секунду; шаги встроенного субагента
  не учитываются). tokens: GigaCode/Qwen/Gemini (стиль OpenAI, cache_read внутри input) = input + output; claude
  (стиль Anthropic) = input + cache_read + cache_creation + output; ACP: `usage` результата промпта, когда есть
  (ПРОВЕРИТЬ). В `contextWindow` объединённого каталога и сессии указаны число токенов, источник, точность, время наблюдения и признак
  устаревания. Суффикс «262k» и округлённый отчёт CLI показываются как оценки. Заполнение и порог автосжатия рассчитываются по
  свежему точному окну только для расхода фактической модели. Реальная ошибка переполнения по-прежнему запускает предусмотренное восстановление.
  Открытие панели и завершение хода не создают дополнительный запрос к CLI. Кнопка обновления запрашивает один замер в свободном профиле.
  `GET /api/sessions/:id/context?detail=1` читает кэш без запуска процесса. Явный `refresh=1` запрашивает /context detail, а `detail=0`
  запрашивает /context. Номинальное окно сохраняется по фактическому ID и профилю CLI. Разбивка дополнительно привязана к чату, инструментам,
  состоянию и сжатию. Изолированный замер отдаёт `estimatedUsed` и `estimatedFree` отдельно от активных значений. Новый ход прерывает
  замер до своего запуска. Явный /context в текущем чате может добавить родную политику с `policyScope: 'active'`.
  Для GigaCode 26.11.141 наблюдался headless-ответ `Command executed successfully.` без чисел и вызовов модели. Сервер запоминает такую
  неподдерживаемую форму на час для профиля CLI и команды. Числа, доступные в интерактивном TUI, не переносятся в headless-результат.
  Приоритет окна: наблюдение каталога CLI, детализация, предыдущее наблюдение того же профиля, окно из настройки модели, общий fallback.
  Приблизительные, устаревшие и настроенные значения не разрешают команду автосжатия Harness по порогу.
  `session.contextGauge` и `report.gauge` содержат общий расчёт от Auto threshold подтверждённой нативной политики или от effective.
  `ContextRing` всегда показывает кольцо. При неизвестном размере окна сохраняется пунктирный контур, расход доступен в подсказке без процента.
  В подсказке и подробностях видна загрузка модели с учётом срока действия замера.
  Исходные числовые подписи CLI передаются в `displays` и `items[].display`, а процент и остаток вычисляются отдельно.
  Подтверждённая нативная политика сохраняется по модели и профилю независимо от срока жизни разбивки. При нативном авто
  Harness не добавляет свою предупредительную компакцию в очередь. Ошибка переполнения по-прежнему обрабатывается отдельно.

## Ничего не теряется при перезапуске (harness, браузер, ПК)

Долговременное состояние (всё в `<dataDir>`, атомарная запись):
- При повреждении или потере `db.json` хранилище восстанавливает проверенный `db.json.bak` и добавляет уведомление.
  Аналогично восстанавливается `<sid>.json` с сообщениями. Ошибка обеих копий требует ручного восстановления.
  Исправная резервная копия обновляется перед заменой основного файла максимум раз в 10 секунд.
  Пока агент пишет, транскрипт целиком не переписывается: изменённые сообщения дописываются в журнал `<sid>.jsonl` (одна строка —
  последняя версия сообщения), а вывод терминала дописывается в конец `terms/<sid>.log`. Целиком файл переписывается в конце хода,
  при остановке или когда журнал больше 4 МБ; при загрузке журнал накладывается на транскрипт (оборванная строка пропускается).
  Отложенная запись `db.json` во время стриминга выполняется не чаще раза в секунду. Подтверждение доставки, конец хода и остановка могут записать его раньше. Иначе три агента с длинными чатами давали ~90 МБ/с записи (и проверку
  антивирусом каждого файла) — процессор был загружен на 100%.
- Очередь доставки сессии сохраняется (`session.queue: [{ id, from, text, at, recorded? }]`, а не только счётчик); после
  перезапуска отправляются доставки в очереди простаивающих сессий, а у переподключённых работающих сессий они ждут конца хода.
- Ход, процесс которого так и не запустился (ошибка запуска, отсутствующий cwd, неизвестная модель, …), возвращает свои сообщения в начало
  очереди (`recorded: true`: уже в транскрипте, не повторяются) и сообщает «Сообщений в очереди: N — уйдут со
  следующим сообщением или после смены модели.»; автоматического цикла повторов нет: следующая доставка, `PATCH { model }` или
  перезапуск отправляет их; Stop очищает их.
- Длинные промпты: промпт длиннее ~24 000 символов (Windows ограничивает командную строку 32 767) записывается в
  `runs/<sid>/prompts/prompt-<turn>.md`; argv получает строку слэш-команды (если промпт начинается с `/`, она остаётся
  первой) + «Полный текст сообщения: <path>» + инструкцию прочитать его, а эта папка добавляется в
  `--include-directories` CLI на этот ход (CLI читает только внутри каталогов своего рабочего пространства). Промпты ACP это не затрагивает.
- Хранилище: неудавшаяся запись (файл удерживается антивирусом) оставляет свой ключ «грязным» и повторяется через 1 с; `db.json` — компактный
  JSON; одно лишь положение чтения (`turnOffset`) сохраняет db.json не чаще раза в 2 с (при сбое могут перечитаться ≤ 2 с событий);
  в памяти остаются не более 50 транскриптов (LRU; никогда не тот, у которого идёт ход); счётчик ходов — `session.turnCount`.
- Идентичность при переподключении: при запуске harness записывает `pidStartedAt` (Windows: время создания процесса через
  `Get-CimInstance Win32_Process` / запасной `wmic`; Linux: `/proc/<pid>/stat` starttime + время загрузки; macOS: `ps -o lstart=`);
  реализация: отметка при запуске — `Date.now()` в Windows/macOS (равна времени создания в пределах допуска, без
  PowerShell на каждый ход) и значение `/proc` в Linux (те же часы с обеих сторон); запрос к ОС выполняется только при старте и
  перед Stop переподключённого хода (кэш 10 с);
  при старте `running` сессия переподключается, только если pid существует И время его запуска совпадает (±2 с); иначе ход
  завершается по оставшемуся файлу вывода (или помечается прерванным с системной заметкой) — повторно использованный pid никогда не принимается
  и никогда не убивается. Stop для переподключённой сессии перед убийством повторно проверяет идентичность. То, что оркестрация уже обработала в
  ходе (`worker_done` → `session.turnFlags`), сохраняется, поэтому переподключённый ход никогда не отчитывается дважды.
- До чтения базы процесс занимает каталог `.store-writer` атомарным переименованием непустой заявки.
  При аварийном завершении следующий писатель проверяет PID владельца и уникальную заявку. Каталог старой
  заявки сохраняется, чтобы второй претендент при одновременном запуске не снял новую блокировку.
  `server.json` и `/api/health` используются для поиска работающего экземпляра.
- Ожидания оркестрации: ожидания `worker_run`/`agent` не хранят состояния на сервере (сессия исполнителя сохраняет `parentId`,
  `waiter: true` и свой `report: { status, summary, at }`); `mcp/harness-mcp.js` продолжает длинный опрос `worker_wait` с
  отступом через перезапуски сервера до общего таймаута, поэтому вызов инструмента оркестратора переживает перезапуск harness.
  Каждый `worker_done` сохраняет `session.report` (он заменил `runResult`). Запуски агентов получают `HARNESS_SERVER_JSON`: harness-mcp
  читает из него текущий URL при каждом вызове (перезапущенный harness может слушать в другом месте); нет файла = harness не работает → повтор
  (`HARNESS_RETRY_MS`, по умолчанию 2 мин; повторяются только запросы, которые так и не дошли до сервера, worker_wait — всегда).
- Состояние цикла ревью / переносов (`task.review: { state: reviewing|approved|changes_requested|review_stopped, round, maxRounds, workerSessionId,
  reviewerSessionId, startedAt, findings, report, stoppedReason, stoppedAt }`, `task.ports[]`) сохраняется; ревьюер,
  завершившийся, пока harness был выключен, подхватывается при старте (его отчёт — в транскрипте/поле report).
- Терминалы: история сохраняется (`terms/<sid>.log`); процессы PTY не могут пережить сервер, поэтому при старте каждый терминал,
  который был жив, автоматически запускается заново в том же cwd (системная строка «— перезапуск harness: новая сессия терминала —»
  дописывается в его журнал); терминал, чьей начальной командой был CLI агента с флагом продолжения, запускается с ним
  (`agents.<id>.continueArgs`, по умолчанию для gigacode `["-c"]`). `terminal.autoRespawn` (по умолчанию true). Собственная
  начальная `command` обычной оболочки не запускается повторно (у неё могут быть побочные эффекты). Флаг возможности `health`.
- UI: черновики (поле ввода на сессию, заголовок/тело коммита на cwd, диалог PR на cwd+base, правки в панели задачи) сохраняются в
  localStorage (try/catch, очищаются при отправке/коммите); открытые экраны/вкладки/панели/прокрутка для каждого рабочего дерева сохраняются как и раньше.

## Ничего не выглядит зависшим (запросы git, сетевые таймауты, прогресс)

- Каждый дочерний процесс git получает `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_ASKPASS=` и `GIT_SSH_COMMAND` = уже
  существующее значение или `ssh -o BatchMode=yes -o ConnectTimeout=15`. Сетевые операции (push) выполняются с
  `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=<networkTimeoutSec>` (git сам прерывает зависший HTTP), в собственной
  группе процессов в POSIX, завершаются по 'exit' (переживший `git-remote-http` может держать каналы открытыми) с жёстким сроком
  5 с после убийства; убийство в POSIX = SIGTERM группе, SIGKILL группе через 3 с. Они убиваются (всё дерево) через
  `git.networkTimeoutSec` (по умолчанию 120) → 504 «Нет ответа от удалённого репозитория за N с»; сбой учётных данных/ssh-ключа
  → 401 «Git требует авторизацию — выполните push в терминале этого рабочего дерева» (+ текст git).
- Прогресс без изменений API: запрос с заголовком `x-job-id: <8–64 символа [\w-]>` выполняется как задание; сервер сразу отправляет
  WS `{ t: 'job', id, title, step: null, at }`, на значимых шагах — `{ t: 'job', id, title, step, progress?: { done, total }, at }` и в конце
  `{ t: 'job', id, title, done: true, error?, at }`. Операции с названиями: синхронизация трекера (по
  страницам), взятие в работу (проверка агента → рабочее дерево → сессия), доработка, перенос (рабочее дерево → cherry-pick 0/n…n/n → исполнитель
  конфликта), создание PR (поиск существующего PR → создание), push, checkout, удаление рабочего дерева (сессии i/n → git), обновление моделей,
  импорт дочерних (по каждому дочернему). Шаги фоновой работы после ответа отбрасываются.
  Удерживаемое задание (git через агента) остаётся открытым после ответа: его итоговый кадр — `{ t: 'job', id, title, done: true,
  result: { ok, hash | branch | url }, at }` или `{ …, done: true, error, result? }`, когда ход агента закончился и
  harness проверил результат.
- Цикл событий: опрос SDD асинхронный; транскрипты сериализуются по сообщениям (потоковое обновление повторно сериализует одно сообщение,
  а не весь транскрипт), а копии `.bak` обновляются не чаще раза в 10 с; опрос реестра читает только небольшие файлы.

## Изображения и большие выводы инструментов в чатах

- `GET /api/fs/raw?cwd=&path=` (флаг `fs-raw`) отдаёт потоком изображение для миниатюры: только png/jpg/jpeg/gif/webp/svg (иначе
  400), ≤ 10 МБ (413), путь (относительный или абсолютный) должен разрешаться внутри `cwd` или записи `includeDirs` сессии
  в этом cwd (та же защита с учётом симлинков, что и у файловых маршрутов; снаружи → 400). Токен через `x-harness-token` или `?token=`
  (`<img src>` не отправляет заголовки). Заголовки: `etag` + `last-modified` (`If-None-Match` → 304), `cache-control: private,
  no-cache`, `x-content-type-options: nosniff`; для svg ещё `content-security-policy: sandbox`.
- Транскрипт хранит каждый вывод инструмента целиком; `GET /api/sessions/:id/messages` возвращает `tool.output`, обрезанный до 64 К
  символов, с `tool.outputTruncated: true`; `GET /api/sessions/:id/messages/:mid/output` → `{ output }` (полностью).
  При `view=page&preview=1` браузер получает до 6 000 символов вывода завершённых чтений и внешних MCP-вызовов. У больших аргументов внешнего MCP в этом режиме выставляется `tool.inputDeferred: true`, для заголовка остаются краткие `key`, `path` и `file_path`. `GET /api/sessions/:id/messages/:mid/input` возвращает `{ input }` исходного сообщения по запросу из диагностики. Неполные данные помечаются и в оценке контекста. Уведомления о правах, сообщения команды, изменения файлов, ошибки, активные вызовы и обычное чтение истории сохраняют прежний формат.

## Наведение порядка в сессиях

- `PATCH /api/sessions/:id { archived: boolean, stop?: boolean, title? }`: архивирование работающей сессии (идущий ход или
  живой терминал) → 409, если нет `stop: true` (остановить, затем архивировать); архивные сессии остаются в `/api/state` с
  `archived: true, archivedAt`; разархивирование разрешено; виртуальные сессии субагентов следуют за родителем.
- `sessions.autoArchiveDays` (по умолчанию 7, 0 = выкл.; PUT также принимает `null` = выкл., хранится и возвращается как 0; в /api/settings
  как `sessions: { autoArchiveDays }`): при старте и
  каждый час архивируются простаивающие чаты (не работают, `waitingFor` null, не `interrupted`, нет назначенной задачи в работе, не
  координатор с живыми исполнителями) и завершённые терминалы, чей `lastActivityAt` старше N дней.
- Физическое удаление включается положительным sessions.purgeArchivedDays. Значения 0 и null выключают удаление,
  как и отсутствие параметра. Сохранённые положительные значения сохраняются при обновлении. Автоматическое архивирование
  и удаление защищают активные WorkRun и участников, открытые вопросы, очередь, SDD handoff и незавершённые проверки.
  При включённом удалении можно также очистить папки запуска без сессии, если они старше суток и нужны только для уже
  завершённой истории. Папка запуска длинного чата хранит файлы последних 10 ходов.
- GigaCode запускается на собственной `~/.gigacode` человека: в её защищённом хранилище лежит вход. Отдельная папка на
  запуск (`QWEN_HOME` в `runs/<id>/home`) — только с `agents.<id>.isolatedHome: true`: без входа там каждый чат, субагент
  и обнаружение моделей открывали окно авторизации в браузере. Служебные запуски (`server/helper.js`: каталог моделей,
  сообщения коммитов) получают `NO_BROWSER=true` — окно входа они не открывают никогда.
- `orchestration.planCheck` (по умолчанию true): план агента — события ACP `plan` и вызовы инструмента `todo_write`
  (`{ todos: [{ content, status }] }`) — хранится как `session.planOpen` (незакрытые пункты). Агент верхнего уровня закончил ход
  штатно (result, не остановлен, без ошибки, вопроса и очереди), а актуальные пункты открыты — в очередь уходит одно сообщение харнеса
  «В твоём плане не закрыты пункты: …». Тот же набор открытых пунктов второй раз не напоминается (`session.planNudged`).
  Прямую просьбу подтвердить действие в конце ответа ведущего учитывают при напоминании о плане и при срабатывании таймера ожидания. Основной способ получить решение пользователя — карточка вопроса. Вспомогательная проверка текста может только отменить напоминание и не меняет ни права, ни отметки выполнения шагов.
  Если после уточнения план помечен `needsReview`, перед продолжением и при первом `check_in` агенту предлагается обновить его. Для незавершённой работы после действий в текущем ходе допускается одна сверка цели и ответов пользователя без повторной передачи старых шагов. Дальнейшее напоминание возможно при сокращении остатка и росте числа завершённых шагов той же редакции. Без прогресса выставляется `incompleteTurn`. Обновлять чекбоксы могут только подтверждённый `todo_write` и сообщения ACP `plan`.
- `orchestration.subagentMcpExclude` (список имён, `harness` отбрасывается): субагенты и исполнители (сессии с `parentId`)
  запускаются без этих MCP-серверов CLI. `mcp_enable` подключает разрешённый сервер после текущего хода.
  Запреты владельца, роли, профиля и проекта действуют при запросе и при перезапуске.
- `DELETE /api/sessions/:id` отказывает для работающей сессии (409), если нет `?force=1`; также удаляет виртуальных дочерних и
  файлы запуска.

## Автозаполнение: подсказка репозитория, читаемый журнал задачи, отклонение PR

- `task.suggestedWorkspaceId` (флаг `task-suggest`), пересчитывается при каждом создании/обновлении/импорте, пока `workspaceId`
  пуст (иначе null): один репозиторий-workspace → он; иначе репозиторий, чьё имя или имя папки встречается как токен в
  названии/описании/кэшированных атрибутах трекера (`task.externalFields` из последнего `GET /api/tasks/:id/external`:
  Component/Компонент/Repository/Репозиторий/Сервис/Service), сначала точное совпадение, затем основа `-service` в любом направлении
  (`payments` ↔ `payments-service`); иначе `db.prefs.lastWorkspaceBySpace[<префикс ключа>]` (записывается, когда задача этого
  пространства берётся в работу). Заменено (на реальной машине догадка выбирала посторонний репозиторий): задача также несёт
  `suggestedWorkspace: { id, confidence: 'high' | 'low', reason }` — `high` ТОЛЬКО для имени репозитория (или его основы `-service`)
  как целого токена в поле компонента/сервиса/репозитория трекера или в названии/описании; единственный репозиторий и
  последний репозиторий пространства ключа — `low`. `POST /api/tasks/:id/start { agent?, notes?, workspaceId?, location? }`: явный
  `workspaceId` (из запроса, иначе из задачи) → его рабочее дерево; `location: 'root'` → папка проектов; иначе
  ВЫСОКАЯ подсказка; иначе папка проектов (workspace `kind: 'root'`; без неё — единственный репозиторий) — никогда не
  низкая догадка, и догадка никогда не записывается в задачу. Родительские задачи координируются как раньше.
- Запуск в папке проектов: без рабочего дерева, cwd = корневая папка, роль worker, промпт задачи (сначала слэш) + «Ты в
  папке со всеми проектами (<root>). Определи затронутые репозитории по SDD/описанию задачи (или спроси через ask);
  рабочие деревья создавай по правилам своей команды (<repo>-worktrees\<KEY>, ветка <branchTemplate> от <target>); после
  финального сообщения — worker_done.» (правила «оставайся на своей ветке» нет); `session.atRoot`, `task.location: 'root'`, статус
  in_progress, ветки пока нет. Связывание: при каждом обновлении списка рабочих деревьев и каждые 30 с, пока такая сессия работает, любое
  рабочее дерево зарегистрированного репозитория, чья ветка содержит ключ задачи (без учёта регистра, как целое слово), добавляется в
  `task.worktrees: [{ workspaceId, path, branch }]` (+ `branch` / `workspaceId`, когда они ещё пусты), запись журнала с типом `worktree`
  «Агент создал рабочее дерево: <repo> · <branch>»; затем suggest/commit/PR работают для каждого рабочего дерева как обычно.
- Записи журнала задачи: `{ at, by, type, text, data? }`, `type` ∈ created, imported, status, started, agent_done,
  agent_failed, review, rework, port, pr_created, tracker_transition, comment, worktree, agent_gone («Сессия агента
  удалена» / «…перенесена в архив»: чат исполнителя был удалён или архивирован — `assigneeSessionId` и `agentState`
  становятся null, колонка остаётся); `text` — человеческий русский без id сессий
  или путей («Взята в работу: GigaCode, ветка feature/T-10», «Агент закончил», «PR #562 в develop создан»); id, summary,
  вердикты — в `data`. У старых записей нет `type` (показывается их `text`).
- `POST /api/git/pr/decline { cwd, index }` (флаг `pr-decline`) → `integrations.pr.declineTool` (по умолчанию
  `git_decline_pull_request`) с `integrations.pr.declineArgs` (по умолчанию `{ project, repository, pullRequestIndex }`,
  project/repository из origin), затем обновляется статус PR задачи. Импортированные задачи распознаются по `task.source`.

### Восстановление сессий после перезапуска
- При старте каждая чат-сессия, которая была `running` и НЕ могла быть переподключена (pid исчез / не совпала идентичность), получает
  `interrupted: { at, reason: 'harness_restart' | 'reboot' | 'crash', lastActivity: string|null }` (reason: `reboot`, когда
  время загрузки ОС позже начала хода, `crash`, когда предыдущий harness завершился некорректно
  (остался `server.json`), иначе `harness_restart`; `lastActivity` = последнее резюме инструмента/шага прерванного хода);
  статус становится `idle` с существующей системной заметкой; одно уведомление `{ kind: 'recovery', text: 'Прервано сессий: N' }`.
- `GET /api/recovery` → `{ sessions: [{ id, title, cwd, taskId, role, interrupted, reason, at, lastActivity, subagents:
  [{ id, title, role }] }], message }`: одна строка на ВЕДУЩЕГО — верхнего живого (не в архиве) предка прерванной сессии.
  Прерванный субагент не строка, а пункт `subagents` своего оркестратора; оркестратор может быть и не прерван сам
  (`interrupted: false`). `POST /api/recovery/resume { sessionIds, message? }` (id субагента означает его ведущего) →
  ведущему уходит сообщение (если он прерван сам) и список его прерванных субагентов с id: продолжить —
  `send_message(id, "продолжай")`, не нужен — `worker_stop(id)`. Сами субагенты не запускаются, их `interrupted`
  снимается. `POST /api/recovery/dismiss { sessionIds }` снимает отметку с ведущего и его субагентов без отправки. Конфигурация `recovery: { autoResume: false, message: "Был перезапуск, твой
  предыдущий ход прервался. Продолжи с того места, где остановился — сначала проверь текущее состояние рабочего дерева." }`
  (в /api/settings); `autoResume: true` возобновляет только сессии с подходящим состоянием. При неизвестном результате
  изменяющего инструмента или незавершённой отправке ACP очередь остаётся на месте до сверки. Отметка о неизвестном результате
  сохраняется при закрытии уведомления. Флаг возможности `recovery`.
- Реализация: ход, чей сохранённый pid не подхвачен, но в чьём файле уже есть `result` (он завершился, пока
  harness был выключен), НЕ считается прерванным. Любая доставка в сессию снимает `interrupted` (её продолжили). Начало
  хода для `reboot` — `pidStartedAt` (иначе `lastActivityAt`); время загрузки = now − `os.uptime()`. `lastActivity` = последний
  вызов инструмента («name input…») транскрипта, иначе начало последнего ответа. Уведомление отправляется один раз за
  запуск, после проверок идентичности.

Если исход операции неизвестен, запрос сверки запускает отдельный ход в режиме чтения и оставляет новые сообщения в очереди. При блокировке `startBlocked: "reconciliation"` снимок чата содержит `reconciliationRevision`. После проверки файлов и результата во внешней системе локальный пользователь может вызвать `POST /api/recovery/confirm { sessionId, revision, confirmed: true }`. Изменение очереди, новый ход или повтор использованного подтверждения дают 409. Успех возвращает текущую сессию и передаёт на запуск только оставшуюся очередь. Неизвестная квитанция прежней операции сохраняется для сверки. Пустая очередь остаётся пустой. Старые чаты без сведений о прежнем режиме сохраняют ограничение на запись.


## Сообщения коммита / PR, написанные агентом

`POST /api/git/generate { cwd, kind: 'commit' | 'pr', base? }` (заголовок `x-job-id` для прогресса; возможность `git-generate`)
→ `{ title, body, model, ms }`. Контекст, отправляемый агенту: задача этого cwd (ключ, название, фрагмент описания ≤ 1500
символов, как в /api/git/suggest), `git diff --stat` + diff (индекс + рабочее дерево, ≤ 15000 символов, обрезается по файлам
с маркером) + имена неотслеживаемых файлов и последние 10 заголовков коммитов репозитория (его стиль); для `pr` также
`git log <base>..HEAD --oneline`. Промпт (на русском) просит только JSON: commit → `{ title ≤ 72 символов, начинается с
"<KEY> ", когда ключ есть, body: 1–4 строки «что и зачем» }`; pr → `{ title ≤ 100 байт UTF-8, body ≤ min(limits.bodyBytes,
300 символов) }`. Разовый безголовый запуск агента по умолчанию в cwd: `agents.<id>.quickArgs` (по умолчанию для gigacode
`["--safe-mode"]` — без MCP/навыков/хуков, быстрый старт; ПРОВЕРИТЬ на целевой машине) + режим подтверждения `plan` + модель = градация агента
`fast`, когда она задана; без преамбулы harness, без сессии, ничего не записывается в список чатов; таймаут
`git.generateTimeoutSec` (по умолчанию 120). Если быстрые аргументы приводят к сбою CLI до любого события, повтор один раз без них
(и запоминается `agentMeta.quickArgsBroken`). Разбирается первый JSON `{…}` ответа; ограничения применяются (обрезка по границе
символа). Сбой → 502 с причиной (UI сохраняет предзаполнение по шаблону). Вызов единственный — кнопка ✨ у поля «Сообщение»
и в окне «Создать PR»: сами по себе панель «Изменения» и окно PR агента не запускают (ни в фоне по изменению набора файлов,
ни при открытии окна), иначе каждый ход агента в рабочем дереве собирал бы новое сообщение. `git.generateMessages` остаётся
в конфиге ради совместимости и на поведение не влияет. `/api/git/suggest` без ключа задачи: `commit.title` = ''
(без запасного варианта из имени ветки) и `commit.body` = '' (без списка файлов).

## Результат команд Git в обычном чате

`server/turn-mutations.js` сопоставляет завершённые попытки commit и push в пределах одного хода. Для успешного повтора нужны подтверждённый код 0 и совпадающие операция, рабочий каталог и назначение. В команде commit источник текста сообщения может измениться. Запущенные до ошибки параллельные команды исключены. Успех одной команды не снимает неопределённость другой операции.

Журнал содержит исходные результаты инструментов. Для завершения хода, квитанции доставки и решения о восстановлении используется общая проверка `failedMutation`. При неразрешённой ошибке в `interrupted.lastActivity` попадает проблемный вызов. Сопоставление не выполняет Git и не перезаписывает прежние квитанции.

## Коммит / push / PR через агента (его хуки и навыки выполняются)

Конфигурация `git.via: "agent" | "harness"` (по умолчанию `"agent"`; /api/settings). `POST /api/git/commit|push|pr` принимают
`via` (переопределяет конфигурацию). С `via: "harness"` — как раньше (прямой git / MCP sourcecontrol; собственные хуки git выполняются).
Коммит через агента открывает отдельный чат и локальную копию с собственным HEAD и индексом. В неё попадают базовое дерево
и точный подтверждённый набор, включая выбранные версии из частичного индекса. В копии нет remote и связи с индексом исходного дерева.
Агент коммитит подготовленный индекс. Harness проверяет RESULT, сообщение, родителя и дерево коммита. Перед обновлением исходной ветки
выполняются проектные хуки с изолированным индексом и повторная проверка версий и резервирований. Индексный коммит сохраняет все байты
пользовательского индекса. Для коммита рабочих файлов согласуются только выбранные записи. Закрытая копия удаляется после хода.
При выборе «Коммит и отправка» передаётся точный итоговый хэш. Изменение ветки до отправки приводит к сообщению с хэшем уже созданного коммита.
Для отдельного незащищённого действия через агента используется сессия исполнителя задачи или чат Git в исходном дереве. Агент получает утверждённые параметры операции.
Явный отказ агента исключает успех. Harness сверяет upstream и ahead после push, существование PR проверяется в сервисе. Задание с x-job-id завершается событием {ok, hash|url|branch, error?}.
Защищённая отправка использует точный SHA. Если вместо делегирования нужна прямая операция, владелец подтверждает её до исполнения. При неизвестном результате повтор сначала требует сверки. См. [контракты 0.1.30](#контракты-0130).
Флаг возможности `git-via-agent`.

## Чаты CLI — обычные чаты (отдельного экрана нет)

У самостоятельного чата проекция `ownership` содержит провайдера, исходный ID CLI, рабочую папку, workspace ID и время последнего импорта новых данных. `harness` означает управление через Runtime, `handoff` — выполняющуюся передачу собственного чата, `unknown` — внешний чат без подтверждения состояния процесса. Событие записи файла само по себе не подтверждает освобождение процесса. Для виртуального субагента владельцем процесса остаётся родитель.

Физическое место сессии задаётся `cwd`, `workspaceId`, `worktreePath` и `worktreeKind` (`main` или `linked`, когда есть данные Git). Ветка и HEAD могут меняться в одном дереве. Родитель, WorkRun и узел плана описывают работу сессии отдельно от её физического места.

Пользователь хочет, чтобы диалоги, начатые в CLI GigaCode, можно было продолжить в UI и никогда не терять — а не отдельный список.
- Усыновление: при старте, каждые 60 с, пока подключён клиент UI, и по требованию (`POST /api/history/adopt { adoptDays? }`:
  окно `adoptDays` в днях, `0` — все записи за всё время; проходы по разным окнам идут параллельно и дублируются только внутри
  одного окна). Читатель истории (server/history.js) сканирует записи чатов CLI, обновлённые в пределах `history.adoptDays` (по умолчанию 14), и для каждого
  настоящего чата (≥ 1 сообщение пользователя; не `*.runtime.json`; не принадлежащего сессии harness — его sessionId не равен externalSessionId ни одной
  сессии harness; не служебного запуска — cwd вне dataDir harness, первый пользовательский текст не промпт помощника
  (/models, /context, /compress, HARNESS_GENERATE_MESSAGE); название без преамбулы harness) создаёт или обновляет
  чат-сессию harness `{ origin: 'cli', externalSessionId: <id записи>, cwd, title (первая значимая строка ≤ 80),
  lastActivityAt: запись обновлена, status: idle, agent: агент этого CLI }`, сгруппированную по worktreePath/workspace как любая
  сессия. Архивные или удалённые сессии с id сессии CLI — как усыновлённые, так и чаты harness — запоминаются
  (`db.cliIgnored`) и никогда не усыновляются (повторно). Туда же попадает прежний id, когда чат харнесса получает новую сессию CLI
  вместо незагрузившейся (ACP): запись старой сессии — это тот же чат, а не «чат CLI» (однажды такая вернулась дублем, оборванным
  на первом вызове инструмента).
- `createdAt` усыновлённой сессии — это начало чата CLI (`startTime`), а не момент усыновления, поэтому боковая панель сохраняет
  настоящий порядок; у сессий, усыновлённых раньше, оно исправляется на следующем проходе.
- Транскрипт: до первого хода harness `GET /api/sessions/:id/messages` отдаёт сообщения записи (отображённые как
  `/api/history/:agent/:id/messages`), обновляется при изменении mtime записи; первый ход harness импортирует их
  в транскрипт harness (`cliImportedAt`) и продолжает с `--resume <id>`, как любой чат. Более поздняя активность на стороне CLI
  в простаивающей усыновлённой сессии (mtime записи новее последнего сообщения транскрипта harness) дописывает новые сообщения записи
  перед следующим ходом harness.
- Реализация (server/adopt.js): папка записи = её явный cwd, иначе папка, чей sha256 равен её projectHash,
  среди зарегистрированных проектов, их рабочих деревьев, папок корня проектов и cwd сессий (неизвестно → не усыновляется). Также
  пропускается чат, единственное сообщение пользователя в котором — голая слэш-команда (/clear). Транскрипт — это сообщения записи,
  импортированные со стабильными id (импортируются повторно, пока не было ходов harness); после ходов harness собственная запись CLI о них
  (≤ 15 с после конца хода) только сдвигает счётчик, более поздние сообщения записи дописываются (`cliRecordCount`,
  `cliRecordAt`, `cliImportedAt`). Вспомогательные запуски harness (обнаружение моделей, сообщения коммита/PR, пробы) выполняются в
  `<dataDir>/chats/helper/<kind>/<agent>` с собственной настройкой `chatRecording: false`: они не оставляют записи CLI.
- Флаг возможности `cli-adopt`; конфигурация `history.adopt: true`, `history.adoptDays: 14`. Оба в /api/settings как
  `history: { adopt, adoptDays }` (1..365). `/api/history` (все/по папкам) остаётся
  для вкладки «История» (более старые чаты).

## Передача задачи: один ввод, решает оркестратор (основной сценарий)

Привычка пользователя из CLI: в папке проектов `/full-task <ссылка на задачу> [заметки]` или `/full-task <что сделать>`, и агент
сам выбирает репозиторий. `POST /api/handoff { input, notes?, agent?, approvalMode?, model?, workspaceId? }` (шаги задания; возможность
`handoff`) → `{ session, task | null }`:
- где стартует агент: в папке проектов (`workspaces.root`); если её нет — в проекте, заданном `workspaceId`, или в единственном открытом
  проекте; иначе 400 «Откройте проект или укажите папку с проектами» (проектов нет) / «Выберите проект, в котором работать агенту»
  (их несколько). В проекте задача запускается в этом репозитории (не `location: 'root'`); пробный запуск (dryRun) возвращает там `location: 'repo'`;
- `input` содержит ключ или ссылку трекера (`/([A-Z][A-Z0-9_]+-\d+)/` или URL) и интеграция с трекером работает →
  импортировать/обновить эту задачу (как `/api/tasks/import`), затем запустить её в корне проектов (`location: 'root'`, notes) —
  существующий путь запуска (семантика jumped, когда исполнитель уже работает);
- в `input` есть ключ, а трекер его не отдал (ошибка, нет связи) или трекер выключен → берётся задача с доски с тем же `externalId`;
  при включённом трекере, если её нет, создаётся локальная задача с этим ключом (`title` = ключ, `externalUrl` = ссылка). Запуск тот
  же, что выше, ответ дополнительно несёт `trackerError`. Раньше такой случай становился свободным чатом с ссылкой вместо названия, без
  задачи, отчёта и уведомлений (так работает и кнопка «Передать агенту» на доске: она отправляет ссылку задачи);
- иначе (свободный текст или трекер выключен) → чат в корне проектов (роль worker-подобная solo, название из
  текста), чей первый промпт = `agents.<id>.freePromptTemplate` (по умолчанию для gigacode `"/full-task {text}{notes}"`,
  общий `"{text}{notes}"`; те же правила шаблонов, слэш первым) + преамбула корня (выбрать репозитории по SDD/задаче или спросить;
  рабочие деревья создавать по своим правилам).
- Текст рядом с ключом/ссылкой попадает в `notes` («<ссылка> и проверь кеш» → notes «и проверь кеш»). Ключ/ссылка, которую трекер не может
  импортировать (неизвестная, трекер недоступен), возвращается к чату со свободным текстом с `trackerError` в ответе. `approvalMode` /
  `model` применяются к запущенной сессии. Шаги задания «Ищу задачу в трекере», «Запускаю агента».
- При просьбе продолжить из общей папки без точного ID маршрутизация ищет тему в исходных сообщениях человека,
  его уточнениях и описании назначенной задачи. Учитывается последняя рабочая активность. «Вчера» означает вчерашний
  календарный день по времени сервера. По умолчанию поиск охватывает последние 30 дней.
- Автоматический переход требует одного сильного совпадения и подтверждённого рабочего дерева. При неоднозначности или
  неполной проверке поиск предлагает до пяти вариантов. `workRoute.candidates` при `selection_required`
  содержит `sessionId`, `runId`, `taskId`, `lastActivityAt`, `title`, `workspaces` и, для поиска по теме,
  `confirmed`. Тексты из истории остаются на сервере.
- При коллизии полное совпадение с человеческими требованиями или единственный подтверждённый репозиторий с явно указанным
  отслеживаемым файлом могут снять неоднозначность. Если остаются несколько подтверждённых вариантов, `workRoute.questionId`
  связывает один адресный вопрос с исходным поручением. Ответ из карточки или строкой в этом чате уточняет вариант, а исходный
  текст и вложения доставляются по исходной квитанции. Отмена закрывает вопрос, повтор не создаёт вторую команду. Если все
  узлы принятого плана уже приняты и снимок актуален, открывается существующий результат.
- `dryRun: true` → `{ prompt, agent, taskKey | null, targets | null, releaseWarning | null, location: 'root' | 'repo' }`: точное первое
  сообщение (слэш-команда первой, без преамбулы harness) из тех же шаблонов, заметок и строк о релизе; без побочных эффектов —
  ключ/ссылка берётся только регулярным выражением (без обращения к трекеру; задача, уже находящаяся на доске, используется ради её полей).
- `GET /api/releases?workspaceId=&limit=10` → `[{ branch, version, repos }]` сначала новейшие, без дублей по ветке среди репозиториев
  (выбор «＋ релиз»; тот же скан и кэш; возможность `release-resolve`).
- Ссылки на релизы (`server/releases.js`, возможность `release-resolve`): `GET /api/releases/resolve?text=&workspaceId=` →
  `{ refs: [{ phrase, version, branch | null, repos, candidates }], onlyRelease }`. Фразы: «релиз 54», «релизную 1.54»,
  «release 1.54.1», «release/1.54.0», «rel154» (→ 1.54; rel1541 → 1.54.1); «только в релиз …» = onlyRelease. Ветки:
  локальные и origin `release/*` / `release-*` этого workspace или каждого зарегистрированного git-репозитория (кэш 5 мин);
  "54" = minor 54 любого major, сначала новейшие; "1.54" = новейшая 1.54.x; "1.54.1" точно. Используется в `/api/handoff` (текст +
  notes; `targets` в теле = чипы UI переопределяют), `/api/tasks/:id/start` и `/rework` (notes): найденный релиз задаёт
  `targets` задачи (onlyRelease → [release], иначе [git.defaultBase, release]), а заметки агента получают «Целевые ветки:
  develop и release/1.54.1 (из «релиз 54»). Изменения нужны в обе: основная работа в develop, перенос в релиз — отдельной
  веткой feature/<KEY>-rel154 → PR в release/1.54.1.» (onlyRelease: «Целевая ветка: … Изменения нужны только в релиз.»);
  ненайденный → текст остаётся, ответ несёт `releaseWarning` «ветка релиза 54 не найдена».
`GET /api/now` НЕ нужен — UI выводит «Сейчас» из сессий + задач.

## Экран первичной настройки (`screen: 'setup'`)

Экран первичной настройки занимает место «Главной», пока `user.setupDone` равно false И (CLI агента не найден ИЛИ не открыт ни один
проект/папка проектов). Он спрашивает: путь к агенту, где лежат проекты и как агент получает задачу.
- Агент получает задачу простым текстом (шаблоны по умолчанию): задача `{key}: {title}

{description}

{taskUrl}{notes}`, свободный текст
  `{text}{notes}`, доработка `Задача {key} готова, но нужны правки: {notes}`.
- Или собственной командой человека `/cmd` (её предлагают из `userCommands` в `GET /api/agents/:id/info`): тогда шаблоны задачи / свободного текста /
  доработки становятся `/cmd {taskUrl}{notes}`, `/cmd {text}{notes}`, `/cmd {taskUrl} Задача готова, но нужны правки: {notes}`
  (`taskPromptTemplate`, `freePromptTemplate`, `reworkPromptTemplate` в `PUT /api/settings`).
- Завершение или пропуск настройки сохраняет `user.setupDone: true` (`PUT /api/settings`), и «Главная» больше не подменяется.

## Флаги возможностей (рассогласование версий клиента и сервера)

`GET /api/state` возвращает `features: string[]` — необязательные группы API, которые реализует этот сервер, например `sdd`, `subagents`,
`virtual-sessions`, `worker-run`, `pr-status`, `branches`, `fs-search`, `agent-info`, `models-refresh`, `tracker-links`,
`worktree-meta`, `open`, `board-columns`, `review-loop`, `skills-install`, `demo`, `health`. UI вызывает необязательную конечную точку, только
если её флаг присутствует (иначе возможность скрыта или показывает «недоступно в этой версии сервера») — без шума 404.
Сервер добавляет флаг в том же коммите, который добавляет маршрут; тест проверяет, что у каждого флага есть маршрут.

## Кроссплатформенность (Windows, Linux, macOS)

- В `harness.config.json` нет значений по умолчанию, привязанных к платформе: `shell: null` и `agents.gigacode.command: null` означают «авто»:
  - shell: win32 → `powershell.exe -NoLogo -NoExit -Command [Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.Encoding]::UTF8`;
    остальные → `$SHELL` (запасной `/bin/bash`, затем `/bin/sh`) с `-l`; env `LANG`/`LC_ALL` по умолчанию `C.UTF-8`, если не заданы.
  - команда gigacode: win32 → `C:/Program Files/.gigacode/bin/gigacode.cmd`, если существует, иначе `gigacode` из PATH (+PATHEXT);
    остальные → `gigacode` из PATH, иначе `~/.gigacode/bin/gigacode`.
  Явное значение всегда приоритетнее; `--print-config` показывает разрешённый выбор и причину.
- Лаунчер GigaCode в POSIX: если разрешённая команда — исполняемый файл, не `.cmd`, он запускается напрямую
  (без оболочки; shebang-скрипт сам задаёт своё окружение identity, а коды выхода честные) с тем же argv после
  исполняемого файла; разрешение `nodeArgs`/`cliEntry` и разбор identity работают только в Windows, если `node`+`cliEntry` не заданы
  явно. Запасной разбор шимов sh (`ROOT=…`, `export GIGACODE_PACKAGE_IDENTITY=…`, `"$ROOT/runtime/node/bin/node"`)
  используется только когда прямой запуск невозможен. ПРОВЕРИТЬ настоящую раскладку установки в Linux на машине с Linux.
- Управление процессами: Windows `taskkill /PID <pid> /T /F`; POSIX `process.kill(-pid, SIGTERM)`, затем `SIGKILL` через 3 с
  (в POSIX ходы агентов, агенты ACP и сетевые операции git запускаются `detached` = собственная группа процессов). Открыть папку:
  `explorer.exe` / `open` / `xdg-open`.
- Windows: НИ ОДИН дочерний процесс никогда не запускается `detached` (один помощник, `spawnOptions()` в runner.js, используется каждым spawn/execFile):
  DETACHED_PROCESS заставляет Windows игнорировать CREATE_NO_WINDOW (`windowsHide`), и собственные консольные дочерние процессы GigaCode (stdio MCP-серверы,
  инструмент оболочки, node) тогда каждый показывают видимое окно консоли. Недетачнутый дочерний процесс с `windowsHide` получает
  собственную скрытую консоль, наследуемую всеми его потомками; это всё равно отдельная консоль (Ctrl+C в терминале harness
  до неё не доходит), и она переживает harness (Node никогда не убивает дочерние процессы в Windows), так что ходы по-прежнему
  переживают перезапуск harness.
- Никогда не посылать сигнал pid, который мог быть использован повторно (Windows выдаёт pid снова в течение миллисекунд; случайный
  `taskkill /T` или `process.kill` убивал агентов и запуски git других сессий): убийство хода записывает `res.killReason`
  ('stop' | 'first_event_timeout' | 'auth_timeout') ПЕРЕД отправкой сигнала и пропускает дочерний процесс, который уже завершился, поэтому
  ход сообщает эту причину, а не код выхода; таймер первого события перед решением перечитывает файлы вывода;
  дочерние процессы, завершающиеся по EOF stdin (stdio MCP-серверы, агенты ACP), убиваются деревом только если всё ещё работают спустя 2 с
  (`endChild`); отложенный запасной вариант `process.kill(shellPid)` в `kill()` node-pty для Windows отключён (`killPty`,
  патчит приватный `_getConsoleProcessList`; перепроверить при обновлении node-pty) — закрытие псевдоконсоли завершает
  подключённые процессы.
- Пути всегда через `path`; `~` раскрывается; очистка рабочих деревьев/устаревших папок одинакова; тесты выполняются в Windows и Linux (Node ≥ 22).
- UI: сочетания клавиш используют Ctrl в Windows/Linux и ⌘ в macOS (подписи подстраиваются); стеки шрифтов включают запасные для Linux
  (`"Inter","Ubuntu","Cantarell","Noto Sans"` / `"JetBrains Mono","DejaVu Sans Mono","Noto Sans Mono"`).
- Заметки по реализации: `config.shell` = `{ command, args, reason }` (настройка PowerShell в Linux/macOS тоже означает
  авто); терминал получает `LANG`/`LC_ALL=C.UTF-8` только когда НЕ задана ни одна из них. В POSIX шим `.cmd` по-прежнему разрешается
  по-windows-ному (встроенный node + cli-entry + identity), всё остальное исполняемое запускается напрямую. `--print-config` показывает
  `shell.reason` и `agents.<id>.command: { command, reason }`. Сетевые операции git в POSIX выполняются в собственной группе процессов,
  поэтому таймаут убивает и их удалённых помощников.
- Настройки: `PUT /api/settings { agents: { <id>: { command, node, cliEntry } } }` — `command`: путь, массив argv или
  `null` (авто); `node` + `cliEntry`: оба пути или оба null; сохраняется в `harness.config.local.json`. `GET /api/settings`
  возвращает их с `resolved` (тот же `{ ok, command, node, entry, identity: boolean }`, что и
  `GET /api/agents/:id/info`). Кнопка «Проверить и сохранить» проверяет предложенный путь через `POST /api/agents/:id/connection`.

## Контракты доставки, восстановления и общих операций

- **Доставка.** `POST /api/sessions/:id/messages` принимает `clientMessageId` и `deliveryMode`. Один ID в одном чате
  возвращает прежнюю квитанцию при повторе того же запроса, другой payload даёт 409. Уточнения ждут безопасной границы
  текущего хода и получают приоритет перед обычной очередью. Нативная подача посреди хода в GigaCode требует отдельного
  подтверждения. После сжатия новые приоритетные уточнения отправляются отдельным ходом перед вводом, который ждал
  завершения сжатия. Квитанция `completed` также фиксирует подтверждённый ответ ACP с ошибкой. Исход задачи отображается
  в состоянии хода. Адресные ответы используют `POST /api/sessions/:id/answer {questionId, answer, expectedTurn}` и
  `answer_question` для координатора. Обычный текст остаётся сообщением. Проверки в `test/acp.test.js`,
  `test/steer.test.js` и `test/attention.test.js`.
  Для чата с поддержкой `routed-delivery` одного успешного статуса HTTP недостаточно. Пустое тело ответа на отправку или квитанция без состояния запускают чтение по исходному ID. Следующее сообщение ждёт подтверждения. Автоматического повтора отправки в этом случае нет. Ответ на вопрос о ветках подтверждается отдельно полями `answered` и `questionId`.
- **Потеря ответа при отправке.** Веб-клиент сверяет приём по исходному `clientMessageId`. Пока он ждёт квитанцию, виден статус проверки. Только для нового обычного продолжения (`steer`) в незанятом чате после сетевого обрыва допустима одна повторная передача того же тела. Нужны три явных ответа сервера «Сервер пока не принял сообщение», поддержка `routed-delivery`, открытое соединение, неизменные номер хода и время активности, отсутствие очереди и возраст сообщения менее 30 секунд. Ответ о неизвестном исходе, ошибка сверки, общий HTTP 404, восстановление вкладки, команда, план и занятый чат не запускают автоматическую передачу. Если теряется ответ на повторную передачу, остаётся только чтение квитанции. Проверка в `test/browser/empty-chat.mjs`.
- **Уточнение внутри хода.** Штатный stdio-мост добавляет отдельный текстовый блок к готовому результату инструмента Harness.
  Предпочтение интерфейса `queueFollowups` по умолчанию выключено. Enter использует `steer`, Ctrl+Enter или ⌘Enter меняет способ для одной отправки. Прежний локальный выбор из поля ввода не задаёт поведение других чатов. Запрос через «Сейчас» не устанавливает `interrupt: true`.
  Для ACP `Session.cancellableDeliveryIds` перечисляет идентификаторы отменяемых сообщений только на этапе подготовки. Перед `session/prompt` сервер снимает разрешение. Отложенное сообщение также можно отменить по квитанции до резервирования для передачи. Неизвестный исход не даёт разрешения отменять или повторять отправку.
  Основной блок результата сохраняется. В активном чате резервируются только подходящие пользовательские `steer` в их порядке.
  Для подтверждения требуются тот же ход, MCP lease, точный ID инструмента и одноразовый маркер в наблюдаемом `tool_result`.
  До подтверждения квитанция показывает `dispatching`, после подтверждения — `completed` с `via: "mcp"`.
  При утрате подтверждения резервированное уточнение остаётся в истории с `unknown_delivery` и требует сверки.
  В чате ACP или GigaCode каталог `runs/<id>/sent` остаётся доступен процессу между ходами. В него попадают копии передаваемых файлов из блока `Вложения:` только для текущего чата. При включении в ответ MCP проверяются пути, тип файлов и неизменность содержимого с момента подготовки. В квитанции и истории сохраняется исходное сообщение. Неотправленные черновики находятся в `attachments` отдельно. Для текста с картинкой требуется один подтверждённый ответ. У координатора общей папки доступ к конкретной отправленной копии проверяется по пути и хешу. Полномочия на изменение проектов не расширяются.
  При ручной остановке старый `priorityTurn` не блокирует новый адресный выбор. Явная очередь, slash-команды, адресные ответы и смена политики исследования идут штатным путём.
  При отсутствии подходящего вызова инструмента Harness уточнение остаётся в очереди. ACP v1 в GigaCode 26.11.141 не объявляет
  штатное уточнение. Проверка моста, сохранения оригинального результата и двух транспортов находится в `test/inband-steer.test.js`.
- **Межагентная почта.** Серверные источники передают `agentMessage` с видом, важностью, проверенным ID и ролью отправителя,
  задачей и ревизией. В блоке MCP она имеет `role: "agent"`, человеческое уточнение — `role: "user"`. Важное сообщение
  может освободить ожидание исполнителя и уйти с ответом Harness. Обычная информация остаётся в очереди. Обе доставки
  сохраняют источник и исходный текст за одной квитанцией, которую можно читать по `clientMessageId`. Адресованные
  ответы сохраняют происхождение в штатном ответе `ask` вместе с полями вопроса.
- **Восстановление ACP.** Харнесс сохраняет логический ID чата, его переписку и исполнителей. Попытка восстановления
  с `attemptId` использует стадии подготовки и отправки. Неизвестный исход отправленного запроса блокирует автоповтор.
  Новый провайдерный сеанс получает сводку и постраничное чтение собственной истории через `read_chat_history`.
  Явное ответвление создаётся с `{branch: true}`. Проверки в `test/acp.test.js` выполнены на моках.
- **История и поток.** `GET /api/sessions/:id/messages?view=page` возвращает окно переписки. Запросы
  `before`, `after` и `around` используют ID сообщений. `view=search` и `view=context` дают отдельные представления.
  Курсор снимка и подписка на открытую историю согласуют HTTP и WebSocket. Проверки в `test/live-streams.test.js`,
  `test/transcript-view.test.js` и `web/src/lib/transcriptPages.test.ts`.
- **Управляемая работа.** Оркестратор передаёт структуру зависимостей через `submit_plan`. Сервер запускает готовые узлы,
  отслеживает владение рабочим деревом и сохраняет подтверждения проверки. Отчёт воркера поступает на проверку.
  Ревьюер сохраняет роль с ограничением на запись при `orchestration.review.approvalMode: "inherit"`.
  Проверки в `test/orchestration-managed.test.js`, `test/orchestration-admission.test.js` и `test/board.test.js`.
- **Пакетная очистка.** `POST /api/worktrees/cleanup/preview {operation, rows}` показывает причины допуска и отказа.
  `POST /api/worktrees/cleanup/apply {id}` повторно проверяет факты под блокировкой операций Git и возвращает
  результат каждой строки. Ветки и переписка сохраняются. Скрытие меняет только метаданные.
  Проверки в `test/worktree-cleanup.test.js`.

## Маршрутизация работы и интеграция результатов

Живой блок команды подписан на проекцию принятого плана координатора. Узел публикует текущие состояние и ревизию попытки. Планировщик добавляет `waitReason` при ожидании зависимости, слота, области записи, допуска или решения по уточнению. После старта причина ожидания снимается. Результат с `state=accepted` входит в счётчик принятых. В UI сохранённая сводка плана содержит `planTasks` с названиями шагов на момент доставки. Полный текст и ID доступны в технических подробностях.

Первичный ввод может выполняться напрямую, продолжать существующего исполнителя или требовать проверки контекста
и уточнения проекта. Маршрут и связанные запросы хранятся как WorkRun с ревизией. При повторе запроса действующий
исполнитель или принятый план переиспользуются. Сверка принимает во внимание фактическое состояние дерева и уже
подтверждённые результаты. Изоляция средствами ОС и живые возможности провайдера требуют отдельной проверки.

Для плана с зависимостями `inspect_context`, `submit_plan` и `plan_status` разделяют выбор контекста, допуск и
наблюдение. Допуск и интеграция проверяют владение рабочим деревом и актуальность свидетельств. Неподтверждённый
внешний результат требует сверки перед повтором. Проверки в `test/work-routing.test.js`,
`test/work-integration.test.js`, `test/delegation-liveness.test.js` и `test/mcp-reconnect.test.js`.

## Исполнение и интерфейс

Маршруты регистрирует server/index.js. Обработчики файлов, Git, истории, PR, задач, передачи поручений, рабочих пространств и сессий собраны в отдельных модулях server/*-routes.js. Выбор папки, расчёт контекста и управление терминалами вынесены в session-placement.js, session-context.js и session-terminals.js. Оркестрация подключает модули orchestration-*.js и validation-evidence.js.

- При статусе executionQueued UI использует executionBudget.waitReasons по ID чата. Причины включают paused, slot, memory, provider и build. Снятие общей паузы сверяет instanceId локального Runtime. Устаревший запрос на возврат места не вытесняет следующий ход.
- Автоматический выбор уровня координатора использует уже загруженный каталог и доступные назначения fast, explore, strong и senior. Явная модель имеет приоритет. Отсутствие назначений не отменяет модель самого CLI для пользовательского чата. Правила допуска исполнителей проверяются отдельно.
- При обнаружении предупреждений в обязательном MCP-ответе квитанция и факт могут содержать warnings=true. Для worker_done со статусом done в этом случае требуется warningReview с объяснением влияния предупреждения. Этот текст не заменяет проверку expect, попытки и артефакта. В workflow_verify и workflow_verify_report влияние предупреждения указывается в items[].note. Поддерживающий HTTP-статус сам по себе не доказывает выполнение критерия.
- workflow_prepare учитывает validateRequired и validateProcedure наряду с verifyRequired и verifyProcedure. Доступные процедуры проверяются в рамках одного снимка. В представлении nativeWorkflow возможны warning и missingResource со значением validate или verify.
- Настройки интерфейса sharedPanel и motion сохраняются локально. Electron принимает remember в desktop:close-response. Изменение desktop-preferences.json происходит по подтверждённому действию последнего окна. Отмена выбора не записывает предпочтение.

## Текущая работа и обмен уточнениями в 0.1.37

### План агента

Сессия хранит `planProgress` с полями `turn`, `revision`, `updatedAt`, `steps` и необязательными `needsReview`, `legacy`. Элемент `steps` содержит очищенный текст до 2000 символов и состояние `pending`, `in_progress`, `completed` или `cancelled`. Для совместимости `planOpen` содержит открытые шаги до 200 символов. Старые остатки до получения полной редакции не участвуют в расчёте числа выполненных шагов.

Полное событие ACP `plan` или подтверждённый результат `todo_write` обновляет карточку через WebSocket. Статус можно менять в пределах редакции. Изменение текста, порядка или количества шагов создаёт следующую редакцию. При подтверждённой передаче уточнения `needsReview` снимает выделение активного шага и откладывает напоминание о прежних пунктах до следующего актуального плана. Неуспешная запись списка не заменяет принятый план. Явный пустой массив очищает его. План команды Harness управляется отдельно через `submit_plan` и `revise_plan`.

### Доставка между командами

Короткий вызов `check_in({})` возвращает `{ok:true}` и при необходимости однократное поле `next` с предложением пересмотреть распределение работы. Содержимое очереди передаёт только активный stdio-мост в дополнительном блоке ответа. Уточнение подтверждается по точному эху, попытке и ID вызова. Сам факт вызова инструмента не даёт подтверждения передачи или применения текста.

Для обычного чата GigaCode через ACP при отсутствии подходящего вызова Harness доступен переход между действиями. После подтверждённого результата нативного инструмента без активных вызовов и ожидающих разрешений клиент может отправить [уведомление ACP об окончании запроса](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation) `session/cancel`. При согласованном переходе процесс сохраняется. Следующий `session/prompt` ждёт окончания предыдущего. Явная остановка, неопределённые исходы, недоступная связь и пауза сохраняют приоритет. Отдельная очередь `deliveryMode: "queue"` не запускает этот переход.

После обработки полученных событий Harness сразу сверяет очередь, в том числе при завершении обычной команды с ошибкой. Повторная сверка выполняется перед разрешением на следующую встроенную команду или правку. Из числа активных операций при этом исключается только вызов, который ещё ждёт разрешения. Если выполняется параллельная команда, передача откладывается. Отменённый до запуска вызов получает `tool.status = "skipped"`. Отдельное подтверждение доставки сообщения по-прежнему обязательно.

### Ограничения текущего поручения

Для ведущего GigaCode с разрешённым редактором в общей папке доступен абсолютный путь в `workspaceAreas(...).temp` текущей попытки. Полномочие сверяется при запросе разрешения и повторно при клиентской записи ACP. Оно не распространяется на `runtime`, соседние попытки и управляемые файлы `workspace_ops`. Временный файл, созданный редактором, не регистрируется как изменение проекта.

Продолжение после отказа хранит ID первоначального сообщения и ID текущей ACP-сессии. Для оценки работы подходит только последнее доставленное сообщение пользователя, пока остаются действительными сессия и попытка. Исходный запрос не отправляется повторно. В автоматическом режиме ведущий с незаконченной оценкой, который закончил на инструментах без итогового ответа, может получить ещё один запрос в пределах общего лимита двух продолжений. Ожидание пользователя, явная остановка и неопределённые исходы сохраняют приоритет. При исчерпании попыток `incompleteTurn` указывает на номер незавершённого хода.

В обычном чате GigaCode `workflow_skill` получает точное имя из локального каталога, этап и обоснование. Ограничения роли и отключения навыков проверяются той же логикой, что в управляемых задачах. Позиция чтения хранится в памяти только для текущей попытки. Свойство `manualOnly` в выдаче поиска обозначает запрет автоматического вызова. Начальные методики профиля определяет необязательное поле `startupSkills`.

Действие `workspace_ops keep` закрепляет собственный временный файл текущей попытки. Для обычного доступного файла в `zone="workspace"` без записи о временном владении ответ `{kept:false, reason:"not_temporary", hint}` объясняет, почему операция не нужна. Файл, индекс Git и реестр артефактов при этом не меняются. Такая квитанция не подтверждает сохранение результата и не даёт разрешения удалить файл.

Явная просьба пользователя пропустить тесты сохраняется в `session.skipTests`. Указание учитывается и у исполнителей этого поручения. До передачи оперативного уточнения учитывается его запрет, пока он находится в очереди или ожидает подтверждения. Новая явная просьба выполнить тесты снимает запрет после доставки. Текст инструмента, описание задачи и содержимое вложений не устанавливают эту настройку.

Перед запуском проверки Harness и при запросе разрешения ACP модуль `check-policy.js` распознаёт тестовую команду по программе и аргументам. Для локальных npm-скриптов он также читает объявления из `package.json`. Составная команда с тестами пропускается целиком. Недоступные Harness внутренние вызовы внешнего CLI и уже запущенные процессы этим способом не контролируются. Пропущенная проверка возвращает `skipped: true`, `ok: false`, `code: null`. У состояния `task.checks.state = "skipped"` нет доказательства успешной проверки.

При автоматическом выборе веток `targetRequest` сопоставляет действие и назначение в одной части фразы. Сведения о базовой ветке сами по себе сохраняются в исходном поручении без создания задачи на перенос. Явно выбранные цели и команды публикации обрабатываются отдельно.

### Адреса и объём данных

- `worker_list({scope:"contacts",offset:0})` возвращает до 12 адресатов и `nextOffset`. Вне управляемого плана для обмена между ветками нужны активные участники одной работы с проверяемой связью через родительские чаты. Передача через `send_message` по точному ID с типом `info` не передаёт права автора, команды остановки или решения пользователя. Независимое ревью сохраняет изоляцию.
- `task_list({brief:true})` возвращает поля `id`, `key`, `title`, `workspaceId`, `status` для доступных карточек. Полный текст возвращается по `task_get({id})`.
- Для условного чтения файла передайте `workspace_ops({action:"read",path,if_read:"new"})`. Вместе с содержимым придёт `readId`. Подставьте его в `if_read` при повторном обращении. При совпадении области, пути, кодировки и версии вернутся `unchanged:true` и `version`. Если нужны исходные данные, опустите `if_read`. Обычное чтение и обычный список задач сохраняют прежнюю форму.
- В адаптивном режиме успешные правки и проверки в разных зарегистрированных проектах дают ведущему повод повторно оценить независимость результатов. Учитывается физический репозиторий. Указание пути в тексте или чтение зависимости не запускает исполнителей. Реальный план требует отдельного решения ведущего, проверяется обычным порядком и соблюдает лимиты.

## Доставка ответов на вопросы

Флаг `question.answered` закрывает форму. Поле `question.answerDelivery` отражает состояние передачи в исходном чате и копии вопроса у координатора. Значения `queued`, `dispatching`, `completed`, `cancelled` и `unknown_delivery` используют тот же словарь, что и обычные сообщения. При чтении старых записей поле может отсутствовать.

В очереди ответ связан с вопросом через `answerTo`. Для необязательного вопроса Harness может добавить в элемент `liveAnswer` с полями `expectedTurn`, `text` и необязательным `skipped`. В текущем ходе адресованный ответ передаётся вместе с подходящим результатом MCP, в том числе при следующем `ask` с явным `blocking:false`. Квитанция сверяется по попытке, вызову и точной возвращённой копии. При отсутствии подходящего вызова сохраняется полный текст для следующего хода. При потере подтверждения автоматического повтора нет. Несколько необязательных ответов идут в порядке поступления.

## Инструменты в общей папке и каталог команд

У обычного ведущего GigaCode ACP в доверенной общей папке режим полного доступа может открыть `run_shell_command`, `write_file`, `edit`, `replace` и `apply_patch`. Решение зависит от текущего владельца готовой работы, роли, режима и исключений профиля. При запуске список входит в ревизию ACP и отражается в `runInfo.rootShell` и `runInfo.rootEditors`. Понижение доступа отзывает полномочия текущего хода даже после немедленного возвращения прежнего режима. Новые права действуют со следующего хода. Для одноразового разрешения нужны точные данные вызова встроенного инструмента и повторная проверка текущих прав. Команды имеют права процесса, включая запись. Файловые операции `workspace_ops` в зоне `workspace` у такого ведущего ограничены просмотром зарегистрированных проектов через `list`, `stat`, `read` и `search`. Собственные результаты можно сохранять в `zone="temp"`.

В пределах одной попытки MCP и хода ведущего повторный `inspect_context` может вернуть для неизменной крупной справки `facilities` сокращённый ответ с `factId` и `unchanged:true`. Для полного ответа передайте `full_facilities:true` с прежними параметрами. Права и состав каталога проверяются заново. Поля текущей работы остаются актуальными.

В ответе `workflow-tools?composer=1` поле `commands[].name` может содержать путь из нескольких слов. Сервер объединяет объявления провайдера с распознаваемыми статическими ветвями команд установленного клиента. Отдельный поток читает только синтаксис локальных файлов установки и возвращает имена. Код клиента не исполняется. Динамически вычисляемые продолжения могут отсутствовать. При недоступности индекса сохраняется основной каталог.

## Отказ инструмента до исполнения в ACP

Ограничение `workspaceFence` продолжает управлять локальным доступом. Для внешнего MCP соединение сверяет идентичность инструмента по метаданным провайдера и идентификатору вызова в текущем ходе. Заголовок и аргументы не подтверждают источник. `externalMcpPermission` учитывает разрешения запуска и актуальную конфигурацию. При отзыве права до ответа карточка закрывается без выдачи разрешения.

Событие `workspace_denied` отмечает собственный отказ Harness. Если на него получен терминальный ответ `cancelled`, при отсутствии пользовательской остановки и отказа подтверждается доставка запроса агенту. Результат запрещённого инструмента остаётся ошибкой. При подтверждённом отказе или отсутствии имени инструмента и отсутствии ответа модели возможны две короткие подсказки для продолжения в той же сессии. Счётчик ограничивает служебные запросы. Число попыток самого агента в ходе не ограничивается этим механизмом. Очередь, ожидание человека, восстановление, явная отмена и неподтверждённое изменение исключают автоматическую подсказку.

## Подсказка продолжения ACP

После `end_turn`, включая первый интерактивный ход, GigaCode может прислать `qwen/notify/session/prompt-suggestion`. Харнесс принимает
поддерживаемую форму только для активного сеанса и недавно завершённого хода. Поздние, повторные и
несогласованные события отбрасываются. Подсказка показывается рядом с пустым полем ввода. Принятие
копирует текст в черновик, отправка остаётся отдельным действием.

На GigaCode 26.11.141 наблюдалась обезличенная пара кадров с завершением хода и уведомлением.
`test/fixtures/gigacode.acp-followup.live.json` хранит эту пару, а отдельный синтетический peer проверяет
отказоустойчивость и сверку хода в `test/acp-followup.test.js`.

## Безопасность

- Слушать на `config.host` (по умолчанию 127.0.0.1).
- Отклонять любой HTTP/WS-запрос, у которого заголовок `Host` не `127.0.0.1:<port>`, `localhost:<port>` или `[::1]:<port>`
  (защита от DNS-rebinding). WS дополнительно требует, чтобы `Origin` отсутствовал или совпадал с хостом.
- Случайный токен в `<dataDir>/token` (создаётся один раз). `index.html` отдаётся со вставленным
  `<meta name="harness-token" content="...">`; каждый вызов `/api` и `/ws` требует его.
- Заголовков CORS нет. Статические файлы только из `web/dist`. Тела запросов ограничены 1 МБ.
- Секреты для MCP-серверов только в файле секретов (вне репозитория); `data/` и `harness.config.local.json` в gitignore.

## Дополнения к интерфейсу 0.1.26

- `GET /api/state` сообщает доступные терминалы в `shell.profiles[]` с полями `id, label`. `POST /api/sessions` для `kind=terminal, agent=shell` принимает `shellProfile` из этого списка. Без поля используется прежний профиль. `GET /api/terminal-icons` отдаёт словарь локальных PNG в виде data URL или пустой объект.
- `POST /api/sessions/:id/messages` принимает `replyTo` для ссылки на собственное сообщение или ответ агента в том же чате. С флагом `reply-excerpt` можно передать `replyQuote` длиной 1–960 символов. Сервер сверяет выделение с текстом после маскирования, учитывая пробелы и базовую разметку Markdown. В пользовательском сообщении список путей не входит в выделение. Метки реальных вложений можно пропустить при выделении фразы. Несовпадение даёт 409. В `reply {id, author, turn, text, excerpt?}` у фрагмента стоит `excerpt: true`. Цитата передаётся отдельно от указания. При повторной доставке учитываются ID источника и выбранный фрагмент. Без фрагмента формат прежней квитанции сохраняется.
- `GET /api/sessions/:id/messages?view=user-nav` принимает `q, offset, anchor, limit=0` и отдаёт `{count,before,total,offset,items}` с максимум 100 превью. При limit=0 возвращаются только счётчики.
- `POST /api/sessions/:id/queue/reorder` принимает `id, targetId, expectedIds, expectedTurn`. Сверяется весь порядок ID. Перемещение внутри одной группы сохраняет квитанции. `POST /api/sessions/:id/background/:messageId/stop` требует локального владельца и повторно подтверждённого процесса. Нельзя передать PID из интерфейса. После перезапуска доказательство родства не восстанавливается. `GET /api/runtime/resources` включает терминалы и распределение процессов по сессиям.
- Для немедленного повтора `POST /api/sessions/:id/revive` сверяет `expectedRetryAt`. После сверки `POST /api/recovery/confirm` с `continueWork` может продолжить самостоятельный чат без очереди. Неизвестный результат внешней операции требует подтверждения.
- Оркестратор получает до трёх указателей на возможных владельцев уточнения. Сходство текста не пересылает сообщение само по себе. Действующий план и попытка проверяются при отправке. Резервный CLI использует `HARNESS_NODE` и `HARNESS_CLI`, принимает JSON через `--stdin`, работает с тем же удостоверением агента и теми же квитанциями. В списке MCP `catalogScope` различает подключения приложения и агента.
- При запуске значения по умолчанию ограничены памятью и доступными CPU. При ≤4 ГиБ или ≤2 CPU лимиты исполнителей всего и на задачу равны 1/1, процессов ACP в памяти и в простое 2/0. При ≤8 ГиБ или ≤4 CPU соответственно 2/2 и 4/1. Для остальных машин 4/3 и 8/2. Явные настройки имеют приоритет. Одновременно по умолчанию идёт одна проверка проекта.

### Уточнения и цели публикации

- `orchestration.defaultAutonomy` задаёт для новых чатов режим `consult`, `independent` (по умолчанию) или `no_questions`. Исполнители берут текущий режим ведущего чата. Это поле не меняет режим доступа. В последнем режиме `ask(blocking:true)` сохраняет адресуемый вопрос с `deferredUser` и возвращает управление сразу. `deferredQuestionCount` отражает число таких вопросов. До ответа `worker_done(done)` не принимается.
- `inspect_context(include_targets:true, workspace_id, target_query?)` возвращает `delivery.proposalBase` для `task_propose_targets`, текущие цели, исключения, локальные и отслеживаемые ветки, известные статусы PR. Фильтр ограничивает выдачу по подстроке имени, максимум 40 веток. Это наблюдение не подтверждает свежесть удалённых данных и не даёт разрешения публиковать. Начальная ревизия, сообщение пользователя и HEAD сверяются повторно при применении.
- Для ошибки запуска `AGENT_EXECUTABLE_NOT_FOUND` в сообщении могут присутствовать `errorCode` и `attemptId`. Перед повторным запуском нужно восстановить путь к исполняемому файлу.

### Вопросы исполнителя и восстановление

- `waitingForCoordinator` показывает, что на все блокирующие вопросы исполнителя сейчас отвечает координатор. До передачи пользователю такие вопросы не требуют действий во «Входящих».
- Для принятого `send_message` в чате отправителя отображается вызов инструмента. Если вызов с теми же данными не виден, Harness сохраняет системное сообщение с `outgoingMessage: {to, targets, subtype}`. Это запись в истории без повторной доставки.
- До приёмки задачи журнал `task.log` хранит события `agent_done` и `agent_failed` с полями `data.sessionId`, `data.turn` и `data.summary`. Событие `rework` отделяет предыдущую итерацию. Сводка в журнале ограничена 4000 байт UTF-8.
- Кнопка приёмки вызывает `POST /api/tasks/:id/accept-report` с полями `updatedAt, logLength, sessionId, at, summary` из показанной задачи и отчёта. Сервер сверяет исполнителя, последнюю итерацию, проверки и ревью, в том числе после асинхронной сверки публикации. При расхождении возвращает 409 и оставляет статус прежним. Принятие меняет локальный статус без перехода в трекере.
- Флаг `launch-autonomy` допускает `autonomy` в `POST /api/handoff` и `POST /api/sessions` для нового ведущего чата. Значение `consult`, `independent` или `no_questions` задаётся до первого хода. Возврат к существующему чату сохраняет его режим.

### Бюджет и выгрузка памяти

- `orchestration.memoryBudgetMiB` принимает 0 (автоматически) или целое число от 512 до 262144. В автоматическом режиме берётся наименьшее из 8192 МиБ, 1024 МиБ плюс 512 МиБ на доступный логический процессор и трети доступного компьютеру или контейнеру объёма с округлением вниз до 256 МиБ. Минимум — 512 МиБ. Порог `minFreeMemoryMiB` для свободной памяти системы действует отдельно.
- `GET /api/runtime/resources` возвращает `memoryBudgetBytes`, `memoryUsedBytes` и `memoryBudgetExceeded`. Суммируются рабочие наборы процесса сервера, агентов, терминалов и их наблюдаемых потомков с проверкой принадлежности. Один процесс учитывается один раз, но у процессов могут быть общие страницы. При неполном замере расход равен `null`, флаг превышения — `false`. Память окна Electron отображается отдельно.
- При превышении бюджета новые ходы и управляемые операции ждут. Активные процессы продолжают работу. Замер при допуске использует тот же кэш на четыре секунды, что и панель. При зависшем сборщике остаётся независимая проверка свободной памяти компьютера.
- Флаг `memory-reclaim` разрешает локальному владельцу `POST /api/runtime/reclaim-memory {}`. Ответ содержит `releasedConnections` и `releasedTranscripts`. Выгружаются восстанавливаемые простаивающие подключения и чистые неактивные истории. Запрос не удаляет файлы или очередь. После очистки следующий запрос ресурсов выполняет новый замер.

- Для распределения работы в пределах утверждённого плана у `ask` есть `answer_authority: "coordination"`. Координатор получает адресное сообщение. Только его текущий чат с точной ревизией плана может прислать ответ через `answer_question`. Вместо ответа координатор может передать `escalate_reason`. Через 120 секунд без решения вопрос тоже переходит пользователю. Технические факты сохраняют отдельный механизм проверки, полномочия исполнителя не расширяются.
- Вопросы со статусом `awaitingLateAnswer` сохраняют свой идентификатор после завершения ожидания. Их можно открыть и ответить позже. Автоматическое восстановление истёкшего вопроса при старом `unknown_result` разрешено только для подтверждённой локальной операции чтения и вопроса без записей, фоновых команд и удерживаемых файлов.
- `POST /api/handoff` принимает `requestId` для нового свободного поручения с Главной. При повторе запроса после потери ответа клиент сохраняет этот ID. Намеренная новая отправка того же текста использует новый ID.

## Контракты 0.1.30

### Обнаружение деревьев и выбор базы

`GET /api/workspaces/:id/worktrees` перечитывает регистрацию Git. Записи, созданные другими программами, получают `createdBy: "external"`. У новой ветки без коммита заполнена `branch`, а `head` пуст. При detached HEAD поле `branch` равно `null`, в `head` находится хеш. Если привязка повреждена, запись с `available: false` не служит местом запуска. Ветка без доступного дерева имеет `worktree: null` в списке веток. Проверку объекта коммита уточняют `enrich=1` и `worktrees/info`. Отсутствие основного `.git/HEAD` может помешать самому Git перечислить деревья.

Возврат фокуса и восстановление видимости окна объединяются для раскрытых проектов. Внешнее создание не порождает собственного события WebSocket. Данные для подписи «База» доступны через `view=base`. Выбор совпадает с выбором цели PR, без чтения списка изменений и формирования описания. Ответ повторно используется до пяти секунд с привязкой к дереву, ветке, проекту, настройкам, сессиям и задачам.

### Проект с диска и режим сна

На Главной выбор каталога использует `FolderPicker` и `POST /api/workspaces {path}`. Запись с `kind: "folder"` при явном подключении становится проектом с прежним ID. Одновременный выбор пути из двух окон не создаёт дубликат. Проект может иметь `isGit: false`. Новый внешний путь не расширяет ранее вычисленную общую папку, пока в ней остаются как минимум два проекта. Для `POST /api/handoff` клиент передаёт ID выбранного проекта. Выбор папки не запускает агента.

В Electron основной процесс хранит `keepAwake` в `desktop-preferences.json` каталога данных. Варианты — `off` по умолчанию, `always`, `agent`. IPC `desktop:keep-awake` проверяет окно и источник, возвращает режим, фактическое состояние и предупреждение. Изменения передаются всем окнам через `desktop:keep-awake-changed`. На профиль приходится один запрос `prevent-app-suspension`. В режиме `agent` используется существующий опрос `runtime/status` с периодом три секунды и полем `activeAgents`. Открытый терминал сам по себе не включает защиту. Закрытие последнего окна без трея или выход снимает запрос.

### Настройки и расходы

Список «Проекты» строится по уже загруженным папкам. Параметр `workspaceId` ограничивает вычисление сводки одним проектом. Переименование и значок хранятся по ID в локальных предпочтениях интерфейса. Они не меняют пути или идентификаторы поручений.

`terminal.defaultProfile` и `terminal.byWorkspace[id]` принимают обнаруженные идентификаторы из `/api/state.shell.profiles`. Значение `null` в патче восстанавливает наследование. Приоритет от высшего к низшему — явный `shellProfile` создаваемого терминала, проект фактической рабочей папки, глобальное предпочтение, `config.shell`. Если выбранная программа исчезла, запуск сообщает об этом. Терминал агента и ACP используют собственные настройки.

Параметры `/api/projects/:id/hooks` принадлежат локальному владельцу. Начальные значения — `trusted: true`, `hooks: "inherit"`. Значение `trusted: false` приостанавливает проектные исключения команд и переводит следующие ходы GigaCode на `disableAllHooks`. Выключение хуков также доступно независимо от доверия. При изменении условий тёплое соединение ACP сменяется после завершения активного хода. Режим плана и несовпадение ID с фактической папкой исключают применение чужих разрешений. Изменения не переписывают файлы пользовательского CLI.

`GET /api/settings` и `PUT /api/settings` поддерживают частичные изменения. Значения для одного проекта привязаны к его точному идентификатору в локальном профиле. Пустое поле при чтении чужой области не даёт прав на её изменение.

| Поле | Содержимое | Правило |
|---|---|---|
| `orchestration.smartFeatures` | `context`, `skills`, `followThrough`, `advice` | Булевы флаги, новые по умолчанию включены. Учитывается прежнее отключение `planCheck`. |
| `orchestration.workAreaDefault` | Строка до 1000 символов | В `db.prefs.workAreaDefault`. По умолчанию пусто. Применяется при отсутствии отдельной записи проекта. |
| `orchestration.workAreaByWorkspace[id]` | Строка до 1000 символов либо `null` | В `db.prefs.workAreaByWorkspace`. Пустая строка удаляет исключение и возвращает наследование. `null` явно отключает подсказку. В GET возвращаются только сохранённые исключения зарегистрированных проектов. |
| `git.conventionsByWorkspace[id]` | `mode` со значением `auto` или `manual`, `branchTemplate`, `commitTitleTemplate`, `commitBodyTemplate`, `prTitleTemplate`, `prBodyTemplate`, `commitAdvice` | В `db.prefs.conventionsByWorkspace` для Git-проектов. Значение `null` удаляет переопределение. Для советов нужны разрешения и проекта, и глобального флага `advice`. |

Уточняющая сводка добавляется на вход текущего хода отдельно от пользовательского сообщения. Она не запускает постоянного фонового помощника. Для незакрытых шагов, известной неуспешной проверки или недостающего отчёта `planCheck` может поставить один служебный ход с `followThrough`. Такой ход не создаёт собственное продолжение. Ожидание другого процесса, ручную остановку и незавершённое решение пользователя нельзя трактовать как недостающий отчёт.

### Выбор работы, роли и границы

1. `inspect_context({include_work:true})` возвращает `workAssessment` с `sessionId`, `sourceMessageId` и максимум пятью доступными `candidates`. Вариант содержит идентификаторы сессии, задачи и запуска, заголовок, время активности и рабочие области. Заголовки рассматриваются как данные.
2. `assess_work` принимает `source_message_id`, `finding` из `answer/local_edit/independent_parts`, `action` из `new/continue/rework/clarify`. Для продолжения и доработки нужен `target_session_id`. Прежний вызов только с `finding` сохраняется для ожидающего оценки WorkRun. Переход в другой чат требует адресного ответа пользователя. При запрете вопросов неоднозначность остаётся `unresolved`. Перед передачей повторно проверяются права и рабочая копия.
3. Действующая зона проекта доступна через `inspect_context({workspace_id}) → facilities.workArea`. При её изменении или отключении следующий обычный запрос обновляет контекст открытого чата. Совпадающие подсказки для нескольких проектов передаются один раз. Для командной работы с подсказкой координатор передаёт `workScope` в `workflow_prepare` либо в обычный `submit_plan` с записью. На каждый проект нужна строка `{workspaceId, access, criteria, reason, writePaths?}`. Для `write` указываются конкретные относительные пути. Каждый критерий должен входить в `acceptance` шага с указанным доступом. Шаг чтения, проверяющий результат записи, повторяет критерий автора правки. `revise_plan` наследует или сужает границы. `plan_status` показывает их владельцу.
4. Необязательное `nodes[].teamRole` задаёт специализацию. Допустимы `analyst`, `architect`, `developer`, `backend`, `frontend`, `designer`, `tester`, `reviewer`, `auditor`, `researcher`, `writer`, `operations`. Роли могут повторяться. Они не повышают права и не выбирают модель. Независимые ревью и аудит выполняются с доступом на чтение. Передача поручения в существующий чат не меняет его родителя.

### Проекты без Git в управляемом плане

Явно подключённый проект с `isGit: false`, абсолютным путём и без `kind` участвует в передаче с Главной, группах `taskIds`, `submit_plan`, `revise_plan` и проверках. Варианты `kind: root` и `kind: folder` не становятся целями плана. Один план может содержать Git-проекты и обычные папки.

- `workspaceBindings[id]` и базовый снимок плана содержат привязку к физическому корню. Для `kind: plain` поле `tree` задаёт канонический каталог, а `repo` идентифицирует его по пути и данным файловой системы. Перенос или подмена каталога требует повторного выбора.
- Шаг работает прямо в проекте. Шаги записи в одну папку связываются зависимостями и выполняются последовательно. Разные проекты могут работать одновременно. Для Git сохраняется размещение по рабочим деревьям.
- Для обычной папки свидетельство содержит `kind: plain`, `rootId`, `cwd`, `fingerprint` и `head: null`. Сверка цепочки учитывает результаты принятых предшественников и последнюю версию файлов. Изменение проверяемых файлов или настроенной команды лишает старое подтверждение актуальности.
- Из снимка исключаются `node_modules`, `.venv` и пути из `git.excludeFromCommit`. Пределы полного снимка составляют 64 МиБ обычных файлов и 50 000 файлов и каталогов после исключений. Непроверяемые ссылки, вложенный Git и превышение предела блокируют приёмку. Исключённые пути нельзя назначать для записи в таком плане.

### Выбор процедур и доказательства

Флаг `composer-catalog` открывает `GET /api/agents/:id/workflow-tools?composer=1` с одной областью `sessionId`, `workspaceId` либо `cwd`. Ответ содержит `commands` и `skills` с именем, источником и необязательным описанием. Текст процедур, секреты и пути файлов не входят в этот ответ. Для ACP каталог уведомления `available_commands_update` доступен только на соответствующем соединении и только после совпадения ID сессии. Пустое новое объявление очищает прежний список. Доступность конкретной команды зависит от провайдера.

Ввод `$name` в сообщении пользователя разрешается повторно в выбранном дереве перед отправкой. При подтверждённом инструменте и однозначной нативной привязке передаётся указание загрузить навык. Для локальной инструкции используется ограниченный объём текста либо ссылка на выбранный файл. Программные сообщения, цитаты кода и фрагменты отчётов не авторизуют загрузку. Пользовательский навык не может заменить служебные операции Harness одной декларацией имени или назначения. Для OpenSpec сохраняется отдельная проверка стадии и разрешения.

`inspect_context({include_procedures:true})` даёт `procedures` с `catalog[{stage,kind,name,access}]`, `change`, `sourceMessageId` и наблюдениями `observations` текущего хода. `workflow_procedure({stage,kind,name,change,source_message_id})` заново разрешает точное совпадение в разрешённой рабочей копии. Для выдачи текста можно передать `delivery: "inline"`. Ответ с `execution: "unconfirmed"` выдаёт методику или способ вызова. Для sync и archive нужны точная пользовательская команда с ID изменения либо решение по конкретному дереву, изменению и версии процедуры. При `needs_user` исполнитель ждёт решения, при `blocked` действие не выполняется.

Проверяющий получает назначенную попытку через `workflow_begin_verify`, читает процедуру через `workflow_skill` и передаёт результат через `workflow_verify_report`. Факт чтения, состояние OpenSpec и проверка структуры сами по себе не подтверждают реализацию. Для распознанной команды учитывается более поздний завершённый результат той же попытки, рабочего каталога, исполнителя, хода и права на выполнение. Изменение проверяемого снимка требует новой попытки.

### Git и выбор проверок

В управляемом процессе необходимость ревью пересматривается по фактическим изменениям. `reviewForChanges` оценивает пути, размер, достоверность исходного состояния, риски, спецификацию и обязательные условия. Для обычного чата агенту доступен `worker_run({review_changes:true, spec})` в своём Git-проекте. Harness сам проверяет состав правок. При `status: "not_needed"` мост возвращает причину без запуска и без ожидания мнимой сессии. Иначе создаётся отдельный исполнитель на чтение. Оценка не выдаёт разрешения публиковать. В управляемой задаче действует её собственный протокол приёмки.

При выборе ревьюера учитываются разрешённые уровни и реально доступные модели. Предпочтительна другая семья, затем отличающаяся модель той же семьи. В обычном режиме при единственной модели остаётся независимый чат. Для обязательного кросс-ревью отсутствие подтверждения независимости блокирует приёмку.

- `inspect_context({include_git:true,include_checks:true})` принимает каждый флаг и отдельно. Ведущий чат с правом `assess_work` может добавить `include_work:true` и получить `workAssessment` в том же ответе. Рабочая папка определяется по сессии. `git` содержит `workspaceId`, `mode`, `templates`, `publication`, инструкцию и при разрешении `commitAdvice`. В `publication.state` возможны `required`, `blocked`, `ready`, `unconfigured`, `confirmation_required`. Эти сведения не разрешают публикацию.
- `checks` содержит `required` и при включённых подсказках кандидатов с каталогом, причиной и доступными аргументами. `check_paths` принимает относительные пути текущего проекта с `include_checks`. Подбор сам ничего не запускает. `workspace_ops` с `action: "check_start"` запускает назначенную команду при наличии права. Результат читается через `check_wait` или `check_status` по ID. Повторный запуск требует `retry: true`.
- `POST /api/git/generate` для `kind: "commit"` может вернуть отдельное поле `commitAdvice` с `mode` из `single/split/uncertain`, `reason` и необязательными `groups[{title,paths}]`. Подсказка не пишет в индекс.
- Перед защищённой публикацией сверяются команда, последняя попытка, дерево, ветка, HEAD и состояние файлов. Ошибка обязательной проверки блокирует действие. Если допустимо разовое решение владельца, HTTP 409 содержит `code: "CONFIRM_PUBLICATION"`, `execution: "not_executed"`, `publicationApproval` и `direct`. Одноразовое подтверждение действительно 120 секунд для того же состава и операции. Потеря связи не даёт права на повтор. Строгие требования сдачи управляемой задачи сохраняются. Подробности и границы контроля приведены в [разборах](CASES.md).

### Вложения и ошибки ОС

`GET /api/fs/file` для доступного текстового вложения возвращает `readOnly: true`. Чтение ограничено каталогом вложений соответствующего чата. При флаге `copy-file` в Windows `POST /api/open` с `{target:"copy-file", cwd, path}` помещает проверенный файл в системный буфер обмена. Копирование самого изображения в PNG и его просмотр выполняет клиент.

HTTP-ошибки сохраняют статус и сведения о конфликте. Подтверждённый системный отказ даёт `ACCESS_DENIED`, явное требование повышения прав — `ELEVATION_REQUIRED`, блокировка файла — `RESOURCE_BUSY`. Код выхода программы не служит доказательством отказа Windows. Для частичного замера `GET /api/runtime/resources` сохраняет HTTP 200 и может содержать `accessError: {code,message}`. Неизвестный расход равен `null`, флаг превышения бюджета остаётся выключенным. Повышение прав автоматически не выполняется.
