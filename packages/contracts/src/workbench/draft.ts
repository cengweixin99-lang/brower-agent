// An explicit draft edit has an observable browser effect. A successful navigation
// or a model promising to fill the field cannot satisfy this postcondition.
export function requiresDraftWrite(goal: string): boolean {
  return goal
    .split(/[。；;，,！!?？\n]/u)
    .some(
      (clause) =>
        !/(?:无需|不要|不用|禁止|do not|don't|without)\s*(?:再|重新)?(?:填|写|录入|fill|write|enter)/iu.test(
          clause,
        ) &&
        /(?:(?:填写|填入|写入|写进|录入).{0,24}草稿|草稿.{0,12}(?:中填入|中填写|中写入)|\b(?:fill|write|enter)\b.{0,45}\bdraft\b)/iu.test(
          clause,
        ),
    );
}

// Enforce an explicit code/signed-number template only when the instruction
// actually specifies it. Free-form drafts have no implied ordering or grammar.
export function draftFormatError(goal: string, value: string): string | null {
  if (!/(?:代码|编号|code|id)\s*[:：]\s*(?:带符号(?:数字|数值|整数)|signed (?:number|integer))/iu.test(goal))
    return null;
  const codes: string[] = [];
  for (const item of value.split(",")) {
    const match = /^([a-z0-9_.-]+):([+-]\d+(?:\.\d+)?)$/iu.exec(item);
    if (!match?.[1] || !match[2]) return "按指令使用代码和显式正负号，去掉品名和空格，使用英文冒号与逗号。";
    if (codes.includes(match[1])) return "同一代码在结果中重复出现。";
    if (/(?:省略|略去|排除)零|omit zero/iu.test(goal) && Number(match[2]) === 0) return "指令要求省略零值。";
    codes.push(match[1]);
  }
  if (
    /(?:字母|升序|alphabetic|ascending)/iu.test(goal) &&
    !/(?:降序|逆序|descending|reverse)/iu.test(goal) &&
    codes.some((code, index) => index > 0 && (codes[index - 1] ?? "").localeCompare(code, "en") > 0)
  )
    return "请按代码字母升序排列。";
  return null;
}
