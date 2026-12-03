# Staging on Railway

Project `healthflow-staging`, environment `staging`. Demo data, simulated providers (HealthPay, Cequens, storage,
antivirus), real Keycloak sign-in with TOTP. Production stays on the DigitalOcean/Vercel plan in `deploy.md`.

| Service | Source | Notes |
|---|---|---|
| Postgres | `ghcr.io/railwayapp-templates/postgres-ssl:16` | App database (volume). |
| keycloak-db | same image | Keycloak's database (volume). |
| Redis | `redis:8.2` | Cache, rate limits, BullMQ. |
| clamav | `clamav/clamav:1.4` + volume for signatures | Upload scanning (`AV_MODE=clamd`); the API logs `clamd check passed` at start. |
| files (bucket) | Railway storage bucket | Patient documents and signatures (`STORAGE_MODE=s3`, `S3_FORCE_PATH_STYLE=false`); the API logs `object storage check passed` at start. |
| api | `apps/api/Dockerfile` | Pre-deploy: `node packages/db/dist/release-cli.js` (migrations, reference data, demo organisation once with `HF_SEED_DEMO=1`). Health `/health`. |
| worker | `apps/api/Dockerfile`, start `node apps/worker/dist/main.js` | Scheduled jobs. |
| keycloak | `infra/keycloak/Dockerfile` | Imports `realm-healthflow-staging.json` on first start. |
| site | `infra/docker/web.Dockerfile`, `APP=site` | Patient website. |
| console | `infra/docker/web.Dockerfile`, `APP=console` | Staff console, `AUTH_MODE=oidc`. |

Public URLs: api `api-staging-ff474303.up.railway.app`, keycloak `keycloak-staging-896923b8.up.railway.app`,
site `site-staging-2bb92172.up.railway.app`, console `console-staging-2e8d0a72.up.railway.app`.

## Wiring
- Railway runs the pre-deploy command without a shell (`&&` is not interpreted), hence the single release script.
- Secrets are Railway variables; values shared by several services are environment-level shared variables
  (`CLIENT_IP_SECRET`, `HF_KC_CONSOLE_SECRET`, `HF_KC_ADMIN_SECRET`, `HF_DB_APP_PASSWORD`, `HF_KC_STAFF_TEMP_PASSWORD`),
  referenced as `${{shared.NAME}}`. Database and Redis URLs are references to those services.
- The site and console call the API over the private network (`http://${{api.RAILWAY_PRIVATE_DOMAIN}}:4000`); the API
  listens on `::` for that reason.
- Keycloak resolves the realm placeholders (`HF_CONSOLE_URL`, client secrets, temporary staff password) from its
  variables at import. The realm is imported once: later edits to the realm file need the realm deleted in the
  Keycloak admin console (or a fresh keycloak-db) to take effect.

## Signing in
- Staff: the console's "Sign in with organisation SSO" goes to Keycloak. Demo staff usernames are the seeded emails
  (e.g. `owner@demo.healthflow.eg`); the first password is the shared variable `HF_KC_STAFF_TEMP_PASSWORD` (Railway →
  project → Variables). First sign-in asks for a new password and an authenticator app, then one more sign-in with a code.
- Keycloak admin: `https://keycloak-staging-896923b8.up.railway.app/admin`, user `hf-admin`, password in the keycloak
  service variable `KC_BOOTSTRAP_ADMIN_PASSWORD`.
- Patients: sign-in codes are sent as real SMS through Cequens (sender `HealthPay`, `CEQUENS_ACCESS_TOKEN` on the api
  service). The test number `OTP_TEST_NUMBERS` (fixed `OTP_TEST_CODE`, no SMS) still works for automated checks.

## Verified on this environment (2026-11-26)
- Migrations, reference data and demo seed ran; the public site lists the demo doctors.
- Staff sign-in end to end: temporary password → authenticator enrolment → new password → one more sign-in with a
  code → console home; the API answered through the console with the staff member's role.
- Re-authentication for clinical sign-off (prompt=login, password and code again) keeps the session valid with a
  fresh `auth_time`.
- Worker scheduler running on Redis (BullMQ).
- Real SMS (Cequens) to a handset, Arabic as hex UCS-2; ClamAV scanning (EICAR test caught at start).
- Backups: Railway volume backups daily and weekly for Postgres, daily for keycloak-db.
- Fixes this needed, all in the repository: AMR mapper and standard client scopes in the realm, AMR `maxAge` 12 hours,
  console re-authentication without `max_age=0`, Keycloak session ended after enrolment, single release script.
- Keycloak's brute-force protection locks an account after repeated failures; unlock it in the admin console
  (Users → the user → "Temporarily locked").

## Limits of this environment
- Payments, WhatsApp, e-receipts, telemedicine and AI run against fakes.
- Cequens delivery receipts are not arriving yet: "Push DLR" has to be enabled on the Cequens account, after which
  messages move from `sent` to `delivered`/`failed`.
