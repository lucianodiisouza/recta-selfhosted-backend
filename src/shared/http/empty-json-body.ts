import type { FastifyInstance } from 'fastify';

/**
 * Treat an empty `application/json` body as no body.
 *
 * Fastify rejects it with FST_ERR_CTP_EMPTY_JSON_BODY, and Android builds up to 0.9.18 send
 * `Content-Type: application/json` on body-less POSTs (e.g. `POST /users/me/reset`, fdbk #164).
 * Non-empty bodies still go through Fastify's own parser and its prototype-poisoning checks.
 */
export function registerEmptyJsonBodyParser(app: FastifyInstance): void {
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if ((body as string).trim() === '') {
      done(null, undefined);
      return;
    }
    defaultJsonParser(request, body as string, done);
  });
}
