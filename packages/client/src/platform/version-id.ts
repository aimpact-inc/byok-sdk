/** Valid installed payload version identifier: 1-64 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. */
export const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
