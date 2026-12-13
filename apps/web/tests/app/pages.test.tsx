/** @jest-environment jsdom */
// Page-level tests: the real routes, the real providers and guards, with the API replaced by a fixed set of responses.
import React from 'react';
import { render, screen, fireEvent, configure, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/app/App';
import { router } from '../../src/app/router';

configure({ asyncUtilTimeout: 5000 });
jest.setTimeout(15000);

type Responder = (path: string, method: string, body?: unknown) => { status: number; body?: unknown };

// jsdom has no Response class, so the tests use a minimal stand-in with the members the client reads.
function fakeResponse(status: number, body?: unknown): Response {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text } as unknown as Response;
}

function mockApi(respond: Responder) {
  const fn = jest.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url).replace(/^\/api/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const r = respond(path, method, body);
    return fakeResponse(r.status, r.body);
  });
  (globalThis as unknown as { fetch: unknown }).fetch = fn;
  return fn;
}

const USER = { id: 'u1', name: 'Asha Rao', email: 'asha@example.com', createdAt: '2026-11-01T00:00:00.000Z' };

function renderAt(path: string, strictMode = false) {
  const Router = ({ children }: { children?: React.ReactNode }) => (
    <MemoryRouter
      initialEntries={[path]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      {children}
    </MemoryRouter>
  );
  const app = <App Router={Router} />;
  return render(strictMode ? <React.StrictMode>{app}</React.StrictMode> : app);
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('public pages', () => {
  it('deduplicates the session check under StrictMode', async () => {
    const fetchMock = mockApi(() => ({ status: 401, body: { error: 'Please sign in to continue.' } }));
    renderAt('/login', true);
    await screen.findByRole('heading', { name: 'Welcome back' });

    const sessionRequests = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/auth/me') && (init?.method ?? 'GET') === 'GET');
    expect(sessionRequests).toHaveLength(1);
  });

  it('shows the landing page with its call to action', async () => {
    mockApi(() => ({ status: 401, body: { error: 'Please sign in to continue.' } }));
    renderAt('/');
    expect(await screen.findByText(/Turn Your Resume into Interview Confidence/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Create your account/ })).toBeTruthy();
  });

  it('validates the login form before it sends anything', async () => {
    const fetchMock = mockApi(() => ({ status: 401, body: { error: 'Please sign in to continue.' } }));
    renderAt('/login');
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Forgot Password?' })).toHaveAttribute('href', '/forgot-password');
    expect(screen.getByRole('link', { name: 'Create an account' })).toHaveAttribute('href', '/register');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Enter your email and password.')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('/auth/login') && i?.method === 'POST')).toBe(false);
  });

  it('shows the welcome-back popup only after a successful login', async () => {
    let sessionChecks = 0;
    mockApi((path, method) => {
      if (path === '/auth/me') {
        sessionChecks += 1;
        return sessionChecks === 1 ? { status: 401, body: { error: 'Please sign in to continue.' } } : { status: 200, body: USER };
      }
      if (path === '/auth/login' && method === 'POST') return { status: 200, body: USER };
      return { status: 401, body: { error: 'Invalid email or password.' } };
    });
    renderAt('/login');
    await screen.findByRole('heading', { name: 'Welcome back' });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Thank you for logging in! Welcome back.')).toBeTruthy();
  });

  it('does not keep a user signed in when the post-login session check is unauthorized', async () => {
    mockApi((path, method) => {
      if (path === '/auth/login' && method === 'POST') return { status: 200, body: USER };
      return { status: 401, body: { error: 'Please sign in to continue.' } };
    });
    renderAt('/login');
    await screen.findByRole('heading', { name: 'Welcome back' });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Please sign in to continue.')).toBeTruthy();
    expect(screen.queryByText('Thank you for logging in! Welcome back.')).toBeNull();
    expect(screen.queryByText('Hello, Asha')).toBeNull();
  });

  it('sends only one login request when the form is submitted twice quickly', async () => {
    let sessionChecks = 0;
    const fetchMock = mockApi((path, method) => {
      if (path === '/auth/me') {
        sessionChecks += 1;
        return sessionChecks === 1 ? { status: 401, body: { error: 'Please sign in to continue.' } } : { status: 200, body: USER };
      }
      if (path === '/auth/login' && method === 'POST') return { status: 200, body: USER };
      return { status: 401, body: { error: 'Please sign in to continue.' } };
    });
    renderAt('/login');
    await screen.findByRole('heading', { name: 'Welcome back' });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    const form = screen.getByRole('button', { name: 'Log in' }).closest('form');
    fireEvent.submit(form!);
    fireEvent.submit(form!);
    await screen.findByText('Thank you for logging in! Welcome back.');

    const loginRequests = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/auth/login') && init?.method === 'POST');
    expect(loginRequests).toHaveLength(1);
  });

  it('does not show the welcome-back popup when login fails', async () => {
    mockApi(() => ({ status: 401, body: { error: 'Invalid email or password.' } }));
    renderAt('/login');
    await screen.findByRole('heading', { name: 'Welcome back' });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Invalid email or password.')).toBeTruthy();
    expect(screen.queryByText('Thank you for logging in! Welcome back.')).toBeNull();
  });

  it('shows a loading state then the accessible success popup after registration', async () => {
    const fetchMock = mockApi((path, method) => {
      if (path === '/auth/register' && method === 'POST') return { status: 201, body: USER };
      return { status: 401, body: { error: 'Please sign in to continue.' } };
    });
    renderAt('/register');
    await screen.findByRole('heading', { name: 'Create your account' });
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText('Registration successful! We have sent a welcome email to asha@example.com.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to login' })).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('/auth/register') && i?.method === 'POST')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('does not show registration success when welcome email delivery fails', async () => {
    mockApi((path, method) => {
      if (path === '/auth/register' && method === 'POST') {
        return { status: 503, body: { error: 'Your account was created, but we could not send the welcome email. Please try logging in or contact support.' } };
      }
      return { status: 401, body: { error: 'Please sign in to continue.' } };
    });
    renderAt('/register');
    await screen.findByRole('heading', { name: 'Create your account' });
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/we have sent a welcome email/)).toBeNull();
  });

  it('keeps registration disabled while submitting and shows server errors', async () => {
    let finishRequest!: (response: Response) => void;
    const fetchMock = jest.fn((url: string) => {
      const path = String(url).replace(/^\/api/, '');
      if (path === '/auth/register') {
        return new Promise<Response>((resolve) => { finishRequest = resolve; });
      }
      return Promise.resolve(fakeResponse(401, { error: 'Please sign in to continue.' }));
    });
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
    renderAt('/register');
    await screen.findByRole('heading', { name: 'Create your account' });
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'asha@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'StrongPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    const loading = await screen.findByRole('button', { name: /Creating your account\.\.\./ });
    expect((loading as HTMLButtonElement).disabled).toBe(true);
    finishRequest(fakeResponse(409, { error: 'An account with this email already exists. Log in instead.' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => /already exists/.test(alert.textContent ?? ''))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/register'))).toBe(true);
  });

  it('shows success and invalid-link states on reset-password', async () => {
    const fetchMock = mockApi((path, method) => {
      if (path.startsWith('/auth/reset-password/check?')) return { status: 200, body: { valid: true } };
      if (path === '/auth/reset-password' && method === 'POST') return { status: 200, body: { message: 'Your password has been reset. You can log in with your new password.' } };
      return { status: 401, body: { error: 'Please sign in to continue.' } };
    });
    const page = renderAt('/reset-password?token=valid-test-token-123456789');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPassword123' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPassword123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/password has been reset/);
    expect(screen.getByRole('link', { name: 'Go to login' })).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auth/reset-password'))).toBe(true);

    page.unmount();
    mockApi((path) => path.startsWith('/auth/reset-password/check?')
      ? { status: 200, body: { valid: false } }
      : { status: 401, body: { error: 'Please sign in to continue.' } });
    renderAt('/reset-password?token=expired-test-token-123456');
    expect(await screen.findByRole('heading', { name: 'This link is invalid or expired' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Request a new link' })).toBeTruthy();
  });

  it('shows the branded not-found page for an unknown address', async () => {
    mockApi(() => ({ status: 401, body: { error: 'Please sign in to continue.' } }));
    renderAt('/no-such-page');
    expect(await screen.findByRole('heading', { name: 'This page does not exist' })).toBeTruthy();
  });
});

describe('private pages', () => {
  it('sends a signed-out visitor from the dashboard to log in', async () => {
    mockApi(() => ({ status: 401, body: { error: 'Please sign in to continue.' } }));
    renderAt('/dashboard');
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeTruthy();
  });

  it('shows the empty dashboard for a signed-in user with no interviews', async () => {
    mockApi((path) => {
      if (path === '/auth/me') return { status: 200, body: USER };
      if (path === '/dashboard') return { status: 200, body: { totalCompleted: 0, latestScore: null, averageScore: null, recent: [], roles: [], weakTopics: [], progress: [], suggestions: [] } };
      return { status: 404, body: { error: 'Not found.' } };
    });
    renderAt('/dashboard');
    expect(await screen.findByText('No interviews yet')).toBeTruthy();
    expect(screen.getByText('Hello, Asha')).toBeTruthy();
  });

  it('sends one resume analysis request and shows the quota-exhausted message', async () => {
    const fetchMock = mockApi((path, method) => {
      if (path === '/auth/me') return { status: 200, body: USER };
      if (path === '/resume' && method === 'GET') {
        return {
          status: 200,
          body: {
            filename: 'asha-resume.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1024,
            uploadedAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
            extractedText: 'Python developer',
          },
        };
      }
      if (path === '/resume/analysis' && method === 'GET') return { status: 200, body: { analysis: null } };
      if (path === '/resume/analysis' && method === 'POST') {
        return { status: 429, body: { error: 'The Gemini daily quota is exhausted. Please try again after the quota resets.' } };
      }
      return { status: 404, body: { error: 'Not found.' } };
    });
    renderAt('/resume');
    await screen.findByText('asha-resume.pdf');
    const analyse = await screen.findByRole('button', { name: 'Analyse my resume' });
    fireEvent.click(analyse);
    fireEvent.click(analyse);

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => alert.textContent?.includes('Gemini daily quota is exhausted'))).toBe(true);
    const analysisRequests = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/resume/analysis') && init?.method === 'POST');
    expect(analysisRequests).toHaveLength(1);
  }, 15000);

  it('lists the recommended roles and asks for a choice', async () => {
    mockApi((path) => {
      if (path === '/auth/me') return { status: 200, body: USER };
      if (path === '/roles') {
        return { status: 200, body: { status: 'ready', selectedRole: null, roles: [{ title: 'Python Developer', reason: 'Your resume mentions Python.' }, { title: 'Frontend Developer', reason: 'Your resume mentions React.' }] } };
      }
      return { status: 404, body: { error: 'Not found.' } };
    });
    renderAt('/roles');
    expect(await screen.findByText('Python Developer')).toBeTruthy();
    expect(screen.getByText('Your resume mentions React.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Use this role' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sets up an interview only after a role and confirmed resume exist', async () => {
    mockApi((path) => {
      if (path === '/auth/me') return { status: 200, body: USER };
      if (path === '/interview/options') return { status: 200, body: { types: ['Technical', 'HR', 'Behavioral', 'Project-based'], difficulties: ['Easy', 'Medium', 'Hard'], durations: [10, 15, 20, 30], mainQuestions: 5 } };
      if (path === '/roles') return { status: 200, body: { status: 'ready', selectedRole: 'Python Developer', roles: [{ title: 'Python Developer', reason: 'x' }] } };
      if (path === '/interview/sessions/current') return { status: 200, body: { session: null } };
      return { status: 404, body: { error: 'Not found.' } };
    });
    renderAt('/interview');
    expect(await screen.findByRole('button', { name: 'Start interview' })).toBeTruthy();
    expect(screen.getByText('Python Developer')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Interview type' })).toBeTruthy();
    for (const type of ['Technical', 'HR', 'Behavioral', 'Project-based']) {
      expect(screen.getByRole('radio', { name: type })).toBeTruthy();
    }
    expect(screen.queryByRole('radio', { name: /Coding Round/ })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Programming language' })).toBeNull();
  });

  it('asks for the resume first when there is no analysis yet', async () => {
    mockApi((path) => {
      if (path === '/auth/me') return { status: 200, body: USER };
      if (path === '/interview/options') return { status: 200, body: { types: ['Technical', 'HR', 'Behavioral', 'Project-based'], difficulties: ['Easy'], durations: [10], mainQuestions: 5 } };
      if (path === '/roles') return { status: 200, body: { status: 'needs-analysis', roles: [], selectedRole: null } };
      if (path === '/interview/sessions/current') return { status: 200, body: { session: null } };
      return { status: 404, body: { error: 'Not found.' } };
    });
    renderAt('/interview');
    expect(await screen.findByText('Upload and analyse your resume')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start interview' })).toBeNull();
  });
});
