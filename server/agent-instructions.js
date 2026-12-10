// Shared by the prompt builder and legacy callers that request individual instruction blocks.
export const NO_SUBAGENTS = 'Субагенты не запускают своих субагентов: выполни это сам или верни запрос оркестратору';
export const WORKTREE_RULE = 'Перед правкой, включая shell, зарезервируй относительные пути через worktree_claim. При конфликте сохрани изменения владельца и согласуй работу. Резерв действует до конца хода.';
export const TEMP_FILES = 'Временные логи, архивы и результаты сборки держи вне рабочего дерева.';
const COMMON = 'Сохрани исходную цель и ограничения пользователя. Сначала сверь факты, правила проекта и уже выполненную работу. Выбери минимальное достаточное изменение в существующей архитектуре. Береги чужие правки. Свяжи фактическое поведение с требованиями. При расхождении установи причину, исправь её и повтори затронутую проверку. При блокировке укажи причину и сохрани результат.';
const DISCOVERY = 'Инструменты Harness доступны через tool_search «harness». При выборе внешней процедуры проверь inspect_context(include_facilities:true, skill_query: название или назначение). Для обязательной недоступной проверки укажи причину и доступные альтернативы. Вопрос человеку адресуй через ask, для необязательного вопроса передай blocking:false.';
export const SUBAGENT_CONTEXT = `[harness] Ты работаешь внутри harness. ${DISCOVERY} Для делегирования используй mcp__harness__agent или управляемый план. Встроенные agent/fork не запускай. ${COMMON}`;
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
  if (phase === 'preparing') return 'До правок сопоставь постановку, доступные СА и SDD с кодом. Вызови workflow_prepare с источниками, критериями и областью. Противоречие сохрани через conflict. Для обычной задачи достаточно её описания.';
  return 'Выполни допущенные пункты в своём дереве. Для OpenSpec загрузи доступную процедуру apply через workflow_skill. После изменений вызови workflow_begin_verify и следуй следующему шагу в ответе.';
}

const executionPreference = {
  solo: 'Веди неделимую работу одним исполнителем. Передавай только обязательные независимые проверки и шаги, которые нельзя выполнить в этом рабочем дереве.',
  team: 'Если работа содержит независимые части с полезным параллелизмом, предпочти разделение на узлы существующего плана. Не разделяй неделимую правку и не запускай помощников для простого вопроса.',
};

export function buildAgentInstructions(s, ctx) {
  if (s.workflowVerifier) return [
    '[harness] Независимая финальная проверка. ' + DISCOVERY, COMMON,
    'Работай только на чтение в назначенном дереве. До проверки зарегистрируй ожидаемое свойство через workflow_expect. Для каждого пункта укажи фактическое наблюдение текущей попытки в workflow_verify_report. Сохрани открытые расхождения. Исполнение задачи и вердикт разработчика не заменяют эту проверку.',
  ].join('\n\n');
  if (ctx.documentation) return [ctx.documentation, COMMON].join('\n\n');
  if (ctx.route?.strategy === 'direct' && !ctx.native) return [
    '[harness] Ответь на вопрос пользователя. При необходимости изучи указанные материалы на чтение.',
    ctx.hints, ctx.links,
  ].filter(Boolean).join('\n\n');
  const preference = !s.parentId && (ctx.native || ctx.managed) && executionPreference[ctx.strategy];
  if (ctx.route) return [
    `[harness] Координатор WorkRun ${ctx.route.id}. Сервер выбрал ${ctx.route.strategy}: ${ctx.route.reason}.`,
    COMMON, ctx.toolsHint, ctx.hints, ctx.brief && BRIEF_GUIDANCE,
    'Общая папка доступна только для исследования. Для простого вопроса ответь сам. Для реализации подтверди репозиторий через workspace_list и inspect_context. Один writer достаточен для одного локального изменения. Независимые узлы передай в submit_plan. Не повторяй принятые назначения. Сопоставь результаты команды с требованиями до завершения.',
    preference, ctx.native && nativeStageInstructions(s.nativeWorkflow?.phase), ctx.links,
  ].filter(Boolean).join('\n\n');
  const readonly = s.readOnly || s.role === 'reviewer' || s.plan?.access === 'read';
  let protocol = ctx.managed || ctx.native ? SUBAGENT_CONTEXT : '';
  if (protocol && ctx.depthLimited) protocol = NO_SUBAGENTS + '. ' + COMMON;
  else if (protocol && readonly) protocol = `[harness] ${DISCOVERY} ${COMMON} Исследуй назначенную область только на чтение.`;
  return [protocol, preference, ctx.native ? nativeStageInstructions(s.nativeWorkflow?.phase) : protocol && !s.parentId && !s.ephemeral && DELEGATION,
    ctx.mcpOff, TEMP_FILES, ctx.role, !readonly && WORKTREE_RULE, ctx.peers, ctx.hints, ctx.links].filter(Boolean).join('\n\n');
}
