import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider } from '../src/context/AppContext';
import App from '../src/App';

class MockWebSocket {
  onmessage: ((event: { data: string }) => void) | null = null;
  close() {}
  constructor(_url: string) {}
}

describe('review intake UI', () => {
  beforeEach(() => {
    localStorage.setItem('majlis-locale', 'en');
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('crypto', { randomUUID: () => 'ui-intake-key-0001' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/reviews') {
        return { ok: true, json: async () => ({ reviews: [] }) } as Response;
      }
      if (String(input) === '/api/review' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return {
          ok: true,
          status: 201,
          json: async () => ({
            duplicate: false,
            review: {
              id: 'review-ui-001',
              title: body.title,
              description: body.description,
              scope: body.scope,
              council: body.council,
              stack: body.stack,
              status: 'intake',
              createdAt: '2026-12-08T12:00:00.000Z',
            },
          }),
        } as Response;
      }
      throw new Error('Unexpected fetch request: ' + String(input));
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows accurate SQLite persistence messaging in English and Arabic', async () => {
    render(<AppProvider><App /></AppProvider>);

    expect(await screen.findByText('Local SQLite storage')).toBeTruthy();
    expect(screen.getByText('Reviews are stored locally in SQLite and remain available after server restarts.')).toBeTruthy();
    expect(screen.queryByText('Session memory only')).toBeNull();
    expect(screen.queryByText('These records exist only while this server process is running.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'عربي' }));

    expect(await screen.findByText('تخزين محلي عبر SQLite')).toBeTruthy();
    expect(screen.getByText('تُحفظ المراجعات محلياً في SQLite وتظل متاحة بعد إعادة تشغيل الخادم.')).toBeTruthy();
    expect(screen.queryByText('ذاكرة الجلسة فقط')).toBeNull();
    expect(screen.queryByText('تظل هذه السجلات متاحة ما دامت عملية الخادم قيد التشغيل فقط.')).toBeNull();
  });

  it('submits a review and renders the returned saved record', async () => {
    render(<AppProvider><App /></AppProvider>);

    fireEvent.change(screen.getByRole('textbox', { name: 'Review title' }), {
      target: { value: 'Review customer portal' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: 'Assess the customer portal before the next release.' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Review scope' }), {
      target: { value: 'Review authentication and API authorization.' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Technologies (optional)' }), {
      target: { value: 'React, Node.js' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create review' }));

    expect((await screen.findByRole('status')).textContent).toContain('Review intake created.');
    expect(await screen.findByText('Review customer portal', { selector: 'strong' })).toBeTruthy();

    const request = vi.mocked(fetch).mock.calls.find(([url, init]) => String(url) === '/api/review' && init?.method === 'POST');
    expect(request).toBeTruthy();
    const payload = JSON.parse(String(request?.[1]?.body));
    expect(payload).toMatchObject({
      title: 'Review customer portal',
      council: 'security',
      stack: ['React', 'Node.js'],
      idempotencyKey: 'ui-intake-key-0001',
    });
  });
});
