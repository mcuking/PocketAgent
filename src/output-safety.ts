/**
 * 供主动推送与早报共用的输出边界处理。
 * 外部日历/订阅内容和通知标题都可能被第三方控制，不能直接当成 Markdown/HTML 信任。
 */

const INLINE_NEUTRAL: Record<string, string> = {
  "\\": "＼",
  "`": "｀",
  "*": "＊",
  "_": "＿",
  "[": "［",
  "]": "］",
  "{": "｛",
  "}": "｝",
  "(": "（",
  ")": "）",
  "<": "＜",
  ">": "＞",
  "#": "＃",
  "~": "～",
  "|": "｜",
  "!": "！",
  "&": "＆",
};

/** 折成单行纯文本（去控制字符/换行、合并空白），按 Unicode 码点限长。 */
export function singleLineText(value: string, maxCodePoints = 1500): string {
  return Array.from(value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim())
    .slice(0, maxCodePoints)
    .join("");
}

/** 压成单行纯文本；把 Markdown/HTML 结构字符换成全角字符，保留可读原文但不产生标记。 */
export function neutralizeInlineMarkdown(value: string, maxCodePoints = 1500): string {
  return singleLineText(value, maxCodePoints)
    .replace(/[\\`*_[\]{}()<>#~|!&]/g, (ch) => INLINE_NEUTRAL[ch] ?? ch);
}

/** 只接受可解析的 http(s) 绝对地址；返回规范化 href，其它协议/畸形值返回 undefined。 */
export function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Markdown 链接目标里不能出现定界符/空白；百分号编码后仍指向同一资源。 */
export function encodeMarkdownDestination(href: string): string {
  return href.replace(/[()<>\\\s"'`]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}
