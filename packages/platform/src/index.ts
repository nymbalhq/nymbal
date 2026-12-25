export {
  createPlatform,
  resolvePrimitives,
  REDIS_DEFAULTS,
  type Platform,
  type CreatePlatformOptions,
  type PlatformConnectionOptions,
  type Primitives,
  type ResolvePrimitivesOptions,
} from './platform.js'
export {
  createCommandStore,
  rawClients,
  sqliteFile,
  type CommandStore,
  type CommandStoreOptions,
  type ReadTx,
  type Tx,
  type RawClients,
  type StoreRepository,
  type SqliteClient,
  type PostgresClient,
} from './db/command-store.js'
export {
  migrationState,
  runMigrations,
  type MigrateOptions,
  type MigrationState,
} from './db/migrate.js'
export { failureReason, withoutQueryParams } from './db/query-error.js'
// Legacy thin repositories (kept for seed + existing consumers).
export {
  createProductRepository as createLegacyProductRepository,
  type ProductInsert as LegacyProductInsert,
  type ProductRow as LegacyProductRow,
} from './db/repositories/products.js'
export {
  createCategoryRepository as createLegacyCategoryRepository,
  type CategoryInsert as LegacyCategoryInsert,
  type CategoryRow as LegacyCategoryRow,
} from './db/repositories/categories.js'
export { normaliseEmail } from './email-address.js'
// Full repositories.
export * from './repositories/index.js'
export {
  InMemoryDocumentStore,
  type InMemoryDocumentStoreOptions,
} from './document-store/in-memory.js'
export { InProcessEventBus, type InProcessEventBusOptions } from './event-bus/in-process.js'
export {
  createEventBuilder,
  type EventBuilderContext,
  type MakeEventOptions,
} from './events/builder.js'
export {
  createEventPublisher,
  type EventPublisher,
  type PublishOptions,
  type CreatePublisherOptions,
} from './events/publisher.js'
export { createRelay, type Relay, type CreateRelayOptions } from './events/relay.js'
export {
  currentCorrelationId,
  isValidCorrelationId,
  newCorrelationId,
  runWithCorrelation,
} from './events/correlation.js'
export { actorOf, currentActor, runAsActor, type Actor } from './audit/actor.js'
export { audit, auditedCommand } from './audit/audit.js'
export { withIdempotency, type IdempotencyOptions } from './handlers/idempotency.js'
export { registerHandlers, type RegisterHandlersDeps } from './handlers/register.js'
export {
  registerAlertHandler,
  type RegisterAlertHandlerDeps,
} from './handlers/side-effects/alert-handler.js'
export { registerAllRoutes, type RegisterAllRoutesDeps } from './routes/register.js'
export { registerAlertRoutes, type RegisterAlertRoutesDeps } from './routes/alerts.js'
export { routeSchemas, type RouteSchema } from './routes/schemas.js'
export { toolsOf, jsonSchemaOf, toolName } from './mcp/registry.js'
export { RouteTable, recordingAdapter } from './mcp/route-table.js'
export { createInvoker, type Invoker, type InvokerDeps } from './mcp/invoke.js'
export { policyOf, type Executed, type Policy, type Proposal } from './mcp/proposals.js'
export {
  ASSISTANT_AGENT,
  runAssistantTurn,
  streamOf,
  type AssistantDeps,
  type AssistantTurn,
} from './assistant/loop.js'
export {
  GOLDEN_QUESTIONS,
  goldenStore,
  type GoldenFact,
  type GoldenKind,
  type GoldenQuestion,
} from './assistant/golden.js'
export {
  GoldenAdapterError,
  runGolden,
  tallyGolden,
  type GoldenCall,
  type GoldenReport,
  type GoldenResult,
  type GoldenTally,
  type GoldenUsage,
  type RunGoldenOptions,
} from './assistant/eval.js'
export { assistantEvalHash, type AssistantEvalStamp } from './assistant/stamp.js'
export {
  CLAIM_TERMS,
  ORIGIN_TERMS,
  claimGuard,
  contactGuard,
  contentSourceOf,
  sourceText,
  type ContentSource,
} from './roles/claims.js'
export { enrichmentRequest, enrichmentSource, hasSource } from './roles/product-facts.js'
export {
  FILLER_PHRASES,
  GUIDE_MAX,
  GUIDE_MIN,
  SEO_DESCRIPTION_MAX,
  SEO_DESCRIPTION_MIN,
  SEO_TITLE_MAX,
  categoryNeedsReview,
  checkGuide,
  checkSeoCopy,
  needsReview,
  type CategoryRoleField,
  type ContentRoleField,
  type SeoFinding,
} from './roles/seo-rules.js'
export {
  CATEGORY_PRODUCTS_MAX,
  CATEGORY_TOOL,
  GUIDE_MIN_PRODUCTS,
  categoryDrafts,
  categoryKeyOf,
  categorySourceOf,
  runCategoryReview,
  type CategoryRunReport,
} from './roles/category-content.js'
export {
  CONTENT_AGENT,
  CONTENT_JOB,
  CONTENT_PROPOSER,
  contentDrafts,
  contentKeyOf,
  contentRoleJob,
  proposalArgsOf,
  runContentRole,
  type ContentRoleConfig,
  type ContentRoleDeps,
  type ContentRunReport,
} from './roles/content.js'
export {
  IMPORT_AGENT,
  IMPORT_PROPOSER,
  importCopyKeyOf,
  importCopyProposal,
  importCopyRows,
  type ImportCopyFields,
} from './roles/import-copy.js'
export {
  CONTENT_CASES,
  contentStore,
  runContentEval,
  type ContentCase,
  type ContentEvalReport,
  type ContentEvalResult,
} from './roles/content-eval.js'
export {
  GUIDANCE_CASES,
  runGuidanceEval,
  type GuidanceCase,
  type GuidanceEvalReport,
  type GuidanceEvalResult,
} from './night-shift/guidance-eval.js'
export { ucpProfile, UCP_VERSION } from './agents/profile.js'
export { agentNameOf } from './agents/agent-name.js'
export { createUcpSurface, type UcpSurfaceDeps } from './agents/ucp-surface.js'
export { agentReadiness } from './agents/readiness.js'
export {
  createApp,
  resolveLegacyRemoteSecret,
  type NymbalApp,
  type CreateAppOptions,
  type AttachHttpOptions,
  type CapabilitiesReport,
  type CapabilitySlot,
  type SlotCapabilities,
} from './app.js'
export { isLoopbackHost, resolveAuthSecret, type AuthSecret } from './auth-secret.js'
export { REMOTE_SECRET_ENV as LEGACY_REMOTE_SECRET_ENV } from './services/legacy-remote.js'
export { secureCookies } from '@nymbalhq/config'
export { registerAdminStaticRoute } from './routes/admin-static.js'
export {
  startInventoryReservationSweeper,
  startCartAbandonmentSweeper,
  startEventRetentionSweeper,
  startRefreshTokenSweeper,
  startStuckProposalSweeper,
  startNotificationSweeper,
  type NotificationSweeperDeps,
  type SweeperHandle,
  type EventArchiveWriter,
  type EventRetentionSweeperDeps,
  type RefreshTokenSweeperDeps,
  type StuckProposalSweeperDeps,
} from './sweepers/index.js'
export * from './services/index.js'
export * from './adapters/index.js'
export { createLogger, type CreateLoggerOptions } from './logger.js'
export {
  diagnose,
  type DiagnoseOptions,
  type DiagnosisCheck,
  type DiagnosisReport,
  type DiagnosisStatus,
} from './diagnose.js'
export {
  ADMIN_PASSWORD_ENV,
  adminPasswordAllowed,
  runSeed,
  type SeedDeps,
  type SeedResult,
} from './seed/run.js'
export { resolveStorePayments, type ResolveStorePaymentsOptions } from './heartbeat-payments.js'
export {
  openHeartbeatRecorder,
  type HeartbeatRecorder,
  type OpenHeartbeatRecorderOptions,
  type PendingPayment,
} from './heartbeat-recorder.js'
export {
  createNotifier,
  outgoingText,
  type DeliveryReport,
  type Notifier,
  type NotifierDeps,
  type RaiseInput,
} from './notifications/notifier.js'
export {
  decrypt,
  encrypt,
  keyId,
  keyProblem,
  readSecretsKey,
  settingAad,
  SECRETS_KEY_ENV,
  SECRETS_KEY_OLD_ENV,
  type EncryptedValue,
  type SecretsKey,
  type StoredCipher,
} from './settings/crypto.js'
export { fillFromSettings, type SettingSource, type SettingValue } from './settings/resolve.js'
export { scrub } from './settings/secret-set.js'
export { isMissingSettingsTable } from './settings/load.js'
export {
  CATCH_UP_MARGIN_MS,
  diffReadModel,
  READ_MODEL_NAMES,
  READ_MODELS,
  rebuild,
  RebuildError,
  type CatchUpFailure,
  type CollectionDiff,
  type ReadModel,
  type ReadModelDiff,
  type ReadModelName,
  type RebuildDeps,
  type RebuildReport,
  type RebuildReportEntry,
} from './read-models/index.js'
export { openReadModels, type OpenReadModelsOptions } from './read-models/open.js'
export {
  heldFrom,
  rebuildReports,
  type RebuildReportsDeps,
  type ReportRebuild,
  type ReportTableName,
  type ReportTableRebuild,
} from './reports/rebuild.js'
export { seedCategories, seedProducts, type SeedCategory, type SeedProduct } from './seed/data.js'
export {
  createLocalFsMediaStorage,
  LOCAL_FS_MEDIA_CAPABILITIES,
  type MediaStorage,
  type LocalFsMediaStorageOptions,
} from './media/index.js'
