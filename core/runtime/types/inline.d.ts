// A file a screen imports with `?inline` is its contents as a `data:` address, as Vite (the UI library's builder) gives it.
declare module "*?inline" {
  const src: string;
  export default src;
}
