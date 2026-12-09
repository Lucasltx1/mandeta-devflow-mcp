export interface WorkerEnv extends Env {
  ADMIN_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  DISPATCH_SECRET?: string;
}

export interface AgentRow {
  id: string;
  name: string;
  family: string;
  specialties: string;
  max_weight: "light" | "heavy";
  daily_quota: number;
  used_quota: number;
  quota_period: string | null;
  dispatch_url: string | null;
  active: 0 | 1;
}
