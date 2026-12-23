import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { StreamedContractEvent } from '../hooks/useContractEvents';

const stream = vi.hoisted(() => ({
  events: [] as StreamedContractEvent[],
  connected: true,
}));

vi.mock('../hooks/useContractEvents', () => ({
  useContractEvents: () => ({ events: stream.events, connected: stream.connected, error: null }),
}));

import NotificationInbox from './NotificationInbox';
import { INBOX_READ_STORAGE_KEY } from '../utils/notificationInbox';

function ev(id: string, topic: string[], timestamp: string): StreamedContractEvent {
  return { id, type: 'contract', contractId: 'C1', topic, value: null, ledger: 1, txHash: `tx-${id}`, timestamp };
}

describe('NotificationInbox (#1458)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    stream.connected = true;
    stream.events = [
      ev('a', ['CRED', 'issued'], '2026-12-20T10:00:00Z'),
      ev('b', ['CRED', 'revoked'], '2026-12-20T11:00:00Z'),
      ev('c', ['SCORE', 'updated'], '2026-12-20T12:00:00Z'),
    ];
  });

  it('shows the unread count on the bell and ignores unrelated events', () => {
    render(<NotificationInbox />);
    expect(screen.getByRole('button', { name: 'Notifications, 2 unread' })).toBeInTheDocument();
  });

  it('lists newest first and marks one item read when clicked', async () => {
    const user = userEvent.setup();
    render(<NotificationInbox />);
    await user.click(screen.getByRole('button', { name: /Notifications/ }));

    const panel = screen.getByRole('region', { name: 'Notifications' });
    const items = within(panel).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Attestation revoked');

    await user.click(within(panel).getByRole('button', { name: /Attestation issued/ }));
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(INBOX_READ_STORAGE_KEY) ?? '[]')).toEqual(['a']);
  });

  it('marks everything read with "Mark all read"', async () => {
    const user = userEvent.setup();
    render(<NotificationInbox />);
    await user.click(screen.getByRole('button', { name: /Notifications/ }));
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('keeps read state saved from an earlier visit', () => {
    window.localStorage.setItem(INBOX_READ_STORAGE_KEY, JSON.stringify(['a', 'b']));
    render(<NotificationInbox />);
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('shows the empty state when connected with nothing to show', async () => {
    stream.events = [];
    const user = userEvent.setup();
    render(<NotificationInbox />);
    await user.click(screen.getByRole('button', { name: /Notifications/ }));
    expect(screen.getByText('No notifications yet.')).toBeInTheDocument();
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    render(<NotificationInbox />);
    await user.click(screen.getByRole('button', { name: /Notifications/ }));
    expect(screen.getByRole('region', { name: 'Notifications' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Notifications' })).not.toBeInTheDocument();
  });
});
