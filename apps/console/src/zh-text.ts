// Insert spacing at interpolation boundaries, preserving the spelling of supplied names.
export function zhText(...parts: string[]) {
  return parts.reduce((text, part) => {
    const gap = /\p{Script=Han}$/u.test(text) && /^[\p{Script=Latin}\d]/u.test(part) ||
      /[\p{Script=Latin}\d]$/u.test(text) && /^\p{Script=Han}/u.test(part);
    return text + (gap ? " " : "") + part;
  }, "");
}
