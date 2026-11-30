// Chat draft routes (list, request and approve/reject AI drafts): registered by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance } from 'fastify';
import type { ApiDeps } from '../deps';

export function chatDraftRoutes(_deps: ApiDeps) {
  return async (_app: FastifyInstance) => {};
}
