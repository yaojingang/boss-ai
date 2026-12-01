import { tokens } from './format.js';

/** 指标卡里的 Token 数值：数字正常字号，单位（亿 / 万）用原型的小号灰字。 */
export function TokenValue({ value }: { value: number }) {
  const text = tokens(value);
  const space = text.indexOf(' ');
  if (space < 0) return <>{text}</>;
  return <>{text.slice(0, space)}<em>{text.slice(space + 1)}</em></>;
}
