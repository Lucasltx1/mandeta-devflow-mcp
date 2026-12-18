import {
  ExecutionGatewaySchemas,
  type ExecutionRequest,
  type ExecutionResponse,
} from "../contracts/v3";
import { invalid, ServiceError } from "./errors";

const collect = ExecutionGatewaySchemas.collect_artifacts;
const scopeSchema = collect.response.pick({ version: true, projectId: true, runId: true });
const artifactSchema = collect.response.shape.artifacts.element;
const PAGE_SIZE = 100;
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

type ArtifactScope = ReturnType<typeof scopeSchema.parse>;
type Artifact = ReturnType<typeof artifactSchema.parse>;
type ListRequest = ExecutionRequest<"collect_artifacts">;
type ListResponse = ExecutionResponse<"collect_artifacts">;

function validateScope(input: ArtifactScope): ArtifactScope {
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success) throw invalid("invalid artifact scope");
  return parsed.data;
}

function prefix(scope: ArtifactScope): string {
  return `v3/${scope.projectId}/${scope.runId}/`;
}

function describeObject(object: R2Object, keyPrefix: string): Artifact {
  const parsed = artifactSchema.safeParse({
    artifactId: object.key.slice(keyPrefix.length),
    mediaType: object.httpMetadata?.contentType,
    sizeBytes: object.size,
  });
  if (!object.key.startsWith(keyPrefix) || !parsed.success) {
    throw new ServiceError("conflict", "stored artifact metadata does not match the artifact contract");
  }
  return parsed.data;
}

/** Internal storage. Callers must authorize project and run before passing their scope. */
export function createArtifactStore(bucket: Pick<R2Bucket, "put" | "get" | "list">) {
  return {
    /** Replaces an existing object with the same artifact ID in this project and run. */
    async put(scope: ArtifactScope, artifactId: string, mediaType: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<Artifact> {
      const keyPrefix = prefix(validateScope(scope));
      const parsed = artifactSchema.safeParse({ artifactId, mediaType, sizeBytes: body.byteLength });
      if (!parsed.success) throw invalid("invalid artifact ID, media type or size");
      if (body.byteLength > MAX_ARTIFACT_BYTES) throw invalid("artifact exceeds the size limit");

      await bucket.put(keyPrefix + parsed.data.artifactId, body, {
        httpMetadata: { contentType: parsed.data.mediaType },
      });
      return parsed.data;
    },

    async get(scope: ArtifactScope, artifactId: string): Promise<{ artifact: Artifact; body: ReadableStream } | null> {
      const keyPrefix = prefix(validateScope(scope));
      if (!artifactSchema.shape.artifactId.safeParse(artifactId).success) throw invalid("invalid artifact ID");

      const object = await bucket.get(keyPrefix + artifactId);
      return object === null ? null : { artifact: describeObject(object, keyPrefix), body: object.body };
    },

    async list(input: ListRequest): Promise<ListResponse> {
      const parsed = collect.request.safeParse(input);
      if (!parsed.success) throw invalid("invalid artifact list request");
      const { version, projectId, runId, cursor } = parsed.data;
      const keyPrefix = prefix({ version, projectId, runId });
      // Use the last artifact ID as a keyset cursor. R2's opaque cursor need not fit
      // the contract's identifier schema, and startAfter stays within this run's prefix.
      const page = await bucket.list({
        prefix: keyPrefix,
        limit: PAGE_SIZE,
        include: ["httpMetadata"],
        ...(cursor === undefined ? {} : { startAfter: keyPrefix + cursor }),
      });
      const artifacts = page.objects.map((object) => describeObject(object, keyPrefix));
      const nextCursor = page.truncated ? artifacts.at(-1)?.artifactId : undefined;
      if (page.truncated && nextCursor === undefined) {
        throw new ServiceError("conflict", "artifact listing returned a truncated page without a usable cursor");
      }
      return collect.response.parse({
        version, projectId, runId, artifacts,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },
  };
}
