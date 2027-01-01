import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api, ApiError } from '../api/client';
import { StoreView } from './StoreView';

const entry = (id: string, name: string, category: string, popular = false) => ({
  id,
  name,
  description: `About ${name}.`,
  kinds: ['skill'],
  category,
  tags: [id],
  license: 'MIT',
  popular,
});
const plan = {
  token: 'tok',
  id: 'tools',
  name: 'Tools',
  description: 'Some tools.',
  from: 'github.com/a/tools',
  link: 'https://github.com/a/tools',
  version: 'abc123',
  parts: [
    { id: 'skill:one', kind: 'skill', name: 'one', description: 'First.', risky: false },
    { id: 'skill:two', kind: 'skill', name: 'two', description: 'Second.', risky: false },
    { id: 'mcp:docs', kind: 'mcp', name: 'docs', description: '', risky: false, site: 'docs.example' },
    { id: 'mcp:run', kind: 'mcp', name: 'run', description: '', risky: true, runs: 'npx run-mcp' },
    { id: 'skill:bad', kind: 'skill', name: 'bad', description: '', risky: false, blocked: 'unsafe text' },
  ],
  can: { run: true, internet: true, keys: ['DOCS_TOKEN'] },
  signature: 'unsigned' as const,
  license: 'Unknown',
  licenseOk: false,
  scan: {
    ok: false,
    findings: [{ severity: 'block' as const, message: 'unsafe text', file: 'bad/SKILL.md', line: 3 }],
  },
  needs: [{ id: 'mcp:docs|Authorization', part: 'mcp:docs', label: 'DOCS_TOKEN', secret: true }],
};
const item = {
  id: 'tools',
  name: 'Tools',
  description: 'Some tools.',
  from: 'github.com/a/tools',
  version: 'abc123',
  on: true,
  parts: [
    { id: 'skill:one', kind: 'skill', name: 'one', on: true, risky: false },
    { id: 'mcp:run', kind: 'mcp', name: 'run', on: false, risky: true },
  ],
};
beforeEach(() => {
  vi.spyOn(api, 'storeServers').mockResolvedValue({ servers: [] });
  vi.spyOn(api, 'storeCatalog').mockResolvedValue({
    packs: [],
    entries: [entry('alpha', 'Alpha', 'coding'), entry('beta', 'Beta', 'research', true)],
  });
  vi.spyOn(api, 'storeInstalled').mockResolvedValue({ items: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('says that it loads, until the list is there', async () => {
  let ready = (_: Awaited<ReturnType<typeof api.storeCatalog>>): void => undefined;
  vi.spyOn(api, 'storeCatalog').mockReturnValue(new Promise((done) => (ready = done)));
  render(<StoreView connection="connected" />);
  expect(screen.getByText('Loading…')).toBeVisible();
  ready({ packs: [], entries: [entry('alpha', 'Alpha', 'coding')] });
  await screen.findByText('Alpha');
  expect(screen.queryByText('Loading…')).toBeNull();
});

it('finds, shows the safety card, and adds only what is chosen', async () => {
  const check = vi.spyOn(api, 'storePlan').mockResolvedValue({ plan });
  const add = vi.spyOn(api, 'storeAdd').mockResolvedValue({ item });
  render(<StoreView connection="connected" />);
  await screen.findByText('Alpha');
  expect(screen.getAllByRole('article')[0]).toHaveTextContent('Beta'); // popular first
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'alp' } });
  expect(screen.queryByText('Beta')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Add: Alpha' }));

  const card = within(await screen.findByRole('region', { name: 'Tools' }));
  expect(check).toHaveBeenCalledWith('alpha');
  expect(card.getByText('Run commands on this computer')).toBeVisible();
  expect(card.getByText('Needs keys: DOCS_TOKEN')).toBeVisible();
  expect(card.getByText('No known license. Check that you may use it.')).toBeVisible();
  expect(card.getByText("Can't be added: unsafe text")).toBeVisible();
  expect(card.getByText('Found something. Look before you add.')).toBeVisible();
  // One pack: it is all on when added, with one switch. The key of a server that is on is asked at once.
  const all = card.getByRole('checkbox', { name: /Turn it all on now/ });
  expect(card.getAllByRole('checkbox')).toEqual([all]);
  expect(all).toBeChecked();
  expect(all.closest('label')).toHaveTextContent('docs.example, npx run-mcp');
  expect(card.getByLabelText('Fill in: DOCS_TOKEN')).toHaveAttribute('type', 'password');
  expect(card.getByRole('button', { name: 'Add' })).toBeDisabled();
  fireEvent.click(all);
  expect(card.queryByLabelText('Fill in: DOCS_TOKEN')).toBeNull();
  expect(card.getByText('Off until you turn it on')).toBeVisible();
  expect(card.getByRole('button', { name: 'Add' })).toBeEnabled();
  fireEvent.click(all);
  fireEvent.change(card.getByLabelText('Fill in: DOCS_TOKEN'), { target: { value: 'my-key' } });
  // Turning one part off is a choice, under "Pick some".
  fireEvent.click(card.getByRole('button', { name: 'Pick some' }));
  fireEvent.click(card.getByRole('checkbox', { name: 'skill · two' }));
  fireEvent.click(card.getByRole('checkbox', { name: /npx run-mcp/ }));
  fireEvent.click(card.getByRole('button', { name: 'Add' }));
  expect(await screen.findByText('Tools is added. You can use it now.')).toBeVisible();
  expect(add).toHaveBeenCalledWith({
    token: 'tok',
    only: ['skill:one', 'mcp:docs', 'mcp:run'],
    on: ['mcp:docs'],
    values: { 'mcp:docs|Authorization': 'my-key' },
  });
});

it('shows popular ones first and once, then each category, and one list for a category', async () => {
  render(<StoreView connection="connected" />);
  const popular = within(await screen.findByRole('region', { name: 'Popular' }));
  expect(popular.getByRole('heading', { name: 'Beta' })).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Coding' })).getByText('Alpha')).toBeVisible();
  expect(screen.getAllByRole('heading', { name: 'Beta' })).toHaveLength(1);
  expect(screen.queryByRole('region', { name: 'Research' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Research' }));
  expect(screen.getByRole('button', { name: 'Research' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(screen.getByRole('region', { name: 'Research' })).getByText('Beta')).toBeVisible();
  expect(screen.queryByText('Alpha')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Coding' }));
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'beta' } });
  fireEvent.click(await screen.findByRole('button', { name: 'All' }));
  expect(screen.getByRole('region', { name: 'Discover' })).toHaveTextContent('Beta');
});

it('shows the logo of a known entry, and the first letter of any other', async () => {
  vi.mocked(api.storeCatalog).mockResolvedValue({
    packs: [],
    entries: [entry('stripe', 'Stripe', 'data'), entry('alpha', 'Alpha', 'coding')],
  });
  render(<StoreView connection="connected" />);
  const tile = async (name: string) =>
    (await screen.findByRole('heading', { name })).closest('article')!.querySelector('.store-tile')!;
  expect(await tile('Stripe')).toHaveTextContent(/^$/);
  expect((await tile('Stripe')).querySelector('i')).not.toBeNull();
  expect(await tile('Alpha')).toHaveTextContent(/^A$/);
  // A public server with the id of a brand does not get its logo.
  vi.mocked(api.storeServers).mockResolvedValue({
    servers: [{ id: 'stripe', input: 'mcp:x/stripe', name: 'Copy', description: '', from: 'x.example', keys: 0 }],
  });
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'copy' } });
  expect(await tile('Copy')).toHaveTextContent(/^C$/);
});

it('shows a logo from the web, and those of hidden servers only when they open', async () => {
  URL.createObjectURL = vi.fn(() => 'blob:logo');
  const logo = vi.spyOn(api, 'storeLogo').mockResolvedValue(new Blob(['x']));
  const hit = (input: string, name: string) => ({ id: name, input, name, description: '', from: 'x.example', keys: 0 });
  vi.mocked(api.storeServers).mockResolvedValue({
    servers: [{ ...hit('mcp:x/one', 'One'), others: [hit('mcp:x/two', 'Two')] }],
  });
  render(<StoreView connection="connected" />);
  fireEvent.change(await screen.findByLabelText('Search'), { target: { value: 'one' } });
  const card = (await screen.findByRole('heading', { name: 'One' })).closest('article')!;
  await waitFor(() => expect(card.querySelector('.store-tile img')).toHaveAttribute('src', 'blob:logo'));
  expect(logo).not.toHaveBeenCalledWith('mcp:x/two');
  const more = card.querySelector('details')!;
  more.open = true;
  fireEvent(more, new Event('toggle'));
  await waitFor(() => expect(logo).toHaveBeenCalledWith('mcp:x/two'));
});

it('takes a pasted link, offers the plugins of a marketplace, and says plainly what went wrong', async () => {
  const check = vi
    .spyOn(api, 'storePlan')
    .mockRejectedValueOnce(
      new ApiError('UAS API 400 on /x: No skills', 'No skills or plugins found in this link.', 'Looked for: SKILL.md')
    )
    .mockResolvedValueOnce({ plan: { choose: [{ input: 'one@a/b', name: 'one', description: 'First.' }] } })
    .mockResolvedValueOnce({ plan });
  vi.spyOn(api, 'storePickFolder').mockResolvedValue({ path: '/work/skills' });
  render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Add from link or folder' }));
  const input = screen.getByLabelText('Paste a GitHub link or folder');
  fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }));
  await vi.waitFor(() => expect(input).toHaveValue('/work/skills'));
  fireEvent.click(screen.getByRole('button', { name: 'Check it' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('No skills or plugins found in this link.');
  expect(alert).not.toHaveTextContent('UAS API');
  fireEvent.change(input, { target: { value: 'a/b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check it' }));
  fireEvent.click(await screen.findByRole('button', { name: 'one' }));
  expect(await screen.findByRole('region', { name: 'Tools' })).toBeVisible();
  expect(check.mock.calls).toEqual([['/work/skills'], ['a/b'], ['one@a/b']]);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('region', { name: 'Tools' })).toBeNull();
});

it('switches, updates and removes what is added, and asks before it removes', async () => {
  vi.mocked(api.storeInstalled).mockResolvedValue({ items: [item] });
  const flip = vi.spyOn(api, 'storeSwitch').mockResolvedValue({ item });
  const update = vi.spyOn(api, 'storeUpdate').mockResolvedValue({});
  const remove = vi.spyOn(api, 'storeRemove').mockResolvedValue({ removed: true });
  render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Installed' }));
  const main = await screen.findByRole('switch', { name: 'On: Tools' });
  expect(main).toBeChecked();
  fireEvent.click(main);
  await vi.waitFor(() => expect(flip).toHaveBeenCalledWith('tools', false));
  await vi.waitFor(() => expect(main).toBeEnabled());
  fireEvent.click(screen.getByRole('switch', { name: 'On: run', hidden: true }));
  await vi.waitFor(() => expect(flip).toHaveBeenCalledWith('tools', true, 'mcp:run'));
  await vi.waitFor(() => expect(main).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Update' }));
  expect(await screen.findByText('Tools: This is the newest version.')).toBeVisible();
  expect(update).toHaveBeenCalledWith('tools');
  fireEvent.click(screen.getByRole('button', { name: 'Remove: Tools' }));
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByText('Remove it and its keys?')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText('Tools is removed.')).toBeVisible();
  expect(remove).toHaveBeenCalledWith('tools');
});

it('locks every change while disconnected', async () => {
  render(<StoreView connection="disconnected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Add from link or folder' }));
  expect(screen.getByRole('button', { name: 'Choose folder' })).toBeDisabled();
});

it('locks an open removal confirmation when the connection drops', async () => {
  vi.mocked(api.storeInstalled).mockResolvedValue({ items: [item] });
  const remove = vi.spyOn(api, 'storeRemove').mockResolvedValue({ removed: true });
  const { rerender } = render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Installed' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove: Tools' }));
  rerender(<StoreView connection="disconnected" />);
  const confirm = screen.getByRole('button', { name: 'Remove' });
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

it('locks marketplace choices that were loaded before disconnecting', async () => {
  const check = vi
    .spyOn(api, 'storePlan')
    .mockResolvedValue({ plan: { choose: [{ input: 'one@a/b', name: 'one', description: 'First.' }] } });
  const { rerender } = render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Add from link or folder' }));
  fireEvent.change(screen.getByLabelText('Paste a GitHub link or folder'), { target: { value: 'a/b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check it' }));
  const choice = await screen.findByRole('button', { name: 'one' });
  rerender(<StoreView connection="disconnected" />);
  expect(choice).toBeDisabled();
  fireEvent.click(choice);
  expect(check).toHaveBeenCalledExactlyOnceWith('a/b');
});

it('marks what UAS added by itself, and says why', async () => {
  vi.mocked(api.storeInstalled).mockResolvedValue({
    items: [
      { ...item, auto: { why: 'Your tests often fail; this pack writes them first.', at: '2026-12-20T09:00:00.000Z' } },
    ],
  });
  render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Installed' }));
  expect(await screen.findByText('Added by UAS')).toBeVisible();
  expect(screen.getByText('Your tests often fail; this pack writes them first.')).toBeInTheDocument();
});

it('finds MCP servers in the public list, says UAS did not check them, and opens the card of one', async () => {
  const find = vi.spyOn(api, 'storeServers').mockResolvedValue({
    servers: [
      {
        id: 'io-github-example-weather',
        input: 'mcp:io.github.example/weather',
        name: 'Weather',
        description: 'Weather data.',
        from: 'npm @example/weather@1.2.0',
        keys: 1,
      },
    ],
  });
  const check = vi.spyOn(api, 'storePlan').mockResolvedValue({ plan });
  render(<StoreView connection="connected" />);
  await screen.findByText('Alpha');
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'weather' } });
  expect(await screen.findByRole('region', { name: 'MCP servers from the public list' })).toBeVisible();
  expect(find).toHaveBeenCalledWith('weather');
  expect(screen.queryByText('Nothing found.')).toBeNull();
  expect(screen.getByText('UAS did not check these. Read the card before you add one.')).toBeVisible();
  expect(screen.getByText('Keys needed: 1')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Add: Weather' }));
  await vi.waitFor(() => expect(check).toHaveBeenCalledWith('mcp:io.github.example/weather'));
});

it('shows an app that many makers serve once, with the other makers folded under it', async () => {
  const check = vi.spyOn(api, 'storePlan').mockResolvedValue({ plan });
  const other = (n: number) => ({
    id: `gmail-${n}`,
    input: `mcp:example${n}/gmail`,
    name: `Gmail ${n}`,
    description: 'Mail.',
    from: `npm gmail-${n}@1.0.0`,
    keys: 0,
  });
  vi.mocked(api.storeServers).mockResolvedValueOnce({
    servers: [{ ...other(0), name: 'Gmail', from: 'gmail.example.com', others: [other(1), other(2)] }],
  });
  render(<StoreView connection="connected" />);
  await screen.findByText('Alpha');
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'gmail' } });
  const list = within(await screen.findByRole('region', { name: 'MCP servers from the public list' }));
  expect(list.getByText('1')).toBeVisible();
  fireEvent.click(list.getByText('Other makers: 2'));
  fireEvent.click(await list.findByRole('button', { name: 'Add: Gmail 2' }));
  await vi.waitFor(() => expect(check).toHaveBeenCalledWith('mcp:example2/gmail'));
});

it('clears old public results before searching again and never adds one on its own', async () => {
  const add = vi.spyOn(api, 'storeAdd').mockResolvedValue({ item });
  vi.mocked(api.storeServers).mockResolvedValueOnce({
    servers: [
      {
        id: 'example-docs',
        input: 'mcp:example/docs',
        name: 'Docs',
        description: 'Read files.',
        from: 'example.com',
        keys: 0,
      },
    ],
  });
  render(<StoreView connection="connected" />);
  await screen.findByText('Alpha');
  const search = screen.getByLabelText('Search');
  fireEvent.change(search, { target: { value: 'docs' } });
  expect(await screen.findByRole('button', { name: 'Add: Docs' })).toBeVisible();
  fireEvent.change(search, { target: { value: 'files' } });
  expect(screen.queryByRole('button', { name: 'Add: Docs' })).toBeNull();
  expect(add).not.toHaveBeenCalled();
});

it('an update does not tick a part that the user turned off', async () => {
  vi.mocked(api.storeInstalled).mockResolvedValue({ items: [item] });
  const update = { added: [], changed: ['skill:one'], removed: [], newRisks: [] };
  vi.spyOn(api, 'storeUpdate').mockResolvedValue({ plan: { ...plan, needs: [], update } });
  const add = vi.spyOn(api, 'storeAdd').mockResolvedValue({ item });
  render(<StoreView connection="connected" />);
  fireEvent.click(screen.getByRole('button', { name: 'Installed' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update' }));
  await vi.waitFor(() => expect(add).toHaveBeenCalled());
  expect(add.mock.calls[0]![0].on).toEqual(['mcp:docs']);
});
