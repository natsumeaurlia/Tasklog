import { resolve } from 'node:path';
import { build as viteBuild, defineConfig } from 'vite';
import { voidPlugin } from 'void';

const persistTo = process.env.TASKLOG_PERSIST_TO;

const releaseId = process.env.TASKLOG_RELEASE_BUILD_ID;
const build = {
  buildId: releaseId || (process.env.TASKLOG_LOCAL_BUILD_ID ??= crypto.randomUUID()),
  distribution: releaseId ? 'official' : process.env.NODE_ENV === 'development' ? 'dev' : 'custom',
};

export default defineConfig({
  define: { __TASKLOG_BUILD__: JSON.stringify(build) },
  plugins: [
    voidPlugin(persistTo ? { persistTo } : {}),
    {
      name: 'tasklog-drawio-editor',
      apply: 'build',
      async generateBundle() {
        if (this.environment.name !== 'client') return;
        // Compile the optional iframe host as its own graph. A second entry in
        // the SPA graph changes the common chunks an ordinary issue downloads.
        const built = await viteBuild({
          configFile: false,
          publicDir: false,
          logLevel: 'warn',
          build: {
            write: false,
            target: 'es2022',
            rolldownOptions: {
              input: resolve('src/diagrams/formats/editor-page.ts'),
              output: {
                entryFileNames: 'drawio-editor.js',
                chunkFileNames: 'assets/drawio-entry-[name]-[hash].js',
                assetFileNames: 'assets/drawio-entry-[name]-[hash][extname]',
              },
            },
          },
        });
        for (const bundle of Array.isArray(built) ? built : [built]) {
          if (!('output' in bundle)) throw new Error('draw.io editor did not produce assets');
          for (const item of bundle.output) {
            this.emitFile({ type: 'asset', fileName: item.fileName, source: item.type === 'asset' ? item.source : item.code });
          }
        }
      },
    },
    {
      name: 'tasklog-build',
      transformIndexHtml() {
        return [{ tag: 'meta', attrs: { name: 'tasklog-build', content: build.buildId } }];
      },
    },
  ],
  build: {
    target: 'es2022',
  },
  server: {
    port: Number(process.env.PORT) || 8787,
    strictPort: true,
  },
});
