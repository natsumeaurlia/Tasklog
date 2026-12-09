import { defineConfig } from 'void/config';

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
      // These paths hold a file share token, so no Referer may carry one. A later rule wins over `/*`.
      '/api/share/files/*': ['Referrer-Policy: no-referrer'],
      // The CLI sign-in page carries the one-time code in its URL: keep it out of Referer headers, caches and search indexes.
      '/cli-auth': ['Referrer-Policy: no-referrer', 'Cache-Control: no-store', 'X-Robots-Tag: noindex'],
    },
  },
  worker: {
    compatibility_date: '2026-03-27',
    compatibility_flags: ['nodejs_compat'],
    vars: {
      WORKERS_AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    },
  },
  cloudflare: {
    name: 'tasklog',
    // To deploy onto a D1 database and an R2 bucket you made yourself, bind them here.
    // Without these, `void deploy` provisions new ones.
    // d1_databases: [
    //   { binding: 'DB', database_name: 'tasklog-db', database_id: '<your D1 database id>', migrations_dir: 'db/migrations' },
    // ],
    // r2_buckets: [{ binding: 'STORAGE', bucket_name: 'tasklog-storage' }],
    //
    // Optional: native Cloudflare AI Search (RAG).
    // ai_search: [{ binding: 'AI_SEARCH', instance_name: 'tasklog-search' }],
  },
  // Outgoing mail on your own Cloudflare account: a sender on a zone or mail subdomain you own. `void deploy`
  // then sets up Cloudflare Email and binds it. Without it the app deploys and reports mail as not configured.
  // email: { from: 'Tasklog <noreply@mail.example.com>' },
});
