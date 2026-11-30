import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { retryTransient } from './api-error';

/** `onError`: called for every failed query and mutation (the app's 2FA re-check hook). */
export function createQueryClient(options: { onError?: (error: Error) => void } = {}): QueryClient {
  const onError = options.onError;
  return new QueryClient({
    ...(onError && {
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: retryTransient, // a 403/404/422 will not change on retry
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false, // use `useApiMutation`, which retries with the same Idempotency-Key
      },
    },
  });
}
