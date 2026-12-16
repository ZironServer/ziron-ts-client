/*
Author: Ing. Luca Gian Scaringella
GitHub: LucaCode
Copyright(c) Ing. Luca Gian Scaringella
 */

export const EMPTY_HANDLER = () => {};
export const RESOLVED_PROMISE = Promise.resolve();
export const WINDOW_DEFINED = typeof window === 'object';
/**
 * The longest delay of setTimeout (about 24.8 days), a longer one runs at once.
 */
export const MAX_TIMEOUT = 2147483647;