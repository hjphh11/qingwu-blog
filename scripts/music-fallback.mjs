// 自建站保留原有曲目的同源备用副本，不重新提交大文件。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const revision = '6bffde5134747b415b5c9fa1fa5e3f4ede73e6e8';
const out = process.env.QINGWU_STAGE === '1' ? '.dist-next' : 'dist';
const dir = join(out, 'client/music/audio');
try {
  execFileSync('git', ['cat-file', '-e', revision], { stdio: 'ignore' });
} catch {
  console.warn('[music] 未找到原音频历史提交，本次构建仅使用远端音源');
  process.exit(0);
}
mkdirSync(dir, { recursive: true });
for (let n = 1; n <= 13; n++) {
  const file = 'song-' + n + '.mp3';
  const data = execFileSync('git', ['show', revision + ':public/music/audio/' + file], {
    maxBuffer: 16 * 1024 * 1024,
  });
  writeFileSync(join(dir, file), data);
}
