/**
 * 图片压缩：长边上限内缩成 webp，不够小就继续降质量。
 *
 * 长亭（聊天室）与文章评论共用一份 —— 两边都是「客户端先压，服务端再验」：
 * 前端压到几百 KB 让上传快，服务端自己校验 mime/大小（客户端的限制永远可绕过）。
 *
 * GIF **不压**：canvas 只取第一帧，压完动画就没了 —— 动态表情是站里的常用物料，
 * 压成静图比不压更糟。GIF 直接原样传（按调用方给的 gifMaxBytes 卡上限）。
 */

export interface ShrinkOptions {
  /** 长边上限，默认 1600 */
  maxSide?: number;
  /** 压缩后的目标体积（解码后），默认 900KB */
  maxBytes?: number;
  /** GIF 原样上传的上限，默认 1MB */
  gifMaxBytes?: number;
}

export interface ShrunkImage {
  dataUrl: string;
  /** GIF 原样上传时为 0（不读尺寸） */
  width: number;
  height: number;
}

export function readAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('read_failed'));
    fr.readAsDataURL(file);
  });
}

export async function shrinkImage(file: File, opts: ShrinkOptions = {}): Promise<ShrunkImage | null> {
  const maxSide = opts.maxSide ?? 1600;
  const maxBytes = opts.maxBytes ?? 900 * 1024;
  const gifMaxBytes = opts.gifMaxBytes ?? 1024 * 1024;

  if (file.type === 'image/gif') {
    if (file.size > gifMaxBytes) return null;
    return { dataUrl: await readAsDataURL(file), width: 0, height: 0 };
  }

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();

    let quality = 0.86;
    let dataUrl = canvas.toDataURL('image/webp', quality);
    // 老浏览器不认 webp 时 toDataURL 会回落到 png —— 那时压不了体积，直接交上去让服务端兜
    if (dataUrl.startsWith('data:image/webp')) {
      // data URL 的长度 ≈ base64，解码后是 0.75 倍
      while (dataUrl.length * 0.75 > maxBytes && quality > 0.45) {
        quality -= 0.1;
        dataUrl = canvas.toDataURL('image/webp', quality);
      }
    }
    return { dataUrl, width: w, height: h };
  } catch {
    return null;
  }
}
