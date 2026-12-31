const EDGE_WHITESPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;

export const trimUnicode = (value: string): string => value.replace(EDGE_WHITESPACE, '');
export const isBlankUnicode = (value: string): boolean => trimUnicode(value) === '';
