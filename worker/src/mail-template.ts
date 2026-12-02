// 邮件客户端对样式的支持有限，版面用表格和行内样式。
const DEFAULT_SITE = 'https://www.qingwu.ink';
const FONT = "'PingFang SC','Microsoft YaHei',Arial,sans-serif";
const INK = '#4a3728';
const CRIMSON = '#c23a55';

const textEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeText(text: string): string {
  return text.replace(/[&<>]/g, (char) => textEntities[char]!);
}

function escapeAttribute(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}

function httpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

function mailBody(text: string, site: string): string {
  return text.split(/\r\n|\n|\r/).map((line) => {
    const value = line.trim();
    if (value.length <= 2048 && /^https?:\/\/\S+$/i.test(value)) {
      const url = httpUrl(value);
      if (url && (url.origin === site || url.origin === DEFAULT_SITE)) {
        const href = escapeAttribute(url.href);
        if (url.hash === '#comments' || url.hash === '#friends-comments') {
          return `<a href="${href}" style="display:inline-block;margin-top:8px;padding:6px 12px;border:1px solid #efd0d8;border-radius:8px;background:#fbe8ed;color:#a8324a;text-decoration:underline">查看原留言</a>`;
        }
        return `<a href="${href}" style="color:${CRIMSON};text-decoration:underline;word-break:break-all">${escapeText(value)}</a>`;
      }
    }
    return escapeText(line);
  }).join('<br>');
}

export function renderMailHtml({
  subject,
  text,
  siteUrl,
  verificationCode,
}: {
  subject: string;
  text: string;
  siteUrl: string;
  verificationCode?: string;
}): string {
  const site = httpUrl(siteUrl)?.origin ?? DEFAULT_SITE;
  const home = escapeAttribute(site + '/');
  const avatar = escapeAttribute(site + '/images/emis/avatar.png');
  const title = escapeText(subject.replace(/^清吾 · /, '') || '清吾来信');
  const code = verificationCode
    ? `<p style="margin:0 0 22px;padding:14px 8px;background:#fbe8ed;border:1px solid #efd0d8;border-radius:12px;text-align:center;color:#a8324a;font-family:Consolas,Menlo,monospace;font-size:36px;line-height:1.25;font-weight:700;letter-spacing:0.14em">${escapeText(verificationCode)}</p>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#fdf6f0">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#fdf6f0">
    <tr><td align="center" style="padding:24px 12px 32px">
      <!--[if mso]><table role="presentation" width="560" cellspacing="0" cellpadding="0" border="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#fffdfb"
        style="max-width:560px;table-layout:fixed;border:1px solid #efd0d8;border-radius:16px;font-family:${FONT};color:${INK}">
        <tr><td bgcolor="#fbe8ed" style="padding:20px 22px;border-radius:15px 15px 0 0;border-bottom:1px solid #efd0d8">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0">
            <tr>
              <td width="64" valign="middle" style="font-size:12px;color:${INK}">
                <img src="${avatar}" alt="爱弥斯" width="64" height="64"
                  style="display:block;width:64px;height:64px;border:0;border-radius:50%;background:#fffdfb">
              </td>
              <td valign="middle" style="padding-left:14px;color:${INK}">
                <p style="margin:0;font-size:21px;font-weight:700;line-height:1.3">清吾</p>
                <p style="margin:4px 0 0;color:#a8324a;font-size:13px;line-height:1.4">爱弥斯</p>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:24px 22px 26px">
          <h1 style="margin:0 0 16px;color:${INK};font-size:23px;font-weight:700;line-height:1.4;overflow-wrap:anywhere">${title}</h1>
          ${code}
          <div style="color:${INK};font-size:15px;line-height:1.8;overflow-wrap:anywhere;word-break:break-word">${mailBody(text, site)}</div>
        </td></tr>
        <tr><td style="padding:14px 22px;border-top:1px solid #efd0d8;font-size:13px;line-height:1.5">
          <a href="${home}" style="color:#a8324a;text-decoration:underline">${escapeText(new URL(site).host)}</a>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
}
