export const MAX_RELEASE_BYTES = 24 * 1024 * 1024;

export interface Installer {
  publicKey: string;
  version: string;
  buildId: string;
  migrations: string;
  names: string[];
  model: string;
}
export interface Release {
  format: number;
  version: string;
  buildId: string;
  commit: string;
  from: string | null;
  migrations: string;
  names: string[];
  integrity: string;
  model: string;
}
export interface Bundle {
  modules: Record<string, string>;
  assets: Record<string, { hash: string; size: number; type: string; data: string }>;
  migrations: Record<string, string[]>;
  compatibility_date: string;
  compatibility_flags: string[];
  routing: { run_worker_first: string[]; not_found_handling: string };
}
export interface Target {
  account: string;
  name: string;
  database: string;
  bucket: string;
  jurisdiction?: string;
  origin: string;
  runnerId: string;
  previousRunnerId?: string;
  installer: Installer;
}
export interface UpdaterEnv {
  DB: D1Database;
  TARGET: Target;
  UPDATE_TOKEN: string;
}
