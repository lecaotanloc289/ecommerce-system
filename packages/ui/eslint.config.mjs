// @repo/ui ESLint: the shared type-checked base from @repo/config + React hooks rules (as in
// @apps/admin). The project service picks tsconfig.json for every file under src/.
import base from '@repo/config/eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default [...base, { ignores: ['*.mjs'] }, reactHooks.configs.flat['recommended-latest']];
