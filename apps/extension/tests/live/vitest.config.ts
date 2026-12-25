import tsconfigPaths from 'vite-tsconfig-paths';
import { mergeConfig } from 'vitest/config';

import base from '@ungate/dev-kit/vitest';

export default mergeConfig(base, {
	plugins: [tsconfigPaths()],
	test: {
		dir: 'tests/live',
		fileParallelism: false,
		passWithNoTests: false
	}
});
