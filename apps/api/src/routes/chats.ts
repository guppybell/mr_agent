// Chat routes: one Fastify plugin that mounts the four chat sub-plugins (list, send, drafts, extra).
// Each sub-plugin is registered with app.register so it gets its own encapsulated scope.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance } from 'fastify';
import type { ApiDeps } from '../deps';
import { chatListRoutes } from './chat-list';
import { chatSendRoutes } from './chat-send';
import { chatDraftRoutes } from './chat-drafts';
import { chatExtraRoutes } from './chat-extra';

export function chatRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    await app.register(chatListRoutes(deps));
    await app.register(chatSendRoutes(deps));
    await app.register(chatDraftRoutes(deps));
    await app.register(chatExtraRoutes(deps));
  };
}
