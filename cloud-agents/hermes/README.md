# hermes-cloud-agent

Pilot for the `cloud-agents-nemotron-pilot` project (task 2). It runs [Hermes Agent](https://github.com/NousResearch/hermes-agent) v1.0.0 in a Cloudflare Container, using the official image `nousresearch/hermes-agent:v1.0.0` pinned by digest. The model is NVIDIA Nemotron 3.5 Super via NIM, set in `model.default` of [hermes-config.yaml](hermes-config.yaml). Hermes connects to devflow-cloud with its own agent credential.

This Worker is separate from the root devflow-cloud Worker. `deploy.yml` never deploys it, and CI only builds it (`wrangler deploy --dry-run`). It is published only through the manual workflow `deploy-hermes.yml`, from `main`.

## Running without Cloudflare Containers (GitHub Actions)

Containers needs the Workers Paid plan. Until the account has it, the pilot runs Hermes on a GitHub-hosted runner with the manual workflow `Hermes agent run` (`.github/workflows/hermes-agent-run.yml`). It uses the same pinned image (read from the [Dockerfile](Dockerfile)), [hermes-config.yaml](hermes-config.yaml) and fixed prompt ([scripts/runner-prompt.mjs](scripts/runner-prompt.mjs), which reuses `src/policy.ts`).

1. Set the repository secrets in GitHub → Settings → Secrets and variables → Actions:
   - `DEVFLOW_MCP_URL`: the devflow-cloud `/mcp` URL.
   - `HERMES_DEVFLOW_TOKEN`: the `hermes` token of `MCP_AGENT_TOKENS`.
   - `HERMES_NVIDIA_API_KEY`: your NIM key.
2. Run `gh workflow run hermes-agent-run.yml --ref main -f task=<seq>`. Leave out `-f task` to claim the next task assigned to `hermes`. Add `-f project=<slug>` to use another devflow-cloud project; the default is `cloud-agents-nemotron-pilot`. Only one run executes at a time; a new run waits for the current one. The `check-model` job first asks the model for one tool call and stops the run if it fails; started from another branch, the workflow runs only this check.
3. The run log shows Hermes' reply: `DELIVERED <seq> <pr_url>`, `BLOCKED <seq> <reason>` or `NO_TASK ...`. Confirm with `project_status`: a delivered task is in `REVIEW` with `implementedBy: hermes` and a PR from the task's `hermes/<project>-<seq>` branch. Another family reviews it with `review_task`; the PR merges automatically after a trusted DevFlow approval for the current head and successful CI.

Trade-off: there is no outbound proxy on the runner. The `hermes` token and the NIM key are inside the container, and only Hermes' config limits the tools. The token is still an agent token, so devflow-cloud refuses operator tools; git writes outside the `hermes/<project>-<seq>` branch of a task Hermes holds; PRs against anything but the default branch; the default branch and `.github/`. `hermes` is in probation, so every delivery goes to review, and REVIEW needs the open PR of the task's own branch, in this repository and into the default branch.

## How it works

- `POST /run` (with `Authorization: Bearer $RUN_TOKEN`, and a body of `{}` or `{"task": n}`) starts the container if needed and runs `hermes -z "<prompt>"`. The prompt is fixed in [src/policy.ts](src/policy.ts). It asks Hermes to claim one task (`claim_task`, with `agent = HERMES_AGENT_ID`), read the context, commit on `hermes/<project>-<seq>`, open a PR and call `complete_task` with `REVIEW` (or `BLOCKED`). If the branch already exists (a rework, or an earlier run that stopped) it keeps it; it looks up an open PR from that branch with `list_pull_requests`, following every page and skipping PRs marked `fromFork`, and opens none if there is one. If the task's PR is another one, only a fork PR uses the branch, or `complete_task` refuses the PR (for example, another base), it reports BLOCKED. It cannot run the task's `verify`, so its report says so. Callers can choose only the task number.
- After a timeout or an unclear error on a write call (`create_branch`, `commit_files`, `open_pull_request` or `complete_task`), Hermes checks `project_status` for the task status and `prUrl`, `get_file` with the branch as ref for the commit, and `list_pull_requests`, then repeats only the missing step. It sends a checkpoint with every heartbeat (step done, next action). The turn ends with `complete_task`: `REVIEW` with the pull request url and a report, or `BLOCKED` naming the tool, the exact error, what is done and what would unblock it.
- The container starts with `enableInternet: false`. Every HTTP/HTTPS request goes through the `Outbound` entrypoint, which allows only HTTPS to `integrate.api.nvidia.com` and to the host of `DEVFLOW_MCP_URL`. It also replaces `Authorization` with the matching secret. The container only sees placeholders, so a prompt injection cannot exfiltrate the keys.
- The proxy injects the devflow bearer only on the exact `DEVFLOW_MCP_URL` origin and path, using `GET`, `POST` or `DELETE`. It injects the NIM key only under `/v1/`.
- Every MCP `POST` body is inspected in the Worker before it leaves ([`checkMcpBody`](src/policy.ts)). The only messages that pass are:
  - the handshake (`initialize`, `notifications/*`), `ping` and `tools/list`;
  - `tools/call` for the tools in `ALLOWED_MCP_TOOLS` (`claim_task`, `project_status`, `get_context_pack`, `get_tree`, `get_file`, `list_pull_requests`, `heartbeat_task`, `create_branch`, `commit_files`, `open_pull_request`, `complete_task`), when `project_slug` and `agent` are the configured ones;
  - only branches named `hermes/<project>-<seq>` for the configured project in `create_branch`, `commit_files`, `open_pull_request` and `complete_task.branch_name`, and `open_pull_request` without `base`;
  - `complete_task` only with status `REVIEW` (with a `pr_url`) or `BLOCKED`.

  The agent token can do more (for example `review_task`, `comment_pr` or `save_memory`), so the Worker enforces this allowlist rather than relying on Hermes. `hermes-config.yaml` sets the same list so Hermes does not offer the other tools to the model.
- Intercepts are registered before `start()`, because the HTTPS intercept must exist for the Containers CA to be mounted. If an instance finds the container running without having confirmed the intercepts itself, it destroys and restarts it.
- Hermes runs as the image's non-root `hermes` user (uid 10000), as on the runner: it refuses to run its gateway as root inside the official image. `HERMES_ALLOW_ROOT_GATEWAY` is not set. `container.exec()` starts [run-hermes.sh](run-hermes.sh) as root, which:
  - pins `PATH` to the system dirs and uses absolute paths, and runs no Python. The image's `PATH` puts `/opt/data/.local/bin`, which the agent can write, first. So does the `/workspace` cwd: nothing the agent plants there runs as root;
  - rebuilds `/etc/hermes-cloud/tls/ca-bundle.pem` from certifi's roots plus the Containers CA. certifi's `cacert.pem` links to it (see the [Dockerfile](Dockerfile)), and `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE` point at it. It is root-owned and world-readable, so Hermes trusts the CA even if the mounted CA file is unreadable by uid 10000, and cannot change what it trusts;
  - gives `HERMES_HOME` (`/opt/data`) to `hermes`, without writing inside it as root;
  - drops to `hermes` with `setpriv`, which clears supplementary groups and all capabilities (inheritable, ambient and bounding) and sets `no_new_privs`. As `hermes` it copies the config and runs `hermes -z`, with `HOME=/opt/data` and `XDG_RUNTIME_DIR=/opt/data/.runtime`, because the image's `/tmp/hermes-runtime` is root-only.

  The image build fails if the `hermes` user (uid 10000) or `setpriv` is missing. [scripts/image-test.sh](scripts/image-test.sh), run by CI, builds the image and runs the wrapper the way `container.exec()` does, with a stand-in `hermes`. It asserts uid 10000 with no capabilities and `no_new_privs`, writable `HERMES_HOME` and `XDG_RUNTIME_DIR`, and real TLS handshakes through the bundle with a CA file that hermes cannot read. It also checks that look-alike commands planted by the agent never run as root on the next run.
- `GET /health` returns `{"ok": true}` and nothing else.

## Commands

```sh
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run   # needs a running Docker daemon: it builds the image
sh scripts/image-test.sh        # needs Docker and openssl: non-root, TLS and PATH checks in the image
```

## Provisioning (operator)

1. In devflow-cloud, add the family `hermes` to the `MCP_AGENT_TOKENS` secret with a new token of at least 32 characters. Keep the existing families unchanged. That token is the agent's own credential: it can act only as `hermes` and gets `forbidden` on operator tools.
2. Create or reassign a task in `cloud-agents-nemotron-pilot` (or another project, passed to the runner as `-f project=<slug>`) with `assignee = hermes`. `claim_task` checks the assignee.
3. In this directory, set the secrets:
   ```sh
   npx wrangler secret put DEVFLOW_MCP_URL      # https://<devflow-cloud host>/mcp
   npx wrangler secret put DEVFLOW_AGENT_TOKEN  # the hermes token from step 1
   npx wrangler secret put NVIDIA_API_KEY
   npx wrangler secret put RUN_TOKEN            # >= 32 random chars
   ```
4. Deploy using one of these, both of which need a Workers Paid plan for Containers:
   - **GitHub Actions:** the manual workflow `Deploy Hermes cloud agent` (`.github/workflows/deploy-hermes.yml`) runs only from `main`. It runs CI and then `wrangler deploy` on a runner that has Docker. Start it with `gh workflow run deploy-hermes.yml --ref main`. The repository secret `CLOUDFLARE_API_TOKEN` needs Workers Scripts edit and Containers edit.
   - **Locally:** run `npx wrangler deploy` in this directory. This needs a running Docker daemon.

   After the first deploy, the image takes a few minutes to provision. Check it with `npx wrangler containers list`.
5. Accept the deploy with `curl -X POST -H "Authorization: Bearer $RUN_TOKEN" https://hermes-cloud-agent.<subdomain>.workers.dev/run -d '{}'`. A pass is `exitCode: 0` with `DELIVERED ...` in `stdout`, and the task in `REVIEW` with `implementedBy: hermes` in `project_status`. The Worker logs `outbound.allowed` and `outbound.denied` show every host the container tried to reach.

Rollback: run `npx wrangler delete` in this directory and remove `hermes` from `MCP_AGENT_TOKENS`.
