import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import { AppProvider } from '../src/context/AppContext';

function renderApp() {
  return render(<AppProvider><App /></AppProvider>);
}

describe('council member selection', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('WebSocket', class { close() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('selects a member with the keyboard and reports the seat number', async () => {
    const user = userEvent.setup();
    renderApp();

    const member = screen.getByRole('button', { name: 'Vibe Coding Security, Seat 2 of 12' });
    expect(member.getAttribute('aria-pressed')).toBe('false');
    expect(member.tabIndex).toBe(0);

    member.focus();
    await user.keyboard('{Enter}');

    expect(member.getAttribute('aria-pressed')).toBe('true');
    expect(within(document.querySelector('.selected-member-card')!).getByText('Vibe Coding Security')).toBeTruthy();
    expect(screen.getByText('Seat 2 of 12')).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'COUNCIL MEMBERS' })).getAllByRole('button')).toHaveLength(12);
  });

  it('resets selection to the chief when switching councils', async () => {
    const user = userEvent.setup();
    renderApp();

    await user.click(screen.getByRole('button', { name: /Marketing 8/ }));
    await user.click(screen.getByRole('button', { name: 'Researcher, Seat 2 of 8' }));
    expect(within(document.querySelector('.selected-member-card')!).getByText('Researcher')).toBeTruthy();
    expect(screen.getByText('Seat 2 of 8')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Security 12/ }));

    const chief = screen.getByRole('button', { name: 'Chief Security Architect, Seat 1 of 12' });
    expect(chief.getAttribute('aria-pressed')).toBe('true');
    expect(within(document.querySelector('.selected-member-card')!).getByText('Chief Security Architect')).toBeTruthy();
    expect(screen.getByText('Seat 1 of 12')).toBeTruthy();
  });
});
