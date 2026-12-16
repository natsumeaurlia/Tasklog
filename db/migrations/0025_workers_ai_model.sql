-- Keep the OpenAI-compatible model independent. Empty follows the deployment setting.
ALTER TABLE org_settings ADD COLUMN workers_ai_model TEXT NOT NULL DEFAULT '';
