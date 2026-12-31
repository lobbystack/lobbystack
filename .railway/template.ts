// Declares the published LobbyStack template (railway.com/deploy/lobbystack). Railway's CLI and
// API can't apply to a template, so make each change in the dashboard template editor and keep
// this file in step with it. In the template, generated secrets use ${{secret(64)}}; preserve()
// marks them here. `randomString()` in the SDK is a public hash, so it must never produce a secret.
import { bucket, defineRailway, image, preserve, project, service, volume } from "railway/iac";

const TEMPLATE_ID = "c85ce52d-09f7-434e-a3ee-be1da2755622";

export default defineRailway((ctx) => {
  // A template ID never matches a linked project, so `railway config apply` always stops here.
  if (ctx.projectId !== TEMPLATE_ID) {
    throw new Error(`This file declares Railway template ${TEMPLATE_ID}. Change the template in the dashboard template editor.`);
  }
  // The generic images .github/workflows/public-images.yml pushes to GHCR after each main commit
  // that passes CI. Each service redeploys when `latest` moves, inside a nightly 02:00-06:00 UTC window.
  const images = {
    migrate: "ghcr.io/lobbystack/lobbystack-migrator:latest",
    admin: "ghcr.io/lobbystack/lobbystack-admin:latest",
    worker: "ghcr.io/lobbystack/lobbystack-worker:latest",
  };
  const autoUpdates = {
    type: "patch" as const,
    schedule: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, startHour: 2, endHour: 6 })),
  };
  const region = "us-east4-eqdc4a";
  const postgresVolume = volume("postgres-data", { region, sizeMB: 5000 });
  const redisVolume = volume("redis-volume", { region, sizeMB: 1000 });
  const storage = bucket("lobbystack-template", { region: "iad" });

  // Stock image: the migrate service creates the roles (0000_roles.sql) and sets their logins
  // (`bootstrap`). The role passwords live here so every service references one copy.
  const Postgres = service("Postgres", {
    source: { image: "pgvector/pgvector:pg16" },
    replicas: { [region]: 1 },
    networking: { privateNetworkEndpoint: "postgres" },
    volumeMounts: { "/var/lib/postgresql/data": postgresVolume },
    env: {
      // initdb refuses a mount point that contains lost+found, so use a subdirectory.
      PGDATA: "/var/lib/postgresql/data/pgdata",
      POSTGRES_DB: "lobbystack",
      POSTGRES_USER: "postgres",
      POSTGRES_PASSWORD: preserve(),
      LOBBYSTACK_MIGRATOR_PASSWORD: preserve(),
      LOBBYSTACK_AUTH_PASSWORD: preserve(),
      LOBBYSTACK_APP_PASSWORD: preserve(),
      LOBBYSTACK_WORKER_PASSWORD: preserve(),
      LOBBYSTACK_DISPATCHER_PASSWORD: preserve(),
      LOBBYSTACK_READONLY_PASSWORD: preserve(),
    },
  });
  const roleUrl = (role: string, passwordVariable: string) =>
    `postgresql://${role}:\${{Postgres.${passwordVariable}}}@\${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/lobbystack`;

  const Redis = service("Redis", {
    source: { image: "redis:7-alpine" },
    replicas: { [region]: 1 },
    networking: { privateNetworkEndpoint: "redis" },
    volumeMounts: { "/data": redisVolume },
    startCommand: "sh -c 'exec redis-server --bind :: 0.0.0.0 --appendonly yes --maxmemory-policy noeviction --requirepass \"$REDIS_PASSWORD\"'",
    env: { REDIS_PASSWORD: preserve() },
  });
  const redisUrl = "redis://default:${{Redis.REDIS_PASSWORD}}@${{Redis.RAILWAY_PRIVATE_DOMAIN}}:6379";

  // admin's APP_BASE_URL is the one public URL. Every other URL variable references it, so a
  // custom domain means changing only that variable. `${{VAR}}` references the same service.
  const adminOrigin = "https://${{admin.RAILWAY_PUBLIC_DOMAIN}}";
  const s3 = {
    STORAGE_PROVIDER: "s3",
    S3_BUCKET: "${{lobbystack-template.BUCKET}}",
    S3_ENDPOINT: "${{lobbystack-template.ENDPOINT}}",
    S3_REGION: "${{lobbystack-template.REGION}}",
    S3_ACCESS_KEY_ID: "${{lobbystack-template.ACCESS_KEY_ID}}",
    S3_SECRET_ACCESS_KEY: "${{lobbystack-template.SECRET_ACCESS_KEY}}",
    S3_FORCE_PATH_STYLE: "false",
  };
  const runtime = {
    NODE_ENV: "production",
    DEPLOYMENT_MODE: "self_hosted_standard",
    REDIS_URL: redisUrl,
    REDIS_PREFIX: "lobbystack",
  };
  // User-supplied at deploy time. The published template marks these as required inputs.
  const providers = {
    OPENAI_API_KEY: preserve(),
    TWILIO_ACCOUNT_SID: preserve(),
    TWILIO_AUTH_TOKEN: preserve(),
  };

  const migrate = service("migrate", {
    source: image(images.migrate, { autoUpdates }),
    start: "sh -c 'node_modules/.bin/tsx dist/cli.js migrate && node_modules/.bin/tsx dist/cli.js bootstrap && node_modules/.bin/tsx dist/cli.js check && VERIFY_RLS_BEHAVIOR=true node_modules/.bin/tsx dist/cli.js verify-rls'",
    replicas: { [region]: 1 },
    deploy: { restartPolicyType: "NEVER" },
    env: {
      NODE_ENV: "production",
      // Same as Docker Compose: migrations run as the superuser, which needs to create
      // extensions (vector) and objects in the public schema. Runtime services use the scoped roles.
      DATABASE_URL: "postgresql://postgres:${{Postgres.POSTGRES_PASSWORD}}@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/lobbystack",
      LOBBYSTACK_MIGRATOR_PASSWORD: "${{Postgres.LOBBYSTACK_MIGRATOR_PASSWORD}}",
      LOBBYSTACK_AUTH_PASSWORD: "${{Postgres.LOBBYSTACK_AUTH_PASSWORD}}",
      LOBBYSTACK_APP_PASSWORD: "${{Postgres.LOBBYSTACK_APP_PASSWORD}}",
      LOBBYSTACK_WORKER_PASSWORD: "${{Postgres.LOBBYSTACK_WORKER_PASSWORD}}",
      LOBBYSTACK_DISPATCHER_PASSWORD: "${{Postgres.LOBBYSTACK_DISPATCHER_PASSWORD}}",
      LOBBYSTACK_READONLY_PASSWORD: "${{Postgres.LOBBYSTACK_READONLY_PASSWORD}}",
    },
  });

  // admin owns the shared application secrets; worker references them.
  const admin = service("admin", {
    source: image(images.admin, { autoUpdates }),
    healthcheck: "/api/health/ready",
    healthcheckTimeout: 300,
    replicas: { [region]: 1 },
    deploy: { restartPolicyMaxRetries: 3 },
    env: {
      ...runtime,
      ...s3,
      ...providers,
      PORT: "3000",
      HOSTNAME: "::",
      APP_BASE_URL: adminOrigin,
      SITE_URL: "${{APP_BASE_URL}}",
      AUTH_TRUSTED_ORIGINS: "${{APP_BASE_URL}}",
      BETTER_AUTH_USE_SECURE_COOKIES: "true",
      REQUIRE_EMAIL_VERIFICATION: "false",
      // GPT-Live answers browser and phone calls; the worker runs each call.
      LIVE_PROTOTYPE_ENABLED: "true",
      WORKER_INTERNAL_URL: "http://${{worker.RAILWAY_PRIVATE_DOMAIN}}:3002",
      // Optional user input for phone calls: the secret of the OpenAI webhook
      // that points at /api/webhooks/openai/live. See docs/voice/runtime.md.
      OPENAI_WEBHOOK_SECRET: preserve(),
      // The staff answers first webhooks dial this project over SIP. See docs/voice/runtime.md.
      OPENAI_PROJECT_ID: preserve(),
      TWILIO_SMS_WEBHOOK_URL: "${{APP_BASE_URL}}/api/webhooks/twilio/sms",
      TWILIO_STATUS_CALLBACK_URL: "${{APP_BASE_URL}}/api/webhooks/twilio/status",
      // Optional user input for Google Calendar and Google sign-in: an OAuth client from Google Cloud
      // whose authorized redirect URIs are GOOGLE_REDIRECT_URI and APP_BASE_URL/api/auth/callback/google.
      // The worker references all three.
      GOOGLE_CLIENT_ID: preserve(),
      GOOGLE_CLIENT_SECRET: preserve(),
      GOOGLE_REDIRECT_URI: "${{APP_BASE_URL}}/api/calendar/google/callback",
      // Optional user input for Cal.com: a confidential OAuth client whose redirect URI is CALCOM_REDIRECT_URI,
      // and CALCOM_PLACEHOLDER_EMAIL_DOMAIN, a domain with an MX record. Cal.com stays off until all are set.
      CALCOM_CLIENT_ID: preserve(),
      CALCOM_CLIENT_SECRET: preserve(),
      CALCOM_REDIRECT_URI: "${{APP_BASE_URL}}/api/calendar/calcom/callback",
      CALCOM_PLACEHOLDER_EMAIL_DOMAIN: preserve(),
      // Optional user input for Calendly: an OAuth app whose redirect URI is CALENDLY_REDIRECT_URI, its webhook
      // signing key, and a domain for the stand-in invitee address. Calendly stays off until all are set.
      CALENDLY_CLIENT_ID: preserve(),
      CALENDLY_CLIENT_SECRET: preserve(),
      CALENDLY_REDIRECT_URI: "${{APP_BASE_URL}}/api/calendar/calendly/callback",
      CALENDLY_WEBHOOK_SIGNING_KEY: preserve(),
      CALENDLY_PLACEHOLDER_EMAIL_DOMAIN: preserve(),
      // Optional user input for Instagram direct messages: a Meta app with Unified Login (or legacy Instagram Login).
      INSTAGRAM_APP_ID: preserve(),
      INSTAGRAM_APP_SECRET: preserve(),
      INSTAGRAM_REDIRECT_URI: "${{APP_BASE_URL}}/api/integrations/instagram/callback",
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: preserve(),
      INSTAGRAM_LOGIN_CONFIG_ID: preserve(),
      // Other role URLs are built from DATABASE_URL and the role passwords (packages/db roleDatabaseUrl).
      DATABASE_URL: roleUrl("lobbystack_app", "LOBBYSTACK_APP_PASSWORD"),
      LOBBYSTACK_AUTH_PASSWORD: "${{Postgres.LOBBYSTACK_AUTH_PASSWORD}}",
      LOBBYSTACK_WORKER_PASSWORD: "${{Postgres.LOBBYSTACK_WORKER_PASSWORD}}",
      LOBBYSTACK_DISPATCHER_PASSWORD: "${{Postgres.LOBBYSTACK_DISPATCHER_PASSWORD}}",
      BETTER_AUTH_SECRET: preserve(),
      ENCRYPTION_KEY: preserve(),
      INTERNAL_SERVICE_SECRET: preserve(),
      INTERNAL_SERVICE_TOKEN: preserve(),
      NUMBER_CLAIM_TOKEN_SECRET: preserve(),
      NUMBER_TRIAL_MARK_SECRET: preserve(),
      OTP_HASH_SECRET: preserve(),
      WIDGET_SESSION_SECRET: preserve(),
      // Railway's controlled ingress overwrites x-real-ip with the remote
      // client; use it as the single-value per-client attribution header.
      TRUSTED_CLIENT_IP_HEADER: "x-real-ip",
    },
  });

  const worker = service("worker", {
    source: image(images.worker, { autoUpdates }),
    healthcheck: "/health/ready",
    healthcheckTimeout: 300,
    replicas: { [region]: 1 },
    deploy: { restartPolicyMaxRetries: 3 },
    env: {
      ...runtime,
      ...s3,
      ...providers,
      PORT: "3002",
      LIVE_PROTOTYPE_ENABLED: "true",
      // Optional user input for phone calls: the Twilio Elastic SIP trunk that
      // sends calls to OpenAI. New numbers can't be provisioned without it.
      // See docs/voice/runtime.md.
      TWILIO_SIP_TRUNK_SID: preserve(),
      OPENAI_PROJECT_ID: preserve(),
      APP_BASE_URL: "${{admin.APP_BASE_URL}}",
      TWILIO_STATUS_CALLBACK_URL: "${{admin.TWILIO_STATUS_CALLBACK_URL}}",
      // Optional user input for email. Without SMTP_HOST, password reset, verification codes,
      // invites and operator alerts fail. EMAIL_FROM must be an address the SMTP server may send as.
      SMTP_HOST: preserve(),
      SMTP_PORT: "587",
      SMTP_SECURE: "false",
      SMTP_USERNAME: preserve(),
      SMTP_PASSWORD: preserve(),
      EMAIL_FROM: preserve(),
      EMAIL_REPLY_TO: preserve(),
      // Optional user input for website import. Without it, crawling a website fails.
      FIRECRAWL_API_KEY: preserve(),
      // Google Calendar sync and token refresh use the same OAuth client as admin.
      GOOGLE_CLIENT_ID: "${{admin.GOOGLE_CLIENT_ID}}",
      GOOGLE_CLIENT_SECRET: "${{admin.GOOGLE_CLIENT_SECRET}}",
      GOOGLE_REDIRECT_URI: "${{admin.GOOGLE_REDIRECT_URI}}",
      // Cal.com sync, token refresh and webhook registration use the same OAuth client as admin.
      CALCOM_CLIENT_ID: "${{admin.CALCOM_CLIENT_ID}}",
      CALCOM_CLIENT_SECRET: "${{admin.CALCOM_CLIENT_SECRET}}",
      CALCOM_REDIRECT_URI: "${{admin.CALCOM_REDIRECT_URI}}",
      CALCOM_PLACEHOLDER_EMAIL_DOMAIN: "${{admin.CALCOM_PLACEHOLDER_EMAIL_DOMAIN}}",
      // Calendly sync, token refresh and webhook registration use the same OAuth app as admin.
      CALENDLY_CLIENT_ID: "${{admin.CALENDLY_CLIENT_ID}}",
      CALENDLY_CLIENT_SECRET: "${{admin.CALENDLY_CLIENT_SECRET}}",
      CALENDLY_REDIRECT_URI: "${{admin.CALENDLY_REDIRECT_URI}}",
      CALENDLY_WEBHOOK_SIGNING_KEY: "${{admin.CALENDLY_WEBHOOK_SIGNING_KEY}}",
      CALENDLY_PLACEHOLDER_EMAIL_DOMAIN: "${{admin.CALENDLY_PLACEHOLDER_EMAIL_DOMAIN}}",
      // Instagram replies and token refresh use the same Meta app as admin.
      INSTAGRAM_APP_ID: "${{admin.INSTAGRAM_APP_ID}}",
      INSTAGRAM_APP_SECRET: "${{admin.INSTAGRAM_APP_SECRET}}",
      INSTAGRAM_LOGIN_CONFIG_ID: "${{admin.INSTAGRAM_LOGIN_CONFIG_ID}}",
      DATABASE_URL: roleUrl("lobbystack_worker", "LOBBYSTACK_WORKER_PASSWORD"),
      LOBBYSTACK_DISPATCHER_PASSWORD: "${{Postgres.LOBBYSTACK_DISPATCHER_PASSWORD}}",
      ENCRYPTION_KEY: "${{admin.ENCRYPTION_KEY}}",
      OTP_HASH_SECRET: "${{admin.OTP_HASH_SECRET}}",
      INTERNAL_SERVICE_SECRET: "${{admin.INTERNAL_SERVICE_SECRET}}",
      INTERNAL_SERVICE_TOKEN: "${{admin.INTERNAL_SERVICE_TOKEN}}",
    },
  });

  return project("lobbystack-template", {
    resources: [Postgres, Redis, migrate, admin, worker, postgresVolume, redisVolume, storage],
  });
});
