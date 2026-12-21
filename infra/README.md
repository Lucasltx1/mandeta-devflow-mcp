# Orchestration Plane

Run OpenTofu from a cloud management environment and run Compose on the VPS.
The PostgreSQL and LiteLLM ports are internal to Compose. The orchestrator port
binds to loopback by default. Its firewall rule permits only the operator's
source CIDRs. For remote access use a private encrypted link with a fixed
allowlisted source, or a TLS proxy on the allowlisted port with Compose bound
to loopback on a separate port. Keep administrative access on the provider
console or a private management channel.

## Provision

1. Select a VPS adapter. The current implementation supports
   `vps_provider = "hcloud"`. Specify the location, server type, name, public
   SSH key IDs, allowed source CIDRs and volume size in private variables.
2. Create an S3 backend outside this stack with encryption, versioning and
   restricted access. Keep backend settings in a private `*.backend.hcl`
   file. Use the cloud management environment's credential store for the
   backend and the VPS API. Run `tofu -chdir=infra/tofu init -backend-config=/secure/orchestration.backend.hcl`,
   then `tofu -chdir=infra/tofu plan -out=/secure/orchestration.tfplan`.
   Review the ingress and storage changes before applying the plan in an
   authorized deployment.
3. On the VPS, mount the device from the `postgres_volume_device` output
   at `/mnt/orchestration-data`. Add a persistent mount by UUID and verify
   it with `findmnt --mountpoint /mnt/orchestration-data`. Only after mounting,
   create its `postgres` directory with owner `999:999` and mode `0700`.
   Keep the mount point empty when the disk is absent so Compose fails if
   the persistent storage is unavailable.

## Deploy

1. Check out the approved Git revision on the VPS. Set
   `ORCHESTRATOR_VERSION` to its commit SHA. Populate a private
   `/secure/orchestration.env` using the names in `.env.example` and the cloud
   secret store. Set a PostgreSQL database, user and password, and set
   `ORCHESTRATOR_DATABASE_URL` to the matching PostgreSQL DSN using the host
   `postgres` on port 5432. Percent-encode credentials in the DSN. Set the
   orchestrator bearer token to match the control plane.
2. Place a LiteLLM YAML configuration outside the checkout and make it
   readable by UID 10001. Set `LITELLM_CONFIG_PATH` to that location. Define
   the authorized model routes and set `general_settings.master_key` to
   `os.environ/LITELLM_MASTER_KEY`. Inject upstream credentials through the
   protected configuration or the cloud secret store.
3. Check the persistent mount, then run:

   ```sh
   docker compose -f infra/docker-compose.yml --env-file /secure/orchestration.env config -q
   docker compose -f infra/docker-compose.yml --env-file /secure/orchestration.env up -d --build --wait
   ```

   Check `GET /health` through the intended orchestrator endpoint and confirm
   an authenticated request reaches the orchestrator over the encrypted
   route. LiteLLM is reachable from the application network at
   `http://litellm:4000`.

## Roll back

Record each deployed revision and take a PostgreSQL backup before upgrading.
Check out the previous approved revision, set `ORCHESTRATOR_VERSION` to
that revision, and repeat deployment using its configuration. Keep the
database volume attached throughout the application rollback. If database
changes are incompatible, stop writes and restore the pre-upgrade backup in
a separate recovery location before switching traffic. For infrastructure
rollback, plan against the previous revision and inspect the plan for
resource replacement before applying it.
