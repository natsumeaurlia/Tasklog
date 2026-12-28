import { defineConfig } from 'void/config';
import { defaultWorkersAiModel } from './spec/workers-ai.ts';

// The SQLite class belongs to a separate private Worker. A default build has no room resources.
const roomWorker = process.env.TASKLOG_DIAGRAM_ROOM_WORKER;
export default defineConfig({
  inference: {
    bindings: { db: true, storage: true, ai: true },
  },
  routing: {
    notFound: 'single-page-application',
    headers: {
      '/*': [
        'X-Frame-Options: DENY',
        'X-Content-Type-Options: nosniff',
        'Referrer-Policy: strict-origin-when-cross-origin',
        'Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      ],
      '/': ['Cache-Control: no-cache'],
      '/index.html': ['Cache-Control: no-cache'],
      '/drawio-editor.js': ['Cache-Control: no-cache'],
      '/drawio-editor.css': ['Cache-Control: no-cache'],
      '/api/diagrams/*/drawio-editor': ['Referrer-Policy: same-origin'],
      // The CLI sign-in page carries the one-time code in its URL: keep the path/query out of Referer headers, caches and search indexes without tainting same-origin POST Origin.
      '/connect': ['Referrer-Policy: strict-origin', 'Cache-Control: no-store', 'X-Robots-Tag: noindex'],
      '/cli-auth': ['Referrer-Policy: strict-origin', 'Cache-Control: no-store', 'X-Robots-Tag: noindex'],
      // Header rules overwrite the worker's answer, and a later rule wins over `/*`. A file share token must not leave in a Referer.
      '/api/share/files/*': ['Referrer-Policy: no-referrer'],
    },
  },
  worker: {
    compatibility_date: '2026-03-27',
    compatibility_flags: ['nodejs_compat'],
    vars: {
      WORKERS_AI_MODEL: defaultWorkersAiModel,
    },
  },
  cloudflare: {
    name: 'tasklog',
    ...(roomWorker
      ? {
          durable_objects: { bindings: [{ name: 'DIAGRAM_ROOMS', class_name: 'DiagramRoom', script_name: roomWorker }] },
        }
      : {}),
    // To deploy onto a D1 database and an R2 bucket you made yourself, bind them here.
    // Without these, `void deploy` provisions new ones.
    // d1_databases: [
    //   { binding: 'DB', database_name: 'tasklog-db', database_id: '<your D1 database id>', migrations_dir: 'db/migrations' },
    // ],
    // r2_buckets: [{ binding: 'STORAGE', bucket_name: 'tasklog-storage' }],
    //
    // Optional: native Cloudflare AI Search (RAG). Index the R2 bucket with the custom metadata `scope` filterable, so
    // shared memories under `memories/` are searched per audience. Cloudflare Agent Memory, bound as AGENT_MEMORY, is
    // optional as well. See docs/deployment.md.
    // ai_search: [{ binding: 'AI_SEARCH', instance_name: 'tasklog-search' }],
    //
    // Optional: Tasklog Brain semantic search on a 768-dimension cosine index, and Agent Memory. They are used only after
    // an administrator consents in Tasklog Brain settings. See docs/deployment.md.
    // vectorize: [{ binding: 'VECTORIZE', index_name: 'tasklog-brain' }],
    // agent_memory: [{ binding: 'AGENT_MEMORY', namespace: 'tasklog-brain' }],
  },
  // Outgoing mail on your own Cloudflare account: a sender on a zone or mail subdomain you own. `void deploy`
  // then sets up Cloudflare Email and binds it. Without it the app deploys and reports mail as not configured.
  // email: { from: 'Tasklog <noreply@mail.example.com>' },
});
