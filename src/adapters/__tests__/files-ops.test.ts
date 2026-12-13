import { describe, expect, it } from 'vitest';
import {
  extractCanonicalMediaKey,
  normalizeFileItem,
  normalizeOAuthToken,
  normalizePublicSpace,
  normalizeTrashItem,
  resolveSafeFileUrl,
  resolveSafeInternalRoute,
} from '../files-ops';

describe('files-ops adapters', () => {
  describe('resolveSafeFileUrl', () => {
    it('encodes storageKey into single-segment /file/ path', () => {
      expect(resolveSafeFileUrl({ storageKey: 'dir/photo #1.png' })).toBe(
        '/file/dir%2Fphoto%20%231.png'
      );
      expect(resolveSafeFileUrl({ storage_key: 'a b.jpg' })).toBe('/file/a%20b.jpg');
    });

    it('rejects javascript:, data:, and protocol-relative URLs', () => {
      expect(resolveSafeFileUrl('javascript:alert(1)')).toBe('');
      expect(resolveSafeFileUrl('//evil.example.com/a.png')).toBe('');
      expect(resolveSafeFileUrl('data:text/html,<script>alert(1)</script>')).toBe('');
      expect(resolveSafeFileUrl('https://cdn.example.com/img.webp')).toBe(
        'https://cdn.example.com/img.webp'
      );
    });
  });

  describe('normalizeFileItem', () => {
    it('normalizes search results using storage_key instead of /api/manage/files/:id', () => {
      const normalized = normalizeFileItem(
        {
          id: 'file-42',
          name: 'lookbook.jpg',
          storage_key: '2026/lookbook final.jpg',
          mime_type: 'image/jpeg',
          size: 12345,
        },
        'search'
      );

      expect(normalized.url).toBe('/file/2026%2Flookbook%20final.jpg');
      expect(normalized.url).not.toContain('/api/manage/files/');
      expect(normalized.mimeType).toBe('image/jpeg');
      expect(normalized.storageKey).toBe('2026/lookbook final.jpg');
    });

    it('preserves explicit signed URL when already present', () => {
      const normalized = normalizeFileItem(
        {
          id: 'file-1',
          name: 'hero.webp',
          url: '/file/hero.webp?access=signed-token',
          mimeType: 'image/webp',
        },
        'list'
      );

      expect(normalized.url).toBe('/file/hero.webp?access=signed-token');
      expect(normalized.type).toBe('file');
    });
  });

  describe('normalizeTrashItem', () => {
    it('derives thumbnail, url, and originalPath from trash API fields', () => {
      const item = normalizeTrashItem({
        id: 't-1',
        name: 'deleted.png',
        storage_key: 'trash/deleted.png',
        folder_name: 'Spring Catalog',
        deleted_at: 1700000000000,
      });

      expect(item.url).toBe('/file/trash%2Fdeleted.png');
      expect(item.thumbnail).toBe('/file/trash%2Fdeleted.png');
      expect(item.originalPath).toBe('Spring Catalog');
      expect(item.deletedAt).toBe(1700000000000);
    });
  });

  describe('normalizePublicSpace', () => {
    it('prefers signed space.files and deduplicates unsigned templateData.images by canonical key', () => {
      const space = normalizePublicSpace({
        name: 'Winter Drop',
        template: 'product',
        templateData: {
          images: ['/file/look-1.jpg', '/file/legacy-only.jpg'],
        },
        files: [
          {
            id: 'f-1',
            name: 'look-1.jpg',
            url: '/file/look-1.jpg?access=sig-1',
            mimeType: 'image/jpeg',
          },
          {
            id: 'f-2',
            name: 'look-2.jpg',
            url: '/file/look-2.jpg?access=sig-2',
            mimeType: 'image/jpeg',
          },
        ],
      });

      expect(extractCanonicalMediaKey('/file/look-1.jpg?access=sig-1')).toBe('/file/look-1.jpg');
      expect(space.files.map((f) => f.url)).toEqual([
        '/file/legacy-only.jpg',
        '/file/look-1.jpg?access=sig-1',
        '/file/look-2.jpg?access=sig-2',
      ]);
      // 确保 look-1.jpg 仅出现一次且保留签名版 URL
      expect(space.files.filter((f) => f.url.includes('look-1.jpg'))).toHaveLength(1);
    });
  });

  describe('normalizeOAuthToken', () => {
    it('never throws when accessToken is omitted and computes expiry accurately', () => {
      const now = 1_750_000_000_000;
      const token = normalizeOAuthToken(
        {
          id: 'abcdef1234567890',
          client_id: 'cli-1',
          scopes: ['read:files'],
          expires_at: now - 1000,
          revoked: false,
        },
        now
      );

      expect(token.tokenHint).toBe('tok_abcdef12…');
      expect(token.clientId).toBe('cli-1');
      expect(token.isExpired).toBe(true);
    });
  });

  describe('resolveSafeInternalRoute', () => {
    it('allows internal relative paths and blocks open redirects or control chars', () => {
      expect(resolveSafeInternalRoute('/admin/orders?id=123')).toBe('/admin/orders?id=123');
      expect(resolveSafeInternalRoute('//evil.com/phish')).toBeNull();
      expect(resolveSafeInternalRoute('https://evil.com/phish')).toBeNull();
      expect(resolveSafeInternalRoute('javascript:alert(1)')).toBeNull();
      expect(resolveSafeInternalRoute('/admin/\norders')).toBeNull();
      expect(resolveSafeInternalRoute('', 'ord#1')).toBe('/admin/orders?id=ord%231');
    });
  });
});
