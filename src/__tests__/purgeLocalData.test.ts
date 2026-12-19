import { purgeLocalData } from '@/lib/encryptedLocalStore';

describe('purgeLocalData', () => {
  const originalServiceWorker = (navigator as any).serviceWorker;
  const originalCaches = (window as any).caches;
  const originalIndexedDB = (global as any).indexedDB;

  beforeEach(() => {
    localStorage.setItem('heliora-auth', 'x');
    sessionStorage.setItem('tmp', 'y');
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'serviceWorker', { value: originalServiceWorker, configurable: true });
    Object.defineProperty(window, 'caches', { value: originalCaches, configurable: true });
    (global as any).indexedDB = originalIndexedDB;
    jest.restoreAllMocks();
  });

  it('clears web storage, unregisters service workers, clears caches, and deletes indexedDB databases', async () => {
    const unregister = jest.fn().mockResolvedValue(true);
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistrations: jest.fn().mockResolvedValue([{ unregister }]) },
      configurable: true,
    });

    const delCache = jest.fn().mockResolvedValue(true);
    Object.defineProperty(window, 'caches', {
      value: { keys: jest.fn().mockResolvedValue(['heliora-shell-v1']), delete: delCache },
      configurable: true,
    });

    const deleted: string[] = [];
    (global as any).indexedDB = {
      databases: jest.fn().mockResolvedValue([{ name: 'heliora-local-keys' }, { name: 'custom-db' }]),
      deleteDatabase: jest.fn((name: string) => {
        deleted.push(name);
        const req: any = {};
        setTimeout(() => req.onsuccess?.());
        return req;
      }),
    };

    await purgeLocalData();

    expect(localStorage.getItem('heliora-auth')).toBeNull();
    expect(sessionStorage.getItem('tmp')).toBeNull();
    expect(unregister).toHaveBeenCalled();
    expect(delCache).toHaveBeenCalledWith('heliora-shell-v1');
    expect(deleted).toEqual(expect.arrayContaining(['heliora-local-keys', 'heliora-zk-artifacts', 'heliora-offline-records', 'custom-db']));
  });
});
