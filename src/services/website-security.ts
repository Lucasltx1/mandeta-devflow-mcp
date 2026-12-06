import { invalid, reqString } from "./errors";

export const WEBSITE_SECURITY_CRITERIA = {
  input_output: "Valide entradas no servidor e use escape contextual ou sanitização segura para conteúdo exibido.",
  access_control: "Verifique autenticação e autorização no servidor, incluindo acesso entre usuários. Proteja sessões e operações sensíveis conforme a arquitetura.",
  privacy: "Mantenha segredos fora do cliente, do repositório e dos logs. Limite a coleta e exposição de dados.",
  browser: "Verifique HTTPS, políticas de origem e cabeçalhos de segurança aplicáveis no ambiente de entrega.",
  delivery: "Verifique dependências e registre testes de caminhos permitidos e recusados para os controles aplicáveis.",
} as const;

export function websiteSecurityFlag(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw invalid(`${field} must be a boolean`);
  return value;
}

/** Explain how each applicable control was checked, or why it does not apply. */
export function formatWebsiteSecurityEvidence(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("website_security_evidence is required to approve a website security task");
  }
  const evidence = value as Record<string, unknown>;
  return ["Website security evidence", ...Object.keys(WEBSITE_SECURITY_CRITERIA).map((key) =>
    `- ${key}: ${reqString(evidence[key], `website_security_evidence.${key}`, 1_000)}`,
  )].join("\n");
}
