export function usesResultTemplate(template: string): boolean {
  return /\{\{\s*result(?:\s*\}\}|\.)/.test(template);
}

export function renderMessageTemplate(
  template: string,
  output: string,
  variables: Record<string, string>,
): string {
  let parsed: unknown;
  let parsedOutput = false;
  const rendered = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, raw: string) => {
    const key = raw.trim();
    if (key === 'output') return output;
    if (Object.hasOwn(variables, key)) return variables[key];
    if (key === 'result' || key.startsWith('result.')) {
      if (!parsedOutput) {
        try {
          parsed = JSON.parse(output);
        } catch {
          throw new Error('APP:消息模板使用了 result 字段，但模型输出不是有效 JSON');
        }
        parsedOutput = true;
      }
      let value = parsed;
      for (const part of key.split('.').slice(1)) {
        if (
          !part ||
          ['__proto__', 'prototype', 'constructor'].includes(part) ||
          !value ||
          typeof value !== 'object' ||
          !Object.hasOwn(value, part)
        ) {
          throw new Error('APP:消息模板引用的 JSON 字段不存在，请检查模板');
        }
        value = (value as Record<string, unknown>)[part];
      }
      return typeof value === 'string' ? value : JSON.stringify(value);
    }
    throw new Error('APP:消息模板包含未知变量，请检查模板');
  });
  if (!rendered.trim()) throw new Error('APP:消息模板渲染结果为空');
  return rendered;
}
