// End-to-end flows for the Mr. Agent web screens (BUILD-PLAN §7), run against the mock API.
// Every test starts with POST /__mock/reset on the mock (playwright.config.ts starts it on 4001 with a
// 5 s send delay), then signs in through the real /sign-in screen with the mock's fixed code (123456).
// Labels and test ids are the ones the screens render (src/app, src/components); seed data is from
// mock/data.ts. Never print message text, phone numbers or secrets in failures: assertions only read
// what the screen shows.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const MOCK_URL = 'http://127.0.0.1:4001';
/** mock/data.ts MOCK_EMAIL and MOCK_CODE. */
const EMAIL = 'agent@example.com';
const CODE = '123456';

/** Seeds shared with mock/data.ts (invented names; no real numbers). */
const SEED = {
  ahmed: { id: 'c-ahmed', name: 'Ahmed Khan', draft: 'd-ahmed' },
  sara: { id: 'c-sara', name: 'Sara Al Mansouri', autopilotMsg: 'c-sara-m2' },
  leads: { id: 'c-leads', name: 'Marina Leads 2026', members: 250 }, // over LARGE_GROUP (100)
  priya: { id: 'c-priya', name: 'Priya Nair' },
} as const;

/** POSTs to the mock's test-control route; called before every test (and after re-aiming the page). */
async function resetMock(): Promise<void> {
  const res = await fetch(`${MOCK_URL}/__mock/reset`, { method: 'POST' });
  expect(res.ok).toBe(true);
}

test.beforeEach(async () => {
  await resetMock();
});

/** Sign in through the real screen: email, Continue, then the authenticator code. Ends on /inbox. */
async function signIn(page: Page): Promise<void> {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Code from your authenticator app').fill(CODE);
  await page.getByRole('button', { name: 'Sign in with the code' }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
}

/** The inbox row of one seeded chat (each row is <li data-testid="chat-<id>">). */
function chatRow(page: Page, id: string) {
  return page.getByTestId(`chat-${id}`);
}

test.describe('sign in', () => {
  test('signs in with the code and lands on the inbox', async ({ page }) => {
    await page.goto('/inbox');
    await expect(page).toHaveURL(/\/sign-in$/); // no token yet: the screens redirect here
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm it is you' })).toBeVisible();
    await page.getByLabel('Code from your authenticator app').fill(CODE);
    await page.getByRole('button', { name: 'Sign in with the code' }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    // The nav shows the signed-in state.
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  });
});

test.describe('connect and privacy picker', () => {
  test('links a session and chooses chats for privacy', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Connect' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Connect WhatsApp' })).toBeVisible();
    await expect(page.getByTestId('device-slots')).toBeVisible();

    // The consent ticks gate the link button.
    const linkButton = page.getByRole('button', { name: 'Link WhatsApp' });
    await expect(linkButton).toBeDisabled();
    for (const id of ['unofficial', 'slots', 'profile', 'devices']) {
      await page.getByTestId(`tick-${id}`).check();
    }
    await expect(linkButton).toBeEnabled();

    await page.getByLabel('WhatsApp number (with country code)').fill('971501234567');
    // The default method already is the pairing code.
    await linkButton.click();
    await expect(page.getByTestId('link-state')).toContainText('Waiting for you to enter the code');
    await expect(page.getByTestId('pairing-code')).not.toBeEmpty();

    // The mock opens the session after a few seconds (live session.state event).
    await expect(page.getByTestId('link-state')).toContainText('Linked', { timeout: 20_000 });
    await expect(page.getByTestId('history-progress')).toContainText('100% (done)', { timeout: 20_000 });

    // Privacy picker: mark a chat Private, another AI off, then save.
    await page.getByRole('button', { name: 'Choose chats for privacy' }).click();
    await expect(page.getByRole('heading', { name: 'Choose chats for privacy' })).toBeVisible();

    const sara = page.getByTestId(`picker-chat-${SEED.sara.id}`);
    const ahmed = page.getByTestId(`picker-chat-${SEED.ahmed.id}`);
    await expect(sara.getByTestId('chat-name')).toHaveText(SEED.sara.name);
    await sara.getByRole('radio', { name: 'Private' }).check();
    await expect(sara.getByTestId('privacy-marker')).toHaveText('Private');
    await ahmed.getByRole('radio', { name: 'AI off' }).check();
    await expect(ahmed.getByTestId('privacy-marker')).toHaveText('AI off');

    await page.getByRole('button', { name: 'Save these choices' }).click();
    await expect(page.getByRole('status')).toContainText('Saved.');

    // Saving closes the picker (Connect shows the same "Saved." line and offers the reopen button).
    await expect(page.getByRole('button', { name: 'Close the privacy picker' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reopen privacy picker' })).toBeVisible();
  });

  test('reopens the privacy picker for the already linked session', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Connect' }).click();
    await page.getByRole('button', { name: 'Reopen privacy picker' }).click();
    await expect(page.getByRole('heading', { name: 'Choose chats for privacy' })).toBeVisible();
    // Seeded private / AI off chats carry their marker.
    await expect(page.getByTestId('picker-chat-c-mum').getByTestId('privacy-marker')).toHaveText('Private');
    await expect(page.getByTestId('picker-chat-c-john').getByTestId('privacy-marker')).toHaveText('AI off');
  });
});

test.describe('inbox markers', () => {
  test('shows unread, group, mode, draft-ready and waiting markers', async ({ page }) => {
    await signIn(page);

    const ahmed = chatRow(page, SEED.ahmed.id);
    await expect(ahmed.getByTestId('chat-unread')).toHaveText('2');
    await expect(ahmed.getByTestId('draft-marker')).toHaveText('draft ready');
    await expect(ahmed.getByTestId('mode-marker')).toHaveText('Approve');
    await expect(ahmed.getByTestId('chat-preview')).toHaveText('Is the 2BR in Marina still available?');

    // A group carries its member count.
    const leads = chatRow(page, SEED.leads.id);
    await expect(leads.getByTestId('group-marker')).toHaveText(`group · ${SEED.leads.members} members`);
    await expect(leads.getByTestId('chat-unread')).toHaveText('5');

    // Mode markers: autopilot, paused, private and AI off.
    await expect(chatRow(page, SEED.sara.id).getByTestId('mode-marker')).toHaveText('Autopilot');
    await expect(chatRow(page, 'c-priya').getByTestId('mode-marker')).toHaveText('Paused');
    await expect(chatRow(page, 'c-mum').getByTestId('mode-marker')).toHaveText('Private');
    await expect(chatRow(page, 'c-john').getByTestId('mode-marker')).toHaveText('AI off');

    // Priya has a held autopilot draft: "waiting for you".
    await expect(chatRow(page, SEED.priya.id).getByTestId('waiting-marker')).toHaveText('waiting for you');

    // A row opens the chat.
    await ahmed.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/chat/${SEED.ahmed.id}$`));
    await expect(page.getByTestId('chat-title')).toHaveText(SEED.ahmed.name);
  });
});

test.describe('draft approve, countdown and cancel', () => {
  test('approves a draft, shows the countdown and cancels it', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.ahmed.id}`);

    const draft = page.getByTestId(`draft-${SEED.ahmed.draft}`);
    await expect(draft).toBeVisible();
    await expect(draft.getByTestId(`draft-text-${SEED.ahmed.draft}`)).toContainText('still available');

    await draft.getByRole('button', { name: 'Approve', exact: true }).click();

    // The mock queues the send for 5 s (MOCK_SEND_DELAY_MS): a queued message with a countdown.
    const queued = page.locator('[data-testid^="msg-msg-"][data-status="queued"]').first();
    await expect(queued).toBeVisible({ timeout: 15_000 });
    await expect(queued.locator('[data-testid^="msg-queued-"]').first()).toContainText('sending in');

    await queued.locator('[data-testid^="msg-cancel-"]').first().click();
    await expect(page.getByRole('status').filter({ hasText: 'Cancelled.' })).toBeVisible();

    // Cancelling puts the draft back to pending, so it can be approved again.
    await expect(draft.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  });
});

test.describe('draft edit and send, discard', () => {
  test('edits a draft and sends the new text', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.ahmed.id}`);

    const draft = page.getByTestId(`draft-${SEED.ahmed.draft}`);
    await draft.getByRole('button', { name: 'Edit', exact: true }).click();
    const edited = 'Thanks Ahmed, I will send you the floor plan today.';
    await page.getByLabel('Edit draft').fill(edited);
    await draft.getByRole('button', { name: 'Send edited' }).click();

    // The edited text is queued under our own name, with the countdown.
    const queued = page.locator('[data-testid^="msg-msg-"][data-status="queued"]').first();
    await expect(queued).toContainText(edited, { timeout: 15_000 });
    await expect(draft).toHaveCount(0);
  });

  test('discards a draft', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.ahmed.id}`);

    const draft = page.getByTestId(`draft-${SEED.ahmed.draft}`);
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Drafts' })).toBeVisible();
    await expect(page.getByText('No draft waiting.')).toBeVisible();
  });
});

test.describe('reply mode switch', () => {
  test('switches a one-to-one chat between Approve and Autopilot', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.ahmed.id}`);

    const switcher = page.getByTestId('mode-switch');
    await expect(page.getByTestId('chat-mode')).toHaveText('Mode: Approve');
    await switcher.getByRole('button', { name: 'Autopilot', exact: true }).click();
    await expect(page.getByTestId('chat-mode')).toHaveText('Mode: Autopilot');
    await expect(switcher.getByRole('button', { name: 'Autopilot', exact: true })).toBeDisabled();

    await switcher.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('chat-mode')).toHaveText('Mode: Approve');
  });

  test('asks for a second confirmation on a group over 100 members', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.leads.id}`);
    await expect(page.getByTestId('chat-title')).toHaveText(SEED.leads.name);

    await page.getByTestId('mode-switch').getByRole('button', { name: 'Autopilot', exact: true }).click();

    // First the screen's own confirmation, with the real member count.
    const confirm = page.getByTestId('large-group-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(`This group has ${SEED.leads.members} members.`);
    await expect(confirm).toContainText('Switch Autopilot on for this group?');

    await confirm.getByRole('button', { name: 'Confirm Autopilot' }).click();
    await expect(page.getByTestId('chat-mode')).toHaveText('Mode: Autopilot');
    await expect(page.getByTestId('large-group-confirm')).toHaveCount(0);
  });

  test('cancelling the large-group confirmation keeps Approve', async ({ page }) => {
    await signIn(page);
    await page.goto(`/chat/${SEED.leads.id}`);
    await page.getByTestId('mode-switch').getByRole('button', { name: 'Autopilot', exact: true }).click();
    const confirm = page.getByTestId('large-group-confirm');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('large-group-confirm')).toHaveCount(0);
    await expect(page.getByTestId('chat-mode')).toHaveText('Mode: Approve');
    // The API never got the autopilot switch, so the inbox still shows Approve for this group.
    await page.getByRole('link', { name: 'Inbox' }).click();
    await expect(chatRow(page, SEED.leads.id).getByTestId('mode-marker')).toHaveText('Approve');
  });
});

test.describe('autopilot activity', () => {
  test('deletes an autopilot message for everyone', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Autopilot', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Autopilot activity' })).toBeVisible();

    // The newest sent row is Sara's (12 minutes ago); Priya's held question is older.
    const row = page.getByTestId(`activity-${SEED.sara.autopilotMsg}`);
    await expect(row).toHaveAttribute('data-kind', 'sent');
    await expect(row.getByTestId(`chat-name-${SEED.sara.autopilotMsg}`)).toHaveText(SEED.sara.name);

    await row.getByRole('button', { name: 'Delete for everyone' }).click();
    await expect(row).toContainText('Delete this message for everyone?');
    await row.getByRole('button', { name: 'Yes, delete for everyone' }).click();

    await expect(row).toContainText('Deleted for everyone');
    await expect(row.getByRole('button', { name: 'Delete for everyone' })).toHaveCount(0);
    // The switch to Approve is offered for this chat (it is Autopilot in the seed).
    await expect(row.getByRole('button', { name: `Switch ${SEED.sara.name} to Approve mode` })).toBeVisible();
  });
});

test.describe('kill switch', () => {
  test('turns view only on and back off with a confirmation', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

    const card = page.getByTestId('kill-switch-sess-1');
    await expect(card).toContainText('Kill switch for your WhatsApp session: off');

    await card.getByRole('radio', { name: /^View only/ }).check();
    await expect(card).toContainText('Kill switch for your WhatsApp session: view_only');

    // Turning it back off is the one change that asks first. It is not checked yet, so a click works.
    const off = card.getByRole('radio', { name: /^Off/ });
    await expect(off).not.toBeChecked();
    await off.click();
    const confirm = page.getByRole('group', { name: 'Confirm turning the kill switch off' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Yes, turn the kill switch off' }).click();
    await expect(card).toContainText('Kill switch for your WhatsApp session: off');
    await expect(confirm).toHaveCount(0);
  });
});

test.describe('settings save', () => {
  test('saves the pause minutes and the disclosure line', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();

    const pause = page.getByLabel('Pause autopilot in a chat for this many minutes after you write there');
    await expect(pause).toHaveValue('30');
    await pause.fill('45');
    await page.getByRole('button', { name: 'Save', exact: true }).first().click();
    // A saved value equals the server value, so the Save button goes back to disabled.
    await expect(page.getByRole('button', { name: 'Save', exact: true }).first()).toBeDisabled();

    // Reloading proves the change reached the mock.
    await page.reload();
    await expect(page.getByLabel('Pause autopilot in a chat for this many minutes after you write there')).toHaveValue('45');

    // Booleans save on change.
    const night = page.getByLabel(/Night replies/);
    await expect(night).not.toBeChecked();
    await night.check();
    await expect(night).toBeChecked();

    const disclosure = page.getByLabel('AI disclosure line (used in groups)');
    const line = 'Replies here may be written with AI help. Say the word and a person will take over.';
    await disclosure.fill(line);
    await page.getByRole('button', { name: 'Save', exact: true }).last().click();
    await expect(page.getByRole('button', { name: 'Save', exact: true }).last()).toBeDisabled();

    await page.reload();
    await expect(page.getByLabel('AI disclosure line (used in groups)')).toHaveValue(line);
    await expect(page.getByLabel(/Night replies/)).toBeChecked();
  });
});
