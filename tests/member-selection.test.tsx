import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import { AppProvider } from '../src/context/AppContext';

function renderApp() {
  return render(<AppProvider><App /></AppProvider>);
}

describe('agency team member selection', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('WebSocket', class { close() {} });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ reviews: [] }) }) as Response));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('selects a team member with the keyboard and reports the seat number', async () => {
    const user = userEvent.setup();
    renderApp();

    const member = screen.getByRole('button', { name: 'Researcher, Seat 2 of 8' });
    expect(member.getAttribute('aria-pressed')).toBe('false');
    expect(member.tabIndex).toBe(0);

    member.focus();
    await user.keyboard('{Enter}');

    expect(member.getAttribute('aria-pressed')).toBe('true');
    expect(within(document.querySelector('.selected-member-card')!).getByText('Researcher')).toBeTruthy();
    expect(screen.getByText('Seat 2 of 8')).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'AGENCY TEAM' })).getAllByRole('button')).toHaveLength(8);
    expect(screen.queryByText('Security Council')).toBeNull();
  });

  it('starts with the Chief of Staff selected and has no council switcher', () => {
    renderApp();
    expect(screen.getByRole('button', { name: 'Chief of Staff, Seat 1 of 8' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /Security/ })).toBeNull();
  });
});
