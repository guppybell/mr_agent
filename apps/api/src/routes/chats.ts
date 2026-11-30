// Chat routes: one Fastify plugin that mounts the six chat sub-plugins (list, send, drafts, extra,
// history, settings). Each sub-plugin is registered with app.register so it gets its own scope.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance } from 'fastify';
import type { ApiDeps } from '../deps';
import { chatListRoutes } from './chat-list';
import { chatSendRoutes } from './chat-send';
import { chatDraftRoutes } from './chat-drafts';
import { chatExtraRoutes } from './chat-extra';
import { chatHistoryRoutes } from './chat-history';
import { chatSettingsRoutes } from './chat-settings';

export function chatRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    await app.register(chatListRoutes(deps));
    await app.register(chatSendRoutes(deps));
    await app.register(chatDraftRoutes(deps));
    await app.register(chatExtraRoutes(deps));
    await app.register(chatHistoryRoutes(deps));
    await app.register(chatSettingsRoutes(deps));
  };
}
