export const SPECIALIST_FAMILIES = ["bolt", "nano", "lightning", "super", "ultra"] as const;
type Family = (typeof SPECIALIST_FAMILIES)[number];

const specialists = {
  bolt: new Set("ci_first_error ci_runner_matrix ci_artifacts ci_cache_consistency configuration_doc_sync docs_check compatibility_matrix responsive_layout web_metadata form_behavior change_notes handoff_verification handoff_blocker_evidence mcp_error_contract mcp_client_config async_job_progress".split(" ")),
  lightning: new Set("status index_freshness ci_triage observability_signals index_rollout infra_state_drift mcp_tool_visibility".split(" ")),
  super: new Set("handoff_file_ownership handoff_requirements module_boundaries api_client_versioning safe_refactor_scope data_migration backfill_operations concurrency_regressions embedding_compatibility mcp_schema_compatibility index_ingestion failure_observability recovery_data_restore root_cause release_rollback_readiness agent_eval_design".split(" ")),
  ultra: new Set("defensive_review security_review_evidence server_authorization secret_boundary agent_permission_scope release_readiness release_gate_rule release_revision release_artifact_provenance".split(" ")),
};
const preference: Record<Family, readonly Family[]> = {
  bolt: ["bolt", "nano"],
  nano: ["nano", "bolt"],
  lightning: ["lightning", "bolt", "nano"],
  super: ["super"],
  ultra: ["ultra"],
};

/** The request carries capabilities only. Prompts and model execution stay on the client. */
export function routeSpecialist(role: string, available: readonly Family[]) {
  const normalized = role.replaceAll("-", "_");
  if (!normalized.startsWith("devflow_")) return { route: "native" as const, role: normalized };
  const name = normalized.slice("devflow_".length);
  const preferred: Family = (Object.keys(specialists) as (keyof typeof specialists)[])
    .find((family) => specialists[family].has(name)) ?? "nano";
  const family = preference[preferred].find((candidate) => available.includes(candidate));
  return family === undefined
    ? { route: "native" as const, role: normalized, preferred }
    : { route: "client_local" as const, role: normalized, preferred, family };
}
