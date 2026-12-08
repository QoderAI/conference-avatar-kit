// A real provider implementation lives server-side and is injected into routes.
// It must use a fixed trusted destination, server-held credentials and the abort
// signal. Never accept a client-selected endpoint. No provider is enabled here.
export interface AvatarProvider {
  configured: boolean;
  generate(input: {
    jobId: string; // Server-created key; pass as the upstream idempotency key.
    ownerId: string; // Gateway-verified principal, never a browser owner field.
    photo: Uint8Array; // Ephemeral source; do not log, persist or return it.
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
    avatar: { kind: 'diy'; face: number; hair: number; outfit: number; accessories: number[] };
    signal: AbortSignal;
  }): Promise<{ kind: 'ai'; imageDataUrl: string }>;
}
// An exception may carry definitive:true only when the provider confirms that
// no generation occurred. All other outcomes reserve quota as unknown, with no
// automatic retry. Future reconciliation must use the original server jobId.
