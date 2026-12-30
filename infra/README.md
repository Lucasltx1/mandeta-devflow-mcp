# Orchestrator deployment

The Docker web service runs on Render Free in Ohio. Its PostgreSQL checkpoints
live on Supabase Free in East US (Ohio, `us-east-2`). Model requests use the
existing Model Gateway in the Worker.

## Supabase

1. Create a Free project in East US (Ohio), or use the existing
   `mandeta-devflow-orchestrator` project in that region.
2. Open **Connect**, select **Session pooler**, and copy the PostgreSQL URI
   for port `5432`. Use the pooler username shown in the dashboard, including
   its project suffix. Percent-encode special characters in the database
   password and add `sslmode=require` to the URI query string. For certificate
   verification, use `sslmode=verify-full` with the appropriate CA certificate.
   The checkpointer uses a session advisory lock during startup, so it needs
   a session connection.
3. Use a database role that can create and update objects in
   `orchestrator_checkpoints`. Keep that schema outside the schemas exposed
   through the Supabase Data API.

Free projects can pause after about seven days of low database activity. In
the Supabase dashboard, open the paused project, choose **Resume project**,
and wait for it to become available. If the orchestrator failed to start
while the database was paused, restart it after the pooler is available.
[Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres)
· [Project pausing and recovery](https://supabase.com/docs/guides/platform/free-project-pausing)

## Render

1. After CI passes for the intended `main` revision, open **New > Blueprint**
   in Render and connect the repository through the GitHub integration.
   Select `main` and confirm the detected root `render.yaml`, the Free plan
   and the Ohio region before applying the Blueprint.
2. Supply the Session pooler URI as `ORCHESTRATOR_DATABASE_URL` and a bearer
   token of at least 32 characters as `ORCHESTRATOR_AUTH_TOKEN` in Render's
   secret prompts. Store the same bearer token as a secret in the calling
   Worker. The Supabase dashboard manages the database password. The Worker
   needs the bearer token and the Render service URL.
3. Confirm the service becomes healthy at its HTTPS `/health` endpoint.
   Render forwards traffic to port `8000`, where the Dockerfile starts
   Uvicorn on `0.0.0.0`. API routes require the bearer token.

The Blueprint uses `autoDeployTrigger: checksPass`. A push or merge to
`main` can trigger an automatic deploy after Render detects passing checks
for the new commit. With zero detected checks or a failing check, Render
does not auto-deploy. Confirm green CI for the exact commit before initial
setup or any manual deploy.

`buildFilter` limits auto-deploys to changes under `orchestrator/`, except
its README, tests and `pyproject.toml`, which are not part of the image.
A deploy can interrupt a V3 run in progress, so other commits should not
cause one. Paths start at the repository root. If `dockerContext` changes,
update the filter with it. Manual deploys and service configuration changes
ignore the filter, and Render always processes changes to `render.yaml`.
Removing `buildFilter` from the file clears the filter in Render at the next
sync.
[Build filters](https://render.com/docs/monorepo-support#setting-build-filters)
· [Blueprint reference](https://render.com/docs/blueprint-spec)
· [Render deploy behavior](https://render.com/docs/deploys)

Free web services spin down after 15 minutes without inbound traffic.
Allow about a minute for the first request after idle.
[Render Free limits](https://render.com/docs/free)

## Daily check

The Worker calls `GET /status` once per UTC day, at 09:00, from its 30-minute cron
(`src/services/orchestrator-watch.ts`). `ORCHESTRATOR_URL` is a variable in the
Worker configuration. The check stays off, with an `orchestrator.watch.disabled`
log line, until the Worker has the same bearer token as Render. Paste it at the prompt:

```bash
npx wrangler secret put ORCHESTRATOR_AUTH_TOKEN
```

Notices appear under `notices` in the operator tool `list_operator_actions`.
Each one is updated while the condition lasts and gets `resolvedAt` at the
first daily check that finds it gone.

| Notice | Meaning | What to check |
|---|---|---|
| `orchestrator_unavailable` | The check ended without a valid answer (up to 5 failed attempts in a row), or the token was refused | Open `/health`. If it fails, read the deploy and logs in Render. In both cases look for a paused project in the Supabase dashboard and resume it as described above. If the token was refused, store the same value in Render and in the Worker |
| `orchestrator_sweep_failed` | The latest retention sweep failed, entirely or for some threads, or the service did not report the result of its first sweep during the check | Find the retention error, or a sweep that is still running, in the Render logs. A restart runs a new sweep |
| `orchestrator_database_size` | The database is above 80% of the 500 MB of the Free plan | Compare `checkpoint_schema_size_bytes` with the total from `/status`, then review the retention period before the limit is reached |

While the service is unavailable the sweep notice keeps its state, and so does
the database notice unless the service answered earlier in the same check. The
result of a sweep is only in the memory of the service, so the check waits up
to 12 minutes for the first sweep after a cold start, asking once a minute. The
check queries the database, which counts as
activity, but it does not guarantee that Supabase keeps the project running.

## Rollback

In Render, open the service's **Deploys** page and choose **Rollback** next
to a previous successful deploy. Free services offer rollback to the two
most recent previous deploys. Dashboard rollback disables auto-deploy.
Restore **After CI Checks Pass** once the fix is ready.

Supabase retains the live checkpoint data and schema. Render rollback
reuses an application build, so confirm that build can read the current
checkpoint schema. If a database change is incompatible, stop writes and
recover from a compatible backup before resuming traffic.
[Render rollbacks](https://render.com/docs/rollbacks)
