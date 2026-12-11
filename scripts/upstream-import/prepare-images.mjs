#!/usr/bin/env node
/**
 * Stage 2: 将 Stage 1 匹配出的唯一原图批量压缩转码为高画质 WebP（或 macOS sips JPEG 降级）并计算 SHA-256
 *
 * 用法：
 *   node scripts/upstream-import/prepare-images.mjs \
 *     --catalog ".upstream-import-out/merged-catalog.json" \
 *     --out ".upstream-import-out/compressed-images" \
 *     [--max-edge 1600] [--quality 82] [--limit 20] [--dry-run]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      i += 1;
    }
  }
  return args;
}

function hasCommand(cmd, checkArgs = ['--version']) {
  try {
    execFileSync(cmd, checkArgs, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  const args = parseArgs(process.argv);
  const catalogPath = path.resolve(args.catalog || '.upstream-import-out/merged-catalog.json');
  if (!fs.existsSync(catalogPath)) {
    console.error(`Catalog JSON not found: ${catalogPath}`);
    process.exit(1);
  }

  const outDir = path.resolve(args.out || '.upstream-import-out/compressed-images');
  const maxEdge = Number.parseInt(String(args['max-edge'] || '1600'), 10) || 1600;
  const quality = Number.parseInt(String(args.quality || '82'), 10) || 82;
  const limit = args.limit ? Number.parseInt(String(args.limit), 10) : Infinity;
  const dryRun = Boolean(args['dry-run']);

  const payload = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const uniqueSources = new Map();
  for (const product of payload.items || []) {
    for (const img of product.matchedImages || []) {
      if (img.absPath && !uniqueSources.has(img.relPath)) {
        uniqueSources.set(img.relPath, img);
        if (uniqueSources.size >= limit) break;
      }
    }
    if (uniqueSources.size >= limit) break;
  }

  const tasks = [...uniqueSources.values()];
  if (dryRun) {
    const rawBytes = tasks.reduce((s, t) => s + Number(t.size || 0), 0);
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          uniqueImagesToProcess: tasks.length,
          rawTotalMB: Number((rawBytes / (1024 * 1024)).toFixed(2)),
          maxEdge,
          quality,
          outDir,
        },
        null,
        2
      )
    );
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, 'image-manifest.json');
  const prevManifestEntries = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entries || {}
    : {};
  const useUvPillow = hasCommand('uv');

  const manifestEntries = {};
  const pendingTasks = [];
  for (const t of tasks) {
    const prev = prevManifestEntries[t.relPath];
    if (
      prev?.compressedPath &&
      fs.existsSync(prev.compressedPath) &&
      fs.statSync(prev.compressedPath).size > 0 &&
      prev.sha256
    ) {
      manifestEntries[t.relPath] = prev;
    } else {
      pendingTasks.push(t);
    }
  }

  if (useUvPillow && pendingTasks.length > 0) {
    const jobsPath = path.join(outDir, '_pillow_jobs.json');
    const jobs = pendingTasks.map((t) => {
      const relHash = crypto.createHash('sha1').update(t.relPath).digest('hex').slice(0, 10);
      const safeName = `img_${relHash}_${path
        .basename(t.fileName, path.extname(t.fileName))
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .slice(0, 60)}.webp`;
      return {
        relPath: t.relPath,
        src: t.absPath,
        dest: path.join(outDir, safeName),
        outName: safeName,
      };
    });
    fs.writeFileSync(jobsPath, JSON.stringify(jobs), 'utf8');

    const py = `
import concurrent.futures, json, os, sys
from PIL import Image, ImageFile, ImageOps

ImageFile.LOAD_TRUNCATED_IMAGES = True

jobs = json.load(open(sys.argv[1], 'r', encoding='utf-8'))
max_edge = int(sys.argv[2])
quality = int(sys.argv[3])
failed_path = sys.argv[4]

def convert_one(j):
    dest = j['dest']
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return None
    tmp_dest = dest + '.tmp'
    try:
        with Image.open(j['src']) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode not in ('RGB', 'RGBA'):
                im = im.convert('RGB')
            w, h = im.size
            if max(w, h) > max_edge:
                im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            im.save(tmp_dest, format='WEBP', quality=quality, method=4)
        os.replace(tmp_dest, dest)
        return None
    except Exception as exc:
        try:
            if os.path.exists(tmp_dest):
                os.remove(tmp_dest)
        except OSError:
            pass
        return {'relPath': j['relPath'], 'src': j['src'], 'error': str(exc)}

failures = []
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
    for err in pool.map(convert_one, jobs):
        if err is not None:
            failures.append(err)

with open(failed_path, 'w', encoding='utf-8') as f:
    json.dump(failures, f, ensure_ascii=False, indent=2)
`;
    const failedPath = path.join(outDir, '_pillow_failures.json');
    execFileSync(
      'uv',
      [
        'run',
        '--with',
        'pillow',
        'python3',
        '-c',
        py,
        jobsPath,
        String(maxEdge),
        String(quality),
        failedPath,
      ],
      {
        stdio: 'inherit',
      }
    );
    fs.unlinkSync(jobsPath);
    const failedList = fs.existsSync(failedPath)
      ? JSON.parse(fs.readFileSync(failedPath, 'utf8'))
      : [];
    if (fs.existsSync(failedPath)) {
      fs.unlinkSync(failedPath);
    }
    if (failedList.length > 0) {
      console.warn(
        `[prepare-images] skipped ${failedList.length} unreadable image(s):`,
        failedList.slice(0, 10)
      );
    }

    for (const job of jobs) {
      if (!fs.existsSync(job.dest)) continue;
      const stat = fs.statSync(job.dest);
      if (stat.size <= 0) continue;
      manifestEntries[job.relPath] = {
        compressedPath: job.dest,
        fileName: job.outName,
        mimeType: 'image/webp',
        size: stat.size,
        sha256: sha256File(job.dest),
      };
    }
  } else if (pendingTasks.length > 0) {
    // macOS 原生 sips 降级转码
    pendingTasks.forEach((t) => {
      const relHash = crypto.createHash('sha1').update(t.relPath).digest('hex').slice(0, 10);
      const safeName = `img_${relHash}_${path
        .basename(t.fileName, path.extname(t.fileName))
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .slice(0, 60)}.jpg`;
      const dest = path.join(outDir, safeName);
      if (!fs.existsSync(dest)) {
        execFileSync('sips', [
          '-s',
          'format',
          'jpeg',
          '-s',
          'formatOptions',
          String(quality),
          '-Z',
          String(maxEdge),
          t.absPath,
          '--out',
          dest,
        ], { stdio: 'ignore' });
      }
      const stat = fs.statSync(dest);
      manifestEntries[t.relPath] = {
        compressedPath: dest,
        fileName: safeName,
        mimeType: 'image/jpeg',
        size: stat.size,
        sha256: sha256File(dest),
      };
    });
  }

  const totalCompressed = Object.values(manifestEntries).reduce((s, item) => s + item.size, 0);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        count: Object.keys(manifestEntries).length,
        totalCompressedMB: Number((totalCompressed / (1024 * 1024)).toFixed(2)),
        entries: manifestEntries,
      },
      null,
      2
    ),
    'utf8'
  );

  console.log(
    JSON.stringify(
      {
        processed: Object.keys(manifestEntries).length,
        totalCompressedMB: Number((totalCompressed / (1024 * 1024)).toFixed(2)),
        manifestPath,
      },
      null,
      2
    )
  );
}

main();
