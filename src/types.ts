export interface WorkerEnv extends Env {
  ADMIN_TOKEN?: string;
}

export interface AgentRow {
  id: string;
  name: string;
  family: string;
  specialties: string;
  max_weight: "light" | "heavy";
  daily_quota: number;
  used_quota: number;
  active: 0 | 1;
}
