import type { Configuration } from 'lint-staged';

export default {
    '*': 'biome check --write --no-errors-on-unmatched --files-ignore-unknown=true --max-diagnostics=none',
} satisfies Configuration;
