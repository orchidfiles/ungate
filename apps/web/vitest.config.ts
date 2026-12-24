import baseConfig from '@ungate/dev-kit/vitest';
import { mergeConfig } from 'vitest/config';

import viteConfig from './vite.config';

export default mergeConfig(mergeConfig(viteConfig, baseConfig), {
	test: {
		dir: 'tests/unit'
	}
});
