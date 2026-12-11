import { describe, expect, it } from 'vitest';
import {
  extractWriteRoutesFromFile,
  extractWriteRoutesFromSource,
} from '../extract-write-routes.mjs';

describe('extractWriteRoutesFromFile', () => {
  it('extracts representative write routes from admin order detail mutations', async () => {
    const routes = await extractWriteRoutesFromFile(
      'functions/lib/hono/routes/manage/orders/detail/mutations.js'
    );

    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'PATCH', path: '/:id' }),
        expect.objectContaining({ method: 'PATCH', path: '/:id/status' }),
      ])
    );
  });

  it('extracts representative write routes from admin order detail lifecycle', async () => {
    const routes = await extractWriteRoutesFromFile(
      'functions/lib/hono/routes/manage/orders/detail/lifecycle.js'
    );

    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'POST', path: '/:id/comment' }),
        expect.objectContaining({ method: 'DELETE', path: '/:id' }),
      ])
    );
  });

  it('extracts representative write routes from admin files routes', async () => {
    const routes = await extractWriteRoutesFromFile('functions/lib/hono/routes/manage/files.js');

    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'DELETE', path: '/:id' }),
        expect.objectContaining({ method: 'POST', path: '/batch/delete' }),
        expect.objectContaining({ method: 'POST', path: '/batch/move' }),
      ])
    );
  });

  it('extracts multi-method routes declared via .on()', async () => {
    const routes = await extractWriteRoutesFromFile(
      'functions/lib/hono/routes/manage/spaces/crud.js'
    );

    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'PUT', path: '/:id' }),
        expect.objectContaining({ method: 'PATCH', path: '/:id' }),
      ])
    );
  });

  it('extracts chained routes and single-string/multi-path .on() while ignoring comments and 1-arg .delete()', () => {
    const source = `
      // app.post('/commented-out', handler);
      /* app.delete('/block-commented', handler); */
      cacheMap.delete('/cache-key');
      await repo.delete(id);
      app.get('/chained', listHandler).post('/chained', createHandler).patch('/chained/:id', patchHandler);
      router.on('POST', '/single-on', singleOnHandler);
      router.on(['PUT', 'DELETE'], ['/multi-a', '/multi-b'], multiOnHandler);
    `;

    const routes = extractWriteRoutesFromSource(
      source,
      'functions/lib/hono/routes/manage/demo.js'
    );

    expect(routes).toEqual([
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'POST',
        path: '/chained',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'PATCH',
        path: '/chained/:id',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'POST',
        path: '/single-on',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'PUT',
        path: '/multi-a',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'PUT',
        path: '/multi-b',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'DELETE',
        path: '/multi-a',
      },
      {
        file: 'functions/lib/hono/routes/manage/demo.js',
        method: 'DELETE',
        path: '/multi-b',
      },
    ]);
  });
});
