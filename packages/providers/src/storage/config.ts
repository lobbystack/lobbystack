/** Which storage backend the settings choose: STORAGE_PROVIDER, or s3 when any S3_* setting is set. */
export function configuredStorageProvider(source: Record<string, string | undefined>): "local" | "s3" | string {
  if (source.STORAGE_PROVIDER) return source.STORAGE_PROVIDER;
  if (source.S3_ENDPOINT || source.S3_BUCKET || source.S3_REGION || source.S3_ACCESS_KEY_ID || source.S3_SECRET_ACCESS_KEY) return "s3";
  return "local";
}
