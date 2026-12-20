import { describe, expect, it } from 'vitest';
import { buildPublicSpaceShareUrl, normalizeSalesSpace } from '../sales-space';

describe('normalizeSalesSpace', () => {
  it('hydrates subspace cover from template images when no explicit cover exists', () => {
    const space = normalizeSalesSpace({
      id: 'space-parent-1',
      template: 'collection',
      subspaces: [
        {
          id: 'sub-1',
          name: '子空间 1',
          template: 'product',
          template_data: JSON.stringify({
            images: ['variant-main.jpg'],
          }),
          file_count: 0,
        },
      ],
    });

    expect(space.subspaces).toEqual([
      expect.objectContaining({
        id: 'sub-1',
        coverUrl: '/file/variant-main.jpg',
        coverImage: '/file/variant-main.jpg',
        fileCount: 1,
      }),
    ]);
  });

  it('normalizes hasPassword/downloadCount and builds clean public share URLs', () => {
    const space = normalizeSalesSpace({
      id: 'space-pub-1',
      is_public: 1,
      has_password: 1,
      share_token: 'tok_2026',
      download_count: 14,
    });
    expect(space.isPublic).toBe(true);
    expect(space.hasPassword).toBe(true);
    expect(space.downloadCount).toBe(14);
    expect(buildPublicSpaceShareUrl(space.shareToken, 'https://kk.example.com/')).toBe(
      'https://kk.example.com/space/tok_2026'
    );
    expect(buildPublicSpaceShareUrl('')).toBe('');
  });
});
