import { execFileSync } from 'node:child_process';
import worker from 'tasklog-cli/dist/server/ssr/wrangler.json' with { type: 'json' };

// The button provisions the database before this script runs. Apply the schema before serving requests.
execFileSync('wrangler', ['d1', 'migrations', 'apply', 'DB', '--remote'], { stdio: 'inherit' });
// Each release ships the schedules its Worker handles.
execFileSync('wrangler', ['deploy', '--triggers', ...worker.triggers.crons], { stdio: 'inherit' });
