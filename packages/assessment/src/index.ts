export * from "./artifact.js";
export { assessRepository, assessRepositoryWithCallSites, DEFAULTS, LIMITATIONS, limitationsFor, type AssessOptions, type DeclaredFunction, type ResolvedCallSite, type UnresolvedCallSite } from "./analyze.js";
export { DEFAULT_EXCLUDED_DIRECTORIES, DEFAULT_MAX_FILE_BYTES, RepositoryError, type SkipReason } from "./files.js";
export { proposeCapabilityName, messageSchema } from "./proposal.js";
export { gitIdentity, isInside, readRepositoryFile, repositoryRoot } from "./files.js";
export { main as assessmentCli, type CliIO } from "./cli.js";
export { analyzeTypeScript, TS_PROGRAM_FORMAT, TS_PROGRAM_ANALYZER, type TsProgram, type TsTableAccess, type TsGuard, type TsRoute, type TsTest } from "./ts-program.js";
export { analyzeDataModel, DATA_MODEL_FORMAT, DATA_MODEL_ANALYZER, type DataModel, type DataModelOptions, type DataModelEntity, type DataModelField, type DataModelReference, type DataModelOrmRelation, type DataModelConnection, type DataModelSchema, type DataModelSource } from "./data-model.js";
