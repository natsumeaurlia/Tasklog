import { defineConfig } from 'vite';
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
