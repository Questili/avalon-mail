// Import first in a test of the AI controls: they are kept, but hidden by utils/features.js.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/utils/features.js')) return { format: 'module', shortCircuit: true, source: 'export const AI_SHOWN = true;' };
    return nextLoad(url, context);
  },
});
