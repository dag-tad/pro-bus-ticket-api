/**
 * F57: cookie-parser ships no types and @types/cookie-parser is not a dependency; this is
 * the one function main.ts uses.
 */
declare module 'cookie-parser' {
  import type { RequestHandler } from 'express';

  function cookieParser(
    secret?: string | string[],
    options?: { decode?(value: string): string },
  ): RequestHandler;

  export default cookieParser;
}
