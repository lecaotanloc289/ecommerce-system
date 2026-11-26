import type { StreamProviderConfig } from '@repo/streaming';
import type { Env } from '../env';

/** `createStreamProvider` config from the worker env (validated by `parseEnv`). */
export function streamProviderConfig(env: Env): StreamProviderConfig {
  if (env.LIVE_STREAM_PROVIDER === 'fake') return { provider: 'fake' };
  const accountId = env.CLOUDFLARE_STREAM_ACCOUNT_ID;
  const apiToken = env.CLOUDFLARE_STREAM_API_TOKEN;
  const customerCode = env.CLOUDFLARE_STREAM_CUSTOMER_CODE;
  // Guaranteed by parseEnv; re-checked so the types narrow without casts.
  if (accountId === undefined || apiToken === undefined || customerCode === undefined) {
    throw new Error('Cloudflare Stream env vars are required when LIVE_STREAM_PROVIDER=cloudflare');
  }
  return { provider: 'cloudflare', accountId, apiToken, customerCode };
}
