/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * API origin, e.g. `http://localhost:3001` (public — shipped in the bundle). Unset in the
   * deployed build: the app then calls `/v1` on its own origin (see `env.ts`).
   */
  readonly VITE_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
