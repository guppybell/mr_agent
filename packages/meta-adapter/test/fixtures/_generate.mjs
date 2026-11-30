// Writes recorded-style Meta webhook fixtures (shapes from Meta's docs, read 2026-11-29).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
const meta = { display_phone_number: '+971 50 000 0000', phone_number_id: 'PNID1' };
const v = (extra) => ({ messaging_product: 'whatsapp', metadata: meta, ...extra });
const wrap = (field, value, id = 'WABA1') => ({ object: 'whatsapp_business_account', entry: [{ id, changes: [{ field, value }] }] });
const sara = [{ profile: { name: 'Sara' }, wa_id: '971501111111', user_id: 'AE.BSUID111' }];
const f = {
  'inbound-text': wrap('messages', v({ contacts: sara, messages: [
    { from: '971501111111', from_user_id: 'AE.BSUID111', id: 'wamid.IN1', timestamp: '1764400000', type: 'text', text: { body: 'Is the Marina flat still free?' } }] })),
  'inbound-media': wrap('messages', v({ contacts: sara, messages: [
    { from: '971501111111', id: 'wamid.IMG1', timestamp: '1764400010', type: 'image', image: { caption: 'this one', mime_type: 'image/jpeg', sha256: 'abc', id: 'MEDIA_IMG1' }, context: { from: '971500000000', id: 'wamid.OUT0' } },
    { from: '971501111111', id: 'wamid.DOC1', timestamp: '1764400011', type: 'document', document: { filename: 'passport.pdf', mime_type: 'application/pdf', sha256: 'def', id: 'MEDIA_DOC1' } },
    { from: '971501111111', id: 'wamid.VOICE1', timestamp: '1764400012', type: 'audio', audio: { mime_type: 'audio/ogg; codecs=opus', sha256: 'ghi', id: 'MEDIA_AUD1', voice: true } },
    { from: '971501111111', id: 'wamid.AUD2', timestamp: '1764400013', type: 'audio', audio: { mime_type: 'audio/mpeg', sha256: 'jkl', id: 'MEDIA_AUD2' } },
    { from: '971501111111', id: 'wamid.VID1', timestamp: '1764400014', type: 'video', video: { mime_type: 'video/mp4', sha256: 'mno', id: 'MEDIA_VID1' } },
    { from: '971501111111', id: 'wamid.STK1', timestamp: '1764400015', type: 'sticker', sticker: { mime_type: 'image/webp', sha256: 'pqr', id: 'MEDIA_STK1', animated: false } },
    { from: '971501111111', id: 'wamid.REACT1', timestamp: '1764400016', type: 'reaction', reaction: { message_id: 'wamid.OUT0', emoji: '\u{1F44D}' } },
    { from: '971501111111', id: 'wamid.REACT2', timestamp: '1764400017', type: 'reaction', reaction: { message_id: 'wamid.OUT0' } },
    { from: '971501111111', id: 'wamid.LOC1', timestamp: '1764400018', type: 'location', location: { latitude: 25.08, longitude: 55.14 } },
  ] })),
  'inbound-bsuid-only': wrap('messages', v({ contacts: [{ profile: { name: 'Hidden', username: 'hidden.user' }, user_id: 'AE.BSUID222' }],
    messages: [{ from_user_id: 'AE.BSUID222', id: 'wamid.IN2', timestamp: '1764400100', type: 'text', text: { body: 'hi' } }] })),
  'unsupported-131060': wrap('messages', v({ contacts: [{ profile: { name: 'New Lead' }, wa_id: '971503333333', user_id: 'AE.BSUID333' }],
    messages: [{ from: '971503333333', from_user_id: 'AE.BSUID333', id: 'wamid.UNS1', timestamp: '1764400200', type: 'unsupported', unsupported: { type: 'text' },
      errors: [{ code: 131060, title: 'This message is currently unavailable.', message: 'This message is currently unavailable.', error_data: { details: 'first message' } }] }] })),
  'statuses': wrap('messages', v({ statuses: [
    { id: 'wamid.OUT1', status: 'sent', timestamp: '1764400300', recipient_id: '971501111111', recipient_user_id: 'AE.BSUID111', pricing: { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service' } },
    { id: 'wamid.OUT1', status: 'delivered', timestamp: '1764400301', recipient_id: '971501111111' },
    { id: 'wamid.OUT1', status: 'read', timestamp: '1764400302', recipient_id: '971501111111' },
    { id: 'wamid.OUT2', status: 'played', timestamp: '1764400303', recipient_id: '971501111111' },
    { id: 'wamid.OUT3', status: 'failed', timestamp: '1764400304', recipient_id: '971501111111', errors: [{ code: 131047, title: 'Re-engagement message', message: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed since the recipient last replied to the sender number.' } }] },
    { id: 'wamid.OUT4', status: 'failed', timestamp: '1764400305', recipient_id: '971501111111', errors: [{ code: 131026, title: 'Message undeliverable', message: 'Message undeliverable', error_data: { details: 'x' } }] },
    { id: 'wamid.OUT5', status: 'delivered', timestamp: '1764400306', recipient_user_id: 'AE.BSUID222' },
  ] })),
  'echoes': wrap('smb_message_echoes', v({ contacts: sara, message_echoes: [
    { from: '971500000000', to: '971501111111', to_user_id: 'AE.BSUID111', id: 'wamid.ECHO1', timestamp: '1764400400', type: 'text', text: { body: 'Yes, viewing at 5?' } },
    { from: '971500000000', to: '971501111111', id: 'wamid.ECHO2', timestamp: '1764400401', type: 'revoke', revoke: { original_message_id: 'wamid.ECHO1' } },
    { from: '971500000000', to: '971501111111', id: 'wamid.ECHO3', timestamp: '1764400402', type: 'edit', edit: { original_message_id: 'wamid.ECHO0', message: { type: 'text', text: { body: 'Viewing at 6 instead' } } } },
    { from: '971500000000', to_user_id: 'AE.BSUID222', id: 'wamid.ECHO4', timestamp: '1764400403', type: 'image', image: { caption: 'floor plan', mime_type: 'image/png', sha256: 's', id: 'MEDIA_E4' } },
  ] })),
  'history': wrap('history', v({ history: [{ metadata: { phase: 0, chunk_order: 1, progress: 40 }, threads: [{ id: '971501111111', context: { wa_id: '971501111111', user_id: 'AE.BSUID111' }, messages: [
    { from: '971501111111', from_user_id: 'AE.BSUID111', id: 'wamid.H1', timestamp: '1760000000', type: 'text', text: { body: 'Hello' }, history_context: { status: 'READ' } },
    { from: '971500000000', id: 'wamid.H2', timestamp: '1760000100', type: 'text', text: { body: 'Hi Sara' }, history_context: { status: 'DELIVERED' } },
    { from: '971501111111', id: 'wamid.H3', timestamp: '1760000200', type: 'media_placeholder', history_context: { status: 'READ' } },
  ] }] }] })),
  'history-complete': wrap('history', v({ history: [{ metadata: { phase: 2, chunk_order: 7, progress: 100 }, threads: [] }] })),
  'history-declined': wrap('history', v({ history: [{ errors: [{ code: 2593109, title: 'History sync is turned off by the business from the WhatsApp Business App', message: 'History sync is turned off by the business from the WhatsApp Business App', error_data: { details: 'History sharing is turned off by the business' } }] }] })),
  'state-sync': wrap('smb_app_state_sync', v({ state_sync: [
    { type: 'contact', contact: { full_name: 'Sara Khan', first_name: 'Sara', phone_number: '971501111111', user_id: 'AE.BSUID111' }, action: 'add', metadata: { timestamp: '1764400500' } },
    { type: 'contact', contact: { user_id: 'AE.BSUID222' }, action: 'remove', metadata: { timestamp: '1764400501' } },
  ] })),
  'account-update-partner-removed': { object: 'whatsapp_business_account', entry: [{ id: 'WABA1', time: 1764400600, changes: [{ field: 'account_update', value: {
    event: 'PARTNER_REMOVED', waba_info: { waba_id: 'WABA1', owner_business_id: 'BIZ1' }, disconnection_info: { reason: 'PRIMARY_INACTIVITY', initiated_by: 'SYSTEM' } } }] }] },
  'account-update-offboarded': { object: 'whatsapp_business_account', entry: [{ id: 'WABA1', time: 1764400700, changes: [{ field: 'account_update', value: { event: 'ACCOUNT_OFFBOARDED' } }] }] },
  'multi-entry': { object: 'whatsapp_business_account', entry: [
    { id: 'WABA1', changes: [
      { field: 'messages', value: v({ contacts: [{ profile: { name: 'A' }, wa_id: '971501111111' }], messages: [{ from: '971501111111', id: 'wamid.M1', timestamp: '1764400800', type: 'text', text: { body: 'one' } }] }) },
      { field: 'messages', value: v({ statuses: [{ id: 'wamid.OUT9', status: 'delivered', timestamp: '1764400801', recipient_id: '971501111111' }] }) },
    ] },
    { id: 'WABA2', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '971509999999', phone_number_id: 'PNID2' },
      messages: [{ from: '971502222222', id: 'wamid.M2', timestamp: '1764400802', type: 'text', text: { body: 'two' } }] } }] },
  ] },
  // Graph API responses
  'graph-send-ok': { messaging_product: 'whatsapp', contacts: [{ input: '971501111111', wa_id: '971501111111' }], messages: [{ id: 'wamid.SENT1' }] },
  'graph-error-131047': { error: { message: '(#131047) Re-engagement message', type: 'OAuthException', code: 131047, error_data: { messaging_product: 'whatsapp', details: 'Message failed to send because more than 24 hours have passed since the customer last replied to this number.' }, fbtrace_id: 'TRACE1' } },
  'graph-error-130429': { error: { message: '(#130429) Rate limit hit', type: 'OAuthException', code: 130429, error_data: { messaging_product: 'whatsapp', details: 'Cloud API message throughput has been reached.' }, fbtrace_id: 'TRACE2' } },
  'graph-media': { messaging_product: 'whatsapp', url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=MEDIA_IMG1', mime_type: 'image/jpeg', sha256: 'abc', file_size: 12345, id: 'MEDIA_IMG1' },
  'graph-phone-status': { is_on_biz_app: true, platform_type: 'CLOUD_API', id: 'PNID1' },
  'graph-smb-app-data': { messaging_product: 'whatsapp', request_id: 'REQ_CONTACTS_1' },
  'graph-token': { access_token: 'EAAG-test-token', token_type: 'bearer' },
};
for (const [name, body] of Object.entries(f)) writeFileSync(join(dir, name + '.json'), JSON.stringify(body, null, 2) + '\n');
console.log(Object.keys(f).length, 'fixtures');
