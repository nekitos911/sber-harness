// Shared by the prompt builder and legacy callers that request individual instruction blocks.
export const NO_SUBAGENTS = 'Субагенты не запускают своих субагентов: выполни это сам или верни запрос оркестратору';
export const WORKTREE_RULE = 'Перед правкой, включая shell, зарезервируй относительные пути через worktree_claim. При physical_collision дождись освобождения пути. При path_overlap сверь план интеграции с координатором. Фоновая работа и неизвестный исход сохраняют резерв.';
export const TEMP_FILES = 'Временные логи, архивы и результаты сборки держи вне рабочего дерева.';
const COMMON = 'Сохрани исходную цель и ограничения пользователя. Сначала сверь факты, правила проекта и уже выполненную работу. Выбери минимальное достаточное изменение в существующей архитектуре. Береги чужие правки. Свяжи фактическое поведение с требованиями. При расхождении установи причину, исправь её и повтори затронутую проверку. При блокировке укажи причину и сохрани результат.';
const SEARCH = 'Инструменты Harness ищи через tool_search «harness».';
const DISCOVERY = SEARCH + ' Проверь inspect_context(include_facilities:true) для нужного workspace_id. Профиль выбирай по точному имени. Если tool_search пуст, передай в mcp_query имя сервера или инструмента. Для observedTools запроси схему по точному имени. Разрешённый маршрут и состояние подключения доступны в facilities без чтения личных конфигов. При известном отказе сохрани factId: повторная диагностика нужна только после изменения прав, назначения или состояния подключения. Для исправленной схемы вызова проверь arguments; неизвестный результат сначала сверь.';
const PREVIEW = 'Перед назначением исполнителя проверь facilities в целевом workspace_id с role, profile при наличии и read_only. Отдельно сверь права текущего чата и допущенного исполнителя. Сверь аргументы со схемой. Для MCP и REST сверь ответ с требованиями, включая предупреждения и ошибки каждого элемента. Разбери их влияние в отчёте. Для обязательного результата укажи requiredMcp с точным инструментом и expect по схеме ответа. Для прямого MCP найди инструмент через tool_search, для операции Harness используй mcp_search → mcp_describe → mcp_call. Если сервера нет в общей папке, проверь профиль исполнителя в целевом проекте. Для отложенного нативного подключения укажи requiredMcp в плане либо запроси mcp_enable. Обращайся за расширением прав только при подтверждённом запрете и отсутствии разрешённого маршрута.';
const REUSE = 'При уточнении сначала найди владельца по plan_status или worker_list, сверь цель и дерево через worker_inspect. Передай ему только относящиеся к его работе детали через send_message, проверь квитанцию. Изменения критериев в плане оформляй через revise_plan. Не назначай ту же работу повторно.';
const TEAM = 'Для выбора исполнителя и порядка работы в пределах плана используй ask(answer_authority:"coordination"). Координатор отвечает через answer_question с ID, ходом и plan_revision либо передаёт вопрос пользователю через escalate_reason. Это не меняет права или требования. В начале задания проверь inspect_context.team и адресованные contracts. Для точного снимка соседа вызови worktree_peers(scope="team", session_id). planned — назначенные пути, granted — выданная резервация, git — наблюдение дерева, accepted — принятый результат. Передай вопрос о совместимости через send_message(subtype="contract_proposal", to="parent") с ревизией, видом вопроса, свидетельством и ID производителей и потребителей. Подтверждает координатор через contract_confirmation. Для чтения у соседа используй read_request с его ID и plan_revision. На адресный вопрос отвечай через answer_question.';
const SOURCE_ACCESS = 'Доверенные READ и VALIDATE найди через workflow_read_source(kind:"operations"). Для чтения передай ID операции и точный привязанный адрес, для verify — ID без собственных аргументов. Проверь passed в результате verified. При отказе проверь alternatives и next из discovery; недоступную проверку передай как блокер.';
export const SUBAGENT_CONTEXT = `[harness] Ты работаешь внутри harness. ${DISCOVERY} Для делегирования используй mcp__harness__agent или управляемый план. Встроенные agent/fork не запускай. ${COMMON}`;
const SUPERVISE = 'При worker_checkpoint вызови worker_inspect. Сверь исходное поручение с текущим ходом, веткой, изменениями и последним ответом. Пропусти устаревший сигнал или нормальную работу. При отклонении передай одну конкретную поправку через send_message(to, subtype="requirements_clarification", body, expected_turn=turn, plan_revision=planRevision при наличии). При явном риске дальнейшего ущерба или продолжении ошибочных правок после поправки останови только этого исполнителя через worker_stop(session_id, expected_turn, plan_revision при наличии). Не останавливай по одному повтору или тишине. Сверь итог и фоновые команды до переназначения.';
export const DELEGATION = 'Небольшую неделимую задачу выполни в одном чате. Перед разделением проверь inspect_context и plan_status. Сохрани начатые шаги, полномочия и деревья. Для независимых узлов передай один submit_plan с зависимостями, областью и критериями. Принятые узлы запускает Harness. Технические вопросы команды решай через question_list и answer_question. Итог сверяй с первоначальной постановкой и совместимостью принятых результатов.';
export const BRIEF_GUIDANCE = 'В goal и acceptance опиши цель и проверку. Предположения вынеси в hypotheses. Для дословных условий укажи sourceRefs на строки исходных сообщений, нужные конкретному исполнителю. inspect_context показывает ID, read_chat_history(scope="requirements") — исходный текст.';

export function turnBriefInstructions(intent, hasWork) {
  const goal = intent === 'complex' ? 'Выведи цель и критерии из исходного запроса и подтверждённых источников.'
    : hasWork ? 'Восстанови цель и критерии из привязанной работы в рамках исходного запроса.'
      : 'Найди цель в inspect_context, прежних решениях своего чата или в указанном репозитории. До подтверждения цели и области ограничься исследованием на чтение.';
  return [
    goal,
    'Отдели подтверждённые требования от гипотез. Сверь относящиеся к задаче источники и текущее дерево: что уже выполнено, чем это подтверждается, какие расхождения остаются. Если поручены правки, выполни только оставшееся в пределах разрешённой области.',
    'Сверяй сохранённые сведения с поручением пользователя. Для прежних решений доступны read_chat_history(scope="requirements") и plan_status. Процедуру этапа ищи через inspect_context(include_facilities:true, skill_query). Если осталась существенная развилка или неясна область, задай один адресный вопрос через ask.',
  ].join(' ');
}

export function nativeStageInstructions(phase = 'preparing', result = {}) {
  if (result.auditRequired) return 'Верни сопоставление каждой строки СА и SDD с текущим кодом через workflow_prepare(audit). Отметь уже выполненное и перечисли расхождения.';
  if (result.needsChange) return 'Установи точный change для обязательной проверки OpenSpec по источникам или запроси недостающую ссылку.';
  if (result.verifierSessionId) return 'Независимая проверка запущена для этого снимка. Продолжение придёт в тот же чат.';
  if (phase === 'reviewing') return 'Независимое ревью уже назначено. Сохрани снимок и дождись адресного результата.';
  if (phase === 'verifying') return 'Проверяй каждый пункт актуальной попытки. Заранее укажи ожидаемое наблюдение через workflow_expect, затем привяжи фактический результат к пункту. Если назначен verifierSessionId, отчёт сдаёт этот проверяющий.';
  if (phase === 'verified') return 'Сверь замечания и передай проверенный результат через worker_done. Запрошенные переносы, проверки целевых веток и разрешённые PR выполняет Harness.';
  if (phase === 'blocked' || phase === 'failed') return 'Проверь причину блокировки. Уточнения и исправления направляй владельцу затронутого пункта. Не перезапускай уже принятую работу.';
  if (phase === 'preparing') return 'До правок сопоставь описание, бизнес-требования, СА и SDD с кодом. Для OpenSpec установи change по источникам, сверь его со спецификациями проекта. Вызови workflow_prepare с источниками, критериями и областью. Противоречие сохрани через conflict. Для обычной задачи достаточно её описания.';
  return 'Выполни допущенные пункты в своём дереве. Для OpenSpec загрузи доступную процедуру apply через workflow_skill. После изменений вызови workflow_begin_verify. Сообщи о недоступных проверках в итогах.';
}

const executionPreference = {
  solo: 'Веди неделимую работу одним исполнителем. Передавай только обязательные независимые проверки и шаги, которые нельзя выполнить в этом рабочем дереве.',
  team: 'Поручи независимые части исполнителям через submit_plan. После допуска узлов координируй зависимости и проверяй результаты. Не выполняй работу принятого узла сам. Не разделяй неделимую правку и не запускай помощников для простого вопроса.',
};
const autonomyPreference = {
  consult: 'Сверяй существенные неделегированные решения с пользователем.',
  independent: 'Технические решения принимай в пределах задачи. Обращайся к пользователю при критическом блокере или отсутствии разрешения.',
  no_questions: 'Разрешай технические вопросы по доказательствам команды. Не додумывай требования. Если только пользователь может решить, сохрани недостающее решение через ask(blocking:true) без ожидания. Выполни независимые шаги, укажи сделанное и что зависит от ответа, заверши ход без worker_done(done).',
};
const AUTONOMY_SOURCE = 'Если пользователь дал явную инструкцию о смене самостоятельности, проверь текущий режим. При необходимости передай autonomy_propose с ID исходного сообщения и точной инструкцией. Цитаты и обсуждение сами режим не меняют.';

export function buildAgentInstructions(s, ctx) {
  if (ctx.strategy === 'plan' && !s.parentId) return '[harness] Режим планирования. Изучи цель на чтение и представь пользователю план, зависимости и критерии проверки.';
  if (s.workflowVerifier) return [
    '[harness] Независимая финальная проверка. ' + SEARCH, COMMON,
    'Работай только на чтение в назначенном дереве. До проверки зарегистрируй ожидаемое свойство через workflow_expect. Для каждого пункта укажи фактическое наблюдение текущей попытки в workflow_verify_report. Сохрани открытые расхождения. Исполнение задачи и вердикт разработчика не заменяют эту проверку.',
  ].join('\n\n');
  if (ctx.documentation) return [ctx.documentation, COMMON].join('\n\n');
  if (s.blindReview) return [SEARCH, COMMON, 'Проверь назначенный снимок на чтение и передай worker_done с reviewAttempt и проверенными критериями. Вопросы адресуй пользователю через ask.'].join('\n\n');
  if (ctx.route?.strategy === 'direct' && !ctx.native) return [
    '[harness] Ответь на вопрос пользователя. При необходимости изучи указанные материалы на чтение.',
    ctx.hints, ctx.links,
  ].filter(Boolean).join('\n\n');
  const preference = !s.parentId && (ctx.native || ctx.managed) && executionPreference[ctx.strategy];
  if (ctx.route) return [
    `[harness] Координатор WorkRun ${ctx.route.id}. Сервер выбрал ${ctx.route.strategy}: ${ctx.route.reason}.`,
    COMMON, DISCOVERY, PREVIEW, ctx.sourceAccess && SOURCE_ACCESS, ctx.hints,
    ctx.route.assessmentPending && 'Один раз оцени объём через assess_work: answer, local_edit или independent_parts. Затем используй обычный допуск плана.',
    ctx.route.targets && 'Включи все карточки из inspect_context.workRun.targets через их точные taskId и workspaceId. Лимит активных запусков не меняет состав плана.', ctx.brief && BRIEF_GUIDANCE,
    'Общая папка доступна только для исследования. Для простого вопроса ответь сам. Для реализации подтверди репозиторий через workspace_list и inspect_context. Один writer достаточен для одного локального изменения. Узлы запускает submit_plan, действующий план меняет revise_plan. Не повторяй принятые назначения. Сопоставь результаты команды с требованиями до завершения.',
    TEAM, REUSE, SUPERVISE, autonomyPreference[ctx.autonomy], ctx.autonomyProposal && AUTONOMY_SOURCE,
    preference, ctx.native && nativeStageInstructions(s.nativeWorkflow?.phase), ctx.links,
  ].filter(Boolean).join('\n\n');
  const readonly = s.readOnly || s.role === 'reviewer' || s.plan?.access === 'read';
  let protocol = s.plan ? [DISCOVERY, ctx.sourceAccess && SOURCE_ACCESS, TEAM, readonly && 'Исследуй назначенную область только на чтение.', COMMON].filter(Boolean).join(' ')
    : ctx.managed || ctx.native ? SUBAGENT_CONTEXT : '';
  if (s.plan) return [protocol, autonomyPreference[ctx.autonomy], ctx.native && nativeStageInstructions(s.nativeWorkflow?.phase), ctx.mcpOff, TEMP_FILES,
    !readonly && WORKTREE_RULE, ctx.hints, ctx.links].filter(Boolean).join('\n\n');
  if (protocol && ctx.depthLimited) protocol = NO_SUBAGENTS + '. ' + COMMON;
  else if (protocol && readonly) protocol = `[harness] ${DISCOVERY} ${COMMON} Исследуй назначенную область только на чтение.`;
  const autonomy = ctx.native || protocol && ctx.autonomy !== 'independent' ? autonomyPreference[ctx.autonomy] : null;
  return [protocol, preference, autonomy, autonomy && ctx.autonomyProposal && AUTONOMY_SOURCE,
    ctx.native ? nativeStageInstructions(s.nativeWorkflow?.phase) : protocol && !s.parentId && !s.ephemeral && DELEGATION,
    s.role === 'coordinator' && REUSE, s.role === 'coordinator' && SUPERVISE, ctx.mcpOff, TEMP_FILES, ctx.role, !readonly && WORKTREE_RULE, ctx.peers, ctx.hints, ctx.links].filter(Boolean).join('\n\n');
}

/** A resumed attempt has pinned identities and digests, without the original CLI text. */
export function verificationInstructions({ procedures, resource, change }) {
  return (procedures ?? (resource ? [resource] : [])).map(procedure => procedure.kind === 'cli'
    ? 'Выполни команду валидации спецификации: ' + (procedure.text ?? 'openspec validate ' + change + ' --strict')
    : 'Прочитай через workflow_skill с phase="completion", name="' + procedure.name + '" и выполни процедуру.'
  ).join('\n');
}
