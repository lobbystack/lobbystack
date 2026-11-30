/**
 * Names the deployment, such as `production` or `staging`, for error reports
 * and for code that should act only in production. The Dokploy release bakes
 * `DEPLOYMENT_ENVIRONMENT` into each admin image, Railway sets
 * `RAILWAY_ENVIRONMENT_NAME`, and any other deployment falls back to
 * `NODE_ENV`, which a production build sets to `production`.
 */
export function deploymentEnvironment(env: Record<string, string | undefined> = process.env): string {
  return env.DEPLOYMENT_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.NODE_ENV || "development";
}
