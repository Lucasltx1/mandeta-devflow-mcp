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
[Blueprint reference](https://render.com/docs/blueprint-spec)
· [Render deploy behavior](https://render.com/docs/deploys)

Free web services spin down after 15 minutes without inbound traffic.
Allow about a minute for the first request after idle.
[Render Free limits](https://render.com/docs/free)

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
