export interface UpdateJob {
  id: string;
  target_version: string;
  status: 'queued' | 'checking' | 'switching' | 'verifying' | 'unknown' | 'done' | 'failed' | 'restored';
  created_at: number;
  reason: string | null;
}
