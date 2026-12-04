declare module '*.html' {
  const content: string;
  export default content;
}

declare module '*.css' {
  const content: string;
  export default content;
}

declare module '*/public/app.js' {
  const content: string;
  export default content;
}

declare module '../scripts/*.mjs' {
  export function main(args: string[]): void;
}

declare const __APP_VERSION__: string | undefined;
declare const __GIT_SHA__: string | undefined;
declare const __GIT_BRANCH__: string | undefined;
declare const __GIT_MESSAGE__: string | undefined;
declare const __GIT_AUTHOR__: string | undefined;
declare const __GIT_COMMITTED_AT__: string | undefined;
