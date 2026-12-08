import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider } from '../src/context/AppContext';
import App from '../src/App';

class MockWebSocket {
  onmessage: ((event: { data: string }) => void) | null = null;
  close() {}
  constructor(_url: string) {}
}

describe('agency request intake UI', () => {
  beforeEach(() => {
    localStorage.setItem('majlis-locale', 'en');
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('crypto', { randomUUID: () => 'ui-intake-key-0001' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/reviews') return { ok: true, json: async () => ({ reviews: [] }) } as Response;
      if (String(input) === '/api/review' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return {
          ok: true, status: 201,
          json: async () => ({ duplicate: false, review: {
            id: 'review-ui-001', title: body.title, description: body.description, scope: body.scope,
            council: body.council, stack: body.stack, status: 'intake', createdAt: '2026-12-08T12:00:00.000Z',
          } }),
        } as Response;
      }
      throw new Error('Unexpected fetch request: ' + String(input));
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the marketing agency workspace in English and Arabic', async () => {
    render(<AppProvider><App /></AppProvider>);
    expect(await screen.findByRole('heading', { name: 'Marketing Agency' })).toBeTruthy();
    expect(screen.queryByText('Security Council')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'عربي' }));
    expect(await screen.findByRole('heading', { name: 'وكالة التسويق الرقمي' })).toBeTruthy();
    expect(screen.queryByText('مجلس الأمن')).toBeNull();
  });

  it('submits a marketing agency request and renders the saved record', async () => {
    render(<AppProvider><App /></AppProvider>);
    fireEvent.change(screen.getByRole('textbox', { name: 'Request title' }), { target: { value: 'Restaurant launch campaign' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Client brief' }), { target: { value: 'Launch a new restaurant and attract local customers.' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Scope of work' }), { target: { value: 'Create campaign strategy, content plan, and paid media brief.' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Platforms and tools (optional)' }), { target: { value: 'Instagram, Google Ads' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create request' }));

    expect((await screen.findByRole('status')).textContent).toContain('Agency request created.');
    expect(await screen.findByText('Restaurant launch campaign', { selector: 'strong' })).toBeTruthy();
    const request = vi.mocked(fetch).mock.calls.find(([url, init]) => String(url) === '/api/review' && init?.method === 'POST');
    expect(request).toBeTruthy();
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      title: 'Restaurant launch campaign', council: 'marketing',
      stack: ['Instagram', 'Google Ads'], idempotencyKey: 'ui-intake-key-0001',
    });
  });
});
