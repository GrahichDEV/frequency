/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Discord application id for Rich Presence; see .env.example. Empty = feature off. */
  readonly VITE_DISCORD_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
