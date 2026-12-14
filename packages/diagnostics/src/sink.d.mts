export function traceDirectory(): string;
/** Internal sink. Callers must sanitize entries before passing them here. */
export function appendTrace(service: string, entry: object): void;
