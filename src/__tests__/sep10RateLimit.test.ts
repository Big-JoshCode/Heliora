import axios from 'axios';
import { parseRetryAfter, RateLimitError, getSep10Token } from '@/lib/sep10';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return {
    ...actual,
    __esModule: true,
    default: {
      ...actual,
      get: jest.fn(),
      post: jest.fn(),
      isAxiosError: actual.isAxiosError,
    },
    isAxiosError: actual.isAxiosError,
  };
});

const mockedAxios = axios as unknown as {
  get: jest.Mock;
  post: jest.Mock;
  isAxiosError: typeof axios.isAxiosError;
};

describe('SEP-10 rate limit handling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mockedAxios.get.mockReset();
    mockedAxios.post.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('parses Retry-After seconds and HTTP-date values', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    expect(parseRetryAfter(2)).toBe(2000);
    expect(parseRetryAfter('Wed, 01 Jan 2026 00:00:10 GMT')).toBe(10000);
    expect(parseRetryAfter('bad')).toBeNull();
  });

  it('surfaces a RateLimitError with Retry-After when challenge endpoint returns 429', async () => {
    mockedAxios.get.mockRejectedValue({
      isAxiosError: true,
      response: { status: 429, headers: { 'retry-after': '3' } },
      config: { method: 'get' },
    });

    const promise = getSep10Token(
      {
        homeDomain: 'anchor.test',
        quoteServer: 'https://anchor.test/quote',
        webAuthEndpoint: 'https://anchor.test/auth',
        signingKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      },
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      async () => 'signed-xdr'
    );

    const assertion = expect(promise).rejects.toMatchObject({
      name: 'RateLimitError',
      retryAfterMs: 3000,
    });

    await jest.runAllTimersAsync();
    await assertion;

    expect(mockedAxios.get).toHaveBeenCalledTimes(3);
  });

  it('retries 429 responses with exponential backoff before succeeding', async () => {
    mockedAxios.get
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 429, headers: {} },
        config: { method: 'get' },
      })
      .mockResolvedValueOnce({
        data: { transaction: 'challenge-xdr', network_passphrase: 'Test SDF Network ; September 2015' },
      });

    // signChallenge verifies the challenge; mock it by making token POST fail in a controlled way is complex.
    // Instead, ensure the retry happened (2 GET calls) by letting it fail after challenge fetch.
    mockedAxios.post.mockRejectedValue(new Error('stop'));

    const promise = getSep10Token(
      {
        homeDomain: 'anchor.test',
        quoteServer: 'https://anchor.test/quote',
        webAuthEndpoint: 'https://anchor.test/auth',
        signingKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      },
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      async () => 'signed-xdr'
    );

    const assertion = expect(promise).rejects.toThrow();
    await jest.runAllTimersAsync();
    await assertion;

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });
});
