// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/runtime - Replay-Free 3-Phase DO SQLite Actor Runtime
// (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { parseDurationMs } from "./duration.ts";
import { changed } from "./sql-changes.ts";
export { parseDurationMs };
export { SqliteStatements } from "./sqlite-statements.ts";
export { startCellAlarms } from "./alarm-driver.ts";
import {
  ContinuationLoopError,
  DurableOp,
  IllegalStateError,
  PendingCompensationsError,
  sha256HexSync,
  type ContinueAsNewOptions,
  type PremierDrizzleReadDb,
  type PremierDrizzleWriteDb,
  PREMIER_TRACK_OP,
  PremierUncompiledFrameError,
  SecretRef,
  type UpgradeLensDefinition,
} from "@premierdev/core";
import { decode as cdeDecode, PROFILES } from "@premierdev/cde";
import {
  APP_SCHEMA_WATERMARK_KEY,
  SCHEMA_WATERMARK_KEY,
  SCHEMA_VERSION,
  REAP_CHUNK_LIMIT,
  ensureAppSchema,
  ensureRuntimeSchema,
  type AppSchemaWatermark,
  type DoStorageAdapter,
} from "./schema.ts";
import {
  encodeReplayContainer,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  replayObjectKey,
  ReplayRecorder,
  scrubReplayValue,
  transcriptObjectKey,
  type CapabilityInterceptor,
} from "./replay.ts";
import { versionReferencesSql } from "./version-references.ts";
import type { PremierChannelHub } from "./channel.ts";
import type { KeyRing } from "./crypto.ts";
import type { CellOpMode, ColdBootCheckResult, TenantKeyRegistryClient } from "./dr.ts";
import type { TenantMeteringEngine } from "./metering.ts";
import { mintEventCapabilityToken, verifyEventCapabilityToken } from "./security.ts";
import {
  createPremierDrizzleAdapter,
  isTransientStorageError,
  RepositoryRegistry,
} from "./repo.ts";
import {
  DEFAULT_MAX_SPILLOVER_BYTES,
  DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES,
  DEFAULT_SPILLOVER_THRESHOLD_BYTES,
  assertValidExecutionId,
  constantTimeEqual,
  extractSpilloverKey,
  hydrateIfSpilled,
  isDeflatedEnvelope,
  isSpilloverPointer,
  normalizeJurisdiction,
  spillIfNeeded,
  type CheckpointBlobStore,
  type ClaimedBlobMeta,
  type Jurisdiction,
  type SpilloverDedupHooks,
  type SpilloverEncryptionContext,
} from "./spillover.ts";
import { createTraceContext, formatTraceparent, parseTraceparent } from "./otel.ts";
import {
  FLOW_DEADLINES_SQL,
  LimiterEngine,
  OutboxInboxEngine,
  ScheduleEngine,
  fnv1a32,
  parseFlowDurationMs,
  partitionShardedLimit,
  routeShardKey,
  type AcquirePermitOptions,
  type AcquirePermitResult,
  type DebounceOptions,
  type LimiterHost,
  type OutboxDispatcher,
  type OutboxHost,
  type OutboxRecord,
  type PromotedWaiter,
  type RateLimitCheckOptions,
  type RateLimitDecision,
  type ScheduleHost,
  type ScheduleInspection,
  type ThrottleOptions,
  type UpsertScheduleOptions,
  type WithPermitOptions,
} from "./flow-control.ts";

export {
  LimiterEngine,
  OutboxInboxEngine,
  ScheduleEngine,
  fnv1a32,
  parseFlowDurationMs,
  partitionShardedLimit,
  routeShardKey,
  type AcquirePermitOptions,
  type AcquirePermitResult,
  type DebounceOptions,
  type LimiterHost,
  type OutboxDispatcher,
  type OutboxHost,
  type OutboxRecord,
  type PromotedWaiter,
  type RateLimitCheckOptions,
  type RateLimitDecision,
  type ScheduleHost,
  type ScheduleInspection,
  type ThrottleOptions,
  type UpsertScheduleOptions,
  type WithPermitOptions,
};

export {
  APP_SCHEMA_WATERMARK_KEY,
  ensureAppSchema,
  ensureRuntimeSchema,
  MIGRATIONS,
  PREMIER_SCHEMA_VERSION,
  RUNTIME_CORE_DDL,
  SCHEMA_VERSION,
  SCHEMA_WATERMARK_KEY,
  type AppSchemaWatermark,
  type CellStorageAdapter,
  type DoStorageAdapter,
  type Migration,
} from "./schema.ts";
export {
  DomainRollbackError,
  getRepoMethodMeta,
  isIntentionalDomainRollback,
  isTransientStorageError,
  preValidateRepoCall,
  RepoNotFoundError,
  RepositoryRegistry,
} from "./repo.ts";
export {
  createWorkerdStorageAdapter,
  type WorkerdDoStorageLike,
  type WorkerdKvLike,
  type WorkerdSqlCursorLike,
  type WorkerdSqlStorageLike,
} from "./workerd-storage.ts";
export {
  sealRef,
  verifySealedRef,
  signRpcRequest,
  verifyRpcRequest,
  generateSigningKeyPair,
  importSigningPublicKey,
  importSigningPrivateKey,
  signManifest,
  verifyManifest,
  type KeyRing,
  type PqSignatureAlgorithm,
  type SealedRefAad,
  type SignedManifest,
  type SigningKeyPair,
} from "./crypto.ts";
export * from "./spillover.ts";
export * from "./otel.ts";
export { parseCron, getZonedParts, nextCronFireUtcMs, evaluateGcra, type DstPolicy, type GcraDecision, type ParsedCron } from "./schedulers.ts";
export {
  DEFAULT_MAX_RPC_BODY_BYTES,
  MAX_RPC_BATCH_CALLS,
  MAX_WS_ATTACHMENT_BYTES,
  SingleAlarmMultiplexer,
  createPremierCellClass,
  createPremierWorkerHandler,
  type CloudflareDoStateLike,
  type CloudflareWebSocketLike,
  type MultiplexedTimer,
  type PremierCellClassOptions,
  type PremierWorkerHandlerOptions,
  type RpcBatchItem,
  type RpcBatchResult,
} from "./cloudflare.ts";


import {
  AFTER_TERMINAL,
  CALLERS,
  CHARGE_STEP,
  CHARGE_WAKE,
  CLAIM_STEP,
  COMPLETE_EXECUTION,
  COMPLETE_ROOT,
  COMPLETE_STEP,
  CONSUMED_EVENT,
  DEFAULT_ISOLATE_MEMORY_LEASE_TABLE,
  DIRECT_STEP,
  DUE_RETRY,
  DUE_SQL,
  EMPTY_RECORD,
  EMPTY_SLOTS,
  FINISH_EXECUTION,
  FINISH_ROOT,
  FIRST_STEP,
  FIRST_WAKE,
  HAS_LOSER,
  IsolateMemoryLeaseTable,
  MAX_TURN_ATTEMPTS,
  NEW_FIBER_FENCE,
  NOT_CLEANING,
  PRODUCTION_CIRCUIT_BREAKERS,
  RESUME_ROOT,
  RUNNABLE,
  SELECT_EXECUTION,
  SELECT_META,
  SELECT_ROOT,
  SIMPLE_WAKE,
  TERMINAL,
  TERMINAL_RECEIPT,
  TERMINAL_WAIT,
  UTF8_ENC,
  activeFunction,
  base64Of,
  callers,
  checkLimit,
  checkSecrets,
  codeOf,
  coded,
  compensationRef,
  createTurnState,
  currentReads,
  decForCell,
  decodeSafe,
  deterministicStepKey,
  deterministicUuid,
  encForCell,
  encForCellSecrets,
  encodeSafe,
  endWaits,
  failedWith,
  findDroppedOp,
  fnHashOf,
  frameReads,
  frameReadsALS,
  fromBase64,
  holdsSecret,
  isCancellingExecution,
  isCrash,
  isFatalTurnAbort,
  isUnstorableError,
  makeScrubber,
  pinBlobIn,
  recordActiveSecret,
  recordableError,
  registerCompiledWorkflow,
  releaseReads,
  replayHashOf,
  restoreCaller,
  rtIdxBigIntToString,
  rtIdxConcat,
  rtIdxIsArray,
  rtIdxPush,
  smallRecord,
  stepBarrierALS,
  turnTokenALS,
  unpinBlobIn,
  validateWithSchema,
  type Admission,
  type AlarmService,
  type Caller,
  type CompiledExRegion,
  type CompiledFrame,
  type CompiledWorkflow,
  type ExecutionSnapshot,
  type MemoryLeaseEntry,
  type OpResult,
  type PendingComp,
  type PremierCellRuntimeOptions,
  type PremierLifecycleEvent,
  type PremierLifecycleEventType,
  type PreparedStep,
  type RecordedError,
  type RuntimeInternalHost,
  type StoredSnapshot,
  type TurnInfo,
  type TurnState,
  type TurnToken,
  type Unwind,
} from "./runtime-shared.ts";
import {
  flushDeferredRollbacks,
  pendingUnwind,
  registerCompensation,
  retryFailedCompensationsImpl,
  rollback,
  runCompensations,
  scopedKey,
  startRollback,
  unwind,
} from "./runtime-compensation.ts";
import {
  committedAiNanos,
  consumeEvent,
  drainCalls,
  entersFinally,
  findCutOffFibers,
  finishMutationSpill,
  handleSuspendOp,
  hasDueChild,
  journalMutationResult,
  journalRollback,
  nextEvent,
  stepCharge,
} from "./runtime-suspend.ts";

export {
  DEFAULT_ISOLATE_MEMORY_LEASE_TABLE,
  IsolateMemoryLeaseTable,
  PRODUCTION_CIRCUIT_BREAKERS,
  registerCompiledWorkflow,
  type AlarmService,
  type CompiledExRegion,
  type CompiledFrame,
  type CompiledWorkflow,
  type ExecutionSnapshot,
  type MemoryLeaseEntry,
  type PendingComp,
  type PremierCellRuntimeOptions,
  type PremierLifecycleEvent,
  type PremierLifecycleEventType,
};

let defaultDoCounter = 0;
// A terminal root can still owe a detached refund or an operator redrive.
// Keep alarm scheduling and deletion on exactly the same eligibility predicate.
const RETENTION_TERMINAL_SQL = `e.status IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
const PRUNABLE_EXECUTION_SQL = `${RETENTION_TERMINAL_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM _premier_compensations c WHERE c.execution_id = e.execution_id
      AND (c.status = 'LOSER' OR (c.generation = e.active_generation
        AND (c.status = 'FAILED' OR (c.status = 'PENDING' AND e.status = 'FAILED'))))
  )`;

const MAX_CONCURRENT_BLOB_DELETES = 16;
const RECOVERY_BATCH_SIZE = 32;
const RECOVERY_CURSOR_KEY = "_premier:alarm_recovery_cursor";
const MAX_EVENT_NAME_LENGTH = 256;
// A storage or clock callback can synchronously request cancellation, even
// through another runtime or storage wrapper in this module. A changed
// marker requires rechecking the committed intent. An unrelated cancellation
// costs one extra read. The marker retains no execution IDs or cell data.
let lastCancel = {};
export class PremierCellRuntime {
  #hostCache?: RuntimeInternalHost;
  get #host(): RuntimeInternalHost {
    return (this.#hostCache ??= {
      turnState: () => this.#turnState,
      driver: () => this.#driver,
      isLost: () => this.#lost !== undefined,
      deliveries: () => this.#deliveries,
      wakeJoins: (id) => this.#wakeJoins(id),
      bumpUndoable: (d) => { this.#undoable += d; },
      getOpTracker: () => this.#opTracker,
      setOpTracker: (t) => { this.#opTracker = t; },
      capabilityInterceptor: this.#capabilityInterceptor,
      drizzleRead: this.#drizzleRead,
      drizzleWrite: this.#drizzleWrite,
      metering: this.#metering,
      replayRecorder: this.#replayRecorder,
      hasStepHooks: () => this.hasStepHooks(),
      acquireMemoryLease: (id, b) => this.#acquireMemoryLease(id, b),
      armTurnRecovery: (s) => this.#armTurnRecovery(s),
      continueAsNew: (id, wf, f, g, inp, o) => this.#continueAsNew(id, wf, f, g, inp, o),
      emit: (t, id, e) => this.#emit(t, id, e),
      enqueue: (id, w, im) => this.#enqueue(id, w, im),
      flushAlarmWrites: () => this.#flushAlarmWrites(),
      flushWrites: () => this.#flushWrites(),
      holdsKnownSecret: (id, b) => this.#holdsKnownSecret(id, b),
      load: (id, b) => this.#load(id, b),
      makeDurableCtx: (id, f, g, fib, k) => this.#makeDurableCtx(id, f, g, fib, k),
      runInTurnToken: (id, fn) => this.#runInTurnToken(id, fn),
      scheduleWakeup: (id) => this.#scheduleWakeup(id),
      scrub: (s) => this.#scrub(s),
      spill: (id, b, by) => this.#spill(id, b, by),
      store: (id, v, w, by) => this.#store(id, v, w, by),
    });
  }
  #wakeJoins(executionId: string): void {
    this.#deliveries++;
    const joins = this.#driver?.joins;
    if (joins) for (const join of joins) if (join.executionId === executionId) endWaits(join, true);
  }
  #driver?: TurnState;
  get #turnState(): TurnState { return this.#driver ??= createTurnState(); }
  readonly storage: DoStorageAdapter;
  readonly clock: PremierCellRuntimeOptions["clock"];
  readonly secrets: Record<string, string>;
  readonly handlers: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  readonly mockAi: Record<string, unknown>;
  readonly strictPurity: boolean;
  maxBudgetNanos: bigint;
  readonly maxConcurrentAlarmTurns: number;
  readonly maxStepsPerTurn: number;
  readonly maxCompensationAttempts: number;
  readonly compensationBackoffMs: number;
  readonly maxPendingEvents: number;
  readonly retentionMs: number;
  readonly onLifecycleEvent?: (event: PremierLifecycleEvent) => void;
  readonly lifecycleEvents: "failures" | "all";
  readonly blobStore?: CheckpointBlobStore;
  readonly spilloverThresholdBytes: number;
  readonly maxSpilloverBytes: number;
  readonly spilloverEncryption?: SpilloverEncryptionContext;
  readonly compressCheckpoints: boolean;
  readonly pitrSafeMode: boolean;
  readonly doId: string;
  readonly jurisdiction: Jurisdiction;
  readonly memoryLeaseTable: IsolateMemoryLeaseTable;
  readonly instanceEpoch: symbol;
  readonly maxExecutionSteps: number;
  readonly maxConsecutiveSameLabel: number;
  readonly maxSpilledBytesPerExecution: number;
  readonly maxExecutionDurationMs: number;
  readonly alarmSpinLimit: number;
  /** Timestamps of recent zero-progress alarm ticks within the last 60s (ADR-0015 spin-loop breaker). */
  #zeroProgressAlarmTimes: number[] = [];
  #alarmCooldownUntilMs = 0;
  #alarmSpinStreak = 0;
  /** Decoded-heap bytes currently leased by each execution's active turn (distinguishes self-overflow from multi-DO contention). */
  readonly #execLeaseBytes = new Map<string, number>();
  /** The latest registered build of each workflow, by name: what a new execution starts on. */
  readonly workflows = new Map<string, CompiledWorkflow>();
  /** Every registered build by `name\0replayHash`, so executions started on an older build drain on it beside the newer one. */
  readonly #byReplayHash = new Map<string, CompiledWorkflow>();
  /** Registered forward frame upgrade lenses keyed by `workflow\0fromHash` -> list of outgoing lens edges (ADR-0008 §2.2). */
  readonly #upgradeLenses = new Map<string, UpgradeLensDefinition<any, any>[]>();
  /** Registered upgrade lenses in insertion order (for eviction/restart preservation in test harnesses). */
  readonly upgradeLenses: UpgradeLensDefinition<any, any>[] = [];
  readonly crashHooks = new Map<string, () => void>();
  /** Tests only. Fail a live attempt inside the step barrier so replay, retries and journaling follow their normal paths. */
  stepFailureHook?: (label: string, executionId: string) => Error | undefined;
  #inDurableTick = 0;
  readonly #pendingWakeups = new Set<string>();
  readonly #turnQueues = new Map<string, Promise<unknown>>();
  readonly #providerNamespace: string;
  #registeredScrubber: ((s: string) => string) | null = null;
  #registeredSecretSet: Set<string> | null = null;
  #scrubberKey = "";
  /** DurableOps created during the current synchronous step or map callback, to catch operations that were never awaited. */
  #opTracker: DurableOp[] | null = null;
  /** Undefined before the first cold scan, a keyset cursor while paging, null once drained. */
  #recoveryAfter: string | null | undefined;
  // Unlike blocked plans, new loser rows can appear behind a saved cursor
  // between evictions. Scan those independently from the start on every boot.
  #loserAfter = "";
  #schedules?: ScheduleEngine;
  #limiters?: LimiterEngine;
  #outbox?: OutboxInboxEngine;
  #repositories?: RepositoryRegistry;
  get repositories(): RepositoryRegistry {
    return this.#repositories ??= new RepositoryRegistry();
  }
  readonly #workflowSearch?: import("./search.ts").WorkflowSearch;
  readonly tenantId: string;
  readonly appSchemaReady: boolean;
  readonly lastAppSchemaTier: 0 | 1 | 2;
  readonly #drizzleRead: PremierDrizzleReadDb | undefined;
  readonly #drizzleWrite: PremierDrizzleWriteDb | undefined;
  readonly #outboxDispatcher?: OutboxDispatcher;
  readonly #alarmServices = new Map<AlarmService, { retry: number; wake: number; failures: number }>();
  readonly #alarmWaiters = new Set<() => void>();
  readonly #replayKeyRing?: KeyRing;
  readonly #replayRecorder?: ReplayRecorder;
  readonly #capabilityInterceptor?: CapabilityInterceptor;
  #channelHub?: PremierChannelHub;
  readonly #tenantKeyRegistry?: TenantKeyRegistryClient;
  readonly #registryTimeoutMs: number;
  readonly #metering?: TenantMeteringEngine;
  #coldBootVerified = false;
  #coldBootFailed = false;
  readonly maxContinuationsPerMinute: number;
  readonly maxConsecutiveZeroStepContinuations: number;
  readonly maxGenBudgetNanos?: bigint;
  #lastFlowSweepMs = 0;
  #lastAlarmAtMs: number | null = null;
  // A query selection hint only. Always read the live database.
  #probedDeadlines = false;
  #alarmWriteFailed = false;
  /** Events stored or given back so far: tells a branch that one came in while it was parking. */
  #deliveries = 0;
  #undoable = 0;
  /** Set once the storage no longer owns these executions. Nothing this runtime holds may be acted on after that. */
  #lost?: { error: unknown };

  constructor({
    storage,
    clock,
    secrets = EMPTY_RECORD,
    handlers = EMPTY_RECORD,
    mockAi = EMPTY_RECORD,
    maxBudgetNanos = 5_000_000_000n,
    strictPurity = true,
    maxConcurrentAlarmTurns = 16,
    maxStepsPerTurn = 1000,
    maxCompensationAttempts = 3,
    compensationBackoffMs = 0,
    maxPendingEvents = 1000,
    retentionMs = 0,
    onLifecycleEvent,
    lifecycleEvents = "failures",
    blobStore,
    spilloverThresholdBytes = DEFAULT_SPILLOVER_THRESHOLD_BYTES,
    maxSpilloverBytes = DEFAULT_MAX_SPILLOVER_BYTES,
    spilloverEncryption,
    compressCheckpoints,
    pitrSafeMode = false,
    doId,
    jurisdiction = "global",
    memoryLeaseTable = DEFAULT_ISOLATE_MEMORY_LEASE_TABLE,
    maxExecutionSteps = Number.POSITIVE_INFINITY,
    maxConsecutiveSameLabel = Number.POSITIVE_INFINITY,
    maxSpilledBytesPerExecution = 50 * 1024 * 1024,
    maxExecutionDurationMs = Number.POSITIVE_INFINITY,
    alarmSpinLimit = 120,
    outboxDispatcher,
    upgradeLenses,
    tenantId,
    migrations,
    repositories,
    workflowSearch,
    drizzleDb,
    drizzleReadDb,
    replayKeyRing,
    replayRecorder,
    capabilityInterceptor,
    channelHub,
    maxContinuationsPerMinute = 20,
    maxConsecutiveZeroStepContinuations = 3,
    maxGenBudgetNanos,
    tenantKeyRegistry,
    registryTimeoutMs = 5000,
    enforceWriteOnceTenantBinding = true,
    metering,
  }: PremierCellRuntimeOptions) {
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers;
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
    this.strictPurity = strictPurity;
    this.maxConcurrentAlarmTurns = checkLimit("maxConcurrentAlarmTurns", maxConcurrentAlarmTurns);
    this.maxStepsPerTurn = checkLimit("maxStepsPerTurn", maxStepsPerTurn);
    this.maxCompensationAttempts = checkLimit("maxCompensationAttempts", maxCompensationAttempts);
    this.compensationBackoffMs = checkLimit("compensationBackoffMs", compensationBackoffMs, 0);
    this.maxPendingEvents = checkLimit("maxPendingEvents", maxPendingEvents);
    this.retentionMs = checkLimit("retentionMs", retentionMs, 0);
    this.onLifecycleEvent = onLifecycleEvent;
    this.lifecycleEvents = lifecycleEvents;
    this.blobStore = blobStore;
    this.spilloverThresholdBytes = checkLimit("spilloverThresholdBytes", spilloverThresholdBytes);
    // A blob under the threshold stays in its row, so the threshold cannot exceed what a row holds.
    if (this.spilloverThresholdBytes > PROFILES.STORAGE_LOCAL.maxBytes) {
      throw new RangeError(`PremierCellRuntime: spilloverThresholdBytes must be at most ${PROFILES.STORAGE_LOCAL.maxBytes}, got ${spilloverThresholdBytes}`);
    }
    if (!Number.isSafeInteger(maxSpilloverBytes) || maxSpilloverBytes < 4) throw new RangeError(`PremierCellRuntime: maxSpilloverBytes must be a safe integer of at least 4, got ${maxSpilloverBytes}`);
    this.maxSpilloverBytes = maxSpilloverBytes;
    this.jurisdiction = normalizeJurisdiction(jurisdiction);
    this.spilloverEncryption = spilloverEncryption;
    if (spilloverEncryption && normalizeJurisdiction(spilloverEncryption.jurisdiction) !== this.jurisdiction) {
      throw coded(
        "PREMIER_E_JURISDICTION_MISMATCH",
        `spilloverEncryption jurisdiction "${normalizeJurisdiction(spilloverEncryption.jurisdiction)}" does not match cell jurisdiction "${this.jurisdiction}"`,
      );
    }
    this.compressCheckpoints = compressCheckpoints ?? Boolean(spilloverEncryption);
    this.pitrSafeMode = pitrSafeMode;
    this.doId = doId ?? `default:${++defaultDoCounter}`;
    // Auto-assigned isolate IDs are transient. Use only identities supplied by the host.
    this.#providerNamespace = this.jurisdiction === "global" && tenantId == null && doId == null
      ? '["global",null,null]'
      : JSON.stringify([this.jurisdiction, tenantId ?? null, doId ?? null]);
    this.memoryLeaseTable = memoryLeaseTable;
    this.instanceEpoch = Symbol();
    // Clear any stale leases left behind by a prior crashed/evicted instance of this same DO.
    this.memoryLeaseTable.evictStaleEpoch(this.doId, this.instanceEpoch);
    this.maxExecutionSteps = checkLimit("maxExecutionSteps", maxExecutionSteps, 1, true);
    this.maxConsecutiveSameLabel = checkLimit("maxConsecutiveSameLabel", maxConsecutiveSameLabel, 1, true);
    this.maxSpilledBytesPerExecution = checkLimit("maxSpilledBytesPerExecution", maxSpilledBytesPerExecution, 1, true);
    this.maxExecutionDurationMs = checkLimit("maxExecutionDurationMs", maxExecutionDurationMs, 1, true);
    this.alarmSpinLimit = checkLimit("alarmSpinLimit", alarmSpinLimit);
    this.#outboxDispatcher = outboxDispatcher;
    this.#replayKeyRing = replayKeyRing;
    this.#replayRecorder = replayRecorder;
    this.#capabilityInterceptor = capabilityInterceptor;
    this.#channelHub = channelHub;
    this.#tenantKeyRegistry = tenantKeyRegistry;
    if (!Number.isInteger(registryTimeoutMs) || registryTimeoutMs <= 0 || registryTimeoutMs > 0x7fffffff) {
      throw new RangeError("registryTimeoutMs must be a positive 32-bit integer");
    }
    this.#registryTimeoutMs = registryTimeoutMs;
    this.#metering = metering;
    this.#coldBootVerified = !tenantKeyRegistry;
    this.maxContinuationsPerMinute = checkLimit("maxContinuationsPerMinute", maxContinuationsPerMinute);
    this.maxConsecutiveZeroStepContinuations = checkLimit("maxConsecutiveZeroStepContinuations", maxConsecutiveZeroStepContinuations);
    this.maxGenBudgetNanos = maxGenBudgetNanos;
    this.#lastFlowSweepMs = this.clock.now();
    this.tenantId = tenantId ?? this.doId;
    this.#metering?.assertBinding(this.storage, this.tenantId, this.doId, this.jurisdiction);
    if (drizzleDb) {
      const wrappedWrite = createPremierDrizzleAdapter(drizzleDb);
      this.#drizzleRead = drizzleReadDb ? createPremierDrizzleAdapter(drizzleReadDb).read : wrappedWrite.read;
      this.#drizzleWrite = wrappedWrite.write;
    }
    this.#workflowSearch = workflowSearch;
    if (repositories?.length) {
      for (let ri = 0; ri < repositories.length; ri++) this.repositories.register(repositories[ri]);
      this.repositories.setStrict(true);
    }
    ensureRuntimeSchema(this.storage);
    // ADR-0013 §2.2: Write-once `_premier_meta('tenant_id')` DO binding prevents cross-tenant DO reuse (even if tenantId is omitted).
    if (enforceWriteOnceTenantBinding) {
      const bound = this.storage.get(SELECT_META, ["tenant_id"]);
      if (!bound) {
        if (tenantId !== undefined) {
          this.storage.run(`INSERT INTO _premier_meta (key, value) VALUES ('tenant_id', ?)`, [this.tenantId]);
        }
      } else if (tenantId === undefined || String(bound.value) !== this.tenantId) {
        throw Object.assign(
          coded(
            "PREMIER_E_TENANT_MISMATCH",
            `Cell is permanently bound to tenant "${String(bound.value)}", refusing activation for "${tenantId ?? "<unspecified>"}"`,
          ),
          { httpStatus: 403 },
        );
      }
    }
    // Always enforce app schema downgrade refusal (PREMIER_E513) even when `migrations` is omitted or empty!
    const appMigList = migrations ?? [];
    if (appMigList.length > 0) {
      const res = ensureAppSchema(this.storage, appMigList, this.clock.now());
      this.appSchemaReady = true;
      this.lastAppSchemaTier = res.tier;
      this.repositories.setStrict(true);
    } else {
      const existingAppWm = this.storage.kv.get(APP_SCHEMA_WATERMARK_KEY) as AppSchemaWatermark | undefined;
      if (existingAppWm && typeof existingAppWm.app === "number" && existingAppWm.app > 0) {
        throw coded("PREMIER_E513", `DO app schema is at version ${existingAppWm.app}, but this host build declared 0 migrations`);
      }
      this.appSchemaReady = true;
      this.lastAppSchemaTier = 0;
    }
    if (upgradeLenses) {
      for (const lens of upgradeLenses) this.registerUpgradeLens(lens);
    }
  }

  // Failed attempts discard the snapshot but must still validate closure captures.
  // A restarted cell can service a single event without constructing all three engines.
  get schedules(): ScheduleEngine {
    return this.#schedules ??= new ScheduleEngine({
      storage: this.storage,
      clock: this.clock,
      isExecutionRunning: (id) => {
        const run = this.storage.get(`SELECT status FROM _premier_executions WHERE execution_id = ?`, [id]);
        return !!run && !TERMINAL.has(String(run.status));
      },
      startScheduledWorkflowInTx: (targetName, input, executionId) => {
        const wf = this.workflows.get(targetName);
        if (!wf) {
          return { ok: false, code: "PREMIER_E_WORKFLOW_NOT_FOUND", message: `Scheduled target workflow "${targetName}" is not registered on this cell` };
        }
        try {
          this.startExecution(executionId, wf, input);
          return { ok: true };
        } catch (err) {
          const code = typeof codeOf(err) === "string" ? String(codeOf(err)) : "PREMIER_E_SCHEDULE_START_FAILED";
          return { ok: false, code, message: err instanceof Error ? err.message : String(err) };
        }
      },
      driveScheduledWorkflow: async (executionId) => {
        await this.driveTurn(executionId);
      },
      cancelScheduledWorkflow: (id) => {
        try {
          this.requestCancel(id);
        } catch {
          // ignore if already terminal/missing
        }
      },
      onScheduleError: (scheduleId, targetName, code, message) => {
        this.#emit("dead_letter", scheduleId, {
          reason: "schedule_target_error",
          code,
          label: targetName,
          error: { name: "ScheduleError", message, code },
        });
      },
      syncAlarm: () => this.syncAlarm(),
      getScheduledAlarmMs: () => this.#lastAlarmAtMs,
      assertOperational: () => this.assertOperational(),
    });
  }

  get limiters(): LimiterEngine {
    return this.#limiters ??= new LimiterEngine({
      storage: this.storage,
      clock: this.clock,
      deliverLimiterEvent: (executionId, eventName, payload) => {
        // Commit the notification and lease together. The limiter syncs the alarm after commit.
        try {
          this.#deliverEventInTx(executionId, eventName, encodeSafe(payload));
        } catch (err) {
          // A pruned target has no wait to wake. Preserve all other failures for retry.
          if (codeOf(err) !== "PREMIER_E_EXECUTION_NOT_FOUND") throw err;
        }
      },
      syncAlarm: () => this.syncAlarm(),
      assertOperational: () => this.assertOperational(),
    });
  }

  get outbox(): OutboxInboxEngine {
    return this.#outbox ??= new OutboxInboxEngine({
      storage: this.storage,
      clock: this.clock,
      ...(this.#tenantKeyRegistry && { dispatchEpoch: () => this.isOperational() ? this.bootEpoch : null }),
      // P1-10 + N1: enforce secret-leakage guard AND standard inline STORAGE_LOCAL cap (never spillover cap) so every enqueued outbox row decodes cleanly.
      encodePayload: (execId, payload, label) => {
        const blob = encodeSafe(payload);
        checkSecrets(this.#driver, execId, blob, label);
        return blob;
      },
      syncAlarm: () => this.syncAlarm(),
      assertOperational: () => this.assertOperational(),
      onOutboxDeadLetter: (item, errMsg) => {
        this.#emit("dead_letter", item.executionId, {
          reason: "outbox_dead_letter",
          code: "PREMIER_E_OUTBOX_DLQ",
          label: `${item.targetKind}:${item.targetRef}`,
          error: { name: "OutboxError", message: errMsg, code: "PREMIER_E_OUTBOX_DLQ" },
        });
      },
    });
  }

  /** Attach (or replace) the Hibernatable WebSocket channel hub used for `premier.compacted` fan-out (ADR-0020 §2.4). */
  attachChannelHub(hub: PremierChannelHub): void {
    this.#channelHub = hub;
  }

  /** Returns all secret values currently known for this execution (active turn + runtime-registered). */
  #knownSecrets(executionId: string): Set<string> {
    const combined = new Set<string>();
    const turnSecrets = this.#driver?.turnSecrets?.get(executionId);
    if (turnSecrets) {
      for (const s of turnSecrets) combined.add(s);
    }
    const reg = this.#getRegisteredSecretSet();
    for (const s of reg) combined.add(s);
    return combined;
  }

  /** True if `blob` contains any secret resolved in the active turn or registered on this runtime. */
  #holdsKnownSecret(executionId: string, blob: Uint8Array): boolean {
    const turnSecrets = this.#driver?.turnSecrets?.get(executionId);
    if (turnSecrets && turnSecrets.size > 0 && holdsSecret(blob, turnSecrets)) return true;
    const reg = this.#getRegisteredSecretSet();
    return reg.size > 0 && holdsSecret(blob, reg);
  }

  #makeBlobDedupHooks(executionId: string): SpilloverDedupHooks {
    const asU8 = (v: unknown): Uint8Array =>
      v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer);
    const pinForTurn = (r2Key: string): void => {
      pinBlobIn(this.#turnState, r2Key);
      let list = this.#turnState.turnPinnedBlobs.get(executionId);
      if (!list) this.#turnState.turnPinnedBlobs.set(executionId, (list = []));
      list.push(r2Key);
    };
    const claimExistingInTx = (
      contentHmac: Uint8Array,
      contentSha256: Uint8Array,
      kid: number,
      expectedKeyPrefix: string,
    ): ClaimedBlobMeta | null => {
      const row = this.storage.get(
        `SELECT blob_id, r2_key, content_sha256, compressed_bytes, iv_blob FROM _premier_blob_refs WHERE content_hmac = ? AND kid = ? AND state = 'ACTIVE' LIMIT 1`,
        [contentHmac, kid],
      );
      if (!row) return null;
      const r2Key = String(row.r2_key);
      if (!r2Key.startsWith(expectedKeyPrefix)) return null;
      if (!constantTimeEqual(asU8(row.content_sha256), contentSha256)) return null;
      const blobId = String(row.blob_id);
      const updated = this.storage.run(
        `UPDATE _premier_blob_refs SET workflow_ref_count = workflow_ref_count + 1 WHERE blob_id = ? AND state = 'ACTIVE'`,
        [blobId],
      ) as { changes?: number } | undefined;
      const changes = updated?.changes ?? Number(this.storage.get(`SELECT changes() AS c`)?.c ?? 0);
      if (changes !== 1) return null;
      const iv = asU8(row.iv_blob);
      if (iv.byteLength !== 12) return null;
      pinForTurn(r2Key);
      return { blobId, r2Key, compressedBytes: Number(row.compressed_bytes ?? 0), iv, deduplicated: true };
    };
    return {
      claimActiveByHmac: (contentHmac, contentSha256, kid, expectedKeyPrefix) => {
        let hit: ClaimedBlobMeta | null = null;
        this.storage.transactionSync(() => {
          hit = claimExistingInTx(contentHmac, contentSha256, kid, expectedKeyPrefix);
        });
        return hit;
      },
      recordPending: (entry) => {
        const leaseUntil = this.clock.now() + 300_000;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_blob_refs ( blob_id, r2_key, content_hmac, content_sha256, iv_blob, byte_length, compressed_bytes, workflow_ref_count, state, kid, gc_after ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'PENDING', ?, ?)`,
            [entry.blobId, entry.r2Key, entry.contentHmac, entry.contentSha256, entry.iv, entry.byteLength, entry.compressedBytes, entry.kid, leaseUntil],
          );
        });
      },
      promoteActive: (entry) => {
        let result: ClaimedBlobMeta | null = null;
        this.storage.transactionSync(() => {
          // Verify our PENDING row was not expired while upload was in flight.
          const selfRow = this.storage.get(`SELECT state FROM _premier_blob_refs WHERE blob_id = ?`, [entry.blobId]);
          if (selfRow?.state !== "PENDING") {
            throw coded("PREMIER_E_SPILLOVER_LEASE_EXPIRED", `PENDING spillover lease expired for blob "${entry.blobId}" before promotion`);
          }
          // Concurrent identical spill race: if another writer already promoted an ACTIVE blob for (content_hmac, kid),
          // adopt the winner atomically and mark our duplicate upload DELETING so P2 reaps it cleanly.
          const winner = claimExistingInTx(entry.contentHmac, entry.contentSha256, entry.kid, entry.expectedKeyPrefix);
          if (winner) {
            this.storage.run(
              `UPDATE _premier_blob_refs SET state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'PENDING'`,
              [this.clock.now(), entry.blobId],
            );
            result = winner;
            return;
          }
          const promoted = this.storage.run(
            `UPDATE _premier_blob_refs SET state = 'ACTIVE', workflow_ref_count = workflow_ref_count + 1, byte_length = ?, gc_after = NULL WHERE blob_id = ? AND state = 'PENDING'`,
            [entry.byteLength, entry.blobId],
          ) as { changes?: number } | undefined;
          const changes = promoted?.changes ?? Number(this.storage.get(`SELECT changes() AS c`)?.c ?? 0);
          if (changes !== 1) {
            throw coded("PREMIER_E_SPILLOVER_LEASE_EXPIRED", `PENDING spillover lease lost for blob "${entry.blobId}"`);
          }
          pinForTurn(entry.r2Key);
          result = {
            blobId: entry.blobId,
            r2Key: entry.r2Key,
            compressedBytes: entry.compressedBytes,
            iv: entry.iv,
            deduplicated: false,
          };
        });
        return result!;
      },
    };
  }

  #unpinTurnBlobs(executionId: string): void {
    const list = this.#turnState.turnPinnedBlobs.get(executionId);
    if (!list) return;
    this.#turnState.turnPinnedBlobs.delete(executionId);
    for (const k of list) unpinBlobIn(this.#turnState, k);
  }

  /** `blob` as the row stores it: inline (compressed if `compressCheckpoints`), or a Tag 40966 pointer to it in the blob store. */
  async #spill(
    executionId: string,
    blob: Uint8Array,
    bypassSpillBreaker = false,
    opts: { freshGenerationBudget?: boolean; onStoredBytes?: (n: number) => void } = {},
  ): Promise<Uint8Array> {
    if (!this.blobStore) {
      if (!this.compressCheckpoints) return blob;
      return spillIfNeeded(blob, { put: async () => {}, get: async () => null, delete: async () => {} }, {
        executionId,
        thresholdBytes: Number.MAX_SAFE_INTEGER,
        rawThresholdBytes: Number.MAX_SAFE_INTEGER,
        compress: true,
        nowMs: this.clock.now(),
      });
    }
    let spilledInfo: { key: string; blobId?: string; rawBytes: number; storedBytes: number; deduplicated: boolean } | undefined;
    const out = await spillIfNeeded(blob, this.blobStore, {
      executionId,
      thresholdBytes: this.spilloverThresholdBytes,
      rawThresholdBytes: this.compressCheckpoints ? DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES : Number.MAX_SAFE_INTEGER,
      compress: this.compressCheckpoints,
      encryption: this.spilloverEncryption,
      dedup: this.spilloverEncryption ? this.#makeBlobDedupHooks(executionId) : undefined,
      nowMs: this.clock.now(),
      // Checked BEFORE any PENDING insert or R2 PUT so tripping the breaker never leaks an ACTIVE blob!
      onBeforeUpload: bypassSpillBreaker
        ? undefined
        : (storedBytes) => {
            if (!Number.isFinite(this.maxSpilledBytesPerExecution)) return;
            const base = opts.freshGenerationBudget
              ? 0
              : Number(this.storage.get(`SELECT spilled_bytes FROM _premier_executions WHERE execution_id = ?`, [executionId])?.spilled_bytes ?? 0);
            const nextTotal = base + storedBytes;
            if (nextTotal > this.maxSpilledBytesPerExecution) {
              throw coded(
                "PREMIER_E_CIRCUIT_BREAKER_SPILL",
                `execution "${executionId}" exceeded maxSpilledBytesPerExecution (${nextTotal} > ${this.maxSpilledBytesPerExecution})`,
              );
            }
          },
      onBeforePut: (key) => {
        if (!this.spilloverEncryption) {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_blobs (blob_key, execution_id, created_at_ms) VALUES (?, ?, ?)`,
            [key, executionId, this.clock.now()],
          );
        }
      },
      onSpilled: (info) => {
        spilledInfo = info;
      },
    });
    const expectedPrefix = this.spilloverEncryption ? undefined : `${executionId}/`;
    const key = out === blob ? null : extractSpilloverKey(out, expectedPrefix);
    if (key) {
      if (spilledInfo && !spilledInfo.deduplicated && spilledInfo.storedBytes > 0) {
        opts.onStoredBytes?.(spilledInfo.storedBytes);
        const addSpill = !bypassSpillBreaker && !opts.freshGenerationBudget && Number.isFinite(this.maxSpilledBytesPerExecution) ? spilledInfo.storedBytes : 0;
        this.storage.run(
          `UPDATE _premier_executions SET spilled_bytes = spilled_bytes + ?, bill_bytes_delta = bill_bytes_delta + ? WHERE execution_id = ?`,
          [addSpill, spilledInfo.storedBytes, executionId],
        );
      }
      let set = this.#turnState.spilled.get(executionId);
      if (!set) this.#turnState.spilled.set(executionId, (set = new Set()));
      set.add(key);
    }
    return out;
  }

  #store(
    executionId: string,
    v: unknown,
    what = "checkpoint",
    bypassSpillBreaker = false,
    opts?: { freshGenerationBudget?: boolean; onStoredBytes?: (n: number) => void },
  ): Promise<Uint8Array> {
    return this.#spill(executionId, encForCellSecrets(this, this.#driver, executionId, v, what), bypassSpillBreaker, opts);
  }

  async #encodePendingComp(executionId: string, comp: PendingComp | null | undefined, bypassSpillBreaker = false): Promise<string | null> {
    if (!comp) return null;
    const stored = await this.#store(executionId, comp, "pending completion", bypassSpillBreaker);
    return `cde:${base64Of(stored)}`;
  }

  async #decodePendingComp(executionId: string, raw: unknown): Promise<PendingComp | null> {
    if (typeof raw !== "string" || raw === "CANCEL") return null;
    if (raw.startsWith("cde:")) return (await this.#load(executionId, fromBase64(raw.slice(4)))) as PendingComp;
    if (raw.startsWith("{")) return JSON.parse(raw) as PendingComp;
    return null;
  }

  /**
   * Acquire an isolate/DO memory lease for `decompressedBytes * 2` decoded JS heap.
   * Throws non-transient `PREMIER_E_MEMORY_LIMIT_EXCEEDED` if this execution's own stacked leases exceed the hard DO/isolate cap,
   * or transient `PREMIER_E_MEMORY_BUDGET_EXCEEDED` if currently contended by other executions or co-located DOs.
   */
  #acquireMemoryLease(executionId: string, decompressedBytes: number): () => void {
    const need = Math.max(0, Math.ceil(decompressedBytes * 2));
    const selfHeld = this.#execLeaseBytes.get(executionId) ?? 0;
    if (selfHeld + need > this.memoryLeaseTable.maxPerDoBytes || selfHeld + need > this.memoryLeaseTable.maxIsolateBytes) {
      throw coded(
        "PREMIER_E_MEMORY_LIMIT_EXCEEDED",
        `execution "${executionId}" needs ~${selfHeld + need} B (DO limit ${this.memoryLeaseTable.maxPerDoBytes} B, isolate limit ${this.memoryLeaseTable.maxIsolateBytes} B)`,
      );
    }
    const rawRelease = this.memoryLeaseTable.acquireLease(this.doId, this.instanceEpoch, need, this.clock.now());
    if (!rawRelease) {
      throw coded(
        "PREMIER_E_MEMORY_BUDGET_EXCEEDED",
        `isolate/DO memory lease exhausted (${this.memoryLeaseTable.doBytes(this.doId)}/${this.memoryLeaseTable.maxPerDoBytes} DO B, ${this.memoryLeaseTable.totalBytes()}/${this.memoryLeaseTable.maxIsolateBytes} isolate B)`,
      );
    }
    this.#execLeaseBytes.set(executionId, selfHeld + need);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      rawRelease();
      const cur = (this.#execLeaseBytes.get(executionId) ?? need) - need;
      if (cur <= 0) this.#execLeaseBytes.delete(executionId);
      else this.#execLeaseBytes.set(executionId, cur);
    };
  }

  async #load(executionId: string, blob: ArrayLike<number>): Promise<unknown> {
    const frame = currentReads(this.instanceEpoch);
    const hydration = this.#hydrate(executionId, blob);
    const pending = frame && !frame.closed && frame.executionId === executionId ? frame.pending : undefined;
    pending?.add(hydration);
    let retained = false;
    let release: (() => void) | undefined;
    try {
      const checkpoint = await hydration;
      release = checkpoint.release;
      const raw = checkpoint.raw;
      const value = decForCell(this, raw);
      if (frame && !frame.closed && frame.executionId === executionId) {
        rtIdxPush(frame.releases, release);
        retained = true;
      }
      return value;
    } finally {
      pending?.delete(hydration);
      if (!retained) release?.();
    }
  }

  /** A row's pointer may only name a blob of its own execution (or own cell/jurisdiction when encrypted). */
  async #hydrate(executionId: string, blob: ArrayLike<number>): Promise<{ raw: Uint8Array; release: () => void }> {
    const expectedPrefix = this.spilloverEncryption ? undefined : `${executionId}/`;
    let reserved = 0;
    const leases: Array<() => void> = [];
    const reserve = (size: number) => {
      if (size <= reserved) return;
      rtIdxPush(leases, this.#acquireMemoryLease(executionId, size - reserved));
      reserved = size;
    };
    const release = () => {
      for (let i = 0; i < leases.length; i++) leases[i]();
      leases.length = 0;
    };
    try {
      const raw = await hydrateIfSpilled(blob, this.blobStore, this.maxSpilloverBytes, expectedPrefix, this.spilloverEncryption, reserve);
      return { raw, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  // The same pointers drive per-execution cleanup and cell-wide dedup counts.
  // Split the queries to stay under workerd's five-term compound SELECT limit.
  *#spillKeys(executionId?: string): Generator<string> {
    if (!this.blobStore) return;
    const scoped = executionId !== undefined;
    const prefix = scoped && !this.spilloverEncryption ? `${executionId}/` : undefined;
    const where = scoped ? "execution_id = ? AND " : "";
    const pointer = (table: string, column: string) =>
      `SELECT ${column} AS b FROM _premier_${table} WHERE ${where}hex(substr(${column}, 1, 4)) IN ('50430102', '50430106')`;
    for (const group of [
      [pointer("fibers", "slots_cde"), pointer("steps", "result_cde"), pointer("steps", "error_cde"), pointer("executions", "result_cde")],
      [pointer("compensations", "args_cde"), pointer("compensations", "captures_cde"), pointer("events", "payload_cde")],
    ]) {
      for (const row of this.storage.all(group.join(" UNION ALL "), scoped ? group.map(() => executionId) : [])) {
        const key = extractSpilloverKey(row.b as ArrayLike<number>, prefix);
        if (key) yield key;
      }
    }
    const pending = this.storage.all(
      `SELECT pending_comp FROM _premier_fibers WHERE ${where}(pending_comp LIKE 'cde:UEMBA%' OR pending_comp LIKE 'cde:UEMBB%')`,
      scoped ? [executionId] : [],
    );
    for (const row of pending) {
      try {
        const key = extractSpilloverKey(fromBase64(String(row.pending_comp).slice(4)), prefix);
        if (key) yield key;
      } catch {
        // Ignore malformed pending_comp.
      }
    }
  }

  #spillRefs(executionId: string): Set<string> {
    return new Set(this.#spillKeys(executionId));
  }

  #allCellSpillRefs(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const key of this.#spillKeys()) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  }

  /** Reconcile `_premier_blob_refs` workflow_ref_count for keys that may have been released; strictly monotonic ACTIVE -> DELETING. */
  #releaseEncryptedBlobRefs(keys: Iterable<string>): void {
    const list = [...new Set(keys)];
    if (!list.length) return;
    const cellCounts = this.#allCellSpillRefs();
    const now = this.clock.now();
    const gcFloorMs = this.pitrSafeMode ? 31 * 86_400_000 : 60_000;
    this.storage.transactionSync(() => {
      for (const r2Key of list) {
        if ((this.#turnState.pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
        const row = this.storage.get(
          `SELECT blob_id, state FROM _premier_blob_refs WHERE r2_key = ? AND state = 'ACTIVE' LIMIT 1`,
          [r2Key],
        );
        if (!row) continue;
        const liveRefs = cellCounts.get(r2Key) ?? 0;
        if (liveRefs === 0) {
          // Strictly monotonic terminal transition: DELETING can NEVER transition back to ACTIVE (ADR-0007 v5).
          this.storage.run(
            `UPDATE _premier_blob_refs SET workflow_ref_count = 0, state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
            [now + gcFloorMs, String(row.blob_id)],
          );
        } else {
          this.storage.run(
            `UPDATE _premier_blob_refs SET workflow_ref_count = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
            [liveRefs, String(row.blob_id)],
          );
        }
      }
    });
  }

  /** Deletes the blobs among `candidates` (and the keys recorded in `_premier_blobs` / written since the last collection) that no committed row names. */
  async #collect(executionId: string, candidates: Set<string>): Promise<void> {
    if (!this.blobStore) return;
    const written = this.#turnState.spilled.get(executionId);
    const ledgerKeys = this.storage
      .all(`SELECT blob_key FROM _premier_blobs WHERE execution_id = ?`, [executionId])
      .map((r) => String(r.blob_key));
    const live = this.#spillRefs(executionId);
    const toReleaseEncrypted: string[] = [];
    for (const k of new Set([...candidates, ...(written ?? []), ...ledgerKeys])) {
      // A detached ctx.race loser may still be running with this key before committing its compensation row.
      if ((this.#turnState.pinnedBlobs.get(k) ?? 0) > 0) continue;
      written?.delete(k);
      if (!live.has(k)) {
        if (this.spilloverEncryption) toReleaseEncrypted.push(k);
        else this.#deleteBlob(k);
      }
    }
    if (toReleaseEncrypted.length) this.#releaseEncryptedBlobRefs(toReleaseEncrypted);
    if (written && !written.size) this.#turnState.spilled.delete(executionId);
    await this.flushPendingDeletions();
  }

  #deleteBlob(key: string): void {
    if (!this.blobStore || this.#turnState.deletingKeys.has(key)) return;
    this.#turnState.deletingKeys.add(key);
    this.#turnState.deleteQueue.push(key);
    this.#pumpDeletes();
  }

  #pumpDeletes(): void {
    if (!this.blobStore) return;
    while (this.#turnState.pendingDeletes.size < MAX_CONCURRENT_BLOB_DELETES && this.#turnState.deleteQueue.length > 0) {
      const key = this.#turnState.deleteQueue.shift()!;
      const store = this.blobStore;
      const p: Promise<void> = (this.storage.flush ? this.#flushWrites().then(() => store.delete(key)) : store.delete(key))
        .then(
          () => {
            try {
              this.storage.run(`DELETE FROM _premier_blobs WHERE blob_key = ?`, [key]);
            } catch {
              // storage closed or unavailable; next reap will retry idempotently
            }
          },
          (err) => {
            // Keep the key in `_premier_blobs` so a future alarm/prune retries the R2 delete.
            if (!this.#lost) console.error(`Premier: spilled checkpoint "${key}" could not be deleted`, err);
          },
        )
        .finally(() => {
          this.#turnState.deletingKeys.delete(key);
          this.#turnState.pendingDeletes.delete(p);
          this.#pumpDeletes();
        });
      this.#turnState.pendingDeletes.add(p);
    }
  }

  /** Reaps orphaned blobs in `_premier_blobs` and due `PENDING`/`DELETING` rows in `_premier_blob_refs` (ADR-0007 P2 GC). */
  async #reapOrphanBlobs(limit = 64): Promise<void> {
    if (!this.blobStore) return;
    const rows = this.storage.all(
      `SELECT blob_key, execution_id FROM _premier_blobs ORDER BY created_at_ms, blob_key LIMIT ?`,
      [limit],
    );
    const liveByExec = new Map<string, Set<string>>();
    for (const r of rows) {
      const key = String(r.blob_key);
      const execId = String(r.execution_id);
      if ((this.#turnState.pinnedBlobs.get(key) ?? 0) > 0 || this.#turnQueues.has(execId)) continue;
      let live = liveByExec.get(execId);
      if (!live) {
        live = this.#spillRefs(execId);
        liveByExec.set(execId, live);
      }
      if (!live.has(key)) this.#deleteBlob(key);
    }

    // ADR-0007 §2.2 P2 Housekeeping: expire stale PENDING crash orphans, self-heal crashed ACTIVE orphans,
    // and physically delete due DELETING blobs.
    const now = this.clock.now();
    const expiredPending = this.storage.all(
      `SELECT blob_id FROM _premier_blob_refs WHERE state = 'PENDING' AND gc_after IS NOT NULL AND gc_after <= ? LIMIT ?`,
      [now, limit],
    );
    if (expiredPending.length) {
      this.storage.transactionSync(() => {
        for (const r of expiredPending) {
          this.storage.run(`UPDATE _premier_blob_refs SET state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'PENDING'`, [now, String(r.blob_id)]);
        }
      });
    }
    // Self-heal crash between promoteActive and referencing row commit: when no turns are active, any unpinned ACTIVE
    // blob with zero committed references transitions monotonically to DELETING.
    if (this.spilloverEncryption && !this.#turnQueues.size) {
      const activeRows = this.storage.all(`SELECT blob_id, r2_key FROM _premier_blob_refs WHERE state = 'ACTIVE' LIMIT ?`, [limit]);
      if (activeRows.length) {
        const cellCounts = this.#allCellSpillRefs();
        const gcFloorMs = this.pitrSafeMode ? 31 * 86_400_000 : 60_000;
        this.storage.transactionSync(() => {
          for (const r of activeRows) {
            const r2Key = String(r.r2_key);
            if ((this.#turnState.pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
            if ((cellCounts.get(r2Key) ?? 0) === 0) {
              this.storage.run(
                `UPDATE _premier_blob_refs SET workflow_ref_count = 0, state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
                [now + gcFloorMs, String(r.blob_id)],
              );
            }
          }
        });
      }
    }
    const dueDeleting = this.storage.all(
      `SELECT blob_id, r2_key FROM _premier_blob_refs WHERE state = 'DELETING' AND gc_after IS NOT NULL AND gc_after <= ? ORDER BY gc_after ASC LIMIT ?`,
      [now, limit],
    );
    for (const r of dueDeleting) {
      const blobId = String(r.blob_id);
      const r2Key = String(r.r2_key);
      if ((this.#turnState.pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
      if (this.storage.flush) await this.#flushWrites();
      try {
        await this.blobStore.delete(r2Key);
        this.storage.run(`DELETE FROM _premier_blob_refs WHERE blob_id = ? AND state = 'DELETING'`, [blobId]);
      } catch (err) {
        console.error(`Premier: failed to delete expired _premier_blob_refs "${r2Key}"`, err);
      }
    }
    await this.flushPendingDeletions();
  }

  /** Resolves once every blob deletion started so far (garbage collection, pruning) has finished. */
  async flushPendingDeletions(): Promise<void> {
    if (!this.#driver) return;
    while (this.#turnState.pendingDeletes.size || this.#turnState.deleteQueue.length) {
      this.#pumpDeletes();
      if (this.#turnState.pendingDeletes.size) await Promise.all([...this.#turnState.pendingDeletes]);
    }
  }

  register(compiledWorkflow: CompiledWorkflow, opts?: { keepPreviousVersions?: boolean }): CompiledWorkflow {
    if (!compiledWorkflow || compiledWorkflow.$kind !== "premier.compiled") {
      throw new PremierUncompiledFrameError("Expected a premier_lower compiled workflow");
    }
    registerCompiledWorkflow(compiledWorkflow);
    if (!opts?.keepPreviousVersions) {
      const prefix = `${compiledWorkflow.name}\0`;
      for (const key of this.#byReplayHash.keys()) {
        if (key.startsWith(prefix)) this.#byReplayHash.delete(key);
      }
    }
    this.workflows.set(compiledWorkflow.name, compiledWorkflow);
    this.#byReplayHash.set(`${compiledWorkflow.name}\0${replayHashOf(compiledWorkflow)}`, compiledWorkflow);
    return compiledWorkflow;
  }

  /** Register a workflow version alongside previously registered builds of the same name so in-flight runs drain safely. */
  registerVersion(compiledWorkflow: CompiledWorkflow): CompiledWorkflow {
    return this.register(compiledWorkflow, { keepPreviousVersions: true });
  }

  /** Snapshot retained builds in registration order for a new host, with each active build last. */
  registeredVersions(): CompiledWorkflow[] {
    const retained = Array.from(this.#byReplayHash.values()).filter(wf => this.workflows.get(wf.name) !== wf);
    return retained.concat(Array.from(this.workflows.values()));
  }

  /**
   * Register a pure synchronous forward frame upgrade lens (`premier.upgrade`, ADR-0008 §2.2).
   * Validates 1:1 injective `labelMap`, rejects self-loops, duplicates, and cycles in the upgrade graph.
   */
  registerUpgradeLens(lens: UpgradeLensDefinition<any, any>, workflowName?: string): void {
    if (!lens || lens.$kind !== "premier.upgrade" || typeof lens.lens !== "function") {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", "Expected a `premier.upgrade(...)` definition");
    }
    const wf = workflowName ?? lens.config?.workflow ?? "*";
    const from = lens.config?.from;
    const to = lens.config?.to;
    if (typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", "Upgrade lens requires non-empty `from` and `to` replay hashes");
    }
    if (from === to) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Upgrade lens cannot map a version to itself (${from})`);
    }
    if (lens.config.labelMap) {
      const seenTargets = new Set<string>();
      for (const [oldLbl, newLbl] of Object.entries(lens.config.labelMap)) {
        if (typeof newLbl !== "string" || newLbl.length === 0) {
          throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Upgrade lens labelMap target for "${oldLbl}" must be a non-empty string`);
        }
        if (seenTargets.has(newLbl)) {
          throw coded(
            "PREMIER_E_INVALID_UPGRADE_LENS",
            `Upgrade lens labelMap is not 1:1 injective: multiple old labels map to "${newLbl}"`,
          );
        }
        seenTargets.add(newLbl);
      }
    }
    // Cycle check: if `to` can already reach `from` for this workflow (or any workflow when registering a `*` wildcard),
    // adding `from -> to` would create a cycle.
    const wfsToCheck = new Set<string>([wf]);
    if (wf === "*") {
      for (const k of this.#upgradeLenses.keys()) {
        const sep = k.indexOf("\0");
        if (sep > 0) wfsToCheck.add(k.slice(0, sep));
      }
    }
    for (const candidateWf of wfsToCheck) {
      if (this.#findUpgradeLensChain(candidateWf, to, from)) {
        throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Registering upgrade lens ${from} -> ${to} would create a cycle`);
      }
    }
    const key = `${wf}\0${from}`;
    const list = this.#upgradeLenses.get(key) ?? [];
    if (list.some((existing) => existing.config.to === to)) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Duplicate upgrade lens for "${wf}": ${from} -> ${to}`);
    }
    const normalized: UpgradeLensDefinition<any, any> =
      wf === lens.config.workflow ? lens : Object.freeze({ ...lens, config: Object.freeze({ ...lens.config, workflow: wf }) });
    list.push(normalized);
    this.#upgradeLenses.set(key, list);
    this.upgradeLenses.push(normalized);
  }

  /** Shortest transitive lens path `fromHash -> ... -> toHash` for `workflowName` (bounded depth 32). */
  #findUpgradeLensChain(workflowName: string, fromHash: string, toHash: string): UpgradeLensDefinition<any, any>[] | null {
    if (fromHash === toHash) return [];
    const maxDepth = 32;
    const queue: Array<{ hash: string; path: UpgradeLensDefinition<any, any>[] }> = [{ hash: fromHash, path: [] }];
    const visited = new Set<string>([fromHash]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.path.length >= maxDepth) continue;
      const specific = this.#upgradeLenses.get(`${workflowName}\0${cur.hash}`) ?? [];
      const wildcard = workflowName === "*" ? [] : (this.#upgradeLenses.get(`*\0${cur.hash}`) ?? []);
      for (const edge of [...specific, ...wildcard]) {
        const nextHash = edge.config.to;
        if (nextHash === toHash) return [...cur.path, edge];
        if (!visited.has(nextHash)) {
          visited.add(nextHash);
          queue.push({ hash: nextHash, path: [...cur.path, edge] });
        }
      }
    }
    return null;
  }

  /**
   * ADR-0008 §2.2: Transactional pure forward frame upgrade (`V1 -> V2 -> ... -> Vk`).
   * Hydrates spilled blobs, validates Saga compensation & control-flow safety, runs pure lenses
   * sequentially, remaps semantic label -> `META.labelToPc`/`targetLabelToPc`, re-encodes/spills,
   * and commits atomically inside one `transactionSync`. Fail-closed: any error leaves V1 untouched.
   */
  async #tryUpgradeFrame(
    executionId: string,
    exec: Record<string, unknown>,
    fib: Record<string, unknown>,
    wf: CompiledWorkflow,
    manualGuard?: () => void,
  ): Promise<"matched" | "upgraded" | "no_lens" | "failed"> {
    const loaded = replayHashOf(wf);
    const stored = exec.replay_plan_hash == null ? loaded : String(exec.replay_plan_hash);
    if (stored === loaded) return "matched";

    // Match upgrade lenses by EITHER raw `replayPlanHash` (`rplan:...`) OR canonical `types.lock` `fn1:...` contract hash!
    let chain = this.#findUpgradeLensChain(wf.name, stored, loaded);
    if (!chain || chain.length === 0) {
      const storedFn = await fnHashOf(stored);
      const loadedFn = wf.functionHash ?? (await fnHashOf(loaded));
      chain = this.#findUpgradeLensChain(wf.name, storedFn, loadedFn);
    }
    if (!chain || chain.length === 0) return "no_lens";

    try {
      // 1. Refuse unsafe mid-unwind or cancelling fiber states cleanly.
      const fibStatus = String(fib.status ?? "");
      if (fibStatus === "COMPENSATING" || fibStatus === "CANCELLING" || fib.unwind_cde != null || fib.pending_comp != null) {
        throw coded(
          "PREMIER_E_UPGRADE_FAILED",
          `execution "${executionId}" cannot be upgraded while in ${fibStatus || "unwinding"} state with active unwind/pending completion`,
        );
      }

      // 2. A frame lens transforms slots only. A handler with the same name can expect
      // a different receipt or capture. Failed undos may still be retried by an operator.
      const requireNoStoredUndo = () => {
        const active = this.storage.get(
          `SELECT 1 FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (generation = ? AND status IN ('PENDING', 'FAILED'))) LIMIT 1`,
          [executionId, Number(exec.active_generation ?? 1)],
        );
        if (active) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `execution "${executionId}" has stored compensations outside the frame. Retain the original build of "${wf.name}" to finish the execution.`,
          );
        }
      };
      requireNoStoredUndo();

      // 3. Resolve target checkpoint PC / wait_label / res_slot from target workflow metadata.
      const meta = (wf.meta ?? {}) as {
        checkpoints?: ReadonlyArray<{
          pc: number;
          resume_pc: number;
          kind: string;
          label: string;
          result_slot?: string | null;
        }>;
        labelToPc?: Readonly<Record<string, number>>;
        targetLabelToPc?: Readonly<Record<string, number>>;
      };
      const oldPc = Number(fib.pc ?? 0);
      const waitKind = fib.wait_kind != null ? String(fib.wait_kind) : null;
      let curLabel = fib.wait_label != null ? String(fib.wait_label) : null;
      // P0-A: compose `pcMap` strictly across EVERY edge in the lens chain (`V1 -> V2 -> ... -> Vk`).
      // If any edge omits a mapping for the current PC, `mappedPc` becomes `undefined` so a later edge
      // can NEVER mistakenly apply its `pcMap` to a previous build's PC number!
      let mappedPc: number | undefined = oldPc;

      for (const edge of chain) {
        if (curLabel !== null && edge.config.labelMap && Object.prototype.hasOwnProperty.call(edge.config.labelMap, curLabel)) {
          curLabel = edge.config.labelMap[curLabel];
        }
        if (mappedPc !== undefined) {
          if (edge.config.pcMap && Object.prototype.hasOwnProperty.call(edge.config.pcMap, mappedPc)) {
            mappedPc = edge.config.pcMap[mappedPc];
          } else {
            mappedPc = undefined;
          }
        }
      }

      let nextPc = oldPc;
      let nextResSlot: string | null = fib.res_slot != null ? String(fib.res_slot) : null;
      let nextWaitLabel: string | null = curLabel;

      const findUniqueCheckpoint = (label: string, expectedKind: string | null) => {
        const cps = meta.checkpoints ?? [];
        const targetResumePc = meta.targetLabelToPc?.[label];
        const targetSuspendPc = meta.labelToPc?.[label];
        if (targetResumePc === undefined || targetSuspendPc === undefined) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `checkpoint label "${label}" is missing or ambiguous in target build of "${wf.name}"`,
          );
        }
        const cp = cps.find((c) => c.label === label && c.pc === targetSuspendPc);
        if (!cp) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `checkpoint metadata for "${label}" not found in "${wf.name}"`);
        }
        if (expectedKind && cp.kind !== expectedKind) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `checkpoint "${label}" changed kind from ${expectedKind} to ${cp.kind} in "${wf.name}"`,
          );
        }
        return cp;
      };

      if (waitKind === "Sleep" || waitKind === "WaitEvent") {
        if (!curLabel) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `parked ${waitKind} execution "${executionId}" has no wait_label`);
        }
        const cp = findUniqueCheckpoint(curLabel, waitKind);
        nextPc = cp.resume_pc;
        nextResSlot = cp.result_slot ?? null;
        nextWaitLabel = curLabel;
      } else if (waitKind === "Join" || waitKind === "Retry") {
        if (!curLabel) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `parked ${waitKind} execution "${executionId}" has no wait_label`);
        }
        const cp = findUniqueCheckpoint(curLabel, null);
        // A prepared effect already owns a provider key derived from the
        // resume PC. An upgrade must find that precise intent again.
        if (waitKind === "Retry" && fib.status === "READY" &&
            (cp.kind !== "Step" || curLabel !== fib.wait_label ||
             !this.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id='root' AND step_key=?",
               [executionId, deterministicStepKey(executionId, Number(exec.active_generation), "root", cp.resume_pc, Number(fib.loop_iter), curLabel)]))) {
          throw coded("PREMIER_E_UPGRADE_FAILED", "Cannot change a prepared step key");
        }
        const hasChildFibers = this.storage.get(
          `SELECT 1 AS x FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' LIMIT 1`,
          [executionId],
        );
        // P1-8: any active child fibers hold V1 slots/PCs that a root-only lens does not migrate; fail closed!
        if (hasChildFibers) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `cannot upgrade active ${waitKind} checkpoint "${curLabel}" while child fibers exist; drain child fibers on V1 first`,
          );
        }
        if (cp.pc !== oldPc) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `cannot relocate active ${waitKind} checkpoint "${curLabel}" from pc ${oldPc} to pc ${cp.pc} while step rows are keyed on pc ${oldPc}`,
          );
        }
        nextPc = cp.pc;
        nextWaitLabel = curLabel;
      } else {
        // READY fiber with no active wait_kind:
        // P0-1: NEVER assume a V1 PC number > 0 means the same thing in V2! Require explicit validated `pcMap` when oldPc > 0.
        const validPcs = new Set<number>([0]);
        for (const c of meta.checkpoints ?? []) {
          validPcs.add(c.pc);
          validPcs.add(c.resume_pc);
        }
        if (oldPc === 0 && mappedPc === undefined) {
          nextPc = 0;
        } else if (mappedPc !== undefined) {
          if (!Number.isSafeInteger(mappedPc) || !validPcs.has(mappedPc)) {
            throw coded(
              "PREMIER_E_UPGRADE_FAILED",
              `upgrade lens pcMap target ${mappedPc} is not a valid checkpoint PC in "${wf.name}"`,
            );
          }
          nextPc = mappedPc;
        } else {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `READY execution "${executionId}" at pc ${oldPc} has no wait_label and no explicit pcMap entry; refusing to guess V2 PC`,
          );
        }
      }

      // 4. Hydrate old frame slots (including >512 KiB / encrypted R2 spillover blobs, ADR-0008 §2.2).
      const loadedSlots = await this.#load(executionId, fib.slots_cde as ArrayLike<number>);
      if (loadedSlots && typeof loadedSlots === "object" && Object.hasOwn(loadedSlots, CALLERS)) {
        throw coded("PREMIER_E_UPGRADE_FAILED", "A root slot lens cannot migrate an active durable call stack");
      }
      if (loadedSlots === null || typeof loadedSlots !== "object" || Array.isArray(loadedSlots)) {
        throw coded("PREMIER_E_UPGRADE_FAILED", `stored frame slots for "${executionId}" are not an object`);
      }

      // 5. Run transitive pure lens chain `V1 -> V2 -> ... -> Vk`.
      let state: Record<string, unknown> = { ...(loadedSlots as Record<string, unknown>) };
      let stepLabel = fib.wait_label != null ? String(fib.wait_label) : null;
      for (const edge of chain) {
        if (stepLabel !== null && edge.config.labelMap && Object.prototype.hasOwnProperty.call(edge.config.labelMap, stepLabel)) {
          stepLabel = edge.config.labelMap[stepLabel];
        }
        const transformed = edge.lens(state, {
          label: stepLabel,
          pc: oldPc,
          from: edge.config.from,
          to: edge.config.to,
        });
        if (
          transformed !== null &&
          (typeof transformed === "object" || typeof transformed === "function") &&
          typeof (transformed as { then?: unknown }).then === "function"
        ) {
          throw coded(
            "PREMIER_E_UPGRADE_LENS_ASYNC",
            `upgrade lens ${edge.config.from} -> ${edge.config.to} returned a Promise; upgrade lenses must be pure and synchronous`,
          );
        }
        if (transformed === null || typeof transformed !== "object" || Array.isArray(transformed)) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `upgrade lens ${edge.config.from} -> ${edge.config.to} must return a plain slots object`,
          );
        }
        state = transformed as Record<string, unknown>;
      }

      // 6. Re-encode (enforcing secret guard + spilling to R2 if >threshold).
      const newSlotsBlob = await this.#store(executionId, state, "checkpoint");

      // 7. Atomic single-transaction commit with CAS on `replay_plan_hash`.
      let committed = false;
      this.storage.transactionSync(() => {
        manualGuard?.();
        const curExec = this.storage.get(`SELECT replay_plan_hash, status FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        if (!curExec || String(curExec.replay_plan_hash ?? "") !== stored) return;
        requireNoStoredUndo(); // Undo state may have changed during frame hydration or spill.
        this.storage.run(
          `UPDATE _premier_executions SET replay_plan_hash = ?, bundle_hash = ?, status = 'RUNNING', error_cde = NULL, updated_at_ms = ? WHERE execution_id = ?`,
          [loaded, wf.bundleHash, this.clock.now(), executionId],
        );
        this.storage.run(
          `UPDATE _premier_fibers SET pc = ?, res_slot = ?, wait_label = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [nextPc, nextResSlot, nextWaitLabel, newSlotsBlob, executionId],
        );
        committed = true;
      });
      if (!committed) return "failed";

      this.#emit("frame_upgraded", executionId, {
        status: "RUNNING",
        label: nextWaitLabel ?? undefined,
      });
      return "upgraded";
    } catch (err) {
      if (isCrash(err) || manualGuard) throw err;
      const code = typeof codeOf(err) === "string" ? String(codeOf(err)) : "PREMIER_E_UPGRADE_FAILED";
      const name = err instanceof Error && err.name ? err.name : "UpgradeLensError";
      const message = this.#scrub(err instanceof Error ? err.message : String(err));
      this.#block(executionId, name, code, message);
      return "failed";
    }
  }

  /** Apply registered lenses without driving the workflow. Keep the original frame intact on refusal. */
  async upgradeExecution(executionId: string, target: CompiledWorkflow, expectedSource?: string) {
    return this.#enqueue(executionId, async () => {
      const guard = () => {
        this.assertOperational();
        if (this.#byReplayHash.get(target.name + "\0" + replayHashOf(target)) !== target)
          throw coded("PREMIER_E_UPGRADE_FAILED", "The exact target build must be registered");
        const exec = this.storage.get("SELECT * FROM _premier_executions WHERE execution_id=?", [executionId]);
        const fib = this.storage.get("SELECT * FROM _premier_fibers WHERE execution_id=? AND fiber_id='root'", [executionId]);
        if (!exec || !fib || exec.durable_name !== target.name || !["RUNNING", "BLOCKED"].includes(String(exec.status)) ||
            fib.status !== "WAITING" || !["Sleep", "WaitEvent"].includes(String(fib.wait_kind)) ||
            this.storage.get("SELECT 1 FROM _premier_fibers WHERE execution_id=? AND fiber_id!='root' AND status IN ('READY','WAITING','CANCELLING','COMPENSATING') LIMIT 1", [executionId]) ||
            [...this.#turnState.dispatchingCompensable.keys()].some(k => k.startsWith(executionId + "\0")))
          throw coded("PREMIER_E_UPGRADE_FAILED", "An upgrade requires a parked root with no active branches");
        if (expectedSource !== undefined && expectedSource !== exec.bundle_hash)
          throw coded("PREMIER_E_UPGRADE_FAILED", "The source bundle changed");
        return { exec, fib };
      };
      const { exec, fib } = guard();
      const outcome = await this.#tryUpgradeFrame(executionId, exec, fib, target, () => {
        const current = guard();
        if (current.exec.active_generation !== exec.active_generation || current.fib.pc !== fib.pc)
          throw coded("PREMIER_E_UPGRADE_FAILED", "Checkpoint changed while upgrading");
      });
      if (outcome === "upgraded") {
        this.syncAlarm();
        await this.flushAlarms();
      } else if (this.storage.flush) await this.#flushWrites();
      return outcome;
    });
  }

  /** The build an execution runs on: the one with the replay hash it stored, else the latest of its name (which may then block it). */
  #workflowFor(exec: Record<string, unknown>): CompiledWorkflow | undefined {
    const name = String(exec.durable_name);
    return (exec.replay_plan_hash != null && this.#byReplayHash.get(`${name}\0${String(exec.replay_plan_hash)}`)) || this.workflows.get(name);
  }

  // Told at once, durable or not: an event that comes again after a lost commit is better than one that a crash swallowed.
  // Only an ending waits for its flush, because others act on it.
  #emit(type: PremierLifecycleEventType, executionId: string, extra: Partial<PremierLifecycleEvent> = {}): void {
    if (!this.onLifecycleEvent || (type !== "dead_letter" && this.lifecycleEvents !== "all")) return;
    try {
      let meta = this.#turnState.turnMeta.get(executionId);
      if (!meta) {
        const row = this.storage.get(`SELECT durable_name, traceparent, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        if (row) {
          meta = {
            workflow: String(row.durable_name),
            generation: Number(row.active_generation),
            ...(row.traceparent ? { traceparent: String(row.traceparent) } : {}),
          };
        }
      }
      this.onLifecycleEvent({
        type,
        executionId,
        ...(meta ? { workflow: meta.workflow, generation: meta.generation } : {}),
        ...(meta?.traceparent ? { traceparent: meta.traceparent } : {}),
        timestampMs: this.clock.now(),
        ...extra,
      });
    } catch {
      // an observer cannot break the runtime
    }
  }

  #getRegisteredSecretSet(): Set<string> {
    const vals = Object.values(this.secrets).filter((v) => typeof v === "string");
    const key = JSON.stringify(vals);
    if (!this.#registeredSecretSet || key !== this.#scrubberKey) {
      const all = new Set<string>();
      for (const v of vals) recordActiveSecret(all, v);
      this.#registeredSecretSet = all;
      this.#registeredScrubber = makeScrubber(all);
      this.#scrubberKey = key;
    }
    return this.#registeredSecretSet;
  }

  /** Scrubs every secret value the runtime holds: for errors recorded where no step's own resolved secrets are known. */
  #scrub(s: string): string {
    // Rebuilt when the secrets map changed, so a rotated or added secret is never left unscrubbed.
    this.#getRegisteredSecretSet();
    return this.#registeredScrubber!(s);
  }

  /**
   * Tests only: run `fn` once when the turn reaches `point`, right after the named commit. Points: `before-step:<label>`,
   * `after-run:<label>` (the step body returned, nothing is committed yet: the at-least-once window),
   * `after-step:<label>` (completed or failed for good), `after-wake:<label>` (a sleep, retry wait or waitEvent resumed),
   * `after-mutate:<label>`, `after-generate:<label>`, and after a compensation ran `after-comp:compensate:<step label>`
   * (one given to `ctx.step`) or `after-comp:onRollback:<label>` (one given to `ctx.onRollback`).
   */
  setCrashHook(point: string, fn: () => void): void {
    this.crashHooks.set(point, fn);
  }

  maybeCrash(point: string): void {
    const fn = this.crashHooks.get(point);
    if (fn) {
      this.crashHooks.delete(point);
      fn();
    }
  }

  #runInTurnToken<T>(executionId: string, fn: () => T): T {
    const token: TurnToken = { turnId: Symbol("premier-turn"), closed: false };
    const prev = this.#turnState.activeTurnIds.get(executionId);
    this.#turnState.activeTurnIds.set(executionId, token.turnId);
    this.#inDurableTick += 1;
    try {
      return turnTokenALS.run(token, fn);
    } finally {
      this.#inDurableTick -= 1;
      token.closed = true;
      if (prev) this.#turnState.activeTurnIds.set(executionId, prev);
      else this.#turnState.activeTurnIds.delete(executionId);
    }
  }

  /** Current operational mode stored in `_premier_meta('op_mode')` (ADR-0025 §2.1/§2.2). */
  get opMode(): CellOpMode {
    const row = this.storage.get(SELECT_META, ["op_mode"]);
    const v = row ? String(row.value) : "ACTIVE";
    return v === "RESTORED_PAUSED" || v === "SHREDDING" || v === "SHREDDED" ? v : "ACTIVE";
  }

  /** Monotonic PITR boot epoch stored in `_premier_meta('boot_epoch')`. */
  get bootEpoch(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'boot_epoch'`);
    return row ? Math.max(0, Math.floor(Number(row.value) || 0)) : 0;
  }

  /** Monotonic search epoch incremented before exiting `RESTORED_PAUSED -> ACTIVE` (ADR-0025 §2.1 / ADR-0029). */
  get searchEpoch(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'search_epoch'`);
    return row ? Math.max(0, Math.floor(Number(row.value) || 0)) : 0;
  }

  /** Active `tenant_salt` key version recorded in `_premier_meta('active_key_version')`. */
  get activeKeyVersion(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'active_key_version'`);
    return row ? Math.max(1, Math.floor(Number(row.value) || 1)) : 1;
  }

  /** Verify caller tenant matches this Cell's write-once bound `tenant_id` (ADR-0013 §2.2). */
  assertCallerTenant(callerTenantId: string): void {
    const bound = this.storage.get(SELECT_META, ["tenant_id"]);
    const expected = bound ? String(bound.value) : this.tenantId;
    if (callerTenantId !== expected) {
      throw Object.assign(
        coded("PREMIER_E_TENANT_MISMATCH", `Caller tenant "${callerTenantId}" does not match bound cell tenant "${expected}"`),
        { httpStatus: 403 },
      );
    }
  }

  /**
   * Fail-closed operational guard enforced before EVERY workflow turn, alarm, event delivery, or outbox dispatch:
   * - Refuses execution (`503`, retryable) if `TenantKeyRegistry` cold-boot check failed or hasn't completed.
   * - Refuses execution (`503`) while in `RESTORED_PAUSED` PITR safe-mode quarantine.
   * - Refuses execution (`410`) when tenant is `SHREDDING` or `SHREDDED` (GDPR Art. 17).
   */
  /** Non-throwing operational status check (used by cold-boot constructors to avoid throwing on quarantined/shredded Cells). */
  isOperational(): boolean {
    if (this.#lost) return false;
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) return false;
    return this.opMode === "ACTIVE";
  }

  // Before 0.1.1 an ID was only a SQLite key. Let those rows drain without
  // admitting new path IDs or ever using one as an external blob prefix.
  #assertResumeId(executionId: string): void {
    try {
      assertValidExecutionId(executionId);
    } catch (err) {
      if (this.blobStore || typeof executionId !== "string" || !executionId || executionId.includes("\0")) throw err;
      this.assertOperational();
      if (!this.storage.get("SELECT 1 FROM _premier_executions WHERE execution_id = ?", [executionId])) throw err;
    }
  }

  #verifiedMode(): CellOpMode {
    if (this.#lost) throw this.#lost.error;
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) {
      throw Object.assign(
        coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Cold-boot registry check failed"),
        { httpStatus: 503, retryable: true },
      );
    }
    const mode = this.opMode;
    if (mode === "SHREDDING" || mode === "SHREDDED") {
      throw Object.assign(
        coded("PREMIER_E_TENANT_SHREDDED", `Tenant "${this.tenantId}" is ${mode}`),
        { httpStatus: 410 },
      );
    }
    return mode;
  }

  /**
   * Nothing may leave the process before the writes it depends on are durable (ADR-0031): no provider call, no
   * compensation, no outgoing message and no result. Callers test `storage.flush` first, so a storage whose commits
   * are already durable never waits.
   */
  async #flushWrites(): Promise<void> {
    if (!this.#lost) {
      try {
        await this.storage.flush!();
      } catch (error) {
        this.abandon(error);
      }
    }
    if (this.#lost) throw this.#lost.error;
  }

  /**
   * Another owner has these executions, or may have them by now (a rejected flush, a lease that could not be renewed).
   * The calls in flight see their signal abort, every turn rejects with `error` and the runtime refuses further work.
   */
  abandon(error: unknown): void {
    if (this.#lost) return;
    this.#lost = { error };
    for (const ac of this.#turnState.turnAborts.values()) ac.abort(error);
  }

  /** The turn ends here: nothing after this error is journaled, retried or compensated by this runtime. */
  #isFatal(err: unknown): boolean {
    return this.#lost !== undefined || isFatalTurnAbort(err);
  }

  assertOperational(): void {
    const mode = this.#verifiedMode();
    if (mode === "RESTORED_PAUSED") {
      throw Object.assign(
        coded("PREMIER_E_RESTORED_PAUSED", "RESTORED_PAUSED pending reconciliation"),
        { httpStatus: 503, retryable: true },
      );
    }
  }

  /**
   * Mandatory Fail-Closed Cold-Boot Check against regional `TenantKeyRegistry` (ADR-0025 §2.1):
   * - RPC error/timeout fails closed (`503`, retryable) with ZERO alarm/outbox/step execution.
   * - Detects `SHREDDING`/`SHREDDED` tombstone -> persists tombstone locally and fails closed (`410`).
   * - Detects pending PITR restore intent -> atomically bumps `boot_epoch`, enters `RESTORED_PAUSED`,
   *   increments `fencing_token` on all non-terminal fibers, and quarantines all `PENDING` outbox rows!
   */
  async coldBootSync(): Promise<ColdBootCheckResult | null> {
    if (!this.#tenantKeyRegistry) {
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      return null;
    }
    this.#coldBootVerified = false;
    let res: ColdBootCheckResult;
    try {
      res = await this.#registryCall(registry => registry.coldBootCheck(this.tenantId, this.doId, this.clock.now()));
      const pending = res.pendingRestore ?? res.lastAppliedRestore ?? null;
      if (res.tenantId !== this.tenantId || res.jurisdiction !== this.jurisdiction ||
          !["ACTIVE", "SHREDDING", "SHREDDED"].includes(res.tenantState) ||
          (res.tenantState === "ACTIVE" && (!Number.isSafeInteger(res.activeKeyVersion) || res.activeKeyVersion < 1)) ||
          res.pendingRestore === undefined || (res.pendingRestore !== null && res.lastAppliedRestore !== undefined) ||
          (pending !== null && (pending.tenantId !== this.tenantId || pending.cellId !== this.doId ||
            typeof pending.restoreId !== "string" || !pending.restoreId.trim() ||
            (res.pendingRestore ? pending.appliedAtMs !== null : !Number.isSafeInteger(pending.appliedAtMs)) ||
            !Number.isSafeInteger(pending.preRestoreBootEpoch) || pending.preRestoreBootEpoch < 0 ||
            pending.preRestoreBootEpoch >= Number.MAX_SAFE_INTEGER - 1))) {
        throw new Error("Invalid registry response");
      }
    } catch {
      this.#coldBootFailed = true;
      this.#coldBootVerified = false;
      throw Object.assign(
        coded(
          "PREMIER_E_KEY_REGISTRY_UNAVAILABLE",
          "TenantKeyRegistry cold-boot verification failed",
        ),
        { httpStatus: 503, retryable: true },
      );
    }

    // A local fence installed during the RPC takes precedence over an older registry response.
    if (this.opMode === "SHREDDING" || this.opMode === "SHREDDED") {
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      this.assertOperational();
    }
    if (res.tenantState !== "ACTIVE") {
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [res.tenantState],
      );
      if (this.storage.flush) await this.#flushWrites();
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      throw Object.assign(
        coded("PREMIER_E_TENANT_SHREDDED", `Tenant "${this.tenantId}" is ${res.tenantState}`),
        { httpStatus: 410 },
      );
    }

    const lastRestoreRow = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'last_restore_id'`);
    const lastRestoreId = lastRestoreRow ? String(lastRestoreRow.value) : null;
    const pendingAckRow = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'pending_restore_ack'`);
    const pendingAckId = pendingAckRow ? String(pendingAckRow.value) : null;
    const intent = res.pendingRestore ?? res.lastAppliedRestore;
    if (intent && intent.restoreId !== lastRestoreId) {
      const nextBootEpoch = Math.max(this.bootEpoch, intent.preRestoreBootEpoch) + 1;
      const restoreId = intent.restoreId;
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT INTO _premier_meta(key, value) VALUES` +
             ` ('boot_epoch', CAST(? AS TEXT)),` +
             ` ('op_mode', 'RESTORED_PAUSED'),` +
             ` ('last_restore_id', ?),` +
             ` ('pending_restore_ack', ?),` +
             ` ('active_key_version', CAST(? AS TEXT))` +
           ` ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [nextBootEpoch, restoreId, restoreId, res.activeKeyVersion],
        );
        this.storage.run(
          `UPDATE _premier_fibers SET fencing_token = MAX(fencing_token + 1, ?) WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'FORCE_CANCELLED')`,
          [nextBootEpoch + 1],
        );
        this.storage.run(
          `UPDATE _premier_outbox SET status = 'QUARANTINED_POST_RESTORE' WHERE status = 'PENDING'`,
        );
        this.#recordRestore("paused", restoreId);
      });
      // A previously armed alarm may have fired and been refused in quarantine.
      this.#lastAlarmAtMs = null;
      await this.#ackRestore(restoreId);
    } else {
      if (pendingAckId) {
        await this.#ackRestore(pendingAckId);
      } else if (res.pendingRestore && res.pendingRestore.restoreId === lastRestoreId) {
        await this.#ackRestore(res.pendingRestore.restoreId);
      }
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('active_key_version', CAST(? AS TEXT)) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [res.activeKeyVersion],
      );
    }

    if (this.storage.flush) await this.#flushWrites();
    this.#coldBootVerified = true;
    this.#coldBootFailed = false;
    return res;
  }

  // Race the external operation only. A late reply must never execute the local activation path.
  async #registryCall<T>(call: (registry: TenantKeyRegistryClient) => T | Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Registry deadline exceeded")), this.#registryTimeoutMs);
      });
      return await Promise.race([call(this.#tenantKeyRegistry!), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #ackRestore(restoreId: string): Promise<void> {
    if (this.storage.flush) await this.#flushWrites();
    try {
      await this.#registryCall(registry => registry.markRestoreApplied(this.tenantId, this.doId, restoreId, this.clock.now()));
    } catch {
      this.#coldBootFailed = true;
      throw Object.assign(coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Restore acknowledgement failed"), {
        httpStatus: 503, retryable: true,
      });
    }
    this.storage.transactionSync(() => {
      if (this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Restore changed during acknowledgement");
      }
      this.storage.run("DELETE FROM _premier_meta WHERE key='pending_restore_ack' AND value=?", [restoreId]);
      this.#recordRestore("acknowledged", restoreId);
    });
  }

  #recordRestore(action: string, restoreId: string, itemKey?: string): void {
    const epoch = this.bootEpoch;
    const itemHash = itemKey === undefined ? undefined : sha256HexSync(itemKey);
    this.storage.run(
      `INSERT OR IGNORE INTO _premier_meta (key, value) VALUES (?, ?)`,
      [`restore_audit/${epoch}/${itemHash ?? action}`,
        JSON.stringify({ restoreId, bootEpoch: epoch, atMs: this.clock.now(), action, itemHash })],
    );
  }

  /** Cell-local receipts. Export these outside the restore domain before another rewind. */
  restoreAudit(epoch = this.bootEpoch): { restoreId: string; bootEpoch: number; atMs: number; action: string; itemHash?: string }[] {
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw coded("PREMIER_E_DR_INVALID_INPUT", "Invalid boot epoch");
    return this.storage.all("SELECT value FROM _premier_meta WHERE key GLOB ? ORDER BY rowid", [`restore_audit/${epoch}/*`])
      .map(row => JSON.parse(String(row.value)));
  }

  /** Resolve only a provider-verified outbox item on the specified paused restore. Unresolved rows stay quarantined. */
  reconcileRestoredOutbox(restoreId: string, idempotencyKey: string, action: "confirmed" | "retry" | "dead-letter"): void {
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) this.assertOperational();
    this.storage.transactionSync(() => {
      if (this.opMode !== "RESTORED_PAUSED" ||
          this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Reconciliation requires the matching paused restore");
      }
      if (!["confirmed", "retry", "dead-letter"].includes(action) || typeof idempotencyKey !== "string" || !idempotencyKey) {
        throw coded("PREMIER_E_DR_INVALID_INPUT", "Invalid outbox reconciliation");
      }
      const logged = this.storage.get("SELECT value FROM _premier_meta WHERE key=?", [`restore_audit/${this.bootEpoch}/${sha256HexSync(idempotencyKey)}`]);
      if (logged && JSON.parse(String(logged.value)).action === action) return;
      if (logged || !this.storage.get("SELECT 1 FROM _premier_outbox WHERE status='QUARANTINED_POST_RESTORE' AND idempotency_key=?", [idempotencyKey])) {
        throw coded("PREMIER_E_DR_INVALID_INPUT", "Outbox item is not awaiting reconciliation");
      }
      if (action === "confirmed") this.storage.run("DELETE FROM _premier_outbox WHERE idempotency_key=?", [idempotencyKey]);
      else this.storage.run("UPDATE _premier_outbox SET status=? WHERE idempotency_key=?", [action === "retry" ? "PENDING" : "DLQ", idempotencyKey]);
      this.#recordRestore(action, restoreId, idempotencyKey);
    });
  }

  /**
   * Deliver an external callback guarded by per-fiber `fencing_token` (ADR-0025 §2.1):
   * late pre-restore or forged future callbacks (`fencingToken !== currentToken`) return `409 FENCING_TOKEN_STALE`!
   */
  deliverFencedCallback(
    executionId: string,
    fiberId: string,
    fencingToken: number,
    eventName: string,
    payload: unknown,
  ): boolean {
    this.#assertResumeId(executionId);
    // Fail closed BEFORE inspecting fiber state on unverified 503 or SHREDDED 410!
    this.#verifiedMode();
    const fib = this.storage.get(
      `SELECT fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib) throw coded("PREMIER_E_FIBER_NOT_FOUND", `Fiber "${fiberId}" not found for execution "${executionId}"`);
    const currentToken = Number(fib.fencing_token ?? 1);
    if (!Number.isSafeInteger(fencingToken) || fencingToken !== currentToken) {
      throw Object.assign(
        coded(
          "FENCING_TOKEN_STALE",
          `Callback fencing_token ${fencingToken} does not match current fencing_token (${currentToken})`,
        ),
        { httpStatus: 409 },
      );
    }
    this.assertOperational();
    return this.deliverEvent(executionId, eventName, payload);
  }

  #collectActiveBundleHashes(strictSchedules = false): string[] {
    // Use the same retention rules as pruning, including pins that outlive their execution.
    const installed = !!this.storage.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_premier_versions'");
    const hashes = new Set(this.storage.all(`SELECT DISTINCT bundle_hash FROM (${versionReferencesSql(installed)})`)
      .map(row => String(row.bundle_hash)));
    for (const r of this.storage.all(`SELECT DISTINCT target_name FROM _premier_schedules WHERE state = 1`)) {
      const targetName = String(r.target_name);
      const wf = this.workflows.get(targetName);
      if (wf?.bundleHash) {
        hashes.add(wf.bundleHash);
      } else if (strictSchedules) {
        throw coded(
          "ERR_MISSING_BUNDLE_ARTIFACT",
          `Register scheduled workflow "${targetName}" before resuming`,
        );
      }
    }
    return [...hashes].sort();
  }

  #minLocalAeadKid(): number | null {
    let minKid: number | null = null;
    const tables = this.storage.all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '__cf_%'`,
    );
    for (const t of tables) {
      const name = String(t.name);
      const qName = `"${name.replace(/"/g, '""')}"`;
      const cols = this.storage.all(`PRAGMA table_info(${qName})`);
      for (const c of cols) {
        const cn = String(c.name);
        if (cn === "secret_kid" || cn === "prev_secret_kid" || cn === "aead_kid") {
          const row = this.storage.get(`SELECT MIN("${cn}") AS mk FROM ${qName} WHERE "${cn}" IS NOT NULL`);
          if (row?.mk != null) {
            const k = Number(row.mk);
            if (Number.isFinite(k)) minKid = minKid === null ? k : Math.min(minKid, k);
          }
        }
      }
    }
    return minKid;
  }

  /**
   * Exit `RESTORED_PAUSED -> ACTIVE` enforcing all 3 ADR-0025 §2.1 gates:
   *  1. Collects EVERY active `bundle_hash` across executions, compensations, outbox, and schedules and fails closed
   *     with `ERR_MISSING_BUNDLE_ARTIFACT` if ANY resurrected bundle is missing.
   *  2. Executes synchronous `rekeyLocalAeadTables(activeKeyVersion)` inside `transactionSync()` + bumps monotonic `search_epoch`
   *     (refusing activation if local AEAD tables still have `kid < activeKeyVersion`!).
   *  3. Emits idempotent `VERSION_PRESENCE_FULL_SNAPSHOT` (`snapshotMode: "REPLACE"`) and attests `min_active_kid`.
   */
  async resumeFromRestoredPaused(opts: {
    verifyBundlePresent: (bundleHash: string) => Promise<boolean> | boolean;
    rekeyLocalAeadTables?: (currentKid: number) => number;
    emitVersionPresenceSnapshot?: (snapshot: {
      cellId: string;
      bootEpoch: number;
      snapshotMode: "REPLACE";
      activeBundleHashes: string[];
    }) => Promise<void> | void;
  }): Promise<{ bootEpoch: number; searchEpoch: number; activeBundleHashes: string[]; rekeyedRows: number }> {
    const assertPaused = () => {
      const mode = this.#verifiedMode();
      if (mode !== "RESTORED_PAUSED") {
        throw coded("PREMIER_E_INVALID_OP_MODE", `Cell is in op_mode "${mode}", expected RESTORED_PAUSED`);
      }
    };
    assertPaused();
    const epoch = this.bootEpoch;
    const restoreId = String(this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value ?? "");
    const currentKid = this.activeKeyVersion;
    const activeBundleHashes = this.#collectActiveBundleHashes(true);
    for (const h of activeBundleHashes) {
      const ok = await opts.verifyBundlePresent(h);
      if (!ok) {
        throw coded(
          "ERR_MISSING_BUNDLE_ARTIFACT",
          `Restore missing bundle "${h}" before resuming`,
        );
      }
    }

    const assertStillRestoredPaused = (): void => {
      assertPaused();
      if (this.bootEpoch !== epoch || this.activeKeyVersion !== currentKid ||
          String(this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value ?? "") !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Restore or active key changed during reconciliation");
      }
    };

    const preMinAeadKid = this.#minLocalAeadKid();
    if (preMinAeadKid !== null && preMinAeadKid < currentKid && !opts.rekeyLocalAeadTables) {
      throw coded(
        "PREMIER_E_REKEY_REQUIRED",
        `Local AEAD rows at kid=${preMinAeadKid} < activeKeyVersion=${currentKid} require rekeyLocalAeadTables before activation`,
      );
    }
    const nextSearchEpoch = Math.max(this.searchEpoch + 1, epoch);
    let rekeyedRows = 0;

    // Step 1: Perform & verify local AEAD rekey BEFORE emitting any VERSION_PRESENCE_FULL_SNAPSHOT!
    this.storage.transactionSync(() => {
      assertStillRestoredPaused();
      if (opts.rekeyLocalAeadTables) {
        rekeyedRows = Number(opts.rekeyLocalAeadTables(currentKid) || 0);
      }
      const postMinAeadKid = this.#minLocalAeadKid();
      if (postMinAeadKid !== null && postMinAeadKid < currentKid) {
        throw coded(
          "PREMIER_E_REKEY_REQUIRED",
          `Local AEAD tables still contain kid=${postMinAeadKid} < ${currentKid} after rekey`,
        );
      }
    });

    // Step 2: Emit idempotent VERSION_PRESENCE_FULL_SNAPSHOT only after rekey succeeded.
    if (this.storage.flush) await this.#flushWrites();
    if (opts.emitVersionPresenceSnapshot) {
      await opts.emitVersionPresenceSnapshot({
        cellId: this.doId,
        bootEpoch: this.bootEpoch,
        snapshotMode: "REPLACE",
        activeBundleHashes,
      });
    }

    // Attest while dispatch is still blocked. A lost response must leave the
    // cell paused so the same restore can safely be retried.
    if (this.#tenantKeyRegistry) {
      assertStillRestoredPaused();
      const minBlobKidRow = this.storage.get(
        `SELECT MIN(kid) AS mk FROM _premier_blob_refs WHERE state IN ('PENDING', 'ACTIVE')`,
      );
      const postMinAeadKid = this.#minLocalAeadKid();
      let minActiveKid = currentKid;
      if (minBlobKidRow?.mk != null) minActiveKid = Math.min(minActiveKid, Number(minBlobKidRow.mk));
      if (postMinAeadKid !== null) minActiveKid = Math.min(minActiveKid, postMinAeadKid);
      try {
        await this.#registryCall(registry => registry.attestCellMinActiveKid(
          this.tenantId, this.doId, minActiveKid, this.clock.now(), { restoreId, activeKeyVersion: currentKid },
        ));
      } catch {
        throw Object.assign(coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Restore key attestation failed"), {
          httpStatus: 503, retryable: true,
        });
      }
    }

    // Re-arm the restored schedules and retries while delivery is still paused.
    // Never report a failed alarm write with an already active, stranded cell.
    assertStillRestoredPaused();
    this.#lastAlarmAtMs = null;
    this.#writeNextAlarm();
    await this.#flushAlarmWrites();
    // A new restore or key rotation can race either attestation or the alarm write.
    // Consult the independent registry after both, immediately before activation.
    if (this.#tenantKeyRegistry) await this.coldBootSync();
    this.storage.transactionSync(() => {
      assertStillRestoredPaused();
      this.storage.run(
        `INSERT INTO _premier_meta(key, value) VALUES ('search_epoch', CAST(? AS TEXT)), ('op_mode', 'ACTIVE'), ('last_reconciled_at_ms', CAST(? AS TEXT)) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [nextSearchEpoch, this.clock.now()],
      );
      this.#recordRestore("resumed", restoreId);
    });
    if (this.storage.flush) await this.#flushWrites();
    return { bootEpoch: epoch, searchEpoch: nextSearchEpoch, activeBundleHashes, rekeyedRows };
  }

  /** Step (b) of GDPR Art. 17 4-step shred fence: halt alarms, outbox, and turns atomically & emit 1->0 version drops (ADR-0025 §2.2). */
  enterShredFence(opts?: { emitVersionPresenceDrop?: (bundleHashes: string[]) => void }): string[] {
    const droppedBundles = this.#collectActiveBundleHashes();
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', 'SHREDDING') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      );
    });
    for (const ac of this.#turnState.turnAborts.values()) ac.abort(new Error("TENANT_SHREDDING"));
    this.storage.deleteAlarm?.();
    opts?.emitVersionPresenceDrop?.(droppedBundles);
    return droppedBundles;
  }

  /** Physically wipe ALL runtime & user SQLite tables inside this Cell (dropping triggers & bypassing FK order, retaining only the immutable `SHREDDED` tombstone). */
  purgeAllData(): number {
    let purged = 0;
    const fkRow = this.storage.canToggleForeignKeys === false ? undefined : this.storage.get(`PRAGMA foreign_keys`);
    const fkWasOn = fkRow ? Number(Object.values(fkRow)[0] ?? 0) === 1 : false;
    if (fkWasOn) this.storage.exec(`PRAGMA foreign_keys = OFF`);
    try {
      this.storage.transactionSync(() => {
        // Drop ALL triggers first so BEFORE/AFTER DELETE triggers cannot abort or re-insert PII!
        const triggers = this.storage.all(`SELECT name FROM sqlite_master WHERE type = 'trigger'`);
        for (const tr of triggers) {
          this.storage.exec(`DROP TRIGGER IF EXISTS "${String(tr.name).replace(/"/g, '""')}"`);
        }
        // Drop ALL virtual tables (e.g., FTS5 standard/contentless/external-content) first so their defensive shadow tables are removed cleanly!
        const vtables = this.storage.all(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'`,
        );
        for (const vt of vtables) {
          const quoted = `"${String(vt.name).replace(/"/g, '""')}"`;
          try {
            const cnt = Number(this.storage.get(`SELECT COUNT(*) AS c FROM ${quoted}`)?.c ?? 0);
            purged += Math.max(1, cnt);
          } catch {
            purged += 1; // Contentless FTS5 does not support SELECT COUNT(*)
          }
          this.storage.exec(`DROP TABLE IF EXISTS ${quoted}`);
        }
        const tableRows = this.storage.all(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '__cf_%' AND name != '_premier_meta'`,
        );
        for (const row of tableRows) {
          const quoted = `"${String(row.name).replace(/"/g, '""')}"`;
          const cnt = Number(this.storage.get(`SELECT COUNT(*) AS c FROM ${quoted}`)?.c ?? 0);
          if (cnt > 0) {
            this.storage.run(`DELETE FROM ${quoted}`);
            purged += cnt;
          }
        }
        // Keep the active host's fence through the final tombstone write.
        this.storage.run(`DELETE FROM _premier_meta WHERE key NOT IN ('tenant_id', 'op_mode', 'cluster_owner') AND (key <> 'boot_epoch' OR NOT EXISTS (SELECT 1 FROM _premier_meta WHERE key = 'cluster_owner'))`);
        this.storage.run(
          `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', 'SHREDDED') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        );
        // SQL-backed KV was cleared along with user data. The schema itself
        // remains installed and a cold boot must reach the tombstone.
        if (this.storage.kv.get(SCHEMA_WATERMARK_KEY) == null) {
          this.storage.kv.put(SCHEMA_WATERMARK_KEY, SCHEMA_VERSION);
        }
      });
    } finally {
      if (fkWasOn) this.storage.exec(`PRAGMA foreign_keys = ON`);
    }
    this.#turnState.execReplayRecorders.clear();
    this.storage.deleteAlarm?.();
    return purged;
  }

  /**
   * Mint a single-use Event Capability Token (`evt_cap_...`) for a fiber parked on `WaitEvent`,
   * persisting ONLY `SHA-256(token)` in `_premier_fibers.wait_event_token_hash` (ADR-0013 §2.4).
   */
  async mintWaitEventCapability(
    executionId: string,
    fiberId: string,
    keyRing: KeyRing,
    ttlMs: number = 3_600_000,
  ): Promise<{ token: string; tokenHash: string; expiresAtMs: number }> {
    this.#assertResumeId(executionId);
    this.assertOperational();
    const fib = this.storage.get(
      `SELECT status, wait_kind, wait_event, pc, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib || fib.status !== "WAITING" || fib.wait_kind !== "WaitEvent" || !fib.wait_event) {
      throw coded("PREMIER_E_WAIT_EVENT_NOT_PARKED", `Fiber "${fiberId}" on "${executionId}" is not waiting on an event`);
    }
    const expiresAtMs = this.clock.now() + Math.max(1_000, Math.floor(ttlMs));
    const waitNonce = `${String(fib.pc)}:${String(fib.fencing_token)}:${fiberId}`;
    const expectedPc = Number(fib.pc);
    const expectedFence = Number(fib.fencing_token);
    const expectedEvent = String(fib.wait_event);
    const minted = await mintEventCapabilityToken({
      keyRing,
      doId: this.doId,
      executionId,
      waitNonce,
      eventType: expectedEvent,
      expiresAtMs,
    });
    // Re-check operational status + fiber park CAS inside transactionSync after async WebCrypto await (prevents TOCTOU)!
    this.storage.transactionSync(() => {
      this.assertOperational();
      const cur = this.storage.get(
        `SELECT status, wait_kind, wait_event, pc, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (
        !cur ||
        cur.status !== "WAITING" ||
        cur.wait_kind !== "WaitEvent" ||
        String(cur.wait_event) !== expectedEvent ||
        Number(cur.pc) !== expectedPc ||
        Number(cur.fencing_token) !== expectedFence
      ) {
        throw coded("PREMIER_E_WAIT_EVENT_NOT_PARKED", `Fiber "${fiberId}" on "${executionId}" is no longer parked at the same waitEvent`);
      }
      this.storage.run(
        `UPDATE _premier_fibers SET wait_event_token_hash = ? WHERE execution_id = ? AND fiber_id = ?`,
        [minted.tokenHash, executionId, fiberId],
      );
    });
    if (this.storage.flush) await this.#flushWrites();
    return { ...minted, expiresAtMs };
  }

  /**
   * Verify and atomically consume a single-use `evt_cap_...` token before delivering the event (ADR-0013 §2.4).
   * Prevents cross-execution replay and enforces single-use consumption (`wait_event_token_hash = NULL`).
   */
  async deliverCapabilityEvent(
    executionId: string,
    fiberId: string,
    token: string,
    payload: unknown,
    keyRing: KeyRing,
  ): Promise<boolean> {
    this.#assertResumeId(executionId);
    this.assertOperational();
    const fib = this.storage.get(
      `SELECT status, wait_kind, wait_event, pc, fencing_token, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib || fib.status !== "WAITING" || fib.wait_kind !== "WaitEvent" || !fib.wait_event || !fib.wait_event_token_hash) {
      throw Object.assign(coded("PREMIER_E_EVENT_CAP_INVALID", "No active event capability token for this fiber"), { httpStatus: 403 });
    }
    const waitNonce = `${String(fib.pc)}:${String(fib.fencing_token)}:${fiberId}`;
    const verified = await verifyEventCapabilityToken(token, {
      keyRing,
      expectedDoId: this.doId,
      expectedExecutionId: executionId,
      expectedWaitNonce: waitNonce,
      expectedEventType: String(fib.wait_event),
      expectedTokenHash: String(fib.wait_event_token_hash),
      nowMs: this.clock.now(),
    });
    if (!verified.valid) {
      throw Object.assign(
        coded("PREMIER_E_EVENT_CAP_INVALID", verified.reason ?? "Invalid event capability token"),
        { httpStatus: 403 },
      );
    }
    // Atomic operational re-check + single-use token consumption + fiber-bound event enqueue + wakeup in ONE transactionSync!
    const eventName = String(fib.wait_event);
    const blob = encodeSafe(payload);
    let woke = false;
    this.storage.transactionSync(() => {
      this.assertOperational();
      const cur = this.storage.get(
        `SELECT status, wait_kind, wait_event, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (
        !cur ||
        cur.status !== "WAITING" ||
        cur.wait_kind !== "WaitEvent" ||
        String(cur.wait_event) !== eventName ||
        String(cur.wait_event_token_hash ?? "") !== String(fib.wait_event_token_hash)
      ) {
        throw Object.assign(coded("PREMIER_E_EVENT_CAP_INVALID", "Event capability token was already consumed"), { httpStatus: 403 });
      }
      woke = this.#deliverEventInTx(executionId, eventName, blob, fiberId);
      this.storage.run(
        `UPDATE _premier_fibers SET wait_event_token_hash = NULL WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
    });
    if (woke) this.#scheduleWakeup(executionId);
    if (this.storage.flush) await this.#flushWrites();
    return woke;
  }

  /** `traceparent`: the W3C trace context the execution reports under; a malformed or missing one starts a new trace. */
  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown, opts: { traceparent?: string | null } = {}): void {
    this.#createRoot(executionId, compiledWorkflow, input, opts);
  }

  /** Create and immediately drive a root. Admission can include the first
   * durable intent and the host's synchronous RPC claim. Call at top level. */
  async startAndDrive(id: string, wf: CompiledWorkflow, input: unknown, opts: { traceparent?: string | null } = {},
    claim?: () => void): Promise<ExecutionSnapshot | null> {
    if (this.storage.inTransaction) throw new Error("Cannot drive inside a storage transaction");
    const next: Admission = {};
    this.#createRoot(id, wf, input, opts, next, claim);
    if (next.failed) throw next.failed.error;
    const step = next.prepared;
    return this.#startTurn(id, step && this.#currentIntent(id, step) ? step : undefined, !!step);
  }

  #createRoot(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown,
    opts: { traceparent?: string | null }, next?: Admission, claim?: () => void): void {
    assertValidExecutionId(executionId);
    this.assertOperational();
    // ADR-0021 §2.2: fail-closed jurisdictional residency enforcement against workflow config.
    if (compiledWorkflow.config?.jurisdiction !== undefined) {
      const wfJurisdiction = normalizeJurisdiction(compiledWorkflow.config.jurisdiction);
      if (wfJurisdiction !== this.jurisdiction) {
        throw coded(
          "PREMIER_E_JURISDICTION_MISMATCH",
          `workflow "${compiledWorkflow.name}" requires jurisdiction "${wfJurisdiction}", but this cell is running in "${this.jurisdiction}"`,
        );
      }
    }
    // Stored in its canonical version-00 form whatever version or extra fields the caller's header had.
    const traceparent = formatTraceparent(parseTraceparent(opts.traceparent) ?? createTraceContext());
    // Kept beside earlier builds: a run still draining on v1 must not lose its build because v2 started.
    if (!this.#byReplayHash.has(`${compiledWorkflow.name}\0${replayHashOf(compiledWorkflow)}`)) this.registerVersion(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = encodeSafe(initialSlots);

    this.storage.transactionSync(() => {
      // A user revocation can arrive before its corresponding start. Read both admission guards
      // inside the insert transaction, including on a cold host with no auth service loaded.
      const admission = this.storage.get(
        `SELECT 1 AS revoked FROM _premier_meta WHERE key=? UNION ALL SELECT 0 AS revoked FROM _premier_executions WHERE execution_id=? LIMIT 1`,
        ["auth.denied:" + executionId, executionId],
      );
      if (admission?.revoked === 1) throw coded("PREMIER_E_EXECUTION_REVOKED", "This workflow start was revoked");
      if (admission) {
        throw coded("PREMIER_E_EXECUTION_EXISTS", `an execution with id "${executionId}" already exists in this cell`);
      }
      const scope = sha256HexSync(JSON.stringify([this.#providerNamespace, executionId]));
      this.storage.run(
        `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, replay_plan_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms, traceparent, jurisdiction, generation_started_at_ms, effect_scope)` +
         ` VALUES (?, ?, ?, ?, 'RUNNING', 1, 0, ?, ?, ?, ?, ?, ?)`,
        [executionId, compiledWorkflow.name, compiledWorkflow.bundleHash, replayHashOf(compiledWorkflow), now, now, traceparent, this.jurisdiction, now, scope],
      );
      this.storage.run(
        `INSERT INTO _premier_fibers (fiber_id, execution_id, status, pc, loop_iter, rng_seq, fencing_token, slots_cde) VALUES ('root', ?, 'READY', 0, 0, 0, ${NEW_FIBER_FENCE}, ?)`,
        [executionId, slotsBlob],
      );
      const step = compiledWorkflow.firstStep;
      if (next && step?.label && this.#canAdmit(executionId) && this.#canPrepare(compiledWorkflow) &&
          slotsBlob.length <= 4096 && slotsBlob[3] === 0) {
        const row = {
          durable_name: compiledWorkflow.name, replay_plan_hash: replayHashOf(compiledWorkflow),
          active_generation: 1, total_steps: 0, effect_scope: scope, traceparent, generation_started_at_ms: now,
          pc: 0, loop_iter: 0, rng_seq: 0,
        };
        // An already registered build with this replay plan owns execution.
        if (this.#workflowFor(row) === compiledWorkflow) {
          this.#prepareWake(executionId, next, lastCancel, step, row, slotsBlob);
          if (next.prepared && !changed(this.storage, RESUME_ROOT, ["Retry", step.label, slotsBlob, executionId])) {
            throw new Error("Root changed during step admission");
          }
        }
      }
      if (this.storage.transactionalAlarms) this.#armTurnRecovery(true);
      claim?.();
    });
    if (!this.storage.transactionalAlarms) this.#armTurnRecovery();
  }

  // A start can be nested in an RPC or schedule transaction. The outer
  // rollback also reverts its alarm, so do not publish a speculative deadline.
  #armTurnRecovery(start = false): number {
    const deadline = this.clock.now() + 30_000;
    if (!start && !this.#alarmWriteFailed && this.#lastAlarmAtMs !== null && this.#lastAlarmAtMs <= deadline) return deadline;
    const armed = this.storage.readAlarmSync?.();
    const at = Math.min(deadline, armed ?? Infinity, this.#lastAlarmAtMs ?? Infinity);
    if (this.#alarmWriteFailed || armed !== at) this.storage.setAlarm(at);
    if (!start) this.#lastAlarmAtMs = at;
    return deadline;
  }

  #deliverEventInTx(executionId: string, eventName: string, blob: Uint8Array, capabilityFiberId?: string): boolean {
    // Snapshot the admission checks and target in the same event transaction.
    const exec = this.storage.get(
      `SELECT e.status, e.active_generation, f.status AS fiber_status, f.wait_kind, f.wait_event,` +
        ` EXISTS (SELECT 1 FROM _premier_fibers g WHERE g.execution_id = e.execution_id AND g.status = 'WAITING'` +
          ` AND g.wait_kind = 'WaitEvent' AND g.wait_event = ? AND g.wait_event_token_hash IS NOT NULL) AS gated,` +
        ` (SELECT COUNT(*) FROM _premier_events p WHERE p.execution_id = e.execution_id AND p.consumed = 0) AS pending` +
       ` FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'` +
       ` WHERE e.execution_id = ?`, [eventName, executionId],
    );
    if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
    if (TERMINAL.has(String(exec.status))) {
      return false;
    }
    if (capabilityFiberId === undefined) {
      // ADR-0013 §2.4: plain deliverEvent() MUST NOT bypass a capability-gated waitEvent fiber!
      if (Number(exec.gated)) {
        throw Object.assign(
          coded("PREMIER_E_EVENT_CAP_REQUIRED", `Event "${eventName}" on "${executionId}" requires a valid evt_cap_ capability token`),
          { httpStatus: 403 },
        );
      }
    }
    const pending = Number(exec.pending);
    if (pending >= this.maxPendingEvents) {
      throw coded(
        "PREMIER_E_EVENT_QUEUE_FULL",
        `execution "${executionId}" already has ${pending} unconsumed events (limit ${this.maxPendingEvents})`,
      );
    }
    this.storage.run(
      `INSERT INTO _premier_events (execution_id, event_key, visible_gen, consumed, payload_cde, target_fiber_id) VALUES (?, ?, ?, 0, ?, ?)`,
      [executionId, eventName, exec.active_generation, blob, capabilityFiberId ?? null],
    );
    this.#wakeJoins(executionId);
    if (exec.fiber_status === "WAITING" && exec.wait_kind === "WaitEvent" && exec.wait_event === eventName) {
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      return true;
    }
    if (exec.fiber_status === "WAITING" && exec.wait_kind === "Join") {
      const waitingChild = capabilityFiberId
        ? this.storage.get(
            `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING' AND wait_kind = 'WaitEvent' AND wait_event = ? LIMIT 1`,
            [executionId, capabilityFiberId, eventName],
          )
        : this.storage.get(
            `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING' AND wait_kind = 'WaitEvent' AND wait_event = ? LIMIT 1`,
            [executionId, eventName],
          );
      if (waitingChild) {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
          [executionId],
        );
        return true;
      }
    }
    return false;
  }

  deliverEvent(executionId: string, eventName: string, payload: unknown): boolean {
    return this.#admitEvent(executionId, eventName, payload, false).woke;
  }

  /** For hosts that drive immediately after admission. Skip driveTurn only when the receipt and result committed here. */
  dispatchEvent(executionId: string, eventName: string, payload: unknown): { woke: boolean; completed?: ExecutionSnapshot } {
    return this.#admitEvent(executionId, eventName, payload, true);
  }

  /** Admit and immediately drive a wake. The provider always runs after commit.
   * A signed host can wrap admission with its own synchronous RPC claim. */
  async dispatchAndDrive(executionId: string, eventName: string, payload: unknown,
    commit?: (admit: () => void) => void): Promise<{ woke: boolean; state?: ExecutionSnapshot | null }> {
    const next: Admission = {};
    let admission: ReturnType<PremierCellRuntime["dispatchEvent"]> | undefined;
    const admit = () => { admission = this.#admitEvent(executionId, eventName, payload, true, next); };
    if (commit) commit(admit);
    else admit();
    if (next.failed) throw next.failed.error;
    const { flush } = this.storage;
    if (admission?.completed) {
      if (flush) await this.#flushWrites();
      return { woke: true, state: admission.completed };
    }
    if (!admission?.woke && !commit) {
      if (flush) await this.#flushWrites();
      return { woke: false };
    }
    // A host may reenter the runtime between admission and returning its RPC
    // claim. Never dispatch a cached frame after a cancellation or takeover.
    const wakeCharged = !!next.prepared;
    if (next.prepared && (commit || next.prepared.cancel !== lastCancel) && !this.#currentIntent(executionId, next.prepared)) next.prepared = undefined;
    const fast = next.prepared && this.#tailDispatch(executionId, next.prepared);
    if (fast) return { woke: admission?.woke ?? false, state: await fast };
    return { woke: admission?.woke ?? false, state: await this.#startTurn(executionId, next.prepared, wakeCharged) };
  }

  /**
   * Admit independent, untimed event waits on a transactional cell. All
   * admissions commit together. Provider calls run afterwards, so a rejected
   * entry in the returned array has already consumed its event.
   */
  async dispatchWaitingBatch(
    events: readonly { executionId: string; eventName: string; payload: unknown }[],
  ): Promise<PromiseSettledResult<ExecutionSnapshot | null>[]> {
    const s = this.storage;
    const unavailable = (): never => {
      throw new Error("Batch requires independent untimed event waits on a transactional cell");
    };
    const count = rtIdxIsArray(events) ? events.length : 0;
    if (!Number.isInteger(count) || count < 1 || count > 128 || !s.nestedSavepoints ||
        !s.transactionalAlarms || s.flushAlarms) return unavailable();
    const ids = new Set<string>();
    const input: { id: string; name: string; bytes: Uint8Array }[] = [];
    for (let i = 0; i < count; i++) {
      const entry = events[i];
      if (!entry || typeof entry !== "object") return unavailable();
      const { executionId: id, eventName: name, payload } = entry;
      this.#assertResumeId(id);
      if (ids.has(id) || typeof name !== "string" || !name || name.length > MAX_EVENT_NAME_LENGTH) return unavailable();
      ids.add(id);
      const bytes = encodeSafe(payload);
      if (bytes.length > 4096 || bytes[3] !== 0) return unavailable();
      rtIdxPush(input, { id, name, bytes });
    }
    if (s.inTransaction !== false) return unavailable();
    let at: number | undefined;
    const staged = s.transactionSync(() => {
      this.assertOperational();
      if (this.#alarmWriteFailed || this.retentionMs || this.#alarmServices.size ||
          this.#alarmCooldownUntilMs > this.clock.now()) return unavailable();
      // Count all staged frames against the cell's memory limit together.
      const leases: Array<() => void> = [];
      try {
        const work = input.map(({ id, name, bytes }) => {
          if (!this.#canAdmit(id)) return unavailable();
          const next: Admission = {};
          const result = this.#admitIsolatedWait(id, name, bytes, unavailable, next, leases);
          if (next.failed) throw next.failed.error;
          if (!result || result === "ready" && !next.prepared) return unavailable();
          if (result === "ready") at ??= this.clock.now();
          return { id, result, step: next.prepared };
        });
        if (at !== undefined) s.setAlarm(at);
        return work;
      } finally {
        for (let i = 0; i < leases.length; i++) leases[i]();
      }
    });
    if (at !== undefined) this.#noteAlarm(at);
    // Earlier providers can synchronously cancel a later execution. Recheck
    // subsequent prepared intents as each takes ownership, keeping wake charge.
    let firstReady = true;
    const settled = Promise.allSettled(staged.map(async ({ id, result, step }) => {
      if (result !== "ready") return result;
      const isFirst = firstReady;
      firstReady = false;
      const valid = !!step && !this.#turnQueues.has(id) &&
        (isFirst && step.cancel === lastCancel ? true : !!this.#currentIntent(id, step));
      const prep = valid ? step : undefined;
      return (prep && this.#tailDispatch(id, prep)) ?? this.#startTurn(id, prep, true);
    }));
    // An entry that its admission completed had no turn to wait for the commit.
    return s.flush ? settled.then(async (all) => (await this.#flushWrites(), all)) : settled;
  }

  #currentIntent(executionId: string, step: PreparedStep) {
    const { row, key } = step;
    const cancel = lastCancel;
    const ok = this.storage.get(`SELECT 1 FROM _premier_fibers f JOIN _premier_executions e USING(execution_id)` +
          ` JOIN _premier_steps s USING(execution_id, fiber_id)` +
          ` WHERE execution_id=? AND f.fiber_id='root' AND f.status='READY' AND f.wait_kind='Retry'` +
          ` AND f.pc=? AND f.slots_cde=? AND e.status='RUNNING' AND e.active_generation=? AND e.replay_plan_hash=?` +
          ` AND s.step_key=? AND s.status='RUNNING' AND s.runs=1`,
          [executionId, row.pc, row.slots_cde, row.active_generation, row.replay_plan_hash, key]) && cancel === lastCancel;
    if (ok) step.cancel = cancel;
    return ok;
  }

  protected hasStepHooks(): boolean {
    return this.crashHooks.size > 0 || !!this.stepFailureHook;
  }

  #canAdmit(executionId: string) {
    return !this.#turnQueues.has(executionId) && !this.hasStepHooks()
      && !stepBarrierALS.getStore()?.inAtomicStep
      && !this.blobStore && !this.compressCheckpoints && !this.#metering && !this.#capabilityInterceptor && !this.#replayRecorder
      && !this.onLifecycleEvent && this.maxStepsPerTurn >= 2 && this.maxPendingEvents > 0;
  }

  #canPrepare(wf: CompiledWorkflow) {
    return !wf.functions?.length && !wf.exTable.length && !Number.isFinite(this.maxExecutionDurationMs) &&
      this.storage.nestedSavepoints && this.storage.transactionalAlarms && !this.storage.flushAlarms &&
      this.#alarmCooldownUntilMs <= this.clock.now();
  }

  #prepareWake(id: string, next: Admission, cancel: object, step: { label: string; pc: number },
    row: Record<string, unknown>, encoded: Uint8Array, slots?: Record<string, unknown>) {
    const generation = Number(row.active_generation);
    const key = deterministicStepKey(id, generation, "root", step.pc, Number(row.loop_iter), step.label);
    const providerKey = scopedKey("idem", row.effect_scope, "root", key);
    // Preserve admission on an intent failure. The recovery alarm
    // can retry from READY without charging an attempt that never ran.
    const claim = () => {
      if (!changed(this.storage, CLAIM_STEP, [id, "root", key, providerKey, generation])) return false;
      this.storage.run(CHARGE_WAKE, [this.clock.now(), "step:" + step.label, id]);
      return true;
    };
    try {
      const claimed = this.storage.reportsChanges && !this.hasStepHooks()
        ? claim()
        : this.storage.transactionSync(claim);
      if (claimed) next.prepared = { cancel, key, providerKey, slots, row: {
        ...row, status: "RUNNING", slots_cde: encoded, total_steps: Number(row.total_steps) + 1, last_step_label: "step:" + step.label,
      } };
    } catch (error) {
      next.failed = { error };
    }
  }

  #admitEvent(executionId: string, eventName: string, payload: unknown, drive: boolean, next?: Admission): { woke: boolean; completed?: ExecutionSnapshot } {
    this.#assertResumeId(executionId);
    this.assertOperational();
    if (typeof eventName !== "string" || eventName.length === 0 || eventName.length > MAX_EVENT_NAME_LENGTH) {
      throw coded("PREMIER_E_INVALID_EVENT", `eventName must be a non-empty string of at most ${MAX_EVENT_NAME_LENGTH} characters`);
    }
    const blob = encodeSafe(payload);
    const eligible = drive && this.#canAdmit(executionId);
    let removeDeadline = false;
    let committedAlarm: number | undefined;
    const { woke, completed } = this.storage.transactionSync(() => {
      const outcome = eligible ? this.#admitIsolatedWait(executionId, eventName, blob, () => { removeDeadline = true; }, next) : undefined;
      const woke = !!outcome || this.#deliverEventInTx(executionId, eventName, blob);
      const completed = outcome === "ready" ? undefined : outcome;
      // A file-backed cell can make READY and its recovery alarm durable in
      // one commit. Only publish the deadline to live waiters after commit.
      if (woke && !completed && drive && this.storage.transactionalAlarms && !this.#turnQueues.has(executionId)) {
        const now = this.clock.now();
        if (this.#alarmCooldownUntilMs <= now) {
          this.storage.setAlarm(now);
          committedAlarm = now;
        }
      }
      return { completed, woke };
    });
    if (completed) {
      // An untimed wait had no deadline to remove. Preserve the cell's existing alarm unless this
      // completion creates a retention deadline or a service needs to recalculate its own work.
      if (removeDeadline || this.retentionMs || this.#alarmWriteFailed || this.#alarmServices.size) this.syncAlarm();
      return { woke, completed };
    }
    if (committedAlarm !== undefined) {
      this.#noteAlarm(committedAlarm);
    } else if (woke && drive && !this.#turnQueues.has(executionId) && this.#alarmCooldownUntilMs <= this.clock.now()) {
      // READY is due now. Persist that recovery wake without scanning every service
      // twice. The turn still computes the complete next deadline when it exits.
      const now = this.clock.now();
      this.storage.setAlarm(now);
      this.#noteAlarm(now);
    } else if (woke) this.#scheduleWakeup(executionId);
    return { woke };
  }

  #admitIsolatedWait(id: string, event: string, payload: Uint8Array, timed: () => void, next?: Admission,
    leases?: Array<() => void>): ExecutionSnapshot | "ready" | undefined {
    const cancel = lastCancel;
    const row = this.storage.get(TERMINAL_WAIT, [id, id, this.jurisdiction, event]);
    if (!row || Number(row.total_steps) >= this.maxExecutionSteps || typeof row.last_step_label !== "string" || !row.last_step_label.startsWith("waitEvent:")) return;
    if (row.wake_at_ms != null) {
      if (Number(row.wake_at_ms) <= this.clock.now()) return;
      timed();
    }
    const wf = this.#workflowFor(row);
    if (!wf || row.replay_plan_hash !== replayHashOf(wf)) return;
    const tail = wf.terminalSteps?.[Number(row.pc)];
    let step = wf.dispatchSteps?.[Number(row.pc)];
    const generation = Number(row.active_generation);
    const raw = row.slots_cde instanceof Uint8Array ? row.slots_cde : new Uint8Array(row.slots_cde as ArrayBuffer);
    const slot = row.res_slot;
    if (raw[3] !== 0 || payload[3] !== 0 || raw.length + payload.length > 4096) return;
    // A SQL NULL alone cannot prove that this build discards the event.
    if (slot === null) {
      if (!next || step?.eventSlot !== null || tail) return;
    } else if (typeof slot !== "string" || slot.length > 128 || !slot || slot in Object.prototype) return;
    if (tail && (!tail.label || tail.eventSlot !== slot || tail.resultSlot.length > 128 || tail.resultSlot in Object.prototype)) return;
    if (!tail && (wf.functions?.length || Number.isFinite(this.maxExecutionDurationMs))) return;
    let encoded: Uint8Array;
    let slots: Record<string, unknown>;
    let result: unknown;
    // The decoded records are disjoint. Combining <=4 KiB of inputs, <=4 KiB
    // of result and two <=128-character keys needs <10 KiB, at most 9
    // levels and <10k nodes. Reserve that upper bound for the entire operation.
    // If the host cannot grant it, the driver leases the exact sizes as usual.
    try {
      const release = this.#acquireMemoryLease(id, 10 * 1024);
      try {
        slots = cdeDecode(raw, "STORAGE_LOCAL") as Record<string, unknown>;
        if (slot !== null) slots[slot] = cdeDecode(payload, "STORAGE_LOCAL");
        if (!smallRecord(slots)) return;
        if (tail) {
          if (Object.keys(slots).some(k => k !== tail.resultSlot && !tail.cleared.includes(k))) return;
          result = tail.run(slots);
          if (!smallRecord(result)) return;
          encoded = encodeSafe(result);
        } else {
          // Prove the update cannot invoke coercion or throw. Persist the
          // original operands. The switch performs the assignment on both
          // the prepared turn and a cold retry of the same intent.
          const update = next && !step && wf.guardedDispatchSteps?.[Number(row.pc)];
          if (update && update.check(slots, Object.getOwnPropertyDescriptor, Number.isFinite)) step = update;
          // No workflow callback runs inside event admission.
          encoded = encForCellSecrets(this, this.#driver, id, slots, "checkpoint");
        }
        if (encoded.length > 4096 || encoded[3] !== 0) return;
      } finally {
        if (leases) rtIdxPush(leases, release);
        else release();
      }
    } catch (error) {
      if (this.#isFatal(error)) throw error;
      return;
    }
    if (!tail) {
      if (next && step?.eventSlot === slot && step.label && this.#canPrepare(wf)) {
        this.#prepareWake(id, next, cancel, step, row, encoded, slots);
      }
      // A cold recovery at this PC must reuse the existing charge, just like a retry.
      if (!changed(this.storage, RESUME_ROOT, [next?.prepared ? "Retry" : null, next?.prepared ? step!.label : null, encoded, id])) {
        if (next?.prepared) throw new Error("Root changed during step admission");
        return;
      }
      this.storage.run(CONSUMED_EVENT, [id, event, generation, payload]);
      return "ready";
    }
    const key = deterministicStepKey(id, generation, "root", tail.pc, Number(row.loop_iter), tail.label);
    // Keep the ordinary driver's generation duration limit, including time spent evaluating.
    if (this.clock.now() - Number(row.generation_started_at_ms ?? row.created_at_ms) > this.maxExecutionDurationMs) return;
    const providerKey = scopedKey("idem", row.effect_scope, "root", key);
    // The guarded evaluator is pure. On a conflict the driver must use the
    // persisted receipt, so do not consume the event until the insert wins.
    if (!changed(this.storage, TERMINAL_RECEIPT, [id, key, providerKey, encoded, generation])) return;
    this.storage.run(CONSUMED_EVENT, [id, event, generation, payload]);
    this.storage.run(COMPLETE_EXECUTION, [encoded, this.clock.now(), "step:" + tail.label, id]);
    this.storage.run(COMPLETE_ROOT, [tail.pc, EMPTY_SLOTS, id]);
    return {
      executionId: id, durableName: wf.name, status: "COMPLETED", activeGeneration: generation,
      wakeCount: Number(row.wake_count) + 1, result, error: undefined, pc: tail.pc, waitKind: null, wakeAtMs: null,
    };
  }

  requestCancel(executionId: string, opts?: { force?: boolean }): void {
    this.#assertResumeId(executionId);
    this.assertOperational();
    lastCancel = {};
    const force = opts?.force === true;
    let abort = false;
    this.storage.transactionSync(() => {
      // A cancellation already on its way out through a finally block is left alone: unwinding again from inside the block would drop the rest of it.
      const at = this.storage.get(
        `SELECT f.pc, f.unwind_cde, f.status AS fiber, e.durable_name, e.replay_plan_hash, e.status FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root'`,
        [executionId],
      );
      if (!at) return;
      const wf = this.#workflowFor(at);
      const compatible = Boolean(wf && replayHashOf(wf) === (at.replay_plan_hash ?? replayHashOf(wf)));
      if (at.status === "BLOCKED") {
        // A build that can run it is loaded: unblock it and let the turn unwind it like any cancellation.
        if (compatible && at.fiber !== "COMPENSATING") {
          this.storage.run(`UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [executionId]);
        } else if (compatible) {
          // A rollback blocked mid-way whose build is back: it finishes its remaining compensations, force or not.
          this.storage.run(`UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [executionId]);
          return;
        } else if (force) {
          // Operator explicitly forced cancellation of a blocked execution whose build is not loaded.
          this.#cancelBlocked(executionId);
          return;
        } else {
          // Preserve BLOCKED + queue CANCELLING so finally/compensate still run once the compatible build is loaded.
          // A cancellation already inside its finally block is left alone (same check as below, on the stored chain).
          if (this.#cancelInFinally(at, wf, compatible)) return;
          if (at.fiber === "READY" || at.fiber === "WAITING") {
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status IN ('READY', 'WAITING')`,
              [executionId],
            );
          }
          return;
        }
      } else if (at.status !== "RUNNING") {
        return;
      } else if (force && !compatible) {
        this.#cancelBlocked(executionId);
        return;
      }
      if (this.#cancelInFinally(at, wf, compatible)) return;
      // A rollback that is already running, or an execution that ended, is left alone.
      if (at.fiber !== "READY" && at.fiber !== "WAITING") return;
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status IN ('READY', 'WAITING')`,
        [executionId],
      );
      // ADR-0014: cancel any waiting durable child fibers in the join tree atomically.
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLED', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id != 'root' AND status IN ('READY', 'WAITING')${NOT_CLEANING}`,
        [executionId, executionId, "root.%"],
      );
      abort = true;
    });
    // The step or model call in flight sees its signal abort; what it does with that is up to it.
    if (abort) {
      this.#turnState.turnAborts.get(executionId)?.abort(new Error("Cancelled"));
      this.#scheduleWakeup(executionId);
    }
  }

  /**
   * Return the execution to COMPENSATING so operators can redrive a dead-lettered rollback.
   * A storage failure can exhaust the turn budget before an undo even leaves PENDING.
   */
  retryFailedCompensations(executionId: string): number {
    this.#assertResumeId(executionId);
    this.assertOperational();
    return retryFailedCompensationsImpl(this, this.#host, executionId);
  }

  /** Whether the stored unwind chain holds a cancellation (`t === 4`) whose finally block is still running. */
  #cancelInFinally(at: Record<string, unknown>, wf: CompiledWorkflow | undefined, compatible: boolean): boolean {
    if (at.unwind_cde == null) return false;
    try {
      if (wf && compatible && !wf.functions?.length) {
        for (let p = pendingUnwind(wf, at.unwind_cde, Number(at.pc)); p; p = pendingUnwind(wf, p.outer, Number(at.pc))) if (p.t === 4) return true;
        return false;
      }
      // No matching build to say where its finally blocks end: any stored cancellation counts as one still running.
      for (let p = decodeSafe(at.unwind_cde as ArrayLike<number>) as Unwind | null | undefined; p; p = p.outer) if (p.t === 4) return true;
      return false;
    } catch {
      // A chain that cannot be read is left alone rather than clobbered.
      return true;
    }
  }

  /** End an execution no loaded build can run as CANCELLED. Its compensations stay as they are: their code is not loaded. */
  #cancelBlocked(executionId: string): void {
    const recorded: RecordedError = {
      name: "CancelledError",
      code: "PREMIER_E_CANCELLED_BLOCKED",
      message: `PREMIER_E_CANCELLED_BLOCKED: "${executionId}" was cancelled while blocked; no compensation or finally ran`,
    };
    const now = this.clock.now();
    this.storage.run(`UPDATE _premier_executions SET status = 'CANCELLED', error_cde = ?, retry_at_ms = NULL, drive_failures = 0, updated_at_ms = ? WHERE execution_id = ?`, [
      encodeSafe(recorded),
      now,
      executionId,
    ]);
    this.storage.run(`UPDATE _premier_fibers SET status = 'CANCELLED', pending_comp = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    this.#turnState.execReplayRecorders.delete(executionId);
  }

  /** Executions in this cell, oldest id first; `cursor` is the last `executionId` of the previous page. */
  listExecutions(opts: { status?: string; limit?: number; cursor?: string } = {}): Array<{
    executionId: string;
    durableName: string;
    status: string;
    activeGeneration: number;
    createdAtMs: number;
    updatedAtMs: number;
  }> {
    const limit = Math.min(Math.max(1, Math.floor(Number(opts.limit ?? 100)) || 100), 1000);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status !== undefined) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.cursor !== undefined) {
      where.push("execution_id > ?");
      params.push(opts.cursor);
    }
    return this.storage
      .all(
        `SELECT execution_id, durable_name, status, active_generation, created_at_ms, updated_at_ms FROM _premier_executions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY execution_id LIMIT ?`,
        rtIdxConcat(params, [limit]),
      )
      .map((r) => ({
        executionId: String(r.execution_id),
        durableName: String(r.durable_name),
        status: String(r.status),
        activeGeneration: Number(r.active_generation),
        createdAtMs: Number(r.created_at_ms),
        updatedAtMs: Number(r.updated_at_ms),
      }));
  }

  /** Every stored row of one execution, as stored (CDE columns stay encoded), for debugging and support tooling. */
  inspectExecution(executionId: string): {
    execution: Record<string, unknown>;
    fiber: Record<string, unknown> | null;
    steps: Record<string, unknown>[];
    compensations: Record<string, unknown>[];
    events: Record<string, unknown>[];
    aiLedger: Record<string, unknown>[];
  } | null {
    const execution = this.storage.get(SELECT_EXECUTION, [executionId]);
    if (!execution) return null;
    const rows = (sql: string) => this.storage.all(sql, [executionId]);
    return {
      execution,
      fiber: this.storage.get(SELECT_ROOT, [executionId]) ?? null,
      steps: rows(`SELECT * FROM _premier_steps WHERE execution_id = ? ORDER BY step_key`),
      compensations: rows(`SELECT * FROM _premier_compensations WHERE execution_id = ? ORDER BY comp_seq`),
      events: rows(`SELECT * FROM _premier_events WHERE execution_id = ? ORDER BY event_seq`),
      aiLedger: rows(`SELECT * FROM _premier_ai_ledger WHERE execution_id = ? ORDER BY created_at_ms, entry_id`),
    };
  }

  /** Delete channel log entries created before `olderThanMs` (batched). Returns how many rows were deleted. */
  pruneChannelLog(olderThanMs: number, limit = 1000): number {
    this.assertOperational();
    const seqs = this.storage
      .all(`SELECT seq FROM _premier_channel_log WHERE created_at_ms < ? ORDER BY created_at_ms, seq LIMIT ?`, [olderThanMs, limit])
      .map((r) => r.seq);
    if (!seqs.length) return 0;
    this.storage.transactionSync(() => {
      for (const seq of seqs) this.storage.run(`DELETE FROM _premier_channel_log WHERE seq = ?`, [seq]);
    });
    return seqs.length;
  }

  /** Delete up to `limit` terminal executions older than `olderThanMs`, preserving unresolved refunds and redrivable failures. */
  pruneTerminalExecutions(olderThanMs: number, limit = 100): number {
    this.assertOperational();
    const ids = this.storage
      .all(
        `SELECT execution_id FROM _premier_executions e WHERE ${PRUNABLE_EXECUTION_SQL} AND updated_at_ms < ? ORDER BY updated_at_ms, execution_id LIMIT ?`,
        [olderThanMs, limit],
      )
      .map((r) => String(r.execution_id));
    const tables = ["_premier_fibers", "_premier_steps", "_premier_compensations", "_premier_events", "_premier_ai_ledger", "_premier_generations", "_premier_timers", "_premier_executions"];
    const blobs = ids.flatMap((id) => [
      ...this.#spillRefs(id),
      ...(this.#turnState.spilled.get(id) ?? []),
      ...(this.blobStore ? this.storage.all(`SELECT blob_key FROM _premier_blobs WHERE execution_id = ?`, [id]).map((r) => String(r.blob_key)) : []),
    ]);
    if (ids.length) {
      this.storage.transactionSync(() => {
        for (const id of ids) for (const t of tables) this.storage.run(`DELETE FROM ${t} WHERE execution_id = ?`, [id]);
      });
    }
    this.pruneChannelLog(olderThanMs);
    // After the rows are gone; `flushPendingDeletions` (and `flushAlarms`) wait for the blob store.
    // `_premier_blobs` rows are removed only after each blobStore.delete resolves, so transient failures are reaped later.
    for (const id of ids) {
      this.#turnState.spilled.delete(id);
      this.#turnState.deferredRollbacks.delete(id);
    }
    if (this.spilloverEncryption) {
      this.#releaseEncryptedBlobRefs(blobs);
    } else {
      for (const k of new Set(blobs)) if ((this.#turnState.pinnedBlobs.get(k) ?? 0) === 0) this.#deleteBlob(k);
    }
    return ids.length;
  }

  /** `pruneTerminalExecutions`, resolving once their spilled checkpoints and any orphaned ledger blobs are deleted from the blob store too. */
  async pruneTerminalExecutionsAsync(olderThanMs: number, limit = 100): Promise<number> {
    const n = this.pruneTerminalExecutions(olderThanMs, limit);
    await this.#reapOrphanBlobs();
    await this.flushPendingDeletions();
    if (this.storage.flush) await this.#flushWrites();
    return n;
  }

  /** `getExecutionState`, with a spilled result read back from the blob store. */
  async getExecutionStateAsync(executionId: string): Promise<ExecutionSnapshot | null> {
    const snapshot = this.#readSnapshot(executionId);
    if (this.storage.flush) await this.#flushWrites();
    return this.#hydrateState(snapshot);
  }

  async #hydrateState(snapshot: StoredSnapshot | null): Promise<ExecutionSnapshot | null> {
    if (!snapshot?.result) return snapshot;
    const raw = snapshot.result;
    const result = isSpilloverPointer(raw) || isDeflatedEnvelope(raw)
      ? await this.#load(snapshot.executionId, raw)
      : decodeSafe(raw);
    return { ...snapshot, result };
  }

  getExecutionState(executionId: string): ExecutionSnapshot | null {
    const snapshot = this.#readSnapshot(executionId);
    return snapshot?.result ? { ...snapshot, result: decodeSafe(snapshot.result) } : snapshot;
  }

  #readSnapshot(executionId: string): StoredSnapshot | null {
    const row = this.storage.get(
      `SELECT e.durable_name, e.status, e.active_generation, e.wake_count, e.result_cde, e.error_cde,` +
              ` f.pc, f.wait_kind, f.wake_at_ms` +
       ` FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'` +
       ` WHERE e.execution_id = ?`,
      [executionId],
    );
    return row ? this.#snapshotFromRow(executionId, row) : null;
  }

  #snapshotFromRow(executionId: string, row: Record<string, unknown>): StoredSnapshot {
    return {
      executionId,
      durableName: String(row.durable_name),
      status: String(row.status),
      activeGeneration: Number(row.active_generation),
      wakeCount: Number(row.wake_count),
      result: (row.result_cde as ArrayLike<number> | null) ?? undefined,
      error: row.error_cde
        ? (decodeSafe(row.error_cde as ArrayLike<number>) as ExecutionSnapshot["error"])
        : undefined,
      pc: Number(row.pc ?? 0),
      waitKind: (row.wait_kind as string | null) ?? null,
      wakeAtMs: row.wake_at_ms != null ? Number(row.wake_at_ms) : null,
    };
  }

  /**
   * Run the execution until it parks or ends, or until `maxStepsPerTurn` steps ran (then it is due again at once).
   * Turns for one execution run one at a time, whoever calls.
   */
  driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
    return this.#startTurn(executionId);
  }

  /** Whether a turn, or the undo of a late race loser, is running or queued for the execution. */
  isDriving(executionId: string): boolean {
    return this.#turnQueues.has(executionId);
  }

  /**
   * Whether a branch step with a compensation is running in this process. It turns false only after an undo that the
   * call owes and no turn would run is queued (`isDriving`).
   */
  undoable(): boolean {
    return this.#undoable > 0;
  }

  #rememberTurn(executionId: string, exec: Record<string, unknown>): void {
    this.#turnState.turnMeta.set(executionId, {
      workflow: String(exec.durable_name),
      generation: Number(exec.active_generation),
      effectScope: exec.effect_scope == null ? undefined : String(exec.effect_scope),
      ...(exec.traceparent ? { traceparent: String(exec.traceparent) } : {}),
    });
  }

  #tailDispatch(executionId: string, prepared: PreparedStep): Promise<ExecutionSnapshot | null> | undefined {
    if (prepared.cancel !== lastCancel || this.#turnQueues.has(executionId) || !prepared.slots || this.hasStepHooks() ||
        this.blobStore || this.compressCheckpoints || this.onLifecycleEvent ||
        this.#metering || this.#capabilityInterceptor || this.#replayRecorder ||
        this.storage.flushAlarms || !this.storage.transactionalAlarms) return;
    const wf = this.#workflowFor(prepared.row);
    if (!wf) return;
    const stepFn = wf.step;
    prepared.stepFn = stepFn;
    const pc = Number(prepared.row.pc);
    if (!wf.ordinaryTailV1?.(stepFn, pc) || ((wf.pureTailCapturesV1?.(stepFn, pc) ?? 0) & 3) !== 3) return;
    const row = prepared.row;
    const frame: CompiledFrame = {
      $pc: pc,
      $loop: Number(row.loop_iter),
      $rng: Number(row.rng_seq),
      $resSlot: null,
      $comp: null,
      s: prepared.slots,
    };
    const outcome = Reflect.apply(stepFn, wf, [frame, DIRECT_STEP, undefined, false]);
    const op = outcome.kind === "SUSPEND" ? outcome.op : undefined;
    if (!(op instanceof DurableOp) || op.kind !== "step" || !outcome.returnClears || !frame.$resSlot ||
        Object.keys(frame.s).some((k) => k !== frame.$resSlot && !outcome.returnClears!.includes(k))) {
      prepared.slots = undefined;
      return;
    }
    let resultBlob: Uint8Array;
    try {
      const val = (op.payload as { run: () => unknown }).run();
      if (typeof (val as { then?: unknown } | null)?.then === "function") throw 0;
      resultBlob = encForCell(this, val);
    } catch {
      prepared.slots = undefined;
      return;
    }
    try {
      const info: TurnInfo = { yielded: false, keepRetryAt: false };
      const done = this.#finishRoot(executionId, frame, resultBlob, EMPTY_SLOTS, info, () => {
        this.storage.run(COMPLETE_STEP, [resultBlob, executionId, prepared.key]);
      }, true);
      if (!done) return this.#startTurn(executionId, undefined, true);
      if (!info.alarmReconciled) {
        this.assertOperational();
        this.#writeNextAlarm(false);
      }
      const state = { ...done, result: decodeSafe(resultBlob) };
      return this.storage.flush ? this.#flushWrites().then(() => state) : Promise.resolve(state);
    } catch (err) {
      if (!this.#isFatal(err)) {
        this.#turnFailed(executionId, err);
        this.syncAlarm();
      }
      return Promise.reject(err);
    }
  }

  #startTurn(executionId: string, prepared?: PreparedStep, wakeCharged = false): Promise<ExecutionSnapshot | null> {
    this.#assertResumeId(executionId);
    try {
      this.assertOperational();
    } catch (err) {
      return Promise.reject(err);
    }
    if (prepared && this.#turnQueues.has(executionId)) prepared = undefined;
    return this.#enqueue(executionId, () => {
      const info: TurnInfo = { yielded: false, keepRetryAt: false, prepared, wakeCharged };
      const ac = new AbortController();
      this.#turnState.turnAborts.set(executionId, ac);
      this.#turnState.yielded.delete(executionId);
      // What the execution's rows point to now: a turn that supersedes one of them (a newer frame, a continueAsNew) frees its blob.
      const refs = this.blobStore ? this.#spillRefs(executionId) : undefined;
      const deferStart = !this.onLifecycleEvent && !this.storage.flushAlarms;
      const execRow = deferStart ? undefined : this.storage.get(`SELECT status, durable_name, traceparent, active_generation, effect_scope FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      let before = execRow?.status;
      if (execRow) this.#rememberTurn(executionId, execRow);
      const started = performance.now();
      this.#emit("turn_start", executionId);
      const begin = (status: unknown) => {
        before = status;
        // A completed root can still have a detached refund to replay after eviction.
        if (before === "RUNNING" || before === "BLOCKED" || (TERMINAL.has(String(before)) && this.storage.get(HAS_LOSER, [executionId]))) {
          this.#turnState.turnRecoveryAt.set(executionId, this.#armTurnRecovery());
        }
      };
      const drive = async () => {
        // Without lifecycle observers or buffered alarm writes, the first
        // transaction supplies the same status before any provider can run.
        if (deferStart) info.begin = begin;
        else {
          begin(before);
          if (this.storage.flushAlarms && this.#turnState.turnRecoveryAt.has(executionId)) await this.#flushAlarmWrites();
        }
        return this.#driveTurn(executionId, info, ac.signal);
      };
      return drive()
        .finally(() => void this.#turnState.turnAborts.delete(executionId))
        .then(
          async (state) => {
            const durationMs = performance.now() - started;
            // An observer acts on what it hears, so the outcome is durable first.
            if (this.storage.flush && this.onLifecycleEvent) await this.#flushWrites();
            this.#emit("turn_end", executionId, { durationMs, status: state?.status });
            if (state && state.status !== before && TERMINAL.has(state.status)) {
              this.#emit(`execution_${state.status.toLowerCase()}` as PremierLifecycleEventType, executionId, { durationMs, status: state.status, ...(state.error ? { error: { name: String(state.error.name ?? "Error"), message: String(state.error.message ?? ""), code: state.error.code }, code: state.error.code } : {}) });
            }
            this.#turnState.turnMeta.delete(executionId);
            this.#unpinTurnBlobs(executionId);
            if (refs) await this.#collect(executionId, refs);
            return state;
          },
          async (err) => {
            // An injected crash is the process dying: nothing runs after it. Any other failed turn still frees what it spilled.
            this.#unpinTurnBlobs(executionId);
            if (!isCrash(err) && !this.#lost) {
              const errCode = codeOf(err);
              this.#emit("turn_end", executionId, { durationMs: performance.now() - started, status: "error", code: errCode == null ? undefined : this.#scrub(String(errCode)) });
              this.#turnState.turnMeta.delete(executionId);
              if (refs) await this.#collect(executionId, refs).catch((e) => console.error("Premier: spilled checkpoint collection failed", e));
            } else {
              this.#turnState.turnMeta.delete(executionId);
            }
            throw err;
          },
        )
        .then(
          (state) => {
            this.#turnState.turnRecoveryAt.delete(executionId);
            if (this.#lost) throw this.#lost.error;
            // A turn that yielded or parked a compensation backoff keeps the retry time it set.
            if (info.yielded) this.#turnState.yielded.add(executionId);
            if (info.yielded || info.keepRetryAt) {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0 WHERE execution_id = ?`, [executionId]);
            } else if (state?.status !== "COMPLETED" || before === "COMPLETED") {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = NULL WHERE execution_id = ? AND retry_at_ms IS NOT NULL`, [executionId]);
            }
            // ADR-0023 §2.1 + P1-5: synchronously enqueue any coalesced `bufferOne` fire (never blocking A's turn or skipping syncAlarm).
            let bufferedIds: string[] = [];
            if (state && state.status !== before && TERMINAL.has(state.status)) {
              if (info.alarmReconciled) return state;
              if (!this.storage.transactionalAlarms) {
                const at = this.#simpleWake(executionId);
                if (at !== undefined) {
                  this.#publishAlarm(at);
                  return state;
                }
              }
              if (this.#metering) {
                this.#metering.flushToOutbox({
                  executionId,
                  enqueueOutbox: (topic, payload, idemKey) => {
                    this.outbox.enqueueInTx(executionId, {
                      idempotencyKey: idemKey,
                      targetKind: "event",
                      targetRef: topic,
                      payload,
                    });
                  },
                });
              }
              try {
                bufferedIds = this.schedules.onExecutionTerminal(executionId);
              } catch (err) {
                console.error(`Premier: failed to launch buffered schedule after "${executionId}" ended`, err);
              }
            }
            this.assertOperational();
            this.#writeNextAlarm(!!state?.waitKind);
            for (const nextId of bufferedIds) {
              void this.driveTurn(nextId).catch((err) => {
                if (!isCrash(err) && !this.#lost) console.error(`Premier: buffered scheduled run "${nextId}" failed`, err);
              });
            }
            return state;
          },
          (err) => {
            this.#turnState.turnRecoveryAt.delete(executionId);
            if (!this.#isFatal(err)) {
              if (codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
                // Transient isolate/DO memory pressure (ADR-0015/0021): defer with 250-1000 ms jitter without counting as a turn failure.
                const jitter = 250 + Math.floor(Math.random() * 750);
                this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`, [
                  this.clock.now() + jitter,
                  executionId,
                ]);
                this.#turnState.yielded.add(executionId);
              } else {
                this.#turnFailed(executionId, err);
              }
              this.syncAlarm();
              // The error is a result too: the caller must find the retry it scheduled.
              if (this.storage.flush) return this.#flushWrites().then(() => { throw err; });
            }
            throw this.#lost ? this.#lost.error : err;
          },
        )
        // After the retry bookkeeping: a blob-store read that fails here is the caller's error, not a failed turn.
        .then((state) => this.storage.flush ? this.#flushWrites().then(() => this.#hydrateState(state)) : this.#hydrateState(state));
    }, !!prepared);
  }

  // Alarm selection skips queued executions. Recheck a racing wake once the last turn leaves.
  #scheduleWakeup(executionId: string): void {
    if (this.#turnQueues.has(executionId)) this.#pendingWakeups.add(executionId);
    else this.syncAlarm();
  }

  /** Run `work` after everything already queued for the execution, and before anything queued later. */
  async #enqueue<T>(executionId: string, work: () => Promise<T>, immediate = false): Promise<T> {
    const previous = this.#turnQueues.get(executionId);
    // Publish ownership before entering a prepared turn. No microtask may
    // separate admission and dispatch. Other callers wait even on failure.
    const tail = Promise.withResolvers<void>();
    this.#turnQueues.set(executionId, tail.promise);
    try {
      if (previous || !immediate) await previous;
      return await work();
    } finally {
      tail.resolve();
      if (this.#turnQueues.get(executionId) === tail.promise) {
        this.#turnQueues.delete(executionId);
        // Until the queue drained this execution was excluded from deadline selection.
        for (const notify of this.#alarmWaiters) notify();
        if (this.#pendingWakeups.delete(executionId) && this.isOperational()) this.syncAlarm();
      }
    }
  }

  /**
   * What a cold start has to look at once, with nothing calling in: executions whose turn or rollback the eviction cut
   * off (not parked, not ended, no turn of this isolate running them), and blocked ones, because a cold start is the
   * one moment the loaded build can have changed. One whose turn threw is not here: it waits for its retry time.
   */
  #recoveryPlans(): string {
    return sha256HexSync(JSON.stringify([
      [...this.#byReplayHash].map(([key, workflow]) => [key, workflow.bundleHash]),
      [...this.#upgradeLenses.keys()],
    ]));
  }

  #interrupted(limit: number): { id: string; blocked: boolean }[] {
    if (this.#recoveryAfter === null) return [];
    if (this.#recoveryAfter === undefined) {
      // Cold eviction between pages must not starve IDs behind a blocked
      // prefix. Revisit that prefix when the available builds change.
      const saved = this.storage.kv.get(RECOVERY_CURSOR_KEY) as { plans: string; after: string } | undefined;
      this.#recoveryAfter = typeof saved?.after === "string" && saved.plans === this.#recoveryPlans() ? saved.after : "";
    }
    // READY and rolling-back roots are already in DUE_SQL. Only these cold-only
    // candidates need a cursor, since a missing plan can leave its ID blocked.
    return this.storage
      .all(
        `SELECT execution_id AS id, 1 AS blocked FROM _premier_executions` +
          ` WHERE status = 'BLOCKED' AND execution_id > ? AND retry_at_ms IS NULL` +
         ` UNION` +
         ` SELECT c.execution_id, 0 FROM _premier_compensations c INDEXED BY idx_comp_loser` +
          ` CROSS JOIN _premier_executions e ON e.execution_id = c.execution_id` +
          ` WHERE c.status = 'LOSER' AND c.execution_id > ? AND e.status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED') AND e.retry_at_ms IS NULL` +
         ` ORDER BY id LIMIT ?`,
        [this.#recoveryAfter, this.#loserAfter, limit],
      )
      .map((r) => ({ id: String(r.id), blocked: r.blocked === 1 }));
  }

  /**
   * Set the cell's one alarm to the earliest pending wake of any execution, or clear it when there is none. A Durable
   * Object has a single alarm and the last `setAlarm` wins, so this is the only place that sets it: it runs after every
   * turn, at the end of `alarm()` and at a cold start. Until the first alarm of a cold start, a cut-off turn is due now.
   * A blocked execution has no wake time: only a cold start looks at it again.
   */
  syncAlarm(): void {
    this.assertOperational();
    this.#writeNextAlarm();
  }

  /** Register on every cold start. Call syncAlarm after changing the service's persisted deadlines. */
  registerAlarmService(service: AlarmService): () => void {
    if (this.#alarmServices.has(service)) throw new Error("Alarm service already registered");
    const state = { retry: 0, wake: 0, failures: 0 };
    this.#alarmServices.set(service, state);
    if (this.isOperational()) this.syncAlarm();
    return () => {
      if (this.#alarmServices.get(service) === state) {
        this.#alarmServices.delete(service);
        if (this.isOperational()) this.syncAlarm();
      }
    };
  }

  #serviceDue(service: AlarmService, state: { retry: number; wake: number; failures: number }, now: number): number | null {
    if (state.wake) {
      if (state.wake <= now) state.wake = now + 30_000;
      return state.wake;
    }
    if (state.retry > now) return state.retry;
    try {
      const due = service.nextDueMs();
      if (due === null || (Number.isSafeInteger(due) && due >= 0)) {
        state.failures = 0;
        return due;
      }
    } catch (e) {
      if (isCrash(e)) throw e;
    }
    const delay = Math.min(300_000, 5000 * 2 ** Math.min(state.failures++, 6));
    console.error("Premier alarm service deadline unavailable, retrying in %d ms", delay);
    return state.retry = now + delay;
  }

  // Keep ordinary recovery independent of the undo table while no terminal work is old enough.
  // Once the first deadline arrives, only eligible rows can reschedule GC.
  #firstRetentionDeadline(): number | null {
    const oldest = this.storage.get(
      `SELECT MIN(updated_at_ms) AS t FROM _premier_executions e WHERE ${RETENTION_TERMINAL_SQL}`,
    )?.t;
    return oldest == null ? null : Number(oldest) + this.retentionMs + 1;
  }

  /** Use the fiber status index before joining the execution table on idle cells. */
  hasRunnableFibers(): boolean {
    return !!this.storage.get(RUNNABLE);
  }

  // A number means the next timed wait, null means idle. Unknown or live
  // sources require the ordinary scheduler, including detached effects.
  #simpleWake(finishing?: string, skipOpCheck = false): number | null | undefined {
    const active = this.#driver?.turnRecoveryAt;
    if (this.blobStore || this.#metering || this.#outboxDispatcher || this.#alarmServices.size ||
        (active?.size && !(active.size === 1 && finishing && active.has(finishing))) || this.#driver?.dispatchingCompensable?.size ||
        this.#limiters?.nextSoftFlushMs() != null || this.#alarmCooldownUntilMs) return;
    if (finishing) {
      if (this.retentionMs) return;
      if (!skipOpCheck) this.assertOperational();
      // A first completion without a startup scan can use the smaller
      // empty-cell probe. A RUNNING sibling may just be waiting for input.
      if (!this.#probedDeadlines && !this.storage.get(AFTER_TERMINAL)) return null;
    }
    // Reuse the same indexed check on startup, park and completion. An
    // untimed sibling alone must not force an extra alarm deletion commit.
    this.#probedDeadlines = true;
    const t = this.storage.get(SIMPLE_WAKE, [Number.MAX_SAFE_INTEGER, this.retentionMs])?.t;
    return t == null ? t : Number(t);
  }

  #writeNextAlarm(parked = false): void {
    if (parked || !this.#driver) {
      const at = this.#simpleWake();
      if (at !== undefined) return this.#publishAlarm(at);
    }
    const now = this.clock.now();
    // Only the earliest eligible row from each deadline index can set the alarm.
    // Keep filtering inside LIMIT so a retry still overrides its fiber's wake.
    const snapshot = this.storage.get(`SELECT` +
      ` (SELECT MIN(t) FROM (` +
        ` SELECT t FROM (${DUE_RETRY} ORDER BY t LIMIT 1)` +
        ` UNION ALL ${FIRST_WAKE}` +
        ` UNION ALL SELECT MIN(due_at_ms) FROM _premier_timers WHERE fired = 0)) AS timed,` +
      ` EXISTS (SELECT 1 FROM _premier_generations WHERE state = 'REAPING') AS reaping,` +
      ` ${FLOW_DEADLINES_SQL}`, [
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
      now,
    ]);
    const next = snapshot?.timed;
    const queueSize = this.#turnQueues.size;
    const hasReady = this.hasRunnableFibers() && this.storage
      .all(
        `SELECT f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL LIMIT ?`,
        [queueSize + 1],
      )
      .some((r) => !this.#turnQueues.has(String(r.id)));
    // A live turn can already have written a LOSER intent for a provider that is
    // still replying. Its recovery deadline below is authoritative. Check past
    // busy IDs without materializing an unbounded list of cold work.
    const probe = Math.min(RECOVERY_BATCH_SIZE, queueSize + this.#turnState.dispatchingCompensable.size + 1);
    const hasInterrupted = !hasReady && this.#interrupted(probe).some(row => {
      if (this.#turnQueues.has(row.id)) return false;
      // A losing branch can outlive its root turn. The dispatch entry lasts
      // until the provider returns, or disappears on the next cold start.
      if (!row.blocked) {
        for (const key of this.#turnState.dispatchingCompensable.keys()) {
          if (key.startsWith(row.id + "\0")) return false;
        }
      }
      return true;
    });
    let at: number | null = hasReady || hasInterrupted ? now : next == null ? null : Number(next);
    if (next != null && at !== null) at = Math.min(at, Number(next));
    if (this.retentionMs > 0) {
      let gcAt = this.#firstRetentionDeadline();
      if (gcAt !== null && gcAt <= now) {
        const oldest = this.storage.get(
          `SELECT MIN(updated_at_ms) AS t FROM _premier_executions e WHERE ${PRUNABLE_EXECUTION_SQL}`,
        )?.t;
        gcAt = oldest == null ? null : Number(oldest) + this.retentionMs + 1;
      }
      if (gcAt !== null) at = at === null ? gcAt : Math.min(at, gcAt);
    }
    if (this.blobStore) {
      const orphan = this.storage.get(
        `SELECT 1 AS found FROM _premier_blobs b WHERE NOT EXISTS (SELECT 1 FROM _premier_executions e WHERE e.execution_id = b.execution_id) LIMIT 1`,
      );
      if (orphan) {
        const reapAt = now + 60_000;
        at = at === null ? reapAt : Math.min(at, reapAt);
      }
      const nextBlobGc = this.storage.get(
        `SELECT MIN(gc_after) AS t FROM _premier_blob_refs WHERE state IN ('PENDING', 'DELETING') AND gc_after IS NOT NULL`,
      )?.t;
      if (nextBlobGc != null) {
        const gcAt = Number(nextBlobGc);
        at = at === null ? gcAt : Math.min(at, gcAt);
      }
    }
    for (const due of [snapshot?.reaping ? now : null, snapshot?.scheduled, snapshot?.lease, this.limiters.nextSoftFlushMs()]) {
      if (due != null) at = at === null ? Number(due) : Math.min(at, Number(due));
    }
    if (this.#outboxDispatcher) {
      const outboxDue = this.outbox.nextDueMs();
      if (outboxDue !== null) at = at === null ? outboxDue : Math.min(at, outboxDue);
    }
    const meterDue = this.#metering?.nextFlushDueMs() ?? null;
    for (const [service, state] of this.#alarmServices) {
      const due = this.#serviceDue(service, state, now);
      if (due !== null) at = at === null ? due : Math.min(at, due);
    }
    if (meterDue !== null) at = at === null ? meterDue : Math.min(at, meterDue);
    // The READY query excludes live turns. A concurrent turn finishing must not clear their
    // only recovery wake or slide it forward on every recalculation.
    // A race may finish while a losing provider still has a request in flight.
    // Advance an expired deadline only, so an active provider cannot cause an alarm spin.
    for (const pending of [this.#turnState.turnRecoveryAt, this.#turnState.dispatchingCompensable]) {
      for (const [key, deadline] of pending) {
        const wake = deadline > now ? deadline : now + 30_000;
        if (wake !== deadline) pending.set(key, wake);
        at = at === null ? wake : Math.min(at, wake);
      }
    }
    if (this.#alarmCooldownUntilMs > now && at !== null && at < this.#alarmCooldownUntilMs) {
      at = this.#alarmCooldownUntilMs;
    }
    this.#publishAlarm(at);
  }

  #noteAlarm(at: number | null): void {
    this.#lastAlarmAtMs = at;
    // An in-flight alarm may be sleeping on a provider with no previous deadline.
    for (const notify of this.#alarmWaiters) notify();
  }

  #publishAlarm(at: number | null): void {
    this.#noteAlarm(at);
    this.#storeAlarm(at);
  }

  #storeAlarm(at: number | null): void {
    if (at === null) this.storage.deleteAlarm?.();
    else this.storage.setAlarm(at);
  }

  async #flushAlarmWrites(): Promise<void> {
    try {
      await this.storage.flushAlarms?.();
      this.#alarmWriteFailed = false;
    } catch (err) {
      this.#alarmWriteFailed = true;
      throw err;
    }
  }

  /**
   * Resolves once every alarm write issued so far has reached the platform (a no-op on a synchronous storage), and every
   * commit too if the storage makes them durable later (ADR-0031). On such a storage the host awaits this after a
   * synchronous call (`startExecution`, `deliverEvent`, `dispatchEvent`, `requestCancel`, `getExecutionState` and the
   * like) before it tells anyone what that call returned.
   */
  async flushAlarms(): Promise<void> {
    await this.#flushAlarmWrites();
    await this.flushPendingDeletions();
    if (this.storage.flush) await this.#flushWrites();
  }

  /**
   * What the Durable Object's `alarm()` does: drive every execution whose wake or retry time has come, then re-arm.
   * Returns how many turns it drove. They run side by side, at most `maxConcurrentAlarmTurns` at once (each execution
   * still one turn at a time), so a slow step holds back only its own execution. One that throws does not stop the
   * others; `#turnFailed` says when it is tried again. One that yields at `maxStepsPerTurn` waits for the next alarm.
   */
  async alarm(): Promise<number> {
    this.assertOperational();
    const alarmStartNow = this.clock.now();
    this.#lastAlarmAtMs = null;
    // ADR-0015 §2.4: Alarm spin-loop cooldown guard.
    if (this.#alarmCooldownUntilMs > alarmStartNow) {
      this.syncAlarm();
      await this.flushAlarms();
      return 0;
    }
    // ADR-0023 (P1-3, P1-4): synchronously pump due schedules/debounce/throttle and reap expired leases BEFORE driveDue(),
    // so every launched workflow and woken fair-queue waiter runs side-by-side concurrently in the alarm's drive loop.
    const schedFired = this.schedules.pumpSchedules();
    const reaped = this.limiters.reapExpiredLeases();
    const flushedSoft = this.limiters.flushSoftRateLimits(false);

    const running = new Set<Promise<void>>();
    /** Yielded during this alarm: due again at once, but left to the next alarm so this one ends. */
    const deferred = new Set<string>();
    const failed = new Set<string>();
    const page = this.#interrupted(RECOVERY_BATCH_SIZE);
    const backlog = page.map(row => row.id);
    const recoveryPlans = page.length === RECOVERY_BATCH_SIZE ? this.#recoveryPlans() : null;
    /** Turns this alarm launched (already in `running`) or already waits on: one waiter per busy execution. */
    const mine = new Set<string>();
    let active = 0;
    let driven = schedFired + reaped.reapedPermits + reaped.expiredWaiters + flushedSoft;
    let progressed = driven;
    let crashed: unknown;
    const max = this.maxConcurrentAlarmTurns;
    // A deadline notification can arrive between queue cleanup and the alarm's
    // completion handler. Keep ownership through yield/crash bookkeeping.
    const candidate = (id: string): boolean => !mine.has(id) && !this.#turnQueues.has(id) && !deferred.has(id);
    // Limit executions, not fibers. A busy or deferred fan-out can otherwise
    // fill every slot with its timers and hide unrelated due executions.
    const dueRows = (bound: number, limit: number) =>
      this.storage.all(`SELECT MIN(t) AS t, id FROM (${DUE_SQL}) GROUP BY id ORDER BY t, id LIMIT ?`, [bound, bound, limit + this.#turnQueues.size + deferred.size + mine.size]);
    const launch = (id: string): void => {
      driven++;
      active++;
      mine.add(id);
      const turn: Promise<void> = this.driveTurn(id)
        .then(
          () => {
            progressed++;
            if (this.#turnState.yielded.delete(id)) deferred.add(id);
          },
          (err) => {
            if (this.#isFatal(err)) crashed ??= err;
            else if (codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
              // Defer ONLY this contended execution so smaller due executions can still run in this alarm tick.
              deferred.add(id);
            } else {
              // Exhausting the retry budget schedules rollback immediately. Allow
              // that turn, but bound failures even if retry bookkeeping itself broke.
              if (failed.has(id)) deferred.add(id);
              failed.add(id);
              console.error(`Premier alarm: execution "${id}" could not be driven`, err);
            }
          },
        )
        .finally(() => {
          active--;
          mine.delete(id);
          running.delete(turn);
        });
      running.add(turn);
    };
    const driveDue = (): void => {
      const now = this.clock.now();
      const rows = dueRows(now, Math.max(0, max - active));
      // Due, but a caller's turn has it: stay open until that turn ends, then look again. Returning now would re-arm to a time already past.
      for (const r of rows) {
        const id = String(r.id);
        const busy = this.#turnQueues.get(id);
        if (busy && !deferred.has(id) && !mine.has(id)) {
          mine.add(id);
          const wait: Promise<void> = busy.then(() => {
            mine.delete(id);
            running.delete(wait);
          });
          running.add(wait);
        }
      }
      for (const r of rows) if (active < max && candidate(String(r.id))) launch(String(r.id));
      // A cold start's cut-off turns, as many as there is room for; the rest wait for a turn to end.
      const waiting = backlog.splice(0).filter(candidate);
      while (waiting.length && active < max) launch(waiting.shift()!);
      backlog.push(...waiting);
    };
    // Give each due service one turn. Persist a recovery wake before permitting external I/O.
    for (const [service, state] of this.#alarmServices) {
      const due = this.#serviceDue(service, state, alarmStartNow);
      if (state.wake || due === null || due > alarmStartNow) continue;
      state.wake = alarmStartNow + 30_000;
      const turn = Promise.resolve().then(async () => {
        this.syncAlarm();
        await this.flushAlarms();
        this.assertOperational();
        const count = await service.pump();
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid work count");
        driven += count;
        progressed += count;
        state.retry = 0;
      }).catch(err => {
        if (isCrash(err) || this.#lost) crashed ??= err;
        else {
          state.retry = this.clock.now() + 5_000;
          console.error("Premier alarm service failed, retrying in 5s");
        }
      }).finally(() => {
        state.wake = 0;
        running.delete(turn);
      });
      running.add(turn);
    }
    // Run outbox dispatch INSIDE `running` so while a slow webhook is open, `while (running.size)` keeps driving
    // any workflows, schedules, or lease reaps that become due in the meantime (N2 + P1-4, zero unhandled rejections).
    if (this.#outboxDispatcher) {
      const send = this.#outboxDispatcher;
      // Checked per message: the pump reads whatever is committed by then, not what was durable when it was started.
      const dispatcher: OutboxDispatcher = this.storage.flush
        ? (item, signal) => this.#flushWrites().then(() => send(item, signal))
        : send;
      const outboxTurn: Promise<void> = this.outbox
        .pumpOutbox(dispatcher)
        .then(
          (ob) => {
            const moved = ob.delivered + ob.retried + ob.deadLettered;
            driven += moved;
            progressed += moved;
          },
          (err) => {
            if (isCrash(err) || this.#lost) crashed ??= err;
            else console.error("Premier alarm: outbox pump failed", err);
          },
        )
        .finally(() => {
          running.delete(outboxTurn);
        });
      running.add(outboxTurn);
    }
    driveDue();
    // The platform delivers no second alarm while this one is open. So while a slow step or webhook keeps it open,
    // whatever comes due meanwhile (executions, schedules, leases) is driven from here instead of waiting.
    while (running.size && !crashed) {
      const nowLoop = this.clock.now();
      const nextExec = dueRows(Number.MAX_SAFE_INTEGER, 1).find((r) => candidate(String(r.id)))?.t;
      const nextSched = this.schedules.nextDueMs();
      const nextLease = this.limiters.nextDueMs();
      let nextDue: number | null = nextExec != null && active < max ? Number(nextExec) : null;
      if (nextSched !== null) nextDue = nextDue === null ? nextSched : Math.min(nextDue, nextSched);
      if (nextLease !== null) nextDue = nextDue === null ? nextLease : Math.min(nextDue, nextLease);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const racers: Promise<void>[] = [...running];
      if (nextDue !== null) {
        racers.push(new Promise((wake) => (timer = setTimeout(wake, Math.min(Math.max(0, nextDue - nowLoop), 0x7fffffff)))));
      }
      let notify!: () => void;
      racers.push(new Promise<void>(resolve => { notify = resolve; }));
      this.#alarmWaiters.add(notify);
      try {
        await Promise.race(racers);
      } finally {
        this.#alarmWaiters.delete(notify);
        clearTimeout(timer);
      }
      if (!crashed) {
        const moreSched = this.schedules.pumpSchedules();
        const moreReap = this.limiters.reapExpiredLeases();
        const moreWork = moreSched + moreReap.reapedPermits + moreReap.expiredWaiters;
        driven += moreWork;
        progressed += moreWork;
        driveDue();
      }
    }
    if (crashed) throw crashed;
    // A failed tick retries the same page. Only advance after all its turns
    // settle. The final syncAlarm will arm another tick if a page remains.
    if (this.#recoveryAfter !== null) {
      const savedAfter = this.#recoveryAfter;
      for (const row of page) {
        if (row.blocked) this.#recoveryAfter = row.id;
        else this.#loserAfter = row.id;
      }
      // A full final page has no following alarm to clear a leftover cursor.
      if (recoveryPlans && this.#interrupted(1).length) {
        if (this.#recoveryAfter) this.storage.kv.put(RECOVERY_CURSOR_KEY, { plans: recoveryPlans, after: this.#recoveryAfter });
      } else {
        if (savedAfter) this.storage.kv.delete(RECOVERY_CURSOR_KEY);
        this.#recoveryAfter = null;
      }
    }
    // Persist sweep watermark in _premier_meta so cold-starting DOs still sweep expired inbox & idle GCRA buckets every 5m (P1-8).
    const sweepNow = this.clock.now();
    const metaSweep = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'last_flow_sweep_ms'`);
    const lastSweep = metaSweep ? Number(metaSweep.value) : this.#lastFlowSweepMs;
    if (!metaSweep) {
      this.storage.run(`INSERT OR IGNORE INTO _premier_meta (key, value) VALUES ('last_flow_sweep_ms', ?)`, [String(sweepNow)]);
    } else if (sweepNow - lastSweep >= 300_000) {
      this.#lastFlowSweepMs = sweepNow;
      this.storage.run(`UPDATE _premier_meta SET value = ? WHERE key = 'last_flow_sweep_ms'`, [String(sweepNow)]);
      this.outbox.pruneExpiredInbox(1000);
      this.limiters.sweepIdleRateLimits();
    }
    if (this.#metering) {
      const meterDue = this.#metering.nextFlushDueMs();
      if (meterDue !== null && this.clock.now() >= meterDue) {
        const flushed = this.#metering.flushToOutbox({
          enqueueOutbox: (topic, payload, idemKey) => {
            this.outbox.enqueueInTx(this.doId, {
              idempotencyKey: idemKey,
              targetKind: "event",
              targetRef: topic,
              payload,
            });
          },
        });
        if (flushed) {
          driven++;
          progressed++;
        }
      }
    }
    if (this.retentionMs > 0) {
      const now = this.clock.now();
      const due = this.#firstRetentionDeadline();
      if (due !== null && due <= now) this.pruneTerminalExecutions(now - this.retentionMs);
      else this.pruneChannelLog(now - this.retentionMs);
    }
    const reapRes = await this.reapGenerationsChunk(REAP_CHUNK_LIMIT);
    driven += reapRes.compactedGenerations > 0 ? reapRes.compactedGenerations : reapRes.deletedRows > 0 ? 1 : 0;
    progressed += reapRes.deletedRows + reapRes.compactedGenerations;
    if (this.blobStore) await this.#reapOrphanBlobs();

    // ADR-0015 §2.4: Track zero-progress alarms inside a 60s sliding window; trip exponential cooldown (1s..5m) if exceeded.
    const finishNow = this.clock.now();
    if (progressed === 0) {
      const times = this.#zeroProgressAlarmTimes;
      times.push(finishNow);
      const cutoff = finishNow - 60_000;
      while (times.length && times[0] < cutoff) {
        times.shift();
      }
      if (times.length > this.alarmSpinLimit) {
        const cooldownMs = Math.min(1_000 * 2 ** this.#alarmSpinStreak, 300_000);
        this.#alarmSpinStreak++;
        this.#alarmCooldownUntilMs = finishNow + cooldownMs;
        this.#emit("dead_letter", this.doId, {
          reason: "alarm_spin_loop",
          code: "PREMIER_E_CIRCUIT_BREAKER_ALARM_SPIN",
          status: "COOLDOWN",
        });
      }
    } else {
      this.#alarmSpinStreak = 0;
      this.#alarmCooldownUntilMs = 0;
    }

    this.syncAlarm();
    await this.flushAlarms();
    return driven;
  }

  /**
   * Alarm Pump P2 (ADR-0020 §2.4): incrementally chunk-delete `REAPING` generation rows (`LIMIT 500`/tick)
   * from `_premier_steps`, non-LOSER `_premier_compensations`, and ONLY `consumed = 1` `_premier_events`,
   * atomically decrementing `_premier_blob_refs`, emitting `premier.compacted`, and running incremental vacuum.
   */
  async reapGenerationsChunk(limit: number = REAP_CHUNK_LIMIT): Promise<{ deletedRows: number; compactedGenerations: number }> {
    this.assertOperational();
    const chunkCap = Math.max(1, Math.floor(limit));
    const reaping = this.storage.all(
      `SELECT execution_id, generation, archive_key, replay_key FROM _premier_generations WHERE state = 'REAPING' ORDER BY execution_id ASC, generation ASC LIMIT 16`,
    );
    if (reaping.length === 0) return { deletedRows: 0, compactedGenerations: 0 };

    let totalDeleted = 0;
    let compactedGenerations = 0;
    let remainingBudget = chunkCap;
    const now = this.clock.now();

    for (let i = 0; i < reaping.length && remainingBudget > 0; i++) {
      const row = reaping[i];
      const execId = String(row.execution_id);
      const gen = Number(row.generation);
      const archiveKey = row.archive_key != null ? String(row.archive_key) : null;
      const replayKey = row.replay_key != null ? String(row.replay_key) : null;
      let budget = remainingBudget;
      let deletedHere = 0;
      let finishedGen = false;
      const reapedCandidates = new Set<string>();
      const recordMaybeSpill = (blob: unknown): void => {
        if (blob && typeof blob === "object" && "length" in blob) {
          const key = extractSpilloverKey(blob as ArrayLike<number>, undefined);
          if (key) reapedCandidates.add(key);
        }
      };

      this.storage.transactionSync(() => {
        if (budget > 0) {
          const stepKeys = this.storage.all(
            `SELECT fiber_id, step_key, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND generation = ? LIMIT ?`,
            [execId, gen, budget],
          );
          for (let si = 0; si < stepKeys.length; si++) {
            recordMaybeSpill(stepKeys[si].result_cde);
            recordMaybeSpill(stepKeys[si].error_cde);
            this.storage.run(
              `DELETE FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [execId, String(stepKeys[si].fiber_id), String(stepKeys[si].step_key)],
            );
          }
          deletedHere += stepKeys.length;
          budget -= stepKeys.length;
        }
        if (budget > 0) {
          const compSeqs = this.storage.all(
            `SELECT comp_seq, args_cde, captures_cde FROM _premier_compensations WHERE execution_id = ? AND generation = ? AND status != 'LOSER' LIMIT ?`,
            [execId, gen, budget],
          );
          for (let ci = 0; ci < compSeqs.length; ci++) {
            recordMaybeSpill(compSeqs[ci].args_cde);
            recordMaybeSpill(compSeqs[ci].captures_cde);
            this.storage.run(`DELETE FROM _premier_compensations WHERE comp_seq = ?`, [Number(compSeqs[ci].comp_seq)]);
          }
          deletedHere += compSeqs.length;
          budget -= compSeqs.length;
        }
        if (budget > 0) {
          const evSeqs = this.storage.all(
            `SELECT event_seq, payload_cde FROM _premier_events WHERE execution_id = ? AND visible_gen <= ? AND consumed = 1 LIMIT ?`,
            [execId, gen, budget],
          );
          for (let ei = 0; ei < evSeqs.length; ei++) {
            recordMaybeSpill(evSeqs[ei].payload_cde);
            this.storage.run(`DELETE FROM _premier_events WHERE event_seq = ?`, [Number(evSeqs[ei].event_seq)]);
          }
          deletedHere += evSeqs.length;
          budget -= evSeqs.length;
        }

        const remSteps = this.storage.get(`SELECT 1 AS f FROM _premier_steps WHERE execution_id = ? AND generation = ? LIMIT 1`, [execId, gen]);
        const remComps = this.storage.get(
          `SELECT 1 AS f FROM _premier_compensations WHERE execution_id = ? AND generation = ? AND status != 'LOSER' LIMIT 1`,
          [execId, gen],
        );
        const remEvs = this.storage.get(
          `SELECT 1 AS f FROM _premier_events WHERE execution_id = ? AND visible_gen <= ? AND consumed = 1 LIMIT 1`,
          [execId, gen],
        );
        if (!remSteps && !remComps && !remEvs) {
          this.storage.run(
            `UPDATE _premier_generations SET state = 'ARCHIVED', reaped_at_ms = ? WHERE execution_id = ? AND generation = ? AND state = 'REAPING'`,
            [now, execId, gen],
          );
          finishedGen = true;
        }
      });

      totalDeleted += deletedHere;
      remainingBudget = Math.max(0, remainingBudget - deletedHere);
      if (deletedHere > 0) {
        await this.#collect(execId, reapedCandidates);
      }
      if (this.storage.flush) await this.#flushWrites();
      if (finishedGen) {
        compactedGenerations++;
        this.#emit("premier.compacted", execId, { generation: gen + 1, archiveKey, replayKey });
        if (this.#channelHub) {
          try {
            this.#channelHub.publish(
              `execution:${execId}`,
              { type: "premier.compacted", generation: gen + 1, archiveKey, replayKey },
            );
          } catch {}
        }
      }
    }

    if (totalDeleted > 0) {
      try {
        const fl = this.storage.get(`PRAGMA freelist_count`);
        const freelistCount = Number(fl?.freelist_count ?? 0);
        if (freelistCount > 512) {
          this.storage.exec(`PRAGMA incremental_vacuum(128)`);
        }
      } catch {
        // Cloudflare DO SQLite disables PRAGMA; ignore cleanly on workerd.
      }
    }

    return { deletedRows: totalDeleted, compactedGenerations };
  }

  /**
   * A turn threw something the runtime has no better answer to (storage refused a write, say). The alarm tries again
   * after a minute, then two, doubling up to an hour. The eighth failure in a row is the last: the execution rolls back
   * and ends FAILED with the error, and one whose rollback is what keeps failing ends FAILED as it stands.
   */
  #turnFailed(executionId: string, err: unknown): void {
    const now = this.clock.now();
    let deadLetter: RecordedError | undefined;
    this.storage.transactionSync(() => {
      const row = this.storage.get(
        `SELECT e.status, e.drive_failures AS n, e.retry_at_ms AS retry, f.status AS fiber FROM _premier_executions e JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root' WHERE e.execution_id = ?`,
        [executionId],
      );
      if (row?.status !== "RUNNING") return;
      // A caller that drives again before the retry time gets its error, but only the scheduled attempts count.
      if (row.retry != null && Number(row.retry) > now) return;
      const n = Number(row.n) + 1;
      if (n < MAX_TURN_ATTEMPTS) {
        this.storage.run(`UPDATE _premier_executions SET drive_failures = ?, retry_at_ms = ? WHERE execution_id = ?`, [
          n,
          now + Math.min(60_000 * 2 ** (n - 1), 3_600_000),
          executionId,
        ]);
        return;
      }
      const cause = recordableError(err, (s) => this.#scrub(s));
      const recorded: RecordedError = {
        name: "TurnError",
        code: "PREMIER_E_TURN_FAILED",
        message: `PREMIER_E_TURN_FAILED: execution "${executionId}" could not be driven after ${n} attempts: ${cause.message}`,
        cause,
      };
      deadLetter = recorded;
      if (row.fiber === "COMPENSATING") {
        this.storage.run(`UPDATE _premier_executions SET status = 'FAILED', error_cde = ?, drive_failures = 0, retry_at_ms = NULL, updated_at_ms = ? WHERE execution_id = ?`, [
          encodeSafe(recorded),
          now,
          executionId,
        ]);
        this.storage.run(`UPDATE _premier_fibers SET status = 'FAILED', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
        this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
        this.#turnState.execReplayRecorders.delete(executionId);
        return;
      }
      startRollback(this, this.#host, executionId, failedWith(recorded));
      // The rollback gets its own count, and its first turn is due now.
      this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = ? WHERE execution_id = ?`, [now, executionId]);
    });
    if (deadLetter) {
      this.#emit("dead_letter", executionId, { reason: "turn_attempts_exhausted", code: deadLetter.code, error: { name: deadLetter.name, message: deadLetter.message, code: deadLetter.code } });
    }
  }

  #block(executionId: string, name: string, code: string, message: string): void {
    this.storage.run(`UPDATE _premier_executions SET status = 'BLOCKED', error_cde = ? WHERE execution_id = ?`, [
      encodeSafe({ name, message: `${code}: ${message}`, code } satisfies RecordedError),
      executionId,
    ]);
    this.#emit("blocked", executionId, { status: "BLOCKED", code, error: { name, message, code } });
  }

  /**
   * Deploy safety. What an execution stored (its frame, step rows and compensation rows) can only be read by a build
   * with the replay hash of the build that wrote it. On any other build nothing of the workflow runs and none of
   * that changes: the execution is BLOCKED with PREMIER_E_VERSION_MISMATCH until a turn finds a matching build loaded.
   */
  #frameLayoutMatches(executionId: string, exec: Record<string, unknown>, wf: CompiledWorkflow): boolean {
    const loaded = replayHashOf(wf);
    // A row written before the hash was recorded has nothing to compare with: it is allowed, and this build becomes its build.
    const stored = exec.replay_plan_hash ?? loaded;
    if (stored === loaded) {
      if (exec.replay_plan_hash == null || exec.status === "BLOCKED") {
        this.storage.transactionSync(() => {
          this.storage.run(`UPDATE _premier_executions SET replay_plan_hash = ?, status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [loaded, executionId]);
        });
      }
      return true;
    }
    this.#block(
      executionId,
      "VersionMismatchError",
      "PREMIER_E_VERSION_MISMATCH",
      `execution "${executionId}" of "${wf.name}" paused. Load replay hash ${String(stored)} to resume (loaded ${loaded}).`,
    );
    return false;
  }

  /** Commit the prepared checkpoint unless cancellation won during storage. */
  #resume(executionId: string, slotsBlob: Uint8Array): boolean {
    return changed(this.storage, RESUME_ROOT, [null, null, slotsBlob, executionId]);
  }

  /** Puts a wait's resume value into the frame and stores (spills) the frame `#resume` then commits. */
  #resumeBlob(executionId: string, frame: CompiledFrame, value: unknown): Promise<Uint8Array> {
    if (frame.$resSlot) {
      frame.s[frame.$resSlot] = value;
      frame.$resSlot = null;
    }
    return this.#store(executionId, frame.s, "checkpoint");
  }

  async #saveCall(executionId: string, frame: CompiledFrame): Promise<void> {
    const slots = await this.#store(executionId, frame.s, "checkpoint");
    const pending = await this.#encodePendingComp(executionId, frame.$comp);
    const unwind = frame.$unwind ? encodeSafe(frame.$unwind) : null;
    this.storage.transactionSync(() => {
      if (isCancellingExecution(this.storage, executionId)) return;
      this.storage.run(
        `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, pending_comp = ?, unwind_cde = ?, slots_cde = ?, wait_kind = NULL, wait_label = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [frame.$pc, frame.$loop, frame.$rng, pending, unwind, slots, executionId],
      );
    });
  }

  async #returnCall(executionId: string, frame: CompiledFrame, value: unknown): Promise<void> {
    restoreCaller(frame);
    if (frame.$resSlot) frame.s[frame.$resSlot] = value;
    await this.#saveCall(executionId, frame);
  }

  /**
   * A turn. State or a return value that no checkpoint can hold would fail every later turn the same way, so it ends
   * the execution instead: whatever the failed write was part of is rolled back with it, and the rollback runs.
   */
  async #driveTurn(executionId: string, info: TurnInfo, signal: AbortSignal): Promise<StoredSnapshot | null> {
    while (true) {
      try {
        return await this.#turn(executionId, info, signal);
      } catch (err) {
        if (!isUnstorableError(err)) throw err;
        const fib = this.storage.get(
          `SELECT f.status FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root' AND e.status = 'RUNNING'`,
          [executionId],
        );
        // A rollback that cannot read what it stored is not started over: `#turnFailed` bounds it.
        if (!fib || fib.status === "COMPENSATING") throw err;
        const message =
          err.code === "PREMIER_E301"
            ? this.#scrub(err.message)
            : `${err.code}: execution "${executionId}" holds state or returns a value that cannot be checkpointed: ${err.message}`;
        startRollback(this, this.#host, executionId, failedWith({ name: err.name || "CdeError", code: err.code, message }));
      }
    }
  }

  // The provider has already returned. Keep its receipt when a checkpoint
  // statement aborts, but never publish a checkpoint before the outer commit.
  #commitCheckpoint<T>(receipt: (() => void) | undefined, checkpoint: () => T): T {
    if (!receipt) return this.storage.transactionSync(checkpoint);
    const outcome = this.storage.transactionSync(() => {
      receipt();
      try {
        return { value: this.storage.transactionSync(checkpoint) };
      } catch (error) {
        return { error };
      }
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }

  #writeRootFrame(executionId: string, frame: CompiledFrame, comp: string | null, blob: Uint8Array, retry?: string): void {
    // Child deletion and the parent checkpoint must survive or roll back together.
    this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
    this.storage.run(
      `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = ?, wait_label = ?, pending_comp = CASE WHEN status = 'CANCELLING' THEN pending_comp ELSE ? END, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [frame.$pc, frame.$loop, frame.$rng, retry ? "Retry" : null, retry ?? null, comp, blob, executionId],
    );
  }

  #finishRoot(executionId: string, frame: CompiledFrame, resultBlob: Uint8Array, slotsBlob: Uint8Array, info: TurnInfo, receipt?: () => void, skipOpCheck = false): StoredSnapshot | undefined {
    let alarm: number | null | undefined;
    const completed = this.#commitCheckpoint(receipt, () => {
      const root = changed(this.storage,
        FINISH_ROOT,
        [frame.$pc, frame.$loop, frame.$rng, slotsBlob, executionId],
      );
      if (!root) return;
      const saved = this.storage.get(
        FINISH_EXECUTION,
        [resultBlob, this.clock.now(), executionId],
      );
      if (!saved) throw new Error("Missing execution while committing root");
      // Replace the recovery wake with the live deadline in the same commit.
      // Publish it to this isolate only after the transaction succeeds.
      if (this.storage.transactionalAlarms && !this.onLifecycleEvent) {
        alarm = this.#simpleWake(executionId, skipOpCheck);
        if (alarm !== undefined) this.#storeAlarm(alarm);
      }
      return { ...saved, pc: frame.$pc, wait_kind: null, wake_at_ms: null, result_cde: resultBlob };
    });
    if (!completed) return;
    if (alarm !== undefined) {
      this.#turnState.turnRecoveryAt.delete(executionId);
      this.#noteAlarm(alarm);
      info.alarmReconciled = true;
    }
    this.#turnState.execReplayRecorders.delete(executionId);
    return this.#snapshotFromRow(executionId, completed);
  }

  async #turn(executionId: string, info: TurnInfo, signal: AbortSignal): Promise<StoredSnapshot | null> {
    // A turn cut off between a block and its flush leaves nothing behind: that block runs again from its checkpoint.
    this.#turnState.deferredRollbacks.delete(executionId);
    const turnSecrets = new Set<string>();
    this.#turnState.turnSecrets.set(executionId, turnSecrets);
    try {
    let firstPass = !info.wakeCharged;
    let stepsInTurn = 0;
    let asked = false;
    while (true) {
      // What runs after a cancellation is cleanup. It gets a signal of its own, which only `abandon` still aborts.
      if (signal.aborted && !this.#lost) {
        const cleanup = new AbortController();
        this.#turnState.turnAborts.set(executionId, cleanup);
        signal = cleanup.signal;
      }
      // Every pass of this loop starts from what is stored, so the turn can stop at any pass: past the cap it yields
      // and the execution is due again at once, leaving the isolate to other executions and other alarms.
      let exec: Record<string, unknown> | undefined;
      let fib: Record<string, unknown> | undefined;
      const prepared = info.prepared;
      info.prepared = undefined;
      if (prepared) {
        exec = prepared.row;
        fib = { pc: exec.pc, loop_iter: exec.loop_iter, rng_seq: exec.rng_seq, slots_cde: exec.slots_cde, status: "READY" };
        firstPass = false;
      } else this.storage.transactionSync(() => {
        // Count a wake exactly once, reading that same version of the row.
        exec = firstPass
          ? this.storage.get(
              `UPDATE _premier_executions SET wake_count = wake_count + 1, bill_turns_delta = bill_turns_delta + 1, updated_at_ms = ? WHERE execution_id = ? RETURNING *`,
              [this.clock.now(), executionId],
            )
          : this.storage.get(SELECT_EXECUTION, [executionId]);
        firstPass = false;
        fib = this.storage.get(SELECT_ROOT, [executionId]);
      });
      if (info.begin) {
        const begin = info.begin;
        info.begin = undefined;
        begin(exec?.status);
      }
      if (!exec || !fib || TERMINAL.has(String(exec.status))) {
        // A race loser that committed after its run ended, and that a crash kept from being undone: undo it now if its build matches.
        const done = exec ? this.#workflowFor(exec) : undefined;
        if (done && exec && replayHashOf(done) === (exec.replay_plan_hash ?? replayHashOf(done))) {
          await runCompensations(this, this.#host, executionId, done, `status = 'LOSER'`, [], new Set());
        }
        return this.#readSnapshot(executionId);
      }
      this.#rememberTurn(executionId, exec);
      // Checked after the terminal statuses, so an execution that just ended is never marked as yielded.
      if (++stepsInTurn > this.maxStepsPerTurn) {
        this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`, [this.clock.now(), executionId]);
        info.yielded = true;
        return this.#readSnapshot(executionId);
      }
      const root = this.#workflowFor(exec);
      if (!root) {
        // Like a build that cannot read the frame: nothing runs, and a build that has the workflow again carries on.
        this.#block(
          executionId,
          "WorkflowNotRegisteredError",
          "PREMIER_E_WORKFLOW_NOT_REGISTERED",
          `execution "${executionId}" paused. Register workflow "${String(exec.durable_name)}" to resume.`,
        );
        return this.#readSnapshot(executionId);
      }
      let wf: CompiledWorkflow = root;
      const upgradeStatus = exec.replay_plan_hash === replayHashOf(wf) ? "matched"
        : await this.#tryUpgradeFrame(executionId, exec, fib, wf);
      if (upgradeStatus === "upgraded") {
        stepsInTurn--;
        continue;
      }
      if (upgradeStatus === "failed") return this.#readSnapshot(executionId);
      if (!this.#frameLayoutMatches(executionId, exec, wf)) return this.#readSnapshot(executionId);

      // Before the frame is read: a rollback needs only the compensation rows, and it is what a frame that cannot be read ends in.
      if (fib.status === "COMPENSATING") {
        if (exec.retry_at_ms != null && Number(exec.retry_at_ms) > this.clock.now()) {
          info.keepRetryAt = true;
          return this.#readSnapshot(executionId);
        }
        const backedOff = await rollback(this, this.#host, executionId, wf, decodeSafe(fib.unwind_cde as ArrayLike<number>) as Unwind);
        if (backedOff) {
          info.keepRetryAt = true;
          return this.#readSnapshot(executionId);
        }
        continue;
      }

      // ADR-0021 §2.2: fail-closed jurisdiction enforcement on resume too (prevents resuming an EU execution on a global cell).
      if (exec.jurisdiction != null && normalizeJurisdiction(String(exec.jurisdiction)) !== this.jurisdiction) {
        this.#block(
          executionId,
          "JurisdictionMismatchError",
          "PREMIER_E_JURISDICTION_MISMATCH",
          `execution "${executionId}" belongs to jurisdiction "${String(exec.jurisdiction)}", which does not match this cell's jurisdiction "${this.jurisdiction}"`,
        );
        return this.#readSnapshot(executionId);
      }

      // A detached loser can outlive its winner's turn. Its rollback must not depend
      // on an unrelated event ever arriving for the waiting root.
      if (!prepared && stepsInTurn === 1 && this.storage.get(HAS_LOSER, [executionId])) {
        await runCompensations(this, this.#host, executionId, wf, "status = 'LOSER'", [], new Set());
      }

      // ADR-0015 §2.4: Execution generation duration circuit breaker (reset by continueAsNew for eternal actors).
      const genStartedAt = Number(exec.generation_started_at_ms ?? exec.created_at_ms);
      if (
        Number.isFinite(this.maxExecutionDurationMs) &&
        fib.status !== "CANCELLING" &&
        fib.pending_comp !== "CANCEL" &&
        this.clock.now() - genStartedAt > this.maxExecutionDurationMs &&
        // What a crash cut off is settled first: only its answer tells what the rollback has to undo.
        !findCutOffFibers(this, this.#host, executionId, "root").length
      ) {
        const recorded: RecordedError = {
          name: "CircuitBreakerError",
          code: "PREMIER_E_CIRCUIT_BREAKER_DURATION",
          message: `PREMIER_E_CIRCUIT_BREAKER_DURATION: execution "${executionId}" exceeded maxExecutionDurationMs (${this.maxExecutionDurationMs}ms)`,
        };
        this.storage.transactionSync(() => startRollback(this, this.#host, executionId, failedWith(recorded)));
        this.#emit("dead_letter", executionId, { reason: "circuit_breaker_duration", code: recorded.code, error: recorded });
        continue;
      }

      const reads = frameReads(executionId, this.instanceEpoch);
      try {
      // Unflagged inline frames already contain the complete CDE envelope.
      // Reserve the same bytes as hydration and keep the lease until turn exit.
      const bytes = fib.slots_cde as ArrayLike<number>;
      const { raw: slotsRaw, release } = bytes instanceof Uint8Array && bytes[3] === 0
        ? { raw: bytes, release: this.#acquireMemoryLease(executionId, bytes.byteLength) }
        : await this.#hydrate(executionId, bytes);
      rtIdxPush(reads.releases, release);
      const slots = prepared?.slots ?? decForCell(this, slotsRaw) as Record<string, unknown>;
      const pendingCompRaw = fib.pending_comp == null ? null
        : await frameReadsALS.run(reads, () => this.#decodePendingComp(executionId, fib!.pending_comp));
      const frame: CompiledFrame = {
        $pc: Number(fib.pc),
        $loop: Number(fib.loop_iter),
        $rng: Number(fib.rng_seq),
        $resSlot: (fib.res_slot as string | null) ?? null,
        $comp: pendingCompRaw,
        s: slots,
      };
      if (root.functions?.length) {
        frame.$root = root;
        wf = activeFunction(frame);
      }

      const activeGen = Number(exec.active_generation);
      // Restore durable `t: 5` continueAsNew unwind guard across eviction/park/resume (ADR-0020 §2.1).
      if (frame.$comp?.t === 5) {
        this.#turnState.continueAsNewUnwind.add(executionId);
      } else {
        this.#turnState.continueAsNewUnwind.delete(executionId);
      }

      // Every unwind move is written to storage and the loop carries on from there, so an eviction resumes it.
      const cancelling = fib.status === "CANCELLING" || fib.pending_comp === "CANCEL";
      const standsThere = fib.wait_kind === "Sleep" || fib.wait_kind === "WaitEvent";
      // A crash can have cut off what a cancel would have found in flight, and the provider may have done it. So the
      // operation is entered once more, as one that is over: it asks again for what has an undo and starts nothing.
      const cutOff = fib.status === "CANCELLING" && !asked && !standsThere ? findCutOffFibers(this, this.#host, executionId, "root") : [];
      if (cutOff.length) {
        asked = true;
        signal = AbortSignal.abort(new Error("Cancelled"));
      } else if (cancelling) {
        if (root.functions) {
          const cleanup = await frameReadsALS.run(reads, () => drainCalls(this, this.#host, executionId, root, activeGen, "root."));
          if (cleanup) {
            this.storage.run("UPDATE _premier_fibers SET status='WAITING', wake_at_ms=? WHERE execution_id=? AND fiber_id='root'",
              [cleanup.wakeAtMs ?? null, executionId]);
            return this.#readSnapshot(executionId);
          }
        }
        // ADR-0014: clear any cancelled/parked child fibers before unwinding so timers and spilled waitEvent blobs are released.
        this.storage.transactionSync(() => {
          this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
        });
        // Only a sleep or an event wait stores the frame where the workflow stands. Otherwise the frame is the last
        // checkpoint and a step after it may have run (it is in backoff, or its turn was cut): advance a copy to that
        // operation, and adopt it unless it is in the `finally` of a block the stored frame is in: that one runs whole.
        if (!standsThere) {
          const ahead: CompiledFrame = { ...frame, s: decForCell(this, slotsRaw) as Record<string, unknown> };
          try {
            this.#runInTurnToken(executionId, () => wf.step(ahead, this.#makeDurableCtx(executionId, ahead, activeGen), undefined, false));
          } catch {
            // the cancellation outranks what the workflow threw on the way
          }
          await flushDeferredRollbacks(this, this.#host, executionId);
          if (!entersFinally(wf, frame.$pc, ahead.$pc)) Object.assign(frame, ahead);
        }
        await unwind(this, this.#host, executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        continue;
      }

      // A wait ends in one transaction that also stores what the workflow resumes with, so the frame in
      // storage is always enough to continue from. A WaitEvent fiber is READY once deliverEvent woke it.
      if (fib.wait_kind === "WaitEvent") {
        const eventName = String(fib.wait_event);
        const capLocked = fib.wait_event_token_hash != null;
        // A capability-gated WaitEvent fiber MUST NOT consume any event until its own evt_cap_ token has been verified & cleared!
        const peek = capLocked ? undefined : nextEvent(this, this.#host, executionId, eventName, activeGen, "root", reads);
        if (!peek) {
          if (isCancellingExecution(this.storage, executionId)) continue;
          if (fib.wake_at_ms == null || this.clock.now() < Number(fib.wake_at_ms)) return this.#readSnapshot(executionId);
          // Clear any stale capability hash on timeout so a subsequent waitEvent after catch{} is not locked!
          this.storage.run(
            `UPDATE _premier_fibers SET wait_event_token_hash = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
            [executionId],
          );
          const err = Object.assign(new Error(`Timeout waiting for event "${eventName}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: err });
          continue;
        }
        const resumed = await this.#resumeBlob(executionId, frame, peek.payload);
        const consumed = this.storage.transactionSync(() => {
          if (!this.#resume(executionId, resumed)) return false;
          consumeEvent(this, peek.eventSeq);
          return true;
        });
        if (!consumed) continue;
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      } else if (fib.status === "WAITING" && fib.wait_kind === "Join") {
        // ADR-0014: parent parked in a combinator join (all/allSettled/race/any/map/retry). Wake when any child timer/retry
        // is due or any waiting child fiber has a matching unconsumed event; keep wait_kind='Join' until writeFrame/#unwind so
        // both alarm and deliverEvent wake paths behave identically and circuit breakers never double-count across a crash.
        const wakeAt = fib.wake_at_ms != null ? Number(fib.wake_at_ms) : null;
        if (!hasDueChild(this, executionId, activeGen, wakeAt)) return this.#readSnapshot(executionId);
        if (!this.storage.get(
          `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status != 'CANCELLING' AND pending_comp IS NOT 'CANCEL' RETURNING pc`, [executionId],
        )) continue;
      } else if (fib.status === "WAITING") {
        // Sleep, or the backoff before a step's next attempt.
        if (fib.wake_at_ms != null && this.clock.now() < Number(fib.wake_at_ms)) return this.#readSnapshot(executionId);
        const resumed = await this.#resumeBlob(executionId, frame, undefined);
        if (!this.#resume(executionId, resumed)) continue;
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      }

      let outcome: ReturnType<CompiledWorkflow["step"]>;
      const createdOps: DurableOp[] = [];
      const prevTracker = this.#opTracker;
      this.#opTracker = createdOps;
      try {
        // Bind the proof to the exact function we invoke. A host may have
        // decorated the switch or retained a descriptor from an older build.
        const step = prepared?.slots && wf.ordinaryTailV1 && (prepared.stepFn ?? wf.step);
        if (step && wf.ordinaryTailV1!(step, frame.$pc)) {
          outcome = Reflect.apply(step, wf, [frame, DIRECT_STEP, undefined, false]);
          prepared.unchanged = true;
        } else {
          const ctx = this.#makeDurableCtx(executionId, frame, activeGen);
          outcome = this.#runInTurnToken(executionId, () => step
            ? Reflect.apply(step, wf, [frame, ctx, undefined, false])
            : wf.step(frame, ctx, undefined, false));
        }
      } catch (err) {
        this.#opTracker = prevTracker;
        const skipFinally = Boolean(
          err &&
            typeof err === "object" &&
            ((err as { $skipFinallyForContinueAsNew?: unknown }).$skipFinallyForContinueAsNew === true ||
              (err as { code?: unknown }).code === "PREMIER_E_PENDING_COMPENSATIONS"),
        );
        if (skipFinally) {
          this.#turnState.continueAsNewUnwind.delete(executionId);
          frame.$comp = null;
        }
        await flushDeferredRollbacks(this, this.#host, executionId);
        await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: err }, false, skipFinally);
        continue;
      } finally {
        this.#opTracker = prevTracker;
      }
      if (this.#turnState.deferredRollbacks.has(executionId)) await flushDeferredRollbacks(this, this.#host, executionId);
      if (createdOps.length > 0) {
        const dropped = findDroppedOp(createdOps, outcome.kind === "SUSPEND" ? outcome.op : undefined);
        if (dropped) {
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: dropped });
          continue;
        }
      }

      // The finally block an unwind was waiting for has ended (a cancellation is not stopped by a `return` in it either).
      const pending = pendingUnwind(wf, fib.unwind_cde, frame.$pc);
      if (pending && (outcome.kind === "END_FINALLY" || (outcome.kind === "RETURN" && pending.t === 4))) {
        await unwind(this, this.#host, executionId, wf, frame, pending);
        continue;
      }

      if (outcome.kind === "END_FINALLY") {
        const comp = frame.$comp;
        frame.$comp = null;
        const table = wf.exTable ?? [];
        const currentRegion = table.find((r) => r.finally_pc !== null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc);

        if (comp && (comp.t === 1 || (comp.t === 2 && typeof comp.target === "number"))) {
          const pc = frame.$pc;
          const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
          const targetIn = (r: CompiledExRegion, target: number): boolean =>
            (target >= r.try_start_pc && target <= r.try_end_pc) ||
            (r.catch_pc != null && r.catch_end_pc != null && target >= r.catch_pc && target <= r.catch_end_pc);
          let outerRegion: CompiledExRegion | undefined;
          for (const r of table) {
            if (r === currentRegion || r.finally_pc == null) continue;
            if (pc >= r.finally_pc && pc < r.after_finally_pc) continue;
            if (!within(r.try_start_pc, r.try_end_pc) && !within(r.catch_pc, r.catch_end_pc)) continue;
            if (comp.t === 2 && typeof comp.target === "number" && targetIn(r, comp.target)) continue;
            if (!outerRegion || r.after_finally_pc - r.try_start_pc < outerRegion.after_finally_pc - outerRegion.try_start_pc) {
              outerRegion = r;
            }
          }
          if (outerRegion && outerRegion.finally_pc != null) {
            if (outerRegion.finally_live) {
              for (const slot of Object.keys(frame.s)) if (slot !== CALLERS && !outerRegion.finally_live.includes(slot)) delete frame.s[slot];
            }
            frame.$comp = comp;
            frame.$pc = outerRegion.finally_pc;
            const compEncoded = await this.#encodePendingComp(executionId, comp, true);
            const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
            this.storage.transactionSync(() => {
              if (isCancellingExecution(this.storage, executionId)) return;
              this.storage.run(
                `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                [frame.$pc, frame.$loop, frame.$rng, compEncoded, slotsBlob, executionId],
              );
            });
            continue;
          }
        }

        if (comp && comp.t === 1) {
          if (callers(frame)) {
            await this.#returnCall(executionId, frame, comp.v);
            continue;
          }
          // Pending `return v` from inside try/catch completes now after all enclosing finally blocks!
          const resultBlob = await this.#store(executionId, comp.v, "workflow return", true);
          const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
          const completed = this.#finishRoot(executionId, frame, resultBlob, slotsBlob, info);
          if (!completed) continue;
          return completed;
        }
        if (comp && comp.t === 2 && typeof comp.target === "number") {
          frame.$pc = comp.target;
        } else if (currentRegion) {
          frame.$pc = currentRegion.after_finally_pc;
        }
        // Preserve `t: 5` continueAsNew unwind marker if `frame.$pc` is STILL inside an outer `finally` block!
        const stillInOuterFinally =
          comp?.t === 5 &&
          table.some(
            (r) => r !== currentRegion && r.finally_pc != null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc,
          );
        let nextPendingComp: string | null = null;
        if (stillInOuterFinally) {
          frame.$comp = { t: 5 };
          nextPendingComp = await this.#encodePendingComp(executionId, { t: 5 }, true);
        } else if (comp?.t === 5) {
          this.#turnState.continueAsNewUnwind.delete(executionId);
        }
        const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
        this.storage.transactionSync(() => {
          if (isCancellingExecution(this.storage, executionId)) return;
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, nextPendingComp, slotsBlob, executionId],
          );
        });
        continue;
      }

      const handleSpillBreaker = async (err: unknown): Promise<boolean> => {
        const c = codeOf(err);
        if (c === "PREMIER_E_CIRCUIT_BREAKER_SPILL") {
          const breaker = err as Error & { code: string };
          this.#emit("dead_letter", executionId, {
            reason: "circuit_breaker_spill",
            code: breaker.code,
            error: { name: breaker.name, message: breaker.message, code: breaker.code },
          });
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: breaker });
          return true;
        }
        return false;
      };

      if (outcome.kind === "RETURN") {
        if (callers(frame)) {
          await this.#returnCall(executionId, frame, outcome.value);
          continue;
        }
        let resultBlob: Uint8Array;
        let slotsBlob: Uint8Array;
        try {
          resultBlob = await this.#store(executionId, outcome.value, "workflow return");
          slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
        } catch (err) {
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        const completed = this.#finishRoot(executionId, frame, resultBlob, slotsBlob, info);
        if (!completed) continue;
        return completed;
      }

      if (outcome.kind === "CONTINUE_AS_NEW") {
        if (callers(frame)) {
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: new IllegalStateError("continueAsNew requires the root frame") });
          continue;
        }
        let canRes: { ok: true } | { ok: false; error: Error };
        try {
          canRes = await this.#continueAsNew(executionId, wf, frame, activeGen, outcome.input, outcome.opts);
        } catch (err) {
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        if (!canRes.ok) {
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: canRes.error });
        }
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        // The recovery clock and alarm can reenter after the frame was loaded.
        if (prepared && prepared.cancel !== lastCancel && !this.#currentIntent(executionId, prepared)) {
          stepsInTurn--;
          continue;
        }
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        // Not the operation that was cut off: the next pass cancels.
        if (cutOff.length && !cutOff.some((f) => op.kind === "step" ? f === "root" : f.startsWith(`root.${op.kind}`))) continue;
        // ADR-0015 §2.4: Per-execution total steps & consecutive identical step-label spin-loop circuit breakers.
        // Skip re-counting when re-entering an already-running step on retry backoff or a parked combinator join!
        // A hook or process exit may interrupt a step after the charge but
        // before the next frame. A repeated label alone is not a receipt.
        const label = (op.payload as { label?: string } | null)?.label;
        const isRetryReentry = !!prepared || cutOff.length > 0 || fib.wait_kind === "Retry" || fib.wait_kind === "Join" ||
          (stepsInTurn === 1 && op.kind === "step" && label && exec.last_step_label === "step:" + label &&
            this.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id='root' AND step_key=?",
              [executionId, deterministicStepKey(executionId, activeGen, "root", frame.$pc, frame.$loop, label)]));
        let charge: unknown[] | undefined;
        if (!isRetryReentry) {
          const plan = stepCharge(this, this.#host, executionId, exec, op);
          if (plan instanceof Error) {
            await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: plan });
            continue;
          }
          if (plan) {
            // Simple root steps can persist the validated counters with the
            // RUNNING intent. Keep pre-dispatch hooks and custom options eager.
            const p = op.payload as Record<string, unknown>;
            if (op.kind === "step" && !p.compensate && !p.retry && !p.idempotent && !this.hasStepHooks()) charge = plan;
            else this.storage.run(CHARGE_STEP, plan);
          }
        }
        let suspendResult: OpResult;
        try {
          if (op.kind === "call") {
            const { label, args } = op.payload as { label: string; args: unknown[] };
            const helper = root.functions?.find(f => f.name === label);
            const stack = callers(frame) ?? [];
            if (!helper || stack.length >= 63) {
              const error = !helper ? new PremierUncompiledFrameError("Unknown durable function")
                : coded("PREMIER_E_STACK_DEPTH", "Durable call stack exceeds 64 frames");
              await unwind(this, this.#host, executionId, wf, frame, { t: 2, error });
              continue;
            }
            const { [CALLERS]: _old, ...locals } = frame.s;
            const next = Object.fromEntries(helper.argumentSlots.map((slot, i) => [slot, args[i]]));
            next[CALLERS] = [...stack, {
              callee: label, pc: frame.$pc, result: frame.$resSlot, slots: locals,
              completion: frame.$comp ?? null, unwind: pendingUnwind(wf, fib.unwind_cde, frame.$pc),
            } satisfies Caller];
            await this.#saveCall(executionId, {
              $pc: 0, $loop: frame.$loop + 1, $rng: frame.$rng, $resSlot: null, $comp: null, s: next,
            });
            continue;
          }
          const batch = (!!prepared || !!charge) && this.storage.nestedSavepoints && fib.status === "READY" && !fib.wait_kind &&
            !frame.$comp && !frame.$unwind && !wf.functions?.length && !callers(frame) &&
            !this.blobStore && !this.compressCheckpoints && !this.onLifecycleEvent &&
            !this.#capabilityInterceptor && !this.#replayRecorder;
          suspendResult = await frameReadsALS.run(reads, () => handleSuspendOp(this, this.#host, executionId, wf, frame, op, activeGen, "root", signal, undefined, charge, batch, prepared));
        } catch (err) {
          // Promise.all rejects on the first failed admission. Drain already admitted GETs
          // before rollback or retry so they cannot starve the recovery turn.
          if (reads.pending.size) {
            reads.closed = true;
            await Promise.allSettled(reads.pending);
          }
          if (!isRetryReentry && codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
            // The suspension was charged, but admission interrupted it before it could park.
            // Preserve the same reentry marker as a normal backoff, including across eviction.
            const join = ["all", "allSettled", "race", "any", "map", "retry"].includes(op.kind);
            this.storage.run(
              `UPDATE _premier_fibers SET wait_kind = ? WHERE execution_id = ? AND fiber_id = 'root' AND status = 'READY' AND wait_kind IS NULL`,
              [join ? "Join" : "Retry", executionId],
            );
          }
          if (await handleSpillBreaker(err)) continue;
          throw err;
        } finally {
          // Ensure `frame.s` is restored to `orig` even if a detached `ctx.race` loser is still pending.
          const sh = this.#turnState.stepShadows.get(frame);
          if (sh) {
            sh.detached = true;
            frame.s = sh.orig;
            this.#turnState.stepShadows.delete(frame);
          }
        }
        if (suspendResult.parked) return this.#readSnapshot(executionId);
        if (suspendResult.reenter) continue;
        if (suspendResult.continuedAsNew) continue;
        if (suspendResult.threw) {
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: suspendResult.error }, suspendResult.releaseChildEventsOnUnwind === true);
          continue;
        }
        let compEncoded: string | null;
        let value = suspendResult.value;
        let inTxFailed: { error: unknown } | undefined;
        const { eventSeq } = suspendResult;
        const resultSlot = frame.$resSlot;
        let slotsBlob: Uint8Array | undefined;
        const inline = suspendResult.inlineStep;
        let resultBlob: Uint8Array | undefined;
        try {
          if (inline) {
            // Inline results require no async storage. Validate a decoded copy
            // of the verified bytes before opening the checkpoint savepoint.
            value = decForCell(this, inline.encoded);
            if (resultSlot) frame.s[resultSlot] = value;
            frame.$resSlot = null;
            compEncoded = null;
            // A direct return normally discards the joined frame. The two
            // independently decoded small trees cannot alias, have depth <= 9
            // and fit in 4 KiB including a 128-character key and map header.
            // If completion loses to cancellation the write below materializes
            // the frame inside its savepoint. Preserve full validation for
            // secrets, tagged data, larger values and all other continuations.
            if (!prepared?.unchanged || !resultSlot || resultSlot.length > 128 || resultSlot === "prototype" || resultSlot in Object.prototype ||
                turnSecrets.size || inline.encoded[3] !== 0 || inline.encoded.length + slotsRaw.length > 3584 || !smallRecord(value)) {
              slotsBlob = encForCellSecrets(this, this.#driver, executionId, frame.s, "checkpoint");
            }
          } else {
            compEncoded = frame.$comp ? await this.#encodePendingComp(executionId, frame.$comp) : null;
            slotsBlob = suspendResult.inTx ? undefined : await this.#resumeBlob(executionId, frame, value);
          }
          // A direct return needs no separate READY checkpoint or second frame read.
          const clears = outcome.returnClears;
          if (clears && resultSlot && (slotsBlob ? slotsBlob.length <= 4096 && slotsBlob[3] === 0 : inline) &&
              op.kind === "step" && fib.status === "READY" && !fib.wait_kind && !frame.$comp && !frame.$unwind &&
              !callers(frame) && !wf.functions?.length && stepsInTurn < this.maxStepsPerTurn &&
              !this.hasStepHooks() && !this.blobStore && !this.compressCheckpoints && !this.onLifecycleEvent &&
              !this.#capabilityInterceptor && !this.#replayRecorder && !signal.aborted &&
              this.clock.now() - genStartedAt <= this.maxExecutionDurationMs &&
              Object.keys(frame.s).every(key => key === resultSlot || clears.includes(key))) {
            resultBlob = inline?.encoded ?? encForCell(this, value);
            checkSecrets(this.#driver, executionId, resultBlob, "workflow return");
          }
        } catch (err) {
          // An unencodable next frame must never lose a successful step.
          if (inline) this.storage.transactionSync(inline.receipt);
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        if (resultBlob) {
          const completed = this.#finishRoot(executionId, frame, resultBlob, EMPTY_SLOTS, info, inline?.receipt);
          if (completed) return completed;
          // Cancellation won the guarded update. The receipt already committed.
        }
        const writeFrame = (blob: Uint8Array) => this.#writeRootFrame(executionId, frame, compEncoded, blob);
        let spillAfter: Uint8Array | undefined;
        let spillStepVal: Uint8Array | undefined;
        if (eventSeq != null && isCancellingExecution(this.storage, executionId)) continue;
        try {
          const cancel = lastCancel;
          this.#commitCheckpoint(resultBlob ? undefined : inline?.receipt, () => {
            if (eventSeq != null) consumeEvent(this, eventSeq);
            if (suspendResult.inTx) {
              try {
                value = suspendResult.inTx();
              } catch (error) {
                inTxFailed = { error };
                throw error; // rolls the transaction back
              }
            }
            if (slotsBlob) {
              let retry: string | undefined;
              // Only an isolated root may hand off a second static dispatch.
              // The previous receipt survives a failed next intent. Check the
              // current fiber again because the provider may have cancelled.
              const step = wf.dispatchSteps?.[frame.$pc];
              let source: Record<string, unknown> | undefined;
              if (inline && !resultBlob && step?.label && step.eventSlot === resultSlot &&
                  stepsInTurn < this.maxStepsPerTurn && slotsBlob.length <= 4096 && slotsBlob[3] === 0 &&
                  !signal.aborted && !this.hasStepHooks()) {
                if (prepared) {
                  if (!isCancellingExecution(this.storage, executionId)) source = prepared.row;
                } else if (stepsInTurn === 1 && activeGen === 1 && charge?.[0] === 1 &&
                    this.storage.transactionalAlarms && !this.storage.flushAlarms && !this.#metering &&
                    !wf.exTable.length && !Number.isFinite(this.maxExecutionDurationMs)) {
                  // A direct start has no event admission proof. Check isolation
                  // and the persisted charge after the first provider returns.
                  source = this.storage.get(FIRST_STEP, [executionId, executionId, this.jurisdiction, charge[1], replayHashOf(wf)]);
                }
              }
              if (source && step && "step:" + step.label !== source.last_step_label &&
                  Number(source.total_steps) < this.maxExecutionSteps) {
                const key = deterministicStepKey(executionId, activeGen, "root", step.pc, frame.$loop, step.label);
                const providerKey = scopedKey("idem", source.effect_scope, "root", key);
                if (changed(this.storage, CLAIM_STEP, [executionId, "root", key, providerKey, activeGen])) {
                  const total = Number(source.total_steps) + 1;
                  this.storage.run(CHARGE_STEP, [total, "step:" + step.label, 1, executionId]);
                  retry = step.label;
                  info.prepared = { cancel, key, providerKey, row: {
                    ...source, total_steps: total, last_step_label: "step:" + step.label,
                    pc: frame.$pc, rng_seq: frame.$rng, loop_iter: frame.$loop, slots_cde: slotsBlob,
                  } };
                }
              }
              // Publish the retry marker and slots together, after the next
              // intent wins. A conflict leaves normal receipt lookup in charge.
              this.#writeRootFrame(executionId, frame, compEncoded, slotsBlob, retry);
              return;
            }
            if (frame.$resSlot) {
              frame.s[frame.$resSlot] = value;
              frame.$resSlot = null;
            }
            const blob = encForCellSecrets(this, this.#driver, executionId, frame.s, "checkpoint");
            if (!this.blobStore || blob.byteLength <= this.spilloverThresholdBytes || !suspendResult.stepWhere) return writeFrame(blob);
            // Check the spill budget while a breaker trip can still roll back the mutation.
            const valBlob = encForCellSecrets(this, this.#driver, executionId, value, "ctx.mutate");
            const inlineVal = valBlob.byteLength <= this.spilloverThresholdBytes ? valBlob : null;
            if (Number.isFinite(this.maxSpilledBytesPerExecution)) {
              const curSpilled = Number(
                this.storage.get(`SELECT spilled_bytes FROM _premier_executions WHERE execution_id = ?`, [executionId])?.spilled_bytes ?? 0,
              );
              const worstCaseAdd = blob.byteLength + (inlineVal ? 0 : valBlob.byteLength);
              if (curSpilled + worstCaseAdd > this.maxSpilledBytesPerExecution) {
                const breaker = coded(
                  "PREMIER_E_CIRCUIT_BREAKER_SPILL",
                  `execution "${executionId}" exceeded maxSpilledBytesPerExecution (${curSpilled + worstCaseAdd} > ${this.maxSpilledBytesPerExecution})`,
                );
                inTxFailed = { error: breaker };
                throw breaker;
              }
            }
            if (!inlineVal) spillStepVal = valBlob;
            journalMutationResult(this, suspendResult.stepWhere, activeGen, valBlob, !inlineVal);
            spillAfter = blob;
          });
        } catch (err) {
          if (!inTxFailed) throw err;
          if (await handleSpillBreaker(inTxFailed.error)) continue;
          // ADR-0017 §2.4 Two-Tier Rollback Semantics:
          // Tier 2 (transient storage error): transactionSync already rolled back; do NOT journal -> retry/backoff retries cleanly.
          if (isTransientStorageError(inTxFailed.error)) throw inTxFailed.error;
          // Tier 1 (intentional DomainRollbackError / RepoNotFoundError / SQLITE_CONSTRAINT):
          // transactionSync already rolled back ALL partial domain writes; journal deterministic FAILED outcome in `_premier_steps`
          // in a clean tiny second transaction so `try/catch` replays deterministically without re-running the failed mutation!
          if (suspendResult.stepWhere) journalRollback(this, this.#host, suspendResult.stepWhere, activeGen, inTxFailed.error);
          await unwind(this, this.#host, executionId, wf, frame, { t: 2, error: inTxFailed.error });
          continue;
        }
        if (spillAfter) {
          // Spill budget was already enforced atomically above before committing the step row.
          const spilled = await this.#spill(executionId, spillAfter, true);
          const spilledVal = spillStepVal ? await this.#spill(executionId, spillStepVal, true) : undefined;
          this.storage.transactionSync(() => {
            if (spilledVal && suspendResult.stepWhere) {
              finishMutationSpill(this, suspendResult.stepWhere, spilledVal);
            }
            writeFrame(spilled);
          });
        }
        if (suspendResult.inTx || eventSeq != null) this.maybeCrash(`after-${eventSeq != null ? "wake" : "mutate"}:${String((op.payload as { label?: unknown }).label)}`);
      }
      } catch (err) {
        if (codeOf(err) !== "PREMIER_E_MEMORY_LIMIT_EXCEEDED") throw err;
        const e = err as Error & { code: string };
        const recorded: RecordedError = { name: e.name, code: e.code, message: e.message };
        // No parent checkpoint accepted this join. Return any sibling events with the rollback.
        this.storage.transactionSync(() => startRollback(this, this.#host, executionId, failedWith(recorded), true));
        this.#emit("dead_letter", executionId, { reason: "memory_limit_exceeded", code: e.code, error: recorded });
      } finally {
        releaseReads(reads);
      }
    }
    } finally {
      turnSecrets.clear();
      this.#turnState.turnSecrets.delete(executionId);
    }
  }

  async #continueAsNew(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    activeGen: number,
    nextInput: unknown,
    opts: ContinueAsNewOptions = {},
  ): Promise<{ ok: true } | { ok: false; error: Error }> {
    this.#turnState.continueAsNewUnwind.delete(executionId);
    if (frame.$comp?.t === 5) frame.$comp = null;
    const commitCompensations = opts.commitCompensations === true;

    // Validate `nextInput` against Standard Schema if supplied (ADR-0020 §2.1).
    let validatedInput = nextInput;
    if (opts.inputSchema) {
      try {
        validatedInput = await validateWithSchema(opts.inputSchema, nextInput, `continueAsNew("${wf.name}")`);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    }

    // Enforce continuation loop circuit breakers (ADR-0020 §2.1): >= 20 in 60s OR >= 3 consecutive zero-step rollovers!
    const nowPre = this.clock.now();
    const execMeta = this.storage.get(
      `SELECT total_steps, lifetime_steps, continuation_window_start_ms, continuations_in_window, consecutive_zero_step_continuations FROM _premier_executions WHERE execution_id = ?`,
      [executionId],
    );
    const curSteps = Number(execMeta?.total_steps ?? 0);
    const prevWinStart = Number(execMeta?.continuation_window_start_ms ?? 0);
    const prevInWin = Number(execMeta?.continuations_in_window ?? 0);
    const prevZeroStreak = Number(execMeta?.consecutive_zero_step_continuations ?? 0);
    const inSameWindow = prevWinStart > 0 && nowPre - prevWinStart < 60_000;
    const nextInWin = inSameWindow ? prevInWin + 1 : 1;
    const nextWinStart = inSameWindow ? prevWinStart : nowPre;
    const nextZeroStreak = curSteps === 0 ? prevZeroStreak + 1 : 0;
    if (inSameWindow && prevInWin >= this.maxContinuationsPerMinute) {
      return {
        ok: false,
        error: new ContinuationLoopError(
          `ContinuationLoopError: execution "${executionId}" exceeded ${this.maxContinuationsPerMinute} continueAsNew rollovers within 60s`,
        ),
      };
    }
    if (curSteps === 0 && nextZeroStreak >= this.maxConsecutiveZeroStepContinuations) {
      return {
        ok: false,
        error: new ContinuationLoopError(
          `ContinuationLoopError: execution "${executionId}" performed ${nextZeroStreak} consecutive zero-step continueAsNew rollovers`,
        ),
      };
    }

    // Race-loser compensations MUST ALWAYS run before continuing as new — even with `commitCompensations: true`!
    const loserCount = Number(
      this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])?.cnt ?? 0,
    );
    if (loserCount > 0) {
      if (!commitCompensations) {
        return { ok: false, error: new PendingCompensationsError() };
      }
      await runCompensations(this, this.#host, executionId, wf, `status = 'LOSER'`, [], new Set());
      const remainingLosers = Number(
        this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])?.cnt ?? 0,
      );
      if (remainingLosers > 0) {
        return { ok: false, error: new PendingCompensationsError("PendingCompensationsError: race-loser compensations have not completed") };
      }
    }
    if (!commitCompensations) {
      const pending = this.storage.get(
        `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
        [executionId, activeGen],
      );
      if (pending && Number(pending.cnt) > 0) {
        return { ok: false, error: new PendingCompensationsError() };
      }
    }

    const expectedFencingRow = this.storage.get(
      `SELECT fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
      [executionId],
    );
    const expectedFencing = Number(expectedFencingRow?.fencing_token ?? 1);

    const nextGen = activeGen + 1;
    const nextSlots: Record<string, unknown> = Object.create(null);
    if (wf.inputSlot) nextSlots[wf.inputSlot] = validatedInput;

    // Enforce 256 KiB inline cap when no blobStore is configured; otherwise spill via ADR-0007 PENDING _premier_blob_refs!
    const rawSlots = encForCellSecrets(this, this.#driver, executionId, nextSlots, "continueAsNew");
    if (!this.blobStore && rawSlots.byteLength > 256 * 1024) {
      return {
        ok: false,
        error: coded(
          "PREMIER_E_CONTINUE_AS_NEW_INPUT_TOO_LARGE",
          `continueAsNew nextInput (${rawSlots.byteLength} bytes) exceeds 256 KiB inline cap without a blobStore`,
        ),
      };
    }

    // Phase 1 (Async, Zero SQLite State Mutation — Idempotent R2 Archival, ADR-0020 §2.2):
    let nextSpilledBytes = 0;
    const encodedSlots = await this.#store(executionId, nextSlots, "continueAsNew", false, {
      freshGenerationBudget: true,
      onStoredBytes: (n) => {
        nextSpilledBytes += n;
      },
    });
    let archiveKey: string | null = null;
    if (opts.archiveTranscript !== undefined && this.blobStore) {
      if (!this.#replayKeyRing) {
        return {
          ok: false,
          error: coded(
            "PREMIER_E_REPLAY_KEY_REQUIRED",
            "continueAsNew({ archiveTranscript }) requires replayKeyRing so transcript archives are never stored unencrypted",
          ),
        };
      }
      const activeSecrets = this.#knownSecrets(executionId);
      const scrubbed = scrubReplayValue(opts.archiveTranscript, activeSecrets);
      const scrubbedBytes = UTF8_ENC.encode(JSON.stringify(scrubbed)).byteLength;
      if (scrubbedBytes > MAX_REPLAY_DECOMPRESSED_BYTES) {
        return {
          ok: false,
          error: coded(
            "PREMIER_E_REPLAY_TOO_LARGE",
            `archiveTranscript (${scrubbedBytes} bytes) exceeds 64 MiB decompressed cap`,
          ),
        };
      }
      let tKey: string;
      try {
        tKey = transcriptObjectKey(this.tenantId, executionId, activeGen);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
      const payload = await encodeReplayContainer(
        [{ type: "event_rx", step: curSteps, eventName: "premier.archiveTranscript", payload: scrubbed }],
        {
          keyRing: this.#replayKeyRing,
          aad: { tenantId: this.tenantId, executionId, bundleHash: `${wf.bundleHash ?? wf.name}:transcript`, generation: activeGen },
          extraSecrets: activeSecrets,
        },
      );
      await this.blobStore.put(tKey, payload, { byteLength: payload.byteLength });
      archiveKey = tKey;
    }

    let replayKey: string | null = null;
    const execReplayRec = this.#turnState.execReplayRecorders.get(executionId);
    if (execReplayRec && this.blobStore && this.#replayKeyRing) {
      // Non-destructive snapshot in Phase 1: only clear after Phase 2 CAS commits!
      const segmentRecords = execReplayRec.snapshot();
      if (segmentRecords.length > 0) {
        const bundleHash = wf.bundleHash ?? wf.name;
        const rAad = { tenantId: this.tenantId, executionId, bundleHash, generation: activeGen };
        let rKey: string;
        try {
          rKey = replayObjectKey(rAad);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
        }
        const container = await encodeReplayContainer(segmentRecords, {
          keyRing: this.#replayKeyRing,
          aad: rAad,
          extraSecrets: this.#knownSecrets(executionId),
        });
        await this.blobStore.put(rKey, container, { byteLength: container.byteLength });
        replayKey = rKey;
      }
    }

    // Phase 2 (Strictly O(1) Atomic transactionSync CAS Swap — ZERO DELETE FROM _premier_steps / ZERO UPDATE _premier_events!):
    const now = this.clock.now();
    let racedPending = false;
    let racedCancel = false;
    let racedCas = false;
    this.storage.transactionSync(() => {
      const execNow = this.storage.get(
        `SELECT status, active_generation FROM _premier_executions WHERE execution_id = ?`,
        [executionId],
      );
      const fib = this.storage.get(
        `SELECT status, pending_comp, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      if (fib?.status === "CANCELLING" || fib?.pending_comp === "CANCEL") {
        racedCancel = true;
        return;
      }
      if (!execNow || execNow.status !== "RUNNING" || Number(execNow.active_generation) !== activeGen || Number(fib?.fencing_token ?? 0) !== expectedFencing) {
        racedCas = true;
        return;
      }
      const again = commitCompensations
        ? this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])
        : this.storage.get(
            `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
            [executionId, activeGen],
          );
      if (again && Number(again.cnt) > 0) {
        racedPending = true;
        return;
      }

      this.storage.run(
        `INSERT INTO _premier_generations (execution_id, generation, archived_at, state, archive_key, replay_key) VALUES (?, ?, ?, 'REAPING', ?, ?)`,
        [executionId, activeGen, now, archiveKey, replayKey],
      );
      // Ring-buffer archived generations to latest 100 (NEVER delete REAPING rows!).
      if (activeGen >= 100) {
        this.storage.run(
          `DELETE FROM _premier_generations WHERE execution_id = ? AND state = 'ARCHIVED' AND generation <= ?`,
          [executionId, activeGen - 100],
        );
      }

      // Roll up AI spend into a single `generation = 0` row so lifetime budget caps persist across generations in O(1),
      // while per-generation `maxGenBudgetNanos` queries `generation = activeGen` with zero label collisions!
      const spent = committedAiNanos(this, executionId);
      this.storage.run(`DELETE FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
      if (spent > 0n) {
        const spentStr = rtIdxBigIntToString(spent);
        this.storage.run(
          `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms, generation) VALUES (?, ?, '__prior_generations__', 'SETTLED', ?, ?, ?, 0)`,
          [`${executionId}:spent-before-g${nextGen}`, executionId, spentStr, spentStr, now],
        );
      }
      this.storage.run(`DELETE FROM _premier_timers WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
      this.storage.run(
        `UPDATE _premier_executions` +
            ` SET active_generation = ?,` +
                ` generation_started_at_ms = ?,` +
                ` lifetime_steps = lifetime_steps + total_steps,` +
                ` total_steps = 0,` +
                ` last_step_label = NULL,` +
                ` consecutive_same_label = 0,` +
                ` spilled_bytes = ?,` +
                ` continuation_window_start_ms = ?,` +
                ` continuations_in_window = ?,` +
                ` consecutive_zero_step_continuations = ?,` +
                ` updated_at_ms = ?` +
          ` WHERE execution_id = ?`,
        [nextGen, now, nextSpilledBytes, nextWinStart, nextInWin, nextZeroStreak, now, executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', pc = 0, loop_iter = 0, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
        [frame.$rng, encodedSlots, executionId],
      );
    });
    if (racedPending) {
      return { ok: false, error: new PendingCompensationsError() };
    }
    if (racedCancel || racedCas) return { ok: true };
    // Clear per-execution Gen `g` replay buffer ONLY after Phase-2 CAS committed (even without blobStore/replayKeyRing)!
    this.#turnState.execReplayRecorders.delete(executionId);
    this.#turnState.continueAsNewUnwind.delete(executionId);
    return { ok: true };
  }

  /** AI spend the execution is committed to: settled costs, and the worst case of calls whose cost is not known. */
  #trackOp(op: DurableOp): DurableOp {
    this.#opTracker?.push(op);
    return op;
  }


  #makeDurableCtx(executionId: string, frame: CompiledFrame, activeGen: number, fiber = "root", keys?: string[]) {
    const randomScope = fiber === "root" ? executionId : JSON.stringify([executionId, fiber]);
    let rollbacks = 0;
    const assertTick = (): void => {
      const barrier = stepBarrierALS.getStore();
      if (barrier?.inAtomicStep) {
        throw new PremierUncompiledFrameError(
          `Durable ctx.* called inside atomic ctx.step("${barrier.stepLabel}") barrier`,
        );
      }
      const token = turnTokenALS.getStore();
      if (this.#inDurableTick <= 0 || !token || token.closed || token.turnId !== this.#turnState.activeTurnIds.get(executionId)) {
        throw new PremierUncompiledFrameError(
          "Durable ctx.* called outside active compiled state-machine turn token (detached microtask, custom Thenable, or inside ctx.step)",
        );
      }
    };
    const op = (kind: string, payload: Record<string, unknown>) => { assertTick(); return this.#trackOp(new DurableOp(kind, payload)); };
    return {
      // How `durableGenerate` (or another helper outside ctx) reports the op it built, so one never awaited is caught.
      [PREMIER_TRACK_OP]: (op: DurableOp) => {
        assertTick();
        return this.#trackOp(op);
      },
      $call: (label: string, args: unknown[]) => {
        return op("call", { label, args });
      },
      uuid: () => {
        assertTick();
        const id = deterministicUuid(randomScope, frame.$rng, this.#turnState.turnMeta.get(executionId)?.effectScope);
        frame.$rng += 1;
        return id;
      },
      random: () => {
        assertTick();
        const hex = deterministicUuid(randomScope, frame.$rng, this.#turnState.turnMeta.get(executionId)?.effectScope).slice(0, 8);
        frame.$rng += 1;
        return parseInt(hex, 16) / 0x100000000;
      },
      secret: (keyName: string) => {
        assertTick();
        return new SecretRef(keyName);
      },
      now: () => {
        return op("now", {});
      },
      sleep: (label: string, duration: string | number, opts?: { jitterPct?: number }) => {
        assertTick();
        return this.#trackOp(new DurableOp("sleep", { label, duration, ...(opts?.jitterPct !== undefined ? { jitterPct: opts.jitterPct } : {}) }));
      },
      sleepUntil: (label: string, instant: number | Date) => {
        assertTick();
        const deadline = instant instanceof Date ? Date.prototype.getTime.call(instant) : instant;
        if (!Number.isSafeInteger(deadline) || Math.abs(deadline) > 8_640_000_000_000_000)
          throw coded("PREMIER_E_INVALID_DURATION", "sleepUntil requires a valid Date or integer epoch-millisecond deadline");
        return this.#trackOp(new DurableOp("sleep", { label, duration: 0, deadline }));
      },
      waitEvent: (label: string, name?: string | { timeout?: string | number }, opts: { timeout?: string | number } = {}) => {
        assertTick();
        const short = name === undefined || (name !== null && typeof name === "object" && !Array.isArray(name));
        return this.#trackOp(new DurableOp("waitEvent", { label, eventName: short ? label : name, timeout: short ? name?.timeout : opts.timeout }));
      },
      search: (label: string, request: import("@premierdev/core").WorkflowSearchRequest) => {
        assertTick();
        const lookup = this.#workflowSearch;
        if (!lookup) throw coded("PREMIER_E518", "Configure workflowSearch on this cell before using ctx.search");
        // Pin inputs before a sibling branch can mutate them. Step receipts preserve the first result on resume.
        const input = structuredClone(request);
        return this.#trackOp(new DurableOp("step", {
          label, run: () => lookup(this, input), retry: { maxAttempts: 1 },
        }));
      },
      step: (label: string, fnOrOpts: unknown) => {
        assertTick();
        const opts = typeof fnOrOpts === "function" ? { run: fnOrOpts } : (fnOrOpts as Record<string, unknown>);
        compensationRef(opts.compensate, `ctx.step("${label}")`); // refuses a closure before the step can run
        return this.#trackOp(new DurableOp("step", { label, ...opts }));
      },
      query: (label: string, fn: unknown, ...args: unknown[]) => {
        return op("query", { label, fn, args });
      },
      queryLive: (fn: unknown, ...args: unknown[]) => {
        return op("queryLive", { fn, args });
      },
      mutate: (label: string, fn: unknown, ...restArgs: unknown[]) => {
        return op("mutate", { label, fn, args: restArgs[0], restArgs });
      },
      mutateBatch: (label: string, ops: unknown) => {
        return op("mutateBatch", { label, ops });
      },
      onRollback: (label: string, handler?: unknown, args: unknown = null) => {
        assertTick();
        if (this.#turnState.continueAsNewUnwind.has(executionId) || frame.$comp?.t === 5) {
          throw new IllegalStateError(`IllegalStateError: cannot call ctx.onRollback("${label}") during continueAsNew (t: 5) unwind`);
        }
        const name = `onRollback:${label}`;
        const ref = compensationRef(handler ?? name, `ctx.onRollback("${label}")`)!;
        // Re-running this block after a crash makes the same calls in the same order, so position plus ordinal names the call.
        const legacyKey = `${deterministicStepKey(executionId, activeGen, fiber, frame.$pc, frame.$loop, name)}#${rollbacks++}`;
        // v1 persisted this in the same namespace as ordinary step compensations.
        const key = this.#turnState.turnMeta.get(executionId)?.effectScope
          ? `rollback:v2:${sha256HexSync(legacyKey)}` : legacyKey;
        const captures = ref.captures === undefined ? null : encForCellSecrets(this, this.#driver, executionId, ref.captures, `ctx.onRollback("${label}")`);
        const argsBlob = encForCellSecrets(this, this.#driver, executionId, args, `ctx.onRollback("${label}")`);
        const tooBig = (b: Uint8Array | null): boolean => !!b && !!this.blobStore && b.byteLength > this.spilloverThresholdBytes;
        const queued = this.#turnState.deferredRollbacks.get(executionId);
        // Spilling is async and this call is not: the turn stores it once the block returns, and later ones queue behind it to keep their order.
        if (queued || tooBig(captures) || tooBig(argsBlob)) {
          const entry = { fiber, key, name, handler: ref.handler, captures, args: argsBlob, generation: activeGen };
          if (keys) rtIdxPush(keys, key);
          if (queued) queued.push(entry);
          else this.#turnState.deferredRollbacks.set(executionId, [entry]);
          return;
        }
        this.storage.transactionSync(() => registerCompensation(this, this.#host, executionId, fiber, key, name, ref.handler, captures, argsBlob, false, activeGen));
        if (keys) rtIdxPush(keys, key);
      },
      all: (ops: readonly DurableOp[]) => {
        return op("all", { ops });
      },
      allSettled: (ops: readonly DurableOp[]) => {
        return op("allSettled", { ops });
      },
      race: (ops: readonly DurableOp[]) => {
        return op("race", { ops });
      },
      any: (ops: readonly DurableOp[]) => {
        return op("any", { ops });
      },
      map: (items: readonly unknown[], fn: (item: unknown, idx: number) => DurableOp, opts?: { concurrency?: number; onError?: "fail-fast" | "collect" }) => {
        return op("map", { items, fn, opts });
      },
      retry: (
        policy: { maxAttempts: number; backoffMs?: number; maxBackoffMs?: number; backoffMultiplier?: number; jitterPct?: number; retryIf?: (error: unknown) => boolean },
        fn: (attempt: number) => DurableOp,
      ) => {
        return op("retry", { policy, fn });
      },
      continueAsNew: (nextInput: unknown, opts?: ContinueAsNewOptions) => {
        assertTick();
        return this.#trackOp(new DurableOp("continueAsNew", { nextInput, ...(opts ? { opts } : {}) }));
      },
      /** Internal compiler hook emitted right before entering `finally` on `ctx.continueAsNew` inside `try/finally` (ADR-0020 §2.1). */
      __preflightContinueAsNew: (opts?: ContinueAsNewOptions) => {
        assertTick();
        const commitCompensations = opts?.commitCompensations === true;
        if (!commitCompensations) {
          const deferred = this.#turnState.deferredRollbacks.get(executionId)?.length ?? 0;
          const pending = this.storage.get(
            `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
            [executionId, activeGen],
          );
          if (deferred > 0 || (pending && Number(pending.cnt) > 0)) {
            throw Object.assign(new PendingCompensationsError(), { $skipFinallyForContinueAsNew: true });
          }
        }
        // Enter `CompRecord { t: 5 }` unwind: enclosing `finally` blocks run, but registering new compensations throws `IllegalStateError`!
        this.#turnState.continueAsNewUnwind.add(executionId);
        frame.$comp = { t: 5 };
      },
    };
  }
}

export {
  CHANNEL_LIMITS,
  CURSOR_RE,
  parseChannelCursor,
  PremierChannelHub,
  WS_CLOSE,
  type AuthRefreshResult,
  type ChannelAuthContext,
  type ChannelHubOptions,
  type ChannelStateLike,
  type ChannelSubscriptionState,
  type ChannelWebSocketLike,
  type PublishChannelOptions,
  type WsChannelAttachment,
} from "./channel.ts";

export {
  createPremierStreamHandler,
  signCancelToken,
  STREAM_LIMITS,
  verifyCancelToken,
  type StreamHandlerOptions,
  type StreamProcedure,
  type StreamSocketLike,
} from "./stream.ts";

export {
  canonicalArgsHash,
  canonicalizeJcs,
  decodeReplayContainer,
  diffReplayTapes,
  encodeReplayContainer,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  REPLAY_FLAG_DEFLATE,
  REPLAY_FOOTER_MAGIC,
  REPLAY_FORMAT_VERSION,
  REPLAY_MAGIC,
  ReplayDivergenceError,
  ReplayEgressDeniedError,
  ReplayFormatError,
  ReplayInterceptor,
  replayObjectKey,
  ReplayRecorder,
  scrubReplayValue,
  stripVolatileFields,
  transcriptObjectKey,
  type CapabilityCallRequest,
  type CapabilityInterceptor,
  type ReplayAad,
  type ReplayContainerHeader,
  type ReplayInterceptorOptions,
  type ReplayRecord,
  type ReplayTapeDiff,
} from "./replay.ts";

export {
  compileMcpCatalog,
  createCloudflareCodeModeLoader,
  createPremierMcpHandler,
  MCP_AUTO_CODEMODE_THRESHOLD,
  MCP_DEFAULT_MAX_TOOL_CALLS,
  MCP_MAX_CODE_BYTES,
  MCP_MAX_CONSOLE_BYTES,
  MCP_MAX_RETURN_BYTES,
  MCP_MAX_SEALED_REF_TTL_MS,
  MCP_PROTOCOL_COMPAT,
  MCP_PROTOCOL_V2,
  searchMcpCatalog,
  truncateUtf8Console,
  validateCodeModeSnippet,
  type CloudflareWorkerLoaderBinding,
  type CodeModeLoader,
  type CodeModeRunResult,
  type CreatePremierMcpHandlerOptions,
  type ExecutionHostStub,
  type McpAttenuatedCapability,
  type McpAuthPrincipal,
  type McpCatalogIndex,
  type McpCompiledCatalog,
  type McpCompiledTool,
} from "./mcp.ts";

export { createNodeCodeModeLoader } from "./mcp-node-loader.ts";
