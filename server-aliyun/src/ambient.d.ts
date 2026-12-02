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

declare const __APP_VERSION__: string | undefined;
declare const __GIT_SHA__: string | undefined;
