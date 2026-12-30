// Shapes from docs/ARCHITECTURE.md. Keep in sync with the contract.

export type TaskStatus = 'backlog' | 'todo' | 'in_progress' | 'review' | 'done'
export type Priority = 'low' | 'medium' | 'high'

export interface TaskLogEntry { at: number; by: string; text: string; type?: string; data?: Record<string, unknown> }

export interface TaskPort {
  target: string
  branch?: string | null
  cwd?: string | null
  status: 'applying' | 'clean' | 'conflict' | 'blocked' | 'done' | 'failed'
  sessionId: string | null
  repoId?: string
  workspaceId?: string
  fingerprint?: string
  head?: string
  primary?: boolean
  reason?: string
  check?: {
    state: 'running' | 'passed' | 'failed' | 'awaiting' | 'stale' | 'interrupted'
    head: string
    command?: string
    reason?: string
    output?: string
  }
  pull?: {
    state: 'open' | 'merged' | 'declined' | 'pending' | 'unknown' | 'failed'
    head?: string
    index?: number
    url?: string
    reason?: string
  }
}

export interface Task {
  trackerMine?: boolean | null
  id: string
  title: string
  description: string
  status: TaskStatus
  order: number
  priority: Priority | null
  deps: string[]
  labels: string[]
  workspaceId: string | null
  /** The server's guess where the task lives; only a high-confidence one is offered by default. */
  suggestedWorkspace?: { id: string; confidence: 'high' | 'low' | number; reason?: string | null } | null
  /** Worktrees created for this task (also by the agent itself), linked by the task key. */
  worktrees?: { workspaceId: string | null; path: string; branch: string | null; dirty?: number | null }[]
  parentId: string | null
  targets: string[] // [0] = primary base (work happens here), rest = cherry-pick ports
  publishTargets?: string[]
  branch: string | null
  ports: TaskPort[]
  assigneeSessionId: string | null
  externalId: string | null
  externalUrl: string | null
  source: string | null
  externalStatus: string | null // raw tracker status
  statusManual: boolean // column set by a human; import no longer overrides it
  hidden: boolean
  takenAt: number | null
  snapshot: { title: string; description: string; externalStatus: string | null; at: number } | null
  log: TaskLogEntry[]
  pr?: TaskPr | null // newer servers: PR of task.branch, refreshed in the background
  agentState?: AgentState | null // what the assigned agent (and the harness review) is doing
  checks?: { round: number; state: 'running' | 'passed' | 'failed' | 'interrupted' | 'skipped'; workerSessionId: string; at?: number; startedAt?: number } | null // «Проверка перед готово»
  review?: TaskReview | null // the harness review loop (orchestration.reviewMode "harness")
  externalLinks?: { name: string; url: string }[] // addresses in the tracker task's fields («Внешние ссылки»): the agent reads them first
  attachments?: { name: string; url?: string }[]
  createdAt: number
  updatedAt: number
}

export interface TaskReview {
  state: 'reviewing' | 'approved' | 'changes_requested' | 'review_stopped'
  round: number; maxRounds?: number; workerSessionId: string; reviewerSessionId: string | null
  startedAt?: number; findings?: string | null; stoppedReason?: string; stoppedAt?: number
}

export type AgentState = 'running' | 'waiting' | 'done' | 'failed' | 'checking' | 'reviewing' | 'approved' | 'changes_requested' | 'review_stopped'

export interface BoardColumn { status: TaskStatus; label: string; trackerStatuses: string[] }
export interface BoardSettings {
  columns: BoardColumn[]
  onWorkerDone?: 'stay' | 'review'
  moveSyncsTracker?: boolean
  columnTransitions?: Partial<Record<TaskStatus, string>>
}
export interface ReviewSettings { grade?: string; approvalMode?: string; maxRounds?: number; agent?: string | null; promptTemplate?: string }

/** /full-task ledger: progress.md items and per-step verdict files. */
export interface SddVerdict {
  n: number; file: string
  status: 'PASS' | 'FAIL' | 'ESCALATION_REQUIRED' | 'INDEPENDENT_VERIFICATION_REQUIRED' | null
  filesChanged?: string[]; commands?: { cmd: string; result: string }[]; openQuestions?: string | string[] | null
  implementerModel?: string | null; reviewerModel?: string | null; secondReviewModel?: string | null; findings?: string | null; notes?: string | null; raw: string
}
export interface SddPlan {
  name: string; dir: string; verdicts: SddVerdict[]
  // done: how many items are done; null = the ledger says nothing about progress (a plain list, no «0/N»)
  progress: { raw: string; items: { title: string; status: string | null }[]; done?: number | null }
  requirements?: string | null // requirements.md: the «СА ↔ SDD ↔ код» table, markdown
}

export interface TaskPr { index: number; state: 'open' | 'merged' | 'declined'; url: string; updatedAt: number }

/** GET /api/git/pr-status: the PR whose head is the branch checked out in a worktree. */
export interface PrInfo {
  index: number
  title: string
  state: 'open' | 'merged' | 'declined'
  url: string
  mergeable: boolean | null
  reviewers: { status: string }[]
  base: string
  updatedAt: number
}

/** kind: 'root' = the projects folder (every project under it), 'folder' = any folder, absent/'repo' = a project. */
export interface Workspace { id: string; name: string; path: string; isGit: boolean; kind?: 'root' | 'folder' | 'repo' }
export interface WorktreeMeta {
  label?: string; note?: string; pinned?: boolean; sleeping?: boolean
  lastError?: { text?: string; op?: string; message?: string; at?: number } | string | null // server: { text: «Не удалось удалить: …», at }
  createdBy?: 'user' | 'agent' | 'external'; createdBySession?: string; parentWorktree?: string; createdAt?: number
  createdFrom?: { ref: string; commit: string }
}
/** Newer servers enrich the list with git/task/session facts (for the context menu and cleanup). */
export interface Worktree {
  generatedLabel?: string
  path: string; branch: string | null; head: string; main: boolean
  comparisonBase?: string | null
  dirty?: number; ahead?: number; taskId?: string | null; taskStatus?: TaskStatus | null
  pr?: { state: 'open' | 'merged' | 'declined'; url: string } | null
  sessions?: number; running?: number; lastActivityAt?: number | null; meta?: WorktreeMeta
  createdBy?: 'user' | 'agent' | 'external'; detached?: boolean
  orphan?: boolean // a folder left after a removal that failed part-way (git no longer lists it)
  available?: boolean // false when the checkout cannot be inspected; it can still be registered in Git
}

export type SessionKind = 'chat' | 'terminal'
export type SessionStatus = 'idle' | 'running' | 'stopped' | 'done' | 'failed' | 'exited' | 'error'
export type SessionRole = 'solo' | 'coordinator' | 'worker' | 'reviewer' | 'subagent'

export type PlanTarget = { taskId: string; workspaceId: string | null; externalId: string | null }
export interface SessionPlan {
  targets?: PlanTarget[]
  id: string
  settledAt?: number | null
  owner?: string
  revision: number
  nodes: {
    id: string
    goal: string
    teamRole?: string
    teamRoleLabel?: string
    state: 'pending' | 'dispatching' | 'running' | 'verifying' | 'accepted' | 'blocked' | 'failed' | 'cancelled' | 'recovering'
    sessionId?: string
    waitReason?: 'slot' | 'dependency' | 'writer' | 'clarification' | 'admission' | 'required_mcp'
    mcpRequirements?: { server: string; tool?: string; state: string; permissionReason?: string; verdict?: 'passed' | 'failed' }[]
    attemptRevision?: number
    recovery?: string
    evidence?: { summary?: string }
    unknown?: boolean
    reason?: string
    integrationPath?: string
    integrationOutcome?: { kind: 'merged' | 'identical_edits' | 'text_conflict' | 'checks_failed' | 'verified' | 'unknown';
      paths?: string[]; conflicts?: string[]; repairSessionId?: string }
    workspace?: string
    workspaceId?: string
    taskId?: string | null
    dependencies?: string[]
  }[]
}

export interface ResumeChoice {
  sessionId: string
  runId: string | null
  taskId: string | null
  title: string
  lastActivityAt?: number
  workspaces: { id: string; name: string }[]
  confirmed?: boolean
}

export interface AcpTurnResult {
  turn: number
  stopReason: 'end_turn' | 'max_turn_requests' | 'max_tokens' | 'refusal' | 'cancelled' | null
  toolCalls: number
  httpStatus?: number
  repeatAdvice?: boolean
}

export interface Session {
  steerAdmissionVersion?: string
  lastAcpTurn?: AcpTurnResult
  providerCommands?: { turn: number; names: string[] }
  independentReview?: boolean
  changeReview?: { turn: number; at: number; reviewerId?: string; state: 'assessing' | 'not_needed' | 'running' | 'reported' | 'failed' }
  lastAcpLimit?: AcpTurnResult
  lastAcpPayload?: {
    turn: number
    promptBytes: number
    omittedHintBytes: number
    toolBytes: number
    largestToolBytes: number
    repeatedToolBytes: number
  }
  shellProfile?: string
  planOpen?: string[]
  planNudged?: string
  planProgress?: {
    revision: number
    turn: number
    updatedAt: number
    legacy?: boolean
    needsReview?: boolean
    steps: { text: string; status: 'pending' | 'in_progress' | 'completed' | 'cancelled' }[]
  }
  deferredQuestionCount?: number
  ownership?: { state: 'harness' | 'external_active' | 'external_idle' | 'unknown' | 'handoff'; provider: string;
    externalSessionId: string | null; workspaceId: string | null; cwd: string; lastSyncAt: number | null }
  routingId?: string | null
  atRoot?: boolean
  transport?: 'headless' | 'acp'
  workRoute?: { strategy?: 'direct' | 'inspect' | 'delegate' | 'reuse'; workspaceIds?: string[]; state: string; targets?: PlanTarget[]; executionMode?: 'solo' | 'team' | 'plan'; preference?: 'adaptive' | 'solo' | 'team' | 'plan'; assessmentPending?: boolean; assessmentStatus?: 'pending' | 'working' | 'ended' | 'inactive' | 'selection_required' | 'unresolved'; reason?: string; candidates?: ResumeChoice[]; questionId?: string; targetId?: string; completed?: boolean }
  nativeWorkflow?: {
    phase: 'preparing' | 'blocked' | 'implementing' | 'verifying' | 'verified' | 'reviewing' | 'done' | 'failed'
    retryAttemptId?: string
    retryRequiresReview?: boolean
    profile: 'FAST' | 'STANDARD' | 'STRICT'
    methodRevision?: number
    openIssues?: number
    revision: number
    required: number
    verified: number
    reviewRequired: boolean
    reviewProgress?: { required: number; models: string[] }
    change?: string
    verifyName?: string
    trust?: string
    reason?: string
    documentationAlternative?: { kind: 'markdown'; prompt: string; example: string }
    warning?: string
    missingResource?: 'validate' | 'explore' | 'propose' | 'continue' | 'update' | 'apply' | 'verify'
  }
  planTitleAuto?: boolean
  outputFolder?: { id: string; path: string } | null
  canSelectOutput?: boolean
  canManagePlan?: boolean
  outputProposal?: { id: string; path: string } | null
  sidebarHidden?: boolean
  workerClosesAt?: number
  workerKeepOpen?: boolean // explicitly false when this worker supports automatic closing
  workerAutoClosed?: boolean
  chatManagement?: { id: string; state: 'pending'; action: 'archive' | 'restore' | 'delete' | 'hide' | 'show'; at: number
    items: { id: string; title: string; kind: 'worker' | 'chat'; archived: boolean; blocked?: string; nodeId?: string; taskId?: string; lastActivityAt?: number }[]
  } | { id: string; state: 'applying' | 'applied' | 'partial' | 'cancelled' }
  orchestrationPlan?: SessionPlan
  peerWait?: { requestId?: string; required: boolean; deadlineAt: number; planId: string; revision: number; attemptId: string; peerId: string; peerAttemptId: string }
  plan?: { planId: string; nodeId: string; attemptId: string; revision: number; access: 'read' | 'write' }
  waitingForCoordinator?: boolean
  pendingPlanQuestions?: string[]
  delegateReadApprovals?: boolean
  delegatedPermissionId?: string | null
  id: string
  kind: SessionKind
  title: string
  agent: string
  launcherId: string | null
  cwd: string
  workspaceId: string | null
  branch: string | null
  role: SessionRole
  parentId: string | null
  taskId: string | null
  errorKind?: 'not_started' | 'turn' | string | null // why status is error: never produced output vs this turn failed
  status: SessionStatus
  phase?: 'starting' | 'streaming' | 'auth' | null
  compression?: {
    state: 'running' | 'completed' | 'failed' | 'stopped'
    turn: number
    freshContext?: boolean
    retryAttempt?: number
    retryLimit?: number
    retryAt?: number
  } | null
  lastCompression?: {
    state: 'completed' | 'failed' | 'stopped'
    turn: number
    at: number
    attempts: number
    retryLimit?: number
    before?: number
    after?: number
    httpStatus?: number | null
    reason?: 'exhausted' | 'unconfirmed' | 'rejected' | 'interrupted' | 'retry_later' | 'stopped'
    freshContext?: boolean
    blocker?: 'pending_tool' | 'unmatched_tool' | 'tool_failed' | 'session_changed' | 'session_busy' | 'permission' | 'unsettled_request'
  } | null
  /** waits for a start slot of its agent: its place in that line (server/sessions.js spawnSlot) */
  startWait?: number
  cancellableDeliveryIds?: string[]
  executionQueued?: boolean
  acpConnection?: { state: 'loaded' | 'retiring' | 'reserved' | 'cold'; pid?: number; supportsLoad?: boolean; held?: string | null; waiting: boolean; waitReason: 'memory' | 'capacity' | null; lastEviction: string | null; reloadReason?: 'access' | 'directories' | 'settings' | 'launch'
    reconnect?: { attempt: number; limit: number; delayMs: number } }
  sandboxBlocked?: boolean
  sandboxFailure?: 'startup' | 'operation'
  /** while it starts: the last line the agent wrote to stderr since this start (what the start waits for) */
  startNote?: string | null
  /** failed starts in a row; at 4 the harness stops retrying by itself */
  startFailStreak?: number
  revive?: { due?: number | null; count?: number; gaveUp?: boolean } | null
  continuedTo?: string
  branchedFrom?: { sessionId: string; turn: number }
  continuation?: {
    sourceSessionId: string; sourceTurn: number; goalExcerpt?: string | null
    notes?: { revisions: string[]; progress: string[]; done: string[]; open: string[]; edited: string[]
      succeeded: string[]; uncertain: string[]; interrupted: boolean }
    tree: { cwd: string; branch: string | null; head: string | null; changedCount: number | null }
  }
  userInputRestriction?: string | null
  continuityRootId?: string
  acpRecovery?: {
    state: 'required' | 'running' | 'exhausted'
    attemptId?: string
    stage?: 'preparing' | 'dispatching'
    backgroundInspection?: boolean
    idleTimeout?: boolean
    cancelled?: boolean
    reason: 'session_terminated' | 'cancel_unsettled' | 'unknown_delivery' | 'compression_failed'
    contextTooLarge?: boolean
    turn: number
    detail?: string | null
  } | null
  stopping?: boolean
  startRetryReason?: 'settings_busy' | null
  startRetryLimit?: number | null
  startRetryCount?: number
  reconciliationRevision?: string
  pushReviewRevision?: string
  startBlocked?: string | null
  modelBlocked?: boolean
  nextModelPending?: boolean
  startRetryNotBefore?: number | null
  startRetryAt?: number | null // the harness retries starting the agent by itself at that time
  cliRecorded?: boolean // read-only child projected from an external recording
  nativeSource?: string // provider of a built-in assistant
  cliPending?: boolean // recording contains a launch but no final result
  cliLiveAt?: number | null // a CLI-origin chat GigaCode itself wrote to (in a terminal outside the harness) at that time
  lastEventAt?: number | null // last stdout event of the current turn (newer servers)
  lastEventKind?: 'text_delta' | 'assistant_final' | 'tool_running' | 'tool_done' | 'thought' | 'result' | null // the latest stream event (newer servers)
  turnClosing?: boolean // the answer is complete (result seen); the CLI is only shutting down
  warm?: boolean // ACP sessions only: the process is loaded (false = unloaded after idling)
  origin?: 'cli' | null // adopted from the GigaCode CLI history: an ordinary chat, its first message continues that session
  // the context after the last turn; lastTurn = that turn's own usage (older drafts sent input/output/cached flat)
  context?: { tokens: number; at?: number; model?: string | null; lastTurn?: { input?: number; output?: number; cacheRead?: number } | null; input?: number; output?: number; cached?: number } | null
  contextLimit?: number | null // the model's window
  contextWindow?: (ContextWindow & { model: string }) | null
  contextMatchesWindow?: boolean
  contextGauge?: ContextGauge
  background?: boolean // a built-in sub-agent started with run_in_background: settled by its own output file, not by its parent's turn
  cliModel?: string | null // the model the CLI reported at the turn start (when the chat uses the default)
  cliModelTurn?: number
  modelSelection?: { grade?: string | null; requested?: string | null; primary?: string | null; chosen?: string | null; reason?: string | null }
  cliImportedAt?: number | null // an adopted CLI chat the harness continued (null: untouched history)
  mcpRestart?: string | null
  harnessLink?: { state: 'connected' | 'unavailable' | 'unverifiable'; reason: string }
  workerLiveness?: { state: 'verified_running' | 'settled' | 'lost' | 'unverifiable'; reason: string; attemptId: string } | null
  mcpStatus?: { name: string; status: string; observedAt?: number; listed?: string[]; used?: string[] }[]
  bgShells?: string[] // ids of its messages whose background shell command still runs (the harness watches them)
  effectiveApprovalMode?: string | null // what the CLI really runs with (e.g. auto → auto-edit)
  autonomy?: 'consult' | 'independent' | 'no_questions'
  autonomyInherited?: boolean
  readOnly?: boolean
  approvalPolicy?: { scope: 'session' | 'restricted' | 'delegated'; requested: string | null; mode: string | null; options: string[] }
  system?: boolean // harness-internal (login terminal, discovery…): shown only under «Служебное»
  persistent?: boolean // a child that is a full participant (e.g. an orchestrator in another worktree): never folded or auto-archived
  ephemeral?: boolean // a helper run by mcp__harness__agent / worker_run: its result goes back to the agent that called it
  report?: { status: string; summary?: string; verdict?: string; reason?: string; at: number } | null // a helper's result: done | failed | no_report (its turn ended without worker_done) | stopped | timeout
  worktreePath?: string | null // the worktree root the session runs in (its cwd may be a subfolder)
  worktreeKind?: 'main' | 'linked' | null
  allowedTools?: string[] // tool patterns allowed for this chat (e.g. run_shell_command(git))
  openQuestionCount?: number
  openQuestionRefs?: { sessionId: string; questionId: string; turn: number; coordinatorOnly?: boolean }[]
  waitingFor?: 'answer' | 'auth' | 'permission' | null // called `ask` and no reply yet, or needs a login (newer servers)
  stalled?: boolean // running, process alive, but silent for session.stallSec (newer servers)
  includeDirs?: string[] // extra directories the CLI may use (--include-directories), feature include-dirs
  interrupted?: { at: number; dismissedAt?: number; noticeOnly?: boolean; reason: 'harness_restart' | 'reboot' | 'crash' | 'unknown_result'; lastActivity: string | null } | null
  archived?: boolean // archived in storage; transcript kept
  archiveSource?: 'manual' | 'inactivity' | 'parent' | null
  dismissedAt?: number | null // «Убрать из «Ждут вас»»: its error / cut turn seen at; opening its finished chat too
  pinnedAt?: number | null // «Закрепить вверху» (feature pin): listed under «Закреплённые» at the top of the sidebar
  finishedAt?: number | null // its last turn ended (newer servers); later than dismissedAt = the answer not looked at yet
  virtual?: boolean // a built-in sub-agent of the parent's stream: read-only chat // newer servers: 'starting' = process up, no event yet (cold start)
  externalSessionId: string | null
  turnStartedAt?: number
  turnCount?: number
  promptSuggestion?: { turn: number; promptId: string; text: string; model: string | null }
  settingsPath: string | null
  model: string | null
  approvalMode: string | null
  autoReport: boolean
  queued: number
  queue?: { reply?: MessageReply; recoveryReadOnly?: boolean; id: string; clientMessageId?: string; deliveryMode?: 'steer'; cut?: boolean; interruptTurn?: number; priorityTurn?: number; from: string; text: string; displayText?: string; at: number; recorded?: boolean; inBandTurn?: number; agentMessage?: AgentMessage; answerTo?: string; questionWake?: string; planUserInput?: 'info' | 'clarification' }[] // what waits for the agent (DELETE …/queue/:qid takes one back)
  tokensIn: number
  tokensOut: number
  tokenTrackingSince?: number
  incompleteTurn?: number
  incompleteReason?: 'file_arguments' | 'tool_error' | 'plan_review' | 'plan_incomplete' | 'turn_incomplete' | 'plan_blocked'
  tokenUsagePartial?: boolean
  tokensCacheInput?: number // portion of the input with a provider cache measurement
  tokensCacheRead?: number
  tokenDays?: Record<string, TokenCounter>
  tokenActivity?: TokenActivity
  tokenMeter?: { since: number; tokensIn: number; tokensOut: number; tokensCacheInput?: number; tokensCacheRead?: number
    tokenUsagePartial?: boolean; tokenTrackingSince?: number; tokenDays?: Record<string, TokenCounter>; tokenActivity?: TokenActivity }
  liveTokenDays?: Record<string, { input: number; output: number; cacheInput?: number; cacheRead?: number }>
  preview: string
  command: string | null
  pid: number | null
  createdAt: number
  lastActivityAt: number
}

export type MessageKind = 'user' | 'assistant' | 'thought' | 'tool' | 'error' | 'system' | 'question' | 'permission'

/** A choice of a permission request: harness ids (allow_once, allow_session, reject) or the ACP agent's options. */
export interface PermissionOption { id: string; label?: string; name?: string; kind?: string }

export interface ToolCall {
  planLookupFor?: string
  autoApproved?: boolean
  id: string
  name: string
  input: unknown
  displayInput?: unknown // early arguments for display only
  execution?: boolean
  unconfirmed?: boolean
  mcpCall?: string
  mcpIdentityConflict?: boolean
  output: string | null
  liveOutput?: string
  outputTruncated?: boolean
  inputDeferred?: boolean
  status: 'running' | 'ok' | 'error' | 'skipped'
  durationMs?: number | null // measured by the tool provider when available
  exitCode?: number | null // explicitly reported subprocess exit code
  progress?: string[] // built-in sub-agent activity under this call (agent tool), last lines
  subSessionId?: string | null // the virtual chat of that sub-agent
  stillRunning?: boolean // a background sub-agent of this call is still at work after the parent's turn ended
  bgShell?: BackgroundShell // a shell command this call started in the background (the harness watches its status file)
}

export interface BackgroundShell {
  id: string | null
  command: string | null
  outputFile: string | null
  statusFile: string
  state: string // running | completed | failed | cancelled | lost (its process gone, no final status) | …
  exitCode?: number | null
  startedAt: number
  endedAt?: number
  goneAt?: number | null // the watcher has not confirmed how the process ended
  canStop?: boolean
  checkingStop?: boolean
  stopReason?: string
  verifiedAt?: number | null // watchdog saw a live PID and an explicit running status
  outputAt?: number
  buildProgress?: {
    updatedAt: number
    tests: number | null
    failed: number | null
    errors: number | null
    skipped: number | null
    reports: number | null
    partial: boolean
    lines: string[]
  }
  tail: string // the last lines of its output
}

export interface AgentMessage {
  direct?: boolean
  requestId?: string
  replyTo?: string
  kind: 'message' | 'question' | 'answer' | 'report' | 'escalation'
  priority: 'normal' | 'important'
  senderSessionId: string
  senderRole: SessionRole
  taskId: string | null
  revision: number | null
  subtype?: string
  originSessionId?: string
  questionId?: string
  expectedTurn?: number
  planRevision?: number
  status?: string
}

export interface MessageReply { id: string; author: 'user' | 'assistant'; turn: number; text: string; excerpt?: boolean }

export interface SkillDelivery {
  name: string
  source: 'profile' | 'selection' | 'automatic' | 'workflow'
  turn?: number
  state: 'inline' | 'partial' | 'native' | 'procedure' | 'reference' | 'manual' | 'disabled' | 'scoped' | 'unavailable'
}

export interface PlanDelivery {
  planDelivery?: 'not_received' | 'note'
  coordinatorSessionId?: string
  coordinatorAccepted?: boolean
}

export interface Message extends PlanDelivery {
  outgoingMessage?: { to: string; targets: string[]; subtype: string; receiptId?: string }
  errorCode?: string
  attemptId?: string
  reply?: MessageReply
  planTasks?: { id: string; title: string; role?: string; project?: string; sessionId?: string; verification?: string; summary?: string }[]
  systemInfo?: 'provider' | 'work-run' | 'closed-plan' | 'auto-permission' | 'operation-review' | 'tool-stop' | 'git-confirmed'
  branchSource?: { sessionId: string; turn: number; queued: number }
  stoppedToolMessageId?: string | null
  toolSyntaxError?: boolean
  autoPermissionToolId?: string
  teamIntent?: 'assignment' | 'message' | 'report' | 'question'
  id: string
  sessionId: string
  clientMessageId?: string
  queueId?: string
  answerTo?: string
  deliveryState?: 'queued' | 'dispatching' | 'cli_activity' | 'completed' | 'unknown_delivery' | 'not_received' | 'cancelled'
  turnOutcome?: 'stopped_by_user'
  deliveryVia?: 'mcp'
  agentMessage?: AgentMessage
  at: number
  kind: MessageKind
  text: string
  displayText?: string
  from: string | null
  tool: ToolCall | null
  turn: number
  options?: string[] | null // `ask` with choices: each option is a one-click reply
  link?: string | null // e.g. the GigaCode login URL
  action?: 'pick-model' | null // failure the user fixes by choosing another model
  retryQueueId?: string
  retrySettled?: 'completed' | 'cancelled' | 'superseded'
  imported?: boolean // copied from a CLI-recorded chat (turn 0): no timing of its own
  compressionReceipt?: { before: number; after: number; attempts: number }
  recoveryInfo?: { status: 'completed'; confirmationRequired: boolean; cause?: 'compression' | 'connection' | 'idle'; continued?: boolean }
  runInfo?: { cliMode: string | null; sandbox?: string | null; rootShell?: boolean; rootEditors?: string[]
    skillEvents?: SkillDelivery[]; workflowReceiptTurns?: number[]; autoSkills?: boolean; hooksDisabled?: boolean }
  command?: { name: string; file: string; text: string } | null // «/name …» the harness sent as the command's own text
  // parts: several questions asked in one call (all in one card, answered together)
  question?: { id: string; source?: string; authority?: { kind: 'coordination' | 'technical' | 'user' }; optional?: boolean; deferredUser?: boolean; escalation?: string; originQuestionId?: string; originSessionId?: string; originTurn?: number; text: string; options: { label: string; description?: string; value?: string }[]; multiSelect?: boolean; parts?: { text: string; header?: string; options: { label: string; description?: string }[]; multiSelect?: boolean }[]; answer?: string | null; answerDelivery?: Message['deliveryState']; answered?: boolean; answeredBy?: string; answeredAt?: number; resolved?: string | null } | null
  permission?: { id: string; tool: string; name?: string; input: unknown; delegated?: boolean; reason?: string | null; transport?: 'headless' | 'acp'; options: PermissionOption[]; choice?: string | null; resolved?: string | null; resolvedAt?: number; resolvedBy?: string; answered?: boolean; pattern?: string | null } | null
}

export type NotificationKind = 'question' | 'permission' | 'recovery' | 'done' | 'failed' | 'escalation' | 'info' | 'error'

export interface Notification {
  id: string
  at: number
  read: boolean
  kind: NotificationKind
  sessionId: string | null
  taskId: string | null
  text: string
  options?: string[] | null
  link?: string | null
  actions?: ('open' | 'rework' | 'accept' | 'retry')[] // escalations: what the person can do right from the inbox
  questionId?: string
  expectedTurn?: number
  answered?: boolean // a question answered (in its chat or elsewhere)
  count?: number // the same escalation again: ×N
  modelCatalog?: ModelCatalogChange & { agent: string }
}

/** A model in an agent's catalog (config may give a plain string; servers normalize it to {id}). */
export interface ContextGauge {
  used: number | null
  rounded?: boolean
  limit: number | null
  limitDisplay?: string | null
  basis: 'auto' | 'effective' | null
  remaining: number | null
  percent: number | null
  level: 'unknown' | 'safe' | 'warn' | 'auto' | 'hard'
  estimated: boolean
}

export interface ContextWindow {
  limit: number
  nominal?: number | null
  effective?: number | null
  reserve?: number | null
  thresholds?: { warn?: number | null; auto?: number | null; hard?: number | null } | null
  tier?: string | null
  policyScope?: 'active' | 'estimate' | 'unknown' | null
  policyPrecision?: 'exact' | 'approximate' | null
  policyAt?: number
  policyStale?: boolean
  displays?: Partial<Record<'nominal' | 'effective' | 'reserve' | 'warn' | 'auto' | 'hard', string>>
  precision: 'exact' | 'approximate'
  source: 'context-command' | 'catalogue' | 'acp' | 'catalogue-label' | 'configured' | 'global-fallback'
  detail?: boolean
  at?: number
  stale?: boolean
}
export interface ModelEntry { id: string; label?: string; context?: string; contextWindow?: ContextWindow; description?: string; available?: boolean | null
  load?: { level: 'low' | 'elevated' | 'high' | 'unknown'; source: string | null; at: number | null; expiresAt: number | null } | null
}

export interface ModelCatalogChange {
  id: string
  added: string[]
  removed: string[]
  affectedGrades: string[]
  missing?: { grade: string; id: string }[]
  fallback?: string | null
  at?: number
}

export interface ModelCatalog {
  at: number | null
  revision?: number
  change?: ModelCatalogChange | null
  error?: string | null
  timedOut?: boolean
  running?: boolean
}

export interface ModelCatalogUpdate {
  models?: (ModelEntry | string)[]
  catalog?: ModelCatalog | null
  catalogRevision?: number
  defaultModel?: string | null
}

export interface AgentInfo {
  id: string
  label: string
  launcher: string
  approvalModes: string[]
  approvalMode: string | null
  approvalModeLabels?: Record<string, string>
  enabled: boolean
  models?: (ModelEntry | string)[]
  catalog?: ModelCatalog | null
  catalogRevision?: number
  defaultModel?: string | null // what a chat on «по умолчанию» really runs (from /api/state)
  compressCommand?: string | null // e.g. «/compress»: what «Сжать контекст» sends
  contextCommand?: string | null
  contextDetailCommand?: string
  tasksCommand?: string | null
}

export interface AgentTransportObservation {
  state: 'observed' | 'working' | 'error'
  auth?: 'ok' | 'required'
  version?: string
  reason?: 'managed-credentials' | 'timeout' | 'turn' | null
  at: number
}

export type AgentVersionProbe = { state: 'ok'; version: string | null; at: number }
  | { state: 'failed'; reason: 'timeout' | 'exit'; at: number }

/** GET /api/agents/:id/info: current executable and evidence from actual checks and sessions. */
export interface AgentMeta {
  id: string
  resolved: { ok: boolean; found?: boolean; command?: string; node?: string; entry?: string; identity: boolean; error?: string }
  connection?: { probe: AgentVersionProbe | null; transports: Partial<Record<'headless' | 'acp', AgentTransportObservation>> }
  auth?: 'ok' | 'required' | 'unknown'
  catalog?: ModelCatalog | null
  modelRefs?: { file: string; model: string; available: boolean | null }[]
  commands?: Record<string, 'installed' | 'missing' | 'different'>
  userCommands?: string[] // the person's own commands and skills in the agent's folders (the first-run setup offers them)
  skills?: Record<string, 'installed' | 'missing' | 'different'>
  orchestrationSkillPath?: string
  models?: ModelEntry[]
  defaultModel?: string | null // what a chat on «по умолчанию» really runs (grade → configured model → CLI's current)
  mcpServers?: { name: string; status: string; excluded?: boolean }[]
  mcpDisabled?: string[]
  seen: {
    models: string[]
    slashCommands: string[]
    mcpServers: { name: string; status: string }[]
    agents: string[]
    version: string | null
    at: number
  } | null
}

export interface GitBranch { name: string; remote: boolean; current: boolean; upstream: string | null; lastCommitAt: number; worktree: string | null }
export interface GitBranches { current: string | null; branches: GitBranch[] }

export interface Integrations {
  tasks: boolean
  pr: boolean
  tasksProblem?: { error: string; at: number } | null
  tasksCheckedAt?: number
  tasksSyncing?: boolean
}

export interface ResourceUsage { cpu: number | null; bytes: number | null }
export interface ResourceProcess { pid: number; startedAt: number }
export interface ResourceTerminal { id: string; stopToken: string }
export interface RuntimeResources {
  memoryBudgetBytes?: number
  memoryUsedBytes?: number | null
  memoryBudgetExceeded?: boolean
  totalBytes: number
  freeBytes: number
  harness: ResourceUsage
  agents: ResourceUsage
  terminals: ResourceUsage
  groups: (ResourceUsage & {
    project: string | null
    worktree: string | null
    sessions: (ResourceUsage & { id: string; kind: 'chat' | 'terminal'; stopToken?: string })[]
  })[]
  lostTerminals?: ResourceTerminal[]
  accounted: ResourceProcess[]
  workers: { used: number; limit: number }
  acp: { provider: string; loaded: number; limit: number; warm: number
    waiting?: number; occupied?: number; held?: Record<string, number> }[]
  checks: { used: number; limit: number }
  waiting: number
  executionQueued: number
}

export interface ExecutionBudget {
  usedSlots: number
  waitReasons: Record<string, 'slot' | 'build' | 'memory' | 'memory_sample' | 'paused' | 'provider'>
  memorySampleWaits?: string[]
  activeWorkers: number
  activeOperations: number
  activeBuilds: number
  executionQueued: number
  waitingForBuild: number
  waitingForMemory: number
}

export type ShellProfile = { id: string; label: string }

export type TokenActivity = Partial<Record<'text' | 'agents' | 'skills' | 'mcp' | 'files' | 'tools' | 'answers' | 'instructions',
  { count: number; chars: number }>>
export type TokenCounter = { input: number; output: number; cacheInput?: number; cacheRead?: number; partial?: boolean; activity?: TokenActivity }
export type TokenResetRecord = { at: number; day: TokenCounter; week: TokenCounter; month: TokenCounter; all: TokenCounter }
export interface DeletedTokenUsage {
  workspaceId: string | null
  all: TokenCounter
  day: TokenCounter & { start: string }
  week: TokenCounter & { start: string }
  month?: TokenCounter & { start: string }
}

export interface AppState {
  demo?: boolean
  executionBudget?: ExecutionBudget
  defaultProjectsDir?: string
  cursor?: number
  tasks: Task[]
  workspaces: Workspace[]
  sessions: Session[]
  deletedTokenUsage?: DeletedTokenUsage[]
  tokenResetHistory?: TokenResetRecord[]
  notifications: Notification[]
  agents: AgentInfo[]
  defaultAgent?: string
  shell: { command: string; profiles?: ShellProfile[] }
  integrations: Integrations
  features?: string[] // optional API groups this server implements (absent on old servers: none)
  recentFolders?: string[] // last folders chats ran in (feature folders)
  version?: { version: string; build: string | null; builtAt: string | null } // the build this server runs (web/dist/build.json)
}

export type SubAgentState =
  | 'queued' | 'working' | 'restarting' | 'compacting' | 'waiting' | 'blocked'
  | 'idle' | 'done' | 'failed' | 'interrupted' | 'unverifiable'

/** Agent-internal sub-agent from the registry a task command writes (read-only). */
export interface SubAgent {
  id: string
  name: string
  state: SubAgentState
  model?: string | null
  role?: string | null
  parentId?: string | null
  lastText?: string | null
  lastActivity?: number | null
  activity?: { tool: string; since: number } | null
  tokensIn: number
  tokensOut: number
  settledAt?: number | null
}

export type Grade = 'default' | 'fast' | 'strong' | 'review' | 'explore'

export interface AgentSettings {
  contextFallbackTokens?: number | null
  sandboxBroken?: { at: number; error: string } | null
  approvalMode: string | null
  approvalModes: string[]
  approvalModeLabels?: Record<string, string>
  models?: (ModelEntry | string)[]
  model: string | null
  modelGrades: Partial<Record<Grade, string | null>>
  modelGradeFallbacks?: Partial<Record<Grade, string[]>>
  allowedGrades: string[]
  taskPromptTemplate: string | null
  taskPromptPresets?: string[]
  reworkPromptTemplate?: string | null // «Доработать»: {taskUrl} {key} {notes} (feature rework)
  freePromptTemplate?: string | null // «Главная», a sentence instead of a task: {text} {notes}
  reworkPromptPresets?: string[]
  firstEventTimeoutMs?: number
  maxStarting?: number // processes of this agent cold-starting at once (0 = no limit); not a limit on agents at work
  userHooks?: boolean // false: the harness runs go with disableAllHooks
  startupSkills?: string[]
  startupInstructions?: string
  launcher?: string // gigacode, mock…: rows that only one CLI understands show for it alone
  enabled?: boolean
  transport?: 'headless' | 'acp' // acp: one long-lived process with interactive permissions (feature acp)
  acpIdleMin?: number | null // ACP: unload an idle chat's process after N minutes (null = never)
  acpMaxLoaded?: number
  acpMaxWarm?: number
  mcpExclude?: string[] // MCP servers (from the CLI's own config) not started for harness sessions
  allowedTools?: string[] // tool patterns the CLI may run without asking, e.g. run_shell_command(git)
  autoSandbox?: 'workspace' | 'workspace-offline' | null // «Полный доступ» as real auto under the CLI sandbox (slower)
}

export interface McpServerSettings {
  name: string // key in config.mcpServers and the mcpServers entry the agent gets
  enabled?: boolean
  transport?: 'stdio' | 'http'
  url?: string
  command?: string
  args?: string[]
  headers?: Record<string, string> // values may be $secret:<имя>
  env?: Record<string, string>
  timeoutMs?: number
  fromFile?: boolean // the server comes from the agent's own settings file; only the switch is saved
}

/** GET /api/mcp/config: where the MCP secrets live (names only) and which servers are known. */
export interface McpConfigInfo {
  servers: { name: string; enabled: boolean; transport: 'http' | 'stdio'; local: boolean; editable: boolean; credentials?: { key: string; variable?: string; bearer?: boolean }[] }
  serversFrom: { configured: string | null; path: string | null; names: string[]; error: string | null }
  secrets: { path: string; source: string; exists: boolean; names: string[]; writable: boolean; ownPrefix?: { server: string; meaning: string } }
  custom: McpServerSettings[]
}

export interface ProjectCheckRun {
  at: number
  scope: 'repository' | 'worktree'
  cwd: string
  command: string
  head: string | null
  ok: boolean
  state: 'passed' | 'failed' | 'cancelled' | 'stale'
  code: number | null
  ms: number
  output?: string
}

export interface GitConventions {
  mode?: 'auto' | 'manual'
  branchTemplate?: string | null
  commitTitleTemplate?: string | null
  commitBodyTemplate?: string | null
  prTitleTemplate?: string | null
  prBodyTemplate?: string | null
  commitAdvice?: boolean
}

export interface ProjectSettingsSummary {
  id: string
  name: string
  cwd: string
  isGit: boolean
  repository: string | null
  head: string | null
  base: { effective: string; detected: string | null; source: 'remote' | 'local' | 'override' | 'fallback'; override: string | null }
  worktreeRoot: string | null
  sddStorage: string | null
  reviewMode?: 'builtin' | 'harness'
  instructions: string[]
  extensions: string[]
  check: { discovered: string | null; configured: string | null; inherited: string | null; override: string | null; effective: string | null; lastRun: ProjectCheckRun | null }
}

export type SmartFeatures = Partial<Record<'context' | 'skills' | 'followThrough' | 'advice', boolean>>

export interface Settings {
  terminal?: { defaultProfile: string | null; byWorkspace: Record<string, string | null> }
  user?: { setupDone?: boolean } // the first-run setup was finished or skipped
  // «Проверка перед готово»: the project's own command the harness runs after the agent reports (suggested: from the repo's files)
  checks?: { byWorkspace: Record<string, string | null>; maxRounds: number; timeoutMin: number; suggested?: Record<string, string> }
  permissions?: { allowedToolsByWorkspace?: Record<string, string[]> } // «Разрешать всегда в этом проекте»
  reworkPromptPresets?: string[] // «Доработать» templates offered for every agent
  workspaces?: { root?: string | null; rootResolved?: string | null; rootAuto?: boolean } // projects folder; null = auto (deepest common parent)
  // «нет вывода» after stallSec of silence (≥ 30); revive: a broken turn is continued by itself (attempts), a silent one woken
  session?: { stallSec?: number; revive?: { attempts: number; stallWakeMin: number } }
  recovery?: { autoResume?: boolean; message?: string } // interrupted sessions after a restart
  sessions?: { autoArchiveDays?: number | null; purgeArchivedDays?: number | null } // archive idle chats / delete archived ones after N days (0/null = never)
  chat?: { steerAfterMs?: number } // a person's message ends a step that only waits for sub-agents after this (0 = never)
  agents: Record<string, AgentSettings>
  defaultAgent: string
  mcpDisabled?: string[] // MCP servers of the agent's own settings file, switched off for every agent
  mcp?: { acpStartTimeoutMs?: number; harnessTimeoutMs?: number } // how long the agent may start one MCP server / the harness one
  mcpServerState?: { name: string; enabled: boolean }[] // switches for those servers; their setup stays in that file
  mcpServers?: McpServerSettings[] // servers of that file plus the ones added in «Настройки» → «MCP» (fromFile marks the former)
  mcpSecretNames?: string[] // names of the secrets those servers use (never the values)
  git: {
    defaultBase?: string
    autoFetch?: 'off' | 'create' | 'active'
    baseByWorkspace?: Record<string, string | null>
    conventionsByWorkspace?: Record<string, GitConventions>
    branchTemplate?: string
    portBranchTemplate?: string
    commitTitleTemplate?: string
    prTitleTemplate?: string
    // the key is still sent back by the server for older configs; nothing runs by itself — messages are written on «✨» only
    generateMessages?: boolean
    via?: 'agent' | 'harness' // commit / push / PR through the agent (its hooks and skills run) or git from the harness
  }
  tasks: { refreshSec: number }
  orchestration?: { defaultAutonomy?: NonNullable<Session['autonomy']>; strategy?: 'adaptive' | 'solo' | 'team' | 'plan'; depthPreference?: 'auto' | 'fast' | 'standard' | 'thorough';
    workAreaDefault?: string
    workAreaByWorkspace?: Record<string, string | null>
    smartFeatures?: SmartFeatures
    reviewPreference?: 'auto' | 'substantial' | 'requested'; maxActiveWorkers?: number; maxWorkersPerTask?: number; maxConcurrentChecks?: number; minFreeMemoryMiB?: number; memoryBudgetMiB?: number; reviewMode?: 'builtin' | 'harness'; subagents?: 'harness' | 'builtin'; workerMayCommit?: boolean; review?: ReviewSettings; showFinishedSubagents?: boolean; subagentRetention?: 'archive' | 'keep'; maxSubagentDepth?: number; subagentMcpExclude?: string[]; planCheck?: boolean; blockBuiltinAgent?: boolean }
  board?: BoardSettings
  integrations?: {
    tasks?: { enabled?: boolean; space?: string | string[]; urlTemplate?: string; statusMap?: Record<string, string>; closedStatuses?: string[]; includeClosed?: boolean; onStartTransition?: string | null }
    // enabled «auto» = on when the sourcecontrol MCP server is there; active = whether it is on right now
    pr?: { enabled?: boolean | 'auto'; active?: boolean; me?: string | null; limits?: { titleBytes?: number; bodyBytes?: number } }
  }
}

export interface GitFile {
  path: string; x: string; y: string; status: 'M' | 'A' | 'D' | 'R' | '?' | 'U'
  service?: boolean // .superpowers etc.: never committed
  staged?: boolean // in the index (servers with staging, feature git-stage)
  added?: number; removed?: number // its lines (status with line counts)
}
export interface GitStatus {
  originId?: string | null
  branch: string | null; upstream: string | null; ahead: number; behind: number; files: GitFile[]
  totals?: { added: number; removed: number } // the whole change set's +/−
  webUrl?: string | null // the branch in the code host, when known
}
export interface GitCommit { hash: string; subject: string; author: string; at: number }
export interface GitSuggest {
  head?: string
  taskId: string | null
  key: string | null
  branch: string | null
  base: string
  commit: { title: string; body: string }
  pr: { title: string; body: string; base: string }
}
export interface FsEntry { name: string; path: string; dir: boolean; size: number }
export interface FsFile { path: string; content: string; size: number; binary: boolean; version?: string; readOnly?: boolean }

export type ServerEvent =
  | { t: 'git.pushed'; cwd: string; originId: string | null }
  | { t: 'setup.changed'; done: boolean; defaultAgent: string }
  | ({ t: 'agent.models'; agent: string } & ModelCatalogUpdate)
  | { t: 'tracker.sync'; status: Pick<Integrations, 'tasksCheckedAt' | 'tasksSyncing' | 'tasksProblem'> }
  | { t: 'task'; task: Task }
  | { t: 'task.del'; id: string }
  | { t: 'execution.budget'; budget: ExecutionBudget }
  | { t: 'session'; session: Session }
  | { t: 'session.del'; id: string; deletedUsage?: DeletedTokenUsage }
  | { t: 'tokens.reset'; history: TokenResetRecord[] }
  | { t: 'msg'; sessionId: string; msg: Message }
  | { t: 'notify'; n: Notification }
  | { t: 'workspaces'; workspaces: Workspace[] }
  | { t: 'subagents'; sessionId: string; items: SubAgent[] }
  | { t: 'sdd'; cwd: string; sessionId?: string | null; plans: SddPlan[] }
  | { t: 'worktree.meta'; path: string; meta: WorktreeMeta }
  | { t: 'term'; id: string; data: string }
  | { t: 'term.replay'; id: string; data: string }
  | { t: 'job'; id: string; title?: string; step?: string | null; progress?: { done: number; total: number }; done?: boolean; error?: string }

export type ClientEvent =
  | { t: 'streams.limit'; ids: string[] }
  | { t: 'streams.unwatch'; id: string }
  | { t: 'term.attach'; id: string }
  | { t: 'term.detach'; id: string }
  | { t: 'term.in'; id: string; data: string }
  | { t: 'term.resize'; id: string; cols: number; rows: number }

/** GET /api/recovery: sessions a restart interrupted mid-turn (feature recovery). */
export interface RecoveryItem { id: string; revision?: string; title: string; cwd: string; taskId: string | null; role: SessionRole; reason: 'harness_restart' | 'reboot' | 'crash' | 'unknown_result'; at: number; lastActivity: string | null; interrupted?: boolean; subagents?: { id: string; title: string; role: SessionRole }[] } // one row per lead: its cut sub-agents are its to decide
export interface RecoveryState { sessions: RecoveryItem[]; message: string }

/** GET /api/history?cwd=: a chat the agent CLI recorded itself (feature cli-history). */
export interface HistoryItem { id: string; agent: string; cwd: string; title: string; startedAt: number | null; updatedAt: number | null; messages: number; model: string | null; file: string; linkedSessionId: string | null; raw?: boolean }
