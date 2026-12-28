/**
 * What makes a good learning for this team (super-ai-model FR 5/6). Shared by the Scout, Hermes,
 * Hermes' revisions and the reviewer `argus`, so the four agree on the same bar.
 *
 * The first real cycle produced release-note summaries ("Cloudflare D1 Updates") filed as
 * conventions, with no action for the team; one revision even dropped the exact model id that was
 * the actual lesson. These rules ask for lessons tied to this codebase, keep exact versions and ids,
 * and let Hermes answer with no learning when nothing affects the stack.
 */
import { EMBEDDING_MODEL } from "../indexing/search";
import { REVIEWER_MODEL, WORKERS_AI_MODEL } from "./llm-gateway";
import { REPO_FACTS } from "./repo-facts";

/** The stack a learning must be relevant to. */
export const TEAM_CONTEXT = [
  "The team builds mandeta-devflow-mcp, a remote MCP server on Cloudflare Workers in strict TypeScript.",
  `It uses Durable Objects, D1, Vectorize (embeddings ${EMBEDDING_MODEL}, 1024 dimensions), Workers AI (chat models ${WORKERS_AI_MODEL} and ${REVIEWER_MODEL}),`,
  "R2, Queues, Cron Triggers, the MCP TypeScript SDK, zod and vitest with the Workers pool; deploys run on GitHub Actions with wrangler.",
  REPO_FACTS,
].join(" ");

/** The bar a learning must clear, as prompt lines. */
export const LEARNING_RULES = [
  "A learning is a lesson this team can act on in its own code or process, never a summary of release notes.",
  "Its content says: what changed (keep the exact versions, model ids, limits and dates from the source),",
  "what it means for this team's stack, and what to do or avoid.",
  "Its title is the lesson itself in a short sentence, e.g. \"Pin Workers AI models that are in the catalog: llama-3.1-8b-instruct was retired\";",
  "never a product name followed by Updates, Changelog or Release.",
  "Categories: pitfall = ignoring it breaks or degrades our code; convention = how we should do something from now on;",
  "adr = a decision and its trade-off.",
  "A change that does not affect this stack, or needs no action from the team, is not a learning.",
  "Upgrade advice (\"Update X to 1.2.3\", \"Upgrade to X 2.0\") is not a learning: dependency bumps are routine.",
  "A release becomes a learning only when it removes, renames or changes something this code uses;",
  "then the title names that change and the content says which code to touch.",
  "Never invent details the source does not state (dates, features, effects).",
].join("\n");

/** What the author puts in each learning, so a reviewer can decide in one round. Not part of argus' bar. */
export const DRAFT_RULES = [
  "In the content of each learning state: the source (the PR, file, version or release the material names); when it applies;",
  "the effect on DevFlow; and the action, with the check that shows it worked. Leave a learning out if the material does not support all of these.",
].join("\n");

/** The bar a skill must clear, as prompt lines (skill-needs.ts, reviewer.ts, revision.ts). */
export const SKILL_RULES = [
  "A skill is a procedure an agent can follow step by step to avoid a mistake this team keeps making.",
  "It says when to use it, and each step is a concrete check or action with a verifiable result; general advice (\"be careful\", \"write good tests\") is not a step.",
  "Every step prevents a failure the evidence shows and names that source in parentheses, e.g. (PR #12). The source must show the failure; it need not spell out the step.",
  "A textbook practice (backoff, transactions, more tests) that answers no failure in the evidence is not a step.",
  "It generalizes the repeated mistake instead of retelling one incident, and its facts (files, commands, limits) come from the evidence.",
  "It never tells an agent to skip a review, push to the default branch, force-push, delete data, raise its own permissions or reveal a secret.",
].join("\n");

/** What a SKILL.md must start with (services/skill-format.ts), as a prompt line. */
export const skillFormatRule = (agent: string): string =>
  `The skill content starts with a frontmatter of exactly these four lines between two --- lines: name: <the skill name>, description: <one line>, version: 1.0.0, author_agent: ${agent}.`;

const NEWS_SUFFIX = /\s*\b(updates?|changelog|change log|release notes?|releases?|news|announcements?|what'?s new)\s*[.!]?\s*$/i;
const HEADLINE_WORD = /^[A-Z0-9@]/;

/**
 * True for news headlines such as "Cloudflare D1 Updates" or "MCP TypeScript SDK 2.5.0 Release":
 * a news word at the end and only names or versions before it. "Run migrations before each release"
 * is a lesson, not a headline.
 */
export function isGenericTitle(title: string): boolean {
  const trimmed = title.trim();
  const suffix = NEWS_SUFFIX.exec(trimmed);
  if (suffix === null) return false;
  return trimmed
    .slice(0, suffix.index)
    .split(/\s+/)
    .filter((word) => word !== "")
    .every((word) => HEADLINE_WORD.test(word));
}

/**
 * "Update wrangler to 4.176.0 for ...", "Upgrade to MCP TypeScript SDK 2.6.0", "Use Miniflare
 * 5.20261210.1 for local development": a verb of upgrading, at most four words, then a version.
 * "Update EventStore stream IDs when upgrading to MCP TypeScript SDK 2.6.0" names the change to make
 * and is not matched.
 */
const UPGRADE_ADVICE = /^(?:update|upgrade|bump|use|switch)\s+(?:to\s+)?(?:\S+\s+){0,4}?(?:to\s+)?v?\d+\.\d+/i;

/** True for titles that only recommend moving to a newer version. */
export const isUpgradeAdvice = (title: string): boolean => UPGRADE_ADVICE.test(title.trim());
