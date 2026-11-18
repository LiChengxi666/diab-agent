import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const harness = fileURLToPath(new URL('..', import.meta.url));
await build({
  absWorkingDir: harness, entryPoints: ['src/goal-shared.ts'], outfile: 'dist/goal-shared.mjs',
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  banner: {js: 'import {createRequire as nodeRequire} from "node:module"; const require = nodeRequire(import.meta.url);'},
  plugins: [{name: 'goal-platform', setup(builder) {
    builder.onResolve({filter: /^(?:@react-native-async-storage\/async-storage|\.\/goalNative)$/}, () =>
      ({path: '../src/goal-platform.mjs', external: true}));
  }}],
});
