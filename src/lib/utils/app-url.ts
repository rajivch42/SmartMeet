/**
 * Resolves the application's public base URL cleanly across local dev and Vercel deployments.
 * Falls back to Vercel's automatically injected hostnames when NEXT_PUBLIC_APP_URL is unset or still localhost.
 */
export function getPublicAppUrl(): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  const isLocal = configured.includes('localhost') || configured.includes('127.0.0.1');

  if (configured && !isLocal) {
    return configured;
  }

  const vercelProdUrl = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim().replace(/\/$/, '');
  if (vercelProdUrl) {
    return vercelProdUrl.startsWith('http') ? vercelProdUrl : `https://${vercelProdUrl}`;
  }

  const vercelUrl = (process.env.VERCEL_URL || '').trim().replace(/\/$/, '');
  if (vercelUrl) {
    return vercelUrl.startsWith('http') ? vercelUrl : `https://${vercelUrl}`;
  }

  return configured || 'http://localhost:3000';
}
