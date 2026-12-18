/**
 * ProviderCircuitDO: circuit breaker state of one provider inside one project, shared by every
 * Worker isolate. One instance per (project, provider) pair, addressed by circuitStub(), so
 * routing in one project never waits on, or trips, another project's circuit.
 *
 * Why not AgentCoordinatorDO: the coordinator is a single global instance (file locks, leases).
 * Putting circuits there would serialize every routing attempt of every project through it.
 *
 * Each RPC runs synchronously against synchronous storage, so a read-modify-write never
 * interleaves with another call: two routers racing for a half-open probe get exactly one slot.
 * Times come from this object's own clock, read when the call runs, so a slow RPC cannot hand out
 * a probe whose deadline already passed. A caller may pass an explicit time instead (AgentRouter's
 * injectable clock, for tests); only the Worker itself can reach this namespace.
 */
import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";

export type CircuitOutcome = "success" | "provider_failure" | "cancelled";

export interface CircuitSettings {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly probeTimeoutMs: number;
}

type Circuit =
  | { state: "closed"; failures: number; inFlight: number }
  | { state: "open"; retryAt: number }
  | { state: "half-open"; expiresAt: number };

/**
 * `generation` changes whenever the circuit is replaced (opened, probed, recreated). An attempt
 * carries the generation it was granted under, so a late result from a replaced circuit is ignored.
 */
interface CircuitRecord {
  readonly generation: number;
  readonly circuit: Circuit | null;
}

const RECORD_KEY = "circuit";
const EMPTY: CircuitRecord = { generation: 0, circuit: null };

export class ProviderCircuitDO extends DurableObject<AppEnv> {
  /** Returns the attempt's generation, or null while the circuit refuses new attempts. */
  acquire(at: number | null, settings: CircuitSettings): number | null {
    const now = at ?? Date.now();
    const { generation, circuit } = this.load();
    if (circuit?.state === "open" && now < circuit.retryAt) return null;
    if (circuit?.state === "half-open" && now < circuit.expiresAt) return null;

    if (circuit?.state === "closed") {
      this.save({ generation, circuit: { ...circuit, inFlight: circuit.inFlight + 1 } });
      return generation;
    }
    const next = generation + 1;
    this.save({
      generation: next,
      circuit: circuit === null
        ? { state: "closed", failures: 0, inFlight: 1 }
        : { state: "half-open", expiresAt: now + settings.probeTimeoutMs },
    });
    return next;
  }

  finish(attempt: number, outcome: CircuitOutcome, at: number | null, settings: CircuitSettings): void {
    const now = at ?? Date.now();
    const { generation, circuit } = this.load();
    if (circuit === null || generation !== attempt) return;

    if (circuit.state === "half-open") {
      if (outcome === "success" && now < circuit.expiresAt) this.save({ generation, circuit: null });
      // A cancelled probe says nothing about the provider: free the probe slot without a new cooldown.
      else if (outcome === "cancelled") this.save({ generation: generation + 1, circuit: { state: "open", retryAt: now } });
      else this.save({ generation: generation + 1, circuit: { state: "open", retryAt: now + settings.cooldownMs } });
      return;
    }
    if (circuit.state !== "closed") return;

    const inFlight = Math.max(0, circuit.inFlight - 1);
    const failures = outcome === "success" ? 0 : circuit.failures + (outcome === "provider_failure" ? 1 : 0);
    if (failures >= settings.failureThreshold) {
      this.save({ generation: generation + 1, circuit: { state: "open", retryAt: now + settings.cooldownMs } });
    } else if (failures === 0 && inFlight === 0) {
      this.save({ generation, circuit: null });
    } else {
      this.save({ generation, circuit: { state: "closed", failures, inFlight } });
    }
  }

  private load(): CircuitRecord {
    return this.ctx.storage.kv.get<CircuitRecord>(RECORD_KEY) ?? EMPTY;
  }

  private save(record: CircuitRecord): void {
    this.ctx.storage.kv.put(RECORD_KEY, record);
  }
}

export type CircuitNamespace = Pick<DurableObjectNamespace<ProviderCircuitDO>, "idFromName" | "get">;

/** Project and provider IDs cannot contain NUL (contract identifier regex), so the name is unambiguous. */
export function circuitStub(namespace: CircuitNamespace, projectId: string, providerId: string): DurableObjectStub<ProviderCircuitDO> {
  return namespace.get(namespace.idFromName(projectId + "\u0000" + providerId));
}
