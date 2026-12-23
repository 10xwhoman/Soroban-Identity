import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  avatarMetadata,
  buildAvatarPlaceholder,
  MAX_AVATAR_PLACEHOLDER_CHARS,
} from './avatarPlaceholder';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildAvatarPlaceholder', () => {
  it('returns null when createImageBitmap is unavailable', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    await expect(buildAvatarPlaceholder(new Blob(['x']))).resolves.toBeNull();
  });

  it('returns null when decoding fails, so upload never fails on the placeholder', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('bad image')));
    await expect(buildAvatarPlaceholder(new Blob(['x']))).resolves.toBeNull();
  });

  it('returns a JPEG data URL under the size cap when decoding and canvas succeed', async () => {
    const drawImage = vi.fn();
    const fakeCtx = { drawImage };
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,AAAA');
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      return { width: 0, height: 0, getContext: () => fakeCtx, toDataURL } as unknown as HTMLCanvasElement;
    });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ close: vi.fn() }));

    const url = await buildAvatarPlaceholder(new Blob(['x']));
    expect(url).toBe('data:image/jpeg;base64,AAAA');
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 16, 16);
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', 0.6);
    vi.restoreAllMocks();
  });

  it('rejects a placeholder over the size cap', async () => {
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(MAX_AVATAR_PLACEHOLDER_CHARS);
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      return { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }), toDataURL: () => big } as unknown as HTMLCanvasElement;
    });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ close: vi.fn() }));
    await expect(buildAvatarPlaceholder(new Blob(['x']))).resolves.toBeNull();
    vi.restoreAllMocks();
  });
});

describe('avatarMetadata', () => {
  it('keeps other fields and sets avatar and placeholder', () => {
    expect(avatarMetadata({ name: 'Ada' }, 'bafy', 'data:x')).toEqual({
      name: 'Ada',
      avatar: 'ipfs://bafy',
      avatarPlaceholder: 'data:x',
    });
  });

  it('removes a stale placeholder when the new upload has none', () => {
    const next = avatarMetadata({ avatar: 'ipfs://old', avatarPlaceholder: 'data:old' }, 'new', null);
    expect(next).toEqual({ avatar: 'ipfs://new' });
    expect(next).not.toHaveProperty('avatarPlaceholder');
  });
});
