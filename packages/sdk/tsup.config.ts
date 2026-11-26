import { tsupPreset } from '@repo/config/tsup';

// One entry per public subpath (see package.json `exports`). `proxy` stays a bundle of its own so
// the edge functions importing `@repo/sdk/proxy` do not load the API client or `@repo/core`.
export default tsupPreset({ entry: ['src/index.ts', 'src/proxy.ts'] });
