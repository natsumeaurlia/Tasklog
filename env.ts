import { defineEnv, string, url } from 'void/env';

export default defineEnv({
  // Diagrams default to single-editor mode. Real-time collaboration needs a separate room Worker.
  DIAGRAMS_MODE: string().optional(),
  DIAGRAMS_REALTIME: string().optional(),
  // Whether this deployment permits XML to be shared with the official external editor, after user consent.
  DIAGRAMS_DRAWIO_EMBED: string().optional(),
  // The public URL of this Tasklog, for links in webhook payloads of events no browser request started, such as inbound mail.
  APP_URL: url().optional(),
  GITHUB_TOKEN: string().optional(),
  GITHUB_WEBHOOK_SECRET: string().optional(),
  RESEND_API_KEY: string().optional(),
  // Creating the first account, which becomes the space admin, asks for this value, so a stranger who reaches a new
  // deployment first cannot claim it.
  SETUP_TOKEN: string().optional(),
  MCP_CONNECTOR_SECRET: string().optional(),
  MCP_EVENT_ORIGINS: string().optional(),
});
