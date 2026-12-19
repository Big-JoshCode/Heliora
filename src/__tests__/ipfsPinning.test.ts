/**
 * @jest-environment node
 */
process.env.NEXT_PUBLIC_IPFS_PIN_SERVICE_URL = 'https://pin.example/psa/';

// Loaded after the env var above, because IPFS_CONFIG reads it at import time.
const { pinToCluster, getPinStatus, pollPinStatus, mapPinServiceStatus } =
  require('@/lib/ipfs') as typeof import('@/lib/ipfs');

const config = { accessToken: 'secret-token' };
const INSTANT = { retries: 4, baseDelayMs: 0, maxDelayMs: 0 };

const jsonResponse = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

const pinStatusBody = (status: string, requestid = 'req-1', cid = 'bafkreiexample') => ({
  requestid,
  status,
  created: '2025-01-01T00:00:00Z',
  pin: { cid },
});

let fetchMock: jest.Mock;
beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock;
});

describe('pinToCluster (#279)', () => {
  it('POSTs the CID to {endpoint}/pins with a bearer token and returns the requestId', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(pinStatusBody('queued')));

    const result = await pinToCluster('bafkreiexample', config, { name: 'record-7' });

    expect(result).toEqual({ requestId: 'req-1', status: 'queued', cid: 'bafkreiexample' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://pin.example/psa/pins'); // trailing slash normalised
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(init.body)).toEqual({ cid: 'bafkreiexample', name: 'record-7' });
  });

  it('retries transient failures (network error, 500, 429) with backoff, then succeeds', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(jsonResponse(pinStatusBody('pinning')));

    const result = await pinToCluster('bafkreiexample', config, INSTANT);

    expect(result.status).toBe('pinning');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not retry a non-429 client error', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 400 }));

    await expect(pinToCluster('bafkreiexample', config, INSTANT)).rejects.toThrow('HTTP 400');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after exhausting retries', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));

    await expect(pinToCluster('bafkreiexample', config, { retries: 2, baseDelayMs: 0, maxDelayMs: 0 }))
      .rejects.toThrow('HTTP 500');
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });
});

describe('getPinStatus & pollPinStatus (#279)', () => {
  it('reads a single pin status via GET /pins/{requestid}', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(pinStatusBody('pinned')));

    const result = await getPinStatus('req-1', config);

    expect(result.status).toBe('pinned');
    expect(fetchMock.mock.calls[0][0]).toBe('https://pin.example/psa/pins/req-1');
  });

  it('polls until a terminal status and reports each status', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(pinStatusBody('queued')))
      .mockResolvedValueOnce(jsonResponse(pinStatusBody('pinning')))
      .mockResolvedValueOnce(jsonResponse(pinStatusBody('pinned')));
    const seen: string[] = [];

    const result = await pollPinStatus('req-1', config, {
      intervalMs: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
      onStatus: (s) => seen.push(s),
    });

    expect(result.status).toBe('pinned');
    expect(seen).toEqual(['queued', 'pinning', 'pinned']);
  });

  it('throws when the pin never reaches a terminal state before the timeout', async () => {
    fetchMock.mockResolvedValue(jsonResponse(pinStatusBody('pinning')));

    await expect(
      pollPinStatus('req-1', config, { intervalMs: 5, timeoutMs: 1, baseDelayMs: 0, maxDelayMs: 0 }),
    ).rejects.toThrow('terminal state');
  });
});

describe('mapPinServiceStatus (#279)', () => {
  it('maps the four cluster states onto the three-state badge model', () => {
    expect(mapPinServiceStatus('pinned')).toBe('pinned');
    expect(mapPinServiceStatus('failed')).toBe('failed');
    expect(mapPinServiceStatus('queued')).toBe('queued');
    expect(mapPinServiceStatus('pinning')).toBe('queued');
  });
});
