# S6 Meta Cloud API channel (plan section 5, stage 6)

`packages/meta-adapter`: `CloudApiAdapter implements ChannelAdapter` (`channel: 'cloud'`). It includes:
- a Graph API client: send text, mark read, media download;
- a webhook handler, exported as a Fastify plugin for apps/api to mount at `/v1/webhooks/meta`. It checks signatures with `META_APP_SECRET` (write this part yourself) and stores events idempotently in `cloud_webhook_events`;
- mapping of webhook payloads to `EngineEvent`;
- 24-hour window tracking, and the errors that say a template is required;
- the Embedded Signup backend steps;
- the Web → official switch state machine from 5.3, as pure logic with tests (one send channel per number, R11);
- the dual-channel tests T1-T8 from section 5, against fakes.

No real Meta calls in tests: use recorded fixtures. Migrations 600-699.

**Done when:** webhook fixtures in give the correct events out, sends produce the correct Graph requests (mocked), and the switch state machine passes its tests.
