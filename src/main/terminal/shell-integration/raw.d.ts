// Shell scripts are bundled as text (Vite's ?raw).
declare module "*?raw" {
  const content: string;
  export default content;
}
