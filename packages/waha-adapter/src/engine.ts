// CONTRACT (S7 lead): WahaEngine implements ChannelAdapter over WAHA's HTTP API. Tests: test/engine.test.ts
// against the mock server in test/mock-waha.ts (they are the spec; read both).
//
// export interface WahaEngineOptions {
//   baseUrl: string;            // e.g. 'http://localhost:3000' (no trailing slash needed)
//   apiKey: string;             // sent as X-Api-Key on every request
//   session: string;            // WAHA session name, one per agent number
//   webhookUrl: string;         // where WAHA posts events (our receiver, which calls handleWebhook)
//   webhookHmacKey: string;     // WAHA signs webhooks with it (HMAC-SHA512)
//   fetch?: typeof fetch;       // default globalThis.fetch
//   restrictionPollMs?: number; // default 60_000; 0 disables polling (tests use 0)
// }
// export const WAHA_EVENTS: string[]   // events we subscribe to
// export class WahaSendError extends Error { status: number; code: number | null; restriction: Restriction | null }
// export class WahaEngine implements ChannelAdapter {
//   constructor(opts: WahaEngineOptions)
//   handleWebhook(rawBody: string, headers: HeaderBag): Promise<{ status: number }>
//   checkRestriction(): Promise<Restriction>
//   ...every ChannelAdapter method
// }
export {};
