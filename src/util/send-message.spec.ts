import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders, isAxiosError } from 'axios';
import { SMS_TIMEOUT_MS, sendSMS } from './send-message';

const post = jest.fn();

// Only the default export's post is replaced; the error classes stay real.
// The factory references the mocks lazily (at call time), so hoisting is safe.
jest.mock('axios', () => {
  const actual = jest.requireActual<Record<string, unknown>>('axios');
  return {
    ...actual,
    __esModule: true,
    default: {
      isAxiosError: (error: unknown) => isAxiosError(error),
      post: (...args: unknown[]) => post(...args) as unknown,
    },
  };
});
const PASSWORD_SMS = 'Dear Ada Tester. Your password is 123456.';

function axiosError(status?: number, code?: string): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(
    status ? `Request failed with status code ${status}` : 'timeout exceeded',
    code,
    config,
    {},
    status
      ? {
          status,
          statusText: '',
          headers: {},
          config,
          data: { echo: PASSWORD_SMS },
        }
      : undefined,
  );
}

describe('sendSMS', () => {
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    process.env.SMS_URL = 'https://sms.test/send';
    process.env.SMS_SHORT_CODE = '1234';
    process.env.SMS_AUTHORIZATION = 'token';
    post.mockReset();
    errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('posts the message with a timeout and reports success', async () => {
    post.mockResolvedValue({ data: {} });
    await expect(sendSMS('0911223344', 'Hello')).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith(
      'https://sms.test/send',
      { sender: '1234', to: '0911223344', message: 'Hello' },
      { headers: { Authorization: 'token' }, timeout: SMS_TIMEOUT_MS },
    );
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each([
    ['an HTTP error', axiosError(500), 'HTTP 500'],
    ['a timeout', axiosError(undefined, 'ECONNABORTED'), 'ECONNABORTED'],
    ['any other error', new Error('boom'), 'boom'],
  ])(
    '%s resolves to false instead of throwing, and is logged',
    async (_label, error, logged) => {
      post.mockRejectedValue(error);
      await expect(sendSMS('0911223344', PASSWORD_SMS)).resolves.toBe(false);
      expect(errorLog).toHaveBeenCalledWith(`SMS to …44 failed: ${logged}`);
    },
  );

  it('logs neither the message (it may hold a password) nor the full number', async () => {
    post.mockRejectedValue(axiosError(400));
    await sendSMS('0911223344', PASSWORD_SMS);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).not.toContain('123456');
    expect(logged).not.toContain('0911223344');
  });

  it('a call that is not awaited cannot become an unhandled rejection', async () => {
    post.mockRejectedValue(new Error('provider down'));
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      void sendSMS('0911223344', 'Hello');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
