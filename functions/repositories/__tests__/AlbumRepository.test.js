import { describe, expect, it, vi } from 'vitest';
import { AlbumRepository } from '../AlbumRepository.js';

describe('AlbumRepository', () => {
  it('filters soft-deleted files in findAll and getFiles', async () => {
    const allFn = vi.fn().mockResolvedValue({ results: [] });
    const bindFn = vi.fn().mockReturnValue({ all: allFn });
    const prepare = vi.fn().mockReturnValue({ all: allFn, bind: bindFn });
    const repo = new AlbumRepository({ prepare });

    await repo.findAll();
    expect(prepare.mock.calls[0][0]).toContain('f.is_deleted = 0');
    expect(prepare.mock.calls[0][0]).toContain('LIMIT ?');
    expect(bindFn).toHaveBeenCalledWith(500);

    await repo.getFiles('album-1');
    expect(prepare.mock.calls[1][0]).toContain('f.is_deleted = 0');
    expect(prepare.mock.calls[1][0]).toContain('LIMIT ?');
    expect(bindFn).toHaveBeenCalledWith('album-1', 1000);
  });

  it('enforces ALLOWED_UPDATE_COLUMNS whitelist in update()', async () => {
    const run = vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } });
    const bind = vi.fn().mockReturnValue({ run });
    const prepare = vi.fn().mockReturnValue({ bind });
    const repo = new AlbumRepository({ prepare }, { now: () => 1700000000000 });

    // 全部为非法列名时直接返回 false 且不执行 SQL
    await expect(
      repo.update('album-1', { id: 'evil', created_at: 1, 'name = 1; DROP TABLE albums;--': 'x' })
    ).resolves.toBe(false);
    expect(prepare).not.toHaveBeenCalled();

    // 混合合法与非法列名时仅更新白名单列
    await expect(
      repo.update('album-1', { name: 'Clean Name', unauthorized_col: 'ignored' })
    ).resolves.toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    const sql = prepare.mock.calls[0][0];
    expect(sql).toContain('name = ?');
    expect(sql).toContain('updated_at = ?');
    expect(sql).not.toContain('unauthorized_col');
  });
});
